// Austria's hikes of the Naturfreunde groups (naturfreunde.at): the JSON search
// behind its events page, then a page for each event with its dates and meeting
// point. A third have coordinates; for the others the LLM reads where the walk
// starts. robots.txt asks for 10 s between requests.

import { homeOf, placeNear, wordsOf } from './austrianPlace.mjs';
import {
  addDays,
  assertAllowed,
  daysBetween,
  isDate,
  md,
  politeFetch,
  text,
  zonedToIso,
} from './fetch.mjs';
import { llmAvailable, meetingPlace } from './llm.mjs';
import { calledOff, keepsAll, pageCache } from './pageCache.mjs';

const ORIGIN = 'https://www.naturfreunde.at';

const API_URL = `${ORIGIN}/events/ng_items`;

const GROUPS_URL = `${ORIGIN}/events/ng_basedata`;

// "Wandern, Bergwandern" and "Schneeschuhwandern" of the hiking group.
const CATEGORIES = ['1', '200060'];

const PAGE_SIZE = 100;

// A longer one is a holiday, or a group's whole programme.
const MAX_DAYS = 2;

const NOT_EVENT_RE = /programm|wandertermine|termine\b/i;

const CANCELLED_RE = /abgesagt|entfällt|storniert/i;

// In a text, only said outright: not "wird bei Regen abgesagt".
const TEXT_CANCELLED_RE = /\bABGESAGT\b|^\W*(leider\s+)?[Aa]bgesagt\b/m;

// A line of a person's, by its label: the leader, or whom to sign up with.
const PERSON_LINE_RE =
  /^\W*(\p{L}*(führer|leiter|begleiter)(:?in)?(nen)?|\p{L}*leitung|führung|begleitung|begleitperson(en|\(en\))?|organisation|anmeldung|auskunft|auskünfte( und anmeldung)?|information|kontakt|ansprechperson|e-?mail|tel\p{L}*)(?!\p{L})[^:]{0,25}:/iu;

// A sentence giving a contact: an email, a phone number, words introducing one.
const CONTACT_RE =
  /[\w.+-]+(@|\(at\))[\w-]+(\.[\w-]+)+|(\+43|\b0)[\s()/\d-]{8,}|telefon|\btel\b|\be-?mail\b|\bmobil|handy|whatsapp|kontakt|wanderführer|tourenführer/i;

const CLIMB_RE =
  /(?<up>aufstieg|bergauf|anstieg|↑)|(?<down>abstieg|bergab|↓)|(?<hm>\d{2,4})\s*(?:hm|höhenmeter)/gi;

/**
 * The one ascent a text gives: as labelled, before ("163 HM bergauf") or after
 * ("Aufstieg 430 Hm") by how its line begins, else the one not labelled at all.
 */
function ascentIn(lines) {
  const labelled = new Set();

  const bare = new Set();

  for (const line of lines) {
    const tokens = [
      ...line
        .replace(/(\d)\.(\d{3})\b/g, '$1$2')
        .replace(/auf-?\s*(und|u\.?|\/|&)\s*abstieg/gi, 'Aufstieg')
        .matchAll(CLIMB_RE),
    ].map((m) => m.groups);

    const step = tokens[0]?.hm ? 1 : -1;

    for (const [i, { hm }] of tokens.entries()) {
      if (hm) {
        const label = tokens[i + step];

        if (label?.up) {
          labelled.add(Number(hm));
        } else if (!label?.down) {
          bare.add(Number(hm));
        }
      }
    }
  }

  const found = labelled.size ? labelled : bare;

  return found.size === 1 ? [...found][0] : null;
}

/** Whether the list calls it off. */
const isOff = (item) =>
  CANCELLED_RE.test(item.title) || TEXT_CANCELLED_RE.test(item.text ?? '');

/** Whether the page calls the item's date off. */
function isCalledOff(item, { lines, dates }) {
  const [from] = item.date_str.split(' bis ').map(toDate);

  const own = dates[item.id] ?? dates[`@${from}`];

  return [
    ...(own?.lines ?? []),
    own?.when ?? '',
    // Of a series, the page's own text may be about another date.
    ...(Object.keys(dates).length > 1 ? [] : lines),
  ].some((line) => TEXT_CANCELLED_RE.test(line));
}

/** Where in Austria, or just over its border. */
const inAustria = ({ lat, lon }) =>
  lat > 46.3 && lat < 49.1 && lon > 9.4 && lon < 17.3;

// A sentence naming the leader: "führt uns Uwe Ebner auf …".
const LED_BY_RE =
  /führt (uns|euch|Sie) \p{Lu}\p{Ll}+ \p{Lu}[\p{L}-]+ (auf|durch|über|zu|in|nach|von)\b/u;

// A line on getting there, whose kilometres aren't the walk's.
const DRIVE_RE =
  /autobahn|ausfahr|abfahrt|anreise|anfahrt|fahrstrecke|\bfahren\b/i;

// More is the whole trail's of which a stage is walked.
const MAX_KM = 60;

const toDate = (s) => {
  const [, d, m, y] = /(\d{1,2})\.(\d{1,2})\.(\d{4})/.exec(s ?? '') ?? [];

  const date = y ? `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}` : null;

  return date && isDate(date) ? date : null;
};

/** The lines without those naming or reaching a person. */
const withoutPeople = (lines) =>
  lines
    .filter((line) => !PERSON_LINE_RE.test(line))
    .flatMap((line) =>
      CONTACT_RE.test(line) || LED_BY_RE.test(line)
        ? line
            .split(
              /(?<=[.!?])\s+(?!\p{Ll}|Jänner|Januar|Februar|März|April|Mai|Juni|Juli|August|September|Oktober|November|Dezember)/u,
            )
            .filter((s) => !CONTACT_RE.test(s) && !LED_BY_RE.test(s))
        : [line],
    );

const linesOf = (html) =>
  withoutPeople(
    html
      .split(/<br\s*\/?>|<\/(?:p|li|h\d|div|header)>/i)
      .map(text)
      .filter(Boolean),
  );

/**
 * A page's text and its dates: `{ lines, dates: { [key]: { when, lines } } }`,
 * the key the date's id, or "@" and its day where the page doesn't link it.
 */
function detailOf(html) {
  const main =
    /<h1[^>]*id="maintitle".*?(?=<div class="c4p-contact|<footer)/s.exec(
      html,
    )?.[0];

  if (!main) {
    throw new Error('no event in the page');
  }

  const dates = {};

  // Each date's own part, so one without a link doesn't take the next one's id.
  for (const block of main
    .split(/(?=<h2>[^<]*\d{1,2}\.\d{1,2}\.\d{4})/)
    .slice(1)) {
    const [, heading, body] = /^<h2>([^<]*)<\/h2>(.*)$/s.exec(block);

    const when = text(heading);

    const id = /\/events\/anfrage\/\d+\/(\d+)/.exec(body)?.[1];

    dates[id ?? `@${toDate(when)}`] ??= {
      when,
      lines: linesOf(body.replace(/<div class='bookingline'.*$/s, '')),
    };
  }

  return {
    lines: linesOf(
      [...main.matchAll(/<div class="typography">(.*?)<\/div>/gs)]
        .map(([, block]) => block)
        .join('<br>'),
    ),
    dates,
  };
}

/** The one value `re` finds, null for none or several. */
const single = (s, re) => {
  const values = new Set(
    [...s.matchAll(re)].map(([, n]) => Number(n.replace(',', '.'))),
  );

  const [value] = values;

  return values.size === 1 && value > 0 ? value : null;
};

async function eventOf(item, url, detail, getHome, cacheDir) {
  const sourceKey = `naturfreunde:${item.id}`;

  const notes = [];

  const [from, to = from] = item.date_str.split(' bis ').map(toDate);

  const own = detail.dates[item.id] ??
    detail.dates[`@${from}`] ?? { when: '', lines: [] };

  const lines = [...new Set(withoutPeople([...detail.lines, ...own.lines]))];

  const all = lines.join('\n');

  let startPoint =
    item.lat && item.lon ? { lat: item.lat, lon: item.lon } : null;

  let placed = null;

  // When they meet at the very place the LLM chose of several.
  let timeThere = null;

  // The words of that place, if the LLM found no time for it.
  let untimed = null;

  if (startPoint && !inAustria(startPoint)) {
    notes.push('its coordinates are not in Austria');

    startPoint = null;
  } else if (!startPoint) {
    const answer = await meetingPlace({
      title: item.title,
      text: all,
      organizer: item.organisation,
      cacheDir,
      language: 'de',
    });

    if (answer) {
      timeThere = /^\d{1,2}:\d{2}$/.exec(answer.time ?? '')?.[0] ?? null;

      const home = await getHome();

      placed = home && (await placeNear(answer, home));

      startPoint = placed?.point ?? null;

      if (!timeThere && answer.place) {
        untimed = wordsOf(`${answer.place} ${answer.municipality ?? ''}`);
      }

      const asked = JSON.stringify(answer);

      notes.push(
        placed
          ? `${placed.at} "${placed.name}" for ${asked}`
          : `no place for ${asked}`,
      );
    } else {
      notes.push(
        llmAvailable() ? 'no answer' : 'no place: no ANTHROPIC_API_KEY',
      );
    }
  }

  const [begin, finish = ''] = own.when.split(' bis ');

  const timeIn = (s) => /\b(\d{1,2}:\d{2})\b/.exec(s)?.[1].padStart(5, '0');

  // Several meeting points have a time each: which one's isn't known.
  const meetingTimes = new Set(
    [...all.matchAll(/treffpunkt[^\n]*?\b(\d{1,2}[:.]\d{2})\s*uhr/gi)].map(
      ([, t]) => t,
    ),
  );

  const pageTime =
    timeIn(begin) ??
    (meetingTimes.size === 1 ? [...meetingTimes][0] : undefined);

  // The pick-up's, if the text gives it beside another place than the pin's.
  const elsewhere =
    untimed &&
    pageTime &&
    lines
      .filter((line) =>
        new RegExp(
          `\\b${pageTime.replace(/^0/, '0?').replace(/[:.]/, '[:.]')}\\b`,
        ).test(line),
      )
      .some((line) => {
        const words = new Set(wordsOf(line));

        return (
          /treffpunkt|abfahrt|bahnhof|\bh?bf\b|\bhbf\b|\bzug|\bbus/i.test(
            line,
          ) &&
          /\p{L}{4}/u.test(line.replace(/treffpunkt|uhr|abfahrt/gi, '')) &&
          !untimed.some((w) => w.length > 3 && words.has(w))
        );
      });

  const time = timeThere ?? (elsewhere ? undefined : pageTime);

  const [, h, m] = /^(\d+)[:.](\d+)$/.exec(time ?? '') ?? [];

  const timed = h && Number(h) < 24 && Number(m) < 60 && Number(h) + Number(m);

  const endTime = timeIn(finish);

  const startAt = timed
    ? zonedToIso(from, `${h.padStart(2, '0')}:${m}`, 'Europe/Vienna')
    : `${from}T00:00:00.000Z`;

  let endAt = null;

  if (timed && endTime) {
    endAt = zonedToIso(to, endTime, 'Europe/Vienna');
  } else if (to > from) {
    endAt = timed
      ? zonedToIso(addDays(to, 1), '00:00', 'Europe/Vienna')
      : `${to}T00:00:00.000Z`;
  }

  if (endAt && endAt <= startAt) {
    endAt = null;

    notes.push('end before the start, dropped');
  }

  const km = single(
    lines.filter((line) => !DRIVE_RE.test(line)).join('\n'),
    // A range's end, not the 5 of "10.5", no speed.
    /(?<!\d|\d[.,])(?:\d+(?:[.,]\d+)?\s*[-–]\s*)?(\d+(?:[.,]\d+)?)\s*(?:km|kilometer)\b(?!\s*\/\s*h)/gi,
  );

  const distance = km && km <= MAX_KM ? km : null;

  const ascent = ascentIn(lines);

  const description = [
    ...lines.map(md),
    placed?.at === 'summit'
      ? `Der Treffpunkt ließ sich nicht verorten; die Karte zeigt das Ziel, ${md(placed.name)}.`
      : null,
    placed?.at === 'town'
      ? `Die Karte zeigt nur den Ort, ${md(placed.name)}, nicht den genauen Treffpunkt.`
      : null,
    `**Veranstalter:** ${md(item.organisation)}`,
    `**Quelle:** ${url}`,
  ]
    .filter(Boolean)
    .join('\n\n');

  return {
    url,
    sourceKey,
    notes,
    body: startPoint
      ? {
          sourceKey,
          title: item.title.trim().replace(/\s+/g, ' '),
          description,
          startAt,
          endAt,
          dateOnly: !timed,
          startPoint,
          transports: ['hiking'],
          distance: distance ? Math.round(distance * 1000) : null,
          ascent,
        }
      : null,
  };
}

/** Each group's state, by the site's own tree of them. */
async function statesOfGroups() {
  await assertAllowed(GROUPS_URL);

  const { portals } = JSON.parse(
    await politeFetch(GROUPS_URL, { 'Content-Type': 'application/json' }, '{}'),
  );

  return new Map(
    portals.flatMap((portal) =>
      [portal, ...(portal.children ?? [])].map(({ name }) => [
        name,
        portal.name.replace(/^Naturfreunde\s+/, ''),
      ]),
    ),
  );
}

/** Every item of the hiking categories. */
async function listed() {
  await assertAllowed(API_URL);

  const items = new Map();

  let complete = true;

  for (const category of CATEGORIES) {
    const read = [];

    let total = 0;

    for (let page = 1, pages = 1; page <= pages; page++) {
      const answer = JSON.parse(
        await politeFetch(
          API_URL,
          { 'Content-Type': 'application/json' },
          JSON.stringify({
            maincategoryid: '1000',
            subcategoryids: category,
            pagesize: PAGE_SIZE,
            page,
          }),
        ),
      );

      if (answer.status !== 'ok' || !Array.isArray(answer.items)) {
        throw new Error('naturfreunde.at: the list is not readable');
      }

      pages = answer.items_pagination.total_pages;

      total = answer.items_pagination.total_items;

      read.push(...answer.items.map((item) => item.id));

      for (const item of answer.items) {
        items.set(item.id, item);
      }
    }

    // The list moves on while it is paged, and a hike so missed isn't gone.
    complete &&= new Set(read).size >= total;
  }

  return { list: [...items.values()], complete };
}

/** The events from `from` to `to`, each `{ url, sourceKey, notes, body, failed? }`. */
async function harvest({ from, to, limit, today, cacheDir }) {
  const { list, complete } = await listed();

  const urlOf = (item) => new URL(item.link, ORIGIN).href;

  const wanted = list
    .map((item) => ({ item, days: item.date_str.split(' bis ').map(toDate) }))
    .filter(
      ({ item, days: [first, last = first] }) =>
        first &&
        last &&
        last >= from &&
        first <= to &&
        daysBetween(first, last) < MAX_DAYS &&
        !NOT_EVENT_RE.test(item.title),
    )
    .toSorted((a, b) => a.days[0].localeCompare(b.days[0]))
    .slice(0, limit)
    .map(({ item }) => item);

  console.error(
    `naturfreunde.at: ${list.length} listed, ${wanted.length} hikes of a day or two`,
  );

  const states = await statesOfGroups();

  const cache = pageCache(cacheDir, 'naturfreunde', today);

  cache.keepOnly(new Set(list.map(urlOf)));

  // Dates of one event share its page.
  const listKeys = Map.groupBy(list, urlOf);

  const results = complete ? [] : [keepsAll('naturfreunde')];

  try {
    for (const item of wanted) {
      const url = urlOf(item);

      // One bad page is skipped; `failed` keeps its event from counting as gone.
      try {
        const listKey = JSON.stringify(
          listKeys.get(url).map((i) => [i.id, i.title, i.text, i.date_str]),
        );

        const detail = await cache.get(
          url,
          listKey,
          toDate(item.date_str),
          detailOf,
        );

        results.push(
          isOff(item) || isCalledOff(item, detail)
            ? calledOff(url, `naturfreunde:${item.id}`)
            : await eventOf(
                item,
                url,
                detail,
                () => homeOf(item.organisation, states.get(item.organisation)),
                cacheDir,
              ),
        );
      } catch (err) {
        console.error(`  ${url}: ${err}`);

        results.push({
          url,
          sourceKey: `naturfreunde:${item.id}`,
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
  key: 'naturfreunde',
  /** For `--create-organizer`; its id then goes into `organizerId`. */
  organizer: { name: 'Naturfreunde Österreich' },
  /** The account the events are entered for, on www.freemap.sk. */
  organizerId: 11180,
  harvest,
};

export { detailOf, eventOf };
