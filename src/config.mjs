// Config + tiny .env loader. Node built-ins only. Secrets come from env (GitHub Secrets / local .env), NEVER source.
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

export function loadDotEnv(path = join(ROOT, '.env')) {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m || line.trimStart().startsWith('#')) continue;
    const [, k, v] = m;
    if (!(k in process.env)) process.env[k] = v.replace(/^["']|["']$/g, '');
  }
}

export function loadWatchlist(path = join(ROOT, 'watchlist.json')) {
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  return raw.tickers.map((t) => ({ ...t, ticker: String(t.ticker).toUpperCase() }));
}

export const config = {
  secUserAgent: () =>
    process.env.SEC_USER_AGENT || 'EarningsAlertBot contact@example.com',
  telegram: () => ({
    token: process.env.TELEGRAM_BOT_TOKEN || '',
    chatId: process.env.TELEGRAM_CHAT_ID || '',
  }),
  // Balanced big-move thresholds (user-selected)
  move: { pctAbs: 0.035, excessAbs: 0.025, volumeMultiple: 2.0 },
  benchmarks: ['SPY', 'SOXX'],
  // GitHub cron drifts 5-15 min: fire on window entry, not exact T-minus points.
  preAlertWindowsMin: [60, 30, 10, 2],
  resultWatchHours: 4,
  // P1-7: these tickers get news-checked every run; the rest rotate.
  priorityTickers: ['MU', 'SNDK', 'NVDA', 'INTC', 'TSLA', 'AMD', 'AVGO', 'TSM'],
  // Market-wide drop: SPY <= -1% AND >=65% of quoted watchlist down (or SOXX <= -2.5% semis-led variant).
  marketDrop: {
    spyPct: -0.01,
    soxxPct: -0.025,
    downShare: 0.65,
    minQuoted: 10,
    redAlertCooldownMs: 2 * 3600e3,
  },
};
