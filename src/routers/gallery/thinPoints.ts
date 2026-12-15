import { EXTENT } from './mvt.js';

/** What the client draws on top, as its `symbol-sort-key` orders the dots. */
export const THIN_ORDERS = [
  'own',
  'mine',
  'premium',
  'rating',
  'takenAt',
  'createdAt',
] as const;

export type ThinOrder = (typeof THIN_ORDERS)[number];

/**
 * The client's deepest tile, stretched over the zooms past it, where a cell
 * would hide photos that stand apart: not thinned.
 */
export const THIN_BELOW_ZOOM = 14;

/** A cell's side in tile units: 4 px of a 512 px tile, ≤ 21 000 per tile. */
export const THIN_CELL = EXTENT / 128;

type Ranked = {
  source: number;
  userId?: number | null;
  premium?: boolean | null;
  rating?: number | null;
  takenAt?: number | null;
  createdAt?: number | null;
};

/** Higher on top; own photos over Wikimedia ones only in the `own` order. */
export function rankOf(
  order: ThinOrder,
  viewerId: number | undefined,
): (p: Ranked) => number {
  switch (order) {
    case 'own':
      return (p) => (p.source === 0 ? 1 : 0);
    case 'mine':
      return (p) => (p.source === 0 && p.userId === viewerId ? 1 : 0);
    case 'premium':
      return (p) => (p.premium ? 1 : 0);
    default:
      return (p) => p[order] ?? 0;
  }
}

/**
 * The topmost point of each cell, the rest hidden under it anyway. The grid is
 * the tile's, so neighbouring tiles agree on a point in their shared buffer;
 * of points ranked alike it is the last in `compare`'s order, the one drawn
 * on top.
 */
export function thinPoints<T extends { x: number; y: number }>(
  points: T[],
  rank: (point: T) => number,
  compare: (a: T, b: T) => number,
): T[] {
  const best = new Map<string, { point: T; rank: number }>();

  for (const point of points) {
    const key = `${Math.floor(point.x / THIN_CELL)},${Math.floor(point.y / THIN_CELL)}`;

    const r = rank(point);

    const held = best.get(key);

    if (
      !held ||
      r > held.rank ||
      (r === held.rank && compare(point, held.point) > 0)
    ) {
      best.set(key, { point, rank: r });
    }
  }

  return [...best.values()].map(({ point }) => point);
}
