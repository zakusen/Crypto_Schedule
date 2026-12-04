import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  FOLLOWERS_HOURLY_KEY, FOLLOWERS_HOURLY_MAX, HOUR_MS,
  appendHourlySnapshot, fetchPublicProfile, floorToHour, formatJstHour,
  hasHourSlot, parseFxTwitter, parseVxTwitter, summarizeHourly,
} from '../public/followers-hourly.mjs';
import worker, { refreshFollowersHourly } from '../worker.js';
import { runLocalCapture } from './followers_hourly_local.mjs';
import {
  buildAttribution, buildBtcMap, formatMarkdown,
  mergePosts, normalizeKvPosts, normalizeStatsPosts,
} from './follower_attribution.mjs';

function makeKv(initial = {}) {
  const map = new Map(Object.entries(initial).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
  let puts = 0;
  return {
    get puts() { return puts; },
    async get(key, opt) {
      const val = map.get(key);
      if (val === undefined) return null;
      if (opt === 'json' || (opt && opt.type === 'json')) return JSON.parse(val);
      return val;
    },
    async put(key, val) {
      puts += 1;
      map.set(key, String(val));
    },
    raw(key) { return map.get(key); },
  };
}

test('parseFxTwitter and parseVxTwitter extract exact profile counts and reject malformed payloads', () => {
  const fx = parseFxTwitter({
    code: 200,
    user: { screen_name: 'csa_archive', followers: 50, following: 52, tweets: 730, likes: 33, media_count: 635 },
  }, 'csa_archive');
  assert.deepEqual(fx, {
    handle: 'csa_archive', followers: 50, following: 52, tweets: 730, likes: 33, media_count: 635, source: 'fxtwitter',
  });
  assert.equal(parseFxTwitter({ code: 404, user: null }, 'csa_archive'), null);
  assert.equal(parseFxTwitter({ code: 200, user: { screen_name: 'other', followers: 50, following: 52, tweets: 730 } }, 'csa_archive'), null);

  const vx = parseVxTwitter({
    screen_name: 'csa_archive', followers_count: 51, following_count: 52, tweet_count: 731, fetched_on: 1796399766,
  }, 'csa_archive');
  assert.equal(vx.followers, 51);
  assert.equal(vx.tweets, 731);
  assert.equal(vx.source, 'vxtwitter');
  assert.equal(vx.source_at, 1796399766000);
  assert.equal(parseVxTwitter({ followers_count: -1, following_count: 1, tweet_count: 1 }, 'csa_archive'), null);
});

test('fetchPublicProfile uses fxtwitter first and falls back to vxtwitter on upstream failure', async () => {
  const calls = [];
  const res = await fetchPublicProfile('csa_archive', async (url) => {
    calls.push(url);
    if (url.includes('fxtwitter')) return new Response('rate limited', { status: 429 });
    return new Response(JSON.stringify({
      screen_name: 'csa_archive', followers_count: 53, following_count: 52, tweet_count: 735, fetched_on: 1796400000,
    }), { status: 200 });
  });
  assert.equal(res.ok, true);
  assert.equal(res.data.source, 'vxtwitter');
  assert.equal(res.data.followers, 53);
  assert.equal(calls.length, 2);

  const fail = await fetchPublicProfile('csa_archive', async () => new Response('down', { status: 503 }));
  assert.equal(fail.ok, false);
  assert.equal(fail.errors.length, 2);
});

test('appendHourlySnapshot floors to UTC hour, formats JST, computes deltas, deduplicates, and caps at 1440 hours', () => {
  const h0 = Date.UTC(2026, 11, 4, 15, 2, 10); // 2026-12-05 00:02 JST
  const h1 = Date.UTC(2026, 11, 4, 16, 0, 5);  // 2026-12-05 01:00 JST

  let state = appendHourlySnapshot([], { followers: 50, following: 52, tweets: 730, source: 'fxtwitter' }, h0);
  assert.equal(state.entries.length, 1);
  assert.equal(state.latest.ts, floorToHour(h0));
  assert.equal(state.latest.jst, '2026-12-05 00:00');
  assert.equal(state.latest.delta, null);
  assert.equal(state.latest.tweets_delta, null);
  assert.equal(hasHourSlot(state.entries, h0 + 25 * 60000), true);
  assert.equal(hasHourSlot(state.entries, h1), false);

  // Overwrite same hour slot
  state = appendHourlySnapshot(state.entries, { followers: 51, following: 52, tweets: 731, source: 'fxtwitter' }, h0 + 1800000);
  assert.equal(state.entries.length, 1);
  assert.equal(state.latest.followers, 51);

  // Next hour computes exact deltas
  state = appendHourlySnapshot(state.entries, { followers: 54, following: 52, tweets: 733, source: 'fxtwitter' }, h1);
  assert.equal(state.entries.length, 2);
  assert.equal(state.latest.jst, '2026-12-05 01:00');
  assert.equal(state.latest.delta, 3);
  assert.equal(state.latest.tweets_delta, 2);

  // Retention cap at 1440 hours (60 days)
  const base = Date.UTC(2026, 9, 1, 0, 0, 0);
  let many = [];
  for (let i = 0; i < FOLLOWERS_HOURLY_MAX + 5; i++) {
    many = appendHourlySnapshot(many, { followers: 10 + i, following: 10, tweets: 100 + i, source: 'fxtwitter' }, base + i * HOUR_MS).entries;
  }
  assert.equal(many.length, FOLLOWERS_HOURLY_MAX);
  assert.equal(many[0].delta, null);
  assert.equal(many[1].delta, 1);
  assert.deepEqual(summarizeHourly(many), { change_24h: 24, change_7d: 168 });
});

test('worker refreshFollowersHourly records at :00, skips at :30, and retries at :30 if :00 failed', async () => {
  const kv = makeKv();
  const env = { CAL: kv, X_HANDLE: 'csa_archive' };
  let fetchCalls = 0;
  const okFetch = async () => {
    fetchCalls += 1;
    return new Response(JSON.stringify({
      code: 200,
      user: { screen_name: 'csa_archive', followers: 50 + fetchCalls, following: 52, tweets: 730 + fetchCalls },
    }), { status: 200 });
  };

  const t00 = Date.UTC(2026, 11, 4, 15, 0, 0); // 2026-12-05 00:00 JST
  const t30 = Date.UTC(2026, 11, 4, 15, 30, 0);
  const t100 = Date.UTC(2026, 11, 4, 16, 0, 0);
  const t130 = Date.UTC(2026, 11, 4, 16, 30, 0);

  const r1 = await refreshFollowersHourly(env, { now: t00, fetchImpl: okFetch });
  assert.equal(r1.ok, true);
  assert.equal(r1.followers, 51);
  assert.equal(fetchCalls, 1);
  assert.equal(kv.puts, 1);

  // Same hour at :30 should skip without calling fetch or KV.put
  const r2 = await refreshFollowersHourly(env, { now: t30, fetchImpl: okFetch });
  assert.equal(r2.ok, true);
  assert.equal(r2.skipped, 'already_recorded');
  assert.equal(fetchCalls, 1);
  assert.equal(kv.puts, 1);

  // Next hour :00 fails -> no overwrite, then :30 retries and succeeds
  const failFetch = async () => new Response('err', { status: 502 });
  const r3 = await refreshFollowersHourly(env, { now: t100, fetchImpl: failFetch });
  assert.equal(r3.ok, false);
  assert.equal(kv.puts, 1);

  const r4 = await refreshFollowersHourly(env, { now: t130, fetchImpl: okFetch });
  assert.equal(r4.ok, true);
  assert.equal(r4.hour, formatJstHour(t100));
  assert.equal(r4.delta, 1);
  assert.equal(r4.count, 2);
  assert.equal(kv.puts, 2);
});

test('worker /api/followers-hourly, admin push, and /api/health behave correctly', async () => {
  const kv = makeKv();
  const env = { CAL: kv, RX_ADMIN_KEY: 'test-secret-key', X_HANDLE: 'csa_archive' };

  // Unauthorized admin push -> 401
  const unauth = await worker.fetch(new Request('https://example.test/api/admin/followers-hourly', {
    method: 'POST',
    body: JSON.stringify({ followers: 50, following: 52, tweets: 730, source: 'local:fxtwitter' }),
  }), env, {});
  assert.equal(unauth.status, 401);

  // Authorized admin pushes for 2 consecutive hours
  const t0 = Date.UTC(2026, 11, 4, 15, 0, 0);
  const t1 = t0 + HOUR_MS;
  for (const [ts, followers, tweets] of [[t0, 50, 730], [t1, 52, 732]]) {
    const res = await worker.fetch(new Request('https://example.test/api/admin/followers-hourly', {
      method: 'POST',
      headers: { 'x-admin-key': 'test-secret-key', 'content-type': 'application/json' },
      body: JSON.stringify({ ts, at: ts + 1000, followers, following: 52, tweets, source: 'local:fxtwitter' }),
    }), env, {});
    assert.equal(res.status, 200);
  }

  // Public GET /api/followers-hourly?hours=1 returns the latest 1 entry while total is 2
  const getRes = await worker.fetch(new Request('https://example.test/api/followers-hourly?hours=1'), env, {});
  assert.equal(getRes.status, 200);
  const body = await getRes.json();
  assert.equal(body.handle, 'csa_archive');
  assert.equal(body.total, 2);
  assert.equal(body.count, 1);
  assert.equal(body.entries[0].followers, 52);
  assert.equal(body.entries[0].delta, 2);
  assert.equal(body.entries[0].tweets_delta, 2);

  // /api/health reports followers_hourly metadata
  const healthRes = await worker.fetch(new Request('https://example.test/api/health'), env, {});
  assert.equal(healthRes.status, 200);
  const healthBody = await healthRes.json();
  assert.equal(healthBody.followers_hourly.count, 2);
  assert.equal(healthBody.followers_hourly.latest.followers, 52);
  assert.equal(healthBody.followers_hourly.latest.delta, 2);
  assert.ok(kv.raw(FOLLOWERS_HOURLY_KEY));
});

test('local fallback recorder writes hourly JSON, skips duplicate hour, and supports probe', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csa-fh-'));
  const out = path.join(dir, 'followers_hourly.json');
  const mockFetch = async () => new Response(JSON.stringify({
    code: 200,
    user: { screen_name: 'csa_archive', followers: 50, following: 52, tweets: 730 },
  }), { status: 200 });

  const now = Date.UTC(2026, 11, 4, 15, 5, 0);
  const probe = await runLocalCapture({ handle: 'csa_archive', out, probe: true }, mockFetch, now);
  assert.equal(probe.ok, true);
  assert.equal(probe.followers, 50);
  assert.equal(fs.existsSync(out), false);

  const saved = await runLocalCapture({ handle: 'csa_archive', out, probe: false, push: false, force: false }, mockFetch, now);
  assert.equal(saved.ok, true);
  assert.equal(saved.count, 1);
  assert.equal(saved.latest.source, 'local:fxtwitter');
  assert.equal(fs.existsSync(out), true);

  const skipped = await runLocalCapture({ handle: 'csa_archive', out, probe: false, push: false, force: false }, mockFetch, now + 600000);
  assert.equal(skipped.skipped, 'already_recorded');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('follower_attribution joins hourly followers, stats.json + KV posts, and Binance 1h BTC into JSON and Markdown', () => {
  const t0 = Date.UTC(2026, 11, 4, 12, 0, 0); // 21:00 JST
  const t1 = t0 + HOUR_MS;                   // 22:00 JST
  const t2 = t0 + 2 * HOUR_MS;               // 23:00 JST
  const t3 = t0 + 3 * HOUR_MS;               // 00:00 JST

  const hourlyEntries = [
    { ts: t0, jst: '2026-12-04 21:00', followers: 50, following: 52, tweets: 728, source: 'fxtwitter' },
    { ts: t1, jst: '2026-12-04 22:00', followers: 52, following: 52, tweets: 729, source: 'fxtwitter' },
    { ts: t2, jst: '2026-12-04 23:00', followers: 51, following: 52, tweets: 730, source: 'fxtwitter' },
    { ts: t3, jst: '2026-12-05 00:00', followers: 54, following: 52, tweets: 730, source: 'fxtwitter' },
  ];

  const statsPosts = normalizeStatsPosts({
    rows: [
      { id: '1001', t: t0 + 20 * 60000, lang: 'ja', kind: '急変動', reply: false, to: '親投稿', media: '画像', views: 1520, likes: 18, eng: 25, head: '⚡ BTC急変動' },
      { id: '1002', t: t1 + 30 * 60000, lang: 'ja', kind: '夜のまとめ', reply: true, to: '自分への返信', media: 'なし', views: 95, likes: 2, eng: 2, head: '夜のまとめ' },
    ],
  });
  const kvPosts = normalizeKvPosts({
    posts: [
      { id: 'spike:2026-12-04', sr: 'spike', img: { t: 'spike' }, done: { ja: t0 + 20 * 60000 }, tw: { ja: '1001' }, ja: '⚡ BTC急変動' },
      { id: 'onthisday:2026-12-05', sr: 'onthisday', img: { t: 'otd' }, done: { ja: t2 + 15 * 60000 }, tw: { ja: '1003' }, ja: '12/5 過去のBTC' },
    ],
  });

  const merged = mergePosts(statsPosts, kvPosts);
  assert.equal(merged.length, 3);
  const p1001 = merged.find((p) => p.id === '1001');
  assert.equal(p1001.views, 1520);
  assert.equal(p1001.post_type, '単独');
  const p1003 = merged.find((p) => p.id === '1003');
  assert.equal(p1003.kind, '同じ日・過去のBTC');
  assert.equal(p1003.media, '画像');
  assert.equal(p1003.post_type, '単独');

  const btcMap = buildBtcMap([
    [t0, '50000', '51500', '49800', '51000'],
    [t1, '51000', '51200', '50200', '50490'],
    [t2, '50490', '52000', '50400', '51500'],
    [t3, '51500', '53000', '51400', '52530'],
  ]);

  const report = buildAttribution({ hourlyEntries, posts: merged, btcMap, windowHours: 3, handle: 'csa_archive' });
  assert.equal(report.summary.net_change, 4);
  assert.equal(report.summary.gain_hours, 2);
  assert.equal(report.summary.loss_hours, 1);
  assert.equal(report.hours[1].delta, 2);
  assert.equal(report.hours[1].btc_chg_pct, -1);
  assert.equal(report.hours[1].nearby_posts.length, 3);
  assert.equal(report.hours[0].btc_chg_pct, 2);
  assert.equal(report.hours[3].btc_3h_chg_pct, 5.06);

  const md = formatMarkdown(report);
  assert.match(md, /CSA 毎時フォロワー増減×投稿×BTC レポート/);
  assert.match(md, /フォロワー増減があった時間帯/);
  assert.match(md, /急変動\(ja・画像・単独・1,520view\)/);
  assert.match(md, /夜のまとめ\(ja・なし・返信・95view\)/);
  assert.match(md, /同じ日・過去のBTC\(ja・画像・単独・view未取得\)/);
  assert.match(md, /\+2%/);
});
