import assert from 'node:assert/strict';
import test from 'node:test';
import { SPIKE_COOLDOWN_MS, SPIKE_DAILY_LIMIT, binance24h, spikeEventBlock, spikePostBlock, withFallback, urgentSpikeText } from '../public/spike-policy.mjs';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
const here = new URL('.', import.meta.url);
const libPath = new URL('../public/xpost-lib.js', here);
const L = await import('data:text/javascript;base64,' + Buffer.from(fs.readFileSync(fileURLToPath(libPath))).toString('base64'));

test('event guard enforces a two-hour cooldown', () => {
  const now = Date.UTC(2026, 11, 3, 8), day = '2026-12-03';
  assert.equal(spikeEventBlock([{ t: now - SPIKE_COOLDOWN_MS + 1, day }], now, day).cooling_until, now + 1);
  assert.equal(spikeEventBlock([{ t: now - SPIKE_COOLDOWN_MS, day }], now, day), null);
});

test('event guard allows at most three detections in one JST day', () => {
  const now = Date.UTC(2026, 11, 3, 8), day = '2026-12-03';
  const events = [now - 8 * 3600000, now - 6 * 3600000, now - 4 * 3600000].map((t) => ({ t, day }));
  assert.deepEqual(spikeEventBlock(events, now, day), { daily_limit: SPIKE_DAILY_LIMIT, day });
  assert.equal(spikeEventBlock(events.map((e) => ({ ...e, day: '2026-12-02' })), now, day), null);
});

test('post guard counts posted Japanese spikes and spaces posts by two hours', () => {
  const now = Date.UTC(2026, 11, 3, 8), done = (t) => ({ sr: 'spike', done: { ja: t } });
  assert.equal(spikePostBlock([done(now - SPIKE_COOLDOWN_MS + 1)], now).reason, 'cooldown');
  assert.equal(spikePostBlock([done(now - SPIKE_COOLDOWN_MS)], now), null);
  assert.equal(spikePostBlock([done(now - 8 * 3600000), done(now - 6 * 3600000), done(now - 4 * 3600000)], now).reason, 'daily_limit');
});

test('decline image replies count toward cooldown and the daily cap', () => {
  const now = Date.UTC(2026, 11, 3, 8), stamp = now - 60_000;
  const reply = (sr, t) => ({ sr, parent: 'daily:2026-12-03', done: { ja: t } });
  assert.equal(spikePostBlock([reply('btcrank', stamp)], now).reason, 'cooldown');
  const atCap = [reply('btc7days', now - 8 * 3600000), reply('btcrank', now - 6 * 3600000), { sr: 'spike', done: { ja: now - 4 * 3600000 } }];
  assert.equal(spikePostBlock(atCap, now, { skipCooldown: true }).reason, 'daily_limit');
  assert.equal(spikePostBlock([reply('btcrank', stamp)], now, { skipCooldown: true }), null);
});

test('Binance fallback runs after Pacifica fails and fails closed if both sources fail', async () => {
  let fallbackCalled = false;
  const ok = await withFallback(async () => { throw new Error('Pacifica 503'); }, async () => { fallbackCalled = true; return [[1, 2, 3, 1, 2]]; });
  assert.equal(fallbackCalled, true);
  assert.equal(ok.source, 'fallback');
  const failed = await withFallback(async () => { throw new Error('Pacifica 503'); }, async () => { throw new Error('Binance 429'); });
  assert.equal(failed.source, null);
  assert.deepEqual(failed.rows, []);
});

test('fresh crash text includes verified quote, JST retrieval time, and a checked decline', () => {
  const text = urgentSpikeText({ price: 56036.91, change: -7.111, at: Date.UTC(2026, 11, 3, 8, 47) }, L.voice);
  assert.match(text, /24時間で−7\.11％/);
  assert.match(text, /\$56,036\.91/);
  assert.match(text, /12\/3 17:47 JST/);
  assert.ok(L.xlen(text) <= 280);
});

test('automated spikes are eligible in the afternoon and remain Japanese-only', () => {
  const post = { sr: 'spike', due: Date.UTC(2026, 11, 3, 8, 47) };
  assert.equal(L.isAuto(post), true);
  assert.deepEqual(L.langsOf(post), ['ja']);
});

test('Binance ticker helper validates the spot quote and price change', async () => {
  const quote = await binance24h(async () => new Response(JSON.stringify({ lastPrice: '56036.91', priceChangePercent: '-7.111' }), { status: 200 }), ['https://test.invalid']);
  assert.equal(quote.price, 56036.91);
  assert.equal(quote.change, -7.111);
  assert.ok(quote.at > 0);
});
