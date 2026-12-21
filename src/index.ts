import { readFileSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import Router from '@koa/router';
import cors from 'kcors';
import Koa from 'koa';
import koaBody from 'koa-body';
import websockify from 'koa-websocket';
import { createDocument } from 'zod-openapi';
import { initDatabase } from './database.js';
import { getEnv, getEnvInteger } from './env.js';
import { startEventFilterMail } from './eventFilterMail.js';
import { Sentry } from './instrument.js';
import { appLogger } from './logger.js';
import { attachMapCatalogHandler } from './mapCatalog.js';
import { paths } from './openapi.js';
import { nanoid } from './randomId.js';
import { requestLogger } from './requestLogger.js';
import { authRouter } from './routers/auth/index.js';
import { trackingRouter } from './routers/deviceTracking/index.js';
import { attachDownloadMapHandler } from './routers/downloadMapHandler.js';
import { eventFiltersRouter } from './routers/eventFilters/index.js';
import { eventsRouter } from './routers/events/index.js';
import { feedbackRouter } from './routers/feedback/index.js';
import { galleryRouter } from './routers/gallery/index.js';
import { attachPostGarminCourses } from './routers/garminCoursesHandler.js';
import { attachGeoIp } from './routers/geoip.js';
import { geotoolsRouter } from './routers/geotools/index.js';
import { attachGetUsers } from './routers/getUsersHandler.js';
import { mailWatchRouter } from './routers/mailWatch/index.js';
import { locusRouter, oruxRouter } from './routers/mapApps/index.js';
import { mapsRouter } from './routers/maps/index.js';
import { attachOsmGpxHandlers } from './routers/osmGpxHandler.js';
import { placesRouter } from './routers/places/index.js';
import { reportsRouter } from './routers/reports/index.js';
import { attachStravaHandlers } from './routers/stravaHandler.js';
import { attachTileProxyHandler } from './routers/tileProxyHandler.js';
import { tracklogsRouter } from './routers/tracklogs/index.js';
import { weatherRouter } from './routers/weather/index.js';
import { attachWmsProxyHandler } from './routers/wmsProxyHandler.js';
import { attachWmsTileHandler } from './routers/wmsTileHandler.js';
import { startSocketDeviceTracking } from './socketDeviceTracking.js';
import { labelNewTags } from './tagLabeler.js';
import { attachWs } from './ws.js';

await initDatabase();

startEventFilterMail();

labelNewTags();

const logger = appLogger.child({ module: 'app' });

const app = new Koa();

// Forwards errors emitted by Koa (rethrown by requestLogger after logging)
// to Sentry. No-op when SENTRY_DSN is unset. Client errors (ctx.throw's 4xx)
// are filtered in beforeSend.
Sentry.setupKoaErrorHandler(app);

const wsApp = websockify(app);

const httpHostname = getEnv('HTTP_HOSTNAME', '127.0.0.1');

const httpPort = getEnvInteger('HTTP_PORT', 0);

if (httpPort) {
  const httpServer = createServer(wsApp.callback());

  wsApp.ws.listen({ server: httpServer });

  httpServer.listen(httpPort, httpHostname, () => {
    logger.info(`Freemap v3 HTTP API listening on port ${httpPort}.`);
  });
}

const httpsHostname = getEnv('HTTPS_HOSTNAME', '127.0.0.1');

const httpsPort = getEnvInteger('HTTPS_PORT', 0);

if (httpsPort) {
  const httpsOptions = {
    key: readFileSync(getEnv('HTTP_SSL_KEY')),
    cert: readFileSync(getEnv('HTTP_SSL_CERT')),
  };

  const httpsServer = createSecureServer(httpsOptions, wsApp.callback());

  wsApp.ws.listen({ server: httpsServer });

  httpsServer.listen(httpsPort, httpsHostname, () => {
    logger.info(`Freemap v3 HTTPS API listening on port ${httpsPort}.`);
  });
}

// A streamed response legitimately carries 11 `close` listeners: Sentry's
// request span, pino-http, Koa's finish tracking and seven from the
// `Stream.pipeline` Koa pipes the body through. That trips Node's default
// limit of 10 and logged a MaxListenersExceededWarning every few seconds. It
// is no leak — each listener goes with its response — so raise the limit per
// response. Node checks it as each listener is added, so this only has to run
// before the 11th; Sentry's own listeners come earlier and stay well below.
app.use((ctx, next) => {
  ctx.res.setMaxListeners(20);

  return next();
});

app.use(
  requestLogger({
    base: { module: 'koa' },
    // Default is a per-process counter, which repeats across restarts and
    // workers; a random id keeps `req.id` unique so a single request can be
    // grepped across log lines.
    genReqId: () => nanoid(),
    serializers: {
      req(req) {
        return {
          id: req.id,
          method: req.method,
          // A calendar feed's token is long-lived; keep it out of the logs.
          url: req.url?.replace(/([?&]authToken=)[^&]*/, '$1…'),
          userAgent: req.headers['user-agent'],
        };
      },
      res(res) {
        return {
          id: res.id,
          statusCode: res.statusCode,
        };
      },
      err(err) {
        return {
          id: err.id,
          type: err.type,
          message: err.message,
          stack: err.stack,
        };
      },
    },
  }),
);

// requestLogger only exposes `ctx.log`; surface the request id it generated
// so handlers that build their own logger for detached work (downloadMap,
// deleteUser, postPictureComment) can correlate it back to the request.
app.use((ctx, next) => {
  ctx.reqId = String(ctx.req.id);

  return next();
});

app.use(
  cors({
    origin: (ctx) =>
      !ctx.header.origin
        ? ''
        : /\.freemap\.(sk|eu)(:\d+)?$/.test(ctx.header.origin) ||
            ctx.header.origin === 'https://freemap.bigware.sk'
          ? ctx.header.origin
          : '',
  }),
);

app.use((ctx, next) => {
  if (ctx.request.header['content-type']?.startsWith('application/geo+json')) {
    ctx.request.header['content-type'] = 'application/json';
  }

  return next();
});

app.use(
  koaBody({
    jsonLimit: '16mb',
    multipart: true,
    jsonTypes: ['application/json', 'application/geo+json'],
    // Preserve the raw request body (at `ctx.request.rawBody`) so the Polar
    // webhook handler can verify the Standard Webhooks signature.
    includeUnparsed: true,
    // A malformed/truncated multipart body or an empty-file upload makes
    // formidable (and the JSON parser) throw while parsing the request body.
    // These are client errors — bots probing /cgi-bin/... paths, truncated
    // uploads — not server faults, so surface the parser's own httpCode
    // (400 for these) instead of letting them bubble up as unhandled 500s
    // that flood Sentry (ctx.throw's 4xx are filtered in beforeSend).
    onError(err, ctx) {
      const httpCode = (err as { httpCode?: number }).httpCode;

      ctx.throw(typeof httpCode === 'number' ? httpCode : 400, err.message);
    },
  }),
);

// remove tmp uploaded files
app.use(async (ctx, next) => {
  await next();

  if (ctx.request.files) {
    const proms = [];

    for (const field of Object.keys(ctx.request.files)) {
      const files = ctx.request.files[field];

      for (const file of Array.isArray(files) ? files : [files]) {
        proms.push(unlink(file.filepath));
      }
    }
    await Promise.all(proms);
  }
});

const router = new Router();

router.use(
  '/tracklogs',
  tracklogsRouter.routes(),
  tracklogsRouter.allowedMethods(),
);

router.use('/gallery', galleryRouter.routes(), galleryRouter.allowedMethods());

router.use('/auth', authRouter.routes(), authRouter.allowedMethods());

router.use(
  '/geotools',
  geotoolsRouter.routes(),
  geotoolsRouter.allowedMethods(),
);

router.use(
  '/tracking',
  trackingRouter.routes(),
  trackingRouter.allowedMethods(),
);

router.use('/maps', mapsRouter.routes(), mapsRouter.allowedMethods());

router.use('/events', eventsRouter.routes(), eventsRouter.allowedMethods());

router.use(
  '/event-filters',
  eventFiltersRouter.routes(),
  eventFiltersRouter.allowedMethods(),
);

router.use('/places', placesRouter.routes(), placesRouter.allowedMethods());

router.use('/weather', weatherRouter.routes(), weatherRouter.allowedMethods());

router.use(
  '/mail-watch',
  mailWatchRouter.routes(),
  mailWatchRouter.allowedMethods(),
);

router.use('/reports', reportsRouter.routes(), reportsRouter.allowedMethods());

router.use(
  '/feedback',
  feedbackRouter.routes(),
  feedbackRouter.allowedMethods(),
);

router.use('/locus', locusRouter.routes(), locusRouter.allowedMethods());

router.use('/oruxmaps', oruxRouter.routes(), oruxRouter.allowedMethods());

attachDownloadMapHandler(router);

attachGetUsers(router);

attachGeoIp(router);

attachPostGarminCourses(router);

attachOsmGpxHandlers(router);

attachStravaHandlers(router);

attachMapCatalogHandler(router);

attachWmsProxyHandler(router);

attachTileProxyHandler(router);

attachWmsTileHandler(router);

router.get('/documentation', (ctx) => {
  ctx.body = createDocument({
    openapi: '3.1.1',
    info: {
      title: 'Freemap.sk API',
      version: '0.1.0',
    },
    components: {
      securitySchemes: {
        bearerAuth: { type: 'http', scheme: 'bearer' },
      },
    },
    tags: [
      { name: 'auth', description: 'Authentication' },
      { name: 'tracking', description: 'Device location tracking' },
      { name: 'gallery', description: 'Picture gallery' },
      { name: 'maps', description: 'My maps: saved map annotations' },
      { name: 'events', description: 'Social shared-trip events' },
      { name: 'reports', description: 'Reporting content to the moderators' },
      {
        name: 'feedback',
        description: 'Problems, translation fixes and ideas for the team',
      },
      {
        name: 'map-library',
        description: 'The catalog of maps users can install, and its WMS proxy',
      },
      { name: 'offline-maps', description: 'Offline map tile packages' },
      { name: 'strava', description: 'Strava activity import' },
      { name: 'weather', description: 'Weather forecast' },
    ],
    paths,
  });
});

// The API host exposes only JSON/RPC endpoints — nothing meant for search
// indexing — so disallow all crawlers to keep them from spending crawl budget
// here.
router.get('/robots.txt', (ctx) => {
  ctx.type = 'text/plain';
  ctx.body = 'User-agent: *\nDisallow: /\n';
});

router.get('/scalar', (ctx) => {
  ctx.type = 'text/html';
  ctx.body = `
    <!DOCTYPE html>
    <html>
      <head>
        <title>API Reference</title>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
      </head>
      <body>
        <script
          id="api-reference"
          data-url="/documentation"
          src="https://cdn.jsdelivr.net/npm/@scalar/api-reference"></script>
      </body>
    </html>
  `;
});

app.use(router.routes()).use(router.allowedMethods());

attachWs(wsApp);

startSocketDeviceTracking();
