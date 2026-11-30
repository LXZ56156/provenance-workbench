import test from 'node:test';
import assert from 'node:assert/strict';
import { extractWatermarks, extractWatermarkVotes } from '../scripts/lib/twitter-watermark.mjs';

test('OnlyFans watermark becomes an official profile URL', () => {
  const result = extractWatermarks(['DeaducAs | Onlyfans.com/realmikeadriano', 'OnlyFans.com | pikeadriano']);
  assert.deepEqual(result.handles, [{ platform: 'onlyfans', handle: 'realmikeadriano',
    url: 'https://onlyfans.com/realmikeadriano' }]);
  assert.ok(result.domains.includes('onlyfans.com'));
});

test('studio brands and domains are extracted from OCR noise', () => {
  const result = extractWatermarks('BANGBROS.com | NYMPHO | EVIL ANGEL');
  assert.ok(result.brands.includes('bangbros'));
  assert.ok(result.brands.includes('nympho'));
  assert.ok(result.brands.includes('evilangel'));
  assert.ok(result.domains.includes('bangbros.com'));
});

test('unrelated OCR text does not invent handles', () => {
  const result = extractWatermarks('hello world 2026');
  assert.deepEqual(result.handles, []);
  assert.deepEqual(result.brands, []);
});


test('watermark votes require agreement across frames for confidence', () => {
  const votes = extractWatermarkVotes([
    { text: 'ANALONLY | OnlyFans.com/erin' },
    { text: 'ANAL ONLY | OnlyFans.com/erin' },
    { text: 'OTHER BRAND' },
  ]);
  assert.equal(votes.frame_count, 3);
  assert.equal(votes.brands.find(row => row.brand === 'analonly')?.count, 2);
  assert.deepEqual(votes.confident_brands, ['analonly']);
  assert.deepEqual(votes.confident_handles, ['erin']);
});
