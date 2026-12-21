import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { brotliCompress, gzip, constants as zlibConstants } from 'node:zlib';
import type { RouterInstance } from '@koa/router';
import type { ParameterizedContext } from 'koa';
import protobuf from 'protobufjs';
import sql, { empty, join, raw, type Sql } from 'sql-template-tag';
import z from 'zod';
import { createSchema, type oas31 } from 'zod-openapi';
import { authenticator } from '../../authenticator.js';
import { pool } from '../../database.js';
import { getEnv } from '../../env.js';
import { AUTH_OPTIONAL, registerPath } from '../../openapi.js';
import { acceptValidator } from '../../requestValidators.js';
import { hasRole } from '../../roles.js';
import { withMergedUsers } from '../../userAlias.js';
import { LicenseSchema } from './licenses.js';
import { VIEW_FIELDS } from './pictureView.js';
import {
  bayesM,
  ratingExp,
  ratingSubquery,
  wikimediaRatingSubquery,
} from './ratingConstants.js';
import {
  PRIVATE_PICTURE_IDS,
  TAG_NAMES_SUBQUERY,
  tagFilterJoin,
} from './tags.js';
import { LICENSE_Q_MAP, licenseQIds } from './wikimediaLicense.js';

const secret = getEnv('PREMIUM_PHOTO_SECRET', '');
const gzipAsync = promisify(gzip);
const brotliCompressAsync = promisify(brotliCompress);

const picturesResponseType = protobuf
  .parse(readFileSync(new URL('./pictures.proto', import.meta.url), 'utf8'))
  .root.lookupType('PicturesResponse');

const booleanParam = z
  .enum(['true', 'false'])
  .transform((v) => v === 'true')
  .pipe(z.boolean())
  .optional();

export const CommonQuerySchema = z.object({
  userId: z.preprocess(
    (v) => (Array.isArray(v) ? v : v ? [v] : undefined),
    z.array(z.coerce.number().int().positive()).optional(),
  ),
  ratingFrom: z.coerce.number().min(0).max(5).optional(),
  ratingTo: z.coerce.number().min(0).max(5).optional(),
  takenAtFrom: z.iso.datetime().optional(),
  takenAtTo: z.iso.datetime().optional(),
  createdAtFrom: z.iso.datetime().optional(),
  createdAtTo: z.iso.datetime().optional(),
  tag: z.preprocess(
    (v) => (Array.isArray(v) ? v : v ? [v] : undefined),
    z.array(z.string().trim().nonempty()).max(50).optional(),
  ),
  tagId: z.preprocess(
    (v) => (Array.isArray(v) ? v : v ? [v] : undefined),
    z.array(z.coerce.number().pipe(z.uint32())).max(50).optional(),
  ),
  tagMode: z.enum(['any', 'all']).default('any'),
  pano: booleanParam,
  premium: booleanParam,
  license: z.preprocess(
    (v) => (Array.isArray(v) ? v : v ? [v] : undefined),
    z.array(LicenseSchema).optional(),
  ),
  // Which photo sources to include; defaults to gallery only (for backward
  // compatibility with the mobile app, which never sends this param). Wikimedia
  // is opt-in via an explicit `sources=wikimedia`. Any gallery-only filter
  // (userId, tag, rating, date, pano, premium, license) implicitly drops the
  // wikimedia source since those attributes do not exist for it.
  sources: z.preprocess(
    (v) => (Array.isArray(v) ? v : v ? [v] : undefined),
    z.array(z.enum(['gallery', 'wikimedia'])).default(['gallery']),
  ),
});

const RadiusQuerySchema = CommonQuerySchema.extend({
  by: z.literal('radius'),
  lat: z.coerce.number().min(-90).max(90),
  lon: z.coerce.number().min(-180).max(180),
  distance: z.coerce.number().min(0),
}).meta({ title: 'radius' });

const fieldValues = [
  'id',
  'title',
  'description',
  'takenAt',
  'createdAt',
  'rating',
  'userId',
  'user',
  'tags',
  'pano',
  'premium',
  'azimuth',
  'hmac',
  'license',
  'lastCommentedAt',
  ...VIEW_FIELDS,
] as const;

export type BBoxQuery = z.infer<typeof BBoxQuerySchema>;

const BBoxQuerySchema = CommonQuerySchema.extend({
  by: z.literal('bbox'),
  bbox: z
    .string()
    .transform((s) => s.split(',').map(Number))
    .pipe(z.number().array()),
  fields: z.preprocess(
    (v) => (Array.isArray(v) ? v : v ? [v] : undefined),
    z.array(z.enum(fieldValues)).optional(),
  ),
  // Cap applied to each source separately (so gallery + wikimedia can return
  // up to 2 x limit; the wikimedia arm is additionally capped at
  // WIKIMEDIA_BBOX_LIMIT). Without it the whole bbox comes back — half a
  // million rows for Slovakia at z8. With it the gallery rows are picked in
  // a deterministic pseudo-random order (CRC32 of the id), which yields a
  // uniform random sample of the matched set: density-proportional, so
  // clusters keep their shape, and stable while panning, so the same
  // pictures stay selected instead of flickering between requests.
  // `ORDER BY lat` truncation, by contrast, would return a band along the
  // southern edge. The wikimedia arm stays unordered on purpose: its LIMIT
  // early-exits the spatial scan (~100x cheaper than a full scan + filesort),
  // at the price of an R-tree-ordered, spatially lumpy subset — accepted for
  // a secondary overlay that was already capped that way.
  limit: z.coerce.number().int().min(1).max(50000).optional(),
}).meta({ title: 'bbox' });

// Safety cap for the wikimedia arm in dense areas; the client also gates it by
// zoom before ever requesting it.
const WIKIMEDIA_BBOX_LIMIT = 5000;

const WikimediaBboxRowSchema = z.array(
  z.object({
    id: z.uint32(),
    lat: z.number(),
    lon: z.number(),
    rating: z.number().nullish(),
    takenAt: z.date().nullish(),
    createdAt: z.date().nullish(),
    azimuth: z.number().nullish(),
    licenseId: z.number().nullish(),
    // Commons `actor_id` of the uploader, kept as a plain number (actor ids run
    // to ~32M, well within 2^53) so colorize-by-author can bucket by it like our
    // own userId. Reported as `authorId`, never as `userId`: it indexes Commons'
    // `actor` table, not our `user` table, and the two spaces overlap in exactly
    // the low numbers both use — Commons actor 2 is a prolific uploader, and
    // Freemap user 2 is a person. It is unique per uploader within Commons, but
    // it resolves to no name from any public dump (the `actor` table is withheld
    // because it also holds anonymous editors' IPs), so it is only ever an
    // opaque bucket key.
    authorId: z.preprocess(
      (v) => (v == null ? v : Number(v)),
      z.number().int().nonnegative().nullish(),
    ),
  }),
);

const OrderByQuerySchema = CommonQuerySchema.extend({
  by: z.literal('order'),
  orderBy: z.enum(['createdAt', 'takenAt', 'rating', 'lastCommentedAt']),
  direction: z.enum(['desc', 'asc']),
}).meta({ title: 'order' });

// `author` is our userId or, for a Wikimedia photo, its Commons authorId.
const OrderRowSchema = z.object({
  id: z.number(),
  author: z.preprocess(
    (v) => (v == null ? v : Number(v)),
    z.number().int().nonnegative().nullable(),
  ),
  takenAt: z.date().nullable(),
});

const RadiusRowSchema = z.array(
  z.object({
    id: z.uint32(),
    distance: z.number(),
    takenAt: z.date().nullable(),
  }),
);

/** A listed photo with who took it and when, for the viewer to skip batches. */
function listedPicture(
  { id, author, takenAt }: z.infer<typeof OrderRowSchema>,
  wikimedia: boolean,
) {
  return {
    id,
    ...(wikimedia ? { authorId: author } : { userId: author }),
    takenAt,
  };
}

const BboxRowSchema = z.array(
  z.object({
    lat: z.number(),
    lon: z.number(),
    id: z.uint32().optional(),
    title: z.string().nullish(),
    description: z.string().nullish(),
    takenAt: z.date().nullish(),
    createdAt: z.date().nullish(),
    lastCommentedAt: z.date().nullish(),
    userId: z.uint32().nullish(),
    pano: z.boolean().nullish(),
    premium: z.boolean().nullish(),
    azimuth: z.number().nullish(),
    license: z.string().nullish(),
    rating: z.number().nullish(),
    tags: z
      .string()
      .nullish()
      .transform((t) =>
        t === undefined ? t : t === null ? [] : t.split('\n'),
      ),
    user: z.string().nullish(),
    focalLength35: z.number().nullish(),
    pitch: z.number().nullish(),
    exifAzimuth: z.number().nullish(),
    width: z.number().nullish(),
    height: z.number().nullish(),
  }),
);

type WikimediaFilter = {
  takenAtFrom?: string;
  takenAtTo?: string;
  createdAtFrom?: string;
  createdAtTo?: string;
  ratingFrom?: number;
  ratingTo?: number;
  license?: string[];
};

// Conditions on `wikimediaPicture` columns for the Wikimedia arm: the
// `capturedAt` / `uploadedAt` date ranges (a NULL date drops out of a range
// automatically, which is what we want) and the license filter, mapped from our
// license families to the raw Wikidata ids stored in `licenseId`.
function wikimediaColumnConds(f: WikimediaFilter): Sql[] {
  const c: Sql[] = [];

  if (f.takenAtFrom) {
    c.push(sql`capturedAt >= ${new Date(f.takenAtFrom)}`);
  }

  if (f.takenAtTo) {
    c.push(sql`capturedAt <= ${new Date(f.takenAtTo)}`);
  }

  if (f.createdAtFrom) {
    c.push(sql`uploadedAt >= ${new Date(f.createdAtFrom)}`);
  }

  if (f.createdAtTo) {
    c.push(sql`uploadedAt <= ${new Date(f.createdAtTo)}`);
  }

  if (f.license?.length) {
    const qids = licenseQIds(f.license);

    // No mapped id (a family with no Commons Q-id) → match nothing.
    c.push(qids.length ? sql`licenseId IN (${join(qids)})` : sql`FALSE`);
  }

  return c;
}

// Rating-range conditions against the effective Bayesian `rating` alias (which
// callers must SELECT via `wikimediaRatingSubquery`), applied in HAVING.
function ratingRangeConds(ratingFrom?: number, ratingTo?: number): Sql[] {
  const c: Sql[] = [];

  if (ratingFrom != null) {
    c.push(sql`rating >= ${ratingFrom}`);
  }

  if (ratingTo != null) {
    c.push(sql`rating <= ${ratingTo}`);
  }

  return c;
}

export type PictureFilter = z.infer<typeof CommonQuerySchema>;

export type BBox = [
  minLon: number,
  minLat: number,
  maxLon: number,
  maxLat: number,
];

export const bboxCond = ([minLon, minLat, maxLon, maxLat]: BBox) =>
  sql`MBRContains(ST_GeomFromText(${`LINESTRING(${minLon} ${minLat}, ${maxLon} ${maxLat})`}, 4326), location)`;

/**
 * Our own photos in `bbox` matching the filter, as `select` and `tail` (ORDER,
 * LIMIT) shape it. `userIds` are the filter's, merged; `viewer` sees the
 * private photos: all of them, or a user's own.
 */
function galleryBboxQuery(
  f: PictureFilter,
  bbox: BBox,
  select: readonly string[],
  { userIds, viewer }: { userIds: number[]; viewer: 'all' | number },
  tail: Sql = empty,
): Sql {
  const { tag, tagId, tagMode, ratingFrom, ratingTo } = f;

  const tags = tag ?? [];

  const licenses = f.license ?? [];

  const rated = ratingFrom != null || ratingTo != null;

  const columns =
    rated && !select.includes(ratingSubquery)
      ? [...select, ratingSubquery]
      : select;

  return sql`SELECT ${raw(columns.join(','))}
    FROM picture
    ${tagFilterJoin(tags, tagId ?? [], tagMode)}
    WHERE ${bboxCond(bbox)}
    ${f.takenAtFrom ? sql`AND takenAt >= ${new Date(f.takenAtFrom)}` : empty}
    ${f.takenAtTo ? sql`AND takenAt <= ${new Date(f.takenAtTo)}` : empty}
    ${f.createdAtFrom ? sql`AND createdAt >= ${new Date(f.createdAtFrom)}` : empty}
    ${f.createdAtTo ? sql`AND createdAt <= ${new Date(f.createdAtTo)}` : empty}
    ${f.pano == null ? empty : sql`AND pano = ${f.pano}`}
    ${f.premium == null ? empty : sql`AND premium = ${f.premium}`}
    ${userIds.length > 0 ? sql`AND userId IN (${join(userIds)})` : empty}
    ${licenses.length > 0 ? sql`AND license IN (${join(licenses)})` : empty}
    ${
      viewer === 'all'
        ? empty
        : sql`AND (picture.id NOT IN (${PRIVATE_PICTURE_IDS}) OR userId = ${viewer})`
    }
    ${tags.length === 0 && tag !== undefined ? raw('AND picture.id NOT IN (SELECT pictureId FROM pictureTag)') : empty}
    ${ratingFrom == null ? empty : sql`HAVING rating >= ${ratingFrom}`}
    ${
      ratingTo == null
        ? empty
        : sql`${raw(ratingFrom == null ? 'HAVING' : 'AND')} rating <= ${ratingTo}`
    }
    ${tail}
  `;
}

/** Wikimedia photos in `bbox` matching the filter, as `select` and `tail` shape it. */
function wikimediaBboxQuery(
  f: PictureFilter,
  bbox: BBox,
  select: readonly string[],
  tail: Sql = empty,
): Sql {
  const conds = wikimediaColumnConds(f);

  const ratingConds = ratingRangeConds(f.ratingFrom, f.ratingTo);

  const columns = [
    'ST_X(location) AS lon',
    'ST_Y(location) AS lat',
    ...select,
    ...(ratingConds.length && !select.includes(wikimediaRatingSubquery)
      ? [wikimediaRatingSubquery]
      : []),
  ];

  return sql`SELECT ${raw(columns.join(', '))}
    FROM wikimediaPicture
    WHERE ${bboxCond(bbox)}
    ${conds.length ? sql`AND ${join(conds, ' AND ')}` : empty}
    ${ratingConds.length ? sql`HAVING ${join(ratingConds, ' AND ')}` : empty}
    ${tail}`;
}

/** Serialize a DATE column for the wire: epoch seconds for protobuf, ISO string
 *  for JSON, preserving null/undefined either way. */
function toWireDate(
  v: Date | null | undefined,
  isProtobuf: boolean,
): number | string | null | undefined {
  return v == null ? v : isProtobuf ? v.getTime() / 1000 : v.toISOString();
}

// Whether the active filters exclude Wikimedia photos entirely. They carry
// date/rating/license, so those filters just narrow them; tag/author (and
// pano=true/premium=true, which no Wikimedia photo matches) have no equivalent
// and drop them.
function wikimediaExcludedByFilter(f: {
  tag?: string[];
  tagId?: number[];
  userId?: number[];
  pano?: boolean;
  premium?: boolean;
}): boolean {
  return (
    f.tag !== undefined ||
    f.tagId !== undefined ||
    (f.userId?.length ?? 0) > 0 ||
    f.pano === true ||
    f.premium === true
  );
}

const methods: {
  [name: string]: (ctx: ParameterizedContext) => Promise<void>;
} = {
  radius: byRadius,
  bbox: byBbox,
  order: byOrder,
};

export function attachGetPicturesHandler(router: RouterInstance) {
  registerPath('/gallery/pictures', {
    get: {
      summary: 'List gallery pictures with filtering',
      tags: ['gallery'],
      security: AUTH_OPTIONAL,
      parameters: [
        {
          in: 'query',
          name: 'q',
          style: 'form',
          explode: true,
          required: true,
          schema: {
            discriminator: { propertyName: 'by' },
            ...(createSchema(
              z.discriminatedUnion('by', [
                RadiusQuerySchema,
                BBoxQuerySchema,
                OrderByQuerySchema,
              ]),
            ).schema as oas31.SchemaObject),
          },
        },
      ],
      responses: {
        200: {
          content: {
            'application/json': {},
            'application/x-protobuf': {},
          },
        },
      },
    },
  });

  router.get(
    '/pictures',
    acceptValidator('application/json', 'application/x-protobuf'),
    authenticator(false, 'gallery:read'),
    async (ctx) => {
      const method = methods[ctx.query.by as string];

      if (!method) {
        ctx.throw(400, `by must be one of ${Object.keys(methods).join(', ')}`);
      }

      const acceptedType = ctx.accepts(
        'application/json',
        'application/x-protobuf',
      );

      if (acceptedType === 'application/x-protobuf' && method !== byBbox) {
        ctx.throw(406, 'protobuf response is supported only for by=bbox');
      }

      await method(ctx);
    },
  );
}

async function byRadius(ctx: ParameterizedContext) {
  let radiusQuery;

  try {
    radiusQuery = RadiusQuerySchema.parse(ctx.query);
  } catch (err) {
    ctx.throw(400, err as Error);
  }

  const {
    userId,
    tag,
    tagId,
    tagMode,
    ratingFrom,
    ratingTo,
    takenAtFrom,
    takenAtTo,
    createdAtFrom,
    createdAtTo,
    pano,
    premium,
    license,
    sources,
    lat,
    lon,
    distance,
  } = radiusQuery;

  const myUserId = ctx.state.user?.id ?? -1;
  const userIdArray = await withMergedUsers(userId || []);
  const tagArray = tag || [];
  const licenseArray = license || [];

  const includeGallery = sources.includes('gallery');

  const includeWikimedia =
    sources.includes('wikimedia') && !wikimediaExcludedByFilter(radiusQuery);

  const wmConds = wikimediaColumnConds(radiusQuery);

  const wmRatingConds = ratingRangeConds(ratingFrom, ratingTo);

  // cca 1 degree
  const minLat = lat - distance / 43;
  const maxLat = lat + distance / 43;
  const k = distance / Math.abs(Math.cos((lat * Math.PI) / 180) * 43);
  const minLon = lon - k;
  const maxLon = lon + k;

  const query = sql`SELECT picture.id, picture.takenAt,
    ST_Distance_Sphere(location, POINT(${lon}, ${lat})) / 1000 AS distance
    ${ratingFrom !== undefined || ratingTo !== undefined ? sql`, ${raw(ratingSubquery)}` : empty}
    FROM picture
    ${tagFilterJoin(tagArray, tagId ?? [], tagMode)}
    WHERE MBRContains(ST_GeomFromText(${`LINESTRING(${minLon} ${minLat}, ${maxLon} ${maxLat})`}, 4326), location)
    ${takenAtFrom ? sql`AND takenAt >= ${new Date(takenAtFrom)}` : empty}
    ${takenAtTo ? sql`AND takenAt <= ${new Date(takenAtTo)}` : empty}
    ${createdAtFrom ? sql`AND createdAt >= ${new Date(createdAtFrom)}` : empty}
    ${createdAtTo ? sql`AND createdAt <= ${new Date(createdAtTo)}` : empty}
    ${pano == null ? empty : sql`AND pano = ${pano}`}
    ${premium == null ? empty : sql`AND premium = ${premium}`}
    ${userIdArray.length > 0 ? sql`AND userId IN (${join(userIdArray)})` : empty}
    ${licenseArray.length > 0 ? sql`AND license IN (${join(licenseArray)})` : empty}
    ${
      hasRole(ctx.state.user, 'galleryModerator')
        ? empty
        : sql`AND (picture.id NOT IN (${PRIVATE_PICTURE_IDS}) OR userId = ${myUserId})`
    }
    ${tagArray.length === 0 && tag !== undefined ? raw('AND picture.id NOT IN (SELECT pictureId FROM pictureTag)') : empty}
    HAVING distance <= ${distance}
    ${ratingFrom == null ? empty : sql`AND rating >= ${ratingFrom}`}
    ${ratingTo == null ? empty : sql`AND rating <= ${ratingTo}`}
    ORDER BY distance, picture.takenAt IS NULL, picture.takenAt, picture.id
    LIMIT 1000`;

  const galleryRows = includeGallery
    ? RadiusRowSchema.parse(await pool.query<unknown>(query)).map((row) => ({
        ...row,
        source: 0,
      }))
    : [];

  const wikimediaRows = includeWikimedia
    ? RadiusRowSchema.parse(
        await pool.query<unknown>(sql`
          SELECT pageId AS id, capturedAt AS takenAt,
            ST_Distance_Sphere(location, POINT(${lon}, ${lat})) / 1000 AS distance
            ${wmRatingConds.length ? raw(`, ${wikimediaRatingSubquery}`) : empty}
          FROM wikimediaPicture
          WHERE MBRContains(ST_GeomFromText(${`LINESTRING(${minLon} ${minLat}, ${maxLon} ${maxLat})`}, 4326), location)
          ${wmConds.length ? sql`AND ${join(wmConds, ' AND ')}` : empty}
          HAVING distance <= ${distance}
          ${wmRatingConds.length ? sql`AND ${join(wmRatingConds, ' AND ')}` : empty}
          ORDER BY distance, capturedAt IS NULL, capturedAt, pageId
          LIMIT 1000`),
      ).map((row) => ({ ...row, source: 1 }))
    : [];

  // Photos from one spot (e.g. a panorama series) tie on distance; show them
  // in shooting order, undated last.
  ctx.body = [...galleryRows, ...wikimediaRows]
    .sort(
      (a, b) =>
        a.distance - b.distance ||
        Number(a.takenAt === null) - Number(b.takenAt === null) ||
        (a.takenAt?.getTime() ?? 0) - (b.takenAt?.getTime() ?? 0) ||
        a.source - b.source ||
        a.id - b.id,
    )
    .slice(0, 1000)
    .map((row) => ({ id: row.id, source: row.source }));
}

/**
 * Both sources' photos in a bbox as the query asks for them, merged, and
 * ordered for the delta encoding unless `unordered`; dates as epoch seconds
 * for a binary response, else ISO strings.
 */
export async function bboxPictures(
  ctx: ParameterizedContext,
  bboxQuery: BBoxQuery,
  isProtobuf: boolean,
  unordered = false,
) {
  const {
    bbox: [minLon = 0, minLat = 0, maxLon = 0, maxLat = 0],
    userId,
    fields,
    sources,
    limit,
  } = bboxQuery;

  const myUserId = ctx.state.user?.id ?? -1;
  const userIdArray = await withMergedUsers(userId || []);

  const includeGallery = sources.includes('gallery');

  const includeWikimedia =
    sources.includes('wikimedia') && !wikimediaExcludedByFilter(bboxQuery);

  const sqlFields: string[] = (fields ?? []).filter(
    (f) =>
      f !== 'rating' &&
      f !== 'tags' &&
      f !== 'user' &&
      f !== 'hmac' &&
      f !== 'lastCommentedAt',
  );

  sqlFields.push('ST_X(location) AS lon', 'ST_Y(location) AS lat');

  if (fields?.includes('hmac') && !sqlFields.includes('premium')) {
    sqlFields.push('premium');
  }

  // The query adds it for a rating filter.
  if (fields?.includes('rating')) {
    sqlFields.push(ratingSubquery);
  }

  if (fields?.includes('tags')) {
    sqlFields.push(`${TAG_NAMES_SUBQUERY} AS tags`);
  }

  if (fields?.includes('user')) {
    sqlFields.push(
      '(SELECT name FROM user WHERE picture.userId = user.id) AS user',
    );
  }

  if (fields?.includes('lastCommentedAt')) {
    sqlFields.push(
      '(SELECT MAX(createdAt) FROM pictureComment WHERE pictureId = picture.id AND deletedAt IS NULL) AS lastCommentedAt',
    );
  }

  const query = galleryBboxQuery(
    bboxQuery,
    [minLon, minLat, maxLon, maxLat],
    sqlFields,
    {
      userIds: userIdArray,
      viewer: hasRole(ctx.state.user, 'galleryModerator') ? 'all' : myUserId,
    },
    limit != null
      ? sql`ORDER BY CRC32(picture.id) LIMIT ${limit}`
      : unordered
        ? empty
        : raw('ORDER BY lat, lon'),
  );

  const rows = includeGallery
    ? BboxRowSchema.parse(await pool.query<unknown>(query))
    : [];

  const getRating = fields?.includes('rating');

  const getHmac = fields?.includes('hmac');

  const galleryPictures = rows.map((row) =>
    Object.assign({}, row, {
      source: 0,
      // Our own photos identify their author by `userId`; `authorId` is the
      // Wikimedia arm's field and stays absent here, so a client never has to
      // guess which id space a number came from.
      authorId: undefined,
      rating: getRating ? row.rating : undefined,
      takenAt: toWireDate(row.takenAt, isProtobuf),
      createdAt: toWireDate(row.createdAt, isProtobuf),
      lastCommentedAt: toWireDate(row.lastCommentedAt, isProtobuf),
      pano: row.pano,
      premium: row.premium,
      azimuth: row.azimuth,
      tags: row.tags,
      hmac:
        getHmac && row.premium && secret
          ? createHmac('sha256', secret).update(String(row.id)).digest('hex')
          : undefined,
    }),
  );

  // Wikimedia photos carry capturedAt/uploadedAt/authorId (imported from the
  // Commons image dump), surfaced under the same field names as our own photos
  // so the client's date/season/author colorizing works uniformly.
  const wmExtra: string[] = [];

  if (fields?.includes('takenAt')) {
    wmExtra.push('capturedAt AS takenAt');
  }

  if (fields?.includes('createdAt')) {
    wmExtra.push('uploadedAt AS createdAt');
  }

  // `userId` is the request-side selector for "who took it", shared by both
  // sources; the response splits them, because a Commons actor id must not be
  // mistaken for one of our user ids. See the WikimediaBboxRowSchema comment.
  if (fields?.includes('userId')) {
    wmExtra.push('authorId');
  }

  if (fields?.includes('azimuth')) {
    wmExtra.push('azimuth');
  }

  if (fields?.includes('license')) {
    wmExtra.push('licenseId');
  }

  // The effective rating for output; the query adds it for a rating filter.
  if (getRating) {
    wmExtra.push(wikimediaRatingSubquery);
  }

  const wikimediaRows = includeWikimedia
    ? WikimediaBboxRowSchema.parse(
        await pool.query<unknown>(
          wikimediaBboxQuery(
            bboxQuery,
            [minLon, minLat, maxLon, maxLat],
            ['pageId AS id', ...wmExtra],
            sql`LIMIT ${limit == null ? WIKIMEDIA_BBOX_LIMIT : Math.min(limit, WIKIMEDIA_BBOX_LIMIT)}`,
          ),
        ),
      )
    : [];

  const wikimediaPictures = wikimediaRows.map((row) => ({
    id: row.id,
    lat: row.lat,
    lon: row.lon,
    source: 1,
    title: undefined,
    description: undefined,
    takenAt: toWireDate(row.takenAt, isProtobuf),
    createdAt: toWireDate(row.createdAt, isProtobuf),
    lastCommentedAt: undefined,
    userId: undefined,
    authorId: row.authorId ?? undefined,
    pano: undefined,
    premium: undefined,
    azimuth: row.azimuth ?? undefined,
    // Map the raw Wikidata license id to a family the client colorizes by.
    license: row.licenseId == null ? undefined : LICENSE_Q_MAP[row.licenseId],
    rating: getRating ? row.rating : undefined,
    tags: undefined,
    user: undefined,
    hmac: undefined,
  }));

  const pictures: (
    | (typeof galleryPictures)[number]
    | (typeof wikimediaPictures)[number]
  )[] = [...galleryPictures, ...wikimediaPictures];

  // Keep the merged stream ordered so protobuf delta-encoding stays compact
  // (the gallery arm is ORDER BY lat, lon unless capped; re-sort once merged
  // or sampled).
  if (!unordered && (wikimediaPictures.length > 0 || limit != null)) {
    pictures.sort((a, b) => a.lat - b.lat || a.lon - b.lon);
  }

  return pictures;
}

/** A binary body, compressed as the client accepts once worth it. */
export async function sendBinary(
  ctx: ParameterizedContext,
  body: Buffer,
  type: string,
) {
  let payload = body;

  const encoding = ctx.acceptsEncodings('br', 'gzip', 'identity');

  ctx.vary('Accept-Encoding');

  if (payload.length >= 1024 && encoding && encoding !== 'identity') {
    if (encoding === 'br') {
      payload = await brotliCompressAsync(payload, {
        params: {
          [zlibConstants.BROTLI_PARAM_QUALITY]: 4,
        },
      });

      ctx.set('Content-Encoding', 'br');
    } else if (encoding === 'gzip') {
      payload = await gzipAsync(payload);

      ctx.set('Content-Encoding', 'gzip');
    }
  }

  ctx.type = type;
  ctx.body = payload;
}

async function byBbox(ctx: ParameterizedContext) {
  let bboxQuery;

  try {
    bboxQuery = BBoxQuerySchema.parse(ctx.query);
  } catch (err) {
    ctx.throw(400, err as Error);
  }

  const isProtobuf =
    ctx.accepts('application/json', 'application/x-protobuf') ===
    'application/x-protobuf';

  const pictures = await bboxPictures(ctx, bboxQuery, isProtobuf);

  if (!isProtobuf) {
    ctx.body = pictures;

    return;
  }

  let prevLon: number | undefined;
  let prevLat: number | undefined;

  for (const picture of pictures) {
    const lon = Math.round(picture.lon * 1e6);
    picture.lon = prevLon === undefined ? lon : lon - prevLon;
    prevLon = lon;

    const lat = Math.round(picture.lat * 1e6);
    picture.lat = prevLat === undefined ? lat : lat - prevLat;
    prevLat = lat;
  }

  const body = { pictures };

  const err = picturesResponseType.verify(body);

  if (err) {
    ctx.throw(500, err);
  }

  await sendBinary(
    ctx,
    Buffer.from(picturesResponseType.encode(body).finish()),
    'application/x-protobuf',
  );
}

async function byOrder(ctx: ParameterizedContext) {
  let orderByQuery;

  try {
    orderByQuery = OrderByQuerySchema.parse(ctx.query);
  } catch (err) {
    ctx.throw(400, err as Error);
  }

  const {
    userId,
    tag,
    tagId,
    tagMode,
    ratingFrom,
    ratingTo,
    takenAtFrom,
    takenAtTo,
    createdAtFrom,
    createdAtTo,
    orderBy,
    direction,
    pano,
    premium,
    license,
    sources,
  } = orderByQuery;

  const myUserId = ctx.state.user?.id ?? -1;
  const userIdArray = await withMergedUsers(userId || []);
  const tagArray = tag || [];
  const licenseArray = license || [];

  const includeGallery = sources.includes('gallery');

  const includeWikimedia =
    sources.includes('wikimedia') && !wikimediaExcludedByFilter(orderByQuery);

  const hv: Sql[] = [];

  const wh = hasRole(ctx.state.user, 'galleryModerator')
    ? []
    : [
        sql`(picture.id NOT IN (${PRIVATE_PICTURE_IDS}) OR userId = ${myUserId})`,
      ];

  if (ratingFrom !== undefined) {
    hv.push(sql`rating >= ${ratingFrom}`);
  }

  if (ratingTo !== undefined) {
    hv.push(sql`rating <= ${ratingTo}`);
  }

  if (takenAtFrom) {
    wh.push(sql`takenAt >= ${new Date(takenAtFrom)}`);
  }

  if (takenAtTo) {
    wh.push(sql`takenAt <= ${new Date(takenAtTo)}`);
  }

  if (createdAtFrom) {
    wh.push(sql`createdAt >= ${new Date(createdAtFrom)}`);
  }

  if (createdAtTo) {
    wh.push(sql`createdAt <= ${new Date(createdAtTo)}`);
  }

  if (pano !== undefined) {
    wh.push(sql`pano = ${pano ? 1 : 0}`);
  }

  if (premium !== undefined) {
    wh.push(sql`premium = ${premium ? 1 : 0}`);
  }

  if (userIdArray.length > 0) {
    wh.push(sql`userId IN (${join(userIdArray)})`);
  }

  if (licenseArray.length > 0) {
    wh.push(sql`license IN (${join(licenseArray)})`);
  }

  if (tagArray.length === 0 && tag !== undefined) {
    wh.push(sql`picture.id NOT IN (SELECT pictureId FROM pictureTag)`);
  }

  const query = sql`SELECT picture.id, picture.userId AS author, picture.takenAt ${
    ratingFrom !== undefined || ratingTo !== undefined || orderBy === 'rating'
      ? raw(`, ${ratingSubquery}`)
      : empty
  }
    FROM picture
    ${tagFilterJoin(tagArray, tagId ?? [], tagMode)}
    ${wh.length ? sql`WHERE ${join(wh, ' AND ')}` : empty}
    ${hv.length ? sql`HAVING ${join(hv, ' AND ')}` : empty}
    ORDER BY ${
      orderBy === 'lastCommentedAt'
        ? sql`(SELECT MAX(createdAt) FROM pictureComment WHERE pictureId = picture.id AND deletedAt IS NULL)`
        : raw(orderBy)
    } ${raw(direction)}, id ${raw(direction)}
    LIMIT 1000
  `;

  if (!includeWikimedia) {
    if (!includeGallery) {
      ctx.body = [];

      return;
    }

    ctx.body = z
      .array(OrderRowSchema)
      .parse(await pool.query<unknown>(query))
      .map((row) => listedPicture(row, false));

    return;
  }

  // Every ordering also covers the Commons photos, honouring the same date and
  // rating filters as own photos: rating from wikimediaRating, last-comment from
  // wikimediaComment, taken/upload date from wikimediaPicture (skipping rows with
  // no date). Both arms expose the order key as `ord` — and, when a rating range
  // is set, `rating` (so the UNION arms stay column-compatible) — and a UNION
  // lets the DB do the final merge-sort. `wh` already carries the date/pano/
  // premium/private conditions and `hv` the rating range (built above); the
  // Wikimedia arm re-derives the same against its own columns.
  const needRating = hv.length > 0; // hv holds only the rating-range conditions

  const wmConds = wikimediaColumnConds(orderByQuery);

  // Joined even with no conditions to filter on: a rating or comment outlives
  // the photo row the monthly import rebuilds, and listing an id whose detail
  // endpoint then 404s breaks the viewer.
  const wmJoin = sql`JOIN wikimediaPicture wp ON wp.pageId = w.pageId ${
    wmConds.length ? sql`WHERE ${join(wmConds, ' AND ')}` : empty
  }`;

  let wmArm: Sql;

  if (orderBy === 'rating') {
    // ord is the rating aggregate itself, so the rating range is a plain HAVING.
    wmArm = sql`SELECT -CAST(w.pageId AS SIGNED) AS id, ${raw(ratingExp)} AS ord,
        MAX(wp.authorId) AS author, MAX(wp.capturedAt) AS takenAt
        ${needRating ? sql`, ${raw(ratingExp)} AS rating` : empty}
        FROM wikimediaRating w ${wmJoin}
        GROUP BY w.pageId
        ${needRating ? sql`HAVING ${join(hv, ' AND ')}` : empty}
        ORDER BY ord ${raw(direction)}, w.pageId ${raw(direction)} LIMIT 1000`;
  } else if (orderBy === 'lastCommentedAt') {
    wmArm = sql`SELECT -CAST(w.pageId AS SIGNED) AS id, MAX(w.createdAt) AS ord,
        MAX(wp.authorId) AS author, MAX(wp.capturedAt) AS takenAt
        ${needRating ? raw(`, (SELECT ${ratingExp} FROM wikimediaRating WHERE pageId = w.pageId) AS rating`) : empty}
        FROM (SELECT pageId, createdAt FROM wikimediaComment WHERE deletedAt IS NULL) w ${wmJoin}
        GROUP BY w.pageId
        ${needRating ? sql`HAVING ${join(hv, ' AND ')}` : empty}
        ORDER BY ord ${raw(direction)}, w.pageId ${raw(direction)} LIMIT 1000`;
  } else {
    // createdAt → uploadedAt, takenAt → capturedAt (from the Commons image
    // dump). Tie-break on the raw `pageId` column in scan direction — NOT the
    // `-pageId` signed `id` alias. `pageId` is the PK, so it is implicitly
    // appended to the secondary date index; ordering by `(col, pageId)` in one
    // direction is then a plain index range scan that stops at LIMIT 1000.
    // Ordering by the `id` expression instead can't be served by the index and
    // forces a filesort over the whole 31M-row table (~12s). The outer UNION
    // tie-breaks on ABS(id) so this pageId order still matches the merge (see
    // there); every Wikimedia arm tie-breaks by its `pageId` for the same reason.
    const col = orderBy === 'takenAt' ? 'capturedAt' : 'uploadedAt';

    const ratingExcludesUnrated =
      (ratingFrom != null && ratingFrom > bayesM) ||
      (ratingTo != null && ratingTo < bayesM);

    if (!needRating) {
      wmArm = sql`SELECT -CAST(pageId AS SIGNED) AS id, ${raw(col)} AS ord,
            authorId AS author, capturedAt AS takenAt
          FROM wikimediaPicture
          WHERE ${join([sql`${raw(col)} IS NOT NULL`, ...wmConds], ' AND ')}
          ORDER BY ${raw(col)} ${raw(direction)}, pageId ${raw(direction)} LIMIT 1000`;
    } else if (ratingExcludesUnrated) {
      // The rating range excludes the unrated prior mean (bayesM), so only
      // *rated* photos can qualify — drive the arm off the small wikimediaRating
      // table and join back for the date, instead of a per-row rating subquery
      // over the whole picture table.
      wmArm = sql`SELECT -CAST(wp.pageId AS SIGNED) AS id, wp.${raw(col)} AS ord,
            wp.authorId AS author, wp.capturedAt AS takenAt,
            ${raw(ratingExp)} AS rating
          FROM wikimediaRating w
          JOIN wikimediaPicture wp ON wp.pageId = w.pageId
          WHERE ${join([sql`wp.${raw(col)} IS NOT NULL`, ...wmConds], ' AND ')}
          GROUP BY wp.pageId
          HAVING ${join(hv, ' AND ')}
          ORDER BY ord ${raw(direction)}, wp.pageId ${raw(direction)} LIMIT 1000`;
    } else {
      // The range includes the prior mean, so unrated photos (rating = bayesM)
      // pass; scanning the date index, the leading rows mostly satisfy HAVING,
      // so the correlated rating subquery is evaluated for only a short prefix
      // before LIMIT.
      wmArm = sql`SELECT -CAST(pageId AS SIGNED) AS id, ${raw(col)} AS ord,
            authorId AS author, capturedAt AS takenAt,
            ${raw(wikimediaRatingSubquery)}
          FROM wikimediaPicture
          WHERE ${join([sql`${raw(col)} IS NOT NULL`, ...wmConds], ' AND ')}
          HAVING ${join(hv, ' AND ')}
          ORDER BY ${raw(col)} ${raw(direction)}, pageId ${raw(direction)} LIMIT 1000`;
    }
  }

  const arms: Sql[] = [];

  if (includeGallery) {
    const ownOrd =
      orderBy === 'rating'
        ? raw(
            `(SELECT ${ratingExp} FROM pictureRating WHERE pictureId = picture.id)`,
          )
        : orderBy === 'lastCommentedAt'
          ? sql`(SELECT MAX(createdAt) FROM pictureComment WHERE pictureId = picture.id AND deletedAt IS NULL)`
          : raw(orderBy);

    // Same filters as the non-UNION query: `wh` (private guard + date/pano/
    // premium) and `hv` (rating range, needing the rating subquery selected).
    // `author` and `takenAt` come right after `ord` in every arm, before the
    // optional `rating`, so the UNION's columns line up.
    arms.push(sql`SELECT picture.id AS id, ${ownOrd} AS ord,
      picture.userId AS author, picture.takenAt AS takenAt
      ${needRating ? raw(`, ${ratingSubquery}`) : empty}
      FROM picture
      ${wh.length ? sql`WHERE ${join(wh, ' AND ')}` : empty}
      ${hv.length ? sql`HAVING ${join(hv, ' AND ')}` : empty}
      ORDER BY ord ${raw(direction)}, id ${raw(direction)}
      LIMIT 1000`);
  }

  arms.push(wmArm);

  // Tie-break the merge on ABS(id), not the signed id: each arm orders its own
  // ties by its natural PK in scan direction (Wikimedia pageId, gallery picture
  // id), and ABS(id) reproduces exactly that order (= pageId for the negated
  // Wikimedia ids, = id for the positive gallery ids). So every arm's LIMIT 1000
  // keeps precisely the rows this merged top-1000 selects at a shared `ord` —
  // whereas ordering by the signed id would rank Wikimedia ties in the opposite
  // direction to how each arm truncated them.
  const rows = z.array(OrderRowSchema).parse(
    await pool.query<unknown>(sql`
      SELECT id, author, takenAt FROM (
        ${join(
          arms.map((arm) => sql`(${arm})`),
          ' UNION ALL ',
        )}
      ) AS t
      ORDER BY ord ${raw(direction)}, ABS(id) ${raw(direction)}
      LIMIT 1000`),
  );

  // Wikimedia ids are negated here.
  ctx.body = rows.map((row) => listedPicture(row, row.id < 0));
}
