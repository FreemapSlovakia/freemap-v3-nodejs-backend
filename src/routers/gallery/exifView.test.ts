import assert from 'node:assert/strict';
import { test } from 'node:test';
import { exifView } from './exifView.js';

/** Apple's maker note with one other entry before the acceleration vector. */
function appleNote(vector: [number, number, number], little = false) {
  const note = Buffer.alloc(14 + 2 + 2 * 12 + 4 + 24);

  const u16 = (v: number, at: number) =>
    little ? note.writeUInt16LE(v, at) : note.writeUInt16BE(v, at);

  const i32 = (v: number, at: number) =>
    little ? note.writeInt32LE(v, at) : note.writeInt32BE(v, at);

  note.write('Apple iOS\0\0\x01', 'latin1');
  note.write(little ? 'II' : 'MM', 12, 'latin1');
  u16(2, 14);
  // MakerNoteVersion
  u16(1, 16);
  u16(9, 18);
  i32(1, 20);
  // AccelerationVector
  u16(8, 28);
  u16(10, 30);
  i32(3, 32);
  i32(44, 36);

  for (const [i, v] of vector.entries()) {
    i32(Math.round(v * 10000), 44 + i * 8);
    i32(10000, 48 + i * 8);
  }

  return { MakerNote: { value: [...note] } };
}

const NONE = { focalLength35: null, pitch: null, exifAzimuth: null };

test('nothing where the EXIF has nothing', () => {
  assert.deepEqual(exifView({}), NONE);
});

test('the focal length, but one too short for an equivalent is unknown', () => {
  const of = (value: number) =>
    exifView({ FocalLengthIn35mmFilm: { value } }).focalLength35;

  assert.equal(of(26), 26);

  assert.equal(of(12), 12);

  assert.equal(of(5), null);

  assert.equal(of(0), null);
});

test('the direction as a rational, within 0 to 360', () => {
  const of = (value: unknown) =>
    exifView({ GPSImgDirection: { value } }).exifAzimuth;

  assert.equal(of([23456, 100]), 234.6);

  assert.equal(of([35999, 100]), 0);

  assert.equal(of([1, 0]), null);

  assert.equal(of([0, 0]), null);
});

test('north is a direction', () => {
  assert.equal(
    exifView({ GPSImgDirection: { value: [0, 100] } }).exifAzimuth,
    0,
  );
});

test('as text, where they come from XMP', () => {
  assert.deepEqual(
    exifView({
      FocalLengthIn35mmFilm: { value: '26' },
      GPSImgDirection: { value: '23456/100' },
    }),
    { focalLength35: 26, pitch: null, exifAzimuth: 234.6 },
  );

  assert.deepEqual(
    exifView({
      FocalLengthIn35mmFilm: { value: '' },
      GPSImgDirection: { value: 'north' },
    }),
    NONE,
  );
});

test('the front camera looks the other way', () => {
  const LensModel = { description: 'iPhone 11 front camera 2.71mm f/2.2' };

  assert.equal(
    exifView({ ...appleNote([0, -0.866, -0.5]), LensModel }).pitch,
    30,
  );
});

test('the pitch of an upright, a sideways and a tilted iPhone', () => {
  const of = (...vector: [number, number, number]) =>
    exifView(appleNote(vector)).pitch;

  assert.equal(of(0, -1, 0), 0);

  assert.equal(of(-0.866, 0, 0.5), 30);

  assert.equal(of(0, -Math.SQRT1_2, -Math.SQRT1_2), -45);
});

test('either byte order', () => {
  assert.equal(exifView(appleNote([0, -0.866, 0.5], true)).pitch, 30);
});

test('no pitch of a moving phone, another maker or a cut note', () => {
  assert.equal(exifView(appleNote([0, -1.5, 0.2])).pitch, null);

  assert.equal(
    exifView({ MakerNote: { value: [...Buffer.from('Nikon\0\x02\x10')] } })
      .pitch,
    null,
  );

  const { value } = appleNote([0, -1, 0]).MakerNote;

  assert.equal(
    exifView({ MakerNote: { value: value.slice(0, 50) } }).pitch,
    null,
  );
});
