import assert from 'node:assert/strict';
import test from 'node:test';
import { rankOf, THIN_CELL, thinPoints } from './thinPoints.js';

type P = { x: number; y: number; id: number; source: number; rating?: number };

const thin = (points: P[], rank: (p: P) => number) =>
  thinPoints(points, rank, (a, b) => b.source - a.source || b.id - a.id)
    .map((p) => p.id)
    .sort((a, b) => a - b);

test('keeps the highest ranked point of each cell', () => {
  const rating = rankOf('rating', undefined);

  assert.deepEqual(
    thin(
      [
        { x: 1, y: 1, id: 1, source: 0, rating: 2 },
        { x: 2, y: 3, id: 2, source: 0, rating: 5 },
        { x: THIN_CELL + 1, y: 1, id: 3, source: 0, rating: 1 },
      ],
      rating,
    ),
    [2, 3],
  );
});

test('breaks ties by the last in the given order, whatever the input order', () => {
  const own = rankOf('premium', undefined);

  const points: P[] = [
    { x: 1, y: 1, id: 9, source: 1 },
    { x: 1, y: 1, id: 7, source: 0 },
    { x: 1, y: 1, id: 8, source: 0 },
  ];

  assert.deepEqual(thin(points, own), [7]);

  assert.deepEqual(thin(points.toReversed(), own), [7]);
});

test('aligns its cells across the buffer', () => {
  const own = rankOf('own', undefined);

  // Just past the tile's west edge, one cell; just inside, the next.
  assert.deepEqual(
    thin(
      [
        { x: -1, y: 1, id: 1, source: 0 },
        { x: 1, y: 1, id: 2, source: 0 },
      ],
      own,
    ),
    [1, 2],
  );
});

test('ranks own photos, the viewer’s, and missing values as 0', () => {
  assert.equal(rankOf('own', undefined)({ source: 0 }), 1);

  assert.equal(rankOf('own', undefined)({ source: 1 }), 0);

  assert.equal(rankOf('mine', 5)({ source: 0, userId: 5 }), 1);

  assert.equal(rankOf('mine', 5)({ source: 0, userId: 6 }), 0);

  assert.equal(rankOf('mine', undefined)({ source: 0, userId: null }), 0);

  assert.equal(rankOf('takenAt', undefined)({ source: 0 }), 0);
});
