import { setImmediate } from 'node:timers/promises';
import { pointToTile, type Tile, tileToGeoJSON } from '@mapbox/tilebelt';
import { bbox } from '@turf/bbox';
import booleanIntersects from '@turf/boolean-intersects';
import type { Feature, MultiPolygon, Polygon } from 'geojson';

// Just inside Web Mercator's end: a pole's row is infinite, and a loop from it
// never ends.
const MAX_LAT = 85.0511;

const clampLat = (lat: number) => Math.max(-MAX_LAT, Math.min(MAX_LAT, lat));

// Tiles tested times the area's vertices, which the time goes by: some 20 s,
// spread out. A rectangle reaches it at 20 million tiles.
const MAX_WORK = 100_000_000;

const SLICE_MS = 20;

/** To be awaited in a long loop: lets other requests run every `SLICE_MS`. */
function makePacer(): () => Promise<void> | undefined {
  let sliceEnd = performance.now() + SLICE_MS;

  return () =>
    performance.now() < sliceEnd
      ? undefined
      : setImmediate().then(() => {
          sliceEnd = performance.now() + SLICE_MS;
        });
}

function* tileRanges(
  boundary: Feature<Polygon | MultiPolygon>,
  minZoom: number,
  maxZoom: number,
) {
  const [west, south, east, north] = bbox(boundary);

  // `pointToTile` wraps 180° to the first column.
  const maxLon = east === 180 ? 180 - 1e-9 : east;

  for (let z = minZoom; z <= maxZoom; z++) {
    const [minX, minY] = pointToTile(west, clampLat(north), z);
    const [maxX, maxY] = pointToTile(maxLon, clampLat(south), z);

    yield { z, minX, minY, maxX, maxY };
  }
}

/** Every tile of the area's bbox, `undefined` for one outside the area. */
function* visitTiles(
  boundary: Feature<Polygon | MultiPolygon>,
  minZoom: number,
  maxZoom: number,
): Generator<Tile | undefined> {
  for (const range of tileRanges(boundary, minZoom, maxZoom)) {
    for (let x = range.minX; x <= range.maxX; x++) {
      for (let y = range.minY; y <= range.maxY; y++) {
        const tile: Tile = [x, y, range.z];

        yield booleanIntersects(boundary, tileToGeoJSON(tile))
          ? tile
          : undefined;
      }
    }
  }
}

/** The tiles a map download of `boundary` consists of. */
export async function* calculateTiles(
  boundary: Feature<Polygon | MultiPolygon>,
  minZoom: number,
  maxZoom: number,
): AsyncGenerator<Tile, undefined> {
  const pace = makePacer();

  for (const tile of visitTiles(boundary, minZoom, maxZoom)) {
    if (tile) {
      yield tile;
    }

    await pace();
  }
}

function countVertices({ geometry }: Feature<Polygon | MultiPolygon>): number {
  const polygons =
    geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates;

  return polygons.flat().reduce((sum, ring) => sum + ring.length, 0);
}

/**
 * How many tiles `calculateTiles` gives, unless that is over `limit` or the
 * area takes too much work to tell.
 */
export async function countTiles(
  boundary: Feature<Polygon | MultiPolygon>,
  minZoom: number,
  maxZoom: number,
  limit: number,
): Promise<number | 'overLimit' | 'tooComplex'> {
  let inBbox = 0;

  for (const { minX, minY, maxX, maxY } of tileRanges(
    boundary,
    minZoom,
    maxZoom,
  )) {
    inBbox += Math.max(0, maxX - minX + 1) * Math.max(0, maxY - minY + 1);
  }

  if (inBbox * countVertices(boundary) > MAX_WORK) {
    return 'tooComplex';
  }

  const pace = makePacer();

  let count = 0;

  for (const tile of visitTiles(boundary, minZoom, maxZoom)) {
    if (tile && ++count > limit) {
      return 'overLimit';
    }

    const pause = pace();

    if (pause) {
      await pause;
    }
  }

  return count;
}
