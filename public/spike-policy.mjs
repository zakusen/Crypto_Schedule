export const SPIKE_COOLDOWN_MS = 2 * 60 * 60 * 1000;
export const SPIKE_DAILY_LIMIT = 3;
export const SPIKE_WINDOW_MS = 6 * 60 * 60 * 1000;
export const SPIKE_RETRY_MS = 10 * 60 * 1000;
export const SPIKE_FAILED_RETRY_MS = 5 * 60 * 1000;
export const SPIKE_MAX_RETRIES = 4;
export const LIQ_AUTO_COOLDOWN_MS = 6 * 60 * 60 * 1000;
export const LIQ_AUTO_DAILY_LIMIT = 1;
export const VOL_AUTO_COOLDOWN_MS = 24 * 60 * 60 * 1000;
export const VOL_AUTO_DAILY_LIMIT = 1;
const JST_MS = 9 * 60 * 60 * 1000;

export function jstDateKey(time) {
  return new Date(+time + JST_MS).toISOString().slice(0, 10);
}

export function spikeEventBlock(events, now, day) {
  const last = (events || []).reduce((best, event) => +event.t > +best ? +event.t : best, 0);
  if (last && now - last < SPIKE_COOLDOWN_MS) return { cooling_until: last + SPIKE_COOLDOWN_MS };
  const count = (events || []).filter((event) => event.day === day).length;
  if (count >= SPIKE_DAILY_LIMIT) return { daily_limit: count, day };
  return null;
}

export function spikePostBlock(posts, now) {
  const day = jstDateKey(now);
  const done = (posts || []).filter((post) => post && post.sr === 'spike' && post.done && post.done.ja).map((post) => +post.done.ja).filter(Number.isFinite);
  const last = Math.max(0, ...done);
  if (last && now - last < SPIKE_COOLDOWN_MS) return { reason: 'cooldown', until: last + SPIKE_COOLDOWN_MS };
  const count = done.filter((time) => jstDateKey(time) === day).length;
  if (count >= SPIKE_DAILY_LIMIT) return { reason: 'daily_limit', count, day };
  return null;
}

export function liqPostBlock(posts, now) {
  const day = jstDateKey(now);
  const done = (posts || [])
    .filter((post) => post && post.sr === 'liq' && !post.man && post.done && post.done.ja)
    .map((post) => +post.done.ja)
    .filter(Number.isFinite);
  const last = Math.max(0, ...done);
  if (last && now - last < LIQ_AUTO_COOLDOWN_MS) return { reason: 'cooldown', until: last + LIQ_AUTO_COOLDOWN_MS };
  const count = done.filter((time) => jstDateKey(time) === day).length;
  if (count >= LIQ_AUTO_DAILY_LIMIT) return { reason: 'daily_limit', count, day };
  return null;
}

export function volPostBlock(posts, now) {
  const day = jstDateKey(now);
  const done = (posts || [])
    .filter((post) => post && post.sr === 'vol' && !post.man && post.done && post.done.ja)
    .map((post) => +post.done.ja)
    .filter(Number.isFinite);
  const last = Math.max(0, ...done);
  if (last && now - last < VOL_AUTO_COOLDOWN_MS) return { reason: 'cooldown', until: last + VOL_AUTO_COOLDOWN_MS };
  const count = done.filter((time) => jstDateKey(time) === day).length;
  if (count >= VOL_AUTO_DAILY_LIMIT) return { reason: 'daily_limit', count, day };
  return null;
}

export function pendingSpikeRecovery({
  spkEvents = [],
  posts = [],
  dueItems = [],
  now = Date.now(),
  retryMs = SPIKE_RETRY_MS,
  failedRetryMs = SPIKE_FAILED_RETRY_MS,
  maxRetries = SPIKE_MAX_RETRIES,
  windowMs = SPIKE_WINDOW_MS,
} = {}) {
  const blocked = spikePostBlock(posts, now);
  if (blocked) return { action: blocked.reason === 'cooldown' ? 'wait_cooldown' : 'skip', ...blocked };

  const postedIds = new Set(
    (posts || [])
      .filter((p) => p && p.sr === 'spike' && p.done && p.done.ja > 0)
      .map((p) => String(p.id))
  );
  const lastPostedAt = (posts || [])
    .filter((p) => p && p.sr === 'spike' && p.done && p.done.ja > 0)
    .reduce((best, p) => Math.max(best, +p.done.ja || 0), 0);
  const cooldownClearedAt = lastPostedAt ? lastPostedAt + SPIKE_COOLDOWN_MS : 0;

  const byId = new Map();
  for (const ev of spkEvents || []) {
    if (!ev || !ev.id) continue;
    const t = +ev.t || 0;
    if (!t || t > now || now - t >= windowMs) continue;
    if (postedIds.has(String(ev.id))) continue;
    byId.set(String(ev.id), {
      id: String(ev.id),
      t,
      disp_at: +ev.disp_at || 0,
      disp_n: +ev.disp_n || 0,
      disp_ok: ev.disp_ok !== false,
    });
  }
  for (const item of dueItems || []) {
    if (!item || !String(item.id || '').startsWith('spike:')) continue;
    const id = String(item.id);
    const due = +item.due || 0;
    if (!due || due > now || now - due >= windowMs) continue;
    if (postedIds.has(id) || byId.has(id)) continue;
    byId.set(id, { id, t: due, disp_at: 0, disp_n: 0, disp_ok: true });
  }

  const ready = [];
  for (const cand of [...byId.values()].sort((a, b) => a.t - b.t)) {
    const lastAttempt = cand.disp_at || 0;
    const clearedAfterLast = cooldownClearedAt > 0 && cooldownClearedAt > lastAttempt && now >= cooldownClearedAt;
    if (clearedAfterLast && cand.disp_n < maxRetries + 2) {
      ready.push(cand.id);
      continue;
    }
    if (cand.disp_n >= maxRetries) continue;
    if (!lastAttempt) {
      ready.push(cand.id);
      continue;
    }
    const minWait = cand.disp_ok ? retryMs : failedRetryMs;
    if (now - lastAttempt >= minWait) ready.push(cand.id);
  }

  if (!ready.length) return { action: 'idle', pending: byId.size };
  return { action: 'dispatch', ids: ready };
}

export function onthisdayKey(time) {
  return jstDateKey(time);
}

export function onthisdayYearKey(time, years) {
  const today = new Date(+time + JST_MS);
  const year = today.getUTCFullYear() - years;
  const target = Date.UTC(year, today.getUTCMonth(), today.getUTCDate());
  const check = new Date(target);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== today.getUTCMonth() || check.getUTCDate() !== today.getUTCDate()) return null;
  return check.toISOString().slice(0, 10);
}

export async function withFallback(primary, fallback) {
  let firstError = null;
  try {
    const rows = await primary();
    if (Array.isArray(rows) && rows.length) return { rows, source: 'primary' };
    firstError = new Error('primary source returned no rows');
  } catch (error) { firstError = error; }
  try {
    const rows = await fallback();
    if (Array.isArray(rows) && rows.length) return { rows, source: 'fallback', primaryError: String(firstError && firstError.message || firstError || '') };
    return { rows: [], source: null, error: 'primary and fallback returned no rows' };
  } catch (error) {
    return { rows: [], source: null, error: `primary: ${String(firstError && firstError.message || firstError || '')}; fallback: ${String(error && error.message || error)}` };
  }
}

export async function binance24h(fetcher = fetch, bases = ['https://data-api.binance.vision', 'https://api.binance.com', 'https://api1.binance.com']) {
  let lastError = null;
  for (const base of bases) {
    try {
      const response = await fetcher(`${base}/api/v3/ticker/24hr?symbol=BTCUSDT`, { signal: AbortSignal.timeout(15000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      const price = +data.lastPrice, change = +data.priceChangePercent;
      if (!(price > 0) || !Number.isFinite(change)) throw new Error('invalid BTCUSDT ticker');
      return { price, change, at: Date.now() };
    } catch (error) { lastError = error; }
  }
  throw new Error(`Binance BTCUSDT 24h unavailable${lastError ? ': ' + lastError.message : ''}`);
}

export function urgentSpikeText(quote, voice) {
  const d = new Date(+quote.at + JST_MS);
  const time = `${d.getUTCMonth() + 1}/${d.getUTCDate()} ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')} JST`;
  const change = quote.change > 0 ? '+' : quote.change < 0 ? '−' : '±';
  const price = quote.price.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return voice({ h: `BTC、24時間で${change}${Math.abs(quote.change).toFixed(2)}％。`, b: [`Binance現物 BTCUSDT：$${price}`, `${time}時点`], fact: '数字で見るBTCの歴史。' }, 'ja', '$BTC');
}
