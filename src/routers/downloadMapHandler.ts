import { unlink } from 'node:fs/promises';
import { type ClientHttp2Session, connect } from 'node:http2';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import type { RouterInstance } from '@koa/router';
import type { Tile } from '@mapbox/tilebelt';
import { bbox } from '@turf/bbox';
import center from '@turf/center';
import type { Feature, MultiPolygon, Polygon } from 'geojson';
import type { Logger } from 'pino';
import sql from 'sql-template-tag';
import z from 'zod';
import { authenticator } from '../authenticator.js';
import { runInTransaction } from '../database.js';
import { type DownloadableMap, downloadableMaps } from '../downloadableMaps.js';
import { calculateTiles, countTiles } from '../downloadTiles.js';
import { getEnv } from '../env.js';
import { appLogger } from '../logger.js';
import { pickLanguage, sendMail } from '../mailer.js';
import { esc, htmlLink, htmlPage, htmlPara, htmlSmall } from '../mailHtml.js';
import { AUTH_REQUIRED, registerPath } from '../openapi.js';
import { acceptValidator } from '../requestValidators.js';
import { fetchLicenses, TileCodeCollector } from '../tileAttribution.js';

const CONCURRENCY = 8;

const MAIL_TIMEOUT_MS = 30_000;

const countingUsers = new Set<number>();

type Combo = {
  subject: string;
  body: string;
};

type Translation = {
  success: Combo & { credits: string };
  error: Combo;
};

const translations: Record<string, Translation> = {
  en: {
    success: {
      subject: 'Freemap Map Download',
      body: 'Your map is ready at {URL} for 24 hours.',
      credits:
        'Sources — please keep this credit with the map wherever you share or publish it:',
    },
    error: {
      subject: 'Freemap Map Download Error',
      body:
        'An error occurred during your map download. ' +
        'Your credits have been refunded. ' +
        'Please try again later or contact support if the problem persists.',
    },
  },
  sk: {
    success: {
      subject: 'Stiahnutie mapy Freemap',
      body: 'Vaša mapa je pripravená na stiahnutie na {URL} počas 24 hodín.',
      credits:
        'Zdroje — pri zdieľaní alebo zverejnení mapy prosím uveďte tento zoznam:',
    },
    error: {
      subject: 'Chyba pri sťahovaní mapy Freemap',
      body:
        'Pri sťahovaní vašej mapy nastala chyba. ' +
        'Vaše kredity boli vrátené. ' +
        'Prosím skúste to znovu neskôr, alebo kontaktujte podporu, ak problém pretrváva.',
    },
  },
  cs: {
    success: {
      subject: 'Stažení mapy Freemap',
      body: 'Vaše mapa je připravena ke stažení na {URL} po dobu 24 hodin.',
      credits:
        'Zdroje — při sdílení nebo zveřejnění mapy prosím uveďte tento seznam:',
    },
    error: {
      subject: 'Chyba při stahování mapy Freemap',
      body:
        'Při stahování vaší mapy došlo k chybě. ' +
        'Vaše kredity byly vráceny. ' +
        'Zkuste to znovu prosím později, nebo kontaktujte podporu, pokud problém přetrvává.',
    },
  },
  pl: {
    success: {
      subject: 'Pobranie mapy Freemap',
      body: 'Twoja mapa jest gotowa do pobrania pod adresem {URL} przez 24 godziny.',
      credits:
        'Źródła — udostępniając lub publikując mapę, prosimy zachować tę informację:',
    },
    error: {
      subject: 'Błąd pobierania mapy Freemap',
      body:
        'Wystąpił błąd podczas pobierania mapy. ' +
        'Twoje kredyty zostały zwrócone. ' +
        'Spróbuj ponownie później lub skontaktuj się z pomocą, jeśli problem będzie się powtarzał.',
    },
  },
  hu: {
    success: {
      subject: 'Freemap térkép letöltése',
      body: 'A térképed készen áll letöltésre a következő címen: {URL} 24 órán keresztül.',
      credits:
        'Források — a térkép megosztásakor vagy közzétételekor kérjük, tüntesd fel ezt a listát:',
    },
    error: {
      subject: 'Hiba a Freemap térkép letöltésekor',
      body:
        'Hiba történt a térkép letöltése során. ' +
        'A kreditjeid visszakerültek. ' +
        'Kérjük, próbáld meg később újra, vagy vedd fel a kapcsolatot a támogatással, ha a probléma fennáll.',
    },
  },
  it: {
    success: {
      subject: 'Download mappa Freemap',
      body: 'La tua mappa è pronta per il download a {URL} per 24 ore.',
      credits:
        'Fonti — se condividi o pubblichi la mappa, per favore mantieni questa attribuzione:',
    },
    error: {
      subject: 'Errore nel download della mappa Freemap',
      body:
        'Si è verificato un errore durante il download della tua mappa. ' +
        'I tuoi crediti sono stati rimborsati. ' +
        'Per favore riprova più tardi o contatta l’assistenza se il problema persiste.',
    },
  },
  de: {
    success: {
      subject: 'Freemap Karten-Download',
      body: 'Ihre Karte steht zum Download bereit unter {URL} für 24 Stunden.',
      credits:
        'Quellen — bitte geben Sie diese Angaben an, wenn Sie die Karte weitergeben oder veröffentlichen:',
    },
    error: {
      subject: 'Fehler beim Freemap Karten-Download',
      body:
        'Beim Download Ihrer Karte ist ein Fehler aufgetreten. ' +
        'Ihre Guthaben wurden zurückerstattet. ' +
        'Bitte versuchen Sie es später erneut oder wenden Sie sich an den Support, falls das Problem weiterhin besteht.',
    },
  },
  sl: {
    success: {
      subject: 'Prenos zemljevida Freemap',
      body: 'Vaš zemljevid je pripravljen za prenos na {URL} 24 ur.',
      credits:
        'Viri — ob deljenju ali objavi zemljevida prosimo navedite ta seznam:',
    },
    error: {
      subject: 'Napaka pri prenosu zemljevida Freemap',
      body:
        'Pri prenosu vašega zemljevida je prišlo do napake. ' +
        'Vaši krediti so bili vrnjeni. ' +
        'Poskusite znova pozneje ali se obrnite na podporo, če se težava ponavlja.',
    },
  },
  fr: {
    success: {
      subject: 'Téléchargement de la carte Freemap',
      body: 'Votre carte est prête à être téléchargée sur {URL} pendant 24 heures.',
      credits:
        'Sources — merci de conserver cette attribution partout où vous partagez ou publiez la carte :',
    },
    error: {
      subject: 'Erreur lors du téléchargement de la carte Freemap',
      body:
        'Une erreur est survenue lors du téléchargement de votre carte. ' +
        'Vos crédits ont été remboursés. ' +
        'Veuillez réessayer plus tard ou contacter l’assistance si le problème persiste.',
    },
  },
  es: {
    success: {
      subject: 'Descarga del mapa de Freemap',
      body: 'Su mapa está listo para descargar en {URL} durante 24 horas.',
      credits:
        'Fuentes: mantenga esta atribución dondequiera que comparta o publique el mapa:',
    },
    error: {
      subject: 'Error en la descarga del mapa de Freemap',
      body:
        'Se ha producido un error al descargar su mapa. ' +
        'Sus créditos se han reembolsado. ' +
        'Vuelva a intentarlo más tarde o póngase en contacto con el soporte si el problema persiste.',
    },
  },
};

const PositionSchema = z.tuple([
  z.number().min(-180).max(180),
  z.number().min(-90).max(90),
]);
const LinearRingSchema = z.array(PositionSchema);
const PolygonCoordsSchema = z.array(LinearRingSchema);

const GeoJSONGeometrySchema = z.union([
  z.object({
    type: z.literal('Polygon'),
    coordinates: PolygonCoordsSchema,
  }),
  z.object({
    type: z.literal('MultiPolygon'),
    coordinates: z.array(PolygonCoordsSchema),
  }),
]);

const GeoJSONFeatureSchema = z.object({
  type: z.literal('Feature'),
  geometry: GeoJSONGeometrySchema,
  properties: z.record(z.string(), z.unknown()).nullable(),
});

const DownloadBodySchema = z.strictObject({
  map: z.string().nonempty(),
  format: z.enum(['mbtiles', 'sqlitedb']),
  minZoom: z.number().int().min(0),
  maxZoom: z.number().int().min(0).max(20),
  boundary: GeoJSONFeatureSchema,
  name: z.string(),
  // Ignored, for clients that still send it: the link goes to the account's
  // verified address.
  email: z.unknown().optional(),
  scale: z.number().int().min(1).max(4).optional(),
  // a shading map's, as the web client's `serializeShading` writes it; the
  // cap is nginx's 8k request line, which the same URL meets on screen
  shading: z
    .strictObject({
      spec: z.string().nonempty().max(8000),
      opaque: z.boolean(),
      // the surface model alone, or with the terrain model elsewhere; absent,
      // the terrain model
      model: z.enum(['dsm', 'dsm-dtm']).optional(),
    })
    .optional(),
});

const DownloadableMapsSchema = z.array(
  z.object({ type: z.string(), creditsPerMTile: z.number() }),
);

const downloadableMapPrices: z.infer<typeof DownloadableMapsSchema> =
  downloadableMaps.map(({ type, creditsPerMTile }) => ({
    type,
    creditsPerMTile,
  }));

export function attachDownloadMapHandler(router: RouterInstance) {
  registerPath('/downloadableMaps', {
    get: {
      summary:
        'List the maps an offline package can be made of, with their prices',
      tags: ['offline-maps'],
      responses: {
        200: {
          content: { 'application/json': { schema: DownloadableMapsSchema } },
        },
      },
    },
  });

  // The web client offers exactly these, in its export and its offline maps.
  router.get(
    '/downloadableMaps',
    acceptValidator('application/json'),
    (ctx) => {
      ctx.body = downloadableMapPrices;
    },
  );

  registerPath('/downloadMap', {
    post: {
      summary:
        'Request an offline map tile package download (async, costs credits)',
      tags: ['offline-maps'],
      security: AUTH_REQUIRED,
      responses: {
        204: {},
        400: {},
        401: {},
        403: { description: 'The account has no verified email' },
        409: { description: 'Not enough credit' },
        429: { description: 'Another request of the user is being prepared' },
      },
    },
  });

  router.post('/downloadMap', authenticator(true), async (ctx) => {
    let body;

    try {
      body = DownloadBodySchema.parse(ctx.request.body);
    } catch (err) {
      return ctx.throw(400, err as Error);
    }

    const user = ctx.state.user!;

    const translation =
      translations[pickLanguage(ctx, user.language, translations)]!;

    const listed = downloadableMaps.find(({ type }) => type === body.map);

    if (!listed) {
      ctx.throw(400, 'invalid map');
      return;
    }

    if (Boolean(listed.shading) !== Boolean(body.shading)) {
      ctx.throw(400, 'shading goes with a shading map only');
      return;
    }

    const { minZoom, maxZoom, boundary, scale, name, format } = body;

    const email = user.mailableEmail;

    if (!email) {
      ctx.throw(403, 'no verified email');
      return;
    }

    // Past its range a map answers 404, which is no tile.
    if (
      minZoom > maxZoom ||
      minZoom < listed.minZoom ||
      maxZoom > listed.maxNativeZoom
    ) {
      ctx.throw(400, 'zoom out of the map range');
      return;
    }

    if (scale && scale !== 1 && !listed.extraScales?.includes(scale)) {
      ctx.throw(400, 'scale not offered by the map');
      return;
    }

    // An opaque shading is a base map; one that shows through needs alpha.
    const shadingFormat = body.shading?.opaque ? 'jpg' : 'png';

    const map: DownloadableMap = body.shading
      ? {
          ...listed,
          url: `${modelUrl(listed.url, body.shading.model)}?format=${shadingFormat}&shading=${encodeURIComponent(body.shading.spec)}`,
          overlay: !body.shading.opaque,
          tileFormat: shadingFormat,
        }
      : listed;

    // One at a time each, as it takes seconds for a large area.
    if (countingUsers.has(user.id)) {
      ctx.throw(429, 'another map download is being prepared');
      return;
    }

    countingUsers.add(user.id);

    let counted: Awaited<ReturnType<typeof countTiles>>;

    try {
      counted = await countTiles(
        boundary,
        minZoom,
        maxZoom,
        // What the credits pay for; charged off their current amount below.
        Math.floor((user.credits * 1_000_000) / listed.creditsPerMTile),
      );
    } finally {
      countingUsers.delete(user.id);
    }

    if (counted === 'overLimit') {
      ctx.throw(409, 'not enough credit');
      return;
    }

    if (counted === 'tooComplex') {
      ctx.throw(400, 'area too large or too detailed');
      return;
    }

    const totalTiles = counted;

    // A shading terrain-tiles can't read fails every tile; refuse it before
    // charging rather than refund it after.
    if (body.shading) {
      const first = (await calculateTiles(boundary, minZoom, minZoom).next())
        .value;

      if (first) {
        const [x, y, z] = first;

        const res = await fetch(
          map.url
            .replace('{x}', String(x))
            .replace('{y}', String(y))
            .replace('{z}', String(z)),
          { signal: AbortSignal.timeout(30_000) },
        );

        await res.body?.cancel();

        if (res.status !== 200 && res.status !== 404) {
          ctx.throw(400, `invalid shading (${res.status})`);
          return;
        }
      }
    }

    const price = Math.ceil((totalTiles / 1_000_000) * map.creditsPerMTile);

    const insertId = await runInTransaction(async (conn) => {
      let [{ credits }] = await conn.query<{ credits: number }[]>(
        sql`SELECT credits FROM user WHERE id = ${user.id} FOR UPDATE`,
      );

      credits -= price;

      if (credits < 0) {
        ctx.throw(409, 'not enough credit');
      }

      await conn.query<unknown>(
        sql`UPDATE user SET credits = ${credits} WHERE id = ${user.id}`,
      );

      const { insertId } = await conn.query<{ insertId: number }>(
        sql`INSERT INTO blockedCredit SET amount = ${price}, userId = ${user.id}`,
      );

      return insertId;
    });

    const logger = appLogger.child({
      module: 'downloadMap',
      reqId: ctx.reqId,
    });

    (async () => {
      let refund = false;

      try {
        await download(
          map,
          format,
          minZoom,
          maxZoom,
          boundary,
          scale,
          name,
          email,
          totalTiles,
          logger,
          translation.success,
        );
      } catch (err) {
        logger.error(
          { err },
          'Error during map download, sending email notification.',
        );

        refund = true;

        // Neither failing nor stalling may hold up the refund below.
        try {
          await sendMail(
            email,
            translation.error.subject,
            translation.error.body,
            { timeoutMs: MAIL_TIMEOUT_MS },
          );
        } catch (err) {
          logger.error({ err }, 'Map download error mail failed.');
        }
      }

      await runInTransaction(async (conn) => {
        if (refund) {
          await conn.query<unknown>(
            sql`UPDATE user SET credits = credits + ${price} WHERE id = ${user.id}`,
          );
        }

        await conn.query<unknown>(
          sql`DELETE FROM blockedCredit WHERE id = ${insertId}`,
        );
      });

      logger.info('Map download complete.');
    })().catch((err) => {
      logger.error({ err }, 'Error during map download cleanup.');
    });

    ctx.status = 204;
  });
}

async function download(
  map: DownloadableMap,
  format: 'mbtiles' | 'sqlitedb',
  minZoom: number,
  maxZoom: number,
  boundary: Feature<Polygon | MultiPolygon>,
  scale: number | undefined,
  name: string,
  email: string,
  totalTiles: number,
  logger: Logger,
  translation: Translation['success'],
) {
  // Up front, so a renderer that can't say what its tiles credit fails the job
  // before any file or tile exists rather than after.
  const licenses =
    'licensesUrl' in map ? await fetchLicenses(map.licensesUrl) : undefined;

  const collector = licenses && new TileCodeCollector();

  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');

  const safeName = name
    .replace(/[^ \p{L}\p{N}._-]+/gu, '_')
    .replace(/^[. ]+|[. ]+$/g, '');

  const dbName = safeName ? `${safeName}-${timestamp}` : timestamp;

  const filename = `${getEnv('MBTILES_DIR')}/${dbName}.${format}`;

  const db = new DatabaseSync(filename);

  // The partial file goes unless the download completes, closed first: the
  // stack runs last in, first out; disposing a closed database is a no-op.
  await using discard = new AsyncDisposableStack();

  // Failing, it would bury the download's own error in a SuppressedError.
  discard.defer(() => unlink(filename).catch(() => undefined));

  discard.use(db);

  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = WAL;
  `);

  const cntr = center(boundary);

  if (format === 'mbtiles') {
    db.exec(`
    CREATE TABLE IF NOT EXISTS metadata (
      name TEXT,
      value TEXT
    );

    CREATE TABLE IF NOT EXISTS tiles (
      zoom_level INTEGER,
      tile_column INTEGER,
      tile_row INTEGER,
      tile_data BLOB,
      PRIMARY KEY (zoom_level, tile_column, tile_row)
    );

    CREATE UNIQUE INDEX IF NOT EXISTS metadata_index ON metadata (name);
  `);

    const combo = sql`INSERT INTO metadata (name, value) VALUES
      ('name', ${name}),
      ('format', ${map.tileFormat ?? 'jpg'}),
      ('type', ${map.overlay ? 'overlay' : 'baselayer'}),
      ('version', '1.0'),
      ('description', 'Downloaded map tiles from www.freemap.sk'),
      ('minzoom', ${minZoom}),
      ('maxzoom', ${maxZoom}),
      ('bounds', ${bbox(boundary).join(',')})`;

    // Text, as the column is: node:sqlite binds every number as REAL, "8.0".
    db.prepare(combo.sql).run(...combo.values.map(String));
  } else if (format === 'sqlitedb') {
    db.exec(
      `
        CREATE TABLE tiles (x INTEGER, y INTEGER, z INTEGER, s INTEGER, image BLOB, PRIMARY KEY (x, y, z, s));
        CREATE TABLE info (minzoom INTEGER, maxzoom INTEGER, tilesize INTEGER, center_x DOUBLE, center_y DOUBLE, zooms TEXT, provider INTEGER);
        -- The format has no place for credits; this borrows MBTiles' shape so
        -- the file at least carries them.
        CREATE TABLE metadata (name TEXT PRIMARY KEY, value TEXT);
      `,
    );

    const min = 17 - maxZoom;
    const max = 17 - minZoom;

    const zooms = Array.from({ length: max - min + 1 }, (_, i) => max - i).join(
      ';',
    );

    const combo = sql`
      INSERT INTO info (minzoom, maxzoom, tilesize, center_x, center_y, zooms, provider)
        VALUES (${max}, ${min}, ${256 * (scale ?? 1)}, ${cntr.geometry.coordinates[1]}, ${cntr.geometry.coordinates[0]}, ${zooms}, 0)
    `;

    db.prepare(combo.sql).run(...(combo.values as SQLInputValue[]));
  } else {
    throw new Error(`Unsupported format: ${format}`);
  }

  const stmt = db.prepare(
    format === 'mbtiles'
      ? `INSERT INTO tiles (zoom_level, tile_column, tile_row, tile_data) VALUES (?, ?, ?, ?)`
      : `INSERT INTO tiles (z, x, y, image, s) VALUES (?, ?, ?, ?, 0)`,
  );

  const it = calculateTiles(boundary, minZoom, maxZoom);

  let downloadedCount = 0;
  let logTs = 0;
  let closing = false;

  let client!: ClientHttp2Session;

  let attribution: string;

  const handleGoaway = () => {
    if (!closing) {
      client = connect(new URL(map.url).origin);
      client.once('goaway', handleGoaway);
    }
  };

  handleGoaway();

  async function downloadTile(tile: Tile) {
    const [x, y, z] = tile;

    const [path, query] = map.url
      .replace('{x}', x.toString())
      .replace('{y}', y.toString())
      .replace('{z}', z.toString())
      .split('?');

    // the scale goes on the path, ahead of any query
    const url = new URL(
      path +
        (scale && map.extraScales?.includes(scale) ? `@${scale}x` : '') +
        (query === undefined ? '' : `?${query}`),
    );

    let buffer: Buffer<ArrayBufferLike>;

    let statusCode = 0;

    let codes: string | undefined;

    for (let i = 0; ; i++) {
      try {
        buffer = await new Promise<Buffer>((resolve, reject) => {
          const req = client.request({
            ':path': url.pathname + url.search,
            ':method': 'GET',
          });

          req.on('response', (headers) => {
            statusCode = Number(headers[':status']);

            const header = headers['x-attribution'];

            codes = Array.isArray(header) ? header.join(' ') : header;

            if (statusCode !== 200 && statusCode !== 404) {
              reject(new Error(`Unexpected status code: ${statusCode}`));
              req.close();
            }
          });

          const chunks: Buffer[] = [];

          req.on('data', (chunk: Buffer) => chunks.push(chunk));

          req.on('end', () => {
            resolve(Buffer.concat(chunks));
          });

          req.on('error', (err) => {
            reject(err);
          });

          req.end();
        });

        break;
      } catch (err) {
        if (
          i < 5 &&
          err instanceof Error &&
          'code' in err &&
          typeof err.code === 'string' &&
          [
            'ERR_HTTP2_STREAM_ERROR',
            'ERR_HTTP2_INVALID_SESSION',
            'ERR_HTTP2_GOAWAY_SESSION',
          ].includes(err.code)
        ) {
          logger.warn(
            { code: err.code },
            `${err.code}; retrying download (${i + 1}/5)`,
          );

          await sleep(i * 100);
        } else {
          throw err;
        }
      }
    }

    downloadedCount++;

    // a 404 paints nothing, so it has nothing to credit
    if (statusCode === 200) {
      collector?.add(codes);
    }

    if (Date.now() - logTs > 1_000) {
      logger.info('Downloaded tiles: %d/%d', downloadedCount, totalTiles);

      logTs = Date.now();
    }

    // its body is an error message, not an image
    if (statusCode === 404) {
      return;
    }

    if (format === 'mbtiles') {
      stmt.run(z, x, (1 << z) - 1 - y, buffer);
    } else {
      stmt.run(17 - z, x, y, buffer);
    }
  }

  try {
    const active: Promise<void>[] = [];

    const start = (tile: Tile) => {
      const downloading = downloadTile(tile);

      downloading.catch(() => {
        // The race below sees it; until then it must not end the process.
      });

      active.push(downloading);
    };

    for (let i = 0; i < CONCURRENCY; i++) {
      const { done, value } = await it.next();

      if (done) {
        break;
      }

      start(value);
    }

    while (active.length) {
      const finishedIndex = await Promise.race(
        active.map((p, idx) => p.then(() => idx)),
      );

      active.splice(finishedIndex, 1);

      const { done, value } = await it.next();

      if (!done) {
        start(value);
      }
    }

    attribution =
      'attribution' in map
        ? map.attribution
        : collector!.credits(licenses!).join(', ');

    db.prepare(
      `INSERT INTO metadata (name, value) VALUES ('attribution', ?)`,
    ).run(attribution);

    db.close();

    discard.move();
  } finally {
    closing = true;

    client.close();
  }

  logger.info('Map download successful, sending email notification.');

  // For an export the mail is the only moment the user is present, so it is
  // the one place the credits are sure to reach them.
  // The map is built: a failed or stalled mail is logged, not taken for a
  // failed download that would refund it.
  try {
    const url = `${getEnv('MBTILES_URL_PREFIX')}/${encodeURIComponent(dbName)}.${format}`;

    await sendMail(
      email,
      translation.subject,
      `${translation.body.replace('{URL}', () => url)}\n\n${translation.credits}\n${attribution}`,
      {
        timeoutMs: MAIL_TIMEOUT_MS,
        html: htmlPage([
          htmlPara(esc(translation.body).replace('{URL}', () => htmlLink(url))),
          htmlSmall(`${esc(translation.credits)}<br>${esc(attribution)}`),
        ]),
      },
    );
  } catch (err) {
    logger.error({ err }, 'Map download success mail failed.');
  }
}

/** terrain-tiles' route for the model: its name ahead of the shading's. */
function modelUrl(url: string, model: 'dsm' | 'dsm-dtm' | undefined) {
  return model ? url.replace('/hillshade/', `/${model}/hillshade/`) : url;
}
