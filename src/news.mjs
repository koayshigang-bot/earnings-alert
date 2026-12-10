// Free news wires (best-effort, unofficial endpoints -- can break anytime):
//  - Google News RSS: richest free coverage, per-ticker and sector queries
//  - Yahoo Finance RSS: per-ticker headlines
// RSS here is simple to parse with regex (items have title/link/pubDate/source). No new deps.
// RATE STRATEGY: check ~6 tickers/run (rotate; full sweep ~25 min) + 3 standing sector/macro queries every run.
// 26 tickers x every 5 min = 312 req/5min would hammer free feeds and still mostly return duplicates.
import { createHash } from 'node:crypto';

const UA = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0 Safari/537.36' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const decode = (s) =>
  (s ?? '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'").replace(/&amp;/g, '&')
    .replace(/<!\[CDATA\[|\]\]>/g, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

export function parseRss(xml) {
  const items = [];
  for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)) {
    const block = m[1];
    const get = (tag) => decode(block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'))?.[1]);
    const title = get('title');
    const link = get('link');
    const pubDate = get('pubDate');
    const source = get('source');
    if (!title) continue;
    items.push({
      title,
      link,
      source: source || null,
      pubDate: pubDate ? new Date(pubDate) : null,
      description: get('description').slice(0, 400),
    });
  }
  return items;
}

// Dedupe key: normalized headline. Syndicated reprints share near-identical titles;
// word-set fingerprint catches most variants without fuzzy libraries.
export function headlineKey(title) {
  const norm = title.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
  const words = [...new Set(norm.split(' ').filter((w) => w.length > 2))].sort();
  return createHash('sha1').update(words.join(' ')).digest('hex').slice(0, 16);
}

export async function fetchGoogleNews(query) {
  const u = `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=en-US&gl=US&ceid=US:en`;
  const res = await fetch(u, { headers: UA });
  if (!res.ok) throw new Error(`GoogleNews HTTP ${res.status}`);
  return parseRss(await res.text());
}

export async function fetchYahooHeadlines(ticker) {
  const u = `https://feeds.finance.yahoo.com/rss/2.0/headline?s=${encodeURIComponent(ticker)}&region=US&lang=en-US`;
  const res = await fetch(u, { headers: UA });
  if (!res.ok) throw new Error(`YahooRSS HTTP ${res.status}`);
  return parseRss(await res.text());
}

// Priority tickers checked EVERY run (P1-7); the rest rotate.
export const PRIORITY_TICKERS = ['MU', 'SNDK', 'NVDA', 'INTC', 'TSLA', 'AMD', 'AVGO', 'TSM'];

// Standing queries checked every run (sector/macro/policy that move the whole watchlist).
export const STANDING_QUERIES = [
  '(Nvidia OR Micron OR AMD OR Broadcom OR TSMC) when:1d',
  '(semiconductor export controls OR chip tariffs OR AI chip restrictions) when:1d',
  '(Federal Reserve rate OR CPI inflation OR jobs report) stocks when:1d',
];

export const tickerQuery = (entry) => `${entry.name} ${entry.ticker} stock when:1d`;

// Extra queries used only when a market-wide drop is detected, to find the likely cause quickly.
export const MARKET_REASON_QUERIES = [
  '("stock market selloff" OR "stocks fall" OR "Wall Street slides" OR "market rout") when:1d',
  '(Federal Reserve OR inflation OR CPI OR jobs report OR Treasury yields OR recession) stocks when:1d',
  '(semiconductor stocks fall OR chip stocks selloff OR Nvidia Micron AMD Broadcom TSMC shares) when:1d',
  '(export controls OR tariffs OR China chip restrictions OR trade tensions) semiconductor stocks when:1d',
];
