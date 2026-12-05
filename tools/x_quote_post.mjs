import fs from 'node:fs';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import * as L from '../public/xpost-lib.js';

const x = { key: process.env.X_API_KEY, secret: process.env.X_API_SECRET, token: process.env.X_ACCESS_TOKEN, tokenSecret: process.env.X_ACCESS_SECRET };
const dry = process.env.X_DRY === '1';
const jobs = [
  { lang: 'ja', handle: 'coin_post', followers: 204989, id: '2128992437066772726', text: 'CoinPost報道：BTCは18%安となり、4万4,000ドルを下回りました。出典：@coin_post（12月5日 08:18 JST）', image: 'oneoff-out/csa-quote-ja.png' },
  { lang: 'en', handle: 'WatcherGuru', followers: 4932144, id: '2129004266320736319', text: 'Watcher Guru reported $3.65B in crypto liquidations over the prior 24 hours. Source: @WatcherGuru (Dec 5, 2026, 00:05 UTC).', image: 'oneoff-out/csa-quote-en.png' },
];
const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
function auth(method, url) {
  const o = { oauth_consumer_key: x.key, oauth_nonce: crypto.randomBytes(16).toString('hex'), oauth_signature_method: 'HMAC-SHA1', oauth_timestamp: String(Math.floor(Date.now() / 1000)), oauth_token: x.token, oauth_version: '1.0' };
  const u = new URL(url), all = { ...o }; u.searchParams.forEach((v, k) => { all[k] = v; });
  const base = [method, enc(u.origin + u.pathname), enc(Object.keys(all).sort().map((k) => enc(k) + '=' + enc(all[k])).join('&'))].join('&');
  o.oauth_signature = crypto.createHmac('sha1', enc(x.secret) + '&' + enc(x.tokenSecret)).update(base).digest('base64');
  return 'OAuth ' + Object.keys(o).map((k) => `${enc(k)}="${enc(o[k])}"`).join(', ');
}
async function request(url, method, body) {
  const r = await fetch(url, { method, headers: { authorization: auth(method, url), ...(body ? { 'content-type': 'application/json' } : {}), 'user-agent': 'csa-crash-quote/1.0' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const s = await r.text(); let j; try { j = JSON.parse(s); } catch { j = { raw: s }; }
  if (!r.ok) throw new Error(`${method} ${new URL(url).pathname} HTTP ${r.status}: ${s.slice(0, 400)}`);
  return j;
}
for (const p of jobs) {
  p.text = L.ensureBtcTags(p.text, p.lang);
  const n = L.xlen(p.text), stat = fs.statSync(p.image);
  if (n > 280) throw new Error(`${p.handle} body is ${n}/280`);
  if (!stat.size) throw new Error(`empty image: ${p.image}`);
  console.log(`[quote:${p.lang}] target=https://x.com/${p.handle}/status/${p.id} followers=${p.followers} quote_tweet_id=${p.id} image=${p.image} bytes=${stat.size} xlen=${n}/280`);
  console.log(`[quote:${p.lang}] text=${p.text}`);
  if (dry) continue;
  if (!Object.values(x).every(Boolean)) throw new Error('X API credentials are unavailable');
  const check = await request(`https://api.x.com/2/tweets/${p.id}?tweet.fields=created_at,author_id`, 'GET');
  if (!check.data?.id) throw new Error(`quote target missing: ${p.id}`);
  const media = await request('https://api.x.com/2/media/upload', 'POST', { media: fs.readFileSync(p.image).toString('base64'), media_category: 'tweet_image' });
  const mediaId = media?.data?.id;
  if (!mediaId) throw new Error(`media upload returned no id for ${p.image}`);
  const result = await request('https://api.x.com/2/tweets', 'POST', { text: p.text, quote_tweet_id: p.id, media: { media_ids: [String(mediaId)] } });
  console.log(`[quote:${p.lang}] posted id=${result.data?.id || 'missing'} target=${p.id} media=${mediaId}`);
}
