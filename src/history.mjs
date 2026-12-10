// Historical analogs + outcome resolution.
// Method (event-study basics): numeric excess return vs benchmark over fixed windows; NOT a vibe match.
// Fees/limits honesty: free daily closes only; same-ticker n will be tiny (show n, call it anecdotal under 8).
import { fetchDailyHistory, indexOnOrAfter, pctChange } from './prices.mjs';

export const HORIZONS = [1, 5, 20, 60];
const cache = new Map();

export async function getHistory(ticker, range = '3y') {
  if (!cache.has(ticker)) cache.set(ticker, await fetchDailyHistory(ticker, range));
  return cache.get(ticker);
}

// Excess return of ticker vs benchmark from eventIndex (first close >= eventDate, i.e. next session for after-close events).
export function excessAt(stockHist, benchHist, eventDateIso, horizon) {
  const si = indexOnOrAfter(stockHist, eventDateIso);
  const bi = indexOnOrAfter(benchHist, eventDateIso);
  if (si + horizon >= stockHist.length || bi + horizon >= benchHist.length) return null; // not enough future data yet
  const sRet = pctChange(stockHist[si + horizon].close, stockHist[si].close);
  const bRet = pctChange(benchHist[bi + horizon].close, benchHist[bi].close);
  if (sRet == null || bRet == null) return null;
  return sRet - bRet;
}

// Pre-event run-up (excess vs benchmark over prior 20/60 sessions) -- expectations already priced in?
export function preRunup(stockHist, benchHist, eventDateIso, lookback = 20) {
  const si = indexOnOrAfter(stockHist, eventDateIso);
  const bi = indexOnOrAfter(benchHist, eventDateIso);
  if (si - lookback < 0 || bi - lookback < 0) return null;
  const s = pctChange(stockHist[si].close, stockHist[si - lookback].close);
  const b = pctChange(benchHist[bi].close, benchHist[bi - lookback].close);
  return s != null && b != null ? s - b : null;
}

const median = (a) => {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};
const pct = (x) => (x == null ? 'n/a' : `${(x * 100).toFixed(1)}%`);

// Find prior events (from ledger) sharing type + guidance direction; compute their realized excess returns.
export async function findAnalogs({ ticker, group, eventType, guidance, events, benchTicker = 'SOXX', horizons = [1, 5, 20] }) {
  const bench = await getHistory(benchTicker);
  const same = [];
  const peers = [];
  const stockCache = new Map([[ticker, await getHistory(ticker)]]);
  for (const ev of events ?? []) {
    if (ev.eventType !== eventType) continue;
    if (guidance && ev.features?.guidanceDirection && ev.features.guidanceDirection !== guidance) continue;
    const isSame = ev.ticker === ticker;
    const isPeer = !isSame && ev.group === group;
    if (!isSame && !isPeer) continue;
    if (!stockCache.has(ev.ticker)) stockCache.set(ev.ticker, await getHistory(ev.ticker));
    const hist = stockCache.get(ev.ticker);
    const row = { date: ev.eventDate, ticker: ev.ticker, excess: {}, regime: ev.regime ?? 'unknown' };
    for (const h of horizons) row.excess[h] = excessAt(hist, bench, ev.eventDate, h);
    (isSame ? same : peers).push(row);
  }
  const summarize = (rows) =>
    horizons
      .map((h) => {
        const vals = rows.map((r) => r.excess[h]).filter((v) => v != null);
        if (!vals.length) return `T+${h}: no resolved data`;
        const up = vals.filter((v) => v > 0).length;
        return `T+${h}: median excess ${pct(median(vals))}, up ${up}/${vals.length}, range ${pct(Math.min(...vals))}..${pct(Math.max(...vals))}`;
      })
      .join('\n  ');
  const lines = [];
  lines.push(`Historical analogs vs ${benchTicker} (excess return):`);
  lines.push(`Same ticker ${ticker} (n=${same.length}${same.length < 8 ? ' — ANECDOTAL, not statistical' : ''}):`);
  if (same.length) lines.push(`  ${summarize(same)}`);
  lines.push(`Peer group '${group}' (n=${peers.length}):`);
  if (peers.length) lines.push(`  ${summarize(peers)}`);
  const regimes = [...new Set([...same, ...peers].map((r) => r.regime))].filter((r) => r !== 'unknown');
  if (regimes.length) lines.push(`  Regimes covered: ${regimes.join(', ')} (mismatched regimes weaken the comparison)`);
  if (!same.length && !peers.length) lines.push('  No comparable prior events in ledger yet — run --backfill');
  return lines.join('\n');
}

// Resolve outcomes for ledger events whose horizons have elapsed; returns { resolved, pending }.
export async function resolveOutcomes(events, benchTicker = 'SOXX') {
  const bench = await getHistory(benchTicker);
  const byTicker = new Map();
  let resolved = 0, pending = 0;
  for (const ev of events ?? []) {
    if (!byTicker.has(ev.ticker)) byTicker.set(ev.ticker, await getHistory(ev.ticker));
    const hist = byTicker.get(ev.ticker);
    ev.outcomes = ev.outcomes ?? {};
    for (const h of HORIZONS) {
      if (ev.outcomes[h] != null) continue;
      const v = excessAt(hist, bench, ev.eventDate, h);
      if (v != null) { ev.outcomes[h] = v; resolved++; } else pending++;
    }
    ev.preRunup20 = ev.preRunup20 ?? preRunup(hist, bench, ev.eventDate, 20);
  }
  return { resolved, pending };
}

// Gap sanity check (P2-11): flag absurd overnight gaps that suggest an unadjusted split/spin.
export function findSuspiciousGaps(hist, threshold = 0.3) {
  const gaps = [];
  for (let i = 1; i < (hist?.length ?? 0); i++) {
    const c = pctChange(hist[i].close, hist[i - 1].close);
    if (c != null && Math.abs(c) > threshold) gaps.push({ date: hist[i].date, pct: c });
  }
  return gaps;
}

// Regime stamp for new events (P2-11): bench trend over prior 60 sessions + volatility bucket.
export function regimeFor(benchHist, atIndex) {
  if (!benchHist || atIndex == null || atIndex < 60) return 'unknown';
  const up = pctChange(benchHist[atIndex].close, benchHist[atIndex - 60].close);
  const trend = up == null ? 'unknown' : up > 0.03 ? 'bench-uptrend' : up < -0.03 ? 'bench-downtrend' : 'bench-flat';
  return trend;
}

export function scorecard(events, audit = {}) {
  const rows = (events ?? []).filter((e) => e.outcomes?.[5] != null);
  if (!rows.length) return 'Accuracy scorecard: no resolved T+5 events yet.';
  const correct = rows.filter((e) => (e.features?.guidanceDirection === 'raised' ? e.outcomes[5] > 0 : e.features?.guidanceDirection === 'lowered' ? e.outcomes[5] < 0 : null)).filter((e) => e != null);
  const dirRows = rows.filter((e) => ['raised', 'lowered'].includes(e.features?.guidanceDirection));
  const dirCorrect = dirRows.filter((e) => (e.features.guidanceDirection === 'raised') === (e.outcomes[5] > 0)).length;
  const marks = Object.values(audit ?? {});
  const audited = marks.filter((m) => m === 'correct' || m === 'wrong').length;
  const auditedCorrect = marks.filter((m) => m === 'correct').length;
  return [
    'Accuracy scorecard (guidance-direction vs T+5 excess vs SOXX):',
    `Resolved events: ${rows.length}`,
    `Direction correct: ${dirRows.length ? `${dirCorrect}/${dirRows.length}` : 'n/a (no raised/lowered samples)'}`,
    audited ? `Manually audited classifications: ${auditedCorrect}/${audited} correct (your --audit-mark verdicts)` : 'Manually audited classifications: none yet — run --audit-list, then --audit-mark KEY correct|wrong (price direction alone does not prove extraction was right)',
    `Note: ${correct.length ? '' : ''}classification accuracy needs manual filing audit.`,
  ].join('\n');
}
