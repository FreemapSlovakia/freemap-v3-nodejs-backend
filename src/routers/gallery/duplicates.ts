import { readFile } from 'node:fs/promises';
import sql, { empty, type Sql } from 'sql-template-tag';
import z from 'zod';
import { pool } from '../../database.js';
import { appLogger } from '../../logger.js';
import { zNullableDateToIso } from '../../types.js';
import { bboxCond } from './getPicturesHandler.js';
import { pictureLook, similarity } from './pictureLook.js';
import { PRIVATE_PICTURE_IDS } from './tags.js';
import { ensureThumbnail } from './thumbnail.js';

/**
 * Nearly all copies of one photo, also resized or recompressed, get above it;
 * shots taken right after each other seldom do.
 */
const MIN_SIMILARITY = 0.9925;

/** Of the same time first, then the nearest; a copy is hardly ever further down. */
const MAX_CANDIDATES = 20;

const NEARBY_METERS = 15;

/** A time zone mistaken shifts the time by whole hours, 14 at most. */
const MAX_HOURS_OFF = 14;

const METERS_PER_DEGREE = 111_195;

const logger = appLogger.child({ module: 'duplicates' });

export const DuplicateSchema = z.strictObject({
  id: z.uint32(),
  takenAt: z.iso.datetime().nullable(),
  user: z.strictObject({
    id: z.uint32(),
    name: z.string(),
    hasPicture: z.boolean(),
    premium: z.boolean(),
  }),
});

const CandidatesSchema = z.array(
  z.object({
    id: z.uint32(),
    pathname: z.string(),
    takenAt: zNullableDateToIso,
    userId: z.uint32(),
    name: z.string(),
    hasPicture: z.coerce.boolean(),
    premium: z.coerce.boolean(),
  }),
);

async function findCandidates(
  { lat, lon }: { lat: number; lon: number },
  takenAt: Date | null,
  viewer: number | 'all',
) {
  const dLat = NEARBY_METERS / METERS_PER_DEGREE;

  const dLon = dLat / Math.max(0.01, Math.cos((lat * Math.PI) / 180));

  // as stored, in whole seconds
  const time = takenAt && new Date(Math.floor(takenAt.getTime() / 1000) * 1000);

  const select = async (condition: Sql) =>
    CandidatesSchema.parse(
      await pool.query<unknown>(sql`
        SELECT picture.id, pathname, takenAt, userId, user.name,
          user.picture IS NOT NULL AS hasPicture,
          (user.premiumExpiration IS NOT NULL AND user.premiumExpiration > NOW()) AS premium,
          ST_Distance_Sphere(location, POINT(${lon}, ${lat})) AS distance
        FROM picture JOIN user ON user.id = userId
        WHERE ${condition} ${
          viewer === 'all'
            ? empty
            : sql`AND (picture.id NOT IN (${PRIVATE_PICTURE_IDS}) OR userId = ${viewer})`
        }
        ORDER BY distance, picture.id
        LIMIT ${MAX_CANDIDATES}
      `),
    );

  const nearby = bboxCond([lon - dLon, lat - dLat, lon + dLon, lat + dLat]);

  // Not a UNION: MariaDB fails to read a spatial index into a temporary table.
  const found = time
    ? await Promise.all([
        select(sql`takenAt = ${time}`),
        select(sql`${nearby} AND (
          takenAt IS NULL
          OR (
            ABS(TIMESTAMPDIFF(SECOND, takenAt, ${time})) BETWEEN 1 AND ${MAX_HOURS_OFF * 3600}
            AND TIMESTAMPDIFF(SECOND, takenAt, ${time}) % 3600 = 0
          )
        )`),
      ])
    : [await select(nearby)];

  // Those of the same time first, however many others are nearer.
  return found.flat().slice(0, MAX_CANDIDATES);
}

const lookOf = async (pathname: string) =>
  pictureLook(await readFile((await ensureThumbnail(pathname)).path));

/**
 * Pictures of any user showing the same photo as the file at `pathname`, not
 * in the database yet. Only looks among those taken at the same time or place,
 * and which `viewer`, a user's ID, may see.
 */
export async function findDuplicates(
  pathname: string,
  position: { lat: number; lon: number },
  takenAt: Date | null,
  viewer: number | 'all',
): Promise<z.infer<typeof DuplicateSchema>[]> {
  const candidates = await findCandidates(position, takenAt, viewer);

  if (candidates.length === 0) {
    return [];
  }

  const look = await lookOf(pathname);

  if (!look) {
    return [];
  }

  const found = await Promise.all(
    candidates.map(async ({ id, pathname, takenAt, userId, ...user }) => {
      try {
        const other = await lookOf(pathname);

        return other && similarity(look, other) >= MIN_SIMILARITY
          ? [
              {
                id,
                takenAt,
                user: {
                  id: userId,
                  name: user.name,
                  hasPicture: user.hasPicture,
                  premium: user.premium,
                },
              },
            ]
          : [];
      } catch (err) {
        logger.warn({ err, pictureId: id }, 'Error comparing picture.');

        return [];
      }
    }),
  );

  return found.flat();
}
