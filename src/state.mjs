// Persistent state v2: alerted keys (dedupe), baselines, episodes, ledger, news memory, source health, audit marks.
// Durability: checksum-wrapped file, atomic write (tmp+rename), rotating backups (.bak1..3).
// GitHub Actions: primary persistence is the `state` branch (data/state.json there); actions/cache is fallback.
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, copyFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';

const checksumOf = (payload) => createHash('sha256').update(JSON.stringify(payload)).digest('hex');

export const emptyState = () => ({
  version: 2,
  alerted: {},        // key -> ISO timestamp first alerted
  baselines: {},      // ticker -> { authorization, remaining, sharesOutstanding, asOfDate, sourceUrl, resetReason }
  episodes: {},       // ticker -> { startedAt, peakPctAbs, lastAlertedPctAbs }
  events: [],         // historical event ledger rows (point-in-time)
  alertsLog: [],      // immutable alert records (never rewritten)
  outcomes: {},       // eventKey -> { t1, t5, t20, t60 } excess returns when resolved
  seenNews: {},       // headlineKey -> first-seen ISO (news dedupe across runs/feeds)
  newsQueue: [],      // pending sub-threshold items for the next digest (capped)
  newsCursor: 0,      // rotating ticker index for non-priority news checks
  recentNews: [],     // capped index of recent classified headlines (big-move reason linking, 7d)
  sourceHealth: {},   // source name -> { lastOkAt, lastFailAt, firstFailAt, consecutiveFails, openUntil, lastError }
  audit: {},          // alertId -> 'correct' | 'wrong' (manual audit marks)
  lastRunAt: null,
  lastHealthDigestAt: null,
  lastScorecardMonth: null,
});

export function pruneState(state, now = Date.now()) {
  const cutoff7d = now - 7 * 864e5;
  for (const k of Object.keys(state.seenNews ?? {}))
    if (new Date(state.seenNews[k]).getTime() < cutoff7d) delete state.seenNews[k];
  state.recentNews = (state.recentNews ?? []).filter((n) => !n.at || new Date(n.at).getTime() >= cutoff7d).slice(-200);
  if ((state.alertsLog ?? []).length > 5000) state.alertsLog = state.alertsLog.slice(-5000);
  if ((state.newsQueue ?? []).length > 40) state.newsQueue = state.newsQueue.slice(-40);
  return state;
}

function tryParseWrapped(raw) {
  const parsed = JSON.parse(raw);
  if (parsed && typeof parsed === 'object' && 'payload' in parsed && 'checksum' in parsed) {
    return checksumOf(parsed.payload) === parsed.checksum ? { state: parsed.payload, wrapped: true } : { state: null, checksumBad: true };
  }
  return { state: parsed, wrapped: false }; // legacy v1 plain file
}

export function loadState(path) {
  const attempts = [];
  for (const p of [path, `${path}.bak1`, `${path}.bak2`, `${path}.bak3`]) {
    if (!existsSync(p)) continue;
    try {
      const { state, checksumBad } = tryParseWrapped(readFileSync(p, 'utf8'));
      if (state) {
        const merged = { ...emptyState(), ...state };
        merged.version = 2;
        return { state: merged, warning: p === path ? null : `restored from backup ${p.split(/[\\/]/).pop()}`, checksumBad: false };
      }
      attempts.push(`${p}: checksum mismatch`);
    } catch (e) { attempts.push(`${p}: ${e.message}`); }
  }
  return { state: emptyState(), warning: attempts.length ? `state unreadable (${attempts.join('; ')}) — started fresh` : null, checksumBad: true };
}

export function saveState(path, state) {
  mkdirSync(dirname(path), { recursive: true });
  // Rotate backups before overwriting.
  for (let i = 3; i >= 2; i--) { const src = `${path}.bak${i - 1}`, dst = `${path}.bak${i}`; if (existsSync(src)) try { copyFileSync(src, dst); } catch {} }
  if (existsSync(path)) try { copyFileSync(path, `${path}.bak1`); } catch {}
  const payload = structuredClone ? structuredClone(state) : JSON.parse(JSON.stringify(state));
  const wrapped = { savedAt: new Date().toISOString(), checksum: checksumOf(payload), payload };
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(wrapped, null, 2));
  renameSync(tmp, path);
}

export const alertOnce = (state, key, now = new Date()) => {
  if (state.alerted[key]) return false;
  state.alerted[key] = now.toISOString();
  return true;
};

export const eventKey = (ticker, dateEt, type) => `${ticker}|${dateEt}|${type}`;
