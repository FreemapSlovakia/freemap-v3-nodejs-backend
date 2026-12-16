// Makes the gallery's missing thumbnails ahead of their first request: of every
// picture, the newest first, or only of those whose ids a file lists, one per
// line. Can be stopped and run again; what is done is skipped.

import '../../scriptPool.js';

import { readFile, stat } from 'node:fs/promises';
import sql, { join } from 'sql-template-tag';
import z from 'zod';
import { pool } from '../../database.js';
import { appLogger } from '../../logger.js';
import { ensureThumbnail } from './thumbnail.js';

const logger = appLogger.child({ module: 'generateThumbnails' });

const BATCH = 1000;

const WORKERS = 2;

const RowsSchema = z.array(z.object({ id: z.uint32(), pathname: z.string() }));

async function* batches(idsFile: string | undefined) {
  if (idsFile) {
    const ids = (await readFile(idsFile, 'utf8'))
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => z.coerce.number().pipe(z.uint32()).parse(line));

    for (let i = 0; i < ids.length; i += BATCH) {
      yield RowsSchema.parse(
        await pool.query<unknown>(
          sql`SELECT id, pathname FROM picture WHERE id IN (${join(ids.slice(i, i + BATCH))})`,
        ),
      );
    }

    return;
  }

  let before = 2 ** 32 - 1;

  while (true) {
    const rows = RowsSchema.parse(
      await pool.query<unknown>(
        sql`SELECT id, pathname FROM picture WHERE id < ${before} ORDER BY id DESC LIMIT ${BATCH}`,
      ),
    );

    const last = rows.at(-1);

    if (!last) {
      return;
    }

    yield rows;

    before = last.id;
  }
}

const stats = { generated: 0, generatedBytes: 0, present: 0, failed: 0 };

for await (const rows of batches(process.argv[2])) {
  const queue = rows.values();

  await Promise.all(
    Array.from({ length: WORKERS }, async () => {
      // One iterator shared, so each row goes to one worker.
      for (const { id, pathname } of queue) {
        try {
          const { path, generated } = await ensureThumbnail(pathname);

          if (generated) {
            stats.generated++;

            stats.generatedBytes += (await stat(path)).size;
          } else {
            stats.present++;
          }
        } catch (err) {
          stats.failed++;

          logger.warn({ err, pictureId: id }, 'Error making thumbnail.');
        }
      }
    }),
  );

  logger.info({ ...stats, lastId: rows.at(-1)?.id }, 'Thumbnails so far.');
}

await pool.end();
