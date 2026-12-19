import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import gdal from 'gdal-async';

// GDAL settings the projection below depends on. They are process-wide, but
// nothing else in the backend uses GDAL, and they live here rather than in the
// router so that whatever imports these helpers — the tests included — reads
// rasters exactly as production does.
//
// Reading the SRS of some GeoTIFFs (e.g. EPSG:8353 / S-JTSK [JTSK03]) throws
// unless GDAL trusts the EPSG registry over the embedded GeoTIFF keys.
gdal.config.set('GTIFF_SRS_SOURCE', 'EPSG');

// Every SRS GDAL builds takes and returns easting/longitude first, whatever
// order its authority declares (EPSG:2180 Poland, 3035 LAEA, 5845 SWEREF99
// northing first; plain 4326 latitude first) — i.e. the order of a raster's
// geotransform. A VRT that states its own `dataAxisToSRSAxisMapping` keeps it,
// but its geotransform is then in that order too, so it still reads right.
//
// Without it the order of `dataset.srs` depended on the binding version:
// gdal-async up to 3.12 rebuilt it from WKT, which leaves the authority order,
// while 3.13 clones the dataset's own SRS, which keeps GDAL's traditional
// mapping. Code that swapped for the one broke silently on the other — after
// the 3.13 upgrade every such source was double-swapped, Poland and Luxembourg
// reading a pixel hundreds of km away, the rest falling outside their raster
// and through to a lower-priority source. This option fixes the order for
// every SRS at construction, so neither the binding nor the CRS matters.
//
// Must be set before any SRS is built, including `wgs84` just below.
gdal.config.set('OSR_DEFAULT_AXIS_MAPPING_STRATEGY', 'TRADITIONAL_GIS_ORDER');

// From proj4 rather than EPSG:4326: lon/lat order even without the option, and
// it keeps the WGS84 -> dataset transformation the one PROJ has always picked
// here (the OSGB36 datum shift below was validated against it).
const wgs84 = gdal.SpatialReference.fromProj4(
  '+proj=longlat +datum=WGS84 +no_defs',
);

/** Projects WGS84 lon/lat into a dataset's own CRS, as (x, y) in that CRS. */
export type Projector = (lon: number, lat: number) => { x: number; y: number };

/**
 * Build the WGS84 -> dataset projection from the dataset's SRS, or null when
 * it carries none. A dataset that does declare one — GEDTM30's EPSG:4326 included — gets a
 * real, if near-identity, transformation. (SRTM tiles never come through here:
 * their reader hard-codes a null projector.)
 *
 * Uses the dataset's SRS as-is. Rebuilding it from `toProj4()` would be lossy:
 * a proj4 string carries no datum transformation, so a dataset on a datum that
 * differs from WGS84 — OSGB36 / EPSG:27700, the British national grid — would
 * be read ~100 m off target, silently returning a neighbouring hillside's
 * elevation. Axis order needs no handling; see OSR_DEFAULT_AXIS_MAPPING_STRATEGY
 * above.
 */
export function createProjector(
  srs: gdal.SpatialReference | null,
): Projector | null {
  if (!srs) {
    return null;
  }

  const ct = new gdal.CoordinateTransformation(wgs84, srs);

  return (lon, lat) => ct.transformPoint(lon, lat);
}

/** Projects a dataset's own (x, y) back to WGS84 lon/lat. */
export type InverseProjector = (
  x: number,
  y: number,
) => { lon: number; lat: number };

/**
 * The reverse of {@link createProjector}, used to work out a dataset's footprint
 * in WGS84 without hard-coding one.
 */
export function createInverseProjector(
  srs: gdal.SpatialReference | null,
): InverseProjector | null {
  if (!srs) {
    return null;
  }

  const ct = new gdal.CoordinateTransformation(srs, wgs84);

  return (x, y) => {
    const p = ct.transformPoint(x, y);

    return { lon: p.x, lat: p.y };
  };
}

export type Bbox = [
  minLon: number,
  minLat: number,
  maxLon: number,
  maxLat: number,
];

export type ParsedSource = {
  // public identifier reported by the API, shared by the rasters of one model
  // (every German state reports `de`); taken from the directory, so renaming
  // one can change the API
  name: string;
  path: string;
  attributions: SourceAttribution[];
  // Where the raster lies, in WGS84. Optional: `source.json` may pin it, but it
  // is normally left out and derived from the raster on first use — see
  // {@link datasetBbox}. Deriving beats transcribing, because a hand-written
  // bbox fails silently in both directions: too small and the source is never
  // consulted, too large and every miss costs a pointless read.
  bbox?: Bbox;
};

/** How a source wants to be credited, as the elevation API reports it. */
export type SourceAttribution = {
  /** The credit line itself, verbatim as the licence asks for it. */
  name: string;
  /** Where the dataset lives, when there is a page to link to. */
  url?: string;
};

// Name reported for the global SRTM fallback dataset.
export const SRTM_SOURCE_NAME = 'srtm';

// The raster a source directory links.
const RASTER_FILES = ['source.vrt', 'source.tif'];

/**
 * Load the elevation sources from a directory tree, in priority order: one
 * subdirectory per source, consulted in the order the names sort, so a numeric
 * prefix (`010-sk`, `990-gedtm30`) sets priority the way rc.d does.
 *
 * A subdirectory counts as a source only if it holds a `source.json`; anything
 * else — a half-finished download, a scratch folder, the SRTM tile cache — is
 * ignored rather than silently changing what the API serves. One whose
 * `source.json` says `"shadingOnly": true` is skipped too.
 *
 *     { "attributions": [{ "name": "Bayerische Vermessungsverwaltung: DGM1 1 m" }] }
 *
 * The directory name gives the reported name — see {@link nameFromDir} — and
 * the directory holds the raster as `source.vrt` or `source.tif`, usually a link
 * to one that stays where it is. `bbox` is optional, and normally omitted — see
 * {@link datasetBbox}.
 *
 * Nothing here throws. This runs while the module is still being evaluated, so
 * a throw takes down the whole API — gallery, routing and all — over an
 * elevation problem, and the "drop in a directory" workflow would mean one
 * malformed file could do it on the next restart. A bad source is dropped with
 * a warning and the rest still load; the request path already treats a missing
 * source as a fall-through.
 */
export function loadElevationSources(
  root: string,
  warn: (message: string, err: unknown) => void,
): ParsedSource[] {
  if (!root) {
    return [];
  }

  let dirs: string[];

  try {
    dirs = readdirSync(root).sort();
  } catch (err) {
    warn(`Cannot read ELEVATION_DIR ${root}; no local sources`, err);

    return [];
  }

  const sources: ParsedSource[] = [];

  for (const dir of dirs) {
    const dirPath = join(root, dir);

    let raw: string;

    try {
      raw = readFileSync(join(dirPath, 'source.json'), 'utf8');
    } catch (err) {
      // A directory with no source.json is simply not a source. Anything else —
      // EACCES after a deploy left the wrong ownership, EIO on a bad disk — is a
      // real source going quietly missing, which is the silent under-coverage
      // this design exists to avoid. Say so.
      const code = (err as NodeJS.ErrnoException).code;

      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        warn(`Cannot read ${dirPath}/source.json; source skipped`, err);
      }

      continue;
    }

    try {
      if (!isShadingOnly(raw)) {
        sources.push(parseSourceJson(raw, dirPath));
      }
    } catch (err) {
      warn(`Ignoring ${dirPath}`, err);
    }
  }

  return sources;
}

// A dataset for terrain-tiles alone, whose heights another source holds.
function isShadingOnly(raw: string): boolean {
  try {
    return JSON.parse(raw)?.shadingOnly === true;
  } catch {
    return false; // parseSourceJson reports it
  }
}

/** Parse one `source.json`, resolving its raster against its own directory. */
export function parseSourceJson(raw: string, dirPath: string): ParsedSource {
  let parsed: unknown;

  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid source.json in ${dirPath}: ${err}`);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid source.json in ${dirPath}: not an object`);
  }

  const { bbox, attributions } = parsed as Record<string, unknown>;

  if (
    bbox !== undefined &&
    (!Array.isArray(bbox) ||
      bbox.length !== 4 ||
      bbox.some((n) => typeof n !== 'number' || Number.isNaN(n)))
  ) {
    throw new Error(`Invalid source.json in ${dirPath}: bad "bbox"`);
  }

  if (attributions !== undefined && !Array.isArray(attributions)) {
    throw new Error(`Invalid source.json in ${dirPath}: bad "attributions"`);
  }

  return {
    name: nameFromDir(dirPath),
    path: rasterFile(dirPath),
    bbox: bbox as Bbox | undefined,
    attributions: ((attributions ?? []) as unknown[]).map((attr) => {
      if (!attr || typeof attr !== 'object') {
        throw new Error(`Invalid source.json in ${dirPath}: bad attribution`);
      }

      const { name: credit, url } = attr as Record<string, unknown>;

      if (typeof credit !== 'string' || !credit) {
        throw new Error(
          `Invalid source.json in ${dirPath}: attribution needs a "name"`,
        );
      }

      return typeof url === 'string' && url
        ? { name: credit, url }
        : { name: credit };
    }),
  };
}

/**
 * The reported name a source directory implies: past its precedence number, up
 * to the first `-` or `_`, so the datasets of one model share it — `245-de_by`
 * and `249-de_th` are both `de`, `090-es-29` is `es`.
 */
export function nameFromDir(dirPath: string): string {
  const name = /^\d+-([a-z][a-z0-9]*)(?:[-_].*)?$/.exec(basename(dirPath))?.[1];

  if (!name) {
    throw new Error(`No name in ${dirPath}: name it NNN-name (lowercase)`);
  }

  return name;
}

function rasterFile(dirPath: string): string {
  for (const candidate of RASTER_FILES) {
    const full = join(dirPath, candidate);

    try {
      // lstat, so a link whose target is not mounted yet still names the
      // source; opening it is retried on first use
      const stat = lstatSync(full);

      if (stat.isFile() || stat.isSymbolicLink()) {
        return full;
      }
    } catch {
      // try the next candidate
    }
  }

  throw new Error(`No raster in ${dirPath}: link ${RASTER_FILES.join(' or ')}`);
}

/**
 * The WGS84 footprint of a raster, derived from its geotransform and CRS.
 *
 * Reprojection curves: the WGS84 outline of a projected raster is not the
 * rectangle its four corners suggest. A UTM or LAEA sheet bows between them by
 * far more than a rounding margin — on a wide one the top edge bulges well past
 * the corner latitudes — so taking the corners alone clips real coverage off
 * the sides, and the source then goes unconsulted for points it actually holds.
 *
 * So the whole footprint is sampled on a grid rather than just its outline. The
 * edges carry the bulge for the usual projections, but an extreme can also fall
 * strictly inside — a polar stereographic sheet containing the pole reaches 90°
 * at an interior pixel, on no edge at all — and an interior grid costs nothing
 * here, being computed once per source.
 *
 * A margin then absorbs what the sampling still misses between points. Erring
 * wide only costs a read that finds nodata and falls through; erring narrow
 * loses data silently, so the bias is deliberate.
 */
export function datasetBbox(
  geoTransform: number[],
  width: number,
  height: number,
  unproject: InverseProjector | null,
): Bbox {
  const [gt0, gt1, gt2, gt3, gt4, gt5] = geoTransform;

  const STEPS = 64;

  const lons: number[] = [];

  const lats: number[] = [];

  for (let i = 0; i <= STEPS; i++) {
    for (let j = 0; j <= STEPS; j++) {
      const px = (i / STEPS) * width;

      const py = (j / STEPS) * height;

      const x = gt0 + px * gt1 + py * gt2;

      const y = gt3 + px * gt4 + py * gt5;

      // a point outside the projection's valid domain transforms to a
      // non-finite value; it bounds nothing, so leave it out
      const { lon, lat } = unproject ? unproject(x, y) : { lon: x, lat: y };

      if (Number.isFinite(lon) && Number.isFinite(lat)) {
        lons.push(lon);
        lats.push(lat);
      }
    }
  }

  if (!lons.length) {
    throw new Error('Could not derive a WGS84 extent for the raster');
  }

  const margin = 0.01;

  // Not handled: a raster crossing the antimeridian would sample near both
  // +180 and -180 and yield a bbox the long way round the globe. No source
  // does, and a single bbox has no way to say "wraps" anyway.
  return [
    Math.max(-180, Math.min(...lons) - margin),
    Math.max(-90, Math.min(...lats) - margin),
    Math.min(180, Math.max(...lons) + margin),
    Math.min(90, Math.max(...lats) + margin),
  ];
}

/**
 * Record that `name` answered, keeping every distinct credit it brought.
 *
 * Both halves matter. Several rasters answer under one name, so their credits
 * accumulate instead of the last one winning; and they usually carry the *same*
 * credit, so identical entries collapse and a reader isn't told about Sonny
 * nine times for a route crossing nine of his countries.
 */
export function mergeCredits(
  into: Map<string, SourceAttribution[]>,
  name: string,
  attributions: SourceAttribution[],
) {
  const existing = into.get(name);

  if (!existing) {
    into.set(name, [...attributions]);

    return;
  }

  for (const attribution of attributions) {
    if (
      !existing.some(
        (seen) =>
          seen.name === attribution.name && seen.url === attribution.url,
      )
    ) {
      existing.push(attribution);
    }
  }
}

export function inBbox(
  [minLon, minLat, maxLon, maxLat]: Bbox,
  lat: number,
  lon: number,
) {
  return lon >= minLon && lon <= maxLon && lat >= minLat && lat <= maxLat;
}

/**
 * Bilinear interpolation over the pixels with data, or null when none of them
 * bears on the point. `dx` and `dy` are the point's offsets from the first one.
 */
export function interpolate(
  [v00, v10, v01, v11]: [number, number, number, number],
  dx: number,
  dy: number,
  nodata: number | null,
): number | null {
  let sum = 0;

  let weights = 0;

  for (const [v, w] of [
    [v00, (1 - dx) * (1 - dy)],
    [v10, dx * (1 - dy)],
    [v01, (1 - dx) * dy],
    [v11, dx * dy],
  ]) {
    // NaN marks no data in float rasters, whatever their nodata value
    if (v !== nodata && !Number.isNaN(v)) {
      sum += v * w;
      weights += w;
    }
  }

  return weights > 0 ? sum / weights : null;
}

// Derive the SRTM tile key (e.g. N48E017) covering the given coordinate.
export function srtmKey(lat: number, lon: number) {
  const alat = Math.abs(lat);

  const alon = Math.abs(lon);

  return (
    `${lat >= 0 ? 'N' : 'S'}${Math.floor(alat + (lat < 0 ? 1 : 0))
      .toString()
      .padStart(2, '0')}` +
    `${lon >= 0 ? 'E' : 'W'}${Math.floor(alon + (lon < 0 ? 1 : 0))
      .toString()
      .padStart(3, '0')}`
  );
}
