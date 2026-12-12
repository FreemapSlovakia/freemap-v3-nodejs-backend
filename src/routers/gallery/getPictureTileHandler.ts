import type { RouterInstance } from '@koa/router';
import z from 'zod';
import { authenticator } from '../../authenticator.js';
import { AUTH_OPTIONAL, registerPath } from '../../openapi.js';
import {
  bboxPictures,
  CommonQuerySchema,
  sendBinary,
} from './getPicturesHandler.js';
import { encodePointTile, type MvtPoint, tileBBox, toTile } from './mvt.js';

// Points within this share of a tile's side past its edges, so a dot crossing
// one is drawn whole.
const BUFFER = 1 / 16;

// What a point carries, for the client to color and mark it by.
const POINT_FIELDS = [
  'pano',
  'premium',
  'azimuth',
  'rating',
  'takenAt',
  'createdAt',
  'userId',
  'license',
] as const;

const TileQuerySchema = z.object({
  ...CommonQuerySchema.shape,
  fields: z.preprocess(
    (v) => (Array.isArray(v) ? v : v ? [v] : undefined),
    z.array(z.enum(POINT_FIELDS)).optional(),
  ),
});

const TileParamsSchema = z
  .object({
    // As the client asks, its 512 px tiles one zoom under Leaflet's 10: a tile
    // below covers too much to list its photos.
    z: z.coerce.number().int().min(9).max(22),
    x: z.coerce.number().int().min(0),
    y: z.coerce.number().int().min(0),
  })
  .refine(({ z, x, y }) => x < 2 ** z && y < 2 ** z, 'tile out of range');

export function attachGetPictureTileHandler(router: RouterInstance) {
  registerPath('/gallery/picture-tiles/{z}/{x}/{y}.mvt', {
    get: {
      summary: 'Gallery pictures of a tile as a vector tile, each a point',
      tags: ['gallery'],
      security: AUTH_OPTIONAL,
      responses: {
        200: { content: { 'application/vnd.mapbox-vector-tile': {} } },
      },
    },
  });

  router.get(
    '/picture-tiles/:z/:x/:y.mvt',
    authenticator(false, 'gallery:read'),
    async (ctx) => {
      let params;

      let filter;

      try {
        params = TileParamsSchema.parse(ctx.params);

        filter = TileQuerySchema.parse(ctx.query);
      } catch (err) {
        return ctx.throw(400, err as Error);
      }

      const { z: zoom, x, y } = params;

      const bbox = tileBBox(zoom, x, y, BUFFER);

      // TODO in a dense area the Wikimedia arm's cap returns a different subset
      // per tile, so a dot in one tile's buffer may be missing from the next.
      const pictures = await bboxPictures(
        ctx,
        {
          ...filter,
          by: 'bbox',
          bbox: [...bbox],
          fields: filter.fields,
        },
        true,
        true,
      );

      const points: MvtPoint[] = pictures.map((picture) => {
        const [tx, ty] = toTile(picture.lon, picture.lat, zoom, x, y);

        return {
          x: tx,
          y: ty,
          properties: {
            source: picture.source,
            pano: picture.pano,
            premium: picture.premium,
            azimuth: picture.azimuth,
            rating: picture.rating,
            takenAt: numberOrUndefined(picture.takenAt),
            createdAt: numberOrUndefined(picture.createdAt),
            userId: picture.userId,
            authorId: picture.authorId,
            license: picture.license,
          },
        };
      });

      // A signed-in user's own private photos are in theirs.
      ctx.set(
        'Cache-Control',
        ctx.state.user ? 'private, max-age=600' : 'public, max-age=600',
      );

      await sendBinary(
        ctx,
        Buffer.from(encodePointTile({ pictures: points })),
        'application/vnd.mapbox-vector-tile',
      );
    },
  );
}

const numberOrUndefined = (v: unknown) =>
  typeof v === 'number' ? v : undefined;
