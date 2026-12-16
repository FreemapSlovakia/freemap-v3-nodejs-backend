import { readFile } from 'node:fs/promises';
import type { RouterInstance } from '@koa/router';
import calculate from 'etag';
import sql from 'sql-template-tag';
import z from 'zod';
import { pool } from '../../database.js';
import { appLogger } from '../../logger.js';
import { registerPath } from '../../openapi.js';
import { acceptValidator } from '../../requestValidators.js';
import { PictureIdParamSchema, parsePictureId } from './pictureId.js';
import {
  ensureThumbnail,
  THUMBNAIL_SIDE,
  UndecodablePictureError,
} from './thumbnail.js';
import { wikimediaThumbnailUrl } from './wikimediaThumbnail.js';

export function attachGetPictureThumbnailHandler(router: RouterInstance) {
  registerPath('/gallery/pictures/{id}/thumbnail', {
    get: {
      summary:
        'Get a small image of a gallery picture, for showing it in a map',
      description: `Uncropped, its shorter side ${THUMBNAIL_SIDE} px (less for a very wide panorama or a small picture). Public also for a premium picture.`,
      tags: ['gallery'],
      requestParams: {
        path: z.object({ id: PictureIdParamSchema }),
      },
      responses: {
        200: {
          content: {
            'image/webp': {},
          },
        },
        302: { description: "to a Wikimedia Commons photo's on Wikimedia" },
        404: { description: 'no such picture' },
      },
    },
  });

  router.get(
    '/pictures/:id/thumbnail',
    acceptValidator('image/webp'),
    async (ctx) => {
      const ref = parsePictureId(ctx.params.id ?? '');

      if (!ref) {
        return ctx.throw(404, 'no such picture');
      }

      if (ref.source === 'wikimedia') {
        const [file] = await pool.query<{ title: Buffer; narrow: boolean }[]>(
          sql`SELECT title, narrow FROM wikimediaFile WHERE pageId = ${ref.pageId}`,
        );

        if (!file) {
          return ctx.throw(404, 'no such picture');
        }

        ctx.set('Access-Control-Allow-Origin', '*');

        ctx.set('Cache-Control', 'public, max-age=86400');

        ctx.redirect(wikimediaThumbnailUrl(file.title, file.narrow));

        return;
      }

      const { id } = ref;

      const [row] = await pool.query<{ pathname: string }[]>(
        sql`SELECT pathname FROM picture WHERE id = ${id}`,
      );

      if (!row) {
        return ctx.throw(404, 'no such picture');
      }

      let body: Buffer;

      let mtime: Date;

      try {
        const thumbnail = await ensureThumbnail(row.pathname);

        mtime = thumbnail.mtime;

        body = await readFile(thumbnail.path);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          return ctx.throw(404, 'missing picture file');
        }

        if (err instanceof UndecodablePictureError) {
          appLogger.warn(
            { err, pictureId: id, reqId: ctx.reqId },
            'Error making picture thumbnail.',
          );

          return ctx.throw(404, 'undecodable picture file');
        }

        // A full disk and the like passes, and a client may take a 404 for good.
        throw err;
      }

      ctx.status = 200;

      ctx.type = 'image/webp';

      // Other sites draw them in WebGL, which takes only a CORS image.
      ctx.set('Access-Control-Allow-Origin', '*');

      // A rotated photo may show unrotated for a day.
      ctx.set(
        'Cache-Control',
        'public, max-age=86400, stale-while-revalidate=604800',
      );

      ctx.response.lastModified = mtime;

      ctx.response.etag = calculate(body);

      if (ctx.fresh) {
        ctx.status = 304;

        return;
      }

      ctx.body = body;
    },
  );
}
