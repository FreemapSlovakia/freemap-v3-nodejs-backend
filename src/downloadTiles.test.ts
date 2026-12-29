import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Feature, Polygon } from 'geojson';
import { calculateTiles, countTiles } from './downloadTiles.js';

const rectangle = (
  west: number,
  south: number,
  east: number,
  north: number,
): Feature<Polygon> => ({
  type: 'Feature',
  properties: null,
  geometry: {
    type: 'Polygon',
    coordinates: [
      [
        [west, south],
        [east, south],
        [east, north],
        [west, north],
        [west, south],
      ],
    ],
  },
});

/** Bounded, so an endless loop fails the test rather than hangs it. */
async function tiles(
  boundary: Feature<Polygon>,
  minZoom: number,
  maxZoom: number,
) {
  const found: string[] = [];

  for await (const tile of calculateTiles(boundary, minZoom, maxZoom)) {
    if (found.push(String(tile)) >= 1000) {
      break;
    }
  }

  return found;
}

test('an area reaching both poles ends at the last rows', async () => {
  const found = await tiles(rectangle(-180, -90, 180, 90), 0, 2);

  assert.equal(found.length, 1 + 4 + 16);

  assert.equal(new Set(found).size, found.length);
});

test('an area inside the world takes the tiles it touches', async () => {
  assert.deepEqual(await tiles(rectangle(17, 48, 18, 48.5), 5, 5), ['17,11,5']);
});

const world = rectangle(-180, -90, 180, 90);

test('counts what an area consists of, up to the limit', async () => {
  assert.equal(await countTiles(world, 0, 2, 21), 21);

  assert.equal(await countTiles(world, 0, 2, 20), 'overLimit');

  assert.equal(await countTiles(world, 0, 2, 0), 'overLimit');
});

test('refuses the whole world at a high zoom at once', async () => {
  const start = performance.now();

  assert.equal(await countTiles(world, 0, 20, 1_000_000), 'tooComplex');

  assert.ok(performance.now() - start < 1000);
});

test('counts a thin diagonal area, whose bbox is mostly outside it', async () => {
  const corridor: Feature<Polygon> = {
    type: 'Feature',
    properties: null,
    geometry: {
      type: 'Polygon',
      coordinates: [
        [
          [17, 48],
          [17.01, 48],
          [20.01, 50],
          [20, 50],
          [17, 48],
        ],
      ],
    },
  };

  const count = await countTiles(corridor, 8, 14, 1_000_000);

  assert.ok(typeof count === 'number' && count > 100);

  assert.equal(await countTiles(corridor, 8, 14, count), count);
});

test('refuses an outline too detailed for its size', async () => {
  const detailed = rectangle(10, 40, 20, 50);

  detailed.geometry.coordinates[0].splice(
    1,
    0,
    ...Array.from({ length: 10_000 }, (_, i) => [10 + (i + 1) / 1001, 40]),
  );

  assert.equal(await countTiles(detailed, 0, 14, 10_000_000), 'tooComplex');
});

test('lets other work run while counting', async () => {
  let ran = 0;

  const timer = setInterval(() => ran++, 1);

  await countTiles(rectangle(-90, -80, 90, 80), 9, 9, 10_000_000);

  clearInterval(timer);

  assert.ok(ran > 0);
});
