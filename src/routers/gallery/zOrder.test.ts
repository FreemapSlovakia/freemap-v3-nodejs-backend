import assert from 'node:assert/strict';
import test from 'node:test';
import { toTile } from './mvt.js';
import { compareZOrder, zOrderKey } from './zOrder.js';

test('a tile lists its places as its four children do, row by row', () => {
  const [z, x, y] = [11, 1139, 704];

  // Spread over the tile evenly, by the plastic ratio.
  const places = Array.from({ length: 500 }, (_, i) => ({
    lon: ((x + ((i * 0.754878) % 1)) / 2 ** z) * 360 - 180,
    lat:
      (Math.atan(
        Math.sinh(Math.PI * (1 - (2 * (y + ((i * 0.56984) % 1))) / 2 ** z)),
      ) *
        180) /
      Math.PI,
  }));

  const sorted = places.toSorted((a, b) =>
    compareZOrder(zOrderKey(a), zOrderKey(b)),
  );

  const child = ({ lon, lat }: { lon: number; lat: number }) => {
    const [tx, ty] = toTile(lon, lat, z, x, y);

    return (ty >= 2048 ? 2 : 0) + (tx >= 2048 ? 1 : 0);
  };

  const children = sorted.map(child);

  assert.equal(new Set(children).size, 4);

  assert.deepEqual(children, children.toSorted());
});

test('at the coarsest level that tells them apart, y first', () => {
  const sign = (a: [number, number], b: [number, number]) =>
    Math.sign(compareZOrder({ x: a[0], y: a[1] }, { x: b[0], y: b[1] }));

  assert.equal(sign([0, 0], [1, 1]), -1);

  assert.equal(sign([1, 0], [0, 1]), -1);

  assert.equal(sign([0, 3], [4, 0]), -1);

  assert.equal(sign([5, 5], [5, 5]), 0);
});
