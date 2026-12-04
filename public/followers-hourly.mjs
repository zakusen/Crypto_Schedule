// AIなし・X API費用ゼロの毎時フォロワー記録ヘルパー。
// Cloudflare Worker (worker.js) と Node.js ローカル実行 (tools/followers_hourly_local.mjs) の双方で共通利用する。

export const FOLLOWERS_HOURLY_KEY = 'x:followers:hourly';
export const FOLLOWERS_HOURLY_MAX = 1440; // 60日 × 24時間
export const DEFAULT_X_HANDLE = 'csa_archive';
export const HOUR_MS = 3600000;
export const JST_OFFSET_MS = 9 * HOUR_MS;

const PUBLIC_UA = 'crypto-signal-archive/1.0 (+https://crypto-schedule.signalarchive.workers.dev)';

export function sanitizeHandle(handle) {
  const clean = String(handle || DEFAULT_X_HANDLE).trim().replace(/^@+/, '');
  return /^[A-Za-z0-9_]{1,15}$/.test(clean) ? clean : DEFAULT_X_HANDLE;
}

export function floorToHour(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n)) throw new TypeError('invalid timestamp');
  return Math.floor(n / HOUR_MS) * HOUR_MS;
}

export function formatJstHour(ms) {
  const d = new Date(floorToHour(ms) + JST_OFFSET_MS);
  return d.toISOString().slice(0, 13).replace('T', ' ') + ':00';
}

export function formatJstMinute(ms) {
  const d = new Date(Number(ms) + JST_OFFSET_MS);
  return d.toISOString().slice(0, 16).replace('T', ' ');
}

function nonNegInt(v) {
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

export function parseFxTwitter(json, expectedHandle = null) {
  if (!json || typeof json !== 'object' || json.code !== 200 || !json.user || typeof json.user !== 'object') return null;
  const u = json.user;
  const followers = nonNegInt(u.followers);
  const following = nonNegInt(u.following);
  const tweets = nonNegInt(u.tweets);
  if (followers === null || following === null || tweets === null) return null;
  const handle = typeof u.screen_name === 'string' && u.screen_name ? u.screen_name : expectedHandle;
  if (expectedHandle && handle && handle.toLowerCase() !== expectedHandle.toLowerCase()) return null;
  return {
    handle: handle || DEFAULT_X_HANDLE,
    followers,
    following,
    tweets,
    likes: nonNegInt(u.likes),
    media_count: nonNegInt(u.media_count),
    source: 'fxtwitter',
  };
}

export function parseVxTwitter(json, expectedHandle = null) {
  if (!json || typeof json !== 'object') return null;
  const followers = nonNegInt(json.followers_count);
  const following = nonNegInt(json.following_count);
  const tweets = nonNegInt(json.tweet_count);
  if (followers === null || following === null || tweets === null) return null;
  const handle = typeof json.screen_name === 'string' && json.screen_name ? json.screen_name : expectedHandle;
  if (expectedHandle && handle && handle.toLowerCase() !== expectedHandle.toLowerCase()) return null;
  const fetchedOn = Number(json.fetched_on);
  return {
    handle: handle || DEFAULT_X_HANDLE,
    followers,
    following,
    tweets,
    likes: null,
    media_count: null,
    source_at: Number.isFinite(fetchedOn) && fetchedOn > 0 ? Math.round(fetchedOn * 1000) : null,
    source: 'vxtwitter',
  };
}

export async function fetchPublicProfile(handle = DEFAULT_X_HANDLE, fetchImpl = fetch, timeoutMs = 10000) {
  const clean = sanitizeHandle(handle);
  const providers = [
    { name: 'fxtwitter', url: `https://api.fxtwitter.com/${encodeURIComponent(clean)}`, parse: parseFxTwitter },
    { name: 'vxtwitter', url: `https://api.vxtwitter.com/${encodeURIComponent(clean)}`, parse: parseVxTwitter },
  ];
  const errors = [];
  for (const p of providers) {
    try {
      const init = {
        headers: { 'User-Agent': PUBLIC_UA, Accept: 'application/json' },
      };
      if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
        init.signal = AbortSignal.timeout(timeoutMs);
      }
      const res = await fetchImpl(p.url, init);
      if (!res.ok) {
        errors.push(`${p.name}: HTTP ${res.status}`);
        continue;
      }
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch (_) {
        errors.push(`${p.name}: invalid JSON`);
        continue;
      }
      const parsed = p.parse(json, clean);
      if (!parsed) {
        errors.push(`${p.name}: missing required fields`);
        continue;
      }
      return { ok: true, data: parsed, errors };
    } catch (e) {
      errors.push(`${p.name}: ${String((e && e.message) || e).slice(0, 120)}`);
    }
  }
  return { ok: false, data: null, errors };
}

export function hasHourSlot(entries, nowMs) {
  if (!Array.isArray(entries) || !entries.length) return false;
  const slot = floorToHour(nowMs);
  return entries.some((e) => e && Number.isFinite(Number(e.ts)) && floorToHour(e.ts) === slot);
}

export function normalizeEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const tsNum = Number(raw.ts);
  const followers = nonNegInt(raw.followers);
  const following = nonNegInt(raw.following);
  const tweets = nonNegInt(raw.tweets);
  if (!Number.isFinite(tsNum) || followers === null || following === null || tweets === null) return null;
  const ts = floorToHour(tsNum);
  const at = Number.isFinite(Number(raw.at)) ? Math.round(Number(raw.at)) : ts;
  const entry = {
    ts,
    at,
    jst: typeof raw.jst === 'string' && raw.jst ? raw.jst : formatJstHour(ts),
    followers,
    following,
    tweets,
    delta: null,
    tweets_delta: null,
    source: typeof raw.source === 'string' && raw.source ? raw.source : 'unknown',
  };
  if (Number.isFinite(Number(raw.source_at)) && Number(raw.source_at) > 0) {
    entry.source_at = Math.round(Number(raw.source_at));
  }
  return entry;
}

export function recomputeDeltas(entries, maxEntries = FOLLOWERS_HOURLY_MAX) {
  const bySlot = new Map();
  for (const raw of Array.isArray(entries) ? entries : []) {
    const e = normalizeEntry(raw);
    if (!e) continue;
    bySlot.set(e.ts, e);
  }
  const sorted = [...bySlot.values()].sort((a, b) => a.ts - b.ts);
  const trimmed = sorted.length > maxEntries ? sorted.slice(-maxEntries) : sorted;
  for (let i = 0; i < trimmed.length; i++) {
    const cur = trimmed[i];
    if (i === 0) {
      cur.delta = null;
      cur.tweets_delta = null;
    } else {
      const prev = trimmed[i - 1];
      cur.delta = cur.followers - prev.followers;
      cur.tweets_delta = cur.tweets - prev.tweets;
    }
  }
  return trimmed;
}

export function appendHourlySnapshot(existingEntries, sample, nowMs = Date.now(), maxEntries = FOLLOWERS_HOURLY_MAX) {
  const followers = nonNegInt(sample && sample.followers);
  const following = nonNegInt(sample && sample.following);
  const tweets = nonNegInt(sample && sample.tweets);
  if (followers === null || following === null || tweets === null) {
    throw new Error('invalid follower snapshot: followers/following/tweets must be non-negative integers');
  }
  const slotTs = sample.ts != null && Number.isFinite(Number(sample.ts)) ? floorToHour(sample.ts) : floorToHour(nowMs);
  const atMs = sample.at != null && Number.isFinite(Number(sample.at)) ? Math.round(Number(sample.at)) : Math.round(Number(nowMs));
  const nextEntry = {
    ts: slotTs,
    at: atMs,
    jst: formatJstHour(slotTs),
    followers,
    following,
    tweets,
    delta: null,
    tweets_delta: null,
    source: typeof sample.source === 'string' && sample.source ? sample.source : 'unknown',
    ...(Number.isFinite(Number(sample.source_at)) && Number(sample.source_at) > 0 ? { source_at: Math.round(Number(sample.source_at)) } : {}),
  };
  const entries = recomputeDeltas([...(Array.isArray(existingEntries) ? existingEntries : []), nextEntry], maxEntries);
  const latest = entries.find((e) => e.ts === slotTs) || entries[entries.length - 1];
  return { entries, latest };
}

export function summarizeHourly(entries) {
  const list = Array.isArray(entries) ? entries : [];
  if (!list.length) return { change_24h: null, change_7d: null };
  const last = list[list.length - 1];
  const findAtOrBefore = (targetTs) => {
    let best = null;
    for (const e of list) {
      if (e.ts <= targetTs) best = e;
      else break;
    }
    return best;
  };
  const prev24 = findAtOrBefore(last.ts - 24 * HOUR_MS);
  const prev7d = findAtOrBefore(last.ts - 168 * HOUR_MS);
  return {
    change_24h: prev24 ? last.followers - prev24.followers : null,
    change_7d: prev7d ? last.followers - prev7d.followers : null,
  };
}
