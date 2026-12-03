import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const L = await import('data:text/javascript;base64,' + Buffer.from(fs.readFileSync(path.join(here, '..', 'public', 'xpost-lib.js'))).toString('base64'));
const BASES = ['https://data-api.binance.vision', 'https://api.binance.com', 'https://api1.binance.com'];
const DAY = 86400000;

async function binance(pathname) {
  let lastError = null;
  for (const base of BASES) {
    try {
      const r = await fetch(base + pathname, { signal: AbortSignal.timeout(20000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return await r.json();
    } catch (e) { lastError = e; }
  }
  throw new Error(`Binance request failed: ${lastError && lastError.message || ''}`);
}

function rsi14(closes) {
  const out = Array(closes.length).fill(null);
  if (closes.length <= 14) return out;
  let gain = 0, loss = 0;
  for (let i = 1; i <= 14; i++) {
    const delta = closes[i] - closes[i - 1];
    gain += Math.max(delta, 0);
    loss += Math.max(-delta, 0);
  }
  gain /= 14; loss /= 14;
  out[14] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  for (let i = 15; i < closes.length; i++) {
    const delta = closes[i] - closes[i - 1];
    gain = (gain * 13 + Math.max(delta, 0)) / 14;
    loss = (loss * 13 + Math.max(-delta, 0)) / 14;
    out[i] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  }
  return out;
}

function episodes(dates, indices) {
  const starts = [];
  let previous = null;
  for (const i of indices) {
    const time = Date.parse(`${dates[i]}T00:00:00Z`);
    if (previous === null || time - previous > 48 * 60 * 60 * 1000) starts.push(i);
    previous = time;
  }
  return starts;
}

function median(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function signed(value) {
  return `${value > 0 ? '+' : value < 0 ? '−' : '±'}${Math.abs(value).toFixed(2)}%`;
}

export async function buildBtcRsiPost() {
  const today = new Date().toISOString().slice(0, 10);
  let cursor = Date.UTC(2017, 7, 17);
  const bars = [];
  while (cursor < Date.now()) {
    const query = new URLSearchParams({ symbol: 'BTCUSDT', interval: '1d', startTime: String(cursor), limit: '1000' });
    const batch = await binance(`/api/v3/klines?${query}`);
    if (!batch.length) break;
    bars.push(...batch);
    const next = Number(batch[batch.length - 1][0]) + DAY;
    if (next <= cursor) throw new Error('Binance daily-kline pagination did not advance');
    cursor = next;
  }
  if (!bars.length) throw new Error('Binance returned no daily klines');

  const ticker = await binance('/api/v3/ticker/price?symbol=BTCUSDT');
  const currentPrice = Number(ticker.price);
  if (!(currentPrice > 0)) throw new Error('Binance returned an invalid BTCUSDT price');
  const prices = new Map(bars.map((bar) => [new Date(Number(bar[0])).toISOString().slice(0, 10), Number(bar[4])]));
  prices.set(today, currentPrice);
  const dates = [...prices.keys()].sort();
  const closes = dates.map((date) => prices.get(date));
  const values = rsi14(closes);
  const currentIndex = dates.indexOf(today);
  const currentRsi = values[currentIndex];
  if (!Number.isFinite(currentRsi)) throw new Error('Could not calculate the current daily RSI(14)');
  const threshold = Math.round(currentRsi * 100) / 100;

  const qualified = dates.map((date, i) => ({ date, i }))
    .filter(({ date, i }) => date < today && values[i] !== null && values[i] <= threshold)
    .map(({ i }) => i);
  const starts = episodes(dates, qualified);
  if (!starts.length) throw new Error('No historical RSI(14) episodes at or below the current level');
  const byDate = new Map(dates.map((date, i) => [date, i]));
  const returns = {};
  for (const horizon of [7, 30]) {
    const sample = starts.map((i) => {
      const nextDate = new Date(Date.parse(`${dates[i]}T00:00:00Z`) + horizon * DAY).toISOString().slice(0, 10);
      const next = byDate.get(nextDate);
      return next === undefined || nextDate >= today ? null : (closes[next] / closes[i] - 1) * 100;
    }).filter((value) => value !== null);
    if (!sample.length) throw new Error(`No completed ${horizon}-day follow-up observations`);
    returns[horizon] = { median: median(sample), n: sample.length };
  }

  const fetchedAt = Date.now();
  const jst = new Date(fetchedAt + 9 * 60 * 60 * 1000);
  const stamp = `${jst.getUTCMonth() + 1}/${jst.getUTCDate()} ${String(jst.getUTCHours()).padStart(2, '0')}:${String(jst.getUTCMinutes()).padStart(2, '0')} JST`;
  const text = `${stamp}時点、Binance BTCUSDTのUTC日足RSI(14)は${threshold.toFixed(2)}（今日の足は未確定）。\n\n2017年8月以降、同水準以下は48時間以内をまとめて${starts.length}局面。各局面後のBTC終値中央値は7日後${signed(returns[7].median)}（n=${returns[7].n}）、30日後${signed(returns[30].median)}（n=${returns[30].n}）。\n\n過去の記録です。\n#ビットコイン #BTC`;
  const weightedLength = L.xlen(text);
  if (weightedLength > 280) throw new Error(`RSI post exceeds 280 weighted characters: ${weightedLength}`);
  console.log(`[rsi-once] fetchedAt=${new Date(fetchedAt).toISOString()} price=$${currentPrice} currentRSI14=${currentRsi.toFixed(4)} episodes=${starts.length} 7dN=${returns[7].n} 30dN=${returns[30].n} weightedLength=${weightedLength}`);
  return text;
}
