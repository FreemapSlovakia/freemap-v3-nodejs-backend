import assert from 'node:assert/strict';
import test from 'node:test';
import {
  EXTENT,
  encodePointTile,
  tileBBox,
  toTile,
  VectorTile,
} from './mvt.js';

test('points with their properties, each key and value stored once', () => {
  const tile = VectorTile.toObject(
    VectorTile.decode(
      encodePointTile({
        pictures: [
          { x: 10, y: 20, properties: { source: 0, pano: true } },
          { x: -3, y: 5000, properties: { source: 0, rating: 3.5, x: null } },
        ],
        empty: [],
      }),
    ),
    { longs: Number },
  ) as {
    layers: {
      name: string;
      keys: string[];
      values: object[];
      features: { geometry: number[]; tags: number[] }[];
      extent: number;
    }[];
  };

  assert.equal(tile.layers.length, 1);

  const [layer] = tile.layers;

  assert.equal(layer?.name, 'pictures');

  assert.equal(layer?.extent, EXTENT);

  assert.deepEqual(layer?.keys, ['source', 'pano', 'rating']);

  assert.deepEqual(layer?.values, [
    { sint_value: 0 },
    { bool_value: true },
    { double_value: 3.5 },
  ]);

  // MoveTo once, then zigzagged x and y.
  assert.deepEqual(layer?.features[0]?.geometry, [9, 20, 40]);

  assert.deepEqual(layer?.features[1]?.geometry, [9, 5, 10000]);

  assert.deepEqual(layer?.features[1]?.tags, [0, 0, 2, 2]);
});

test("a tile's corners in its own coordinates, its box widened by the buffer", () => {
  const [minLon, minLat, maxLon, maxLat] = tileBBox(1, 1, 0);

  assert.deepEqual([minLon, maxLon], [0, 180]);

  assert.ok(minLat > -1e-9 && minLat < 1e-9);

  assert.ok(maxLat > 85 && maxLat <= 85.0511);

  const [x, y] = toTile(0, 0, 1, 1, 0);

  assert.ok(Math.abs(x) < 1e-6 && Math.abs(y - EXTENT) < 1e-6);

  assert.ok(tileBBox(1, 1, 0, 0.25)[0] < 0);
});
