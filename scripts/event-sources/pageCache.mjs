// The detail pages of a source, kept between runs: one is read again when its
// list entry changes, when it is one to three weeks old, and daily in the week
// before the event, for a late change or cancellation.

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { addDays, assertAllowed, politeFetch } from './fetch.mjs';

const DAY_MS = 86_400_000;

// Under a day, or a nightly run would find yesterday's page just too new.
const NEAR_MS = 0.8 * DAY_MS;

/** By the URL, so pages read in one night don't all expire in one. */
const maxAge = (url) =>
  (7 + (createHash('sha256').update(url).digest()[0] % 15)) * DAY_MS;

/** The cache of `<name>.json`; `save` it when done, whatever failed. */
export function pageCache(cacheDir, name, today) {
  const path = join(cacheDir, `${name}.json`);

  let pages = {};

  try {
    pages = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    // First run.
  }

  let unsaved = 0;

  const save = () => {
    mkdirSync(cacheDir, { recursive: true });

    writeFileSync(path, JSON.stringify(pages));

    unsaved = 0;
  };

  return {
    save,

    /** Drops the pages of `urls` no longer listed. */
    keepOnly(urls) {
      pages = Object.fromEntries(
        Object.entries(pages).filter(([url]) => urls.has(url)),
      );
    },

    /**
     * What `extract` (may be async) takes of the page at `url`; `listKey` is
     * its list entry, a change of which reads the page again, and
     * `date` the event's. `extract` also gets the data
     * kept before, and what it marks `incomplete` isn't kept.
     */
    async get(url, listKey, date, extract) {
      const cached = pages[url];

      if (
        cached?.listKey === listKey &&
        Date.now() - cached.fetchedAt <=
          (date <= addDays(today, 7) ? NEAR_MS : maxAge(url))
      ) {
        return cached.data;
      }

      await assertAllowed(url);

      console.error(`  ${url}`);

      const data = await extract(await politeFetch(url), cached?.data);

      if (data.incomplete) {
        return data;
      }

      pages[url] = { listKey, fetchedAt: Date.now(), data };

      if (++unsaved >= 25) {
        save();
      }

      return data;
    },
  };
}

/** A result keeping all the source's events here, as its list wasn't read whole. */
export const keepsAll = (key) => ({
  url: null,
  sourceKey: null,
  keeps: `${key}:`,
  notes: ['the list changed while it was read; nothing deleted'],
  body: null,
});

/** A result deleting the event here, whatever is kept: the source calls it off. */
export const calledOff = (url, sourceKey) => ({
  url,
  sourceKey,
  gone: true,
  notes: ['called off'],
  body: null,
});
