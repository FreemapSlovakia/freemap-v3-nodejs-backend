/** What a photo's EXIF says of where the camera looked and how wide. */
export type ExifView = {
  /** The focal length in mm, as on a 35 mm film camera. */
  focalLength35: number | null;
  /** In degrees, above the horizon positive. */
  pitch: number | null;
  /** The compass direction in degrees, whatever azimuth the photo was given. */
  exifAzimuth: number | null;
};

/** The columns, by which the API returns them where asked. */
export const EXIF_VIEW_FIELDS = [
  'focalLength35',
  'pitch',
  'exifAzimuth',
] as const satisfies (keyof ExifView)[];

/** The tags read, as exifreader gives them, which types the maker note unknown. */
type Tags = {
  FocalLengthIn35mmFilm?: { value: unknown };
  GPSImgDirection?: { value: unknown };
  LensModel?: { description: string };
  MakerNote?: unknown;
};

// Below it some phones have stated the lens's own length, not the equivalent.
const MIN_FOCAL_LENGTH_35 = 12;

export function exifView(tags: Tags): ExifView {
  const focalLength35 = Math.round(number(tags.FocalLengthIn35mmFilm?.value));

  const direction = number(tags.GPSImgDirection?.value);

  const makerNote = tags.MakerNote as { value?: unknown } | undefined;

  const pitch = applePitch(makerNote?.value);

  return {
    focalLength35:
      focalLength35 >= MIN_FOCAL_LENGTH_35 && focalLength35 <= 0xffff
        ? focalLength35
        : null,
    // The front camera looks the other way; `0 -` for no negative zero.
    pitch:
      pitch !== null && /\bfront\b/i.test(tags.LensModel?.description ?? '')
        ? 0 - pitch
        : pitch,
    exifAzimuth: Number.isFinite(direction)
      ? round(((direction % 360) + 360) % 360) % 360
      : null,
  };
}

const round = (value: number) => Math.round(value * 10) / 10;

/**
 * A number or a rational; as text where the photo carries the tag in XMP too,
 * which exifreader prefers. NaN for anything else.
 */
function number(value: unknown): number {
  const parts = typeof value === 'string' ? value.split('/') : value;

  if (!Array.isArray(parts)) {
    return typeof parts === 'number' ? parts : Number.NaN;
  }

  return parts.length === 1 || parts.length === 2
    ? (parts[0] === '' ? Number.NaN : Number(parts[0])) / Number(parts[1] ?? 1)
    : Number.NaN;
}

const APPLE_HEADER = 'Apple iOS\0';

// Where the note's IFD starts, after the header, a version and the byte order.
const APPLE_IFD = 14;

const ACCELERATION_VECTOR = 8;

const SIGNED_RATIONAL = 10;

/**
 * The pitch from Apple's maker note, the only common one with it: the
 * accelerometer's vector in g, which points up when the phone is still, its z
 * the way the back camera looks. Offsets in the note are from its own start.
 */
function applePitch(value: unknown): number | null {
  if (!Array.isArray(value)) {
    return null;
  }

  const note = Buffer.from(value);

  if (
    note.length < APPLE_IFD + 2 ||
    note.toString('latin1', 0, APPLE_HEADER.length) !== APPLE_HEADER
  ) {
    return null;
  }

  const little = note.toString('latin1', APPLE_IFD - 2, APPLE_IFD) === 'II';

  const view = new DataView(note.buffer, note.byteOffset, note.length);

  try {
    const count = view.getUint16(APPLE_IFD, little);

    for (let i = 0; i < count; i++) {
      const entry = APPLE_IFD + 2 + i * 12;

      if (
        view.getUint16(entry, little) !== ACCELERATION_VECTOR ||
        view.getUint16(entry + 2, little) !== SIGNED_RATIONAL ||
        view.getUint32(entry + 4, little) !== 3
      ) {
        continue;
      }

      const at = view.getUint32(entry + 8, little);

      const [x = 0, y = 0, z = 0] = [0, 8, 16].map(
        (offset) =>
          view.getInt32(at + offset, little) /
          view.getInt32(at + offset + 4, little),
      );

      const length = Math.hypot(x, y, z);

      // Further from 1 g the phone was being moved, and it isn't what is up.
      return length > 0.8 && length < 1.2
        ? round((Math.asin(z / length) * 180) / Math.PI)
        : null;
    }
  } catch {
    // An offset past the end of a cut note.
  }

  return null;
}
