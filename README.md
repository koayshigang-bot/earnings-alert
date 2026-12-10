# Earnings / Buyback / Big-Move Alerts (free stack)

GitHub Actions (every 5 min, US hours) → SEC EDGAR + Nasdaq/Yahoo → Telegram.
Covers a 26-ticker tech/AI watchlist: pre-earnings warnings, filing-result summaries,
MU-style buyback classification (new / increased / executed / stale), big-move alerts
with reason-hunting, historical analogs, and an accuracy scorecard.

> Not financial advice. This tells you *what happened and how reliable past classifications were*. It cannot tell you what any stock will do next.

## ⚠️ Read first — hard limits

- **"5 minutes before" is best-effort.** GitHub cron drifts 5–15 min under load. Alerts fire on window entry.
- **Use a PUBLIC repo for this tool** (free runners, unlimited). A private repo at this frequency (~1,000+ runs/mo windowed) fits free quota; 24/7 every-5-min does not. Never make a client/commercial site public just to save minutes — put this tool in its own repo.
- **Free prices are unofficial endpoints** (Nasdaq/Yahoo). They can break or change shape. Stooq tested blocked (403/404). Every number degrades to "Unknown," never invented.
- **Consensus:** pin your own in `watchlist.json` (TipRanks/MarketBeat free). Auto EPS forecast (Nasdaq) is a labeled fallback; revenue auto-fetch is unreliable.
- **EDGAR lags wires by minutes.** Wires cross first; EDGAR is verification. Filings also beat the 8-K sometimes by a day.

## Setup (GitHub + Telegram)

1. Push this folder to a new GitHub repo (public recommended). Default branch must contain `.github/workflows/earnings-alert.yml` — schedules only run from the default branch.
2. Telegram: message **@BotFather** → `/newbot` → copy token. Then message your bot `/start`.
3. Get your chat ID: visit `https://api.telegram.org/bot<TOKEN>/getUpdates` after /start — find `chat.id`.
4. GitHub repo → Settings → Secrets and variables → Actions → add:
   - `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`
   - `SEC_USER_AGENT` — e.g. `YourName you@example.com` (SEC fair-access requires a declared UA; 10 req/s max — this tool polls sequentially, far under)
5. Actions tab → *earnings-alert* → Run workflow → mode `dry-run` → check logs. Then `simulate`. Then `live`.
6. Edit `watchlist.json`: pin consensus revenue/EPS + prior guidance the day before each print if you want surprise math.

## Local use

```powershell
Copy-Item .env.example .env   # fill SEC_USER_AGENT / Telegram values
npm run simulate              # fictional MU test, dry-run
npm run dry-run               # one live pass, nothing sent, state not saved
npm run backfill              # build 3y event ledger + baselines from EDGAR (slow, once)
npm start                     # live pass, sends Telegram, saves state
npm test                      # node --test
```

## How it classifies

- **Guidance > headline.** Beat + lowered guidance = bearish. Miss + raised guidance ≠ automatically bearish.
- **Buybacks:** compared to stored baseline from prior filings. Same amount re-announced = `stale-repeat`. Execution language without amount = `execution-confirmed`. True execution truth is in the next 10-Q Item 703 table (total shares, avg price, shares under announced plans, remaining capacity) — check net shares outstanding, not headlines.
- **Big moves (balanced):** ≥3.5% day move, ≥2.5% excess vs SPY/SOXX, or ≥2× expected volume pace → reason hunt: own filing today (confirmed) → sector/peer move (sector-driven) → otherwise **UNEXPLAINED** (never guessed).
- **Analogs:** same-ticker first, peers second; T+1/T+5/T+20 (T+60 buybacks) excess vs SOXX; `n<8` labeled anecdotal.
- **Resets:** splits/spin-offs (e.g. SNDK/WDC) corrupt baselines — `baselines[ticker].resetReason` exists; set it manually after corporate actions and re-run `--backfill` for that ticker.

## Schedule windows (UTC cron)

`*/5 12-22 * * 1-5` covers US regular + pre/post sessions across EST/EDT. Malaysia (UTC+8, no DST): ~20:00–06:00 MYT. Post-close earnings land ~04:00–05:00 MYT — Telegram-to-phone is the point.

## Files

- `src/main.mjs` — one pass: pre-alerts → filing detection → big-move → outcomes
- `src/edgar.mjs` — submissions, filing text, full-text search (10 req/s respected)
- `src/prices.mjs` — Nasdaq quote/calendar, Yahoo history (best-effort, labeled)
- `src/parse-release.mjs` — deterministic regex parser; unparseable = Unknown
- `src/analyze.mjs` — verdicts; guidance-first; buyback-vs-baseline
- `src/history.mjs` — excess returns, analogs, scorecard
- `data/state.json` — runtime state (gitignored locally; actions/cache in CI)
