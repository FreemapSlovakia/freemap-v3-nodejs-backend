import protobuf from 'protobufjs';

/** The coordinates a tile's features are in, across its side. */
export const EXTENT = 4096;

// The Mapbox Vector Tile message, as much of it as points need.
export const VectorTile = protobuf
  .parse(
    `syntax = "proto2";
    message Tile {
      message Value {
        optional string string_value = 1;
        optional double double_value = 3;
        optional sint64 sint_value = 6;
        optional bool bool_value = 7;
      }
      message Feature {
        repeated uint32 tags = 2 [packed = true];
        optional uint32 type = 3;
        repeated uint32 geometry = 4 [packed = true];
      }
      message Layer {
        required uint32 version = 15;
        required string name = 1;
        repeated Feature features = 2;
        repeated string keys = 3;
        repeated Value values = 4;
        optional uint32 extent = 5;
      }
      repeated Layer layers = 3;
    }`,
    // The spec's field names, which the values below are given in.
    { keepCase: true },
  )
  .root.lookupType('Tile');

export type MvtValue = string | number | boolean | null | undefined;

export type MvtPoint = {
  /** In the tile's own coordinates, 0 to `EXTENT`; past them in its buffer. */
  x: number;
  y: number;
  properties: Record<string, MvtValue>;
};

const zigzag = (n: number) => (n << 1) ^ (n >> 31);

const POINT = 1;

// MoveTo, once.
const MOVE_TO_ONE = (1 << 3) | 1;

function encodeValue(value: string | number | boolean) {
  return typeof value === 'string'
    ? { string_value: value }
    : typeof value === 'boolean'
      ? { bool_value: value }
      : Number.isInteger(value)
        ? { sint_value: value }
        : { double_value: value };
}

/** Layers of points as a vector tile; a property left null or undefined is left out. */
export function encodePointTile(
  layers: Record<string, MvtPoint[]>,
): Uint8Array {
  const encoded = Object.entries(layers)
    .filter(([, points]) => points.length > 0)
    .map(([name, points]) => {
      const keys: string[] = [];

      const keyIndex = new Map<string, number>();

      const values: ReturnType<typeof encodeValue>[] = [];

      const valueIndex = new Map<string, number>();

      const features = points.map(({ x, y, properties }) => {
        const tags: number[] = [];

        for (const [key, value] of Object.entries(properties)) {
          if (value == null) {
            continue;
          }

          let k = keyIndex.get(key);

          if (k === undefined) {
            k = keys.push(key) - 1;

            keyIndex.set(key, k);
          }

          const valueKey = `${typeof value}:${value}`;

          let v = valueIndex.get(valueKey);

          if (v === undefined) {
            v = values.push(encodeValue(value)) - 1;

            valueIndex.set(valueKey, v);
          }

          tags.push(k, v);
        }

        return {
          tags,
          type: POINT,
          geometry: [MOVE_TO_ONE, zigzag(Math.round(x)), zigzag(Math.round(y))],
        };
      });

      return { version: 2, name, features, keys, values, extent: EXTENT };
    });

  return VectorTile.encode({ layers: encoded }).finish();
}

/** The lon/lat box of tile z/x/y, widened by `buffer` of its side on each. */
export function tileBBox(
  z: number,
  x: number,
  y: number,
  buffer = 0,
): [minLon: number, minLat: number, maxLon: number, maxLat: number] {
  const n = 2 ** z;

  const lon = (tx: number) => (tx / n) * 360 - 180;

  const lat = (ty: number) =>
    (Math.atan(Math.sinh(Math.PI * (1 - (2 * ty) / n))) * 180) / Math.PI;

  return [
    Math.max(-180, lon(x - buffer)),
    Math.max(-85.0511, lat(y + 1 + buffer)),
    Math.min(180, lon(x + 1 + buffer)),
    Math.min(85.0511, lat(y - buffer)),
  ];
}

/** A lon/lat in tile z/x/y's own coordinates. */
export function toTile(
  lon: number,
  lat: number,
  z: number,
  x: number,
  y: number,
): [x: number, y: number] {
  const n = 2 ** z;

  const rad = (Math.min(85.0511, Math.max(-85.0511, lat)) * Math.PI) / 180;

  return [
    (((lon + 180) / 360) * n - x) * EXTENT,
    (((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n -
      y) *
      EXTENT,
  ];
}
