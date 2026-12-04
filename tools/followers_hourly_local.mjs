#!/usr/bin/env node
// AIなし・X API費用ゼロの毎時フォロワー記録（ローカル実行・フォールバック用 / 疎通確認用）。
// Cloudflare Worker 側の定期実行が万一ブロックされた場合、Windows タスクスケジューラ等で毎時実行して
// ローカル JSON 保存、または --push で Worker (/api/admin/followers-hourly) へ登録できる。
//
// 使い方:
//   node tools/followers_hourly_local.mjs --probe                    # 取得確認のみ（保存しない）
//   node tools/followers_hourly_local.mjs                            # x_stats/followers_hourly.json に追記
//   node tools/followers_hourly_local.mjs --out path/to/hourly.json  # 保存先を指定
//   node tools/followers_hourly_local.mjs --push                     # SITE_URL + RX_ADMIN_KEY で Worker KV にも送信

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  DEFAULT_X_HANDLE, FOLLOWERS_HOURLY_MAX,
  appendHourlySnapshot, fetchPublicProfile, floorToHour,
  formatJstHour, hasHourSlot, sanitizeHandle,
} from '../public/followers-hourly.mjs';

export function parseLocalArgs(argv = process.argv.slice(2)) {
  const opts = {
    handle: process.env.X_HANDLE || DEFAULT_X_HANDLE,
    out: process.env.FOLLOWERS_LOCAL_PATH || path.join(process.cwd(), 'x_stats', 'followers_hourly.json'),
    site: (process.env.SITE_URL || '').replace(/\/+$/, ''),
    adminKey: process.env.RX_ADMIN_KEY || '',
    probe: false,
    push: false,
    force: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--probe') opts.probe = true;
    else if (a === '--push') opts.push = true;
    else if (a === '--force') opts.force = true;
    else if (a === '--handle' && argv[i + 1]) opts.handle = argv[++i];
    else if (a === '--out' && argv[i + 1]) opts.out = argv[++i];
    else if (a === '--site' && argv[i + 1]) opts.site = argv[++i].replace(/\/+$/, '');
  }
  opts.handle = sanitizeHandle(opts.handle);
  return opts;
}

export async function runLocalCapture(opts, fetchImpl = fetch, nowMs = Date.now()) {
  const handle = sanitizeHandle(opts.handle);
  let doc = { v: 1, handle, updated_at: null, last_source: null, entries: [] };
  if (!opts.probe && opts.out && fs.existsSync(opts.out)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(opts.out, 'utf8'));
      if (parsed && Array.isArray(parsed.entries)) doc = parsed;
    } catch (_) {}
  }

  if (!opts.probe && !opts.force && hasHourSlot(doc.entries, nowMs)) {
    return { ok: true, skipped: 'already_recorded', hour: formatJstHour(floorToHour(nowMs)), count: doc.entries.length, out: opts.out };
  }

  const res = await fetchPublicProfile(handle, fetchImpl);
  if (!res.ok || !res.data) {
    return { ok: false, errors: res.errors || ['fetch failed'] };
  }

  if (opts.probe) {
    return {
      ok: true,
      probe: true,
      handle,
      hour: formatJstHour(floorToHour(nowMs)),
      ...res.data,
      warnings: res.errors,
    };
  }

  const sample = { ...res.data, source: `local:${res.data.source}` };
  const { entries, latest } = appendHourlySnapshot(doc.entries, sample, nowMs, FOLLOWERS_HOURLY_MAX);
  const nextDoc = {
    v: 1,
    handle,
    updated_at: new Date(nowMs).toISOString(),
    last_source: latest.source,
    entries,
  };
  fs.mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true });
  fs.writeFileSync(opts.out, JSON.stringify(nextDoc, null, 2) + '\n', 'utf8');

  let pushed = null;
  if (opts.push) {
    if (!opts.site || !opts.adminKey) {
      pushed = { ok: false, error: 'SITE_URL and RX_ADMIN_KEY are required for --push' };
    } else {
      try {
        const r = await fetchImpl(`${opts.site}/api/admin/followers-hourly`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-admin-key': opts.adminKey, 'user-agent': 'signal-archive-followers-local/1.0' },
          body: JSON.stringify({ handle, ...latest }),
          signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(20000) : undefined,
        });
        pushed = { ok: r.ok, status: r.status };
      } catch (e) {
        pushed = { ok: false, error: String((e && e.message) || e).slice(0, 120) };
      }
    }
  }

  return { ok: true, out: opts.out, count: entries.length, latest, pushed };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const opts = parseLocalArgs();
  const result = await runLocalCapture(opts);
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exit(1);
}
