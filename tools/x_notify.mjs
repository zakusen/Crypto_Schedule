#!/usr/bin/env node
// X 投稿の下書きづくり(v81)。RX runner のワークフローの最後に1時間ごとに動く。時刻・日付はすべて日本時間(JST)。
// 作った下書きはサイトの下書き置き場(/api/admin/posts)に置き、/posts.html のカレンダーから投稿・予約する。X の API は使わない。
//   今日・今週の予定(daily)  : 今日から30日先まで、1日1本ずつ先に作る(まとめて X で予約できるように)。投稿 = その日 9:30。
//                              中身 = その日 9:30 以降の指標(前回の発表から1時間のBTC変動つき)+ 翌日〜日曜の予定(日曜は来週)。
//                              その日(9:30以降)にも翌日〜日曜にも予定が無い日は作らない(v85)。予定が変わったら作り直す。予約済みの印が付いたものは中身を置き換えず、新しい中身を upd に添える(画面が警告を出す)。
//   発表後の値動き(arch)     : 主要指標の発表65分後。BTC・ETH・SOL・BNB の1時間後の変化(v91)。ふだんは /posts.html がその時刻にブラウザで作る。ここは予備(タブを閉じていた時用)。
//   週間記録(week)           : 土曜 7時以降に1本。投稿 = 土曜 10:00(v92)。4銘柄の週の変化 + 重要度「高」の指標ごとの BTC +1h(重要度順。v93)。
//   S&P500 相関(v95)        : 6時間ごとに Pacifica の1時間足で計算し、サイトの表示用に保存(corr:v1)。
//   急変動(spike, v95/v98)   : Worker が見つけた BTC の急変動(x:spk)ごとに1本。すぐ投稿。URL付き(直近30日で10回まで)。
// 文面の作り方は public/xpost-lib.js(画面と共通)。
// 必要: RX_ADMIN_KEY。任意: NTFY_TOPIC(新しい下書きができたらスマホに通知)。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { estimateGarch } from '../public/garch-model.mjs';   // v192
import { loadBtc5m, findSimilar, addContext } from './pattern.mjs';   // v196
import { weekBoth, HACKS } from './weekmatch.mjs';   // v204: BTC実況
import { recsFrom, liqFrom, appendLog, fillLog } from './pattern-ctx.mjs';
import { binance24h, onthisdayKey, onthisdayYearKey, withFallback } from '../public/spike-policy.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const L = await import('data:text/javascript;base64,' + Buffer.from(fs.readFileSync(path.join(here, '..', 'public', 'xpost-lib.js'))).toString('base64'));
const { uDay, uhm, AUTO_DAILY_FROM, JST } = L;   // v103: 英語は UTC(毎朝の予定は自動投稿になる日から。手で予約済みの分は作り直さない)
const { H, DAY, DAILY_AT, ARCH_WAIT, WEEK_AT, J, xlen, enDay, enDate, hm, jaDay, pct, pctTxt, usd, dayStart, weekStart, isoDay, hashStr,
  pickEvents, groups, MAJOR, archId, groupLine, tags, siteLine, moves, COINS, barsStart, klinesUrl, archPost,   kindOf, weekPost, dueList, onthisdayPost } = L;
const { liqDayMult, liqHourMap, liqAlign, winMean, medOf, liqImpId, liqImpWinEnd, liqImpDue, liqImpPost, LIQ_IMP_WIN } = L;   // v171

const SITE = (process.env.SITE_URL || 'https://crypto-schedule.signalarchive.workers.dev').replace(/\/+$/, '');
const KEY = process.env.RX_ADMIN_KEY || '';
const TOPIC = process.env.NTFY_TOPIC || '';
const NTFY = (process.env.NTFY_SERVER || 'https://ntfy.sh').replace(/\/+$/, '');
const NOW = Date.now();
const BASES = (process.env.BINANCE_BASES || 'https://data-api.binance.vision,https://api.binance.com,https://api1.binance.com').split(',').map((x) => x.trim()).filter(Boolean);
const AHEAD = 30, ARCH_MAX = 48 * H;

if (!KEY) { console.log('[x] RX_ADMIN_KEY が未設定のため何もしません'); process.exit(0); }

async function site(p, opt = {}) {
  const r = await fetch(SITE + p, { ...opt, headers: { 'User-Agent': 'signal-archive-x-posts/1.0', 'x-admin-key': KEY, ...(opt.headers || {}) }, signal: AbortSignal.timeout(60000) });
  if (!r.ok) { let b = ''; try { b = (await r.text()).slice(0, 160); } catch (_) {} throw new Error(p.split('?')[0] + ' HTTP ' + r.status + (b ? ' ' + b : '')); }   // v269: サイトの返事も出す
  return r;
}
async function klines(sym, interval, startTime, limit) {
  for (const base of BASES) {
    try { const r = await fetch(klinesUrl(base, sym, interval, startTime, limit), { signal: AbortSignal.timeout(15000) }); if (r.ok) return await r.json(); } catch (_) {}
  }
  return null;
}
// 行を入るだけ入れる(280を超える分は「+N more」にまとめる)
function fit(build, items, lang) {
  for (let n = items.length; n >= 0; n--) {
    const rest = items.length - n, t = build(items.slice(0, n), rest ? (lang === 'en' ? `+${rest} more` : `ほか${rest}件`) : null);
    if (xlen(t) <= 280) return t;
  }
  return build([], null);
}

const events = pickEvents(await (await site('/api/cal')).json());
const between = (a, b) => groups(events.filter((e) => e.ts >= a && e.ts < b));
const store = await (await site('/api/admin/posts')).json();
const byId = new Map((store.posts || []).map((p) => [p.id, p]));
// ---- 2026-12-05 再利用可能ダイレクト単独投稿（作業ブランチ oneoff/crash-direct-20261205 のみ） ----
if (process.env.GITHUB_REF_NAME === 'oneoff/crash-direct-20261205') {
  const cfgPath = path.join(process.cwd(), 'oneoff-out', 'current.json');
  if (!fs.existsSync(cfgPath)) throw new Error(`oneoff-crash-direct: ${cfgPath} が見つかりません`);
  const cfgText = fs.readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, '');
  const mojibake = /\uFFFD|ã€|(?:ã|Ã|æ|ç|è|å|ï|Â)[\u0080-\u00ff]|縺[ぁ-ん]|繧[ぁ-ん]/u;
  if (mojibake.test(cfgText)) throw new Error('oneoff-crash-direct: current.json に文字化けパターンがあります');
  const raw = JSON.parse(cfgText);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('oneoff-crash-direct: current.json は JSON オブジェクトである必要があります');
  if (Array.isArray(raw.thread)) {
    const id = typeof raw.id === 'string' ? raw.id.trim() : '';
    const lang = raw.lang;
    const replyTo = raw.replyTo == null ? '' : (typeof raw.replyTo === 'string' ? raw.replyTo.trim() : '');
    if (!id || id.length > 80) throw new Error(`oneoff-crash-direct: invalid id "${raw.id}"`);
    if (lang !== 'ja' && lang !== 'en') throw new Error(`oneoff-crash-direct: invalid lang "${lang}"`);
    if (raw.replyTo != null && !/^\d+$/.test(replyTo)) throw new Error('oneoff-crash-direct: replyTo must be a tweet ID');
    if (raw.thread.length < 2 || raw.thread.length > 10) throw new Error('oneoff-crash-direct: thread は2〜10件で指定してください');
    const oneoffDir = path.resolve(process.cwd(), 'oneoff-out');
    const upsert = raw.thread.map((item, i) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error(`oneoff-crash-direct: thread[${i}] はオブジェクトである必要があります`);
      const text = typeof item.text === 'string' ? item.text.replace(/\r\n/g, '\n') : '';
      if (!text.trim() || mojibake.test(text)) throw new Error(`oneoff-crash-direct: thread[${i}] が空または文字化けしています`);
      const img = item.imgFile == null ? '' : (typeof item.imgFile === 'string' ? item.imgFile.trim() : null);
      if (img === null) throw new Error(`oneoff-crash-direct: thread[${i}].imgFile は文字列または null である必要があります`);
      const imgFile = img ? img.replace(/^\.?\/*oneoff-out[\\/]/, '') : '';
      const imgPath = imgFile ? path.resolve(oneoffDir, imgFile) : null;
      if (imgPath && !imgPath.startsWith(oneoffDir + path.sep)) throw new Error(`oneoff-crash-direct: invalid imgFile "${img}"`);
      if (imgPath) {
        if (!fs.existsSync(imgPath)) throw new Error(`oneoff-crash-direct: 画像ファイルが見つかりません: ${imgPath}`);
        const png = fs.readFileSync(imgPath);
        if (png.length < 24 || png.slice(0, 8).toString('hex') !== '89504e470d0a1a0a' || png.readUInt32BE(16) !== 1200 || png.readUInt32BE(20) !== 675) throw new Error(`oneoff-crash-direct: PNG は1200x675である必要があります: ${imgPath}`);
      }
      const postId = i === 0 ? id : `${id}-${i + 1}`;
      const base = text.replace(/\bbitcoin:native\b/gi, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trimEnd();
      const withTags = i === 0 && !replyTo ? L.ensureBtcTags(text, lang) : text;
      const rawLen = L.xlen(base), postLen = L.xlen(withTags);
      if (rawLen > 280 || postLen > 280) throw new Error(`oneoff-crash-direct: thread[${i}] 文字数超過 raw=${rawLen}/280, withTags=${postLen}/280`);
      if (i === 0 && !withTags.startsWith(base)) throw new Error('oneoff-crash-direct: ensureBtcTags で親本文が削られました');
      const imgData = imgFile ? { kind: 'oneoff', file: imgFile } : null;
      return {
        at: NOW, id: postId, sr: 'crashdirect', man: 1, due: NOW, langs: [lang],
        ja: lang === 'ja' ? text : '', en: lang === 'en' ? text : '',
        h: hashStr(JSON.stringify([lang, text, imgFile])), img: imgData,
        ...(i === 0 && replyTo ? { parent: replyTo } : i > 0 ? { parent: i === 1 ? id : `${id}-${i}` } : {}),
      };
    });
    const res = await (await site('/api/admin/posts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ upsert, remove: [] }) })).json();
    console.log(`[x] oneoff-crash-direct スレッド下書きを保存: ${upsert.length}件 (${upsert.map((p) => p.id).join(', ')}, added=${res.added ?? '-'}, changed=${res.changed ?? '-'})`);
    process.exit(0);
  }
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id || id.length > 80) throw new Error(`oneoff-crash-direct: invalid id "${raw.id}" (1〜80文字必須)`);
  const lang = raw.lang;
  if (lang !== 'ja' && lang !== 'en') throw new Error(`oneoff-crash-direct: invalid lang "${lang}" ('ja' または 'en' 必須)`);
  const o = byId.get(id);
  if (o && o.done && o.done[lang]) {
    console.log(`[x] oneoff-crash-direct: 投稿済みなので作り直しません (${id}:${lang})`);
    process.exit(0);
  }
  const text = typeof raw.text === 'string' ? raw.text.replace(/\r\n/g, '\n') : '';
  if (!text.trim()) throw new Error('oneoff-crash-direct: text が空です');
  const rawImg = raw.imgFile == null ? '' : (typeof raw.imgFile === 'string' ? raw.imgFile.trim() : null);
  if (rawImg === null) throw new Error('oneoff-crash-direct: imgFile は文字列または null/空である必要があります');
  const imgFile = rawImg ? rawImg.replace(/^\.?\/*oneoff-out[\\/]/, '') : '';
  const oneoffDir = path.resolve(process.cwd(), 'oneoff-out');
  const imgPath = imgFile ? path.resolve(oneoffDir, imgFile) : null;
  if (imgPath && !imgPath.startsWith(oneoffDir + path.sep)) throw new Error(`oneoff-crash-direct: invalid imgFile "${raw.imgFile}"`);
  let poll = null;
  if (raw.poll != null) {
    if (typeof raw.poll !== 'object' || Array.isArray(raw.poll)) throw new Error('oneoff-crash-direct: poll はオブジェクトである必要があります');
    const options = Array.isArray(raw.poll.options) ? raw.poll.options.map((x) => (typeof x === 'string' ? x.trim() : '')) : [];
    if (options.length < 2 || options.length > 4 || options.some((x) => !x || [...x].length > 25)) {
      throw new Error('oneoff-crash-direct: poll.options は 2〜4 個の非空文字列（各25文字以内）である必要があります');
    }
    const duration = raw.poll.duration_minutes == null ? 720 : Number(raw.poll.duration_minutes);
    if (!Number.isInteger(duration) || duration < 5 || duration > 10080) {
      throw new Error(`oneoff-crash-direct: invalid poll.duration_minutes "${raw.poll.duration_minutes}" (5〜10080の整数)`);
    }
    poll = { options, duration_minutes: duration };
  }
  if (imgFile && poll) throw new Error('oneoff-crash-direct: imgFile と poll は同時に指定できません');
  if (imgPath) {
    if (!fs.existsSync(imgPath)) throw new Error(`oneoff-crash-direct: 画像ファイルが見つかりません: ${imgPath}`);
    const png = fs.readFileSync(imgPath);
    if (png.length < 24 || png.slice(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error(`oneoff-crash-direct: PNG ヘッダ不正: ${imgPath}`);
    const w = png.readUInt32BE(16), h = png.readUInt32BE(20);
    if (w !== 1200 || h !== 675) throw new Error(`oneoff-crash-direct: PNG サイズ不正 ${w}x${h} (1200x675 必須): ${imgPath}`);
  }
  const base = text.replace(/\bbitcoin:native\b/gi, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trimEnd();
  const withTags = L.ensureBtcTags(text, lang);
  const rawLen = L.xlen(base), taggedLen = L.xlen(withTags);
  if (rawLen > 280 || taggedLen > 280) {
    throw new Error(`oneoff-crash-direct: 文字数超過 raw=${rawLen}/280, withTags=${taggedLen}/280`);
  }
  if (!withTags.startsWith(base)) {
    throw new Error(`oneoff-crash-direct: ensureBtcTags で本文末尾が削られました (raw=${rawLen}/280, withTags=${taggedLen}/280)`);
  }
  const RESERVED_SR = new Set(['daily', 'sum', 'pre', 'arch', 'week', 'pat', 'spike', 'spkcmp', 'liq', 'vol', 'hack', 'fomc', 'fomcc', 'fomcres', 'onthisday', 'shockbn', 'shockcmp', 'midterm']);
  const srRaw = typeof raw.sr === 'string' && raw.sr.trim() ? raw.sr.trim() : 'crashdirect';
  if (RESERVED_SR.has(srRaw)) throw new Error(`oneoff-crash-direct: sr "${srRaw}" は自動投稿用予約名のため使えません`);
  const img = imgFile
    ? { kind: 'oneoff', file: imgFile }
    : poll
      ? { kind: 'x-poll', options: poll.options, duration_minutes: poll.duration_minutes }
      : null;
  const p = {
    at: NOW,
    id,
    sr: srRaw,
    man: 1,
    due: NOW,
    langs: [lang],
    ja: lang === 'ja' ? text : '',
    en: lang === 'en' ? text : '',
    h: hashStr(JSON.stringify([lang, text, imgFile, poll])),
    img,
  };
  const res = await (await site('/api/admin/posts', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ upsert: [p], remove: [] }),
  })).json();
  console.log(`[x] oneoff-crash-direct 下書きを保存: ${id}:${lang} (raw ${rawLen}/280, withTags ${taggedLen}/280, img=${imgFile || 'なし'}, poll=${poll ? poll.options.length + '択' : 'なし'}, added=${res.added ?? '-'}, changed=${res.changed ?? '-'})`);
  process.exit(0);
}
const out = [];
// 中身が保存と同じなら送らない(書き込みを減らす)。予約済みで upd に同じ中身が添えてある時も送らない
const DAILY_LINK = false;                                                   // v87: 朝の予定の投稿にURLを入れるか(いったん入れない。true で入る)
const SITE_RE = /\n(Full calendar & past BTC moves|予定と過去の値動き): \S+/g;
// v86: 予約済みの下書きは、URL の行が増えた/減っただけなら作り直さない(予約し直しを求めない)。予定そのものが変わった時だけ ⚠
const sameButLink = (o, p) => o && o.done && (o.done.en || o.done.ja) && o.en.replace(SITE_RE, '') + o.ja.replace(SITE_RE, '') === p.en.replace(SITE_RE, '') + p.ja.replace(SITE_RE, '');
const put = (p) => { const o = byId.get(p.id); if (o && (o.h === p.h || (o.upd && o.upd.h === p.h) || sameButLink(o, p))) return; out.push({ at: NOW, ...p }); };
const today = dayStart(NOW);
// v110: 前の形の画像の下書き(まだ投稿していないもの)は作り直す(発表後の値動き = 画像 v3 / 週間記録 = v3 より前)
const oldImg = (p) => p && !(p.done && (p.done.en || p.done.ja)) && ((p.sr === 'arch' && !(p.img && p.img.v >= 3)) || (p.sr === 'week' && !(p.img && p.img.v >= 3)));
const redo = [...byId.values()].filter(oldImg).map((p) => p.id);
for (const id of redo) { byId.delete(id); console.log('[x] 前の形の画像なので作り直します', id); }
// v104: 自動投稿になった日の「毎朝の予定」は、手で予約した時の「予約済み」の印を外して作り直す(X の予約は手で消してもらう)。
//   投稿時刻がまだ先のものだけ(X API で出したものは投稿時刻を過ぎているので触らない)
for (const o of byId.values()) {
  if (o.sr !== 'daily' || !L.isAuto(o) || !(o.due > NOW) || !(o.done && (o.done.en || o.done.ja))) continue;
  for (const lang of ['en', 'ja']) if (o.done[lang]) await site('/api/admin/posts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mark: { id: o.id, lang, v: false } }) });
  o.done = { en: 0, ja: 0 }; delete o.upd; o.h = '';                         // 下で必ず作り直す
  console.log('[x] 自動投稿に切り替え: 予約済みの印を外しました', o.id);
}

// ---- 1) 今日・今週の予定(30日先まで) ----
const dump = await (await site('/api/admin/rx-get')).json();
const recs = new Map();                                                     // 指標ごとの過去の記録(前回の値動き用)
for (const doc of Object.values(dump.shards || {})) for (const r of (doc && doc.ev) || []) {
  const a = r.r && r.r.BTC; if (!Array.isArray(a) || a[3] == null) continue;
  const l = recs.get(r.k) || []; l.push({ t: r.t, chg: a[3] }); recs.set(r.k, l);
}
const prevOf = (g) => {                                                     // 前回の発表から1時間のBTC変動(同時刻の発表は記録が一番新しいもの)
  let best = null;
  for (const e of g) if (e.l === 'macro') for (const r of recs.get((e.s || e.t) + '|' + e.c) || []) if (r.t < g[0].ts - H && (!best || r.t > best.t)) best = r;
  return best;
};
// v202: 5分足(KV の年ごとの控え)と「今の24時間に似た過去」。必要になった時に1回だけ読む・計算する
let PAT_S = null, NOW24 = null;
const getS = async () => PAT_S || (PAT_S = await loadBtc5m(NOW, site));
const REC_LIST = []; for (const doc of Object.values(dump.shards || {})) for (const r of (doc && doc.ev) || []) { const [s0, c0] = String(r.k || '').split('|'); if (r.t) REC_LIST.push({ t: r.t, s: s0, c: c0 }); }
async function now24() {
  if (NOW24 !== null) return NOW24;
  try { const S = await getS(), r = findSimilar(S, NOW, 24, { n: 288 }); if (r && r.top.length) { addContext(r, REC_LIST, null); r.kind = 'now'; NOW24 = r; console.log('[x] 今の24時間に似た過去:', r.top.map((m) => new Date(m.t0).toISOString()).join(' / ')); } else NOW24 = false; }
  catch (e) { console.log('[x] 今の24時間に似た過去: 作れませんでした', e.message); NOW24 = false; }
  return NOW24;
}
// 昨日の朝の計測(記録の kind: now)の答え合わせ: 計測から24時間後の実際の変化
async function yAnswer() {
  try { const lg = (await (await site('/api/admin/rx-one?name=pl')).json()) || {}, S = await getS();
    const y = (lg.ev || []).filter((x) => x.kind === 'now' && x.after && NOW - x.q.t1 > 24 * H && NOW - x.q.t1 < 34 * H).sort((a, b) => b.q.t1 - a.q.t1)[0]; if (!y) return null;
    const i = S.t.indexOf(Math.floor((y.q.t1 + 24 * H) / 300000) * 300000 - 300000); if (i < 0) return null;
    return { a24: Math.round((S.c[i] / y.q.p1 - 1) * 1e4) / 100, min: y.after.min, max: y.after.max };
  } catch (_) { return null; }
}
function dailyPost(day, vol = null, ext = null) {   // v195: vol = /api/vol(今日の分だけ。本文に1行・画像)。v202: ext = {pat(今の24時間に似た過去), ans(昨日の答え合わせ)}
  // v104: 英語(UTC)は「今日」= 投稿時刻〜UTC の 24:00、「今週」= UTC の翌日〜月曜 0:00(UTC)。日本語は日本時間の今日・今週のまま
  const utc = isoDay(day) >= AUTO_DAILY_FROM, eh = utc ? uhm : hm, ed = utc ? uDay : enDay;
  const due = day + DAILY_AT, J9 = 9 * H, split = isoDay(day) >= L.SPLIT_FROM, enDue = day + J9 + L.EN_DAILY_AT;   // v173: 英語は 11:30 UTC                                   // day = 日本時間の0時。+9時間 = 同じ日付の UTC 0時
  const win = (lang) => {
    const u = lang === 'en' && utc, dEnd = u ? day + J9 + DAY : day + DAY;   // 「今日」の終わり
    let wa = dEnd, wb = weekStart(day) + 7 * DAY + (u ? J9 : 0), next = false;
    if (wb - wa <= 0) { wb = wa + 7 * DAY; next = true; }                     // 日曜は来週を出す
    const tg = between(u && split ? enDue : due, dEnd);   // v173: 英語は英語の投稿時刻から
    return { tg, wk: between(wa, wb), next, prev: tg.map(prevOf) };
  };
  const WN = { en: win('en'), ja: win('ja') };
  const pv = (p, lang) => p ? (lang === 'en' ? ` (prev 1h: ${pctTxt(p.chg)})` : `(前回1h: ${pctTxt(p.chg)})`) : '';
  const T = { en: WN.en.tg.map((g, i) => eh(g[0].ts) + ' — ' + groupLine(g, 'en') + pv(WN.en.prev[i], 'en')), ja: WN.ja.tg.map((g, i) => hm(g[0].ts) + ' — ' + groupLine(g, 'ja') + pv(WN.ja.prev[i], 'ja')) };
  const W = { en: WN.en.wk.map((g) => `${ed(g[0].ts)} ${eh(g[0].ts)} — ` + groupLine(g, 'en')), ja: WN.ja.wk.map((g) => `${jaDay(g[0].ts)} ${hm(g[0].ts)} — ` + groupLine(g, 'ja')) };
  // v106: ユーザー指定の形(ブランド行・今日の予定を1件3行・次の予定1件)。英語 = UTC、日本語 = 日本時間
  const ME3 = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'], WJ = ['日', '月', '火', '水', '木', '金', '土'];
  const REG = { US: ['🇺🇸', '米国'], JP: ['🇯🇵', '日本'], EU: ['🇪🇺', 'ユーロ圏'] };
  const isCB = (g) => g.some((e) => /FOMC|日銀|ECB|政策金利|BoJ|BOJ|Fed\b|総裁|議長/.test((e.s || '') + ' ' + (e.se || '') + ' ' + (e.t || '')));
  const dEn = (t) => { const d = new Date(utc ? t : t + J9); return `${String(d.getUTCDate()).padStart(2, '0')} ${ME3[d.getUTCMonth()]} ${d.getUTCFullYear()}`; };
  const dJa = (t) => { const d = new Date(t + J9); return `${d.getUTCMonth() + 1}月${d.getUTCDate()}日（${WJ[d.getUTCDay()]}）`; };
  const nextOf = (lang) => { const end = lang === 'en' && utc ? day + J9 + DAY : day + DAY; return groups(events.filter((e) => e.ts >= end && e.ts < end + 14 * DAY))[0] || null; };
  const SG = (v) => (v > 0 ? '+' : v < 0 ? '−' : '±') + Math.abs(v).toFixed(2) + '%';
  const EX = { en: [], ja: [] };   // v202: 追加の行(入る分だけ。上から優先)
  if (vol) { EX.en.push(`📊 BTC volatility: ${vol.ratio}x normal`); EX.ja.push(`📊 BTCの値動き: 普段の${vol.ratio}倍`); }
  if (ext && ext.pat) { EX.en.push(`🔁 Last 24h most resembles ${L.patDateEn(ext.pat.top[0].t0)}`); EX.ja.push(`🔁 直近24時間に一番似ているのは ${L.patDateJa(ext.pat.top[0].t0)}`); }
  if (ext && ext.ans) { const a = ext.ans, inR = a.a24 >= a.min && a.a24 <= a.max; EX.en.push(`✅ Yesterday's check: ${SG(a.a24)} (${inR ? 'inside' : 'outside'} the similar range ${SG(a.min)} to ${SG(a.max)})`); EX.ja.push(`✅ 昨日の答え合わせ: 実際 ${SG(a.a24)}（似た過去の幅 ${SG(a.min)}〜${SG(a.max)} の${inR ? '中' : '外'}）`); }
  const text = (lang) => {
    const en = lang === 'en', tg = WN[lang].tg, nx = nextOf(lang);
    const ev = (g, cat) => {
      const cb = isCB(g), r = REG[g[0].c] || ['📅', ''];
      const name = en ? groupLine(g, 'en').toUpperCase() : groupLine(g, 'ja');
      const c = en ? (cb ? 'MONETARY POLICY' : 'MACRO DATA') : `${r[1]}・${cb ? '金融政策' : '経済指標'}`;
      return [`🔴 ${en ? eh(g[0].ts) : hm(g[0].ts)}`, `🟡 ${cb ? '🏦' : r[0]} ${name}`, ...(cat ? ['   ' + c] : [])];
    };
    const tag = '$BTC';   // v354: タグは $BTC だけ
    const mk = (tn, o) => {
      const rule = '━'.repeat(o.rule), rest = tg.length - tn;
      const body = tg.length ? tg.slice(0, tn).flatMap((g, i) => [...(i ? [''] : []), ...ev(g, o.cat)]) : [en ? 'No scheduled events' : '予定なし'];
      return [...(o.brand ? [en ? '🔹 CRYPTO SIGNAL ARCHIVE' : '🔹 暗号資産シグナル・アーカイブ', ''] : []),
        en ? `🟢 TODAY · ${dEn(utc && split ? enDue : due)} · ${utc ? 'UTC' : 'JST'}` : `🟢 本日 · ${dJa(due)} · 日本時間`, rule, '',
        ...body, ...(rest > 0 ? ['', en ? `+${rest} more` : `ほか${rest}件`] : []), '', rule,
        ...(o.ex ? EX[lang].slice(0, o.ex) : []),
        ...(nx ? ['', en ? `🟢 NEXT SIGNAL · ${dEn(nx[0].ts)} · ${eh(nx[0].ts)}` : `🟢 次の予定 · ${dJa(nx[0].ts)} · ${hm(nx[0].ts)}`, `🟡 ${isCB(nx) ? '🏦' : (REG[nx[0].c] || ['📅'])[0]} ${en ? groupLine(nx, 'en').toUpperCase() : groupLine(nx, 'ja')}`] : []),
        '', tag].join('\n');   // v354: 署名はやめた
    };
    const OPT = [{ cat: 1, rule: 10 }, { rule: 10 }, { rule: 6 }];   // v340: ブランド行はやめて、最後に署名
    for (let tn = tg.length; tn >= 0; tn--) for (let k = EX[lang].length; k >= 0; k--) for (const o of OPT) { const t = mk(tn, { ...o, ex: k }); if (xlen(t) <= 260) return t; }   // 優先: 指標 > 追加の行 > ブランド行・線の長さ   // v195/v202: 追加の行(📊🔁✅)は指標より後回し。260 = 番号の行の分をあける   // v195: 📊の行は指標より後回し
    return mk(0, OPT[OPT.length - 1]);
  };
  const en = text('en'), ja = text('ja');
  const lists = (w) => ({ today: w.tg.map((g, i) => ({ t: g[0].ts, en: groupLine(g, 'en'), ja: groupLine(g, 'ja'), pv: w.prev[i] ? w.prev[i].chg : null })), week: w.wk.map((g) => ({ t: g[0].ts, en: groupLine(g, 'en'), ja: groupLine(g, 'ja') })) });
  return { id: 'daily:' + isoDay(day), sr: 'daily', due, ...(split ? { dues: { ja: due, en: enDue } } : {}), en, ja, h: hashStr(en + ja + (split ? 'split' : '') + (vol ? 'v' + vol.end : '') + (ext && ext.pat ? 'p' + ext.pat.q.t1 : '')),
    img: { day, next: WN.ja.next, ...lists(WN.ja), ...(utc ? { utc: 1, enl: { next: WN.en.next, ...lists(WN.en) } } : {}), ...(vol ? { vol: { ratio: vol.ratio, now1: vol.now1, typ: vol.typ, px: vol.px, end: vol.end, range24: vol.range24, g24: vol.garch ? vol.garch['24h'] : null } } : {}), ...(ext && ext.pat ? { pat: L.patImg(ext.pat) } : {}), ...(vol || ext ? { ex: 1 } : {}) } };   // enl = 英語の画像用(UTC の区切り)
}
const BIGTS = new Set(L.bigGroups(events).map((x) => x.g[0].ts));   // v215
const drop = [...redo, ...[...byId.values()].filter((p) => (L.fomcOld(p) || ((p.sr === 'pre' || p.sr === 'arch') && BIGTS.has(+String(p.id).split(':')[1]))) && !(p.done && (p.done.en || p.done.ja))).map((p) => p.id)];   // v211: FOMC の古い形(予告・値動き)の下書きは消す                                                            // 作らない日の古い下書きは消す(済みの印が無いものだけ)
// v195: 今日の分は、投稿の3時間前から(まだどちらの言語も出していなければ)ボラティリティを1回だけ入れて作り直す
let VOLNOW = null;
try { const r = await fetch(SITE + '/api/vol', { headers: { 'User-Agent': 'signal-archive-x-posts/1.0' }, signal: AbortSignal.timeout(20000) }); const j = r.ok ? await r.json() : null; if (j && j.available && j.ratio != null && NOW - j.end < 3 * H) VOLNOW = j; } catch (_) {}
for (let i = 0; i <= AHEAD; i++) {
  const day = today + i * DAY, o0 = byId.get('daily:' + isoDay(day));
  const wantVol = i === 0 && NOW >= day + DAILY_AT - 3 * H && !(o0 && o0.img && (o0.img.vol || o0.img.ex)) && !(o0 && o0.done && (o0.done.en || o0.done.ja));
  const ext = null;   // v204: 🔁(似ている24時間)と✅の行は BTC実況に置き換え(x_post が投稿時に1行と画像を足す)
  const p = dailyPost(day, wantVol ? VOLNOW : null, ext && (ext.pat || ext.ans) ? ext : null);
  if (wantVol && VOLNOW) {
    put(p);
    if (ext && ext.pat) { try { await appendLog(site, ext.pat); } catch (_) {} }   // 朝の計測を記録に残す(翌朝に答え合わせ)
    continue;
  }
  if (p.due < NOW && byId.has(p.id)) continue;
  if (i === 0 && o0 && o0.img && (o0.img.vol || o0.img.ex)) continue;   // ボラティリティ入りで作った後は作り直さない                              // 投稿時刻を過ぎた分は作り直さない(今日の分が無ければ作る)
  // v204: 予定が無い日も作る(毎朝の BTC実況は必ず出す)   // v85: その日もその週の残りも予定が無い日は作らない(曜日に関係なく)
  put(p);
}

// ---- 2) 発表後の値動き(予備) ----
for (const g of L.autoGroups(events).filter((g) => NOW - g[0].ts >= ARCH_WAIT && NOW - g[0].ts < ARCH_MAX)) {   // v215: 大型指標は外す
  if (byId.has(archId(g))) continue;
  const mv = {};                                                             // v91: BTC・ETH・SOL・BNB の1時間後(BTCは必須)
  for (const [c, sym] of COINS) { const bars = await klines(sym, '5m', barsStart(g[0].ts), 25); mv[c] = bars && moves(bars, g[0].ts); }
  if (!mv.BTC) { console.log('[x] 価格が取れないので次回:', archId(g)); continue; }
  put(archPost(g, mv, SITE));
}

// ---- 2b) v181: 発表前の予告(v182: 主要指標の15分前。前回の同じ指標の「発表後の値動き」の画像を付ける) ----
{
  const soon = L.autoGroups(events).filter((g) => g[0].ts - NOW > 60000 && g[0].ts - NOW <= 3 * H);
  if (soon.length) {
    let corr = null; try { corr = await (await site('/api/admin/rx-one?name=cr')).json(); } catch (_) {}
    const archs = [...byId.values()].filter((p) => p.sr === 'arch' && p.img && p.img.v === 3 && p.img.coins && p.img.coins.BTC);
    const kOf = (p) => { const c = String(p.id).split(':')[2]; return c + '|' + (kindOf([{ s: p.img.ja, te: p.img.en, c }]).short[0] || p.img.en); };
    for (const g of soon) {
      const k = (g[0].c || g[0].l) + '|' + (kindOf(g).short[0] || groupLine(g, 'en'));
      const pa = archs.filter((p) => p.img.t < g[0].ts - H && kOf(p) === k).sort((a, b) => b.img.t - a.img.t)[0];
      const r = prevOf(g);
      const prev = pa ? { chg: pa.img.coins.BTC.c60, t: pa.img.t } : r ? { chg: r.chg, t: r.t } : null;
      const p = L.prePost(g, prev, corr && corr.w ? corr : null, pa ? pa.img : null, NOW);
      const o = byId.get(p.id); if (o && o.done && (o.done.en || o.done.ja)) continue;   // 出した後は作り直さない
      put(p); console.log('[x] 発表前の予告:', p.id, pa ? '(画像: ' + pa.id + ')' : '(画像なし)');
    }
  }
}

// ---- 2c) v202: 発表後の値動きに「発表後1時間の動きに一番似ている過去(全期間)」と「前回の同じ指標」を1行ずつ。まだ出していないものだけ ----
for (const o of [...byId.values()]) {
  if (o.sr !== 'arch' || (o.done && (o.done.en || o.done.ja)) || (o.img && o.img.pat1) || !(o.img && o.img.t) || NOW - o.img.t < 62 * 60000 || NOW - o.img.t > 4 * H) continue;
  try {
    const S = await getS(), t0 = Math.floor(o.img.t / 300000) * 300000, r = findSimilar(S, t0 + H, 1, { n: 12 });
    if (!r || !r.top.length) continue;
    const g = groups(events.filter((e) => Math.abs(e.ts - o.img.t) < 60000)), pv = g.length ? prevOf(g[0]) : null, SG = (v) => (v > 0 ? '+' : v < 0 ? '−' : '±') + Math.abs(v).toFixed(2) + '%';
    const add = (txt, lines) => { let t = txt; for (const l of lines) if (xlen(t + '\n' + l) <= 260) t += '\n' + l; return t; };
    const en = add(o.en, ['', ...(pv ? [`Last time: BTC ${SG(pv.chg)} in the first hour`] : []), `🔁 Closest past 1h move: ${L.patDateEn(r.top[0].t0)}`]);
    const ja = add(o.ja, ['', ...(pv ? [`前回の発表: 1時間で ${SG(pv.chg)}`] : []), `🔁 発表後1時間の動きに一番似ているのは ${L.patDateJa(r.top[0].t0)}`]);
    put({ ...o, en: en.replace(/\n\n$/, ''), ja: ja.replace(/\n\n$/, ''), img: { ...o.img, pat1: { t0: r.top[0].t0, d: r.top[0].d } }, h: hashStr(en + ja) });
    console.log('[x] 発表後の値動き: 似ている過去を足しました', o.id);
  } catch (e) { console.log('[x] 発表後の値動き: 似ている過去を足せませんでした', e.message); }
}

// ---- 2e) v208: FOMC の臨時予告(親子ポスト)。中身なしの下書きを2日前から置く(本文と画像は x_post が投稿時に作る) ----
for (const { g, k } of L.bigGroups(events)) { if (g[0].ts - NOW > 2 * DAY || NOW - g[0].ts > 3 * H) continue; for (const p of L.fomcDrafts(g[0].ts, k)) if (!byId.has(p.id)) { put(p); console.log('[x] 大型指標の下書き:', p.id); } }   // v215: FOMC・米CPI・米雇用統計・米PCE

// ---- 2d) v202: 夜のまとめ(日本語 22:00 JST・英語 23:30 UTC)。投稿の3時間前から作る ----
for (const [id, due] of L.sumDues(NOW)) {
  if (byId.has(id) || NOW < due - 3 * H || NOW > due + 2 * H) continue;
  try {
    const lang = id.startsWith('sum:en') ? 'en' : 'ja', S = await getS(), day = lang === 'en' ? Math.floor(NOW / DAY) * DAY : dayStart(NOW);
    let i0 = -1, hi = -Infinity, lo = Infinity; for (let i = S.t.length - 1; i >= 0 && S.t[i] >= day; i--) { i0 = i; hi = Math.max(hi, S.c[i]); lo = Math.min(lo, S.c[i]); }
    if (i0 < 0) continue;
    let vn = null, vol = null; try { const r = await fetch(SITE + '/api/vol', { signal: AbortSignal.timeout(20000) }); const j = r.ok ? await r.json() : null; if (j && j.available) { vn = j.ratio; vol = { ratio: j.ratio, now1: j.now1, typ: j.typ, px: j.px, end: j.end, range24: j.range24, g24: j.garch ? j.garch['24h'] : null }; } } catch (_) {}
    const dp = byId.get('daily:' + isoDay(dayStart(NOW))), vm = dp && dp.img && dp.img.vol ? dp.img.vol.ratio : null;
    const FLAG = { US: '🇺🇸', JP: '🇯🇵', EU: '🇪🇺' }, evs = [];
    for (const g of groups(events.filter((e) => e.l === 'macro' && e.ts >= day && e.ts < NOW - ARCH_WAIT))) {
      const a = byId.get(archId(g)), c60 = a && a.img && a.img.coins && a.img.coins.BTC ? a.img.coins.BTC.c60 : null;
      if (c60 != null) evs.push({ t: g[0].ts, name: L.headName(g, lang), flag: FLAG[g[0].c], c60 });
    }
    const spikes = [...byId.values()].filter((p) => p.sr === 'spike' && p.due >= day && p.due <= NOW).length, pt = null;   // v204: 🔁の行は BTC実況に置き換え
    const marks = evs.map((e) => ({ t: e.t, en: e.name, ja: e.name }));
    put(L.sumPost({ lang, day, p0: S.c[i0], p1: S.c[S.c.length - 1], hi, lo, vm, vn, ev: evs, spikes, pat: pt ? pt.top[0] : null, vol, marks }, id, due));
    console.log('[x] 夜のまとめ:', id);
  } catch (e) { console.log('[x] 夜のまとめ: 作れませんでした', e.message); }
}

// ---- 3) 週間記録(v92: 土曜 7時以降に作成 → 10:00 投稿。期間 = 前の土曜0時〜金曜24時 JST) ----
if (J(NOW).getUTCDay() === 6 && J(NOW).getUTCHours() >= 7) {
  const we = dayStart(NOW), ws = we - 7 * DAY, id = 'week:' + isoDay(ws);
  if (!byId.has(id)) {
    const coins = {}; let btc = null;
    for (const [c, sym] of COINS) {                                          // 日本時間の区切りなので1時間足で(始値 = 最初の足の始値、終値 = 最後の足の終値)
      const k = await klines(sym, '1h', ws, 168);
      if (k && k.length === 168 && +k[0][0] === ws && +k[167][0] === we - H) { coins[c] = { s: +k[0][1], e: +k[167][4], chg: pct(+k[0][1], +k[167][4]), spark: [+k[0][1], ...[23, 47, 71, 95, 119, 143, 167].map((i) => +k[i][4])] }; if (c === 'BTC') btc = [+k[0][1], ...k.map((x) => +x[4])]; }   // v109: BTC の1時間足(画像の線)
    }
    if (coins.BTC) {
      // v93: その週の重要度「高」の指標を全部。並び = 主要指標(決まった順) → 残りは過去の BTC +1h の変動幅(絶対値)の平均が大きい順
      const ORDER = [/^FOMC$/, /^日銀$/, /^ECB$/, /CPI/, /雇用統計/, /PCE/];
      const rank = (g) => { const i = ORDER.findIndex((re) => g.some((e) => MAJOR(e) && re.test(e.s || ''))); return i < 0 ? 99 : i; };
      const avgAbs = (g) => Math.max(0, ...g.map((e) => { const l = recs.get((e.s || e.t) + '|' + e.c) || []; return l.length ? l.reduce((a, r) => a + Math.abs(r.chg), 0) / l.length : 0; }));
      const ev = [];
      for (const g of groups(events.filter((e) => e.l === 'macro' && e.ts >= ws && e.ts < we))) {
        const p = byId.get(archId(g)); let btc = p && p.img && p.img.coins && p.img.coins.BTC ? p.img.coins.BTC.c60 : p && p.img && p.img.chg != null ? p.img.chg : null;
        if (btc == null) { const bars = await klines('BTCUSDT', '5m', barsStart(g[0].ts), 25); const m = bars && moves(bars, g[0].ts); btc = m ? m.c60 : null; }
        const k = kindOf(g), e0 = g[0];
        ev.push({ t: e0.ts, icon: k.icon, sen: k.short[0] || (e0.se || e0.te || e0.s), sja: k.short[1] || (e0.s || e0.t), en: groupLine(g, 'en'), ja: groupLine(g, 'ja'), btc, r: rank(g), a: avgAbs(g), major: g.some(MAJOR) });
      }
      ev.sort((x, y) => x.r - y.r || y.a - x.a || x.t - y.t);
      const wp = weekPost({ ws, we, coins, ev, btc }, SITE);
      try {   // v202: 今週の答え合わせ(似ている過去の記録のうち、今週に24時間がたったもの)
        const lg = (await (await site('/api/admin/rx-one?name=pl')).json()) || {}, d = (lg.ev || []).filter((x) => x.a24 != null && x.after && x.q.t1 >= ws - DAY && x.q.t1 < we);
        if (d.length) { const k = d.filter((x) => x.a24 >= x.after.min && x.a24 <= x.after.max).length;
          const le = `✅ This week's check: ${k} of ${d.length} stayed inside the similar range`, lj = `✅ 今週の答え合わせ: ${d.length}回中${k}回が似た過去の幅の中`;
          if (xlen(wp.en + '\n' + le) <= 260) wp.en += '\n' + le; if (xlen(wp.ja + '\n' + lj) <= 260) wp.ja += '\n' + lj; wp.h = hashStr(wp.en + wp.ja); }
      } catch (_) {}
      put(wp);
    } else console.log('[x] 週間記録: 1時間足が揃わないので次回');
  }
}

// ---- 4) S&P500 との相関(サイトに常時表示)と急変動の投稿(v95) ----
// 相関: 前回から6時間以上たっていたら計算し直す(RX runner の1日3回で更新される)。急変動の投稿を作る時は必ず最新で計算する。
// 急変動: Worker が5分ごとに見張り、BTC が直近60分で ±3% 以上なら記録(x:spk)して「X post」を起こす。ここで下書きを作り、x_post.mjs がすぐ投稿する。
const PAC = 'https://api.pacifica.fi/api/v1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// v373: AI・マスク関連用。途中の区間(上場前など)で断られても飛ばして続ける。全部だめなら投げる
async function pacSoft(sym, iv, start, end) {   // v375: まず一番新しい区間で試し、だめならすぐ諦める(取れない銘柄で問い合わせを使い切らない)。断られたら 1.5→3→6秒待つ
  const step = iv === '1h' ? H : 5 * 60000, rows = new Map(), spans = []; for (let a = start; a < end; a += 200 * step) spans.push([a, Math.min(end, a + 200 * step)]); spans.reverse();
  for (let q = 0; q < spans.length; q++) { const [a, b] = spans[q]; let j = null;
    for (let k = 0; k < (q ? 3 : 4) && !j; k++) { if (k) await sleep(1500 * 2 ** (k - 1)); try { const r = await fetch(`${PAC}/kline?symbol=${sym}&interval=${iv}&start_time=${a}&end_time=${b}`, { headers: { 'User-Agent': 'signal-archive-x-posts/1.0' }, signal: AbortSignal.timeout(15000) }); if (r.ok) j = await r.json(); } catch (_) {} }
    await sleep(500); if (!j) { if (!q) throw new Error(`Pacifica ${sym} ${iv} が取れません`); continue; }
    const xs = Array.isArray(j) ? j : j.data || []; if (!q && !xs.length) throw new Error(`Pacifica ${sym} ${iv} の足がまだありません`); for (const x of xs) rows.set(+x.t, [+x.t, +x.o, +x.h, +x.l, +x.c]); }
  return [...rows.values()].sort((x, y) => x[0] - y[0]);
}
let PAC_SYMS = null;   // v373: 取れない銘柄があった時だけ、Pacifica の銘柄一覧(/info)を1回取ってログに出す
async function pacSymbols() { if (PAC_SYMS) return PAC_SYMS; try { const r = await fetch(`${PAC}/info`, { headers: { 'User-Agent': 'signal-archive-x-posts/1.0' }, signal: AbortSignal.timeout(15000) }); const j = r.ok ? await r.json() : null; const a = Array.isArray(j) ? j : (j && (j.data || j.markets)) || []; PAC_SYMS = a.map((x) => x.symbol || x.name || x).filter((x) => typeof x === 'string'); } catch (_) { PAC_SYMS = []; } return PAC_SYMS; }
async function pac(sym, iv, start, end) {                                     // Pacifica の足(1回200本ずつ)。[開始ms, 始, 高, 安, 終]
  const step = iv === '1h' ? H : 5 * 60000, rows = new Map();
  for (let a = start; a < end; a += 200 * step) {
    const b = Math.min(end, a + 200 * step); let j = null;
    for (let k = 0; k < 4 && !j; k++) {   // v148: 断られたら 1.5 → 3 → 6秒待って取り直す。1回ごとに少し間をあける
      if (k) await sleep(1500 * 2 ** (k - 1));
      try { const r = await fetch(`${PAC}/kline?symbol=${sym}&interval=${iv}&start_time=${a}&end_time=${b}`, { headers: { 'User-Agent': 'signal-archive-x-posts/1.0' }, signal: AbortSignal.timeout(15000) }); if (r.ok) j = await r.json(); } catch (_) {}
    }
    await sleep(250);
    if (!j) throw new Error(`Pacifica ${sym} ${iv} が取れません`);
    for (const x of (Array.isArray(j) ? j : j.data || [])) rows.set(+x.t, [+x.t, +x.o, +x.h, +x.l, +x.c]);
  }
  return [...rows.values()].sort((x, y) => x[0] - y[0]);
}
const SYM5 = ['SP500', ...COINS.map(([c]) => c)];
// v259: Pacifica で暗号資産の足が取れない時は Binance の1時間足で代わりに取る(S&P500 は Pacifica だけ)
async function bnc1h(pair, start, end) { const rows = []; for (let a = start; a < end; a += 1000 * H) { let j = null; for (const h of ['https://data-api.binance.vision', 'https://api.binance.com']) { try { const r = await fetch(`${h}/api/v3/klines?symbol=${pair}&interval=1h&startTime=${a}&endTime=${Math.min(end, a + 1000 * H)}&limit=1000`, { signal: AbortSignal.timeout(20000) }); if (r.ok) { j = await r.json(); break; } } catch (_) {} } if (!j) throw new Error('Binance ' + pair + ' 1h が取れません'); for (const x of j) rows.push([+x[0], +x[1], +x[2], +x[3], +x[4]]); } return rows; }
async function coin1h(c, start, end) { try { return await pac(c, '1h', start, end); } catch (e) { const pr = (L.COINS.find(([x]) => x === c) || [])[1]; if (!pr) throw e; console.log('[x] ' + e.message + ' → Binance で代わりに取得'); return await bnc1h(pr, start, end); } }
async function corrNow() {
  const B = {}; for (const s of SYM5) B[s] = s === 'SP500' ? await pac(s, '1h', NOW - (Math.max(...L.CORR_DAYS) + 2) * DAY, NOW) : await coin1h(s, NOW - (Math.max(...L.CORR_DAYS) + 2) * DAY, NOW);
  try { B.CL = await pac('CL', '1h', NOW - (Math.max(...L.CORR_DAYS) + 2) * DAY, NOW); } catch (e) { console.log('[x] 原油(CL)が取れません:', e.message); }   // v180
  return L.corrCalc(B, NOW);
}
try {
  const spk = await (await site('/api/admin/rx-one?name=xk')).json();
  const pend = (spk.ev || []).filter((x) => NOW - x.t < L.SPIKE_WINDOW && !byId.has(x.id));
  let corr = await (await site('/api/admin/rx-one?name=cr')).json();
  if (pend.length || !corr.at || NOW - corr.at > 6 * H) {
    const c = await corrNow();
    if (c) { corr = c; await site('/api/admin/rx-put?name=cr', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify(c) }); console.log('[x] S&P500 相関を更新:', JSON.stringify(c.w)); }
  }
  let liqH = null;   // v187
  for (const ev of pend) {
    // v148: 線を描く BTC と S&P500 だけ長く取る。ETH・SOL・BNB は始まりと終わりの前後だけ(取得の回数を減らす)。BTC 以外は取れなくても続ける
    const W = ev.win || 1, end = Math.min(NOW, ev.t + 15 * 60000), from = ev.t - (W > 6 ? 49 : W > 1 ? 13 : 7) * H, B = {};
    const validateBtcBars = (rows) => {
      const base = ev.from ? Math.floor(ev.from / (5 * 60000)) * (5 * 60000) : Math.floor((ev.t - W * H) / (5 * 60000)) * (5 * 60000);
      if (!Array.isArray(rows) || !rows.some((x) => Math.abs(x[0] - base) <= 5 * 60000) || !rows.some((x) => x[0] >= ev.t - 15 * 60000 && x[0] <= end + 5 * 60000)) throw new Error('BTC 5分足の対象時間が揃いません');
      return rows;
    };
    const btcBars = await withFallback(
      async () => validateBtcBars(await pac('BTC', '5m', from, end)),
      async () => {
        const limit = Math.min(1000, Math.ceil((end - from) / (5 * 60000)) + 2);
        const rows = await klines('BTCUSDT', '5m', from, limit);
        return validateBtcBars(Array.isArray(rows) ? rows.filter((x) => +x[0] <= end).map((x) => [+x[0], +x[1], +x[2], +x[3], +x[4]]) : []);
      }
    );
    if (!btcBars.rows.length) { console.log('[x] 急変動: Pacifica と Binance のBTC 5分足が取れないので投稿しません', ev.id, btcBars.error || 'no rows'); continue; }
    B.BTC = btcBars.rows;
    if (btcBars.source === 'fallback') console.log('[x] 急変動: Pacifica失敗 → Binance BTC 5分足で続行', ev.id);
    try { B.SP500 = await pac('SP500', '5m', from, end); } catch (e) { console.log('[x] 急変動:', e.message, '(S&P500 なしで続けます)'); B.SP500 = []; }
    for (const [c] of COINS) if (c !== 'BTC') {
      try { const s0 = ev.t - W * H; B[c] = [...await pac(c, '5m', s0 - 40 * 60000, s0 + 20 * 60000), ...await pac(c, '5m', ev.t - 40 * 60000, end)]; }
      catch (e) { console.log('[x] 急変動:', e.message, `(${c} なしで続けます)`); B[c] = []; }
    }
    const mv = L.spikeMoves(B, ev.t, NOW, ev.win || 1, ev.from ? { from: ev.from, th: L.SPIKE_DAY } : ev.man ? { th: 0.01 } : {});   // v275: man = /posts.html の「急変動を今出す」(しきい値なし・その時の%で出す)   // v199: その日の高値・安値からの判定は、その時刻から
    if (!mv) { console.log('[x] 急変動: Pacifica の5分足では BTC が ±3% に届かないので出しません', ev.id, JSON.stringify(ev.hit)); continue; }
    // v98: URL を付けるのは直近30日で SPIKE_LINK_MAX 回まで(URL付きは1本 $0.20)
    const linked = [...byId.values(), ...out].filter((p) => p.sr === 'spike' && p.img && p.img.link && NOW - (p.due || 0) < 30 * DAY).length;
    const link = linked < L.SPIKE_LINK_MAX ? SITE : null;
    if (!link) console.log(`[x] 急変動: 直近30日の URL付きが ${linked} 回に達したので URL なしで出します`);
    // v187: その時間の清算(4銘柄・1時間足の合計)と、直前14日の1時間あたり中央値との倍率。取れなければ返信なし
    let liq = null;
    try {
      if (!liqH) { liqH = {}; for (const [c] of COINS) { const r = await fetch(SITE + '/api/liq?sym=' + c + '&step=3600', { headers: { 'User-Agent': 'signal-archive-x-posts/1.0' }, signal: AbortSignal.timeout(30000) }); if (!r.ok) throw new Error('/api/liq ' + c + ' HTTP ' + r.status); liqH[c] = liqHourMap((await r.json()).buckets); } }
      const h0 = Math.floor(mv.t0 / H) * H, hs = []; for (let t = h0; t < mv.t1; t += H) hs.push(t);
      let l = 0, s = 0, got = 0; for (const t of hs) for (const [c] of COINS) { const b = liqH[c].get(t); if (b) { l += b[1]; s += b[2]; got++; } }
      if (got && l + s > 0) {
        const tot = []; for (let i = 1; i <= 14 * 24; i++) { let x = 0; for (const [c] of COINS) { const b = liqH[c].get(h0 - i * H); if (b) x += b[1] + b[2]; } tot.push(x); }
        const md = medOf(tot); liq = { l, s, mult: md > 0 ? Math.round((l + s) / (md * hs.length) * 10) / 10 : null };
      }
    } catch (e) { console.log('[x] 急変動: 清算が取れないので返信なし', e.message); }
    put(L.spikePost({ ...mv, id: ev.id, due: ev.t }, corr && corr.w ? corr : null, link, liq));
    if (liq) put(L.spikeLiqPost({ ...mv, id: ev.id, due: ev.t }, liq));
    // v196: 似ている過去の値動き(2017年以降の5分足・DTW)。親への返信 + サイトのカード(pat:v1)。6時間までの急変動だけ
    if (mv.t1 - mv.t0 <= 12 * H && !byId.has(ev.id + ':pat')) {
      try {
        const res = findSimilar(await getS(), mv.t1, mv.win, { n: Math.round((mv.t1 - mv.t0) / 300000) });
        if (res && res.top.length) {
          addContext(res, await recsFrom(site), await liqFrom(SITE));
          await site('/api/admin/rx-put?name=pt', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify(res) });
          await appendLog(site, res);   // v201
          const pp = L.patPost(res, ev.id); pp.due = ev.t; put(pp);
          console.log('[x] 似ている過去:', res.top.map((m) => new Date(m.t0).toISOString()).join(' / '));
        }
      } catch (e) { console.log('[x] 似ている過去: 作れませんでした', e.message); }
    }
  }
} catch (e) { console.log('[x] S&P500 相関・急変動でエラー(ほかの下書きは続けます):', e.message); }


// ---- 4b) v192: BTC ボラティリティ・モニター(トップのカード用に保存 vol:v1 + 普段の2倍以上で X に1本/24時間) ----
try {
  let vol = {}; try { vol = (await (await site('/api/admin/rx-one?name=vl')).json()) || {}; } catch (_) {}
  if (!vol.at || NOW - vol.at > 50 * 60000) {
    const B = await pac('BTC', '1h', NOW - (L.VOL_DAYS + 3) * DAY, NOW), v = L.volStats(B, NOW);
    try { const k = await fillLog(site, B, NOW); if (k) console.log('[x] 似ている過去の記録: 答え合わせ', k, '件'); } catch (_) {}   // v201
    if (v) {
      const closed = B.filter((b) => b[0] + H <= NOW).slice(-24 * L.VOL_DAYS).map((b) => [b[0] / 1000, b[1], b[2], b[3], b[4]]);
      const g = estimateGarch(closed, NOW, { step: 3600, stale: 2 * 3600, h: { 1: '1h', 6: '6h', 24: '24h' } });
      // 答え合わせ: 1日1回、その時点の「24時間先の見積もり(±1σ)」を控え、24時間後に実際の変化と比べる
      const cm = new Map(B.map((b) => [b[0], b[4]])), hist = (vol.hist || []).slice(-60);
      if (g.available && !hist.some((x) => x.t > v.end - 20 * H)) hist.push({ t: v.end, p0: cm.get(v.end - H), f: Math.round(g.sigma_pct['24h'] * 100) / 100 });
      for (const x of hist) if (x.r == null && x.p0) { const p1 = cm.get(x.t + 23 * H); if (p1) x.r = Math.round(Math.abs(Math.log(p1 / x.p0)) * 1e4) / 100; }
      const done = hist.filter((x) => x.r != null);
      // 次の主要指標と、その指標の過去の「発表から1時間のBTC」の平均(絶対値)
      const ng = groups(events.filter((e) => MAJOR(e) && e.ts > NOW && e.ts - NOW < 7 * DAY))[0];
      let next = null;
      if (ng) { const a = []; for (const e of ng) for (const r of recs.get((e.s || e.t) + '|' + e.c) || []) a.push(Math.abs(r.chg)); next = { ts: ng[0].ts, c: ng[0].c, en: L.headName(ng, 'en'), ja: L.headName(ng, 'ja'), avg: a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length * 100) / 100 : null, n: a.length }; }
      vol = { ...v, garch: g.available ? g.sigma_pct : null, garchWhy: g.available ? null : g.reason, hist, acc: { n: done.length, hit: done.filter((x) => x.r <= x.f).length }, next };
      await site('/api/admin/rx-put?name=vl', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify(vol) });
      console.log('[x] ボラティリティ: 普段の', v.ratio, '倍 / GARCH', g.available ? JSON.stringify(g.sigma_pct) : g.reason);
      if (v.ratio != null && v.ratio >= L.VOL_ALERT && ![...byId.values(), ...out].some((p) => p.sr === 'vol' && NOW - (p.due || 0) < DAY)) { { const dp = byId.get('daily:' + isoDay(dayStart(NOW))); put(L.volPost({ ...v, vm: dp && dp.img && dp.img.vol ? dp.img.vol.ratio : null })); } console.log('[x] ボラティリティの投稿を作りました'); }
    }
  }
} catch (e) { console.log('[x] ボラティリティでエラー(ほかの下書きは続けます):', e.message); }

// ---- 4b2) v217: 急変動の「過去の急変動との比較」(別の投稿)。直近6時間の急変動ごとに1本 ----
for (const sp of [...byId.values(), ...out].filter((p) => p.sr === 'spike' && p.img && p.img.t1 && NOW - (p.due || 0) < 12 * H)) {   // v219: 12時間以内の急変動
  const id = 'spkcmp:' + sp.id; if (byId.has(id) || out.some((p) => p.id === id)) continue;
  continue;   /* v330: 自動で出さなくなったので作らない(本文は投稿時にしか作れず、コピペにできないため) */
}

// ---- 4b3) v221: 大型ハッキング(HACKS の cur)。発生から12時間以内に1本 ----
// v237: Binance流出「資金の現況」。毎時の追跡のまとめが前回の投稿から変わった時だけ(凍結・保有ETH・BTC・ETHの売り)、1日3本まで自動投稿の下書きを作る
try {
  const tr = async (c) => { try { const r = await fetch(SITE + '/api/track?case=' + c, { signal: AbortSignal.timeout(20000) }); return r.ok ? await r.json() : null; } catch (_) { return null; } };
  const snap = L.bnSnapshot(await tr(L.BN.case), await tr(L.BN.case + 'btc'));
  if (snap) {
    const mine = [...byId.values()].filter((p) => p.sr === 'bnstatus' && p.img && p.img.bn).sort((a, b) => b.img.bn.asof - a.img.bn.asof);
    const prev = mine[0] && mine[0].img.bn, day = L.isoDay(NOW), today = mine.filter((p) => L.isoDay(p.due || 0) === day).length;
    // v239: 定期投稿。前回の投稿から決まった間隔(2時間/4時間)が過ぎたら、変化が無くても出す。変化があれば見出しに出す
    const lastDue = mine.length ? Math.max(...mine.map((p) => p.due || 0)) : 0, gap = L.BN.every(NOW);
    // v242: 盛り上がりが落ち着いたので、動きがあった時だけ(凍結・保有ETH・BTC・ETHの売り)。間隔は最短2時間、1日3本まで
    const c = prev && prev.asof >= snap.asof ? null : (NOW - lastDue >= gap - 10 * 60000 && today < L.BN.maxPerDay && NOW < L.BN.until ? L.bnChange(snap, prev) : null);
    // v242: 区切りの投稿を1回だけ、すぐに出す(間隔・上限を見ない)。そのあとは動きがあった時だけ
    const closed = mine.some((p) => p.img && p.img.ch && p.img.ch.kind === 'close');
    if (!closed) { const [d, r] = L.bnDraft(snap, { kind: 'close' }, NOW, prev); put(d); put(r); console.log('[x] Binance流出の現況: 区切りの投稿', d.id); }
    else if (c) { const [d, r] = L.bnDraft(snap, c, NOW, prev); if (!byId.has(d.id)) { put(d); put(r); console.log('[x] Binance流出の現況の下書き(＋返信の詳細):', d.id, L.bnHead(snap, c, 'ja')); } }
    else console.log('[x] Binance流出の現況: 次の投稿まで', Math.round((lastDue + gap - NOW) / 60000), '分');
  }
} catch (e) { console.log('[x] Binance流出の現況: 失敗', e.message); }
// v243→v245: ショック比較。空いている時間を埋める投稿(2日おき)と、回復・最安・急変動の直後のきっかけ投稿
try {
  const kl = async (a, b) => { for (const h of ['https://data-api.binance.vision', 'https://api.binance.com']) { try { const r = await fetch(`${h}/api/v3/klines?symbol=BTCUSDT&interval=1d&startTime=${a}&endTime=${b}&limit=1000`, { signal: AbortSignal.timeout(20000) }); if (r.ok) return await r.json(); } catch (_) {} } return null; };
  const ev = {}; for (const e of L.SHOCK.ev) { const t0 = Date.parse(e.d0 + 'T00:00:00Z'), rows = await kl(t0 - 16 * 864e5, Math.min(NOW, t0 + (L.SHOCK.post + 1) * 864e5)); const s = rows && L.shockSeries(e, rows, NOW); if (!s) throw new Error('日足が取れない ' + e.id); ev[e.id] = s; }
  const cur = ev[L.SHOCK.cur], n = cur.days[cur.days.length - 1][0], sd = { ev, n };
  try { await site('/api/admin/rx-put?name=sk', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ at: NOW, ...sd }) }); } catch (_) {}   // v255: サイトの /shock.html 用
  // v245: 空き枠を埋める投稿＋ビューが見込める時のきっかけ(回復・発生後の最安・急変動の直後)
  const G = L.SHOCKGAP, all = [...byId.values(), ...out], mine = all.filter((p) => (p.sr === 'shockbn' || p.sr === 'shockcmp') && p.why).sort((x, y) => (y.due || 0) - (x.due || 0));
  const last = mine[0], lastT = last ? last.due : 0, today = mine.filter((p) => L.isoDay(p.due || 0) === L.isoDay(NOW) && !/^f\d+$/.test(p.why || '')).length, put1 = (kind, why) => { const d = L.shockDraft(sd, NOW, kind, why); if (!byId.has(d.id) && !out.some((p) => p.id === d.id)) { put(d); console.log('[x] ショック比較の下書き:', d.id); return true; } console.log('[x] ショック比較: 同じ下書きがもうある', d.id); return false; };   // v258: 黙って何もしないのをやめる
  const after = cur.days.filter((q) => q[0] >= 0), low = Math.min(...after.map((q) => q[1])), lowPosted = Math.min(0, ...mine.map((p) => { const c = p.img && p.img.shock && p.img.shock.ev[L.SHOCK.cur]; return c ? Math.min(...c.days.filter((q) => q[0] >= 0).map((q) => q[1])) : 0; }));
  const spikeNow = all.some((p) => p.sr === 'spike' && NOW - (p.due || 0) >= 0 && NOW - (p.due || 0) < 3 * H);
  const trig = cur.recover != null && !mine.some((p) => p.why === 'recover') ? 'recover' : (after.length && after[after.length - 1][1] === low && low <= lowPosted - 3 ? 'low' : (spikeNow ? 'spike' : null));
  const lsDay = Math.floor((NOW + 9 * H) / DAY) * DAY - 9 * H, lsAt = lsDay + L.LIQSHOCK.at, lsOn = (lsDay - Date.UTC(+L.LIQSHOCK.anchor.slice(0, 4), +L.LIQSHOCK.anchor.slice(5, 7) - 1, +L.LIQSHOCK.anchor.slice(8, 10))) / DAY <= L.LIQSHOCK.end && !all.some((p) => p.sr === 'liqshock' && p.img && p.img.ls && p.img.ls.now && p.img.ls.now.rec != null && p.id !== 'liqshock:' + L.isoDay(NOW));
  const lsMile = (L.LIQSHOCK.mile || []).includes(Math.round((lsDay - Date.UTC(+L.LIQSHOCK.anchor.slice(0, 4), +L.LIQSHOCK.anchor.slice(5, 7) - 1, +L.LIQSHOCK.anchor.slice(8, 10))) / DAY));
  const lsBusy = lsOn && lsMile && Math.abs(NOW - lsAt) < L.LIQSHOCK.gap;   // v316: 節目の日だけ空ける   // v300: 大量清算の後のBTC(18:30)の前後2時間はショック比較を出さない(下書きができる前から)
  const h = L.J(NOW).getUTCHours(), busy = all.some((p) => { if (!L.isAuto(p) || p.sr === 'shockbn' || p.sr === 'shockcmp') return false; const d = p.due || 0; return L.SHOCKFIXED.has(p.sr) ? Math.abs(d - NOW) < G.fixed : d > NOW - G.before && d < NOW + G.after; }) || lsBusy;   // v251 / v300
  const next = 'shockbn';   // v328: ショック後のBTC(shockcmp)は止めた。Binance 2019 vs 2026 だけ
  const force = null;   // v330: 「ショック比較を今出す」(ボタンから自動投稿)は廃止
  const fwhy = force && force.at && NOW - force.at < 3 * H && force.at > lastT ? 'f' + Math.floor(force.at / 60000) : null;
  if (true) console.log('[x] ショック比較: 自動は止めた(v357)。下書きも作らない', n + '日目');
  else if (fwhy && n >= 1 && !mine.some((p) => p.why === fwhy)) put1(force.kind === 'shockbn' || force.kind === 'shockcmp' ? force.kind : next, fwhy);   // v254: ボタンで選んだほう
  else if (n < 1 || n > (L.SHOCK.autoEnd || L.SHOCK.post)) console.log('[x] ショック比較: 期間外', n);   // v329: 自動は30日目まで
  else if (!mine.length) put1('shockbn', 'first');   // v249: v243 の古い下書き(why なし・出していない)は数えない   // v248: 最初の1本はすぐ出す(空き枠を待たない)
  else if (L.SHOCK.mile && !L.SHOCK.mile.includes(n)) console.log('[x] ショック比較: 節目の日ではないので出さない(急変動・最安・回復のきっかけでも)', n + '日目');   // v353: 22日目に急落のきっかけで出てしまったので、節目の日以外は何があっても出さない
  else if (trig && !lsBusy && NOW - lastT >= G.trigGap && today < G.perDay) put1('shockbn', trig);
  else if (!busy && h >= G.from && h < G.to && NOW - lastT >= G.every && today < (L.SHOCK.mile ? 1 : G.slotPerDay)) put1(next, 'slot' + h);   // v258: 時刻を付けて、同じ日・同じ種類の2本目もぶつからない
  else if (today === 0 && h === G.last && NOW - lastT >= G.every) put1(next, 'slot' + h);   // v251: 22時台まで1本も出ていなければ、空きを待たずに出す(1日最低1本)
  else console.log('[x] ショック比較: 今回は出さない', { n, trig, busy, h, sinceH: Math.round((NOW - lastT) / 36e5) });
} catch (e) { console.log('[x] ショック比較: 失敗', e.message); }
// v246: v243 の親子の下書き(shock:…:dN と shock:…:dN:r)は投稿済みの印を付けて出さない
for (const o of byId.values()) if (/^shock:[a-z0-9]+:d\d+(:rec)?(:r)?$/.test(o.id) && !(o.done && o.done.ja && o.done.en)) {
  for (const lang of ['ja', 'en']) if (!(o.done && o.done[lang])) await site('/api/admin/posts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mark: { id: o.id, lang, v: true } }) });
  console.log('[x] v243 の親子のショック比較の下書きを投稿済みに:', o.id);
}
// v227: 古い資金の追跡の下書き(台帳の自動下書き・比較の v1)は投稿済みの印を付けて、新しいものと見分ける
for (const o of byId.values()) if ((o.sr === 'chain' || ['chaincmp:binance2026:v1', 'chaincmp:binance2026:v2', 'chainflow:binance2026:v1'].includes(o.id)) && !(o.done && o.done.ja && o.done.en)) {
  for (const lang of ['ja', 'en']) if (!(o.done && o.done[lang])) await site('/api/admin/posts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mark: { id: o.id, lang, v: true } }) });
  console.log('[x] 古い資金の追跡の下書きを投稿済みに:', o.id);
}
for (const d of [L.chaincmpDraft(NOW), L.chainflowDraft(NOW)]) { if (!byId.has(d.id)) { put(d); console.log('[x] 流出の追跡(手で投稿)の下書き:', d.id); } }   // v226・v227
for (const ev of HACKS.filter((h) => h.cur && NOW - h.t >= 0 && NOW - h.t < 12 * H)) { const id = 'hack:' + ev.id; if (!byId.has(id)) { put(L.hackDraft(ev, NOW)); console.log('[x] 大型ハッキングの下書き:', id); } }

// ---- 4c) v202: サイトの「似ている過去の値動き」カードを今の24時間で更新(直近6時間に急変動の計測が無い時) ----
try {
  let cur = {}; try { cur = (await (await site('/api/admin/rx-one?name=pt')).json()) || {}; } catch (_) {}
  const fresh = cur.q && cur.kind !== 'now' && NOW - (cur.at || 0) < 6 * H;
  if (!fresh && (!cur.at || cur.kind !== 'now' || NOW - cur.at > 50 * 60000)) { const r = await now24(); if (r) { await site('/api/admin/rx-put?name=pt', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify(r) }); console.log('[x] サイトのカードを今の24時間で更新'); } }
} catch (e) { console.log('[x] サイトのカード(今の24時間)でエラー', e.message); }

// ---- 4d) v204: サイトの BTC実況カード(今週となぞっている過去の週 TOP3) ----
try { const S = await getS(), w = await weekBoth(S, NOW, groups(events.filter(L.AUTOEV)).map((g) => ({ t: g[0].ts, ja: L.headName(g, 'ja'), en: L.headName(g, 'en'), c: g[0].c }))); if (w.ja || w.en) { await site('/api/admin/rx-put?name=wk', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify(w) }); console.log('[x] BTC実況のカードを更新', w.ja && w.ja.top.map((m) => new Date(m.w).toISOString().slice(0, 10) + ' ' + m.rate + '%').join(' / ')); } }
catch (e) { console.log('[x] BTC実況のカードでエラー', e.message); }

// ---- 4d2) v259: BTC × S&P500 の相関の推移。毎時サイトに保存(/api/corrts)。Xは毎日1本(日本時間6〜9時の最初の回)＋大きく動いた時に1本
try {
  const st = NOW - (L.CORRTS.days + 2) * DAY, bt = await coin1h('BTC', st, NOW), sp = await pac('SP500', '1h', st, NOW), c = L.corrSeries(bt, sp, NOW);
  if (!c) throw new Error('計算できない');
  try {   // v366: BTC × AI・半導体(Pacifica: NVDA・SKHYNIX・SAMSUNG・DRAM)。v367: マスク関連(SPCX・TESLA)も。同じ24時間窓の相関。サイトに保存(ca)、posts のコピペボタンで使う
    const items = [], miss = [], once = async (list) => { const left = []; for (const ent of list) { const [sym0, , , alias] = ent; try { let k = null, sym = sym0;
      for (const nm of [...(alias || []), sym0]) { try { k = await pacSoft(nm, '1h', st, NOW); if (k.length) { sym = sym0; break; } } catch (e) { console.log('[x] AI・半導体の相関:', nm, e.message); } }   // v375: 分かっているAPI名(TSLA など)を先に
      if (!k || !k.length) { left.push(ent); miss.push(sym0); continue; }
      const cc = L.corrSeries(bt, k, NOW); if (!cc) { console.log('[x] AI・半導体の相関:', sym0, `足は${k.length}本取れたが相関を計算できない(直近24時間の足が足りない)`); continue; } const s1 = L.corrStats(cc); items.push({ sym, now: s1.now, ago: s1.ago, lo: s1.lo, hi: s1.hi, px: k.filter((x) => x[0] >= c.t[0]).map((x) => [x[0], x[4]]) }); /* v369: 値動きの線用に7日分の終値 */ } catch (e) { console.log('[x] AI・半導体の相関:', sym0, e.message); } } return left; };
    // v376: 取れなかった銘柄は20秒あけてもう1回。それでもだめなら、前回の記録(12時間以内)をそのまま使う
    let left0 = await once(L.CORR_ALLSYM); miss.length = 0; if (left0.length) { await sleep(20000); left0 = await once(left0); }
    if (miss.length) { let prev = null; try { prev = await (await site('/api/admin/rx-one?name=ca')).json(); } catch (_) {}
      if (prev && prev.at && NOW - prev.at < 12 * H) for (const m of [...miss]) { const it = (prev.items || []).find((x) => x.sym === m); if (it) { items.push({ ...it, old: prev.at }); miss.splice(miss.indexOf(m), 1); console.log('[x] AI・半導体の相関:', m, '前回の記録を使う', new Date(prev.at).toISOString()); } } }
    const ss = L.corrStats(c); if (items.length) await site('/api/admin/rx-put?name=ca', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ at: NOW, items, btc: bt.filter((x) => x[0] >= c.t[0]).map((x) => [x[0], x[4]]), sp: { now: ss.now, ago: ss.ago, lo: ss.lo, hi: ss.hi, px: sp.filter((x) => x[0] >= c.t[0]).map((x) => [x[0], x[4]]) } }) });
    console.log('[x] AI・半導体の相関:', items.map((x) => x.sym + ' ' + x.now).join(' / '));
    if (miss.length) { const all = await pacSymbols(); console.log('[x] 取れなかった銘柄:', miss.join(', '), '／ Pacifica の銘柄一覧:', all.length ? all.join(', ') : '(一覧も取れず)'); }
  } catch (e) { console.log('[x] AI・半導体の相関でエラー', e.message); }
  // 出来事(◆)：手で入れたもの(管理画面)・大型ハッキング・急変動。期間内で新しい順に最大4つ
  let man = []; try { man = ((await (await site('/api/admin/rx-one?name=ce')).json()) || {}).ev || []; } catch (_) {}
  const t0 = c.t[0], t1 = c.end, all = [...byId.values(), ...out], evs = [];
  for (const e of man) if (e.t >= t0 && e.t < t1) evs.push({ t: e.t, ja: e.ja, en: e.en || e.ja, k: e.k === 'hack' ? 'hack' : 'mkt' });
  for (const hk of HACKS) if (hk.t >= t0 && hk.t < t1 && !evs.some((e) => Math.abs(e.t - hk.t) < 6 * H)) evs.push({ t: hk.t, ja: hk.ja + 'の流出', en: hk.en + ' outflow', k: 'hack' });
  for (const p of all.filter((p) => p.sr === 'spike' && p.due >= t0 && p.due < t1)) if (!evs.some((e) => Math.abs(e.t - p.due) < 6 * H)) evs.push({ t: p.due, ja: 'BTC急変動', en: 'BTC sharp move', k: 'mkt' });
  c.ev = evs.sort((a, b) => b.t - a.t).slice(0, L.CORRTS.maxEv).sort((a, b) => a.t - b.t);
  await site('/api/admin/rx-put?name=ct', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify(c) });
  const stt = L.corrStats(c), h = L.J(NOW).getUTCHours(), mine = all.filter((p) => p.sr === 'corrts').sort((a, b) => (b.due || 0) - (a.due || 0)), last = mine[0];
  const daily = h >= L.CORRTS.postFrom && h < L.CORRTS.postTo && !mine.some((p) => p.id === 'corrts:' + L.isoDay(NOW));
  const lastV = last && last.img && last.img.corr ? L.corrStats(last.img.corr).now : null;
  const jump = stt.now != null && lastV != null && Math.abs(stt.now - lastV) >= L.CORRTS.jump && NOW - (last.due || 0) >= 6 * H && !mine.some((p) => p.id === 'corrts:' + L.isoDay(NOW) + ':jump');
  const cf = null;   // v330: 「相関の推移を今出す」(ボタンから自動投稿)は廃止
  const fw = cf && cf.at && NOW - cf.at < 3 * H && cf.at > ((last && last.due) || 0) ? 'f' + Math.floor(cf.at / 60000) : null;
  if (fw && !mine.some((p) => p.why === fw)) { put(L.corrDraft(c, NOW, fw)); console.log('[x] 相関の推移の下書き(ボタン):', stt.now); }
  else if (daily) { put(L.corrDraft(c, NOW, 'daily')); console.log('[x] 相関の推移の下書き(毎日):', stt.now); }
  else if (jump) { put(L.corrDraft(c, NOW, 'jump')); console.log('[x] 相関の推移の下書き(大きく動いた):', lastV, '→', stt.now); }
  else console.log('[x] 相関の推移: 保存のみ', stt.now, '◆' + c.ev.length);
} catch (e) { console.log('[x] 相関の推移: 失敗', e.message); }

// ---- 4d3) v260→v264: 米中間選挙の前後3日のBTC(1時間足)。Bitstamp BTC/USD(2014年から取れる。取れない時は2018年以降だけ Binance)。毎時サイトに保存(/api/midterm)。Xは今回の3日後がそろったら1本(最初の1本は v263 で出た)
try {
  const bs = async (a, b) => { try { const r = await fetch(`https://www.bitstamp.net/api/v2/ohlc/btcusd/?step=3600&limit=1000&start=${Math.floor(a / 1000)}&end=${Math.floor(b / 1000)}`, { headers: { 'User-Agent': 'signal-archive-x-posts/1.0' }, signal: AbortSignal.timeout(20000) }); if (!r.ok) return null; const j = await r.json(); return ((j.data && j.data.ohlc) || []).map((x) => [+x.timestamp * 1000, +x.open, +x.high, +x.low, +x.close]); } catch (_) { return null; } };
  const bn = async (a, b) => { for (const h of ['https://data-api.binance.vision', 'https://api.binance.com']) { try { const r = await fetch(`${h}/api/v3/klines?symbol=BTCUSDT&interval=1h&startTime=${a}&endTime=${b}&limit=1000`, { signal: AbortSignal.timeout(20000) }); if (r.ok) return (await r.json()).map((x) => [+x[0], +x[1], +x[2], +x[3], +x[4]]); } catch (_) {} } return null; };
  const ev = {}; let src = 'Bitstamp';
  for (const e of L.MID.ev) {
    const T = Date.parse(e.d0 + 'T00:00:00Z') + DAY, a = T - (L.MID.pre + 2) * H, b = Math.min(NOW, T + (L.MID.post + 2) * H);
    let rows = await bs(a, b); if ((!rows || !rows.length) && e.y >= 2018) { rows = await bn(a, b); src = 'Bitstamp・Binance'; }
    if ((!rows || !rows.length) && e.id !== L.MID.cur) throw new Error('1時間足が取れない ' + e.id);
    ev[e.id] = L.midSeries(e, rows || [], NOW);
  }
  const cur = ev[L.MID.cur], hNow = cur.pts.length ? cur.pts[cur.pts.length - 1][0] : null, md = { at: NOW, ev, src, h: hNow, done: hNow != null && hNow >= L.MID.post };
  const T = Date.parse(L.MID.ev.find((e) => e.id === L.MID.cur).d0 + 'T00:00:00Z') + DAY;
  if (NOW < T + 10 * DAY) await site('/api/admin/rx-put?name=md', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify(md) });   // サイトのカードは3日後から1週間まで
  else await site('/api/admin/rx-put?name=md', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ at: NOW, end: 1 }) });
  const has = (id) => byId.has(id) || out.some((p) => p.id === id);
  // v266: 投票日の終値が出てから3日後まで、1日1本(その日の最初の毎時の回)。3日後より後は出さない
  const lastDay = L.isoDay(T + L.MID.post * H), today = L.isoDay(NOW);
  if (cur.base && today <= lastDay && !byId.has('mid:2026:' + today) && !out.some((p) => p.id === 'mid:2026:' + today)) { put(L.midDraft(md, NOW)); console.log('[x] 中間選挙の下書き(1日1本):', today, hNow + '時間後'); }
  else console.log('[x] 中間選挙: 保存のみ', hNow == null ? '投票日の終値の前' : hNow + '時間後', src);
} catch (e) { console.log('[x] 中間選挙: 失敗', e.message); }

let BMX = null;
// ---- 4d4) v267→v268: 「暗号資産のブームと危機の歴史」のデータ集め。1日1回(版が変わった時はすぐ)。取れたかどうかを分かりやすくログに出し、/api/booms に保存
try {
  let old = {}; try { old = (await (await site('/api/admin/rx-one?name=bm')).json()) || {}; } catch (_) {}
  BMX = old;   // v273: 年表の投稿で使う
  if (!old.at || old.v !== 273 || NOW - old.at > 20 * H) {
    const LOG = (m) => console.log('[booms] ' + m), res = { at: NOW, v: 273, daily: {}, src: {}, data: {} };
    const get = async (key, u) => { const t0 = Date.now(); try { const r = await fetch(u, { headers: { 'User-Agent': 'signal-archive-x-posts/1.0', accept: 'application/json' }, signal: AbortSignal.timeout(40000) }); const ms = Date.now() - t0; if (!r.ok) { res.src[key] = { ok: 0, u, st: r.status }; LOG(`✗ ${key}: HTTP ${r.status}（${ms}ms）${u}`); return null; } const j = await r.json(); res.src[key] = { ok: 1, u, st: 200 }; return j; } catch (e) { res.src[key] = { ok: 0, u, err: String(e.message).slice(0, 120) }; LOG(`✗ ${key}: ${e.message} ${u}`); return null; } };
    const mon = (sec) => new Date((sec > 1e12 ? sec : sec * 1000)).toISOString().slice(0, 7), dayOf = (sec) => new Date((sec > 1e12 ? sec : sec * 1000)).toISOString().slice(0, 10), D40 = NOW - 40 * DAY;
    const daily = (key, rows) => { const m = new Map(); for (const [t, v] of rows) if ((t > 1e12 ? t : t * 1000) >= D40 && isFinite(v)) m.set(dayOf(t), v); const r = [...m.entries()].sort(); res.daily[key] = r; LOG((r.length ? '✓' : '✗') + ` 日ごと ${key}: ${r.length}日` + (r.length ? `（${r[0][0]}〜${r[r.length - 1][0]}・最新 ${r[r.length - 1][1]}）` : '')); };
    const byMonth = (rows) => { const m = new Map(); for (const [t, v] of rows) if (isFinite(v)) m.set(mon(t), v); return [...m.entries()]; };
    const sum = (key, rows, unit) => { if (!rows || !rows.length) { LOG(`✗ ${key}: データが空`); return; } res.data[key] = rows; const pk = rows.reduce((a2, q) => q[1] > a2[1] ? q : a2), at = (m) => { const q = rows.find((z) => z[0] === m); return q ? q[1] : '—'; };
      LOG(`✓ ${key}: ${rows.length}か月（${rows[0][0]}〜${rows[rows.length - 1][0]}）最大 ${pk[1]}${unit}（${pk[0]}）・2021-11 ${at('2021-11')}・2022-06 ${at('2022-06')}・2024-12 ${at('2024-12')}・最新 ${rows[rows.length - 1][1]}`); };
    LOG('==== 暗号資産のブームと危機の歴史：データ集め（単位は十億ドル） ====');
    // 1) DeFi 全体の TVL
    const tv = await get('defi', 'https://api.llama.fi/v2/historicalChainTvl');
    if (Array.isArray(tv)) { sum('defi', byMonth(tv.map((x) => [+x.date, Math.round(+x.tvl / 1e8) / 10])), 'B'); daily('defi', tv.map((x) => [+x.date, Math.round(+x.tvl / 1e8) / 10])); }
    // 2) 貸し出し(DeFi)：Aave・Compound の TVL を足す
    const lendRows = new Map(), lendDay = new Map();   // v269: 各プロトコルの「月の最後の値」を足す(日ごとに足していたのを直した)
    for (const slug of ['aave', 'compound-finance', 'makerdao', 'sky']) { const d = await get('lend:' + slug, 'https://api.llama.fi/protocol/' + slug); const last = new Map(); for (const x of (d && d.tvl) || []) { last.set(mon(+x.date), +x.totalLiquidityUSD || 0); if (+x.date * 1000 >= D40) { const k2 = dayOf(+x.date); lendDay.set(k2, (lendDay.get(k2) || 0) + (+x.totalLiquidityUSD || 0)); } } for (const [m, v] of last) lendRows.set(m, (lendRows.get(m) || 0) + v); }
    daily('lend', [...lendDay.entries()].map(([k2, v]) => [Date.parse(k2) / 1000, Math.round(v / 1e8) / 10]));
    sum('lend', [...lendRows.entries()].sort().map(([m, v]) => [m, Math.round(v / 1e8) / 10]), 'B');
    // 3) アルゴ型ステーブル(UST・IRON など)の発行額
    const list = await get('stable:list', 'https://stablecoins.llama.fi/stablecoins?includePrices=false');
    const algo = ((list && list.peggedAssets) || []).filter((x) => /algorithmic/i.test(x.pegMechanism || '') || /^(UST|USTC|IRON)$/i.test(x.symbol || '') || /terra/i.test(x.name || '')).sort((p1, p2) => (/^(UST|USTC|IRON)$/i.test(p2.symbol) ? 1 : 0) - (/^(UST|USTC|IRON)$/i.test(p1.symbol) ? 1 : 0));   // v269: UST・IRON を必ず先頭に
    LOG(`  アルゴ型ステーブルの候補 ${algo.length}件: ${algo.slice(0, 30).map((x) => x.symbol).join(', ')}`);
    const algoSum = new Map(), perAlgo = {};
    for (const a2 of algo.slice(0, 30)) { const d = await get('stable:' + a2.symbol, 'https://stablecoins.llama.fi/stablecoin/' + a2.id); for (const x of (d && d.tokens) || []) { const v = ((x.circulating || {}).peggedUSD) || 0, m = mon(+x.date); if (v > 0) { algoSum.set(m + '|' + a2.symbol, v); perAlgo[a2.symbol] = Math.max(perAlgo[a2.symbol] || 0, v); } } }
    LOG('  銘柄ごとの最大(十億ドル): ' + Object.entries(perAlgo).sort((x, y) => y[1] - x[1]).slice(0, 8).map(([k, v]) => k + ' ' + (v / 1e9).toFixed(1)).join(' / '));
    const tot = new Map(); for (const [k, v] of algoSum) { const m = k.split('|')[0]; tot.set(m, (tot.get(m) || 0) + v); }
    sum('algo', [...tot.entries()].sort().map(([m, v]) => [m, Math.round(v / 1e8) / 10]), 'B');
    // 4) DEX の月ごとの取引高(取引所の取引の参考)
    const dx = await get('dex', 'https://api.llama.fi/overview/dexs?excludeTotalDataChartBreakdown=true&excludeTotalDataChart=false&dataType=dailyVolume');
    if (dx && dx.totalDataChart) { daily('dex', dx.totalDataChart.map(([t, v]) => [+t, Math.round(+v / 1e7) / 100])); const m = new Map(); for (const [t, v] of dx.totalDataChart) { const k = mon(+t); m.set(k, (m.get(k) || 0) + +v); } sum('dex', [...m.entries()].sort().map(([k, v]) => [k, Math.round(v / 1e8) / 10]), 'B/月'); }
    // 6) v273: ステーブルコイン全体の発行額(日ごと)・BTC の日足・ハッキングの一覧(DefiLlama)
    const sa = await get('stable:all', 'https://stablecoins.llama.fi/stablecoincharts/all');
    if (Array.isArray(sa)) daily('stable', sa.map((x) => [+x.date, Math.round((((x.totalCirculatingUSD || {}).peggedUSD) || 0) / 1e8) / 10]));
    const bk = await get('btc', `https://data-api.binance.vision/api/v3/klines?symbol=BTCUSDT&interval=1d&limit=40`);
    if (Array.isArray(bk)) daily('btc', bk.filter((x) => +x[0] + DAY <= NOW).map((x) => [+x[0], +(+x[4]).toFixed(0)]));
    const hk = await get('hacks', 'https://api.llama.fi/hacks');
    if (Array.isArray(hk)) { const r = hk.filter((x) => +x.amount >= 1e6 && +x.date * 1000 >= NOW - 400 * DAY).map((x) => ({ d: dayOf(+x.date), n: String(x.name || '').slice(0, 40), b: Math.round(+x.amount / 1e6) / 1000, c: x.classification || '', t: String(x.technique || '').slice(0, 40) })).sort((a3, b3) => a3.d < b3.d ? 1 : -1); res.hacks = r; LOG(`✓ ハッキングの一覧: 直近400日で ${r.length}件（100万ドル以上）。新しい順: ` + r.slice(0, 6).map((x) => `${x.d} ${x.n} ${x.b}B`).join(' / ')); }
    // 5) 全体の時価総額(CoinGecko の無料の範囲で取れるか試す)
    const cg = await get('mcap', 'https://api.coingecko.com/api/v3/global/market_cap_chart?days=max');
    if (cg && cg.market_cap_chart && cg.market_cap_chart.market_cap) sum('mcap', byMonth(cg.market_cap_chart.market_cap.map(([t, v]) => [+t, Math.round(+v / 1e8) / 10])), 'B');
    const ok = Object.entries(res.src).filter(([, v]) => v.ok).length, ng = Object.entries(res.src).filter(([, v]) => !v.ok).map(([k]) => k);
    LOG(`==== まとめ：取れた ${ok}件・取れなかった ${ng.length}件${ng.length ? '（' + ng.join(', ') + '）' : ''}。中身は /api/booms ====`);
    const body = JSON.stringify(res); LOG(`サイトへ保存（${Math.round(body.length / 1024)}KB）`);
    BMX = res;
    try { await site('/api/admin/rx-put?name=bm', { method: 'POST', headers: { 'content-type': 'text/plain' }, body }); LOG('✓ サイトへ保存しました'); } catch (e) { LOG('✗ サイトへ保存できません: ' + e.message + '（bad name ならサイトの Worker が古い版のまま）'); }
  }
} catch (e) { console.log('[booms] ✗ 失敗', e.message); }

// ---- 4d6) v300: 大量清算の後のBTC。毎日 18:30(日本時間)。0日目 = L.LIQSHOCK.anchor。前の価格に戻った日の分を出したら終わり(90日目まで)
try {
  const lsDay = Math.floor((NOW + 9 * H) / DAY) * DAY - 9 * H, id = 'liqshock:' + L.isoDay(NOW), A0 = Date.UTC(+L.LIQSHOCK.anchor.slice(0, 4), +L.LIQSHOCK.anchor.slice(5, 7) - 1, +L.LIQSHOCK.anchor.slice(8, 10));
  const done = [...byId.values()].some((p) => p.sr === 'liqshock' && p.img && p.img.ls && p.img.ls.now && p.img.ls.now.rec != null);
  const dN = Math.round((lsDay - A0) / DAY), mile = (L.LIQSHOCK.mile || []).includes(dN);
  // v316: 節目の日(7・14・30・60・90日目)は出す。それ以外の日は 18:30 の回に1度だけ調べ、元の価格に戻っていた時だけ出す
  if (NOW >= lsDay + L.LIQSHOCK.at && (mile || NOW < lsDay + L.LIQSHOCK.at + H) && !byId.has(id) && !done && dN >= 0 && dN <= L.LIQSHOCK.end) {
    const lj = await (await site('/api/liq?sym=BTC&step=86400')).json(), liq = (lj.buckets || []).map((x) => [x[0], x[1], x[2]]);
    const k = []; let st = liq.length ? liq[0][0] - 40 * DAY : Date.UTC(2022, 6, 1);
    while (st < NOW) { const j = await klines('BTCUSDT', '1d', st, 1000); if (!j || !j.length) break; for (const x of j) k.push([+x[0], +x[1], +x[2], +x[3], +x[4]]); st = +j[j.length - 1][0] + DAY; }
    const cr = (JSON.parse(fs.readFileSync(path.join(here, '..', 'public', 'booms-data.json'), 'utf8')).crises) || [];
    const sd = liq.length > 200 && k.length > 200 ? L.liqShock(k, liq, cr, 30, 90, L.LIQSHOCK.anchor) : null;
    if (sd && sd.cases.length >= 2 && sd.n >= 1 && !mile && !(sd.now && sd.now.rec != null)) console.log('[x] 大量清算の後のBTC: 節目の日ではないので出さない', sd.n + '日目');
    else if (sd && sd.cases.length >= 2 && sd.n >= 1) { const d = L.liqShockDay(sd, NOW); put(d); console.log('[x] 大量清算の後のBTC:', d.id, sd.n + '日目', 'ja', L.xlen(d.ja)); }
    else console.log('[x] 大量清算の後のBTC: データ不足', { liq: liq.length, k: k.length, n: sd && sd.n });
  }
} catch (e) { console.log('[x] 大量清算の後のBTC: 失敗', e.message); }

// ---- 4d5) v273: 年表の投稿。週1(日曜12時〜・2017年〜今)と毎日(13時〜・直近1か月)。データは booms-data.json(手で集めた分と推定)＋DefiLlama
try {
  const H0 = L.J(NOW).getUTCHours(), WD = L.J(NOW).getUTCDay(), base = JSON.parse(fs.readFileSync(path.join(here, '..', 'public', 'booms-data.json'), 'utf8'));
  let ce = []; try { ce = ((await (await site('/api/admin/rx-one?name=ce')).json()) || {}).ev || []; } catch (_) {}
  const has = (id) => byId.has(id) || out.some((p) => p.id === id);
  if (BMX && BMX.data) {
    if (WD === 0 && H0 >= 12 && !has('histw:' + L.isoDay(NOW))) { const d = L.histWeekDraft(base, BMX, NOW); put(d); console.log('[x] 年表の下書き(週1):', d.id, 'ja', L.xlen(d.ja), 'en', L.xlen(d.en)); }
    if (H0 >= 13 && !has('histm:' + L.isoDay(NOW)) && BMX.daily && BMX.daily.btc && BMX.daily.btc.length) { const d = L.histMonthDraft(BMX, ce, HACKS, NOW); put(d); console.log('[x] 年表の下書き(直近1か月):', d.id, '危機', d.img.month.crises.length + '件', 'ja', L.xlen(d.ja), 'en', L.xlen(d.en)); }
  } else console.log('[x] 年表: データがまだない(/api/booms)');
} catch (e) { console.log('[x] 年表の下書き: 失敗', e.message); }

// ---- 4e) v256: スマホ版の「いま」の枠。その時に熱いものを点数で並べ、上位をサイトに保存(/api/hot)。事実だけ(理由に時刻と数字)
try {
  const all = [...byId.values(), ...out], hm = (t) => { const d = L.J(t); return String(d.getUTCHours()).padStart(2, '0') + ':' + String(d.getUTCMinutes()).padStart(2, '0'); };
  const line1 = (p, lg) => String(p[lg] || '').split('\n').find((x) => x.trim()) || '';
  const items = [];
  const sp = all.filter((p) => p.sr === 'spike' && NOW - (p.due || 0) >= 0 && NOW - (p.due || 0) < 2 * H).sort((a, b) => b.due - a.due)[0];
  if (sp) items.push({ k: 'spike', sc: 100, at: sp.due, ja: hm(sp.due) + ' ' + line1(sp, 'ja'), en: hm(sp.due) + ' JST ' + line1(sp, 'en') });
  const ev = groups(events.filter((e) => L.AUTOEV(e) && Math.abs(e.ts - NOW) <= 3 * H))[0];
  if (ev) { const t = ev[0].ts, before = t > NOW; items.push({ k: 'event', sc: 80, at: t, ja: L.headName(ev, 'ja') + (before ? ' の発表 ' + hm(t) : ' の発表後（' + hm(t) + '発表）'), en: L.headName(ev, 'en') + (before ? ' at ' + hm(t) + ' JST' : ' released ' + hm(t) + ' JST') }); }
  const lq = all.filter((p) => p.sr === 'liq' && NOW - (p.due || 0) >= 0 && NOW - (p.due || 0) < 3 * H).sort((a, b) => b.due - a.due)[0];
  if (lq) items.push({ k: 'liq', sc: 70, at: lq.due, ja: hm(lq.due) + ' ' + line1(lq, 'ja'), en: hm(lq.due) + ' JST ' + line1(lq, 'en') });
  const sc = L.SHOCK.ev.find((e) => e.id === L.SHOCK.cur), sn = sc ? Math.floor((NOW - Date.parse(sc.d0 + 'T00:00:00Z')) / DAY) : -1;
  if (sn >= 0 && sn <= L.SHOCK.post) items.push({ k: 'topic', sc: 50, at: NOW, ja: 'Binanceハッキング・発生から' + sn + '日目', en: 'Binance hack · day ' + sn });
  // 直前1時間にXへ出した話題は少し上げる(Xから来た人が続きにすぐ着けるように)
  const kindOf = (sr) => /^(spike|spkcmp|spikeliq)$/.test(sr) ? 'spike' : /^(pre|arch|fomc|fomcc|fomcres)$/.test(sr) ? 'event' : /^(liq|liqimp|liqday)$/.test(sr) ? 'liq' : /^(bnstatus|bnreply|shockbn|shockcmp|hack)$/.test(sr) ? 'topic' : null;
  const xk = new Set(all.filter((p) => p.done && Math.max(+p.done.ja || 0, +p.done.en || 0) > NOW - H).map((p) => kindOf(p.sr)).filter(Boolean));
  for (const it of items) if (xk.has(it.k)) { it.sc += 25; it.x = 1; }
  items.sort((a, b) => b.sc - a.sc);
  await site('/api/admin/rx-put?name=ht', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ at: NOW, top: items.slice(0, 2) }) });
  console.log('[x] スマホの「いま」:', items.slice(0, 2).map((i) => i.k + ':' + i.sc).join(' / ') || 'なし');
} catch (e) { console.log('[x] スマホの「いま」: 失敗', e.message); }

// ---- 5) 清算(v152) ----
//   巨額清算の総括: Worker(LiqHub)が収まった時に x:liq へ記録した事象ごとに1本。6時間以内で、まだ下書きが無いものだけ作る。
//   毎朝のまとめ: 日本時間 9:00 以降に、その日の分を1本(直近24時間 = 前日 9:00 〜 今日 9:00)。サイトの /api/liq の1時間ごとの集計から作る。
try {
  const lq = await (await site('/api/admin/rx-one?name=xl')).json();
  // v278: 新しい清算の画像のため、BTC の価格(Binance)を添える。取れなければ今までの画像
  const btcPx = async (start, end, iv) => { try { const st = iv === '5m' ? 3e5 : H, r = await klines('BTCUSDT', iv, start - st, Math.min(1000, Math.ceil((end - start) / st) + 2)); return (r || []).map((x) => [+x[0], +x[4]]).filter((q) => q[0] <= end); } catch (_) { return null; } };
  for (const ev of (lq.ev || [])) { if (byId.has(ev.id) || NOW - ev.end > 6 * H) continue; const px = await btcPx(ev.start, ev.end, '5m'); put(L.liqPost({ ...ev, ...(px && px.length ? { px } : {}) })); console.log('[x] 巨額清算の総括:', ev.id, px && px.length ? '(BTCの価格つき)' : ''); }
  // v173: 日本語 = 9:00 JST(直近24時間)/ 英語 = 13:00 UTC(その時点までの直近24時間)。英語は平常日比なし(日足の区切りと合わないため)
  const liqWin = async (end) => {
    const start = end - DAY, coins = {}, hrs = new Map(), dly = {}; let from = null, ok = true, total = 0, cutMin = null;
    for (const [c] of COINS) {
      const r = await fetch(SITE + '/api/liq?sym=' + c + '&step=3600', { headers: { 'User-Agent': 'signal-archive-x-posts/1.0' }, signal: AbortSignal.timeout(30000) });
      if (!r.ok) { ok = false; console.log('[x] 清算(まとめ): /api/liq HTTP ' + r.status + ' なので次回'); break; }
      try { const r2 = await fetch(SITE + '/api/liq?sym=' + c + '&step=86400', { headers: { 'User-Agent': 'signal-archive-x-posts/1.0' }, signal: AbortSignal.timeout(30000) }); if (r2.ok) dly[c] = (await r2.json()).buckets || []; } catch (_) {}
      const j = await r.json(); let l = 0, s2 = 0;
      const ct = j.do && j.do.bf && j.do.bf.cut; if (ct && (cutMin == null || ct < cutMin)) cutMin = ct;
      for (const q of j.buckets || []) if (q[0] >= start && q[0] < end) { l += q[1]; s2 += q[2]; const h = hrs.get(q[0]) || [q[0], 0, 0]; h[1] += q[1]; h[2] += q[2]; hrs.set(q[0], h); }
      coins[c] = { long: l, short: s2 }; total += l + s2; if (j.since && (from == null || j.since > from)) from = j.since;
    }
    return { ok, total, coins, hours: [...hrs.values()].sort((x, y) => x[0] - y[0]), from, dly, cutMin, start };
  };
  const day = dayStart(NOW), lid = 'liqday:' + isoDay(day), split = isoDay(day) >= L.SPLIT_FROM;
  if (NOW >= day + L.LIQ_DAY_AT && !byId.has(lid)) {
    const end = day + L.LIQ_DAY_AT, w = await liqWin(end);
    // v171: 平常日比 = 前日(UTC。日本時間 9:00〜9:00 と同じ)の合計 ÷ 直前14日の中央値(/next.html の案Bと同じ定義)。足りない銘柄があれば出さない
    const mult = Object.keys(w.dly).length === COINS.length ? liqDayMult(w.dly, w.start) : null;
    if (mult) mult.live = w.cutMin == null || w.cutMin < end;
    const px1 = await btcPx(end - DAY, end, '1h');
    if (w.ok && w.total > 0) put(L.liqDayPost(day, w.coins, w.hours, w.from, mult, { ...(split ? { langs: ['ja'] } : {}), ...(px1 && px1.length ? { px: px1 } : {}) }));
    else if (w.ok) console.log('[x] 清算(毎朝): 記録が0なので出しません(LiqHub が動いているか /api/liq を確認)');
  }
  const uday = Math.floor(NOW / DAY) * DAY, eend = uday + L.EN_LIQDAY_AT, eid = 'liqday-en:' + new Date(uday).toISOString().slice(0, 10);
  if (isoDay(uday + 9 * H) >= L.SPLIT_FROM && NOW >= eend && NOW - eend < L.AUTO_WINDOW && !byId.has(eid)) {
    const w = await liqWin(eend);
    const px2 = await btcPx(eend - DAY, eend, '1h');
    if (w.ok && w.total > 0) put(L.liqDayPost(uday - 9 * H, w.coins, w.hours, w.from, null, { end: eend, id: eid, langs: ['en'], ...(px2 && px2.length ? { px: px2 } : {}) }));
  }
} catch (e) { console.log('[x] 清算でエラー(ほかの下書きは続けます):', e.message); }

// ---- v381: 同じ日の過去のBTC (onthisday)。毎日 12:30 JST に、同じ日付の過去2〜3年のBTC終値といまを比べて投稿する ----
try {
  let rows = null;
  for (const h of ['https://data-api.binance.vision', 'https://api.binance.com']) {
    try { const r = await fetch(`${h}/api/v3/klines?symbol=BTCUSDT&interval=1d&startTime=${NOW - 1100 * DAY}&endTime=${NOW}&limit=1000`, { signal: AbortSignal.timeout(20000) }); if (r.ok) { rows = await r.json(); break; } } catch (_) {}
  }
  const jmap = new Map();
  if (Array.isArray(rows)) for (const x of rows) { const key = onthisdayKey(+x[6]); if (key) jmap.set(key, +x[4]); }
  const todayStart = dayStart(NOW);
  let due = todayStart + 12.5 * H;   // 日本時間 12:30
  if (due < NOW) due += DAY;         // 過ぎたら翌日
  const yrs = [];
  for (const y of [1, 2, 3]) {
    const key = onthisdayYearKey(due, y), px = key && jmap.get(key);
    if (px != null && Number.isFinite(px)) yrs.push({ y, px });
  }
  const quote = await binance24h();
  const p = L.onthisdayPost(yrs, quote.price, due);
  if (p) {
    p.due = due;
    p.id = 'onthisday:' + isoDay(due);
    p.img = { price: quote.price, fetchedAt: quote.at, src: 'Binance', yrs };
    const o = byId.get(p.id);
    if (!o || !(o.done && (o.done.en || o.done.ja))) { put({ ...p, at: NOW }); console.log('[x] onthisday の下書き:', p.id, 'ja', L.xlen(p.ja), 'en', L.xlen(p.en), 'due', new Date(due).toISOString()); } else console.log('[x] onthisday: 今日の投稿は既に済みです', p.id);
  }
} catch (e) { console.log('[x] onthisday でエラー:', e.message); }

// ---- 6) 清算の反応(v171。/next.html の案A: 発表を含む1時間を 0 として ±6時間) ----
//   主要指標(MAJOR)の発表を含む1時間から3時間が終わり、さらに「Coinalyze の4社合算に置き換わった」(/api/liq の do.bf.cut が3時間の終わり以降)後に1本。
//   直近の数時間は Bybit・OKX のライブ受信だけで、平常(直前14日 = 4社)と並べると倍率が小さく出るため、置き換わるまで作らない。
//   過去の回 = /api/admin/liqimpact(next.html と同じ集計・無料の絞り込みなし)。過去の回が3回未満なら出さない。
try {
  const cand = groups(events.filter((e) => MAJOR(e) && NOW >= liqImpWinEnd(e.ts) && NOW - e.ts < 48 * H)).filter((g) => !byId.has(liqImpId(g)));
  if (cand.length) {
    const types = ((await (await site('/api/admin/liqimpact?sym=BTC')).json()).types || []);
    const hourly = {};
    for (const [c] of COINS) { const r = await fetch(SITE + '/api/liq?sym=' + c + '&step=3600', { headers: { 'User-Agent': 'signal-archive-x-posts/1.0' }, signal: AbortSignal.timeout(30000) }); if (!r.ok) throw new Error('/api/liq ' + c + ' HTTP ' + r.status); const j = await r.json(); hourly[c] = { m: liqHourMap(j.buckets), since: j.since || null, cut: j.do && j.do.bf && j.do.bf.cut || null }; }
    for (const g of cand) {
      const e0 = g.find(MAJOR) || g[0], id = liqImpId(g), we = liqImpWinEnd(g[0].ts);
      if (!types.some((t) => t.k === e0.s)) { console.log('[x] 清算の反応: 過去の回が5回未満で種別に無いので出しません', id, e0.s); continue; }
      const cuts = COINS.map(([c]) => hourly[c].cut);
      if (cuts.some((t) => !t || t < we)) { console.log('[x] 清算の反応: 4社合算に置き換わるのを待ちます', id); continue; }
      const hist = await (await site('/api/admin/liqimpact?sym=BTC&type=' + encodeURIComponent(e0.s))).json();
      const past = []; for (const h of hist.events || []) { if (Math.abs(h.ts - g[0].ts) < H) continue; const a = liqAlign(hourly.BTC.m, hourly.BTC.since, h.ts); if (a && winMean(a.l) != null && winMean(a.s) != null) past.push({ ts: h.ts, l: a.l, s: a.s }); }
      const cur = liqAlign(hourly.BTC.m, hourly.BTC.since, g[0].ts);
      if (!cur || past.length < 3) { console.log('[x] 清算の反応: 比べる過去の回が足りないので出しません', id, 'n=' + past.length); continue; }
      const med = { l: cur.k.map((_, i) => medOf(past.map((q) => q.l[i]))), s: cur.k.map((_, i) => medOf(past.map((q) => q.s[i]))) };
      const cw = {}; for (const [c] of COINS) { const a = liqAlign(hourly[c].m, hourly[c].since, g[0].ts); const l = a && winMean(a.l), sh = a && winMean(a.s); if (l != null && sh != null) cw[c] = { l, s: sh }; }
      if (!cw.BTC) { console.log('[x] 清算の反応: BTC の倍率が出せないので出しません', id); continue; }
      const mw = { l: medOf(past.map((q) => winMean(q.l))), s: medOf(past.map((q) => winMean(q.s))) };
      put(liqImpPost(g, { sym: 'BTC', win: LIQ_IMP_WIN, cur, med, past, n: past.length, cw, mw, due: Math.max(liqImpDue(g[0].ts), NOW) }));
      console.log('[x] 清算の反応:', id, 'n=' + past.length);
    }
  }
} catch (e) { console.log('[x] 清算の反応でエラー(ほかの下書きは続けます):', e.message); }

// ---- 保存・通知 ----
for (const p of out) for (const lg of ['en', 'ja']) if (xlen(p[lg]) > 280) console.log(`[x] 注意: ${p.id} ${lg} が280を超えています(${xlen(p[lg])})`);
let res = {};
if (out.length || drop.length) res = await (await site('/api/admin/posts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ upsert: out, remove: drop.filter((id) => !out.some((p) => p.id === id)) }) })).json();
// v94: Worker が見張る自動投稿の予定(x:due)を書き直す
try {
  const merged = new Map((store.posts || []).map((p) => [p.id, p])); for (const p of out) merged.set(p.id, { ...(merged.get(p.id) || {}), ...p, done: (merged.get(p.id) || {}).done });
  await site('/api/admin/rx-put?name=xd', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify(dueList([...merged.values()].filter((p) => !drop.includes(p.id)), events, Date.now())) });
} catch (e) { console.log('[x] x:due を書けませんでした:', e.message); }
const fresh = out.filter((p) => !byId.has(p.id) && p.sr !== 'daily' && p.sr !== 'liqday');       // 通知は「すぐ投稿するもの」が新しくできた時だけ
if (TOPIC && fresh.length) {
  const r = await fetch(NTFY, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(20000),
    body: JSON.stringify({ topic: TOPIC, title: `投稿できる下書き ${fresh.length}件`, message: fresh.map((p) => p.ja.split('\n')[2] || p.id).join('\n'), tags: ['bird'], click: SITE + '/posts.html' }) });
  if (!r.ok) console.log('[x] ntfy HTTP ' + r.status);
}
console.log(`[x] 送った下書き ${out.length}件 (新規 ${res.added ?? '-'} / 更新 ${res.changed ?? '-'} / 予約済みに変更あり ${res.flagged ?? '-'})`);
