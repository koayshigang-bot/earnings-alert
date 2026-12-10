// Persistent state: alerted keys (dedupe across ephemeral GH runs), baselines, big-move episodes, outcomes.
// Local: data/state.json (gitignored). GitHub Actions: restored/saved via actions/cache -- see workflow.
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export const emptyState = () => ({
  version: 1,
  alerted: {},        // key -> ISO timestamp first alerted
  baselines: {},      // ticker -> { authorization, remaining, sharesOutstanding, asOfDate, sourceUrl, resetReason }
  episodes: {},       // ticker -> { startedAt, peakPctAbs, lastAlertedPctAbs }
  events: [],         // historical event ledger rows (point-in-time)
  alertsLog: [],      // immutable alert records (never rewritten)
  outcomes: {},       // eventKey -> { t1, t5, t20, t60 } excess returns when resolved
  seenNews: {},       // headlineKey -> first-seen ISO (news dedupe across runs/feeds)
  newsQueue: [],      // pending sub-threshold items for the next digest (capped)
  newsCursor: 0,      // rotating ticker index for news checks
});

export function loadState(path) {
  try {
    if (!existsSync(path)) return emptyState();
    const s = JSON.parse(readFileSync(path, 'utf8'));
    return { ...emptyState(), ...s };
  } catch {
    return emptyState(); // corrupt state must degrade, not crash the poller
  }
}

export function saveState(path, state) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(state, null, 2));
}

export const alertOnce = (state, key, now = new Date()) => {
  if (state.alerted[key]) return false;
  state.alerted[key] = now.toISOString();
  return true;
};

export const eventKey = (ticker, dateEt, type) => `${ticker}|${dateEt}|${type}`;
