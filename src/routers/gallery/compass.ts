/** The tags read; a malformed one may be a number, whatever exifreader types. */
type Tags = {
  Make?: { description: unknown };
  Model?: { description: unknown };
};

// Phones whose directions, compared with where the sun stands in their photos,
// are random or a quarter turn off.
const UNRELIABLE_MODELS =
  /^(Pixel\b.*|QCAM-AA|COOLPIX W300|D5803|GT-I9295|M2101K6G|Mi MIX 2S|Redmi 3S|iPhone 5)$/i;

const UNRELIABLE_MAKES = /^Lenovo\b/i;

const text = (tag?: { description: unknown }) =>
  String(tag?.description ?? '').trim();

/** Whether the direction a photo came with says nothing of where it looks. */
function isCompassUnreliable(tags: Tags, azimuth: number): boolean {
  return (
    // What a phone with no reading writes; hardly ever the true north.
    azimuth === 0 ||
    UNRELIABLE_MODELS.test(text(tags.Model)) ||
    UNRELIABLE_MAKES.test(text(tags.Make))
  );
}

/**
 * The direction to show for an uploaded photo: the one sent, unless it is only
 * the photo's own (`exifAzimuth`) and that is not to be trusted.
 */
export function trustedAzimuth(
  azimuth: number | null | undefined,
  exifAzimuth: number | null,
  tags: Tags,
): number | null {
  if (azimuth == null) {
    return null;
  }

  if (exifAzimuth === null) {
    return azimuth;
  }

  const diff = Math.abs(azimuth - exifAzimuth);

  // `exifAzimuth` is rounded to a tenth.
  const isOwn = Math.min(diff, 360 - diff) < 0.06;

  return isOwn && isCompassUnreliable(tags, azimuth) ? null : azimuth;
}
