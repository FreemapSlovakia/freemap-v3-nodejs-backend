import assert from 'node:assert/strict';
import test from 'node:test';
import type { CatalogMap } from '../mapCatalog.js';
import { imageType, tileUrl } from './tileProxyHandler.js';

const map = (body: Partial<CatalogMap['body']>): CatalogMap => ({
  type: 'ABCDE',
  body: { url: 'https://{s}.example.com/{z}/{x}/{y}.png', ...body },
});

test('tileUrl: fills the template, picking a host by the tile', () => {
  assert.equal(
    tileUrl(map({}), 3, 1, 2)?.toString(),
    'https://a.example.com/3/1/2.png',
  );

  assert.equal(
    tileUrl(map({ subdomains: ['w1', 'w2'] }), 3, 1, 2)?.toString(),
    'https://w2.example.com/3/1/2.png',
  );
});

test('tileUrl: counts rows from the south for a TMS map', () => {
  assert.equal(tileUrl(map({ tms: true }), 3, 1, 2)?.pathname, '/3/1/5.png');
});

test('tileUrl: a denser scale after the URL, as the app spells it', () => {
  assert.equal(
    tileUrl(map({ url: 'https://t.example.com/{z}/{x}/{y}' }), 3, 1, 2, 2)
      ?.href,
    'https://t.example.com/3/1/2@2x',
  );
});

test('tileUrl: protocol-relative as https', () => {
  assert.equal(
    tileUrl(map({ url: '//t.example.com/{z}/{x}/{y}.png' }), 1, 0, 0)?.href,
    'https://t.example.com/1/0/0.png',
  );
});

test('tileUrl: refuses what it should not fetch', () => {
  for (const body of [
    { subdomains: ['a', '10.0.0.1/x#'] },
    { url: 'https://t.example.com:6443/{z}/{x}/{y}.png' },
    { url: 'http://t.example.com/{z}/{x}/{y}.png' },
    { url: 'https://t.example.com/{z}/{x}/{y}{r}.png' },
    { url: 'https://10.0.0.{s}/{z}/{x}/{y}.png', subdomains: '123' },
    { url: 'https://freemap.{s}/{z}/{x}/{y}.png', subdomains: ['sk'] },
  ]) {
    assert.equal(tileUrl(map(body), 3, 1, 2), undefined, JSON.stringify(body));
  }
});

test('imageType: by the first bytes', () => {
  assert.equal(
    imageType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0])),
    'image/png',
  );

  assert.equal(imageType(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');

  assert.equal(
    imageType(Buffer.from('RIFF\0\0\0\0WEBPVP8 ', 'latin1')),
    'image/webp',
  );

  assert.equal(imageType(Buffer.from('<html>')), undefined);
});

test('tileUrl: {-y} counts rows from the south', () => {
  assert.equal(
    tileUrl(map({ url: 'https://t.example.com/{z}/{x}/{-y}.png' }), 3, 1, 2)
      ?.pathname,
    '/3/1/5.png',
  );
});
