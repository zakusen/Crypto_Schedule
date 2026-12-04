#!/usr/bin/env node
// AIなし・外部依存なしの毎時フォロワー×投稿×BTC1時間足 突き合わせ集計スクリプト。
//
// 入力:
//   --hourly <path|url>   毎時フォロワー履歴 JSON（/api/followers-hourly またはローカル JSON）
//   --stats  <path>       tools/x_stats.mjs が出力した stats.json（ビュー・いいね等つき）
//   --posts  <path|url>   KV の投稿記録 posts:v1（/api/admin/posts またはローカル JSON）
//   --btc    <path>       ローカルの Binance 1時間足 JSON（省略時は Binance 公開APIから自動取得）
//   --no-btc              BTC 1時間足の取得をスキップ
//   --window-hours <N>    前後何時間の投稿を紐づけるか（既定: 3）
//   --hours <N>           直近 N 時間のみ出力（省略時は全件）
//   --out-md <path>       Markdown 出力先
//   --out-json <path>     JSON 出力先
//   --quiet               標準出力への Markdown 表示を抑制

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  DEFAULT_X_HANDLE, HOUR_MS, floorToHour, formatJstHour,
  formatJstMinute, recomputeDeltas,
} from '../public/followers-hourly.mjs';

const BINANCE_BASES = (process.env.BINANCE_BASES || 'https://data-api.binance.vision,https://api.binance.com,https://api1.binance.com,https://api-gcp.binance.com')
  .split(',').map((x) => x.trim()).filter(Boolean);

const LABEL = {
  daily: '予定表',
  corrts: 'BTC×S&P500 相関',
  fomc: '指標(FOMC・CPI など)',
  fomcc: '指標(FOMC・CPI など)',
  fomcres: '指標の結果',
  shockbn: 'Binance 2019/2026',
  shockcmp: 'ショック後のBTC',
  spike: '急変動',
  spikeliq: '急変動',
  spkcmp: '過去の急変動との比較',
  liq: '清算',
  liqday: '清算',
  liqimp: '清算',
  histw: 'ブームと危機',
  histm: 'ブームと危機',
  liqshock: '大量清算の後のBTC',
  week: '週のまとめ',
  sum: '夜のまとめ',
  midterm: '中間選挙',
  aicorr: 'AI・半導体 相関',
  aicorr_ai: 'AI・半導体 相関',
  aicorr_musk: 'マスク関連 相関',
  corrau: 'BTC×金 相関',
  onthisday: '同じ日・過去のBTC',
  pre: '発表前',
  arch: 'アーカイブ',
  vol: '値動きの大きさ',
  pat: '似た形の過去',
};

function srOf(p) {
  const id = String((p && p.id) || '');
  const im = (p && p.img) || {};
  if (p && p.sr === 'aicorr') return 'aicorr_' + ((im.aic && im.aic.gk) || id.split(':')[2] || 'ai');
  if (p && p.sr === 'corrts' && ((im.corr && im.corr.vs) === 'au' || /^corrts:copy:au:/.test(id))) return 'corrau';
  return (p && p.sr) || '';
}

export function normalizeHourlyDoc(raw) {
  if (Array.isArray(raw)) return { handle: DEFAULT_X_HANDLE, entries: recomputeDeltas(raw) };
  if (raw && typeof raw === 'object') {
    const list = Array.isArray(raw.entries) ? raw.entries : (Array.isArray(raw.h) ? raw.h : []);
    return {
      handle: raw.handle || DEFAULT_X_HANDLE,
      entries: recomputeDeltas(list),
    };
  }
  return { handle: DEFAULT_X_HANDLE, entries: [] };
}

export function normalizeStatsPosts(statsDoc) {
  const rows = Array.isArray(statsDoc) ? statsDoc : (Array.isArray(statsDoc && statsDoc.rows) ? statsDoc.rows : []);
  const out = [];
  for (const r of rows) {
    if (!r || typeof r !== 'object') continue;
    const t = Number(r.t != null ? r.t : Date.parse(r.created_at || ''));
    if (!Number.isFinite(t) || t <= 0) continue;
    const isReply = Boolean(r.reply || (r.to && r.to !== '親投稿' && r.to !== '単独'));
    const head = String(r.head || (r.text || '').split('\n')[0] || '').slice(0, 70);
    out.push({
      id: String(r.id || `stats:${t}`),
      t: Math.round(t),
      jst: r.jst || formatJstMinute(t),
      lang: r.lang || 'unknown',
      kind: r.kind || 'その他',
      media: r.media || 'なし',
      post_type: isReply ? '返信' : '単独',
      views: r.views != null && Number.isFinite(Number(r.views)) ? Number(r.views) : null,
      likes: r.likes != null && Number.isFinite(Number(r.likes)) ? Number(r.likes) : null,
      eng: r.eng != null && Number.isFinite(Number(r.eng)) ? Number(r.eng) : null,
      head,
      source: 'stats.json',
    });
  }
  return out;
}

export function normalizeKvPosts(postsDoc) {
  const list = Array.isArray(postsDoc) ? postsDoc : (Array.isArray(postsDoc && postsDoc.posts) ? postsDoc.posts : []);
  const out = [];
  for (const p of list) {
    if (!p || typeof p !== 'object' || !p.done || typeof p.done !== 'object') continue;
    const sr = srOf(p);
    const kind = LABEL[sr] || sr || 'その他';
    const media = p.img ? '画像' : 'なし';
    const postType = p.parent ? '返信' : '単独';
    for (const lg of ['ja', 'en']) {
      const doneAt = Number(p.done[lg]);
      if (!Number.isFinite(doneAt) || doneAt <= 0) continue;
      const twId = p.tw && p.tw[lg] ? String(p.tw[lg]) : null;
      const text = typeof p[lg] === 'string' ? p[lg] : '';
      const head = text.split('\n')[0].slice(0, 70);
      out.push({
        id: twId || `${p.id || 'kv'}:${lg}`,
        t: Math.round(doneAt),
        jst: formatJstMinute(doneAt),
        lang: lg,
        kind,
        media,
        post_type: postType,
        views: null,
        likes: null,
        eng: null,
        head,
        source: 'kv:posts',
      });
    }
  }
  return out;
}

export function mergePosts(statsPosts = [], kvPosts = []) {
  const byId = new Map();
  for (const p of kvPosts) byId.set(String(p.id), { ...p });
  for (const p of statsPosts) {
    const key = String(p.id);
    const prev = byId.get(key);
    if (prev) {
      byId.set(key, {
        ...prev,
        ...p,
        kind: p.kind && p.kind !== 'その他' ? p.kind : prev.kind,
        media: p.media && p.media !== 'なし' ? p.media : prev.media,
        source: 'stats.json+kv',
      });
    } else {
      byId.set(key, { ...p });
    }
  }
  return [...byId.values()].sort((a, b) => a.t - b.t);
}

export function buildBtcMap(klines) {
  const map = new Map();
  for (const k of Array.isArray(klines) ? klines : []) {
    if (!Array.isArray(k) || k.length < 5) continue;
    const openTime = Number(k[0]);
    const open = Number(k[1]);
    const high = Number(k[2]);
    const low = Number(k[3]);
    const close = Number(k[4]);
    if (!Number.isFinite(openTime) || !(open > 0) || !(close > 0)) continue;
    const slot = floorToHour(openTime);
    const chgPct = Math.round((close / open - 1) * 10000) / 100;
    map.set(slot, {
      ts: slot,
      open: Math.round(open * 100) / 100,
      high: Number.isFinite(high) ? Math.round(high * 100) / 100 : null,
      low: Number.isFinite(low) ? Math.round(low * 100) / 100 : null,
      close: Math.round(close * 100) / 100,
      chg_pct: chgPct,
    });
  }
  return map;
}

export async function fetchBinanceBtc1h(startMs, endMs, fetchImpl = fetch) {
  const all = [];
  const alignedStart = floorToHour(startMs);
  const alignedEnd = floorToHour(endMs) + HOUR_MS - 1;
  let cursor = alignedStart;
  let usedBase = null;

  while (cursor <= alignedEnd) {
    let chunk = null;
    let lastErr = null;
    const bases = usedBase ? [usedBase, ...BINANCE_BASES.filter((b) => b !== usedBase)] : BINANCE_BASES;
    for (const base of bases) {
      try {
        const url = `${base}/api/v3/klines?symbol=BTCUSDT&interval=1h&startTime=${cursor}&endTime=${alignedEnd}&limit=1000`;
        const res = await fetchImpl(url, {
          headers: { 'User-Agent': 'signal-archive-attribution/1.0' },
          signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(20000) : undefined,
        });
        if (!res.ok) { lastErr = `${base} HTTP ${res.status}`; continue; }
        const data = await res.json();
        if (!Array.isArray(data)) { lastErr = `${base} invalid payload`; continue; }
        chunk = data;
        usedBase = base;
        break;
      } catch (e) {
        lastErr = `${base} ${String((e && e.message) || e).slice(0, 80)}`;
      }
    }
    if (!chunk) throw new Error(`Binance 1h BTC取得失敗: ${lastErr}`);
    if (!chunk.length) break;
    all.push(...chunk);
    const lastOpen = Number(chunk[chunk.length - 1][0]);
    if (!Number.isFinite(lastOpen) || lastOpen < cursor || chunk.length < 1000) break;
    cursor = lastOpen + HOUR_MS;
  }
  return all;
}

export function buildAttribution({ hourlyEntries, posts = [], btcMap = new Map(), windowHours = 3, handle = DEFAULT_X_HANDLE }) {
  const entries = recomputeDeltas(hourlyEntries || []);
  const winMs = Math.max(0, Number(windowHours) || 0) * HOUR_MS;
  const sortedPosts = [...(posts || [])].sort((a, b) => a.t - b.t);

  const hours = entries.map((e) => {
    const btc = btcMap.get(e.ts) || null;
    const btcPrev3 = btcMap.get(e.ts - 3 * HOUR_MS) || null;
    const btc3hChgPct = btc && btcPrev3 && btcPrev3.open > 0
      ? Math.round((btc.close / btcPrev3.open - 1) * 10000) / 100
      : null;

    const nearbyPosts = sortedPosts
      .filter((p) => p.t >= e.ts - winMs && p.t <= e.ts + winMs)
      .map((p) => ({
        id: p.id,
        t: p.t,
        jst: p.jst || formatJstMinute(p.t),
        offset_h: Math.round(((p.t - e.ts) / HOUR_MS) * 10) / 10,
        lang: p.lang,
        kind: p.kind,
        media: p.media,
        post_type: p.post_type,
        views: p.views,
        head: p.head,
      }));

    return {
      ts: e.ts,
      at: e.at,
      jst: e.jst || formatJstHour(e.ts),
      followers: e.followers,
      following: e.following,
      tweets: e.tweets,
      delta: e.delta,
      tweets_delta: e.tweets_delta,
      source: e.source,
      btc_open: btc ? btc.open : null,
      btc_close: btc ? btc.close : null,
      btc_chg_pct: btc ? btc.chg_pct : null,
      btc_3h_chg_pct: btc3hChgPct,
      nearby_posts: nearbyPosts,
    };
  });

  // 投稿後3時間以内(post.t < hour.ts <= post.t + windowHours)のフォロワー増減を種類別に参考集計（重複あり・AIなし）
  const kindAgg = new Map();
  for (const p of sortedPosts) {
    const postWindowHours = hours.filter((h) => h.ts > p.t && h.ts <= p.t + winMs && h.delta !== null);
    if (!postWindowHours.length) continue;
    const sumDelta = postWindowHours.reduce((s, h) => s + h.delta, 0);
    const key = `${p.kind}|${p.post_type}|${p.media}`;
    if (!kindAgg.has(key)) {
      kindAgg.set(key, { kind: p.kind, post_type: p.post_type, media: p.media, posts: 0, total_delta_after: 0, gain_posts: 0, loss_posts: 0, views_sum: 0, views_n: 0 });
    }
    const row = kindAgg.get(key);
    row.posts += 1;
    row.total_delta_after += sumDelta;
    if (sumDelta > 0) row.gain_posts += 1;
    if (sumDelta < 0) row.loss_posts += 1;
    if (p.views != null) { row.views_sum += p.views; row.views_n += 1; }
  }
  const byKind = [...kindAgg.values()]
    .map((x) => ({
      kind: x.kind,
      post_type: x.post_type,
      media: x.media,
      posts: x.posts,
      total_delta_after: x.total_delta_after,
      avg_delta_after: Math.round((x.total_delta_after / x.posts) * 100) / 100,
      gain_posts: x.gain_posts,
      loss_posts: x.loss_posts,
      avg_views: x.views_n ? Math.round(x.views_sum / x.views_n) : null,
    }))
    .sort((a, b) => b.total_delta_after - a.total_delta_after || b.posts - a.posts);

  const first = hours[0] || null;
  const last = hours[hours.length - 1] || null;
  const summary = {
    handle,
    window_hours: windowHours,
    total_hours: hours.length,
    start_jst: first ? first.jst : null,
    end_jst: last ? last.jst : null,
    start_followers: first ? first.followers : null,
    end_followers: last ? last.followers : null,
    net_change: first && last ? last.followers - first.followers : null,
    gain_hours: hours.filter((h) => h.delta !== null && h.delta > 0).length,
    loss_hours: hours.filter((h) => h.delta !== null && h.delta < 0).length,
    flat_hours: hours.filter((h) => h.delta === 0).length,
    posts_loaded: sortedPosts.length,
    btc_bars_loaded: btcMap.size,
  };

  return {
    generated_at: new Date().toISOString(),
    summary,
    by_kind: byKind,
    hours,
  };
}

function fmtSigned(v, suffix = '') {
  if (v === null || v === undefined) return '—';
  const sign = v > 0 ? '+' : '';
  return `${sign}${v}${suffix}`;
}

function fmtPostCell(posts) {
  if (!posts || !posts.length) return '—';
  return posts.map((p) => {
    const off = p.offset_h > 0 ? `+${p.offset_h}h` : `${p.offset_h}h`;
    const views = p.views != null ? `${p.views.toLocaleString('en-US')}view` : 'view未取得';
    const kind = String(p.kind || 'その他').replace(/\|/g, '｜');
    return `[${off}] ${kind}(${p.lang}・${p.media}・${p.post_type}・${views})`;
  }).join('<br>');
}

export function formatMarkdown(report) {
  const s = report.summary;
  const lines = [
    `# CSA 毎時フォロワー増減×投稿×BTC レポート（@${s.handle}）`,
    '',
    `- 生成日時: ${report.generated_at}`,
    `- 対象期間: ${s.start_jst || '—'} 〜 ${s.end_jst || '—'}（${s.total_hours}時間）`,
    `- フォロワー推移: ${s.start_followers ?? '—'} → ${s.end_followers ?? '—'}（純増減: ${fmtSigned(s.net_change)} / 増加 ${s.gain_hours}時間・減少 ${s.loss_hours}時間・横ばい ${s.flat_hours}時間）`,
    `- 突き合わせデータ: 投稿 ${s.posts_loaded}件（前後${s.window_hours}時間窓）・BTC 1時間足 ${s.btc_bars_loaded}本`,
    '',
  ];

  const changed = report.hours.filter((h) => h.delta !== null && h.delta !== 0);
  if (changed.length) {
    lines.push('## フォロワー増減があった時間帯（delta ≠ 0）', '');
    lines.push('| 日時(JST) | フォロワー | 増減 | 投稿増減 | BTC 1h変化率 | 前後' + s.window_hours + '時間の投稿（種類・画像・単独/返信・ビュー） |');
    lines.push('|---|---:|---:|---:|---:|---|');
    for (const h of changed) {
      lines.push(`| ${h.jst} | ${h.followers} | ${fmtSigned(h.delta)} | ${fmtSigned(h.tweets_delta)} | ${fmtSigned(h.btc_chg_pct, '%')} | ${fmtPostCell(h.nearby_posts)} |`);
    }
    lines.push('');
  }

  if (report.by_kind && report.by_kind.length) {
    lines.push(`## 投稿種類ごとの直後${s.window_hours}時間フォロワー増減（参考・重複あり）`, '');
    lines.push('| 種類 | 単独/返信 | 画像 | 投稿数 | 直後増減合計 | 1投稿あたり平均 | 増えた回 | 減った回 | 平均ビュー |');
    lines.push('|---|---|---|---:|---:|---:|---:|---:|---:|');
    for (const k of report.by_kind) {
      lines.push(`| ${String(k.kind).replace(/\|/g, '｜')} | ${k.post_type} | ${k.media} | ${k.posts} | ${fmtSigned(k.total_delta_after)} | ${fmtSigned(k.avg_delta_after)} | ${k.gain_posts} | ${k.loss_posts} | ${k.avg_views != null ? k.avg_views.toLocaleString('en-US') : '—'} |`);
    }
    lines.push('');
  }

  lines.push(`## 1時間ごとの一覧（全${report.hours.length}件）`, '');
  lines.push('| 日時(JST) | フォロワー | 増減 | 投稿増減 | BTC 1h変化率 | 取得元 | 前後' + s.window_hours + '時間の投稿（種類・画像・単独/返信・ビュー） |');
  lines.push('|---|---:|---:|---:|---:|---|---|');
  for (const h of report.hours) {
    lines.push(`| ${h.jst} | ${h.followers} | ${fmtSigned(h.delta)} | ${fmtSigned(h.tweets_delta)} | ${fmtSigned(h.btc_chg_pct, '%')} | ${h.source} | ${fmtPostCell(h.nearby_posts)} |`);
  }
  lines.push('');
  return lines.join('\n');
}

async function loadJsonSource(source, { adminKey = '', fetchImpl = fetch } = {}) {
  if (!source) return null;
  if (/^https?:\/\//i.test(source)) {
    const headers = { 'User-Agent': 'signal-archive-attribution/1.0', Accept: 'application/json' };
    if (adminKey) headers['x-admin-key'] = adminKey;
    const r = await fetchImpl(source, {
      headers,
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(30000) : undefined,
    });
    if (!r.ok) throw new Error(`${source.split('?')[0]} HTTP ${r.status}`);
    return r.json();
  }
  return JSON.parse(fs.readFileSync(source, 'utf8'));
}

export function parseAttributionArgs(argv = process.argv.slice(2)) {
  const site = (process.env.SITE_URL || '').replace(/\/+$/, '');
  const opts = {
    hourly: site ? `${site}/api/followers-hourly` : path.join(process.cwd(), 'x_stats', 'followers_hourly.json'),
    stats: null,
    posts: null,
    btc: null,
    noBtc: false,
    windowHours: 3,
    hours: null,
    outMd: null,
    outJson: null,
    quiet: false,
    adminKey: process.env.RX_ADMIN_KEY || '',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--hourly' && argv[i + 1]) opts.hourly = argv[++i];
    else if (a === '--stats' && argv[i + 1]) opts.stats = argv[++i];
    else if (a === '--posts' && argv[i + 1]) opts.posts = argv[++i];
    else if (a === '--btc' && argv[i + 1]) opts.btc = argv[++i];
    else if (a === '--no-btc') opts.noBtc = true;
    else if (a === '--window-hours' && argv[i + 1]) opts.windowHours = Number(argv[++i]);
    else if (a === '--hours' && argv[i + 1]) opts.hours = Number(argv[++i]);
    else if (a === '--out-md' && argv[i + 1]) opts.outMd = argv[++i];
    else if (a === '--out-json' && argv[i + 1]) opts.outJson = argv[++i];
    else if (a === '--quiet') opts.quiet = true;
  }
  return opts;
}

export async function runAttribution(opts, fetchImpl = fetch) {
  const hourlyRaw = await loadJsonSource(opts.hourly, { fetchImpl });
  const { handle, entries: allEntries } = normalizeHourlyDoc(hourlyRaw);
  const hourlyEntries = Number.isFinite(opts.hours) && opts.hours > 0 ? allEntries.slice(-opts.hours) : allEntries;

  const statsPosts = opts.stats ? normalizeStatsPosts(await loadJsonSource(opts.stats, { fetchImpl })) : [];
  const kvPosts = opts.posts ? normalizeKvPosts(await loadJsonSource(opts.posts, { adminKey: opts.adminKey, fetchImpl })) : [];
  const posts = mergePosts(statsPosts, kvPosts);

  let btcMap = new Map();
  if (!opts.noBtc && hourlyEntries.length) {
    if (opts.btc) {
      const btcRaw = JSON.parse(fs.readFileSync(opts.btc, 'utf8'));
      btcMap = buildBtcMap(btcRaw);
    } else {
      const minTs = hourlyEntries[0].ts - 3 * HOUR_MS;
      const maxTs = hourlyEntries[hourlyEntries.length - 1].ts + HOUR_MS;
      const klines = await fetchBinanceBtc1h(minTs, maxTs, fetchImpl);
      btcMap = buildBtcMap(klines);
    }
  }

  const report = buildAttribution({
    hourlyEntries,
    posts,
    btcMap,
    windowHours: Number.isFinite(opts.windowHours) ? opts.windowHours : 3,
    handle,
  });
  const markdown = formatMarkdown(report);

  if (opts.outJson) {
    fs.mkdirSync(path.dirname(path.resolve(opts.outJson)), { recursive: true });
    fs.writeFileSync(opts.outJson, JSON.stringify(report, null, 2) + '\n', 'utf8');
  }
  if (opts.outMd) {
    fs.mkdirSync(path.dirname(path.resolve(opts.outMd)), { recursive: true });
    fs.writeFileSync(opts.outMd, markdown, 'utf8');
  }
  return { report, markdown };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const opts = parseAttributionArgs();
  const { markdown } = await runAttribution(opts);
  if (!opts.quiet) console.log(markdown);
}
