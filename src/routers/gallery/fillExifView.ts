// Fills in what `exifView` reads of the pictures uploaded before it was read at
// the upload, the newest first. Can be run again; given an id, it goes on from
// the pictures before it.

import { open } from 'node:fs/promises';
import ExifReader from 'exifreader';
import sql from 'sql-template-tag';
import z from 'zod';
import { pool } from '../../database.js';
import { appLogger } from '../../logger.js';
import { picturesDir } from './constants.js';
import { exifView } from './exifView.js';

const logger = appLogger.child({ module: 'fillExifView' });

const BATCH = 1000;

const WORKERS = 4;

// The EXIF is at a JPEG's start, at most 64 KiB, behind small segments at most.
const HEAD = 128 * 1024;

const RowsSchema = z.array(z.object({ id: z.uint32(), pathname: z.string() }));

async function readHead(path: string) {
  const file = await open(path);

  try {
    const { buffer, bytesRead } = await file.read(
      Buffer.alloc(HEAD),
      0,
      HEAD,
      0,
    );

    return buffer.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

const stats = { read: 0, filled: 0, unreadable: 0, missing: 0 };

let before = process.argv[2]
  ? z.coerce.number().pipe(z.uint32()).parse(process.argv[2])
  : 2 ** 32 - 1;

while (true) {
  const rows = RowsSchema.parse(
    await pool.query<unknown>(
      sql`SELECT id, pathname FROM picture WHERE id < ${before} ORDER BY id DESC LIMIT ${BATCH}`,
    ),
  );

  const last = rows.at(-1);

  if (!last) {
    break;
  }

  const found: (number | null)[][] = [];

  const queue = rows.values();

  await Promise.all(
    Array.from({ length: WORKERS }, async () => {
      // One iterator shared, so each row goes to one worker.
      for (const { id, pathname } of queue) {
        let head: Buffer;

        try {
          head = await readHead(`${picturesDir}/${pathname}`);
        } catch (err) {
          stats.missing++;

          logger.warn({ err, pictureId: id }, 'Error reading picture.');

          continue;
        }

        stats.read++;

        try {
          const { focalLength35, pitch, exifAzimuth } = exifView(
            ExifReader.load(head),
          );

          const values = [focalLength35, pitch, exifAzimuth];

          if (values.some((value) => value !== null)) {
            found.push([...values, id]);
          }
        } catch {
          // No EXIF, mostly.
          stats.unreadable++;
        }
      }
    }),
  );

  if (found.length) {
    await pool.batch(
      'UPDATE picture SET focalLength35 = ?, pitch = ?, exifAzimuth = ? WHERE id = ?',
      found,
    );

    stats.filled += found.length;
  }

  before = last.id;

  logger.info({ ...stats, lastId: before }, 'EXIF so far.');
}

await pool.end();
