import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import sharp from 'sharp';

const root = await mkdtemp(join(tmpdir(), 'fm-thumbnail-'));

// Read as the module loads.
process.env.PICTURES_DIRECTORY = join(root, 'pictures');

process.env.PICTURE_THUMBNAILS_DIRECTORY = join(root, 'thumbnails');

const {
  ensureThumbnail,
  removeThumbnail,
  thumbnailPath,
  thumbnailSize,
  UndecodablePictureError,
} = await import('./thumbnail.js');

after(() => rm(root, { recursive: true }));

async function picture(name: string, orientation?: number) {
  const path = join(root, 'pictures', name);

  await mkdir(join(root, 'pictures', 'ab'), { recursive: true });

  await sharp({
    create: { width: 1200, height: 800, channels: 3, background: '#a52' },
  })
    .withMetadata({ orientation })
    .jpeg()
    .toFile(path);

  return path;
}

test('the shorter side is 192 px', () => {
  assert.deepEqual(thumbnailSize(1200, 800), { width: 288, height: 192 });

  assert.deepEqual(thumbnailSize(800, 1200), { width: 192, height: 288 });
});

test('a wide panorama is bound by its longer side', () => {
  assert.deepEqual(thumbnailSize(10000, 1000), { width: 576, height: 58 });
});

test('a small picture is not enlarged', () => {
  assert.deepEqual(thumbnailSize(100, 50), { width: 100, height: 50 });
});

test('is made once, upright, and again for a changed picture', async () => {
  const source = await picture('ab/one.jpeg', 6);

  const first = await ensureThumbnail('ab/one.jpeg');

  assert.equal(first.generated, true);

  const { width, height, format } = await sharp(first.path).metadata();

  assert.deepEqual([width, height, format], [192, 288, 'webp']);

  assert.equal((await ensureThumbnail('ab/one.jpeg')).generated, false);

  // An older time too: a restored file is as changed as a rotated one.
  const earlier = new Date('2020-01-01T00:00:00.123Z');

  await utimes(source, earlier, earlier);

  assert.equal((await ensureThumbnail('ab/one.jpeg')).generated, true);

  assert.equal((await ensureThumbnail('ab/one.jpeg')).generated, false);
});

test('more at once than are made in parallel all get done', async () => {
  const names = Array.from({ length: 12 }, (_, i) => `ab/many${i}.jpeg`);

  await Promise.all(names.map((name) => picture(name)));

  await Promise.all([...names, ...names].map((name) => ensureThumbnail(name)));

  for (const name of names) {
    assert.ok((await stat(thumbnailPath(name))).size > 0);
  }
});

test('a picture replaced under its name gets the new thumbnail', async () => {
  const source = await picture('ab/turned.jpeg');

  await ensureThumbnail('ab/turned.jpeg');

  await sharp({
    create: { width: 800, height: 1200, channels: 3, background: '#25a' },
  })
    .jpeg()
    .toFile(`${source}.tmp`);

  await rename(`${source}.tmp`, source);

  const { path } = await ensureThumbnail('ab/turned.jpeg');

  const { width, height } = await sharp(await readFile(path)).metadata();

  assert.deepEqual([width, height], [192, 288]);
});

test('what is not an image is told from a passing fault', async () => {
  await picture('ab/broken.jpeg');

  await writeFile(join(root, 'pictures', 'ab/broken.jpeg'), 'no image');

  await assert.rejects(
    ensureThumbnail('ab/broken.jpeg'),
    UndecodablePictureError,
  );
});

test('a picture deleted meanwhile leaves no thumbnail', async () => {
  const source = await picture('ab/deleted.jpeg');

  const making = ensureThumbnail('ab/deleted.jpeg').catch(() => undefined);

  await rm(source);

  await removeThumbnail('ab/deleted.jpeg');

  await making;

  await assert.rejects(stat(thumbnailPath('ab/deleted.jpeg')), {
    code: 'ENOENT',
  });
});

test('a missing picture rejects with ENOENT', async () => {
  await assert.rejects(ensureThumbnail('ab/none.jpeg'), { code: 'ENOENT' });
});

test('removing one that is not there passes', async () => {
  await picture('ab/gone.jpeg');

  const { path } = await ensureThumbnail('ab/gone.jpeg');

  await removeThumbnail('ab/gone.jpeg');

  await assert.rejects(stat(path), { code: 'ENOENT' });

  await removeThumbnail('ab/gone.jpeg');
});
