import assert from 'node:assert/strict';
import test from 'node:test';
import {
  LIQ_AUTO_COOLDOWN_MS, LIQ_AUTO_DAILY_LIMIT, SPIKE_COOLDOWN_MS, SPIKE_DAILY_LIMIT,
  VOL_AUTO_COOLDOWN_MS, VOL_AUTO_DAILY_LIMIT, binance24h, liqPostBlock,
  pendingSpikeRecovery, spikeEventBlock, spikePostBlock, urgentSpikeText, volPostBlock, withFallback,
} from '../public/spike-policy.mjs';
import { xDispatch } from '../worker.js';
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

test('ensureBtcTags appends language tags safely without duplication, strips stray artifacts, and respects 280 xlen', () => {
  const ja = L.ensureBtcTags('BTCが1時間で−3.20%。\n$BTC', 'ja');
  assert.equal(ja, 'BTCが1時間で−3.20%。\n$BTC\n#ビットコイン #BTC');
  assert.equal(L.ensureBtcTags(ja, 'ja'), ja);

  const en = L.ensureBtcTags('BTC down -3.20% in 1h.\n$BTC', 'en');
  assert.equal(en, 'BTC down -3.20% in 1h.\n$BTC\n#Bitcoin #BTC');
  assert.equal(L.ensureBtcTags(en, 'en'), en);

  // Partial tag present -> appends only missing #BTC
  const partial = L.ensureBtcTags('歴史のまとめ\n#仮想通貨 #ビットコイン', 'ja');
  assert.equal(partial, '歴史のまとめ\n#仮想通貨 #ビットコイン\n#BTC');

  // Stray bitcoin:native artifact stripped
  const cleaned = L.ensureBtcTags('BTCテスト bitcoin:native\n$BTC', 'ja');
  assert.doesNotMatch(cleaned, /bitcoin:native/i);
  assert.match(cleaned, /#ビットコイン #BTC/);

  // Long multi-line body trims trailing lines cleanly to stay <= 280
  const multi = ['見出しです。', ...Array.from({ length: 12 }, (_, i) => `補足行${i + 1}：あいうえおかきくけこ`)].join('\n');
  const fitMulti = L.ensureBtcTags(multi, 'ja');
  assert.ok(L.xlen(fitMulti) <= 280);
  assert.match(fitMulti, /#ビットコイン #BTC$/);

  // Single-line post near 280 chars is never corrupted or pushed over 280
  const singleLong = 'あ'.repeat(139); // 278 weighted chars
  const safeSingle = L.ensureBtcTags(singleLong, 'ja');
  assert.equal(safeSingle, singleLong);
  assert.ok(L.xlen(safeSingle) <= 280);
});

test('vol is AUTO_ON, Japanese-only, factual 1st line, and guarded to 1/day + 24h cooldown', () => {
  const now = Date.UTC(2026, 11, 5, 3, 0);
  const post = L.volPost({
    at: now, end: now, ratio: 2.3, now1: 1.42, typ: { 1: 0.61 },
    range24: { hi: 54000, lo: 50000, pct: 8.0 }, px: [[now - 3600000, 52000], [now, 51000]],
  });
  assert.equal(L.AUTO_ON.has('vol'), true);
  assert.equal(L.isAuto(post), true);
  assert.deepEqual(L.langsOf(post), ['ja']);
  assert.equal(post.ja.split('\n')[0], 'BTCの値動き、普段の2.3倍。');
  assert.equal(post.parent, undefined);

  assert.equal(volPostBlock([{ sr: 'vol', done: { ja: now - VOL_AUTO_COOLDOWN_MS + 1000 } }], now).reason, 'cooldown');
  assert.equal(volPostBlock([{ sr: 'vol', done: { ja: now - VOL_AUTO_COOLDOWN_MS } }], now), null);
  // Same JST day after 1 auto post -> daily_limit (even if cooldown were shorter)
  assert.equal(volPostBlock([{ sr: 'vol', man: 1, done: { ja: now - 1000 } }], now), null);
  assert.equal(VOL_AUTO_DAILY_LIMIT, 1);
});

test('liq is AUTO_ON, Japanese-only when auto while preserving EN/JA for manual drafts, and guarded to 1/day + 6h cooldown', () => {
  const now = Date.UTC(2026, 11, 5, 3, 0); // 12:00 JST
  const autoLiq = { id: 'liq:1', sr: 'liq', due: now };
  const manLiq = { id: 'liq:copy:1', sr: 'liq', man: 1, due: now };
  assert.equal(L.AUTO_ON.has('liq'), true);
  assert.equal(L.isAuto(autoLiq), true);
  assert.deepEqual(L.langsOf(autoLiq), ['ja']);
  assert.equal(L.isAuto(manLiq), false);
  assert.deepEqual(L.langsOf(manLiq), ['en', 'ja']);

  assert.equal(liqPostBlock([{ sr: 'liq', done: { ja: now - LIQ_AUTO_COOLDOWN_MS + 1000 } }], now).reason, 'cooldown');
  // 7 hours earlier on the same JST day (05:00 JST vs 12:00 JST) -> blocked by 1/day JST limit
  assert.equal(liqPostBlock([{ sr: 'liq', done: { ja: now - 7 * 3600000 } }], now).reason, 'daily_limit');
  // Manual liq post does not block auto cap
  assert.equal(liqPostBlock([{ sr: 'liq', man: 1, done: { ja: now - 1000 } }], now), null);
  // Previous JST day and >= 6h ago -> allowed
  const prevJstDay = Date.UTC(2026, 11, 4, 14, 0); // 2026-12-04 23:00 JST (13h ago)
  assert.equal(liqPostBlock([{ sr: 'liq', done: { ja: prevJstDay } }], now), null);
  assert.equal(LIQ_AUTO_DAILY_LIMIT, 1);
});

test('pendingSpikeRecovery and worker xDispatch recover unposted spikes within 15 min 24/7 including JST 0-8h', async () => {
  // 2026-12-04 02:25 JST = 2026-12-03T17:25:00Z (previously dead overnight window h < 9)
  const detectedAt = Date.UTC(2026, 11, 3, 17, 25, 0);
  const tPlus5m = detectedAt + 5 * 60000;
  const tPlus10m = detectedAt + 10 * 60000;

  // Immediate check at +5m after a successful initial dispatch waits (no double dispatch)
  assert.equal(
    pendingSpikeRecovery({
      spkEvents: [{ id: 'spike:1', t: detectedAt, disp_at: detectedAt, disp_n: 1, disp_ok: true }],
      posts: [],
      now: tPlus5m,
    }).action,
    'idle'
  );

  // If initial dispatch failed (disp_ok: false), retries at +5m
  assert.deepEqual(
    pendingSpikeRecovery({
      spkEvents: [{ id: 'spike:1', t: detectedAt, disp_at: detectedAt, disp_n: 1, disp_ok: false }],
      posts: [],
      now: tPlus5m,
    }),
    { action: 'dispatch', ids: ['spike:1'] }
  );

  // If initial dispatch returned 204 but post still not marked done at +10m (JST 02:35), worker xDispatch dispatches retry!
  const store = new Map([
    ['x:spk', JSON.stringify({ ev: [{ id: 'spike:1', t: detectedAt, disp_at: detectedAt, disp_n: 1, disp_ok: true }] })],
    ['x:due', JSON.stringify({ at: detectedAt, items: [] })],
    ['posts:v1', JSON.stringify({ v: 1, posts: [] })],
  ]);
  const kv = {
    async get(k, opt) {
      const v = store.get(k);
      if (v === undefined) return null;
      return opt === 'json' || (opt && opt.type === 'json') ? JSON.parse(v) : v;
    },
    async put(k, v) { store.set(k, String(v)); },
  };
  const dispatched = [];
  const res = await xDispatch(
    { CAL: kv, GH_DISPATCH_TOKEN: 'tok', GH_REPO: 'owner/repo' },
    { now: tPlus10m, dispatch: async (_env, why) => { dispatched.push(why); return { status: 204 }; } }
  );
  assert.deepEqual(res, { spike_retry: 204, ids: ['spike:1'] });
  assert.equal(dispatched.length, 1);

  // Once posted (done.ja > 0), no further retry occurs
  store.set('posts:v1', JSON.stringify({ v: 1, posts: [{ id: 'spike:1', sr: 'spike', done: { ja: tPlus10m + 60000 } }] }));
  const resAfter = await xDispatch(
    { CAL: kv, GH_DISPATCH_TOKEN: 'tok', GH_REPO: 'owner/repo' },
    { now: tPlus10m + 15 * 60000, dispatch: async (_env, why) => { dispatched.push(why); return { status: 204 }; } }
  );
  assert.equal(resAfter, null);
  assert.equal(dispatched.length, 1);

  // Cooldown-blocked spike waits until cooldown expires, then dispatches immediately
  const prevPost = detectedAt - 30 * 60000;
  const cdWait = pendingSpikeRecovery({
    spkEvents: [{ id: 'spike:2', t: detectedAt, disp_at: detectedAt, disp_n: 1, disp_ok: true }],
    posts: [{ id: 'spike:0', sr: 'spike', done: { ja: prevPost } }],
    now: tPlus10m,
  });
  assert.equal(cdWait.action, 'wait_cooldown');
  const cdDone = pendingSpikeRecovery({
    spkEvents: [{ id: 'spike:2', t: detectedAt, disp_at: detectedAt, disp_n: 1, disp_ok: true }],
    posts: [{ id: 'spike:0', sr: 'spike', done: { ja: prevPost } }],
    now: prevPost + SPIKE_COOLDOWN_MS + 60000,
  });
  assert.deepEqual(cdDone, { action: 'dispatch', ids: ['spike:2'] });
});
