import assert from 'node:assert/strict';
import { test } from 'node:test';
import sharp, { type Sharp } from 'sharp';
import { pictureLook, similarity } from './pictureLook.js';

/** Blobs at places given by `seed`, over a sky and a ground. */
function scene(seed: number, shift = 0) {
  const blobs = Array.from({ length: 40 }, (_, i) => {
    const at = (n: number) => (Math.sin(seed * 99 + i * 7 + n) * 0.5 + 0.5) % 1;

    const grey = Math.round(at(3) * 255);

    return `<circle cx="${at(1) * 1200 + shift}" cy="${at(2) * 800}" r="${20 + at(4) * 60}" fill="rgb(${grey},${grey},${grey})"/>`;
  });

  return sharp(
    Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="800"><rect width="1200" height="800" fill="#ace"/><rect y="400" width="1200" height="400" fill="#352"/>${blobs.join('')}</svg>`,
    ),
  );
}

async function look(image: Sharp) {
  const thumbnail = await sharp(await image.toBuffer())
    .resize({ width: 288, height: 192, fit: 'fill' })
    .webp({ quality: 75 })
    .toBuffer();

  const result = await pictureLook(thumbnail);

  assert(result);

  return result;
}

test('a smaller, recompressed copy looks the same', async () => {
  const original = await look(scene(1).jpeg({ quality: 95 }));

  const copy = await look(scene(1).resize(400).jpeg({ quality: 60 }));

  assert(similarity(original, copy) > 0.9925);
});

test('a shot from a step aside does not', async () => {
  const s = similarity(
    await look(scene(1).png()),
    await look(scene(1, 40).png()),
  );

  assert(s < 0.9, String(s));
});

test('nor another landscape, for all its sky and ground', async () => {
  const s = similarity(await look(scene(1).png()), await look(scene(2).png()));

  assert(s < 0.9, String(s));
});

test('a plain picture looks like nothing', async () => {
  const plain = sharp({
    create: { width: 300, height: 200, channels: 3, background: '#a52' },
  });

  assert.equal(await pictureLook(await plain.jpeg().toBuffer()), null);
});
