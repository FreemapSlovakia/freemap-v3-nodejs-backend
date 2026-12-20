// The LLM, only for what a parser can't read reliably: where an event's
// participants meet, and the summit a walk goes to, written in prose and
// inflected; and whole calendars whose layout differs by publisher. Needs
// ANTHROPIC_API_KEY; without it the question goes unanswered.

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import z from 'zod';

const MODEL = 'claude-haiku-5-5';

const PlaceSchema = z.object({
  /** The meeting point as a map names it, in the nominative; null if unsaid. */
  place: z.string().nullable(),
  /** The municipality it is in, in the nominative; null if unsaid. */
  municipality: z.string().nullable(),
  /** The summit a summit walk goes to, in the nominative; null for others. */
  summit: z.string().nullable(),
  /** The organizing club's home municipality, to tell namesakes apart. */
  organizerTown: z.string().nullable(),
});

// Bumped when the schema or the prompt changes, so cached answers are asked again.
const VERSION = 3;

const TimedPlaceSchema = z.object({
  ...PlaceSchema.shape,
  /** HH:MM when they meet at that place; null if unsaid. */
  time: z.string().nullable(),
});

const WalkSchema = z.object({
  ...TimedPlaceSchema.shape,
  /** Roughly where that is, only to tell places of one name apart. */
  approx: z.object({ lat: z.number(), lon: z.number() }).nullable(),
  /** An outing on foot anyone may join; not a meeting, tour, bike or boat trip. */
  onFoot: z.boolean(),
  lengthKm: z.number().nullable(),
  /** Metres. */
  ascent: z.number().nullable(),
  /** In the text's language, no person's name, phone, email or account. */
  details: z.string().nullable(),
});

// An input's wording keys its cached answer, so it also tells languages apart,
// and is to be changed with its prompt.
const LANGUAGES = {
  sk: {
    schema: PlaceSchema,
    input: ({ title, organizer, text }) =>
      `Názov: ${title}\nOrganizátor: ${organizer}\nText: ${text}`,
    system:
      'You read Slovak and Czech hiking event announcements. Give where the participants meet at the start, as a map would name it: the place (a station, square, chalet, summit, car park) and the municipality, both in the nominative case, without prepositions. "Odchod z námestia v Mýtnej" is place "námestie", municipality "Mýtna"; "Stretnutie na vrchole" of "Výstup na Babiu horu" is place "Babia hora". Use only what the text says; where it says neither, give null. Separately, for a walk to a summit, give that summit in the nominative ("Výstup na Babiu horu" is summit "Babia hora"); for any other event, null. Also give the organizing club\'s home municipality in the nominative, where its name or the text says it ("Námestovský KST" is "Námestovo"; "KST Turie, obec Turie" is "Turie"); otherwise null.',
  },
  de: {
    schema: TimedPlaceSchema,
    input: ({ title, organizer, text }) =>
      `Titel: ${title}\nVeranstalter: ${organizer}\nText: ${text}`,
    system:
      'You read Austrian hiking event announcements in German. Give where the walk itself starts, as a map would name it: the place (a station, car park, square, hut, inn) and the municipality, without prepositions. "Treffpunkt: 9:25 Uhr, Bahnhof Puchberg am Schneeberg" is place "Bahnhof Puchberg am Schneeberg", municipality "Puchberg am Schneeberg", time "09:25". Give the time, as HH:MM, only when the text gives it for that very place, else null. Where the text gives several meeting points, take the one at the start of the walk, never a pick-up for a shared train, bus or car ride before it; if it gives only such a pick-up, take the start from the route described, else null. Use only what the text and title say, nothing you know or guess; where they say neither, give null. Separately, for a walk to a summit, give that summit; for any other event, null. Also give the municipality in the organizing group\'s name ("Naturfreunde Hard" is "Hard"), otherwise null.',
  },
};

LANGUAGES.pl = {
  schema: WalkSchema,
  input: ({ title, organizer, text }) =>
    `Wycieczka: ${title}\nOrganizator: ${organizer}\nTekst: ${text}`,
  system:
    'You read announcements of outings of PTTK branches, in Polish. Give where the walk itself starts, as a map would name it in the nominative: the place (a station, car park, stop, hut, church) and the municipality or village. "Trasa: Piórków - Góra Szczytniak - Janowice" starts at municipality "Piórków"; a route from a mountain pass or a named car park has that as its place. Where participants first travel together by coach, train or bus, its stops are never the start: take the first point of the route walked. Use only what the text and title say, nothing you guess; where they say neither, give null. Give approx, roughly where that start is from what you know of the area, its latitude and longitude good to some 20 km, as many places share a name; null if you are unsure. Give the time, as HH:MM, only when the text says they meet or start at that very place then, else null. For a walk to a summit, or a title naming one, give that summit in the nominative as the map of its own country writes it, so a Slovak or Czech one in that language; only one the title or text names. Give approx for the summit or the first place in the title too, where no start is said. onFoot says whether it is an outing on foot: true for any trip to mountains, hills, valleys, huts or trails, and whenever a title naming such a place is all there is, as these are hiking clubs; false only for what is plainly something else: a meeting, a contest, a feast, sightseeing of towns by coach, a bike, ski, kayak or boat trip, theatre, a flight. Give its length in km and ascent in metres if said. The organizing branch\'s town is organizerTown. In details, write one to five plain sentences, wholly in Polish, for someone deciding whether to come: the route, its difficulty, where and when a joint coach or train leaves, the price and by when to sign up. Leave out whatever the text does not say, without remarking on it, and the date and number of the trip; never a person\'s name, phone, email, bank account or web address.',
};

const client = process.env.ANTHROPIC_API_KEY ? new Anthropic() : null;

let cache;

let cachePath;

export const llmAvailable = () => client !== null;

/**
 * Where an event's participants meet, from its title and text, as
 * `{ place, municipality, summit, organizerTown }` (any may be null), in German
 * with the `time` they meet there, in Polish a whole `WalkSchema`, or null
 * without a key.
 * Answers are cached by their input, so a rerun doesn't ask again.
 */
export async function meetingPlace({
  title,
  text,
  organizer,
  cacheDir,
  language = 'sk',
}) {
  if (!client) {
    return null;
  }

  if (!cache) {
    cachePath = join(cacheDir, 'llm-places.json');

    try {
      cache = JSON.parse(readFileSync(cachePath, 'utf8'));
    } catch {
      cache = {};
    }
  }

  const input = LANGUAGES[language].input({ title, organizer, text });

  const key = createHash('sha256')
    .update(`${MODEL}\n${VERSION}\n${input}`)
    .digest('hex');

  if (key in cache) {
    return cache[key];
  }

  const response = await client.messages.parse({
    model: MODEL,
    max_tokens: 4000,
    output_config: {
      effort: 'low',
      format: zodOutputFormat(LANGUAGES[language].schema),
    },
    system: LANGUAGES[language].system,
    messages: [{ role: 'user', content: input }],
  });

  const answer = response.parsed_output ?? null;

  cache[key] = answer;

  mkdirSync(cacheDir, { recursive: true });

  writeFileSync(cachePath, JSON.stringify(cache));

  return answer;
}

// A whole calendar is read at once, layouts differing by publisher.
const CALENDAR_MODEL = 'claude-opus-5-5';

const CALENDAR_VERSION = 1;

const CalendarEventSchema = z.object({
  /** YYYY-MM-DD. */
  date: z.string(),
  /** YYYY-MM-DD of a multi-day event's last day; null for one day. */
  endDate: z.string().nullable(),
  /** HH:MM when participants start or meet; null if unsaid. */
  time: z.string().nullable(),
  /** The name only: no edition, no date, as written but not in capitals. */
  title: z.string(),
  edition: z.number().nullable(),
  /** The organizing club, as written. */
  organizer: z.string().nullable(),
  kinds: z.array(z.enum(['hiking', 'bike', 'ski', 'water', 'other'])),
  /** Each route's length in km. */
  lengthsKm: z.array(z.number()),
  /** Ascent in metres, of the longest route; null if unsaid. */
  ascent: z.number().nullable(),
  /** Route, start and finish, fee and notes, without any person's name, phone or email. */
  details: z.string().nullable(),
  /** The organizer's website, if given; never a social network's. */
  web: z.string().nullable(),
  ...PlaceSchema.shape,
});

const CalendarSchema = z.object({ events: z.array(CalendarEventSchema) });

let calendarCache;

let calendarCachePath;

/**
 * The events of a club calendar — a PDF's or a page's `text`, or `images` of
 * scanned pages — each as {@link CalendarEventSchema}, or null without a key.
 * Cached by that input, so a calendar is read again only when it changes;
 * `year` null for a page naming its own years.
 */
export async function calendarEvents({
  text,
  images = [],
  year,
  publisher,
  cacheDir,
}) {
  if (!client) {
    return null;
  }

  if (!calendarCache) {
    calendarCachePath = join(cacheDir, 'llm-calendars.json');

    try {
      calendarCache = JSON.parse(readFileSync(calendarCachePath, 'utf8'));
    } catch {
      calendarCache = {};
    }
  }

  // A page holding several years, or naming its own, is given none.
  const input = `Kalendár: ${publisher}${year ? `, rok ${year}` : ''}\n\n${text ?? ''}`;

  const hash = createHash('sha256').update(
    `${CALENDAR_MODEL}\n${CALENDAR_VERSION}\n${input}`,
  );

  for (const image of images) {
    hash.update(image);
  }

  const key = hash.digest('hex');

  if (key in calendarCache) {
    return calendarCache[key];
  }

  // Streamed: a calendar's events run to many output tokens.
  const message = await client.beta.messages
    .stream({
      model: CALENDAR_MODEL,
      max_tokens: 64000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: {
        effort: 'low',
        format: betaZodOutputFormat(CalendarSchema),
      },
      system: [
        "You read a Slovak or Czech hiking club calendar (a PDF's text, a web page's text, or images of its pages) and list every public event in it, each once.",
        'Dates are in the calendar\'s year unless written otherwise; with no year given, in the year the page names for its list; a multi-day event gives its first day as date and its last as endDate. The time is when participants start or meet ("Štart: … o 8.30 hod" is 08:30); for a start window ("6.00 h – 12.00 h") its beginning; null if unsaid.',
        'Give the title in the case it would be written normally, not in capitals, without the edition, which goes to edition ("47. ročník" is 47).',
        'kinds: hiking for walks and marches (P, pešo, vysokohorská), bike for cycling (C, cyklo), ski, water, other for the rest; an event may have several.',
        "details: the route, start, finish, fee and practical notes in a sentence or few, in the calendar's language; leave out every person's name, phone number and email.",
        'For the start, give the meeting place and its municipality as a map names them, in the nominative, without prepositions ("Štart: Dolný Lopašov, turistický klub" is place "turistický klub", municipality "Dolný Lopašov"); for a walk to a summit with no meeting place, that summit as summit; the organizing club\'s home municipality as organizerTown where its name or the text says it. Use only what the text says; otherwise null.',
        "Skip pages of general information, calendar grids, adverts, a website's menus and lists of summits or badges that are not events.",
      ].join('\n'),
      messages: [
        {
          role: 'user',
          content: [
            ...images.map((data) => ({
              type: 'image',
              source: {
                type: 'base64',
                media_type: 'image/jpeg',
                data: data.toString('base64'),
              },
            })),
            { type: 'text', text: input },
          ],
        },
      ],
    })
    .finalMessage();

  if (
    message.stop_reason === 'refusal' ||
    message.stop_reason === 'max_tokens'
  ) {
    throw new Error(
      `calendar of ${publisher}${year ? ` ${year}` : ''}: ${message.stop_reason}`,
    );
  }

  const json = message.content.find((b) => b.type === 'text')?.text;

  const answer = CalendarSchema.parse(JSON.parse(json ?? '')).events;

  // A fallback model's reading is used once, not kept as this model's.
  if (!message.content.some((b) => b.type === 'fallback')) {
    calendarCache[key] = answer;

    mkdirSync(cacheDir, { recursive: true });

    writeFileSync(calendarCachePath, JSON.stringify(calendarCache));
  }

  return answer;
}
