export const SPIKE_COOLDOWN_MS = 2 * 60 * 60 * 1000;
export const SPIKE_DAILY_LIMIT = 3;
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

export function spikePostBlock(posts, now, { skipCooldown = false } = {}) {
  const day = jstDateKey(now);
  const done = (posts || []).filter((post) => post && (post.sr === 'spike' || (post.parent && (post.sr === 'btcrank' || post.sr === 'btc7days'))) && post.done && post.done.ja).map((post) => +post.done.ja).filter(Number.isFinite);
  const last = Math.max(0, ...done);
  if (!skipCooldown && last && now - last < SPIKE_COOLDOWN_MS) return { reason: 'cooldown', until: last + SPIKE_COOLDOWN_MS };
  const count = done.filter((time) => jstDateKey(time) === day).length;
  if (count >= SPIKE_DAILY_LIMIT) return { reason: 'daily_limit', count, day };
  return null;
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
