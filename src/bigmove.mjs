// Big-move detection + reason hunting. Balanced thresholds (user-selected):
// |day| >= 3.5%  OR  |excess vs benchmark| >= 2.5%  OR  volume >= 2x expected pace.
// Confidence ladder: confirmed (own SEC filing today) > likely (peer/sector filing) > sector-driven > unexplained.
import { config } from './config.mjs';
import { fetchBestQuote, fetchDailyHistory } from './prices.mjs';
import { tickerToCik, submissionsForCik, recentFilings } from './edgar.mjs';

const pct = (x) => (x == null ? 'n/a' : `${(x >= 0 ? '+' : '') + (x * 100).toFixed(2)}%`);

// Expected volume pace: avg daily volume (last 20) * fraction of session elapsed.
function expectedPaceVolume(hist, quoteTimeIso) {
  const vols = hist.slice(-21, -1).map((d) => d.volume).filter((v) => v != null);
  if (vols.length < 5) return null;
  const avg20 = vols.reduce((a, b) => a + b, 0) / vols.length;
  const now = quoteTimeIso ? new Date(quoteTimeIso) : new Date();
  const etHour = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', hour12: false }).format(now));
  const frac = Math.min(1, Math.max(0.05, (etHour - 9.5 + (now.getMinutes()) / 60) / 6.5));
  return avg20 * frac;
}

export async function detectBigMove(entry, benchQuotes, health = null) {
  const q = await fetchBestQuote(entry.ticker, health);
  if (!q || q.price == null) return { triggered: false, reason: 'no-quote' };
  const hist = await fetchDailyHistory(entry.ticker, '3mo', health);
  const triggers = [];
  let excess = null, benchUsed = null, excessVsSoxx = null;
  for (const b of config.benchmarks) {
    const bq = benchQuotes?.[b];
    if (bq?.dayChangePct != null && q.dayChangePct != null) {
      if (b === 'SOXX') excessVsSoxx = q.dayChangePct - bq.dayChangePct;
      if (excess == null) { excess = q.dayChangePct - bq.dayChangePct; benchUsed = b; }
    }
  }
  if (q.dayChangePct != null && Math.abs(q.dayChangePct) >= config.move.pctAbs)
    triggers.push(`|day| ${pct(q.dayChangePct)} >= 3.5%`);
  if (excess != null && Math.abs(excess) >= config.move.excessAbs)
    triggers.push(`excess vs ${benchUsed} ${pct(excess)} >= 2.5%`);
  const expVol = expectedPaceVolume(hist, q.time);
  const volMult = q.volume != null && expVol ? q.volume / expVol : null;
  if (volMult != null && volMult >= config.move.volumeMultiple)
    triggers.push(`volume ${volMult.toFixed(1)}x expected pace`);
  return {
    triggered: triggers.length > 0,
    triggers,
    quote: q,
    excessVsBench: excess,
    excessVsSoxx,
    benchUsed,
    volumeMultiple: volMult,
  };
}

// Reason hunt step 2 (UPGRADE): did a same-group peer file material news today? Catches supplier/customer-led moves.
export async function peerFilingToday(entry, watchlist, cikMap, submissionsCache = new Map()) {
  const peers = watchlist.filter((w) => w.ticker !== entry.ticker && w.group === entry.group).slice(0, 6);
  for (const p of peers) {
    try {
      const cik = cikMap.get(p.ticker);
      if (!cik) continue;
      if (!submissionsCache.has(p.ticker)) submissionsCache.set(p.ticker, await submissionsForCik(cik));
      const rows = recentFilings(submissionsCache.get(p.ticker), ['8-K', '6-K'], 3);
      const isoToday = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
      const hit = rows.find((r) => r.filingDate === isoToday);
      if (hit) return { peer: p.ticker, ...hit };
    } catch { /* try next peer */ }
  }
  return null;
}

// Is there a fresh own-company filing (today/yesterday ET) that could explain it?
export async function ownFilingToday(ticker, cikMap) {
  const cik = cikMap.get(ticker);
  if (!cik) return null;
  try {
    const sub = await submissionsForCik(cik);
    const rows = recentFilings(sub, ['8-K', '6-K'], 5);
    const isoToday = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
    return rows.find((r) => r.filingDate === isoToday) ?? null;
  } catch {
    return null;
  }
}

export function confidenceLabel({ ownFiling, excessVsBench, excessVsSoxx, group, newsLink = null }) {
  const isSemi = ['semis', 'semis-foreign'].includes(group ?? '');
  if (ownFiling) return 'CONFIRMED — own-company filing today (read it)';
  if (newsLink) return 'NEWS-LINKED — a fresh headline on this ticker appeared around the move (temporal match, not proof of cause)';
  if (isSemi && excessVsSoxx != null && Math.abs(excessVsSoxx) < 0.01)
    return 'SECTOR-DRIVEN — semis/SOXX moved the same way, stock-specific excess <1%';
  if (excessVsBench != null && Math.abs(excessVsBench) < 0.01) return 'LIKELY SECTOR/MACRO — stock tracked benchmark';
  return 'UNEXPLAINED — no verified reason found yet (never guess); check wires + peer filings';
}

// P2-9: find a recent headline (last 2h) naming this ticker in the state news index.
export function findNewsLink(ticker, recentNews, withinMs = 2 * 3600e3, now = Date.now()) {
  return (recentNews ?? []).filter((n) => n.tickers?.includes(ticker) && now - new Date(n.at).getTime() <= withinMs)
    .sort((a, b) => new Date(b.at) - new Date(a.at))[0] ?? null;
}

export function formatBigMove({ entry, det, confidence, filingUrl }) {
  const L = [
    `BIG MOVE — ${entry.ticker} (${entry.name ?? ''})`,
    `Price: $${det.quote.price?.toFixed(2) ?? 'n/a'} | Day: ${pct(det.quote.dayChangePct)} | Excess vs ${det.benchUsed ?? 'SPY/SOXX'}: ${pct(det.excessVsBench)}`,
    `Volume: ${det.volumeMultiple != null ? det.volumeMultiple.toFixed(1) + 'x expected pace' : 'n/a'} | Triggers: ${det.triggers.join('; ') || 'none'}`,
    `Confidence: ${confidence}`,
  ];
  if (filingUrl) L.push(`Likely source filing: ${filingUrl}`);
  L.push('First check: guidance/buyback in the filing, sector move, then wires. Not financial advice.');
  return L.join('\n');
}
