import { unlink } from 'node:fs/promises';
import type { RouterInstance } from '@koa/router';
import sql from 'sql-template-tag';
import z from 'zod';
import { authenticator } from '../../authenticator.js';
import { runInTransaction } from '../../database.js';
import { appLogger } from '../../logger.js';
import { forgetTarget } from '../../mailWatch.js';
import { AUTH_REQUIRED, registerPath } from '../../openapi.js';
import { hasRole, isOwnerOrRole } from '../../roles.js';
import type { ParamsContext } from '../../routeParams.js';
import { picturesDir } from '../gallery/constants.js';
import { PictureIdParamSchema, parsePictureId } from './pictureId.js';
import { removeThumbnail } from './thumbnail.js';

export function attachDeletePictureHandler(router: RouterInstance) {
  registerPath('/gallery/pictures/{id}', {
    delete: {
      summary: 'Delete a gallery picture',
      description:
        'A Wikimedia Commons photo is only taken off Freemap, by a galleryModerator.',
      tags: ['gallery'],
      security: AUTH_REQUIRED,
      requestParams: {
        path: z.object({ id: PictureIdParamSchema }),
      },
      responses: {
        204: {},
        401: {},
        403: {},
        404: { description: 'no such picture' },
      },
    },
  });

  router.delete(
    '/pictures/:id',
    authenticator(true, 'gallery:write'),
    async (ctx) => {
      const ref = parsePictureId(ctx.params.id ?? '');

      if (!ref) {
        return ctx.throw(404, 'no such picture');
      }

      if (ref.source === 'wikimedia') {
        const user = ctx.state.user!;

        if (!hasRole(user, 'galleryModerator')) {
          return ctx.throw(403);
        }

        await deleteWikimediaPicture(ctx, ref.pageId, user.id);

        ctx.status = 204;

        return;
      }

      const { id } = ref;

      const pathname = await runInTransaction(async (conn) => {
        const rows = await conn.query<{ pathname: string; userId: number }[]>(
          sql`SELECT pathname, userId FROM picture WHERE id = ${id} FOR UPDATE`,
        );

        if (rows.length === 0) {
          ctx.throw(404, 'no such picture');
        }

        if (
          !isOwnerOrRole(ctx.state.user, rows[0].userId, 'galleryModerator')
        ) {
          ctx.throw(403);
        }

        await conn.query<unknown>(sql`DELETE FROM picture WHERE id = ${id}`);

        await forgetTarget(conn, 'picture', id);

        return rows[0].pathname;
      });

      await unlink(`${picturesDir}/${pathname}`);

      await removeThumbnail(pathname).catch((err) => {
        appLogger.error(
          { err, pictureId: id, reqId: ctx.reqId },
          'Error deleting picture thumbnail.',
        );
      });

      ctx.status = 204;
    },
  );
}

/** Takes a Commons photo off Freemap for good; see `wikimediaDeleted`. */
async function deleteWikimediaPicture(
  ctx: ParamsContext,
  pageId: number,
  userId: number,
) {
  await runInTransaction(async (conn) => {
    const [row] = await conn.query<{ pageId: number }[]>(
      sql`SELECT pageId FROM wikimediaPicture WHERE pageId = ${pageId} FOR UPDATE`,
    );

    if (!row) {
      ctx.throw(404, 'no such picture');
    }

    await conn.query<unknown>(
      sql`INSERT IGNORE INTO wikimediaDeleted SET pageId = ${pageId}, userId = ${userId}`,
    );

    await conn.query<unknown>(
      sql`DELETE FROM wikimediaPicture WHERE pageId = ${pageId}`,
    );

    await conn.query<unknown>(
      sql`DELETE FROM wikimediaFile WHERE pageId = ${pageId}`,
    );

    await forgetTarget(conn, 'wikimedia', pageId);
  });
}
