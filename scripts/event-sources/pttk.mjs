// Poland's walks of PTTK branches that publish a calendar, each in a way of its
// own: `list` of a site gives its outings, and the LLM reads of each one's text
// where the walk starts, as most begin with a coach from town.

import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  addDays,
  assertAllowed,
  decodeEntities,
  isDate,
  md,
  politeFetch,
  politeFetchFile,
  text,
  zonedToIso,
} from './fetch.mjs';
import { calendarEvents, llmAvailable, meetingPlace } from './llm.mjs';
import { calledOff, pageCache } from './pageCache.mjs';
import { placeNear } from './placeNear.mjs';

// Around where the LLM has the start, of namesakes all over the country.
const APPROX_KM = 40;

// Around the branch's town, where it can't tell: no coach trip.
const HOME_KM = 60;

// For a name there is only one of, as far as coaches go.
const UNIQUE_KM = 400;

// Longer ones are tours.
const MAX_DAYS = 4;

const OFF_RE = /odwołan/i;

// In a text, the outing itself: not "pociąg odwołany".
const TEXT_OFF_RE =
  /^\W*odwołan|(?:rajd|wycieczka|spacer|impreza|wyjazd|wędrówka)\s+(?:zostaje?\s+)?odwołan/im;

// A leader's name, a phone, an email, an account or a web address. Not "szlak
// prowadzi przez las".
const PERSON_RE =
  /[\w.+-]+(?:@|\(at\))[\w-]+|(?:\+48\s?)?(?<!\d)\d{3}[\s-]?\d{3}[\s-]?\d{3}(?!\d)|(?<!\d)\d{2}(?:\s?\d{4}){5,6}|https?:|www\.|\btel\b|telefon|rachun|\bkont[oa]\b/iu;

// Case matters to a name, which the flag above ignores.
const LEADER_RE =
  /[Pp]\p{L}*rowadz\p{L}*\s*:|[Pp]\p{L}*rowadz\p{L}*\s+\p{Lu}\p{Ll}+[\s-]+\p{Lu}\p{Ll}+|\bkol\.?\s+\p{Lu}\p{Ll}+/u;

/** The parts of a text split by `by` that name or reach no person. */
const impersonal = (s, by, joint) =>
  s
    .split(by)
    .filter((part) => !PERSON_RE.test(part) && !LEADER_RE.test(part))
    .join(joint);

const MONTHS =
  'stycznia lutego marca kwietnia maja czerwca lipca sierpnia września października listopada grudnia'.split(
    ' ',
  );

const isoDate = (y, m, d) => {
  const date = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

  return isDate(date) ? date : null;
};

/**
 * `[first, last]` of "9 stycznia 2027", "30-31 stycznia 2027", "29.01 -
 * 31.01.2027", "2027-03-13 – 2027-03-14", "30 grudnia - 2 stycznia 2027"; empty
 * where it can't be read.
 */
function datesIn(s) {
  const t = s
    .replace(/(\d{4})-(\d{2})-(\d{2})/g, '$3.$2.$1')
    .replace(/\b(\d{1,2})-(\d{1,2})-(\d{4})\b/g, '$1.$2.$3')
    .replace(/(?<=\d)\s+(\p{L}+)/gu, (whole, name) => {
      const month = MONTHS.indexOf(name.toLowerCase()) + 1;

      return month ? `.${month}.` : whole;
    })
    .replace(/\.\s+(?=\d{4})/g, '.');

  const [, d1, m1, y1, d2, m2, y2] =
    /(?:(?<!\d)(\d{1,2})(?:\.(\d{1,2})\.?(\d{4})?)?\s*(?:[-–]|i|do)\s*)?(?<!\d)(\d{1,2})\.(\d{1,2})\.(\d{4})/.exec(
      t,
    ) ?? [];

  const last = y2 ? isoDate(y2, m2, d2) : null;

  if (!last || !d1) {
    return last ? [last, last] : [];
  }

  const month = m1 ?? m2;

  // Over the new year, the first day's year unsaid.
  const year = y1 ?? (Number(month) > Number(m2) ? y2 - 1 : y2);

  const first = isoDate(year, month, d1);

  return first && first <= last ? [first, last] : [];
}

/** An HTML block as lines. */
const linesOf = (html) =>
  html
    .replace(/<(script|style)\b.*?<\/\1>/gs, '')
    .split(/<br\s*\/?>|<\/(?:p|li|h\d|div|tr|td)>/i)
    .map(text)
    .filter(Boolean)
    .join('\n');

/** A page's own part between two patterns, as lines. */
function between(html, start, end) {
  const from = html.search(start);

  if (from < 0) {
    throw new Error('the page has no description where it used to');
  }

  const rest = html.slice(from);

  const to = rest.search(end);

  return linesOf(to > 0 ? rest.slice(0, to) : rest);
}

async function page(url) {
  await assertAllowed(url);

  return politeFetch(url);
}

/** A detail page's data, or what went wrong, so one page doesn't fail its site. */
async function tried(read) {
  try {
    return await read();
  } catch (error) {
    return { error };
  }
}

/**
 * Each site's `list({ cache, cacheDir, from, today, keep })`: `{ id, url, dates,
 * title, text, organizer?, off?, error? }`, `id` stable for the same outing.
 */
const SITES = [
  {
    id: 'nowa-huta',
    organizer: 'Hutniczo-Miejski Oddział PTTK w Krakowie',
    home: { lat: 50.072, lon: 20.037 },
    async list({ cache, from }) {
      const html = await page('https://nowahuta.pttk.pl/wycieczki/');

      const rows = [
        ...html.matchAll(
          /<tr data-href="(https:\/\/nowahuta\.pttk\.pl\/produkt\/([^/"]+)\/)"([^>]*)>(.*?)<\/tr>/gs,
        ),
      ];

      const items = [];

      for (const [, url, path, classes, row] of rows) {
        const cell = (label) =>
          text(
            new RegExp(`<td data-label="${label}">(.*?)</td>`, 's').exec(
              row,
            )?.[1] ?? '',
          );

        const title = cell('Nazwa');

        const item = {
          id: slug(decodeURIComponent(path)),
          url,
          dates: datesIn(cell('Data')),
          title,
          organizer: `Hutniczo-Miejski Oddział PTTK w Krakowie, ${cell('Organizator')}`,
          off: /cancel/.test(classes),
        };

        if (!item.dates.length) {
          items.push({
            ...item,
            error: new Error(`no date in "${cell('Data')}"`),
          });
        } else if (item.dates[1] >= from) {
          items.push({
            ...item,
            ...(await tried(() =>
              cache.get(
                url,
                `${title}|${item.dates}`,
                item.dates[0],
                (detail) => ({
                  text: [
                    text(
                      /<p class="price">(.*?)<\/p>/s.exec(detail)?.[1] ?? '',
                    ),
                    between(
                      detail,
                      /<div class="[^"]*pttk-trip-number/,
                      /Prowadząc|pttk-leader|Polityka prywatności/,
                    ),
                  ].join('\n'),
                }),
              ),
            )),
          });
        }
      }

      return items;
    },
  },
  {
    id: 'kielce',
    organizer: 'PTTK Oddział Świętokrzyski w Kielcach',
    home: { lat: 50.874, lon: 20.633 },
    async list({ cache, today }) {
      const url = 'https://pttkkielce.pl/kalendarz-imprez';

      const html = await page(url);

      const upcoming = html.slice(
        Math.max(html.indexOf('Nadchodzące wydarzenia'), 0),
      );

      const paths = new Map(
        [
          ...upcoming.matchAll(/href="(\/kalendarz-imprez\/(\d+)-[^"?]+)"/g),
        ].map(([, path, id]) => [id, path]),
      );

      const items = [];

      for (const [id, path] of paths) {
        const link = new URL(path, url).href;

        // Soon enough for a change, as the list tells no date reliably.
        const detail = await tried(() =>
          cache.get(link, path, today, (body) => ({
            title: text(
              /class="[^"]*ic-title-header[^"]*"[^>]*>(.*?)<\/h\d>/s.exec(
                body,
              )?.[1] ?? '',
            ),
            dates: datesIn(
              [
                ...body.matchAll(
                  /class="ic-(?:single|period)-(?:start|end)date"[^>]*>(.*?)</g,
                ),
              ]
                .map(([, d]) => d)
                .join(' '),
            ),
            text: between(
              body,
              /<div id="ic-detail-desc"/,
              /<div[^>]*class="[^"]*ic-(?:all-dates|participants|info)|Terminy/,
            ),
          })),
        );

        if (!detail.error && (!detail.title || !detail.dates.length)) {
          detail.error = new Error('no title or date');
        }

        items.push({ id, url: link, ...detail });
      }

      return items;
    },
  },
  {
    id: 'olsztyn',
    organizer: 'Warmińsko-Mazurski Oddział PTTK w Olsztynie',
    home: { lat: 53.778, lon: 20.48 },
    // Its yearly calendar names no start; the walks appear here weeks ahead.
    async list({ from }) {
      const items = [];

      // Twenty articles a page, the newest first, a walk weeks before its day.
      for (let start = 0; start < 100; start += 20) {
        const url = `https://warmia.pttk.pl/index.php/wycieczki-piesze.html${start ? `?start=${start}` : ''}`;

        const html = await page(url);

        const heads = [
          ...html.matchAll(
            /<a href="(\/index\.php\/wycieczki-piesze\/(\d+)-[^"]+)"[^>]*>\s*(\d\d-\d\d-\d{4})\s+([^<]+?)\s*<\/a>/g,
          ),
        ];

        const found = heads
          .map((head, i) => ({
            id: head[2],
            url: new URL(head[1], url).href,
            dates: datesIn(head[3]),
            title: decodeEntities(head[4]),
            text: linesOf(
              html.slice(head.index + head[0].length, heads[i + 1]?.index),
            ).slice(0, 3000),
          }))
          // Links alone, of articles whole on the next page.
          .filter((item) => item.text.length > 40);

        items.push(...found);

        if (!found.some((item) => item.dates[1] >= from)) {
          break;
        }
      }

      return items;
    },
  },
  {
    id: 'slupsk',
    organizer: 'Regionalny Oddział PTTK w Słupsku',
    home: { lat: 54.464, lon: 17.028 },
    async list({ cacheDir, today, keep }) {
      const url = 'https://slupsk.pttk.pl/box/info/kalendarz.pdf';

      const pdfPath = join(cacheDir, 'pttk-slupsk.pdf');

      const metaPath = join(cacheDir, 'pttk-slupsk.json');

      let meta = {};

      try {
        readFileSync(pdfPath);

        meta = JSON.parse(readFileSync(metaPath, 'utf8'));
      } catch {
        // Not downloaded yet.
      }

      await assertAllowed(url);

      const file = await politeFetchFile(url, meta.lastModified);

      if (file) {
        mkdirSync(cacheDir, { recursive: true });

        writeFileSync(pdfPath, file.bytes);

        writeFileSync(
          metaPath,
          JSON.stringify({ lastModified: file.lastModified }),
        );
      }

      const calendar = execFileSync('pdftotext', ['-layout', pdfPath, '-'], {
        stdio: ['ignore', 'pipe', 'ignore'],
      }).toString();

      const year = /NA ROK (20\d\d)/i.exec(calendar)?.[1];

      // Next year's replaces this one's at the same address, its walks to come.
      if (year > today.slice(0, 4)) {
        keep(today.slice(0, 4));
      }

      const events = await calendarEvents({
        text: calendar,
        year: year ? Number(year) : null,
        publisher: 'Regionalny Oddział PTTK w Słupsku – kalendarz imprez',
        cacheDir,
      });

      if (!events) {
        throw new Error('no ANTHROPIC_API_KEY');
      }

      const walks = events.filter(
        (e) => isDate(e.date) && e.kinds.includes('hiking'),
      );

      const perDay = Map.groupBy(walks, (e) => e.date);

      return walks.map((e) => ({
        // By its day: the title may be worded anew when the PDF is read again.
        id:
          perDay.get(e.date).length > 1 ? `${e.date}-${slug(e.title)}` : e.date,
        url,
        dates: [e.date, e.endDate && isDate(e.endDate) ? e.endDate : e.date],
        title: e.title,
        organizer: e.organizer ?? undefined,
        text: '',
        // Read already, with the whole calendar.
        walk: {
          ...e,
          approx: null,
          onFoot: true,
          lengthKm: e.lengthsKm.length ? Math.max(...e.lengthsKm) : null,
        },
      }));
    },
  },
];

const slug = (s) =>
  s
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replaceAll(/ł/gi, 'l')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60);

async function eventOf(site, item, cacheDir) {
  const sourceKey = `pttk:${site.id}:${item.id}`;

  const organizer = item.organizer ?? site.organizer;

  const [start, end] = item.dates;

  const walk =
    item.walk ??
    (await meetingPlace({
      title: item.title,
      text: impersonal(item.text, '\n', '\n'),
      organizer,
      cacheDir,
      language: 'pl',
    }));

  const result = { url: item.url, sourceKey, notes: [], body: null };

  if (!walk) {
    result.notes.push(
      llmAvailable() ? 'no answer' : 'no place: no ANTHROPIC_API_KEY',
    );

    return result;
  }

  if (!walk.onFoot) {
    result.notes.push('not a walk');

    return result;
  }

  const { lat, lon } = walk.approx ?? {};

  const placed =
    (walk.approx
      ? await placeNear(walk, { lat, lon }, { country: null, maxKm: APPROX_KM })
      : await placeNear({ ...walk, summit: null }, site.home, {
          country: null,
          maxKm: HOME_KM,
        })) ??
    // A town has namesakes everywhere; a hut or a summit is taken if the only one.
    (await placeNear({ ...walk, municipality: null }, site.home, {
      country: null,
      maxKm: UNIQUE_KM,
      unique: true,
    }));

  const asked = JSON.stringify({
    place: walk.place,
    municipality: walk.municipality,
    summit: walk.summit,
    approx: walk.approx && [lat, lon],
    time: walk.time,
  });

  result.notes.push(
    placed
      ? `${placed.at} "${placed.name}" for ${asked}`
      : `no place for ${asked}`,
  );

  if (!placed) {
    return result;
  }

  const time = /^\d{1,2}:\d{2}$/.exec(walk.time ?? '')?.[0].padStart(5, '0');

  // Of the pin's place only, not of a summit or a town far around it.
  const timed = time && placed.at !== 'summit';

  const startPlace = [walk.place, walk.municipality].filter(Boolean);

  const details = impersonal(
    walk.details ?? '',
    /(?<=[.!?])\s+(?=\p{Lu})/u,
    ' ',
  );

  if (details !== (walk.details ?? '')) {
    result.notes.push('contacts dropped from the text');
  }

  const description = [
    details ? md(details) : null,
    startPlace.length
      ? `**Start:** ${md([timed ? time : null, ...new Set(startPlace)].filter(Boolean).join(', '))}`
      : null,
    placed.at === 'town' && walk.place
      ? `Mapa pokazuje tylko miejscowość ${md(placed.name)}, nie dokładne miejsce startu.`
      : null,
    placed.at === 'summit'
      ? `${startPlace.length ? 'Miejsca startu nie udało się odnaleźć na mapie' : 'Miejsce startu nie jest jeszcze podane'}; mapa pokazuje cel, ${md(placed.name)}.`
      : null,
    `**Organizator:** ${md(organizer)}`,
    `**Źródło:** ${item.url}`,
  ]
    .filter(Boolean)
    .join('\n\n');

  result.body = {
    sourceKey,
    title: item.title.replace(/\s+/g, ' ').trim(),
    description,
    startAt: timed
      ? zonedToIso(start, time, 'Europe/Warsaw')
      : `${start}T00:00:00.000Z`,
    endAt:
      end > start
        ? timed
          ? zonedToIso(addDays(end, 1), '00:00', 'Europe/Warsaw')
          : `${end}T00:00:00.000Z`
        : null,
    dateOnly: !timed,
    startPoint: placed.point,
    transports: ['hiking'],
    distance: walk.lengthKm > 0 ? Math.round(walk.lengthKm * 1000) : null,
    ascent: walk.ascent > 0 ? Math.round(walk.ascent) : null,
  };

  return result;
}

/** The events from `from` to `to`, each `{ url, sourceKey, notes, body, failed? }`. */
async function harvest({ from, to, limit, today, cacheDir }) {
  const results = [];

  const cache = pageCache(cacheDir, 'pttk', today);

  try {
    for (const site of SITES) {
      let items;

      // A site failing keeps its events and fails the run; the others go on.
      try {
        items = await site.list({
          cache,
          cacheDir,
          from,
          today,
          keep: (ids) =>
            results.push({
              url: null,
              sourceKey: null,
              keeps: `pttk:${site.id}:${ids}`,
              notes: ['kept, though no longer listed'],
              body: null,
            }),
        });

        if (!items.length) {
          throw new Error('nothing listed');
        }
      } catch (err) {
        console.error(`pttk ${site.id}: ${err}`);

        results.push({
          url: null,
          sourceKey: null,
          keeps: `pttk:${site.id}:`,
          failed: true,
          notes: [String(err)],
          body: null,
        });

        continue;
      }

      const wanted = items.filter(
        ({ error, dates: [first, last] = [] }) =>
          error ||
          (last >= from && first <= to && last < addDays(first, MAX_DAYS)),
      );

      console.error(
        `pttk ${site.id}: ${items.length} listed, ${wanted.length} in range`,
      );

      for (const item of wanted.slice(0, limit)) {
        const key = `pttk:${site.id}:${item.id}`;

        try {
          if (item.error) {
            throw item.error;
          }

          results.push(
            item.off || OFF_RE.test(item.title) || TEXT_OFF_RE.test(item.text)
              ? calledOff(item.url, key)
              : await eventOf(site, item, cacheDir),
          );
        } catch (err) {
          console.error(`  ${item.url}: ${err}`);

          results.push({
            url: item.url,
            sourceKey: key,
            failed: true,
            notes: [String(err)],
            body: null,
          });
        }
      }
    }
  } finally {
    cache.save();
  }

  return results;
}

export default {
  key: 'pttk',
  /** For `--create-organizer`; its id then goes into `organizerId`. */
  organizer: {
    name: 'Polskie Towarzystwo Turystyczno-Krajoznawcze',
  },
  /** The account the events are entered for, on www.freemap.sk. */
  organizerId: 11196,
  harvest,
};

export { datesIn, impersonal, SITES };
