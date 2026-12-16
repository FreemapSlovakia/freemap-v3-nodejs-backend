import assert from 'node:assert/strict';
import { test } from 'node:test';
import { wikimediaThumbnailUrl } from './wikimediaThumbnail.js';

const HASHED =
  'b/b0/Magistrat_building_in_Bratislava%2C_Bratislava_I_District.jpg';

const title = Buffer.from(
  'Magistrat_building_in_Bratislava,_Bratislava_I_District.jpg',
);

test('is the address the Commons API gives', () => {
  assert.equal(
    wikimediaThumbnailUrl(title, false),
    `https://thumb.wikimedia.org/wikipedia/commons/thumb/${HASHED}/330px-Magistrat_building_in_Bratislava%2C_Bratislava_I_District.jpg`,
  );
});

test('a narrow file is served itself', () => {
  assert.equal(
    wikimediaThumbnailUrl(title, true),
    `https://upload.wikimedia.org/wikipedia/commons/${HASHED}`,
  );
});

test('a long name is abbreviated, by its bytes', () => {
  // 85 characters, 166 bytes.
  const url = wikimediaThumbnailUrl(
    Buffer.from(`${'é'.repeat(81)}.JPG`),
    false,
  );

  assert.ok(url.endsWith('/330px-thumbnail.jpg'), url);
});
