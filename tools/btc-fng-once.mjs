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

function median(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function episodes(rows) {
  const starts = [];
  let previous = null;
  for (const row of rows) {
    const time = Date.parse(`${row.date}T00:00:00Z`);
    if (previous === null || time - previous > 48 * 60 * 60 * 1000) starts.push(row.date);
    previous = time;
  }
  return starts;
}

function signed(value) {
  return `${value > 0 ? '+' : value < 0 ? '−' : '±'}${Math.abs(value).toFixed(2)}%`;
}

export async function buildBtcFearPost() {
  const today = new Date().toISOString().slice(0, 10);
  const response = await fetch('https://api.alternative.me/fng/?limit=0', { signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error(`Alternative.me F&G HTTP ${response.status}`);
  const fng = await response.json();
  if (!Array.isArray(fng.data) || !fng.data.length) throw new Error('Alternative.me returned no F&G history');
  const rows = fng.data.map((row) => ({
    date: new Date(Number(row.timestamp) * 1000).toISOString().slice(0, 10),
    value: Number(row.value),
    classification: row.value_classification,
  })).sort((a, b) => a.date.localeCompare(b.date));
  const current = rows[rows.length - 1];
  if (current.date !== today || !Number.isInteger(current.value)) throw new Error(`Alternative.me latest F&G record is stale or invalid: ${current.date}`);
  const prior = rows.filter((row) => row.date < current.date && row.value <= current.value);
  const starts = episodes(prior);
  if (!starts.length) throw new Error('No historical F&G episodes at or below the current value');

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
  const prices = new Map(bars.map((bar) => [new Date(Number(bar[0])).toISOString().slice(0, 10), Number(bar[4])]));
  const returns = {};
  for (const horizon of [7, 30]) {
    const sample = starts.map((date) => {
      const nextDate = new Date(Date.parse(`${date}T00:00:00Z`) + horizon * DAY).toISOString().slice(0, 10);
      if (nextDate >= today || !prices.has(date) || !prices.has(nextDate)) return null;
      return (prices.get(nextDate) / prices.get(date) - 1) * 100;
    }).filter((value) => value !== null);
    if (!sample.length) throw new Error(`No completed ${horizon}-day BTC follow-up observations`);
    returns[horizon] = { median: median(sample), n: sample.length };
  }

  const latestDate = `${Number(current.date.slice(5, 7))}/${Number(current.date.slice(8, 10))}`;
  const text = `Fear & Greed Index（Alternative.me）の${latestDate}値は${current.value}（${current.classification}）。2018年以降、同水準以下は48時間以内をまとめて${starts.length}局面。局面後のBinance BTCUSDT終値中央値は7日後${signed(returns[7].median)}（n=${returns[7].n}）、30日後${signed(returns[30].median)}（n=${returns[30].n}）。過去の記録です。\n#ビットコイン #BTC`;
  const weightedLength = L.xlen(text);
  if (weightedLength > 280) throw new Error(`Fear & Greed post exceeds 280 weighted characters: ${weightedLength}`);
  console.log(`[fng-once] fetchedAt=${new Date().toISOString()} date=${current.date} value=${current.value} classification=${current.classification} episodes=${starts.length} 7dN=${returns[7].n} 30dN=${returns[30].n} weightedLength=${weightedLength}`);
  return text;
}
