import { randomUUID } from 'node:crypto';
import {
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { dirname } from 'node:path';
import sharp from 'sharp';
import { getEnv } from '../../env.js';
import { picturesDir } from './constants.js';

const thumbnailsDir = getEnv(
  'PICTURE_THUMBNAILS_DIRECTORY',
  'data/picture-thumbnails',
);

/** The shorter side: 96 CSS px at 2×, 64 at 3×, also when cropped to a square. */
export const THUMBNAIL_SIDE = 192;

/** Bounds the longer side of a panorama, whose shorter one then gets smaller. */
export const THUMBNAIL_MAX_LENGTH = 3 * THUMBNAIL_SIDE;

// Half of libuv's threads, which file reads of the whole API share.
const MAX_CONCURRENT = 2;

export const thumbnailPath = (pathname: string) =>
  `${thumbnailsDir}/${pathname}.webp`;

/** The size a picture is fit into, never enlarged. */
export function thumbnailSize(width: number, height: number) {
  const scale = Math.min(
    1,
    THUMBNAIL_SIDE / Math.min(width, height),
    THUMBNAIL_MAX_LENGTH / Math.max(width, height),
  );

  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

const inProgress = new Map<string, Promise<void>>();

const waiting: (() => void)[] = [];

let running = 0;

/** A map view asks for dozens at once; each decodes a whole photo. */
async function limited<T>(fn: () => Promise<T>): Promise<T> {
  if (running < MAX_CONCURRENT) {
    running++;
  } else {
    // Handed the slot of the one finishing.
    await new Promise<void>((resolve) => waiting.push(resolve));
  }

  try {
    return await fn();
  } finally {
    const next = waiting.shift();

    if (next) {
      next();
    } else {
      running--;
    }
  }
}

/** The picture's file isn't an image sharp can decode; asking again won't help. */
export class UndecodablePictureError extends Error {}

async function shrink(source: string) {
  // Not by its name, under which sharp may have the unrotated picture cached.
  const picture = await readFile(source);

  try {
    // Some old photos are cut short; what is there makes a thumbnail still.
    const image = sharp(picture, { failOn: 'none' });

    const { autoOrient } = await image.metadata();

    return await image
      .rotate()
      .resize({
        ...thumbnailSize(autoOrient.width, autoOrient.height),
        fit: 'fill',
      })
      .webp({ quality: 75 })
      .toBuffer();
  } catch (cause) {
    throw new UndecodablePictureError('Undecodable picture', { cause });
  }
}

async function generate(source: string, path: string, mtime: Date) {
  const thumbnail = await shrink(source);

  await mkdir(dirname(path), { recursive: true });

  const tmp = `${path}.${randomUUID()}.tmp`;

  try {
    await writeFile(tmp, thumbnail);

    await utimes(tmp, mtime, mtime);

    await rename(tmp, path);
  } finally {
    await rm(tmp, { force: true });
  }

  // Deleted meanwhile, its thumbnail would stay for good.
  try {
    await stat(source);
  } catch (err) {
    await rm(path, { force: true });

    throw err;
  }
}

/**
 * The path of a picture's thumbnail, made if there is none. It carries the
 * picture's mtime, so one made before a rotation is told from a current one.
 * Rejects with ENOENT where the picture's file is missing.
 */
export async function ensureThumbnail(pathname: string) {
  const source = `${picturesDir}/${pathname}`;

  const path = thumbnailPath(pathname);

  const { mtime } = await stat(source);

  const existing = await stat(path).catch(() => undefined);

  if (existing?.mtime.getTime() === mtime.getTime()) {
    return { path, mtime, generated: false };
  }

  const key = `${mtime.getTime()}|${pathname}`;

  let job = inProgress.get(key);

  if (!job) {
    job = limited(() => generate(source, path, mtime)).finally(() => {
      inProgress.delete(key);
    });

    inProgress.set(key, job);
  }

  await job;

  return { path, mtime, generated: true };
}

/** For a deleted picture, its own file removed first (see `generate`). */
export async function removeThumbnail(pathname: string) {
  await rm(thumbnailPath(pathname), { force: true });
}
