import { createHash } from 'node:crypto';

const FILES_URL = 'https://upload.wikimedia.org/wikipedia/commons';

const THUMBNAILS_URL = 'https://thumb.wikimedia.org/wikipedia/commons/thumb';

/**
 * One of the widths Wikimedia serves to other sites
 * (https://www.mediawiki.org/wiki/Common_thumbnail_sizes): a 3:2 photo 220 px
 * high, about as our own thumbnails.
 */
export const WIKIMEDIA_THUMBNAIL_WIDTH = 330;

// MediaWiki's `abbrvThreshold` on Commons, in bytes.
const MAX_NAME_LENGTH = 160;

/**
 * The address of a Commons file's thumbnail, or of the file itself where that is
 * no wider (`narrow`), which has none. `title` is the page dump's, its spaces
 * underscores.
 */
export function wikimediaThumbnailUrl(title: Buffer, narrow: boolean): string {
  const hash = createHash('md5').update(title).digest('hex');

  const name = title.toString('utf8');

  const path = `${hash[0]}/${hash.slice(0, 2)}/${encodeURIComponent(name)}`;

  if (narrow) {
    return `${FILES_URL}/${path}`;
  }

  const thumbName =
    title.length > MAX_NAME_LENGTH
      ? `thumbnail${name.slice(name.lastIndexOf('.')).toLowerCase()}`
      : name;

  return `${THUMBNAILS_URL}/${path}/${WIKIMEDIA_THUMBNAIL_WIDTH}px-${encodeURIComponent(thumbName)}`;
}
