// 2026-12-04 の1回限りの数字(oneoffDailyStats)と文面の検査。実データは使わず、作った日足で確かめる
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const L = await import('data:text/javascript;base64,' + Buffer.from(fs.readFileSync(path.join(here, '..', 'public', 'xpost-lib.js'))).toString('base64'));
const D = 864e5, t0 = Date.UTC(2026, 10, 1);   // 11/1
const close = Array(34).fill(100);            // 11/1 .. 12/4(index 33 = 12/4 の未確定の足)
close[19] = 92;                               // 11/20: -8%
close[32] = 90;                               // 12/3: -10%
close[33] = 50;                               // 12/4 の未確定の足は使わない
const rows = close.map((c, i) => [t0 + i * D, c, c, c, c]);
const now = Date.UTC(2026, 11, 4, 8);         // 日本時間 12/4 17:00

// 確定前は出さない
assert.equal(L.oneoffDailyStats(rows, Date.UTC(2026, 11, 3, 23)), null);

const st = L.oneoffDailyStats(rows, now);
assert.ok(st);
assert.equal(st.lastBar, '2026-12-03');
assert.equal(st.rank.day, '2026-12-03');
assert.equal(st.rank.change, -10);
assert.equal(st.rank.previousClose, 100);
assert.equal(st.rank.checkPrice, 90);
assert.equal(st.rank.rank, 1);                // 12/3 が最大下落
assert.equal(st.rank.count, 32);              // 11/2 .. 12/3 の確定日
assert.equal(st.rank.period, '2026-11-02–2026-12-03');
assert.equal(st.rank.worst.date, '2026-12-03');
assert.equal(st.rank.records[0].date, '2026-11-20');
assert.equal(st.rank.records[0].rank, 2);
assert.equal(st.rank.records.at(-1).target, true);

assert.equal(st.drop.total, 2);
assert.equal(st.drop.rows.length, 2);
assert.equal(st.drop.rows[0].date, '2026-12-03');      // 新しい順
assert.equal(st.drop.rows[0].d7, '未到来');
assert.equal(st.drop.rows[0].d30, '未到来');
assert.equal(st.drop.rows[1].date, '2026-11-20');
assert.equal(st.drop.rows[1].day, -8);
assert.equal(st.drop.rows[1].close, 92);
assert.equal(st.drop.rows[1].d7, 8.7);                 // 終値同士: 100 / 92 - 1
assert.equal(st.drop.rows[1].d30, '未到来');
assert.deepEqual(st.drop.summary, { up7: 1, down7: 0, up30: 0, down30: 0, n7: 1, n30: 0 });

const posts = L.oneoffDropPosts(st, now);
assert.deepEqual(posts.map((p) => p.id), ['oneoff-drop-rank:2026-12-03', 'oneoff-drop7:2026-12-03']);
assert.deepEqual(posts.map((p) => p.sr), ['droprank', 'drop7']);
for (const p of posts) {
  assert.equal(p.man, 1);                              // 自動投稿にしない
  assert.deepEqual(p.langs, ['ja']);
  assert.equal(p.parent, undefined);
  assert.ok(L.xlen(p.ja) <= 280, p.id + ' が280字を超えています');
  assert.ok(p.ja.includes('予測ではありません'));
  assert.equal(L.isAuto(p), false);
}
assert.ok(posts[0].img.btcrank && posts[1].img.btc7days);

console.log('oneoff drop: ok');
