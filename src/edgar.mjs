// SEC EDGAR client (free, official). Fair access: max 10 req/s, declared User-Agent required.
// Sequential calls with small delays keep us far under the limit for 26 tickers.
import { config } from './config.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

async function getJson(url, { browser = false } = {}) {
  const res = await fetch(url, {
    headers: {
      'User-Agent': browser ? BROWSER_UA : config.secUserAgent(),
      Accept: browser ? 'application/json' : 'application/json, text/plain, */*',
      'Accept-Encoding': 'gzip, deflate',
    },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

let tickerMapCache = null;
// SEC warns company_tickers.json accuracy is NOT guaranteed -> cross-check exchange file at setup (npm run dry-run prints mismatches).
export async function tickerToCik() {
  if (tickerMapCache) return tickerMapCache;
  const data = await getJson('https://www.sec.gov/files/company_tickers.json');
  const map = new Map();
  for (const row of Object.values(data)) map.set(row.ticker.toUpperCase(), String(row.cik_str).padStart(10, '0'));
  tickerMapCache = map;
  return map;
}

export async function submissionsForCik(cik) {
  await sleep(120);
  return getJson(`https://data.sec.gov/submissions/CIK${cik}.json`);
}

// Recent filings incl. 8-K (domestic) and 6-K (foreign private issuers: TSM, ARM). Returns normalized rows.
export function recentFilings(submissions, forms = ['8-K', '6-K'], limit = 12) {
  const r = submissions?.filings?.recent;
  if (!r) return [];
  const out = [];
  for (let i = 0; i < r.form.length && out.length < limit; i++) {
    if (!forms.includes(r.form[i])) continue;
    out.push({
      cik: submissions.cik,
      form: r.form[i],
      filingDate: r.filingDate[i],
      accessionNumber: r.accessionNumber[i],
      primaryDocument: r.primaryDocument[i],
      items: r.items?.[i] ?? '',
      url: `https://www.sec.gov/Archives/edgar/data/${Number(submissions.cik)}/${r.accessionNumber[i].replaceAll('-', '')}/${r.primaryDocument[i]}`,
    });
  }
  return out;
}

const htmlToText = (raw) =>
  raw
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#8226;|&bull;/gi, ' • ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ');

// UPGRADE (verified 2026-12-11 on AVGO 8-K 0001730168-26-000089): earnings text lives in the
// Exhibit 99.1 file, NOT the main 8-K cover document. Fetching only the cover parsed nothing.
// Strategy: list filing directory -> fetch EX-99 docs (+ main doc) -> concatenate stripped text.
export async function fetchFilingText(filing) {
  const urls = [filing.url];
  try {
    const bare = filing.accessionNumber.replaceAll('-', '');
    const dirUrl = `https://www.sec.gov/Archives/edgar/data/${Number(filing.cik ?? filing.url.match(/data\/(\d+)\//)?.[1])}/${bare}/index.json`;
    const idx = await (await fetch(dirUrl, { headers: { 'User-Agent': config.secUserAgent() } })).json();
    const names = (idx.directory?.item ?? []).map((i) => i.name).filter((n) => /ex-?99|ex99|xex99/i.test(n) && /\.html?$/.test(n));
    for (const n of names.slice(0, 2)) {
      const u = `https://www.sec.gov/Archives/edgar/data/${Number(filing.cik ?? filing.url.match(/data\/(\d+)\//)?.[1])}/${bare}/${n}`;
      if (!urls.includes(u)) urls.push(u);
    }
  } catch { /* fall back to main document only */ }
  const parts = [];
  for (const u of urls) {
    try {
      const res = await fetch(u, { headers: { 'User-Agent': config.secUserAgent(), Accept: 'text/html, text/plain' } });
      if (res.ok) parts.push(htmlToText(await res.text()));
    } catch { /* keep going */ }
  }
  if (!parts.length) throw new Error(`HTTP failure fetching filing documents for ${filing.accessionNumber}`);
  return parts.join('\n');
}

// EDGAR full-text search: catches buyback/press-release language independent of any calendar.
export async function fullTextSearch(phrase, { from, to, forms = '8-K' } = {}) {
  await sleep(120);
  const qs = new URLSearchParams({
    q: `"${phrase}"`, dateRange: 'custom',
    startdt: from, enddt: to,
    ...(forms ? { forms } : {}),
  });
  const data = await getJson(`https://efts.sec.gov/LATEST/search-index?${qs}`);
  return (data?.hits?.hits ?? []).map((h) => ({
    cik: h._source?.ciks?.[0] ?? '',
    form: h._source?.form ?? '',
    period: h._source?.period ?? '',
    urlId: h._id ?? '',
  }));
}
