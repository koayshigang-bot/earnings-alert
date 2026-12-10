// Source-health circuit breaker (P0-3). State-tracked per source; failures degrade visibly, never silently.
export const BREAKER_THRESHOLD = 3;       // consecutive fails before opening
export const BREAKER_OPEN_MS = 60 * 60e3; // 1 hour open, then half-open probe

export function makeHealth(state) {
  state.sourceHealth = state.sourceHealth ?? {};
  const rec = (name) => (state.sourceHealth[name] ??= { lastOkAt: null, lastFailAt: null, firstFailAt: null, consecutiveFails: 0, openUntil: null, lastError: null });
  return {
    ok(name) {
      const r = rec(name);
      r.lastOkAt = new Date().toISOString(); r.consecutiveFails = 0; r.openUntil = null; r.lastError = null; r.firstFailAt = null;
    },
    fail(name, err) {
      const r = rec(name);
      const now = Date.now();
      if (r.consecutiveFails === 0) r.firstFailAt = new Date(now).toISOString();
      r.lastFailAt = new Date(now).toISOString();
      r.consecutiveFails++;
      r.lastError = String(err?.message ?? err).slice(0, 160);
      if (r.consecutiveFails >= BREAKER_THRESHOLD) r.openUntil = new Date(now + BREAKER_OPEN_MS).toISOString();
      return r;
    },
    isOpen(name, now = Date.now()) {
      const r = state.sourceHealth[name];
      if (!r?.openUntil) return false;
      if (new Date(r.openUntil).getTime() <= now) { r.openUntil = null; r.consecutiveFails = 0; return false; } // half-open probe
      return true;
    },
    degradedLines(now = Date.now()) {
      const lines = [];
      for (const [name, r] of Object.entries(state.sourceHealth)) {
        const stale = r.firstFailAt && now - new Date(r.firstFailAt).getTime() > 6 * 3600e3;
        if (r.consecutiveFails > 0 && (stale || r.openUntil)) lines.push(`${name} has been failing (${r.lastError ?? 'unknown error'}) since ${r.firstFailAt ?? 'unknown'}.`);
      }
      return lines;
    },
    summary() {
      return Object.fromEntries(Object.entries(state.sourceHealth).map(([k, v]) => [k, { fails: v.consecutiveFails, lastOkAt: v.lastOkAt }]));
    },
  };
}
