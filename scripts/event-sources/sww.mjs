// Switzerland's guided hikes of Schweizer Wanderwege, the cantonal
// associations' included: a paged list, a page for each, German labels around
// texts in the organizer's language. No LLM. robots.txt asks for 10 s between
// requests, so a first run takes about two hours.

import {
  addDays,
  assertAllowed,
  decodeEntities,
  isDate,
  md,
  politeFetch,
  text,
  zonedToIso,
} from './fetch.mjs';
import { calledOff, keepsAll, pageCache } from './pageCache.mjs';

const ORIGIN = 'https://www.schweizer-wanderwege.ch';

const LIST_URL = `${ORIGIN}/de/gefuehrte-wanderungen/`;

const CANCELLED_RE =
  /abgesagt|annulliert|annulée?(?!\p{L})|annullat|cancellat/iu;

// The site's own word on it; the organizer's may be "abgesagt bei Regen".
const INFO_CANCELLED_RE =
  /diese geführte wanderung [^.]*(abgesagt|annulliert)/i;

// The associations' meetings, filed among the hikes.
const NOT_HIKE_RE =
  /(general|mitglieder|delegierten|haupt)versammlung|assemblée (générale|des délégués)|assemblea/i;

// A sentence giving a contact: an email, a phone number, words introducing one.
const CONTACT_RE =
  /[\w.+-]+(@|\(at\))[\w-]+(\.[\w-]+)+|(\+41|\b0)\s?\(?0?\)?\s?\d{2}[\s/-]?\d{3}[\s-]?\d{2}[\s-]?\d{2}\b|telefon|téléphone|\btel\.|\be-?mail\b|whatsapp|\bsms\b/i;

const withoutContacts = (s) =>
  s
    .split(/(?<=[.!?])\s+/)
    .filter((sentence) => !CONTACT_RE.test(sentence))
    .join(' ');

const toDate = (s) => {
  const [, d, m, y] = /(\d{1,2})\.(\d{1,2})\.(\d{4})/.exec(s) ?? [];

  const date = y ? `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}` : null;

  return date && isDate(date) ? date : null;
};

/** The list's cards: `{ id, url, date, endDate, title, key }`. */
function cardsOf(html) {
  return html
    .split(/<div class="uk-card uk-card-default l-hike">/)
    .slice(1)
    .flatMap((card) => {
      const [, path, id, title] =
        /<a href="(\/de\/gefuehrte-wanderungen\/(\d+)\/[^"]*)">(.*?)<\/a>/s.exec(
          card,
        ) ?? [];

      const when = text(/<small>(.*?)<\/small>/s.exec(card)?.[1] ?? '');

      const [date, end] = when.split('–').map(toDate);

      const endDate = end ?? date;

      return id && date
        ? [
            {
              id,
              url: ORIGIN + path,
              date,
              endDate,
              title: text(title),
              key: when,
            },
          ]
        : [];
    });
}

/** The first point of a GPX: its start waypoint, else its track's. */
function gpxStart(gpx) {
  const [tag] =
    /<(?:wpt|trkpt|rtept)\b[^>]*>/.exec(
      gpx.replace(/<metadata.*?<\/metadata>/s, ''),
    ) ?? [];

  const lat = Number(/\blat="([\d.]+)"/.exec(tag)?.[1]);

  const lon = Number(/\blon="([\d.]+)"/.exec(tag)?.[1]);

  return lat && lon ? { lat, lon } : null;
}

/** A hike's page as its parameters, text and sections, with no contact's one. */
async function detailOf(html, before) {
  const params = {};

  for (const [, label, value] of html.matchAll(
    /<div uk-tooltip="([^"]+)">(.*?)<\/div>/gs,
  )) {
    params[label] = text(value);
  }

  const content =
    /<div class="[^"]*\bl-hike-content\b[^"]*">(.*?)(?:<div class="[^"]*\bl-hike-info\b|<\/section>)/s.exec(
      html,
    )?.[1];

  if (content === undefined) {
    throw new Error('no hike in the page');
  }

  const [intro, ...rest] = content
    .replace(/^.*?<div class="l-text">/s, '')
    .split(/<h5[^>]*>/);

  const sections = {};

  for (const part of rest) {
    const [label, ...value] = part.split('</h5>');

    // The leader's, with their name, phone and email.
    if (text(label) !== 'Leitung') {
      sections[text(label)] ??= value.join('</h5>');
    }
  }

  const info = text(
    /<div class="[^"]*\bl-hike-info\b[^"]*"[^>]*>(.*?)<\/section>/s.exec(
      html,
    )?.[1] ?? '',
  );

  const pinned = ['Startpunkt', 'Treffpunkt'].some((label) =>
    /#coordinate\//.test(sections[label] ?? ''),
  );

  const gpxUrl = /<a href="(https:[^"]+\.gpx)"/.exec(html)?.[1];

  let gpxPoint = null;

  let incomplete;

  if (!pinned && gpxUrl) {
    // Without it the hike is still worth having, if placed otherwise.
    try {
      await assertAllowed(gpxUrl);

      gpxPoint = gpxStart(await politeFetch(gpxUrl));
    } catch (err) {
      console.error(`  ${gpxUrl}: ${err}`);

      // Refused or gone for good, or to be tried again.
      incomplete =
        !err.disallowed &&
        (!err.status || err.status === 429 || err.status >= 500);

      gpxPoint = before?.gpxPoint ?? null;
    }
  }

  return { params, intro: text(intro), sections, info, gpxPoint, incomplete };
}

/** A start, meeting or end section: its point, date, time and words. */
function whereWhen(html = '') {
  const [, lon, lat] = /#coordinate\/([\d.]+)\/([\d.]+)\//.exec(html) ?? [];

  const words = text(html);

  const time = /\b(\d{1,2}:\d{2})h/.exec(words)?.[1].padStart(5, '0');

  return {
    point: lat ? { lat: Number(lat), lon: Number(lon) } : null,
    date: toDate(words),
    // "00:00" is the source's unset time.
    time: time && time !== '00:00' ? time : null,
    place: words
      .replace(/^\d{1,2}\.\d{1,2}\.\d{4}\s*/, '')
      .replace(/^\d{1,2}:\d{2}h\s*/, '')
      .trim(),
  };
}

const metres = (s, unit) => {
  const value = Number.parseFloat(
    (s ?? '').replace(/['’\s]/g, '').replace(',', '.'),
  );

  return value > 0 ? Math.round(value * unit) : null;
};

function eventOf(card, detail) {
  const sourceKey = `sww:${card.id}`;

  const notes = [];

  const { params, sections } = detail;

  const start = whereWhen(sections.Startpunkt);

  const meeting = whereWhen(sections.Treffpunkt);

  const end = whereWhen(sections['Ende der Wanderung']);

  // Where the walk starts, else where the group meets. The track is read only
  // for a page with neither pinned.
  const startPoint = start.point ?? detail.gpxPoint ?? meeting.point;

  if (!startPoint) {
    notes.push('no place');
  } else if (!start.point) {
    notes.push(
      detail.gpxPoint ? "at the track's start" : 'at the meeting point',
    );
  }

  const date = start.date ?? meeting.date ?? card.date;

  // The time of the place shown, else of the other.
  const [first, second] =
    start.point || detail.gpxPoint ? [start, meeting] : [meeting, start];

  const time = first.time ?? second.time;

  const endDate = end.date ?? card.endDate ?? date;

  const startAt = time
    ? zonedToIso(date, time, 'Europe/Zurich')
    : `${date}T00:00:00.000Z`;

  let endAt = time
    ? end.time
      ? zonedToIso(endDate, end.time, 'Europe/Zurich')
      : endDate > date
        ? zonedToIso(addDays(endDate, 1), '00:00', 'Europe/Zurich')
        : null
    : endDate > date
      ? `${endDate}T00:00:00.000Z`
      : null;

  if (endAt && endAt <= startAt) {
    endAt = null;

    notes.push('end before the start, dropped');
  }

  const intro = withoutContacts(detail.intro);

  if (intro !== detail.intro) {
    notes.push('contacts dropped from the text');
  }

  const line = (label, value) => {
    const kept = value && withoutContacts(value);

    return kept ? `**${label}:** ${md(kept)}` : null;
  };

  const whereLine = (label, w) =>
    line(label, [w.time, w.place].filter(Boolean).join(', '));

  const description = [
    intro ? md(intro) : null,
    /ausgebucht/i.test(detail.info) ? '**Ausgebucht.**' : null,
    line(
      'Route',
      text(sections.Route ?? '').replace(/\s*Route auf der Karte$/, ''),
    ),
    meeting.place &&
    (meeting.place !== start.place ||
      (meeting.time && start.time && meeting.time !== start.time))
      ? whereLine('Treffpunkt', meeting)
      : null,
    whereLine('Start', start),
    whereLine('Ende', end),
    line('Wanderzeit', params.Wanderzeit),
    line('Kosten', text(sections.Kosten ?? '')),
    line('Organisation', text(sections.Organisation ?? '')),
    `**Quelle:** Schweizer Wanderwege, ${card.url}`,
  ]
    .filter(Boolean)
    .join('\n\n');

  return {
    url: card.url,
    sourceKey,
    notes,
    body: startPoint
      ? {
          sourceKey,
          title: decodeEntities(card.title),
          description,
          startAt,
          endAt,
          dateOnly: !time,
          startPoint,
          transports: ['hiking'],
          distance: metres(params.Distanz, 1000),
          ascent: metres(params.Aufstieg, 1),
          descent: metres(params.Abstieg, 1),
        }
      : null,
  };
}

// The list orders hikes of one day anew for each page, so a pass misses some.
const MAX_PASSES = 3;

/** Every card of the list, read again until its whole count is found. */
async function listed() {
  const cards = new Map();

  let total = 0;

  for (let pass = 1; pass <= MAX_PASSES; pass++) {
    for (let page = 1, pages = 1; page <= pages; page++) {
      const url = `${LIST_URL}?page=${page}`;

      await assertAllowed(url);

      const html = await politeFetch(url);

      const found = cardsOf(html);

      if (page === 1) {
        total = Number(/(\d+)\s+Einträge/.exec(text(html))?.[1]);

        if (!total || !found.length) {
          throw new Error('schweizer-wanderwege.ch: the list is not readable');
        }

        pages = Math.ceil(total / found.length);
      }

      for (const card of found) {
        cards.set(card.id, card);
      }

      // Nothing is left to find on the other pages.
      if (pass > 1 && cards.size >= total) {
        break;
      }
    }

    console.error(
      `schweizer-wanderwege.ch: ${cards.size} of ${total} listed read, pass ${pass}`,
    );

    if (cards.size >= total) {
      break;
    }
  }

  if (cards.size < total * 0.9) {
    throw new Error(
      `schweizer-wanderwege.ch: only ${cards.size} of ${total} hikes read`,
    );
  }

  // A hike still missed isn't gone.
  return { list: [...cards.values()], complete: cards.size >= total };
}

/** The events from `from` to `to`, each `{ url, sourceKey, notes, body, failed? }`. */
async function harvest({ from, to, limit, today, cacheDir }) {
  const { list, complete } = await listed();

  const wanted = list
    .filter(
      (c) => c.endDate >= from && c.date <= to && !NOT_HIKE_RE.test(c.title),
    )
    .toSorted((a, b) => a.date.localeCompare(b.date))
    .slice(0, limit);

  const cache = pageCache(cacheDir, 'sww', today);

  cache.keepOnly(new Set(list.map((c) => c.url)));

  const results = complete ? [] : [keepsAll('sww')];

  try {
    for (const card of wanted) {
      // One bad page is skipped; `failed` keeps its event from counting as gone.
      try {
        const detail = await cache.get(card.url, card.key, card.date, detailOf);

        results.push(
          CANCELLED_RE.test(card.title) || INFO_CANCELLED_RE.test(detail.info)
            ? calledOff(card.url, `sww:${card.id}`)
            : eventOf(card, detail),
        );
      } catch (err) {
        console.error(`  ${card.url}: ${err}`);

        results.push({
          url: card.url,
          sourceKey: `sww:${card.id}`,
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
  key: 'sww',
  /** For `--create-organizer`; its id then goes into `organizerId`. */
  organizer: { name: 'Schweizer Wanderwege' },
  /** The account the events are entered for, on www.freemap.sk. */
  organizerId: null,
  // Asked on 2026-12-19.
  enabled: false,
  harvest,
};

export { cardsOf, detailOf, eventOf };
