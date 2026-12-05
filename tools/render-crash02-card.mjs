import fs from 'node:fs';
import path from 'node:path';
import { fearStudy } from './crash02-study.mjs';

const study = await fearStudy();
const { chromium } = await import('playwright');
const pct = (x) => `${x > 0 ? '+' : ''}${x.toFixed(2)}%`;
const summary = [9, 15, 20].map((limit) => {
  const s = study.thresholds[limit];
  return `<tr><td>≤${limit}</td><td>${s.days} days / ${s.observedEpisodes} episodes (${s.completeEpisodes} complete)</td><td>${pct(s.stats7.median)} · ↑${s.stats7.up} ↓${s.stats7.down}</td><td>${pct(s.stats30.median)} · ↑${s.stats30.up} ↓${s.stats30.down}</td></tr>`;
}).join('');
const date = (t) => new Date(t + 9 * 3600000).toISOString().slice(0, 10);
const evt = study.rawEpisodes9.map((e) => {
  const result = study.episodes.find((x) => x.t === e.t);
  const row7 = result ? pct(result.d7) : 'pending';
  const row30 = result ? pct(result.d30) : 'pending';
  return `<tr><td>${date(e.t)}${e.lastT !== e.t ? ` — ${date(e.lastT)}` : ''}</td><td>${e.min} (${e.days}d)</td><td>${row7}</td><td>${row30}</td></tr>`;
}).join('');
const feb = study.feb6;
const html = `<!doctype html><meta charset="utf-8"><style>*{box-sizing:border-box}body{position:relative;margin:0;width:1200px;height:675px;background:#0b0f17;color:#f3f6fb;font-family:Arial,'Noto Sans CJK JP',sans-serif;padding:34px 56px}.k{color:#ff647d;font-size:16px;font-weight:700;letter-spacing:1px}.title{font-size:32px;font-weight:800;margin-top:6px}.sub{font-size:14px;color:#9eabc0;margin-top:7px}.label{font-size:15px;font-weight:700;color:#b9c5d8;margin:14px 0 4px}table{width:100%;border-collapse:collapse;font-size:15px}th{text-align:left;color:#99a8be;font-size:12px;padding:6px 7px;border-bottom:1px solid #263044}td{padding:8px 7px;border-bottom:1px solid #202a3a}tbody tr:first-child td{color:#fff}tbody tr:first-child td:first-child{color:#ff647d;font-weight:800}.foot{position:absolute;bottom:14px;left:56px;font-size:13px;color:#8290a7}</style><div class="k">CRASH #02 · FEAR & GREED HISTORY</div><div class="title">恐怖指数が一桁だった時、BTCはその後どう動いた？</div><div class="sub">CoinMarketCap Fear & Greed · 2023-06-29 — ${date(study.fetchedAt)} · Binance BTCUSDT daily</div><div class="label">低水準局面（48時間以内の一桁日は同一局面に統合）</div><table><thead><tr><th>指数</th><th>対象日 / 局面数</th><th>7日後の中央値・上/下</th><th>30日後の中央値・上/下</th></tr></thead><tbody>${summary}</tbody></table><div class="label">一桁局面ごとのBTC騰落率（基準日終値から）</div><table><thead><tr><th>CMC日付</th><th>最低スコア（日数）</th><th>7日後</th><th>30日後</th></tr></thead><tbody>${evt}</tbody></table><div class="foot">今日 CMC ${study.current.value}（${date(study.current.t)}） · Alternative.me ${study.altNow.value} · 出典: CoinMarketCap / Binance BTCUSDT · 取得 ${new Date(study.fetchedAt + 9 * 3600000).toISOString().slice(0, 16).replace('T', ' ')} JST</div>`;
fs.mkdirSync('oneoff-out', { recursive: true });
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 675 }, deviceScaleFactor: 1 });
  await page.setContent(html, { waitUntil: 'load' });
  await page.screenshot({ path: path.resolve('oneoff-out/csa-crash-02-20261205.png'), type: 'png' });
} finally { await browser.close(); }
console.log(`wrote card for CMC ${study.history.days} days; ≤9=${study.thresholds[9].days} days/${study.thresholds[9].observedEpisodes} episodes`);
