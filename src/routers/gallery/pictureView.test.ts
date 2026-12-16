import assert from 'node:assert/strict';
import { test } from 'node:test';
import { horizontalFov } from './pictureView.js';

const phone = { focalLength35: 26, width: 4032, height: 3024 };

test('a phone held sideways sees wider than upright', () => {
  assert.equal(horizontalFov(phone), 67);

  assert.equal(horizontalFov({ ...phone, width: 3024, height: 4032 }), 53);
});

test('a 3:2 camera has the film frame’s', () => {
  assert.equal(
    horizontalFov({ focalLength35: 50, width: 6000, height: 4000 }),
    40,
  );
});

test('unknown without a focal length or a size, or of a panorama', () => {
  assert.equal(horizontalFov({ ...phone, focalLength35: null }), undefined);

  assert.equal(horizontalFov({ ...phone, width: null }), undefined);

  assert.equal(horizontalFov({ ...phone, width: 12000 }), undefined);

  assert.equal(horizontalFov({ ...phone, height: 12000 }), undefined);

  assert.equal(horizontalFov({ ...phone, pano: true }), undefined);
});
