import { lookup } from 'node:dns';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import got from 'got';
import type { ParameterizedContext } from 'koa';
import { hostRefusal } from '../catalogRules.mjs';
import { BusyError, Gate, gateOf, withGates } from './gate.js';

export { BusyError };

/*
 * Fetching from third-party servers for the proxies: only public addresses,
 * only what the catalog rules allow, size-capped, limited per kind of request.
 */

const nonPublic = new BlockList();

for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  // Documentation and 6to4 relay ranges: unrouted publicly, so anything there
  // is someone's internal network.
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 3],
] as const) {
  nonPublic.addSubnet(net, prefix, 'ipv4');
}

for (const [net, prefix] of [
  // No ::ffff:0:0/96: BlockList checks IPv4-mapped addresses against the IPv4
  // rules, and that subnet would match every IPv4 address.
  ['::', 96],
  ['::ffff:0:0:0', 96],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 32],
  ['2001:db8::', 32],
  ['2001:10::', 28],
  ['2001:20::', 28],
  ['3fff::', 20],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
] as const) {
  nonPublic.addSubnet(net, prefix, 'ipv6');
}

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);

  return (
    family !== 0 && !nonPublic.check(address, family === 4 ? 'ipv4' : 'ipv6')
  );
}

// Resolves as usual but keeps public addresses only, so the check covers the
// address actually connected to, on every redirect too.
export const publicLookup = ((hostname, options, callback) => {
  lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) {
      callback(err, '', 0);
      return;
    }

    // The public ones only: the socket connects to nothing else, so a stray
    // private record doesn't make the whole host unreachable.
    const good = addresses.filter((a) => isPublicAddress(a.address));

    if (!good.length) {
      callback(
        Object.assign(new Error(`${hostname} is not a public address`), {
          code: 'ENOTPUBLIC',
        }),
        '',
        0,
      );

      return;
    }

    if (options.all) {
      (callback as (e: null, a: typeof good) => void)(null, good);
    } else {
      callback(null, good[0].address, good[0].family);
    }
  });
}) as LookupFunction;

/**
 * Whether a URL may be fetched: https on its own port, a host the catalog
 * rules allow (no IP literal, which no DNS lookup would check, nor ours).
 */
export const fetchable = (url: URL) =>
  url.protocol === 'https:' &&
  (url.port === '' || url.port === '443') &&
  !hostRefusal(url.hostname);

const portOf = (url: URL) =>
  url.port || (url.protocol === 'https:' ? '443' : '80');

// A WMS's SERVICE and REQUEST, lower-cased; empty for a tile.
const requestOf = (url: URL) =>
  ['service', 'request']
    .map((name) =>
      [...url.searchParams]
        .filter(([key]) => key.toLowerCase() === name)
        .map(([, value]) => value.toLowerCase())
        .join(','),
    )
    .join('|');

/** Whether a redirect stays on the service: same origin, path and request. */
export function redirectAllowed(from: URL, to: URL): boolean {
  const path = (url: URL) => url.pathname.replace(/\/$/, '');

  return (
    to.hostname === from.hostname &&
    to.protocol === from.protocol &&
    portOf(to) === portOf(from) &&
    path(to) === path(from) &&
    requestOf(to) === requestOf(from)
  );
}

export type Answer = { status: number; type: string; body: Buffer };

/** Keys that just failed, for a while: a dead service isn't asked again by every user. */
export class Backoff {
  private readonly until = new Map<string, number>();

  private readonly ttl: number;

  constructor(ttl: number) {
    this.ttl = ttl;
  }

  has(key: string): boolean {
    const until = this.until.get(key);

    if (until !== undefined && until <= Date.now()) {
      this.until.delete(key);
    }

    return this.until.has(key);
  }

  add(key: string) {
    this.until.set(key, Date.now() + this.ttl);
  }
}

// By upstream host, which maps share: each request to a dead server would
// otherwise wait out the timeout. `fetchLimited` adds to it.
export const unreachable = new Backoff(60 * 1000);

export const UNREACHABLE_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTPUBLIC',
]);

export const FAILED: Answer = {
  status: 502,
  type: 'text/plain',
  body: Buffer.from('upstream unreachable or refused'),
};

export const TOO_LARGE: Answer = {
  status: 502,
  type: 'text/plain',
  body: Buffer.from('response too large'),
};

// GML is `application/vnd.ogc.gml` (GML 3 adds `/3.1.1`), which names no xml
// suffix. Anchored, so a type merely containing `xml` doesn't pass.
export const ALLOWED_TYPES =
  /^(text\/(xml|html|plain)|application\/([\w.+-]*xml|[\w.+-]*json|vnd\.ogc\.[\w.+/-]+))\s*(;|$)/i;

const IMAGE_TYPES = /^image\/(png|jpeg|gif|webp)\s*(;|$)/i;

/** How one kind of upstream request is fetched and judged. */
export type FetchSpec = {
  /** What its answer may be, else a 415; null for any, judged by the caller. */
  types: RegExp | null;
  maxBytes: number;
  timeoutMs: number;
  /** Served as XML, keeping the charset the upstream declared. */
  xml?: boolean;
};

/**
 * One upstream request, size-capped, redirects kept on the service. Throws on
 * a URL `fetchable` refuses or a host just found unreachable, and marks one.
 */
export async function fetchLimited(
  url: URL,
  spec: FetchSpec,
  signal?: AbortSignal,
): Promise<Answer> {
  if (!fetchable(url) || unreachable.has(url.host)) {
    throw Object.assign(new Error('upstream not fetchable or unreachable'), {
      code: 'EREFUSED',
    });
  }

  try {
    return await fetchStream(url, spec, signal);
  } catch (err) {
    if (UNREACHABLE_CODES.has((err as { code?: string }).code ?? '')) {
      unreachable.add(url.host);
    }

    throw err;
  }
}

async function fetchStream(
  url: URL,
  { types, maxBytes, timeoutMs, xml }: FetchSpec,
  signal?: AbortSignal,
): Promise<Answer> {
  const stream = got.stream(url, {
    dnsLookup: publicLookup,
    throwHttpErrors: false,
    timeout: { request: timeoutMs },
    headers: { 'user-agent': 'Freemap WMS proxy (https://www.freemap.sk/)' },
    maxRedirects: 5,
    signal,
    hooks: {
      beforeRedirect: [
        (options) => {
          if (!redirectAllowed(url, new URL(String(options.url)))) {
            throw new Error('redirect refused');
          }
        },
      ],
    },
  });

  stream.on('error', () => {
    // A second error (after a destroy or an abort) would otherwise have no
    // listener and crash the process; the waits below see their own.
  });

  const response = await new Promise<{
    statusCode: number;
    headers: Record<string, string | string[] | undefined>;
  }>((resolve, reject) => {
    stream.once('response', resolve);

    stream.once('error', reject);
  });

  const type = String(response.headers['content-type'] ?? '');

  const { statusCode } = response;

  // No content (no features there) carries no type to judge.
  if (statusCode === 204) {
    stream.destroy();

    return { status: 204, type: 'text/plain', body: Buffer.alloc(0) };
  }

  // A redirect got didn't follow has nothing the browser could use.
  if (statusCode >= 300 && statusCode < 400) {
    stream.destroy();

    return FAILED;
  }

  if (types && !types.test(type)) {
    stream.destroy();

    const ok = statusCode >= 200 && statusCode < 300;

    // A server error stays one; 415 for an answer of the wrong type only, on
    // which the client tries its next INFO_FORMAT.
    return {
      status: ok ? 415 : statusCode,
      type: 'text/plain',
      body: Buffer.from(
        ok ? `unexpected content type: ${type || 'none'}` : 'upstream error',
      ),
    };
  }

  // Announced too large: refused before downloading what can't be kept.
  if (Number(response.headers['content-length']) > maxBytes) {
    stream.destroy();

    return TOO_LARGE;
  }

  const chunks: Buffer[] = [];

  let size = 0;

  for await (const chunk of stream) {
    size += chunk.length;

    if (size > maxBytes) {
      stream.destroy();

      return TOO_LARGE;
    }

    chunks.push(chunk);
  }

  return {
    status: response.statusCode,
    type: xml ? `text/xml${/;\s*charset=[^;]+/i.exec(type)?.[0] ?? ''}` : type,
    body: Buffer.concat(chunks),
  };
}

const MAX_BYTES = 10 * 1024 * 1024;

// An image, of which up to 64 are buffered at once: a 1024² PNG fits.
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

export type FetchKind =
  | 'getcapabilities'
  | 'getfeatureinfo'
  | 'getmap'
  | 'tile';

const hostGates = new Map<string, Gate>();

// Images wait their turn a while, a map view asking for dozens at once; the
// rest are refused when full.
const imageGate = () => new Gate(32, 512, 15_000);

/**
 * Each kind's fetch and limits. Kinds are apart, so slow capabilities can't
 * starve map clicks nor slow WMS renders the tiles; images also per host, so
 * one slow server can't take every slot.
 */
const KINDS: Record<
  FetchKind,
  { spec: FetchSpec; gates: (url: URL) => Gate[] }
> = (() => {
  // A short queue: a GetMap's layer check waits on these too.
  const capabilities = new Gate(8, 64, 15_000);

  const featureInfo = new Gate(8, 0, 0);

  const getmap = imageGate();

  const tile = imageGate();

  const perHost = (kind: string, url: URL) =>
    gateOf(hostGates, `${kind}:${url.host}`, () => new Gate(8, 512, 15_000));

  return {
    // Judged by its body (`isCapabilities`), as some servers label it
    // octet-stream or not at all.
    getcapabilities: {
      spec: { types: null, maxBytes: MAX_BYTES, timeoutMs: 30_000, xml: true },
      gates: () => [capabilities],
    },
    // It holds up a click.
    getfeatureinfo: {
      spec: { types: ALLOWED_TYPES, maxBytes: MAX_BYTES, timeoutMs: 10_000 },
      gates: () => [featureInfo],
    },
    // The host's slot first, so a slow host's requests wait there rather than
    // holding the kind's.
    getmap: {
      spec: {
        types: IMAGE_TYPES,
        maxBytes: MAX_IMAGE_BYTES,
        timeoutMs: 30_000,
      },
      gates: (url) => [perHost('getmap', url), getmap],
    },
    // Any type: servers send odd ones, and the caller judges the bytes.
    tile: {
      spec: { types: null, maxBytes: MAX_IMAGE_BYTES, timeoutMs: 10_000 },
      gates: (url) => [perHost('tile', url), tile],
    },
  };
})();

/** One upstream request of a kind under its limits; `BusyError` when full. */
export function fetchKind(
  url: URL,
  kind: FetchKind,
  signal?: AbortSignal,
): Promise<Answer> {
  const { spec, gates } = KINDS[kind];

  return withGates(gates(url), signal, () => fetchLimited(url, spec, signal));
}

type Ctx = ParameterizedContext;

/** A proxy route's start: GET only, and never rendered as a page of ours. */
export function proxyPreamble(ctx: Ctx) {
  // The router answers HEAD too; it would fetch upstream for nothing.
  if (ctx.method === 'HEAD') {
    ctx.throw(405, 'GET only', { headers: { Allow: 'GET' } });
  }

  ctx.set('Content-Security-Policy', "default-src 'none'; sandbox");

  ctx.set('X-Content-Type-Options', 'nosniff');
}

/** A third party's outage, not ours: answered, not thrown, so Sentry stays quiet. */
export function answerFailure(ctx: Ctx, status: number, message: string) {
  ctx.status = status;

  ctx.set('Cache-Control', 'no-store');

  ctx.body = message;
}

/** Answers a failed upstream fetch: busy, gone away, or unreachable. */
export function answerUpstreamError(
  ctx: Ctx,
  err: unknown,
  signal: AbortSignal,
  fields: Record<string, unknown>,
  what: string,
) {
  if (err instanceof BusyError) {
    return answerFailure(ctx, 503, 'too many requests in progress');
  }

  // The client went away: nothing to answer, and no 404 in the logs.
  if (signal.aborted) {
    ctx.status = 204;

    return;
  }

  // Not the error object: got's carries the request URL.
  ctx.log.warn(
    {
      ...fields,
      code: (err as { code?: string }).code,
      message: (err as Error).message,
    },
    what,
  );

  answerFailure(ctx, 502, 'upstream unreachable or refused');
}
