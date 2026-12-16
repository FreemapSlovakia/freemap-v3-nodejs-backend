import assert from 'node:assert/strict';
import { test } from 'node:test';
import { trustedAzimuth } from './compass.js';

const phone = (Make: string, Model: string) => ({
  Make: { description: Make },
  Model: { description: Model },
});

const PIXEL = phone('Google', 'Pixel 9 Pro');

test('the own direction of an unreliable phone is dropped', () => {
  assert.equal(trustedAzimuth(123.456, 123.5, PIXEL), null);

  assert.equal(trustedAzimuth(50, 50, phone('QCOM-AA', 'QCAM-AA')), null);

  assert.equal(trustedAzimuth(50, 50, phone('LENOVO', 'Lenovo L38041')), null);

  assert.equal(trustedAzimuth(50, 50, phone('Apple', 'iPhone 5')), null);

  // Rounded over north.
  assert.equal(trustedAzimuth(359.98, 0, PIXEL), null);
});

test('one set by hand is kept', () => {
  assert.equal(trustedAzimuth(200, 123.5, PIXEL), 200);

  assert.equal(trustedAzimuth(200, null, PIXEL), 200);
});

test('a reliable phone keeps its direction', () => {
  assert.equal(trustedAzimuth(50, 50, phone('Apple', 'iPhone 5s')), 50);

  assert.equal(trustedAzimuth(50, 50, phone('Xiaomi', 'Redmi Note 9 Pro')), 50);

  assert.equal(trustedAzimuth(50, 50, {}), 50);
});

test('exactly north is no reading, whatever the phone', () => {
  assert.equal(trustedAzimuth(0, 0, phone('Apple', 'iPhone 17')), null);

  assert.equal(trustedAzimuth(0.03, 0, phone('Apple', 'iPhone 17')), 0.03);
});

test('a malformed model is no model', () => {
  assert.equal(trustedAzimuth(50, 50, { Model: { description: 7 } }), 50);
});

test('none stays none', () => {
  assert.equal(trustedAzimuth(undefined, 50, {}), null);
});
