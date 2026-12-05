const START = 1685577600 * 1000;
const DAY = 86400000;

async function json(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error(`${new URL(url).host} HTTP ${r.status}`);
  return r.json();
}

async function btcDaily() {
  let startTime = START, rows = [];
  while (startTime < Date.now()) {
    let page, error;
    for (const host of ['https://data-api.binance.vision', 'https://api.binance.com', 'https://api1.binance.com']) {
      try { page = await json(`${host}/api/v3/klines?symbol=BTCUSDT&interval=1d&startTime=${startTime}&limit=1000`); break; }
      catch (e) { error = e; }
    }
    if (!page) throw error;
    rows.push(...page);
    if (page.length < 1000) break;
    startTime = Number(page[page.length - 1][0]) + DAY;
  }
  return rows.map((k) => ({ t: Number(k[0]), close: Number(k[4]) }));
}

export async function fearStudy(now = Date.now()) {
  const end = Math.floor(now / 1000);
  const data = await json(`https://api.coinmarketcap.com/data-api/v3/fear-greed/chart?start=${Math.floor(START / 1000)}&end=${end}`);
  const fng = data.data.dataList.map((x) => ({ t: Number(x.timestamp) * 1000, value: Number(x.score) })).sort((a, b) => a.t - b.t);
  const alt = await json('https://api.alternative.me/fng/?limit=3');
  const altNow = alt.data.map((x) => ({ t: Number(x.timestamp) * 1000, value: Number(x.value) })).sort((a, b) => b.t - a.t)[0];
  const btc = await btcDaily();
  const atOrAfter = (t) => btc.find((x) => x.t >= t) || null;
  const rawEpisodesFor = (threshold) => {
    const episodes = [];
    for (const x of fng.filter((x) => x.value <= threshold)) {
      const last = episodes.at(-1);
      if (!last || x.t - last.lastT > 48 * 3600000) episodes.push({ t: x.t, lastT: x.t, min: x.value, days: 1 });
      else { last.lastT = x.t; last.min = Math.min(last.min, x.value); last.days++; }
    }
    return episodes;
  };
  const episodesFor = (threshold) => {
    const raw = rawEpisodesFor(threshold);
    const complete = raw.map((e) => {
      const base = atOrAfter(e.t), d7 = atOrAfter(e.t + 7 * DAY), d30 = atOrAfter(e.t + 30 * DAY);
      if (!base || !d7 || !d30) return null;
      return { t: e.t, value: e.min, days: e.days, base: base.close, d7: (d7.close / base.close - 1) * 100, d30: (d30.close / base.close - 1) * 100 };
    }).filter(Boolean);
    return { raw, complete };
  };
  const all = { 9: episodesFor(9), 15: episodesFor(15), 20: episodesFor(20) };
  const complete = all[9].complete;
  const stats = (rows, key) => {
    const values = rows.map((x) => x[key]).sort((a, b) => a - b), mid = Math.floor(values.length / 2);
    return { median: values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2, up: values.filter((x) => x > 0).length, down: values.filter((x) => x < 0).length, flat: values.filter((x) => x === 0).length };
  };
  const utcDate = (t) => new Date(t).toISOString().slice(0, 10);
  const lastFng = data.data.historicalValues.now;
  const yesterday = data.data.historicalValues.yesterday;
  const jstDay = (t) => utcDate(t + 9 * 3600000);
  const todayKey = jstDay(now), yesterdayKey = jstDay(now - DAY), prevKey = jstDay(now - 2 * DAY);
  const forDay = (key) => [...fng].reverse().find((x) => jstDay(x.t) === key);
  const todayFng = forDay(todayKey), yFng = forDay(yesterdayKey), prevDay = forDay(prevKey);
  const feb6 = complete.find((x) => utcDate(x.t + 9 * 3600000) === '2026-02-06');
  return { episodes: complete, rawEpisodes9: all[9].raw, stats7: stats(complete, 'd7'), stats30: stats(complete, 'd30'), thresholds: Object.fromEntries([9, 15, 20].map((n) => [n, { completeEpisodes: all[n].complete.length, observedEpisodes: all[n].raw.length, days: fng.filter((x) => x.value <= n).length, stats7: stats(all[n].complete, 'd7'), stats30: stats(all[n].complete, 'd30') }])), latest: complete.slice(-6).reverse(), feb6, current: { t: Number(lastFng.timestamp) * 1000, value: Number(lastFng.score) }, yesterday: yFng, prevDay, altNow, fetchedAt: now, history: { days: fng.length, start: fng[0]?.t, end: fng.at(-1)?.t } };
}
