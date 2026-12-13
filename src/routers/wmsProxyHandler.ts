import type { RouterInstance } from '@koa/router';
import z from 'zod';
import { isForwardedParam } from '../catalogRules.mjs';
import { appLogger } from '../logger.js';
import { type CatalogMap, catalogMap } from '../mapCatalog.js';
import { registerPath } from '../openapi.js';
import { BusyError } from './gate.js';
import {
  type Answer,
  answerFailure,
  answerUpstreamError,
  Backoff,
  FAILED,
  fetchKind,
  proxyPreamble,
  unreachable,
} from './upstream.js';

const logger = appLogger.child({ module: 'wmsProxy' });

// What a browser must read: a WebGL map reads its GetMap images too.
const ALLOWED_REQUESTS = new Set([
  'getcapabilities',
  'getfeatureinfo',
  'getmap',
]);

// Dimensions passed on with one feature-info request, so it stays bounded.
const MAX_DIMENSIONS = 8;

const CAPABILITIES_TTL = 24 * 60 * 60 * 1000;

const CACHE_MAX_BYTES = 64 * 1024 * 1024;

/** Lower-cased values of a parameter, its name matched case-insensitively. */
const values = (params: URLSearchParams, name: string) =>
  [...params]
    .filter(([key]) => key.toLowerCase() === name)
    .map(([, value]) => value.toLowerCase());

/** The WMS request, lower-cased, or undefined unless exactly one is asked. */
function anyWmsRequest(params: URLSearchParams): string | undefined {
  // One of each only: servers differ in which of several they obey.
  const services = values(params, 'service');

  const requests = values(params, 'request');

  return services.length === 1 && services[0] === 'wms' && requests.length === 1
    ? requests[0]
    : undefined;
}

// A map image's side: the proxy draws map tiles, 512 at 2×; past it, the
// upstream renders on our account.
const MAX_IMAGE_SIDE = 1024;

// Distinct layers a GetMap may compose, as `wmsTileHandler`'s.
const MAX_GETMAP_LAYERS = 40;

/** Whether a GetMap asks for an image of an allowed size, one of each. */
export function sizeAllowed(params: URLSearchParams): boolean {
  return ['width', 'height'].every((name) => {
    const v = values(params, name);

    return (
      v.length === 1 && /^\d+$/.test(v[0]) && Number(v[0]) <= MAX_IMAGE_SIDE
    );
  });
}

/**
 * Whether a GetMap asks, by one LAYERS, for distinct known layers only, in any
 * case: servers mostly ignore it, and the catalog's may differ from theirs.
 */
export function layersAllowed(
  params: URLSearchParams,
  known: (lowerCased: string) => boolean,
): boolean {
  const asked = values(params, 'layers');

  const names = asked[0]?.split(',') ?? [];

  return (
    asked.length === 1 &&
    names.length > 0 &&
    names.length <= MAX_GETMAP_LAYERS &&
    new Set(names).size === names.length &&
    names.every(known)
  );
}

// Names lower-cased once per list (a capabilities document's, a map's own),
// not per GetMap.
const lowerNames = new WeakMap<object, Set<string>>();

function lowered(key: object, names: Iterable<string>): Set<string> {
  let lower = lowerNames.get(key);

  if (!lower) {
    lower = new Set([...names].map((name) => name.toLowerCase()));

    lowerNames.set(key, lower);
  }

  return lower;
}

/** The WMS request, lower-cased, or undefined unless one allowed request is asked. */
export function wmsRequest(params: URLSearchParams): string | undefined {
  const request = anyWmsRequest(params);

  return request && ALLOWED_REQUESTS.has(request) ? request : undefined;
}

/** Sets a parameter, dropping it first in any case: WMS names ignore case. */
export function setParam(url: URL, name: string, value: string) {
  for (const key of [...url.searchParams.keys()]) {
    if (key.toLowerCase() === name.toLowerCase()) {
      url.searchParams.delete(key);
    }
  }

  url.searchParams.set(name, value);
}

/**
 * The upstream request: the catalog map's service URL, which keeps its own
 * parameters, plus the client's. Capabilities take only SERVICE, REQUEST and
 * VERSION, so junk parameters can't defeat the cache.
 */
export function upstreamUrl(
  map: CatalogMap,
  params: URLSearchParams,
  request: string,
): URL {
  const url = new URL(map.body.url);

  // Written out rather than copied, so one document has one URL and cache key.
  if (request === 'getcapabilities') {
    const version = values(params, 'version')[0];

    setParam(url, 'SERVICE', 'WMS');

    setParam(url, 'REQUEST', 'GetCapabilities');

    setParam(
      url,
      'VERSION',
      version === '1.1.1' || version === '1.1.0' ? version : '1.3.0',
    );

    return url;
  }

  const own = new Set([...url.searchParams.keys()].map((k) => k.toLowerCase()));

  let dimensions = 0;

  // Standard ones only (dimensions too: one the map draws must be asked):
  // vendor parameters (MapServer's map, SLD, GeoServer's env) would reach the
  // server as our request. One of each, whatever its case, as servers differ
  // in which of several they obey.
  for (const [key, value] of params) {
    const k = key.toLowerCase();

    const dimension = k.startsWith('dim_');

    if (
      isForwardedParam(k) &&
      // An error drawn into the image would be cached as a map.
      !(request === 'getmap' && k === 'exceptions') &&
      !own.has(k) &&
      (!dimension || dimensions < MAX_DIMENSIONS)
    ) {
      url.searchParams.append(key, value);

      own.add(k);

      if (dimension) {
        dimensions++;
      }
    }
  }

  return url;
}

const cache = new Map<string, { answer: Answer; expires: number }>();

let cacheBytes = 0;

function forget(key: string) {
  const entry = cache.get(key);

  if (entry) {
    cache.delete(key);

    cacheBytes -= entry.answer.body.length;
  }
}

function remember(key: string, answer: Answer) {
  forget(key);

  // Oldest first, as a Map iterates in insertion order.
  for (const k of cache.keys()) {
    if (cacheBytes + answer.body.length <= CACHE_MAX_BYTES) {
      break;
    }

    forget(k);
  }

  cache.set(key, { answer, expires: Date.now() + CAPABILITIES_TTL });

  cacheBytes += answer.body.length;
}

function cached(key: string): Answer | undefined {
  const entry = cache.get(key);

  if (!entry) {
    return undefined;
  }

  forget(key);

  if (entry.expires < Date.now()) {
    return undefined;
  }

  // Back to the end, so eviction takes the least recently used.
  cache.set(key, entry);

  cacheBytes += entry.answer.body.length;

  return entry.answer;
}

/** The start of a body as text, by its byte-order mark, the mark dropped. */
function headText(body: Buffer, limit = 65536): string {
  const head = body.subarray(0, limit);

  if (head[0] === 0xff && head[1] === 0xfe) {
    return head.subarray(2).toString('utf16le');
  }

  if (head[0] === 0xfe && head[1] === 0xff) {
    return Buffer.from(head.subarray(2, head.length & ~1))
      .swap16()
      .toString('utf16le');
  }

  if (head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) {
    return head.subarray(3).toString('latin1');
  }

  return head.toString('latin1');
}

/**
 * The name of a document's root element, past the prolog, comments and a
 * doctype. A scan, not one regex, which would backtrack exponentially on a
 * run of comments.
 */
export function rootElement(text: string): string | undefined {
  let i = 0;

  for (;;) {
    while (/\s/.test(text[i] ?? '')) {
      i++;
    }

    if (text.startsWith('<?', i)) {
      i = text.indexOf('?>', i);
    } else if (text.startsWith('<!--', i)) {
      i = text.indexOf('-->', i);
    } else if (text.startsWith('<!DOCTYPE', i)) {
      // An internal subset in brackets may hold `>` of its own.
      const bracket = text.indexOf('[', i);

      const end = text.indexOf('>', i);

      if (bracket !== -1 && (end === -1 || bracket < end)) {
        const close = text.indexOf(']', bracket);

        i = close === -1 ? -1 : text.indexOf('>', close);
      } else {
        i = end;
      }
    } else {
      return /^<([\w:.-]+)/.exec(text.slice(i))?.[1];
    }

    if (i === -1) {
      return undefined;
    }

    // Past the `>` that ends the `?>`, `-->` or doctype just found; each
    // found index is at or after `i`, so the scan only moves forward.
    i = text.indexOf('>', i) + 1;
  }
}

// Servers answer errors and login pages with 200 too; only these are kept.
export function isCapabilities(answer: Answer): boolean {
  return (
    answer.status === 200 &&
    /^(\w+:)?(WMS_Capabilities|WMT_MS_Capabilities)$/.test(
      rootElement(headText(answer.body)) ?? '',
    )
  );
}

// By capabilities URL: each asks up to 30 s and 10 MB.
const capabilitiesFailed = new Backoff(5 * 60 * 1000);

// Capabilities being fetched, so simultaneous misses share one download.
const inFlight = new Map<string, Promise<{ answer: Answer; kept: boolean }>>();

function fetchCapabilities(
  key: string,
  url: URL,
  type: string,
): Promise<{ answer: Answer; kept: boolean }> {
  if (capabilitiesFailed.has(key)) {
    return Promise.resolve({ answer: FAILED, kept: false });
  }

  let p = inFlight.get(key);

  if (!p) {
    p = fetchKind(url, 'getcapabilities')
      .then(
        (answer) => {
          if (isCapabilities(answer)) {
            remember(key, answer);

            return { answer, kept: true };
          }

          // What the backoff answers for 5 minutes, so a broken service can be
          // found: by its host, as maps may share one.
          logger.warn(
            {
              type,
              host: url.host,
              status: answer.status,
              contentType: answer.type,
            },
            'WMS capabilities not a capabilities document',
          );

          capabilitiesFailed.add(key);

          // An error page is answered as the later callers get it.
          return { answer: FAILED, kept: false };
        },
        (err: unknown) => {
          if (!(err instanceof BusyError)) {
            capabilitiesFailed.add(key);
          }

          throw err;
        },
      )
      .finally(() => inFlight.delete(key));

    inFlight.set(key, p);
  }

  return p;
}

const layerNames = new WeakMap<Buffer, Set<string>>();

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

export const unescapeXml = (s: string) =>
  s.replace(/&(?:#x([\da-f]+)|#(\d+)|(\w+));/gi, (all, hex, dec, name) =>
    hex || dec
      ? // What XML allows as a character, else kept as written.
        (() => {
          const code = parseInt(hex ?? dec, hex ? 16 : 10);

          return code === 0x9 ||
            code === 0xa ||
            code === 0xd ||
            (code >= 0x20 && code <= 0xd7ff) ||
            (code >= 0xe000 && code <= 0xfffd) ||
            (code >= 0x10000 && code <= 0x10ffff)
            ? String.fromCodePoint(code)
            : all;
        })()
      : (ENTITIES[name] ?? all),
  );

/**
 * The names of a capabilities document's layers: a `Name` first in its
 * `Layer`, as the schema orders it, so no style's or the service's.
 */
export function layerNamesOf(body: Buffer): Set<string> {
  let text;

  if (
    (body[0] === 0xff && body[1] === 0xfe) ||
    (body[0] === 0xfe && body[1] === 0xff)
  ) {
    text = headText(body, Infinity);
  } else {
    // As declared, else UTF-8, XML's default, which a UTF-8 mark also says.
    const encoding =
      body[0] === 0xef && body[1] === 0xbb && body[2] === 0xbf
        ? undefined
        : /^<\?xml[^>]*\bencoding=["']([\w.:-]+)["']/i.exec(
            body.subarray(0, 200).toString('latin1'),
          )?.[1];

    try {
      text = new TextDecoder(encoding ?? 'utf-8').decode(body);
    } catch {
      text = body.toString('utf8');
    }
  }

  return new Set(
    [
      ...text.matchAll(
        /<(?:[\w.-]+:)?Layer\b[^>]*>\s*<(?:[\w.-]+:)?Name>\s*([^<]*?)\s*<\/(?:[\w.-]+:)?Name>/g,
      ),
    ].map((m) => unescapeXml(m[1])),
  );
}

/**
 * The layer names of the map's capabilities, or undefined while they can't be
 * had.
 */
export async function capabilityNames(
  map: CatalogMap,
): Promise<Set<string> | undefined> {
  // The version the app asks for, so both share one cached document.
  const url = upstreamUrl(
    map,
    new URLSearchParams('version=1.3.0'),
    'getcapabilities',
  );

  const key = url.toString();

  let answer = cached(key);

  if (!answer) {
    if (unreachable.has(url.host)) {
      return undefined;
    }

    try {
      const fetched = await fetchCapabilities(key, url, map.type);

      if (!fetched.kept) {
        return undefined;
      }

      answer = fetched.answer;
    } catch {
      return undefined;
    }
  }

  let names = layerNames.get(answer.body);

  if (!names) {
    names = layerNamesOf(answer.body);

    layerNames.set(answer.body, names);
  }

  return names;
}

export function attachWmsProxyHandler(router: RouterInstance) {
  registerPath('/wms-proxy/{type}', {
    get: {
      summary:
        'Ask a map library WMS for what a browser must read, for a server that sends no CORS',
      description:
        "`type` is a catalog map's id. The query is the WMS request's own: one SERVICE=WMS and one REQUEST, GetCapabilities, GetFeatureInfo or GetMap (an image only); the service URL comes from the catalog. Capabilities are cached for a day.",
      tags: ['map-library'],
      requestParams: { path: z.object({ type: z.string() }) },
      responses: {
        200: { description: 'the upstream answer, its status passed through' },
        400: {},
        404: { description: 'no WMS of the catalog has this id' },
        415: { description: 'the upstream answered with a disallowed type' },
        502: { description: 'unreachable, refused, or too large an answer' },
        503: { description: 'too many requests in progress' },
      },
    },
  });

  router.get('/wms-proxy/:type', async (ctx) => {
    // The router answers HEAD here too; it would fetch upstream for nothing.
    proxyPreamble(ctx);

    const map = catalogMap(ctx.params.type);

    if (map?.technology !== 'wms') {
      return ctx.throw(404, 'no WMS of the catalog has this id');
    }

    const params = new URLSearchParams(ctx.querystring);

    const request = wmsRequest(params);

    if (!request) {
      return ctx.throw(
        400,
        'only one SERVICE=WMS and GetCapabilities, GetFeatureInfo or GetMap',
      );
    }

    const capabilities = request === 'getcapabilities';

    // A shared capabilities download outlives the client that started it;
    // listened for from here, as the layer check below can wait a while.
    const ac = new AbortController();

    if (!capabilities) {
      ctx.res.once('close', () => ac.abort());
    }

    if (request === 'getmap') {
      if (!sizeAllowed(params)) {
        return ctx.throw(400, `WIDTH and HEIGHT up to ${MAX_IMAGE_SIDE}`);
      }

      // The layers its picker offers, so a client can't have the service
      // render what isn't this map: the capabilities' and the catalog's own.
      // Without the capabilities, a layer only they would list can't be told.
      const names = await capabilityNames(map);

      const own = lowered(map, map.body.layers ?? []);

      const listed = names && lowered(names, names);

      if (
        !layersAllowed(params, (name) => own.has(name) || !!listed?.has(name))
      ) {
        return names
          ? ctx.throw(400, 'LAYERS not of this map')
          : answerFailure(ctx, 503, 'capabilities unavailable');
      }
    }

    // Parses and names no IP address: the catalog's rules held at load.
    const url = upstreamUrl(map, params, request);

    let answer;

    let kept = false;

    try {
      const hit = capabilities ? cached(url.toString()) : undefined;

      if (hit) {
        answer = hit;

        kept = true;
      } else if (unreachable.has(url.host)) {
        return answerFailure(ctx, 502, 'upstream unreachable or refused');
      } else if (capabilities) {
        ({ answer, kept } = await fetchCapabilities(
          url.toString(),
          url,
          map.type,
        ));
      } else {
        answer = await fetchKind(
          url,
          request as 'getfeatureinfo' | 'getmap',
          ac.signal,
        );
      }
    } catch (err) {
      return answerUpstreamError(
        ctx,
        err,
        ac.signal,
        { type: map.type },
        'WMS proxy failed',
      );
    }

    ctx.status = answer.status;

    // Set as is: ctx.type would add a charset the upstream didn't declare.
    ctx.set('Content-Type', answer.type);

    ctx.set(
      'Cache-Control',
      kept || (request === 'getmap' && answer.status === 200)
        ? 'public, max-age=3600'
        : 'no-store',
    );

    ctx.body = answer.body;
  });
}
