import sharp from 'sharp';
import { appLogger } from '../../logger.js';
import { EXIF_VIEW_FIELDS } from './exifView.js';

/** The columns a photo is placed in space by, returned where asked for. */
export const VIEW_FIELDS = [...EXIF_VIEW_FIELDS, 'width', 'height'] as const;

type Size = { width: number | null; height: number | null };

/** Of a picture's file, or of its start, where the size mostly is. */
async function readSize(input: string | Buffer): Promise<Size> {
  // Only the header is read, so a huge picture costs nothing.
  const { width, height } = (
    await sharp(input, { limitInputPixels: false }).metadata()
  ).autoOrient;

  return { width, height };
}

/**
 * A picture's size as it is seen, its EXIF orientation applied. Given the file's
 * start too, the file is opened only where that isn't enough.
 */
export async function pictureSize(path: string, head?: Buffer): Promise<Size> {
  const size = head && (await readSize(head).catch(() => undefined));

  if (size) {
    return size;
  }

  try {
    return await readSize(path);
  } catch (err) {
    appLogger.warn({ err, path }, 'Error reading picture size.');

    return { width: null, height: null };
  }
}

// A 35 mm film frame's, by whose diagonal phones state the equivalent length.
const FILM_DIAGONAL = Math.hypot(36, 24);

// Longer is a panorama put together, of which the focal length says nothing.
const MAX_ASPECT = 2.2;

/** How wide a photo looks, in whole degrees; undefined where unknown. */
export function horizontalFov({
  focalLength35,
  width,
  height,
  pano,
}: {
  focalLength35?: number | null;
  width?: number | null;
  height?: number | null;
  pano?: boolean | null;
}): number | undefined {
  if (
    !focalLength35 ||
    !width ||
    !height ||
    pano ||
    Math.max(width, height) / Math.min(width, height) > MAX_ASPECT
  ) {
    return undefined;
  }

  const frameWidth = (FILM_DIAGONAL * width) / Math.hypot(width, height);

  return Math.round(
    (2 * Math.atan(frameWidth / 2 / focalLength35) * 180) / Math.PI,
  );
}
