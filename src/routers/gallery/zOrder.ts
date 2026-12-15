import { EXTENT, toTile } from './mvt.js';

/** A place on the whole world's grid, the same in whatever tile it is drawn. */
type ZOrderKey = { x: number; y: number };

// Within 31 bits, as `^` takes.
const WORLD_SIZE = 2 ** 30;

export function zOrderKey({
  lon,
  lat,
}: {
  lon: number;
  lat: number;
}): ZOrderKey {
  const [x, y] = toTile(lon, lat, 0, 0, 0);

  return {
    x: Math.floor((x / EXTENT) * WORLD_SIZE),
    y: Math.floor((y / EXTENT) * WORLD_SIZE),
  };
}

/**
 * Orders places along a Z-order curve: north before south, then west before
 * east, at the coarsest tile that tells them apart.
 */
export function compareZOrder(a: ZOrderKey, b: ZOrderKey): number {
  const dx = a.x ^ b.x;

  const dy = a.y ^ b.y;

  // Whether the highest bit set in `dx` is above that of `dy`.
  return dy < dx && dy < (dx ^ dy) ? a.x - b.x : a.y - b.y;
}
