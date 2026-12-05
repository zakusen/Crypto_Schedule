import crypto from 'node:crypto';

const X = { key: process.env.X_API_KEY, secret: process.env.X_API_SECRET, token: process.env.X_ACCESS_TOKEN, tokenSecret: process.env.X_ACCESS_SECRET };
if (!Object.values(X).every(Boolean)) throw new Error('X API credentials are unavailable');
const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
function auth(method, url) {
  const o = { oauth_consumer_key: X.key, oauth_nonce: crypto.randomBytes(16).toString('hex'), oauth_signature_method: 'HMAC-SHA1', oauth_timestamp: String(Math.floor(Date.now() / 1000)), oauth_token: X.token, oauth_version: '1.0' };
  const u = new URL(url), all = { ...o }; u.searchParams.forEach((v, k) => { all[k] = v; });
  const base = [method, enc(u.origin + u.pathname), enc(Object.keys(all).sort().map((k) => enc(k) + '=' + enc(all[k])).join('&'))].join('&');
  o.oauth_signature = crypto.createHmac('sha1', enc(X.secret) + '&' + enc(X.tokenSecret)).update(base).digest('base64');
  return 'OAuth ' + Object.keys(o).map((k) => `${enc(k)}="${enc(o[k])}"`).join(', ');
}
async function get(url) {
  const r = await fetch(url, { headers: { authorization: auth('GET', url), 'user-agent': 'csa-crash-quote-research/1.0' } });
  const body = await r.text();
  console.log(`[research] HTTP ${r.status} GET ${new URL(url).pathname}`);
  if (!r.ok) { console.log(`[research] ERROR ${body.slice(0, 500)}`); return null; }
  return JSON.parse(body);
}
const root = 'https://api.x.com/2';
const people = new Map();
let next = '';
do {
  const url = `${root}/users/2107621298843348992/followers?user.fields=public_metrics,username,name&max_results=100${next ? `&pagination_token=${encodeURIComponent(next)}` : ''}`;
  const j = await get(url); if (!j) break;
  for (const u of j.data || []) people.set(u.username.toLowerCase(), u);
  next = j.meta?.next_token || '';
} while (next && people.size < 1000);
const top = [...people.values()].sort((a, b) => (b.public_metrics?.followers_count || 0) - (a.public_metrics?.followers_count || 0));
for (const u of top.slice(0, 100)) console.log('[research] TOP_FOLLOWER ' + JSON.stringify({ username: u.username, name: u.name, followers: u.public_metrics?.followers_count }));
const candidates = ['coin_post','CoinDeskJAPAN','neweconomy_jp','crypto_times','bitbank_inc','bitFlyer','coincheckjp','ZaifJP','SBIVC_official','WatcherGuru','WuBlockchain','Cointelegraph','CoinDesk','BitcoinMagazine','lookonchain','glassnode','DocumentingBTC','whale_alert','saylor','tier10k','BTC_Archive', ...top.slice(0, 10).map((u) => u.username)];
for (const handle of [...new Set(candidates.map((x) => x.toLowerCase()))]) {
  const found = people.get(handle);
  const u = found || (await get(`${root}/users/by/username/${encodeURIComponent(handle)}?user.fields=public_metrics,username,name`))?.data;
  if (!u || (u.public_metrics?.followers_count || 0) < 50000) continue;
  const since = '2026-12-04T15:00:00Z';
  const url = `${root}/users/${u.id}/tweets?max_results=20&start_time=${encodeURIComponent(since)}&tweet.fields=created_at,referenced_tweets,public_metrics&exclude=retweets,replies`;
  const tweets = await get(url);
  for (const t of tweets?.data || []) console.log('[research] TARGET ' + JSON.stringify({ username: u.username, followers: u.public_metrics?.followers_count, id: t.id, created_at: t.created_at, text: t.text }));
}
