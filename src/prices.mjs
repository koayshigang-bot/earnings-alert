// Price sources (free, best-effort ONLY -- endpoints are unofficial and can break without notice):
//  - Nasdaq API: live-ish quote + earnings calendar (carries epsForecast + # of estimates)
//  - Yahoo chart API: daily history for analogs/excess returns. NOTE: Stooq tested 2026-12-11 -> 403/404 from Node. Do not rely on it.
// EVERY fetch degrades to null/[] on failure; callers must label missing data, never invent it.

const BROWSER_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
  Accept: 'application/json',
};

async function getJsonSafe(url, headers = BROWSER_HEADERS) {
  try {
    const res = await fetch(url, { headers });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

const num = (s) => {
  if (s == null) return null;
  const n = Number(String(s).replace(/[$,%]/g, '').trim());
  return Number.isFinite(n) ? n : null;
};

// Live quote: { price, dayChangePct, volume, time, source } -- null if source unavailable.
// Optional `health` (src/health.mjs): successes/failures recorded; open breakers are skipped.
export async function fetchQuote(ticker, health = null) {
  const name = 'nasdaq-quote';
  if (health?.isOpen(name)) return null;
  const j = await getJsonSafe(
    `https://api.nasdaq.com/api/quote/${encodeURIComponent(ticker)}/info?assetclass=stocks`
  );
  const p = j?.data?.primaryData;
  if (!p) { health?.fail(name, new Error('empty nasdaq payload')); return null; }
  health?.ok(name);
  return {
    price: num(p.lastSalePrice),
    dayChangePct: num(p.percentageChange) != null ? num(p.percentageChange) / 100 : null,
    volume: null,
    time: p.time != null ? String(p.time) : null,
    source: name,
  };
}

export async function fetchQuoteYahoo(ticker, health = null) {
  const name = 'yahoo-quote';
  if (health?.isOpen(name)) return null;
  const j = await getJsonSafe(
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?interval=1d&range=1d`
  );
  const meta = j?.chart?.result?.[0]?.meta;
  if (!meta || meta.regularMarketPrice == null) { health?.fail(name, new Error('empty yahoo meta')); return null; }
  health?.ok(name);
  const prev = meta.chartPreviousClose ?? meta.previousClose;
  return {
    price: meta.regularMarketPrice,
    dayChangePct: prev ? meta.regularMarketPrice / prev - 1 : null,
    volume: meta.regularMarketVolume ?? null,
    time: meta.regularMarketTime ? new Date(meta.regularMarketTime * 1000).toISOString() : null,
    source: name,
  };
}

export async function fetchQuoteCnbc(ticker, health = null) {
  const name = 'cnbc-quote';
  if (health?.isOpen(name)) return null;
  const j = await getJsonSafe(
    `https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol?symbols=${encodeURIComponent(ticker)}&requestMethod=itv&noform=1&partnerId=2&fund=1&exthrs=1&output=json`
  );
  const q = j?.FormattedQuoteResult?.FormattedQuote?.[0];
  if (!q) { health?.fail(name, new Error('empty cnbc payload')); return null; }
  health?.ok(name);
  const chgPct = num(q.change_pct);
  return {
    price: num(q.last),
    dayChangePct: chgPct != null ? chgPct / 100 : null,
    volume: num(q.volume),
    time: q.last_time ? String(q.last_time) : null,
    source: name,
  };
}

export async function fetchBestQuote(ticker, health = null) {
  return (await fetchQuoteYahoo(ticker, health)) ?? (await fetchQuote(ticker, health)) ?? (await fetchQuoteCnbc(ticker, health));
}

// Daily history: [{ date: 'YYYY-MM-DD', close, volume }] ascending. Yahoo returns adjusted closes -- split-aware.
// WARNING: spin-offs (SNDK/WDC) are NOT retroactively adjusted by Yahoo the way splits are; callers must reset baselines there.
export async function fetchDailyHistory(ticker, range = '3y', health = null) {
  const name = 'yahoo-history';
  if (health?.isOpen(name)) return [];
  const j = await getJsonSafe(
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?interval=1d&range=${range}`
  );
  const r = j?.chart?.result?.[0];
  if (!r?.timestamp) { health?.fail(name, new Error('empty history')); return []; }
  health?.ok(name);
  const closes = r.indicators?.quote?.[0]?.close ?? [];
  const volumes = r.indicators?.quote?.[0]?.volume ?? [];
  const adj = r.indicators?.adjclose?.[0]?.close ?? closes;
  return r.timestamp
    .map((ts, i) => ({
      date: new Date(ts * 1000).toISOString().slice(0, 10),
      close: adj[i] ?? closes[i] ?? null,
      volume: volumes[i] ?? null,
    }))
    .filter((d) => d.close != null);
}

// Nasdaq earnings calendar: [{ symbol, name, date, epsForecast, noOfEsts, fiscalQuarterEnding }]
export async function fetchEarningsCalendar(dateIso, health = null) {
  const name = 'nasdaq-calendar';
  if (health?.isOpen(name)) return [];
  const j = await getJsonSafe(`https://api.nasdaq.com/api/calendar/earnings?date=${dateIso}`);
  if (!j?.data?.rows) { health?.fail(name, new Error('calendar unavailable')); return []; }
  health?.ok(name);
  const rows = j.data.rows;
  return rows.map((r) => ({
    symbol: String(r.symbol ?? '').toUpperCase(),
    name: r.name ?? '',
    date: dateIso,
    time: r.time ?? null, // 'time-after-hours' | 'time-pre-market' | null (unannounced)
    epsForecast: num(r.epsForecast),
    noOfEsts: num(r.noOfEsts),
    fiscalQuarterEnding: r.fiscalQuarterEnding ?? null,
    marketCap: num(r.marketCap),
  }));
}

// Trading-day helpers (US ET sessions; weekends skipped, holidays ignored in v1 -- Yahoo series defines truth).
export const addTradingDays = (index, n) => Math.min(Math.max(index + n, 0), index);
export function indexOnOrAfter(history, dateIso) {
  const i = history.findIndex((d) => d.date >= dateIso);
  return i === -1 ? history.length - 1 : i;
}
export function pctChange(a, b) {
  if (!a || !b) return null;
  return a / b - 1;
}
