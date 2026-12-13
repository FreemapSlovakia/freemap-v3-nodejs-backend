import type { RouterInstance } from '@koa/router';
import z from 'zod';
import { type CatalogMap, catalogMap } from '../mapCatalog.js';
import { registerPath } from '../openapi.js';
import {
  answerFailure,
  answerUpstreamError,
  fetchable,
  fetchKind,
  proxyPreamble,
} from './upstream.js';

const SIGNATURES: [type: string, at: number, bytes: number[]][] = [
  ['image/png', 0, [0x89, 0x50, 0x4e, 0x47]],
  ['image/jpeg', 0, [0xff, 0xd8, 0xff]],
  ['image/gif', 0, [0x47, 0x49, 0x46, 0x38]],
  // RIFF, then WEBP at 8.
  ['image/webp', 8, [0x57, 0x45, 0x42, 0x50]],
];

/** An image's type by its first bytes: PNG, JPEG, GIF or WebP. */
export function imageType(body: Buffer): string | undefined {
  return SIGNATURES.find(
    ([type, at, bytes]) =>
      bytes.every((b, i) => body[at + i] === b) &&
      (type !== 'image/webp' || body.toString('latin1', 0, 4) === 'RIFF'),
  )?.[0];
}

/**
 * A catalog tile map's tile URL, `{s}` picked by the tile as Leaflet does, at
 * `scale` as the app's `withTileScale` spells it; or undefined where it can't
 * be fetched (a token left unfilled, or what `fetchable` refuses). The catalog
 * rules check `subdomains`.
 */
export function tileUrl(
  map: CatalogMap,
  z: number,
  x: number,
  y: number,
  scale = 1,
): URL | undefined {
  const { url, subdomains = 'abc', tms } = map.body;

  const hosts = [...subdomains];

  const filled = (scale === 1 ? url : `${url}@${scale}x`)
    // Protocol-relative takes the page's, which is https.
    .replace(/^\/\//, 'https://')
    .replaceAll('{s}', hosts[(x + y) % hosts.length] ?? '')
    .replaceAll('{z}', String(z))
    .replaceAll('{x}', String(x))
    .replaceAll('{y}', String(tms ? 2 ** z - 1 - y : y))
    .replaceAll('{-y}', String(2 ** z - 1 - y));

  const parsed = /[{}]/.test(filled) ? null : URL.parse(filled);

  return parsed && fetchable(parsed) ? parsed : undefined;
}

const TileParamsSchema = z
  .object({
    type: z.string(),
    z: z.coerce.number().int().min(0).max(24),
    x: z.coerce.number().int().min(0),
    y: z.coerce.number().int().min(0),
  })
  .refine(({ z, x, y }) => x < 2 ** z && y < 2 ** z, 'tile out of range');

const TileQuerySchema = z.object({
  scale: z.coerce.number().positive().optional(),
});

export function attachTileProxyHandler(router: RouterInstance) {
  registerPath('/tile-proxy/{type}/{z}/{x}/{y}', {
    get: {
      summary: "A map library tile map's tile, for a server that sends no CORS",
      description:
        "`type` is a catalog tile map's id; the tile URL comes from the catalog. `scale` is one of the map's `extraScales`.",
      tags: ['map-library'],
      requestParams: { path: TileParamsSchema, query: TileQuerySchema },
      responses: {
        200: { content: { 'image/png': {}, 'image/jpeg': {} } },
        400: {},
        404: { description: 'no tile map of the catalog has this id' },
        502: { description: 'unreachable, refused, or not an image' },
        503: { description: 'too many requests in progress' },
      },
    },
  });

  router.get('/tile-proxy/:type/:z/:x/:y', async (ctx) => {
    proxyPreamble(ctx);

    const parsed = TileParamsSchema.safeParse(ctx.params);

    if (!parsed.success) {
      return ctx.throw(400, parsed.error);
    }

    const { type, z, x, y } = parsed.data;

    const query = TileQuerySchema.safeParse(ctx.query);

    if (!query.success) {
      return ctx.throw(400, query.error);
    }

    const { scale = 1 } = query.data;

    const map = catalogMap(type);

    // Only those known to send no CORS, or it would be a relay for any.
    if (
      !map ||
      (map.technology ?? 'tile') !== 'tile' ||
      map.body.cors !== false
    ) {
      return ctx.throw(404, 'no proxied tile map of the catalog has this id');
    }

    // Only a scale the catalog lists: anything else is no tile of this map.
    if (scale !== 1 && !map.body.extraScales?.includes(scale)) {
      return ctx.throw(400, 'this tile map has no such scale');
    }

    const url = tileUrl(map, z, x, y, scale);

    if (!url) {
      return ctx.throw(404, 'this tile map is not proxied');
    }

    const ac = new AbortController();

    ctx.res.once('close', () => ac.abort());

    let answer;

    try {
      // TODO each user's tile is fetched upstream again (nginx limits a client);
      // a short cache by type/z/x/y would spare volunteer servers.
      answer = await fetchKind(url, 'tile', ac.signal);
    } catch (err) {
      return answerUpstreamError(
        ctx,
        err,
        ac.signal,
        { type },
        'tile proxy failed',
      );
    }

    // Only an image is served from here, judged by its bytes, as a type may be
    // odd or missing; anything else is answered by us.
    const mime =
      answer.status >= 200 && answer.status < 300
        ? imageType(answer.body)
        : undefined;

    if (!mime) {
      return answerFailure(
        ctx,
        answer.status === 404 ? 404 : 502,
        answer.status === 404 ? 'no such tile' : 'not an image',
      );
    }

    ctx.status = 200;

    ctx.set('Content-Type', mime);

    ctx.set('Cache-Control', 'public, max-age=86400');

    ctx.body = answer.body;
  });
}
