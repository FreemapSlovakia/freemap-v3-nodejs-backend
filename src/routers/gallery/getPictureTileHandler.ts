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
import { horizontalFov } from './pictureView.js';
import {
  rankOf,
  THIN_BELOW_ZOOM,
  THIN_ORDERS,
  thinPoints,
} from './thinPoints.js';
import { compareZOrder, zOrderKey } from './zOrder.js';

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
  // How wide an own photo looks, in degrees (`horizontalFov`).
  'fov',
] as const;

const FOV_FIELDS = ['focalLength35', 'width', 'height', 'pano'] as const;

const TileQuerySchema = z.object({
  ...CommonQuerySchema.shape,
  fields: z.preprocess(
    (v) => (Array.isArray(v) ? v : v ? [v] : undefined),
    z.array(z.enum(POINT_FIELDS)).optional(),
  ),
  // Asked for: one point per few pixels, the one drawn on top in this order.
  thin: z.enum(THIN_ORDERS).optional(),
});

// A tile below covers too much to list all its photos. The client's photos start
// at it, or under it when its pixel-exact grid is shifted down.
const UNTHINNED_FROM_ZOOM = 9;

const TileParamsSchema = z
  .object({
    z: z.coerce.number().int().min(8).max(22),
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

      if (zoom < UNTHINNED_FROM_ZOOM && !filter.thin) {
        return ctx.throw(400, 'thin is required at this zoom');
      }

      const bbox = tileBBox(zoom, x, y, BUFFER);

      const thin = zoom < THIN_BELOW_ZOOM ? filter.thin : undefined;

      // TODO in a dense area the Wikimedia arm's cap returns a different subset
      // per tile, so a dot in one tile's buffer may be missing from the next, and
      // a zoom 8 tile may show them in a part of it only.
      const pictures = await bboxPictures(
        ctx,
        {
          ...filter,
          by: 'bbox',
          bbox: [...bbox],
          fields: [
            ...new Set([
              'id' as const,
              ...(filter.fields ?? []).flatMap((field) =>
                field === 'fov' ? FOV_FIELDS : field,
              ),
            ]),
          ],
        },
        true,
        true,
      );

      const placed = pictures.map((picture) => {
        const [tx, ty] = toTile(picture.lon, picture.lat, zoom, x, y);

        return { picture, x: tx, y: ty, at: zOrderKey(picture) };
      });

      // Dots the client ranks alike are stacked in this order, tile by tile in
      // rows: along a Z-order curve it is the same at every zoom, so they don't
      // restack as one tile takes the place of four.
      const stacking = (
        a: (typeof placed)[number],
        b: (typeof placed)[number],
      ) =>
        compareZOrder(a.at, b.at) ||
        b.picture.source - a.picture.source ||
        (b.picture.id ?? 0) - (a.picture.id ?? 0);

      const rank = thin && rankOf(thin, ctx.state.user?.id);

      const kept = rank
        ? thinPoints(
            placed,
            ({ picture }) =>
              rank({
                ...picture,
                takenAt: numberOrUndefined(picture.takenAt),
                createdAt: numberOrUndefined(picture.createdAt),
              }),
            stacking,
          )
        : placed;

      kept.sort(stacking);

      const points: MvtPoint[] = kept.map(({ picture, x: tx, y: ty }) => {
        return {
          x: tx,
          y: ty,
          properties: {
            // Negative for a Commons photo, whose ids are a space of their own.
            id:
              picture.id == null
                ? undefined
                : picture.source === 0
                  ? picture.id
                  : -picture.id,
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
            fov:
              'focalLength35' in picture ? horizontalFov(picture) : undefined,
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
