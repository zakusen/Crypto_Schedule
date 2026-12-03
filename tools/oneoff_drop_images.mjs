// 2026-12-04 の1回限り: BTC日足の「確定値」の数字(Binance 公開API)と、2本の下書きの文面を作る。
// 対象は UTC 2026-12-03 の日足。確定は UTC 12/4 00:00(日本時間 9:00)なので、それより前は実行しない。
// 出す先: oneoff-out/stats.json(数字・取得時刻) と oneoff-out/posts.json(2本の下書き)。画像は tools/oneoff_drop_sample.html を開いて作る。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const L = await import('data:text/javascript;base64,' + Buffer.from(fs.readFileSync(path.join(here, '..', 'public', 'xpost-lib.js'))).toString('base64'));
const NOW = Date.now();
if (NOW < L.ONEOFF_READY) { console.log('まだ UTC 12/4 00:00 より前なので数字を取りません'); process.exit(1); }

const BASES = ['https://api.binance.com', 'https://data-api.binance.vision', 'https://api1.binance.com'];
const rows = []; let start = Date.UTC(2017, 7, 17), host = null;
while (start < NOW) {
  let page = null;
  for (const h of host ? [host] : BASES) {
    try { const r = await fetch(`${h}/api/v3/klines?symbol=BTCUSDT&interval=1d&startTime=${start}&limit=1000`, { signal: AbortSignal.timeout(20000) }); if (r.ok) { page = await r.json(); host = h; break; } } catch (_) {}
  }
  if (!Array.isArray(page)) throw new Error('Binance の日足を取得できません');
  if (!page.length) break;
  for (const x of page) rows.push([+x[0], +x[1], +x[2], +x[3], +x[4]]);
  start = +page[page.length - 1][0] + L.DAY;
}
const st = L.oneoffDailyStats(rows, NOW);
if (!st) throw new Error('確定値を作れません(データ不足)');
const posts = L.oneoffDropPosts(st, NOW);
const outDir = path.join(here, '..', 'oneoff-out');
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'stats.json'), JSON.stringify({ fetchedAt: new Date(NOW).toISOString(), source: host + '/api/v3/klines?symbol=BTCUSDT&interval=1d', rowsFetched: rows.length, lastBar: st.lastBar, ...st }, null, 2));
fs.writeFileSync(path.join(outDir, 'posts.json'), JSON.stringify(posts, null, 2));
for (const p of posts) console.log(p.id, 'ja文字数(xlen)', L.xlen(p.ja), '/ en', L.xlen(p.en));
console.log('取得', new Date(NOW).toISOString(), 'host', host, 'rows', rows.length, 'lastBar', st.lastBar);
console.log(JSON.stringify(st.rank, null, 1));
console.log(JSON.stringify(st.drop.summary), 'total', st.drop.total);
