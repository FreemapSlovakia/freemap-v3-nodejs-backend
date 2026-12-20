// Where a hike starts, from the names the LLM read in its text. Names repeat all
// over a country, so each is looked for near the group's home.

import { distanceKm, geocodeAll, LOCALITY_TYPES, plain } from './fetch.mjs';

// A day's outing seldom goes further; a village that far is a namesake.
const MAX_TRIP_KM = 130;

// Each state's capital, for a group whose own town isn't found.
const CAPITALS = {
  Burgenland: { lat: 47.845, lon: 16.52 },
  Kärnten: { lat: 46.624, lon: 14.308 },
  Niederösterreich: { lat: 48.204, lon: 15.626 },
  Oberösterreich: { lat: 48.306, lon: 14.286 },
  Salzburg: { lat: 47.8, lon: 13.045 },
  Steiermark: { lat: 47.07, lon: 15.44 },
  Tirol: { lat: 47.269, lon: 11.404 },
  Vorarlberg: { lat: 47.413, lon: 9.742 },
  Wien: { lat: 48.208, lon: 16.373 },
};

const norm = (s) =>
  plain(s)
    .replace(/ß/g, 'ss')
    .replace(/\bsankt\b/g, 'st')
    .replace(/[^\p{L}\d]+/gu, ' ')
    .trim();

// Words naming a kind of place, not which one.
const GENERIC_WORDS = new Set(
  norm(
    `bahnhof hauptbahnhof busbahnhof bahnhaltestelle bahnstation haltestelle
    bushaltestelle station endstation endstelle hbf hbhf bhf busterminal parkplatz
    parkplatze parkpl kirchenparkplatz wanderparkplatz saunaparkplatz gasthaus
    gasthof gh gasthofs hauptplatz dorfplatz marktplatz kirchenplatz kirche
    talstation bergstation gemeindeamt gemeindehaus gemeindehof sportplatz
    sportanlage volkshaus infopoint info point eingang ausgang abzweigung hotel
    dworzec pkp pks przystanek parking stacja kolejowa kolejowy kolejowym rynek
    kosciol schronisko schroniska szkola szkoly petla
    parkovisko parkoviste stanica stanice nadrazi zastavka vlakova zeleznicna
    autobusova chata kostol kostel namestie namesti
    ortszentrum zentrum ort rathaus friedhof schule volksschule feuerwehr freibad
    sportzentrum stadion kurpark schloss park post der die das den dem des am an im in bei beim vor zum
    zur von und nach ob gegenuber`,
  ).split(' '),
);

export const wordsOf = (s) => norm(s).split(' ').filter(Boolean);

const STATION_RE =
  /bahnhof|bahnstation|dworzec|\bstacja|\bpkp\b|stanic|nádraží|\bh?bh?f\b|\bhbhf\b/i;

// How the map calls a station, by country.
const STATION_WORDS = { PL: 'stacja', SK: 'železničná stanica', CZ: 'nádraží' };

/** "Altenberg bei Linz" for "Altenberg", "Rabenstein" for "Rabenstein/Pielach". */
const sameTown = (name, asked) => {
  const found = norm(name);

  const base = norm(asked.split(/\/|\sa\.?\s?d\.?\s/)[0]);

  return (
    found === norm(asked) ||
    found === base ||
    new RegExp(
      `^${RegExp.escape(base)} (am|an|bei|im|in|ob|zdroj|nad|pod|kolo) `,
    ).test(found)
  );
};

/** One run's answers of the geocoder, many hikes asking the same. */
const answers = new Map();

function ask(query, near, country = 'AT') {
  const key = JSON.stringify([query, near, country]);

  if (!answers.has(key)) {
    answers.set(key, geocodeAll(query, country, near));
  }

  return answers.get(key);
}

/** Hits by the name alone and by the name near home, the nearest first. */
async function nearest(query, home, pred, country) {
  const hits = [
    ...(await ask(query, home, country)),
    ...(await ask(query, undefined, country)),
  ];

  return hits
    .filter(pred)
    .map((h) => ({ ...h, km: distanceKm(h.point, home) }))
    .toSorted((a, b) => a.km - b.km);
}

const isLocality = (h) => LOCALITY_TYPES.has(h.type) || h.admin;

/** The home of the group `name` ("Naturfreunde Lenzing") of `state`. */
export async function homeOf(name, state) {
  const capital = CAPITALS[state];

  if (!capital || state === 'Wien') {
    return capital ?? null;
  }

  const town = name
    .replace(/^Naturfreunde\s+/, '')
    .replace(/\bSt\.\s*/, 'St. ');

  // "St. Johann/Pg.", "Ulmerfeld-Hausmening", "Tuernitz" are not on the map so.
  const variants = new Set([
    town,
    ...town.split(/[/-]/),
    town.split('/')[0].replace(/\bSt\. /, 'Sankt '),
    town.replace(
      /([aou])e/gi,
      (_, vowel) => ({ a: 'ä', o: 'ö', u: 'ü', A: 'Ä', O: 'Ö', U: 'Ü' })[vowel],
    ),
  ]);

  for (const variant of [...variants].filter((v) => v.length > 2)) {
    const [hit] = await nearest(
      variant,
      capital,
      (h) => isLocality(h) && h.state === state && sameTown(h.name, variant),
    );

    if (hit) {
      return hit.point;
    }
  }

  return capital;
}

/** The towns it may be, the nearest to home first. */
async function townsOf(municipality, home, { country, maxKm }) {
  const towns = await nearest(
    municipality,
    home,
    (h) => isLocality(h) && sameTown(h.name, municipality),
    country,
  );

  const kept = [];

  for (const town of towns) {
    const same = kept.findIndex((k) => distanceKm(k.point, town.point) <= 10);

    if (same < 0) {
      if (town.km <= maxKm || ['city', 'town'].includes(town.type)) {
        kept.push(town);
      }
    } else if (kept[same].admin && !town.admin) {
      // Its centre, rather than the middle of its whole area.
      kept[same] = town;
    }
  }

  return kept.slice(0, 4);
}

async function inTown(place, town, country) {
  const townWords = new Set(wordsOf(town.name));

  const own = wordsOf(place).filter((w) => !GENERIC_WORDS.has(w));

  // Not "U1" of "U1 Station Kaisermühlen".
  const distinct = own.filter((w) => !townWords.has(w) && w.length > 2);

  const radius = town.type === 'city' ? 15 : 10;

  const hits = [
    ...(await ask(`${place}, ${town.name}`, town.point, country)),
    ...(await ask(place, town.point, country)),
    ...(distinct.length
      ? await ask(`${distinct.join(' ')}, ${town.name}`, town.point, country)
      : []),
  ].filter((h) => distanceKm(h.point, town.point) <= radius);

  if (distinct.length) {
    const score = (h) => {
      const words = new Set(wordsOf(h.name));

      return distinct.filter((w) => words.has(w)).length / distinct.length;
    };

    const [best] = hits.toSorted(
      (a, b) =>
        score(b) - score(a) ||
        distanceKm(a.point, town.point) - distanceKm(b.point, town.point),
    );

    return best && score(best) > 0.5 ? best : null;
  }

  // "Bahnhof Puchberg" is told by the kind, as the rest is the town's name.
  if (!STATION_RE.test(place)) {
    return null;
  }

  const stations = [
    ...hits,
    ...(await ask(
      `${town.name} ${STATION_WORDS[town.country] ?? 'Bahnhof'}`,
      town.point,
      country,
    )),
  ];

  return (
    stations.find(
      (h) =>
        (h.station || STATION_RE.test(h.name)) &&
        distanceKm(h.point, town.point) <= radius &&
        wordsOf(h.name).some((w) => townWords.has(w)),
    ) ?? null
  );
}

/** A place with no town said: by every word of its own, and the only such one. */
async function alone(place, home, { country, maxKm }) {
  const own = wordsOf(place).filter(
    (w) => !GENERIC_WORDS.has(w) && w.length > 2,
  );

  if (!own.length) {
    return null;
  }

  const hits = [
    ...(await nearest(place, home, () => true, country)),
    ...(await nearest(own.join(' '), home, () => true, country)),
  ].filter((h) => {
    const words = new Set(wordsOf(h.name));

    return (
      h.km <= maxKm &&
      own.every((w) => words.has(w)) &&
      (!STATION_RE.test(place) || h.station || STATION_RE.test(h.name))
    );
  });

  return hits.length &&
    hits.every((h) => distanceKm(h.point, hits[0].point) <= 5)
    ? hits[0]
    : null;
}

/** "Babia Góra / Babia hora" for either, "Czantoria Wielka" for "Wielka Czantoria". */
const sameSummit = (name, asked) => {
  const key = (s) => wordsOf(s).toSorted().join(' ');

  return [name, ...name.split('/')].some((part) => key(part) === key(asked));
};

async function summitOf(name, home, { country, maxKm, unique }) {
  const hits = (
    await nearest(
      name,
      home,
      (h) => h.peak && sameSummit(h.name, name),
      country,
    )
  ).filter((h) => h.km <= maxKm);

  const only = hits.every((h) => distanceKm(h.point, hits[0].point) <= 2);

  return hits.length && (only || (!unique && hits[0].km <= 30))
    ? hits[0]
    : null;
}

/**
 * `{ point, at, name }` of the LLM's `{ place, municipality, summit }`: `at` the
 * "place" itself, only its "town", or the "summit" walked to. Null if nowhere,
 * or only over `maxKm` from home. `country` null is any; a `unique` summit has no
 * namesake that near.
 */
export async function placeNear(
  { place, municipality, summit },
  home,
  { country = 'AT', maxKm = MAX_TRIP_KM, unique = false } = {},
) {
  const where = { country, maxKm, unique };

  const found = (hit, at) => ({ point: hit.point, at, name: hit.name });

  const towns = municipality ? await townsOf(municipality, home, where) : [];

  // A namesake is told by having the place, else the nearest is taken.
  for (const town of place ? towns : []) {
    const hit = await inTown(place, town, country);

    if (hit) {
      return found(hit, 'place');
    }
  }

  if (towns.length) {
    return found(towns[0], 'town');
  }

  if (place && !municipality) {
    const hit = await alone(place, home, where);

    if (hit) {
      return found(hit, 'place');
    }
  }

  const peak = summit ? await summitOf(summit, home, where) : null;

  return peak ? found(peak, 'summit') : null;
}
