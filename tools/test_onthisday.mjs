import assert from 'node:assert/strict';
import test from 'node:test';
import { onthisdayKey, onthisdayYearKey } from '../public/spike-policy.mjs';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
const libPath = new URL('../public/xpost-lib.js', new URL('.', import.meta.url));
const L = await import('data:text/javascript;base64,' + Buffer.from(fs.readFileSync(fileURLToPath(libPath))).toString('base64'));

test('Binance UTC daily close maps to the correct JST date for 2026-12-04', () => {
  const closeTime = Date.UTC(2025, 11, 3, 23, 59, 59, 999);
  const target = Date.UTC(2026, 11, 4, 3, 30); // 12:30 JST
  assert.equal(onthisdayKey(closeTime), '2025-12-04');
  assert.equal(onthisdayYearKey(target, 1), '2025-12-04');
  assert.equal(onthisdayYearKey(target, 2), '2024-12-04');
  assert.equal(onthisdayYearKey(target, 3), '2023-12-04');
});

test('missing calendar anniversaries are skipped without rolling dates', () => {
  const leapDay = Date.UTC(2024, 1, 29, 3, 30);
  assert.equal(onthisdayYearKey(leapDay, 1), null);
});

test('12/4 post draft uses the correct date and grammatical English year labels', () => {
  const target = Date.UTC(2026, 11, 4, 3, 30);
  const post = L.onthisdayPost([{ y: 1, px: 91277.88 }, { y: 2, px: 95840.62 }, { y: 3, px: 39450.35 }], 56036.91, target);
  assert.equal(post.id, 'onthisday:2026-12-04');
  assert.match(post.en, /BTC on Dec 4/);
  assert.match(post.en, /1 year ago today/);
  assert.match(post.en, /2 years ago today/);
  assert.doesNotMatch(post.en, /1years/);
  assert.match(post.ja, /12\/4/);
  assert.ok(L.xlen(post.en) <= 280);
  assert.ok(L.xlen(post.ja) <= 280);
});
