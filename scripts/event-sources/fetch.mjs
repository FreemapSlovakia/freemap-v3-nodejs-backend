// What every event source fetches and parses with: politely, as robots.txt
// allows, and Photon for places without coordinates.

import { setTimeout as sleep } from 'node:timers/promises';

export const USER_AGENT =
  'FreemapEventsHarvester/0.1 (+https://www.freemap.sk)';

const PHOTON_URL = process.env.PHOTON_URL ?? 'https://photon.freemap.sk';

// Between two requests to the same host.
const DELAY_MS = 2000;

// Answers that may pass: a busy or restarting server. Retried after these.
const TRANSIENT = new Set([429, 502, 503, 504]);

const RETRY_MS = [30_000, 60_000];

const lastRequest = new Map();

const robotsRules = new Map();

const crawlDelays = new Map();

async function politeResponse(url, headers = {}, form) {
  for (let attempt = 0; ; attempt++) {
    let res;

    try {
      res = await politeRequest(url, headers, form);
    } catch (err) {
      // A network failure: the connection refused, reset or timed out.
      if (attempt >= RETRY_MS.length) {
        throw err;
      }

      await sleep(RETRY_MS[attempt]);

      continue;
    }

    if (!TRANSIENT.has(res.status) || attempt >= RETRY_MS.length) {
      if (!res.ok && res.status !== 304) {
        throw Object.assign(new Error(`${url}: HTTP ${res.status}`), {
          status: res.status,
        });
      }

      return res;
    }

    const after = Number(res.headers.get('Retry-After'));

    await res.body?.cancel();

    await sleep(
      after > 0 ? Math.min(after * 1000, 300_000) : RETRY_MS[attempt],
    );
  }
}

async function politeRequest(url, headers, form) {
  const { host } = new URL(url);

  // A robots.txt Crawl-delay, when longer, wins; our own Photon needs less.
  const delay =
    host === new URL(PHOTON_URL).host
      ? 200
      : Math.max(DELAY_MS, crawlDelays.get(host) ?? 0);

  const wait = (lastRequest.get(host) ?? 0) + delay - Date.now();

  if (wait > 0) {
    await sleep(wait);
  }

  lastRequest.set(host, Date.now());

  return fetch(url, {
    headers: { 'User-Agent': USER_AGENT, ...headers },
    ...(form && {
      method: 'POST',
      body: typeof form === 'string' ? form : new URLSearchParams(form),
    }),
  });
}

/**
 * `headers` for an API key, kept out of the URL and so out of the logs;
 * `form` posts those fields, for a page that lists by a form, or a string as
 * it is, with its Content-Type in `headers`.
 */
export async function politeFetch(url, headers = {}, form = undefined) {
  return (await politeResponse(url, headers, form)).text();
}

/**
 * A file's bytes and its Last-Modified, or null when it is unchanged since
 * `lastModified`, so a big file is downloaded once per change.
 */
export async function politeFetchFile(url, lastModified) {
  const res = await politeResponse(
    url,
    lastModified ? { 'If-Modified-Since': lastModified } : {},
  );

  return res.status === 304
    ? null
    : {
        bytes: Buffer.from(await res.arrayBuffer()),
        lastModified: res.headers.get('Last-Modified'),
      };
}

/** A robots.txt path pattern: `*` any run, a final `$` the path's end. */
const robotsPattern = (value) =>
  new RegExp(
    `^${value
      .replace(/\$$/, '')
      .split('*')
      .map(RegExp.escape)
      .join('.*')}${value.endsWith('$') ? '$' : ''}`,
  );

/**
 * Throws unless the `User-agent: *` group allows `url`, the longest matching
 * rule winning (RFC 9309); a robots.txt answering 4xx allows everything.
 */
export async function assertAllowed(url) {
  const { origin, host, pathname, search } = new URL(url);

  if (!robotsRules.has(origin)) {
    const rules = [];

    try {
      const text = await politeFetch(`${origin}/robots.txt`);

      let applies = false;

      // A group may name several agents on consecutive lines.
      let inAgents = false;

      for (const line of text.split('\n')) {
        const [, key, value] =
          /^\s*([A-Za-z-]+)\s*:\s*(.*?)\s*$/.exec(line.replace(/#.*/, '')) ??
          [];

        if (!key) {
          continue;
        }

        const name = key.toLowerCase();

        if (name === 'user-agent') {
          applies = (inAgents && applies) || value === '*';

          inAgents = true;

          continue;
        }

        inAgents = false;

        if (!applies || !value) {
          continue;
        }

        if (name === 'allow' || name === 'disallow') {
          rules.push({
            allow: name === 'allow',
            length: value.length,
            re: robotsPattern(value),
          });
        } else if (name === 'crawl-delay' && Number(value) > 0) {
          crawlDelays.set(host, Number(value) * 1000);
        }
      }
    } catch (err) {
      if (!(err.status >= 400 && err.status < 500)) {
        throw err;
      }
    }

    robotsRules.set(origin, rules);
  }

  const path = pathname + search;

  const [rule] = robotsRules
    .get(origin)
    .filter((r) => r.re.test(path))
    .toSorted(
      (a, b) => b.length - a.length || Number(b.allow) - Number(a.allow),
    );

  if (rule && !rule.allow) {
    throw Object.assign(new Error(`${url}: disallowed by robots.txt`), {
      disallowed: true,
    });
  }
}

// The named entities met in the sources' texts, besides XML's own.
const ENTITIES = {
  nbsp: ' ',
  shy: '',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  bull: '•',
  middot: '·',
  laquo: '«',
  raquo: '»',
  lsquo: '‘',
  rsquo: '’',
  sbquo: '‚',
  ldquo: '“',
  rdquo: '”',
  bdquo: '„',
  euro: '€',
  deg: '°',
  szlig: 'ß',
  uarr: '↑',
  darr: '↓',
  rarr: '→',
  larr: '←',
  harr: '↔',
  times: '×',
  aelig: 'æ',
  AElig: 'Æ',
  oslash: 'ø',
  Oslash: 'Ø',
};

const COMBINING = {
  uml: '\u0308',
  acute: '\u0301',
  grave: '\u0300',
  circ: '\u0302',
  tilde: '\u0303',
  cedil: '\u0327',
  ring: '\u030a',
  caron: '\u030c',
};

export const decodeEntities = (s) =>
  s
    .replace(
      /&([a-z])(uml|acute|grave|circ|tilde|cedil|ring|caron);/gi,
      (_, letter, mark) => (letter + COMBINING[mark]).normalize('NFC'),
    )
    .replace(/&(\w+);/g, (entity, name) => ENTITIES[name] ?? entity)
    .replace(/&#0*39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([\da-f]+);/gi, (_, n) =>
      String.fromCodePoint(Number.parseInt(n, 16)),
    )
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');

export const text = (html) =>
  decodeEntities(html.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();

/**
 * Source text set into a Markdown description, taken literally: "45. ročník."
 * opening a paragraph would otherwise be a list numbered from 45. Not for URLs.
 */
export const md = (s) =>
  String(s ?? '')
    .replace(/[\\`*_~[\]]/g, '\\$&')
    .replace(/^(\s*)(\d+)([.)])(?=\s|$)/gm, '$1$2\\$3')
    .replace(/^(\s*)([-+#>|=])/gm, '$1\\$2');

/** A wall-clock time in `timeZone` as an instant. */
export const zonedToIso = (date, time, timeZone) =>
  time === '24:00'
    ? zonedToIso(addDays(date, 1), '00:00', timeZone)
    : // The hour repeated as DST ends: its second, winter-time pass.
      Temporal.PlainDateTime.from(`${date}T${time}`)
        .toZonedDateTime(timeZone, { disambiguation: 'later' })
        .toInstant()
        .toString({ fractionalSecondDigits: 3 });

/** Whether a YYYY-MM-DD date exists: not 2026-02-30. */
export function isDate(s) {
  try {
    return /^\d{4}-\d{2}-\d{2}$/.test(s) && Boolean(Temporal.PlainDate.from(s));
  } catch {
    return false;
  }
}

/** A YYYY-MM-DD date `n` days on. */
export const addDays = (date, n) =>
  Temporal.PlainDate.from(date).add({ days: n }).toString();

/** Days from one YYYY-MM-DD date to another. */
export const daysBetween = (from, to) =>
  Temporal.PlainDate.from(from).until(to).days;

export const distanceKm = (a, b) => {
  const rad = Math.PI / 180;

  const x =
    Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 +
    Math.cos(a.lat * rad) *
      Math.cos(b.lat * rad) *
      Math.sin(((b.lon - a.lon) * rad) / 2) ** 2;

  return 12742 * Math.asin(Math.sqrt(x));
};

/**
 * Photon's hits for `query` in `countrycode`, those by `near` preferred, as
 * `{ name, type, peak, admin, station, state, country, point }`.
 */
export async function geocodeAll(query, countrycode, near) {
  const url = new URL('/api', PHOTON_URL);

  url.searchParams.set('q', query);
  url.searchParams.set('limit', '10');

  if (near) {
    url.searchParams.set('lat', String(near.lat));
    url.searchParams.set('lon', String(near.lon));
  }

  const { features } = JSON.parse(await politeFetch(url.href));

  return features
    .filter((f) => !countrycode || f.properties.countrycode === countrycode)
    .map((f) => ({
      name: f.properties.name ?? '',
      type: f.properties.osm_key === 'place' ? f.properties.osm_value : null,
      peak:
        f.properties.osm_key === 'natural' &&
        ['peak', 'hill', 'volcano'].includes(f.properties.osm_value),
      admin:
        f.properties.osm_key === 'boundary' &&
        f.properties.osm_value === 'administrative',
      station: f.properties.osm_key === 'railway',
      state: f.properties.state ?? null,
      country: f.properties.countrycode ?? null,
      point: { lat: f.geometry.coordinates[1], lon: f.geometry.coordinates[0] },
    }));
}

/** Lower case, no diacritics: "Ľubovňa" and "Lubovna" compare equal. */
export const plain = (s) =>
  s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

export const LOCALITY_TYPES = new Set([
  'city',
  'town',
  'village',
  'hamlet',
  'suburb',
  'borough',
  'quarter',
  'neighbourhood',
  'municipality',
  'locality',
]);

const MUNICIPALITY_TYPES = new Set(['city', 'town', 'village', 'municipality']);

// Words naming a kind of place, not which one: "námestie", "parkovisko".
const GENERIC_WORDS = new Set(
  'namestie namesti parkovisko parkoviste stanica stanice zastavka zastavka kd dk kulturny kulturni dom obecny obecni urad chata vrchol autobusova zeleznicna zelezniska nadrazi nadrazie pri pred hlavna hlavni'.split(
    ' ',
  ),
);

const wordsOf = (s) =>
  plain(s)
    .split(/[^\p{L}\d]+/u)
    .filter((w) => w.length >= 3);

/**
 * A place as `{ place, municipality }` (nominative, either may be null) on the
 * map, strictly: the municipality must be found as one, by its name; the place
 * by a word of its own name, within 10 km of it, or without a municipality a
 * summit by its whole name — the only one so named, or with `home` the nearest
 * within 30 km of it, of any country. Else at the municipality, or nothing.
 * `{ point, note }`.
 */
export async function placeOf({ place, municipality }, countrycode, home) {
  const towns = municipality
    ? (await geocodeAll(municipality, countrycode, home)).filter(
        (h) =>
          LOCALITY_TYPES.has(h.type) && plain(h.name) === plain(municipality),
      )
    : [];

  // Villages share names (Horovce, Púchov and Michalovce): the nearest to home,
  // a municipality before a quarter or locality so named.
  const rank = (h) => (MUNICIPALITY_TYPES.has(h.type) ? 0 : 1);

  const town = home
    ? towns.toSorted(
        (a, b) =>
          rank(a) - rank(b) ||
          distanceKm(a.point, home) - distanceKm(b.point, home),
      )[0]
    : towns[0];

  const own = place ? wordsOf(place).filter((w) => !GENERIC_WORDS.has(w)) : [];

  if (own.length) {
    // A border summit near the organizer may be filed under the neighbour.
    const hits = await geocodeAll(
      town ? `${place}, ${town.name}` : place,
      !town && home ? null : countrycode,
      town?.point ?? home,
    );

    let hit;

    if (town) {
      hit = hits.find(
        (h) =>
          distanceKm(h.point, town.point) <= 10 &&
          wordsOf(h.name).some((w) => own.includes(w)),
      );
    } else {
      // Nothing to tell a namesake apart: a summit, and the only one so named.
      const summits = hits.filter(
        (h) => h.peak && plain(h.name) === plain(place),
      );

      if (home) {
        // Namesakes told apart by the organizer's home.
        hit = summits
          .filter((h) => distanceKm(h.point, home) <= 30)
          .toSorted(
            (a, b) => distanceKm(a.point, home) - distanceKm(b.point, home),
          )[0];

        if (!hit && summits.length) {
          return {
            point: null,
            note: `no summit "${place}" within 30 km of the organizer`,
          };
        }
      } else {
        // One summit mapped twice is not a namesake.
        const elsewhere = summits.filter(
          (h) => distanceKm(h.point, summits[0].point) > 2,
        );

        if (elsewhere.length) {
          return {
            point: null,
            note: `${elsewhere.length + 1} summits named "${place}"`,
          };
        }

        hit = summits[0];
      }
    }

    if (hit) {
      return {
        point: hit.point,
        note: `at "${hit.name}"${town ? `, ${town.name}` : ''}`,
      };
    }
  }

  if (town) {
    return {
      point: town.point,
      note: `at the municipality "${town.name}"${place ? `, "${place}" not found` : ''}`,
    };
  }

  return {
    point: null,
    note: `no place found for ${JSON.stringify({ place, municipality })}`,
  };
}

/**
 * The best Photon hit for `query` in `countrycode`, or null; only in `county`
 * if given, and only within `near.km` of `near.point` if given.
 */
export async function geocode(query, countrycode, county, near) {
  const url = new URL('/api', PHOTON_URL);

  url.searchParams.set('q', query);
  url.searchParams.set('limit', '5');

  const { features } = JSON.parse(await politeFetch(url.href));

  const hit = features.find(
    (f) =>
      f.properties.countrycode === countrycode &&
      (!county || f.properties.county?.includes(county)) &&
      (!near ||
        distanceKm(near.point, {
          lat: f.geometry.coordinates[1],
          lon: f.geometry.coordinates[0],
        }) <= near.km),
  );

  return hit
    ? { lat: hit.geometry.coordinates[1], lon: hit.geometry.coordinates[0] }
    : null;
}
