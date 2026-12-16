import sharp from 'sharp';

const SIDE = 32;

const SIGMA = 3;

const kernel = Array.from({ length: 8 * SIGMA + 1 }, (_, i) =>
  Math.exp(-((i - 4 * SIGMA) ** 2) / (2 * SIGMA ** 2)),
);

const kernelSum = kernel.reduce((a, b) => a + b, 0);

/** Blurs rows and transposes, so twice does both directions. */
function blurRows(pixels: Float64Array) {
  const out = new Float64Array(pixels.length);

  for (let y = 0; y < SIDE; y++) {
    for (let x = 0; x < SIDE; x++) {
      let sum = 0;

      for (const [i, weight] of kernel.entries()) {
        const at = x + i - 4 * SIGMA;

        // mirrored at the edges
        const col = at < 0 ? -at - 1 : at >= SIDE ? 2 * SIDE - 1 - at : at;

        sum += weight * pixels[y * SIDE + col];
      }

      out[x * SIDE + y] = sum / kernelSum;
    }
  }

  return out;
}

/**
 * What a thumbnail looks like, for `similarity`; null for a plain one, which
 * would be like any other. Not for originals: shrunk from different sizes,
 * copies come out different. Without the overall light and dark, as a sky over
 * a ground makes all landscapes alike.
 */
export async function pictureLook(image: Buffer) {
  const raw = await sharp(image)
    .resize({ width: SIDE, height: SIDE, fit: 'fill' })
    .flatten()
    .toColourspace('b-w')
    .raw()
    .toBuffer();

  const pixels = Float64Array.from(raw);

  const blurred = blurRows(blurRows(pixels));

  const look = pixels.map((v, i) => v - blurred[i]);

  const mean = look.reduce((a, b) => a + b, 0) / look.length;

  const norm = Math.sqrt(look.reduce((a, v) => a + (v - mean) ** 2, 0));

  // a deviation of one level of 256
  return norm < SIDE ? null : look.map((v) => (v - mean) / norm);
}

/** 1 for the same picture, around 0 for unrelated ones. */
export function similarity(a: Float64Array, b: Float64Array) {
  return a.reduce((sum, v, i) => sum + v * b[i], 0);
}
