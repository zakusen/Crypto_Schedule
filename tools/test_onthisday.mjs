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

test('12/4 post draft uses the correct date, grammatical English year labels, and Shape B bio-link line', () => {
  const target = Date.UTC(2026, 11, 4, 3, 30);
  const post = L.onthisdayPost([{ y: 1, px: 91277.88 }, { y: 2, px: 95840.62 }, { y: 3, px: 39450.35 }], 56036.91, target);
  assert.equal(post.id, 'onthisday:2026-12-04');
  assert.match(post.en, /BTC on Dec 4/);
  assert.match(post.en, /1 year ago today/);
  assert.match(post.en, /2 years ago today/);
  assert.match(post.en, /3 years ago today/);
  assert.doesNotMatch(post.en, /1years/);
  assert.match(post.en, /Crypto crash archive in bio link\./);
  assert.doesNotMatch(post.en, /https?:\/\//);
  assert.match(post.ja, /12\/4/);
  assert.match(post.ja, /1年前の今日/);
  assert.match(post.ja, /2年前の今日/);
  assert.match(post.ja, /3年前の今日/);
  assert.match(post.ja, /過去の暴落の読み物はプロフィールのリンクから。/);
  assert.doesNotMatch(post.ja, /https?:\/\//);
  assert.equal(L.ensureBtcTags(post.ja, 'ja'), post.ja);
  assert.equal(L.ensureBtcTags(post.en, 'en'), post.en);
  assert.ok(L.xlen(post.en) <= 280);
  assert.ok(L.xlen(post.ja) <= 280);
});

test('12/14 and worst-case 6-digit prices keep all 3 years, tags, and Shape B line within xlen <= 280', () => {
  const dec14 = Date.UTC(2026, 11, 14, 3, 30);
  const p14 = L.onthisdayPost([{ y: 1, px: 90240.01 }, { y: 2, px: 101424.25 }, { y: 3, px: 42869.03 }], 47700.82, dec14);
  assert.equal(p14.id, 'onthisday:2026-12-14');
  assert.match(p14.ja, /過去の暴落の読み物はプロフィールのリンクから。/);
  assert.match(p14.ja, /\$BTC #ビットコイン #BTC/);
  assert.match(p14.en, /Crypto crash archive in bio link\./);
  assert.match(p14.en, /\$BTC #Bitcoin #BTC/);
  assert.equal(L.ensureBtcTags(p14.ja, 'ja'), p14.ja);
  assert.equal(L.ensureBtcTags(p14.en, 'en'), p14.en);
  assert.ok(L.xlen(p14.ja) <= 280);
  assert.ok(L.xlen(p14.en) <= 280);

  const dec28 = Date.UTC(2026, 11, 28, 3, 30);
  const pMax = L.onthisdayPost([{ y: 1, px: 101424 }, { y: 2, px: 101424 }, { y: 3, px: 101424 }], 205000, dec28);
  assert.match(pMax.ja, /3年前の今日/);
  assert.match(pMax.ja, /過去の暴落の読み物はプロフィールのリンクから。/);
  assert.match(pMax.en, /3 years ago today/);
  assert.match(pMax.en, /Crypto crash archive in bio link\./);
  assert.equal(L.ensureBtcTags(pMax.ja, 'ja'), pMax.ja);
  assert.equal(L.ensureBtcTags(pMax.en, 'en'), pMax.en);
  assert.ok(L.xlen(pMax.ja) <= 280);
  assert.ok(L.xlen(pMax.en) <= 280);
});

test('extreme 7-digit price falls back to shorter Shape B line and preserves all 3 years and tags within xlen <= 280', () => {
  const jan15 = Date.UTC(2027, 0, 15, 3, 30);
  const p = L.onthisdayPost([{ y: 1, px: 100000 }, { y: 2, px: 100000 }, { y: 3, px: 100000 }], 1234567, jan15);
  assert.match(p.en, /BTC on Jan 15/);
  assert.match(p.ja, /1\/15/);
  assert.match(p.ja, /3年前の今日/);
  assert.match(p.ja, /読み物はプロフィールのリンクから。/);
  assert.match(p.en, /3 years ago today/);
  assert.match(p.en, /Crash archive in bio link\./);
  assert.equal(L.ensureBtcTags(p.ja, 'ja'), p.ja);
  assert.equal(L.ensureBtcTags(p.en, 'en'), p.en);
  assert.ok(L.xlen(p.ja) <= 280);
  assert.ok(L.xlen(p.en) <= 280);
});
