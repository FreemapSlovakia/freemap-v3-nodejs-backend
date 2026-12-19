// Denmark's walks of Dansk Vandrelaug (dvl.dk): every tour in one embedded
// array, the times and meeting place in each page's JSON-LD. No LLM.

import {
  assertAllowed,
  geocode,
  isDate,
  md,
  politeFetch,
  text,
} from './fetch.mjs';
import { calledOff, pageCache } from './pageCache.mjs';

const LIST_URL = 'https://www.dvl.dk/ture/soeg';

// Meetings, talks and courses, filed among the walks.
const NOT_WALKS = new Set([
  'medlemsmoede',
  'turledermoede',
  'generalforsamling',
  'foredrag',
  'kursus',
]);

// The same, filed as a walk.
const NOT_WALK_RE = /generalforsamling|planlægning(smøde|saften)/i;

// A sentence giving a contact: an email, an eight-digit phone number, words
// introducing one.
const CONTACT_RE =
  /[\w.+-]+@[\w-]+(\.[\w-]+)+|\b\d{2}\s?\d{2}\s?\d{2}\s?\d{2}\b|\btlf\b|telefon|\bsms\b|\bmobil|\be?-?mail\b|\bturleder\s*:/i;

const withoutContacts = (s) =>
  s
    .split(/(?<=[.!?])\s+(?!\p{Ll})|\n+/u)
    .filter((sentence) => sentence.trim() && !CONTACT_RE.test(sentence))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();

/** A page's schema.org Event and its meeting place, as shown. */
function detailOf(html) {
  const event = [
    ...html.matchAll(
      /<script[^>]*application\/ld\+json[^>]*>(.*?)<\/script>/gs,
    ),
  ]
    .map(([, json]) => JSON.parse(json))
    .find((j) => j['@type'] === 'Event');

  if (!event) {
    throw new Error('no Event in the page');
  }

  const { name, description, startDate, endDate, eventStatus } = event;

  const body = html
    .replace(/<!--.*?-->/gs, '')
    .replace(/<(script|style|svg)\b.*?<\/\1>/gs, '');

  // The label's next text, whatever the elements around them.
  const shown = /Mødested\s*<\/[^>]+>(?:\s*<[^>]*>)*\s*([^<]+)/.exec(body)?.[1];

  return {
    name,
    description,
    startDate,
    endDate,
    eventStatus,
    place: event.location?.name ?? (shown ? text(shown) : null),
  };
}

/** The street and town of "…, Frederiksvej 27, 4180 Sorø", else null. */
const addressIn = (place) =>
  /(?:^|,\s*)([^,]+,?\s+\d{4}\s+\p{Lu}[\p{L} .-]+)/u.exec(place ?? '')?.[1] ??
  null;

async function eventOf(tour, url, detail) {
  const sourceKey = `dvl:${tour.id}`;

  const notes = [];

  let startPoint =
    tour.lat && tour.lng ? { lat: tour.lat, lon: tour.lng } : null;

  if (!startPoint) {
    const address = addressIn(detail.place);

    startPoint = address ? await geocode(address, 'DK') : null;

    notes.push(
      startPoint ? `geocoded "${address}"` : `no place: "${detail.place}"`,
    );
  }

  const raw = text(detail.description ?? tour.excerpt ?? '');

  const body = withoutContacts(detail.description ?? tour.excerpt ?? '');

  if (body !== raw) {
    notes.push('contacts dropped from the text');
  }

  const place = detail.place && withoutContacts(detail.place);

  const description = [
    body ? md(body) : null,
    place ? `**Mødested:** ${md(place)}` : null,
    tour.km ? `**Længde:** ${String(tour.km).replace('.', ',')} km` : null,
    `**Arrangør:** ${md(`Dansk Vandrelaug, ${tour.afdeling}`)}`,
    'Ikke-medlemmer kan gå gratis med på én tur.',
    tour.kraeverTilmelding ? 'Tilmelding er nødvendig.' : null,
    `**Kilde:** ${url}`,
  ]
    .filter(Boolean)
    .join('\n\n');

  const startAt = new Date(detail.startDate).toISOString();

  const endAt = detail.endDate ? new Date(detail.endDate).toISOString() : null;

  return {
    url,
    sourceKey,
    notes,
    body: startPoint
      ? {
          sourceKey,
          title: tour.title.trim(),
          description,
          startAt,
          endAt: endAt && endAt > startAt ? endAt : null,
          dateOnly: false,
          startPoint,
          transports: ['hiking'],
          distance: tour.km ? Math.round(tour.km * 1000) : null,
        }
      : null,
  };
}

/** The events from `from` to `to`, each `{ url, sourceKey, notes, body, failed? }`. */
async function harvest({ from, to, limit, today, cacheDir }) {
  await assertAllowed(LIST_URL);

  const json =
    /<script[^>]*id="dvl-tour-search-embed"[^>]*>(.*?)<\/script>/s.exec(
      await politeFetch(LIST_URL),
    )?.[1];

  const list = json ? JSON.parse(json) : null;

  if (!Array.isArray(list)) {
    throw new Error('dvl.dk: the list no longer embeds its tours');
  }

  const urlOf = (tour) => `https://www.dvl.dk/ture/${tour.id}/${tour.slug}`;

  const wanted = list
    .filter(
      (t) =>
        isDate(t.dateYmd) &&
        t.dateYmd >= from &&
        t.dateYmd <= to &&
        !t.types.some((type) => NOT_WALKS.has(type)) &&
        !NOT_WALK_RE.test(t.title),
    )
    .toSorted((a, b) => a.dateYmd.localeCompare(b.dateYmd))
    .slice(0, limit);

  console.error(`dvl.dk: ${list.length} listed, ${wanted.length} walks`);

  const cache = pageCache(cacheDir, 'dvl', today);

  cache.keepOnly(new Set(list.map(urlOf)));

  const results = [];

  try {
    for (const tour of wanted) {
      const url = urlOf(tour);

      // One bad page is skipped; `failed` keeps its event from counting as gone.
      try {
        // Without the places left, which change with every sign-up.
        const listKey = JSON.stringify({ ...tour, ledigePladser: undefined });

        const detail = await cache.get(url, listKey, tour.dateYmd, detailOf);

        results.push(
          /Cancelled/.test(detail.eventStatus ?? '')
            ? calledOff(url, `dvl:${tour.id}`)
            : await eventOf(tour, url, detail),
        );
      } catch (err) {
        console.error(`  ${url}: ${err}`);

        results.push({
          url,
          sourceKey: `dvl:${tour.id}`,
          failed: true,
          notes: [String(err)],
          body: null,
        });
      }
    }
  } finally {
    cache.save();
  }

  return results;
}

export default {
  key: 'dvl',
  /** For `--create-organizer`; its id then goes into `organizerId`. */
  organizer: { name: 'Dansk Vandrelaug' },
  /** The account the events are entered for, on www.freemap.sk. */
  organizerId: 11179,
  harvest,
};
