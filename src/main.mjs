#!/usr/bin/env node
// Earnings + buyback + big-move alerts. One pass = one GitHub Actions run (or one local invocation).
// Modes: (default) live pass | --once | --dry-run | --simulate TICKER | --backfill | --scorecard
import { join } from 'node:path';
import { config, ROOT, loadDotEnv, loadWatchlist } from './config.mjs';
import { loadState, saveState, alertOnce } from './state.mjs';
import { sendTelegram } from './telegram.mjs';
import { tickerToCik, submissionsForCik, recentFilings, fetchFilingText } from './edgar.mjs';
import { resolveSchedule, describeWhen } from './calendar.mjs';
import { parseRelease } from './parse-release.mjs';
import { analyze, formatSummaryLines } from './analyze.mjs';
import { findAnalogs, resolveOutcomes, scorecard } from './history.mjs';
import { detectBigMove, confidenceLabel, formatBigMove } from './bigmove.mjs';
import { fetchBestQuote } from './prices.mjs';
import { fetchGoogleNews, fetchYahooHeadlines, headlineKey, STANDING_QUERIES, tickerQuery } from './news.mjs';
import { classifyNews, formatNewsAlert, formatDigest } from './news-analysis.mjs';

loadDotEnv();
const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const optVal = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : null; };
const DRY = has('--dry-run');
const STATE_PATH = join(ROOT, 'data', 'state.json');
const etToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
const etDateOf = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(d);
const fmtMoney = (v) => (v == null ? 'Unknown' : `$${(v / 1e9).toFixed(2)}B`);

async function notify(state, text, logRow) {
  const r = await sendTelegram(text, { dryRun: DRY });
  state.alertsLog.push({ at: new Date().toISOString(), dryRun: DRY, ...logRow });
  return r;
}

async function simulate(ticker, state) {
  ticker = (ticker || 'MU').toUpperCase();
  const entry = loadWatchlist().find((t) => t.ticker === ticker) ?? { ticker, name: ticker, group: 'semis' };
  const fakeText =
    'Micron Technology today announced total net revenue was $11.30 billion. GAAP diluted EPS was $2.10. ' +
    'The company raised its guidance and now expects higher revenue. ' +
    'Board authorized repurchases of up to $6 billion of common stock. Gross margin expanded versus prior year.';
  const parsed = parseRelease(fakeText);
  const baseline = { authorization: 4e9 }; // smaller than fictional $6B mention -> expect INCREASED
  const analysis = analyze({ parsed, consensus: { revenue: entry.consensusRevenue, eps: entry.consensusEps }, baseline });
  const analogText = await findAnalogs({ ticker, group: entry.group, eventType: 'earnings', guidance: analysis.guidance, events: state.events }).catch(() => 'Historical analogs: unavailable in simulation');
  const text = formatSummaryLines({ ticker, name: entry.name, analysis, consensusUsed: 'SIMULATED consensus=null (unless pinned in watchlist.json)', filingUrl: '(simulated — no real filing)', analogText });
  console.log(`--- SIMULATE ${ticker} (baseline $4.00B vs fictional $6B mention) ---\n${text}`);
  await notify(state, `[SIM] ${text}`, { kind: 'simulate', ticker });
}
async function backfill(state, watchlist, cikMap) {
  console.log('Backfilling up to 3 years of earnings/buyback events from EDGAR + price history...');
  let added = 0;
  for (const entry of watchlist) {
    const cik = cikMap.get(entry.ticker);
    if (!cik) { console.warn(`No CIK for ${entry.ticker} — SEC ticker file accuracy is not guaranteed`); continue; }
    try {
      const sub = await submissionsForCik(cik);
      const rows = recentFilings(sub, ['8-K', '6-K', '10-Q', '10-K'], 40);
      for (const f of rows) {
        const key = `${entry.ticker}|${f.filingDate}|${f.form}|${f.accessionNumber}`;
        if (state.events.some((e) => e.key === key)) continue;
        let features = {};
        try {
          const text = await fetchFilingText(f);
          const p = parseRelease(text);
          features = { guidanceDirection: p.guidance.direction, revenueParsed: p.revenue, epsParsed: p.eps?.eps ?? null, buybackKind: p.buyback.mentions.length ? 'mentioned' : 'none' };
          if (p.buyback.mentions[0]) state.baselines[entry.ticker] = { ...(state.baselines[entry.ticker] ?? {}), authorization: p.buyback.mentions[0].amount, asOfDate: f.filingDate, sourceUrl: f.url, resetReason: state.baselines[entry.ticker]?.resetReason ?? null };
        } catch { features = { parseError: true }; }
        state.events.push({
          key, ticker: entry.ticker, group: entry.group, eventDate: f.filingDate,
          form: f.form, eventType: f.form.startsWith('10-') ? 'periodic-buyback-table' : 'earnings-or-material',
          announcementTime: `${f.filingDate} (filing date; wire may have crossed earlier)`,
          confirmationTime: null, features, filingUrl: f.url, rulesVersion: '1.0',
        });
        added++;
      }
    } catch (e) { console.warn(`Backfill ${entry.ticker} failed: ${e.message}`); }
  }
  const res = await resolveOutcomes(state.events);
  console.log(`Backfill done: +${added} events; outcomes resolved=${res.resolved} pending=${res.pending}`);
  console.log(scorecard(state.events));
}
async function livePass(state, watchlist, cikMap) {
  const today = etToday();
  const benchQuotes = {};
  for (const b of config.benchmarks) benchQuotes[b] = await fetchBestQuote(b).catch(() => null);

  for (const entry of watchlist) {
    const t = entry.ticker;
    // --- 1) Pre-earnings window alerts (GitHub drift tolerated via +10min window + dedupe keys) ---
    const sched = await resolveSchedule(entry, today).catch(() => null);
    if (sched?.when) {
      const minsAway = (sched.when.getTime() - Date.now()) / 60000;
      for (const w of config.preAlertWindowsMin) {
        if (minsAway > 0 && minsAway <= w + 10) {
          const key = `${t}|${etDateOf(sched.when)}|pre${w}`;
          if (alertOnce(state, key)) {
            const epsTxt = entry.consensusEps != null ? `$${entry.consensusEps} (pinned)` : sched.epsForecast != null ? `$${sched.epsForecast} (Nasdaq calendar, ${sched.noOfEsts ?? '?'} ests)` : 'Unknown';
            const revTxt = entry.consensusRevenue != null ? fmtMoney(entry.consensusRevenue) : 'Unknown (pin it in watchlist.json)';
            const base = state.baselines[t];
            const text = [
              `EARNINGS SOON — ${t} (${entry.name ?? ''})`,
              `When: ${describeWhen(sched)}`,
              `Consensus EPS: ${epsTxt} | Revenue: ${revTxt}`,
              `Prior guidance: ${entry.priorGuidance ?? 'Unknown — see last release'}`,
              `Buyback baseline: ${base?.authorization != null ? `${fmtMoney(base.authorization)} authorized${base.asOfDate ? ' as of ' + base.asOfDate : ''}` : 'none on file yet'}`,
              'Key questions: guidance direction, margins, buyback execution (Item 703). Not financial advice.',
            ].join('\n');
            await notify(state, text, { kind: 'pre-earnings', ticker: t, windowMin: w });
          }
          break;
        }
      }
    }
    // --- 2) Fresh filing detection (earnings / buyback) ---
    const cik = cikMap.get(t);
    if (cik) {
      try {
        const sub = await submissionsForCik(cik);
        const rows = recentFilings(sub, ['8-K', '6-K'], 3);
        const yesterday = etDateOf(new Date(Date.now() - 864e5));
        const fresh = rows.find((r) => r.filingDate === today || r.filingDate === yesterday);
        if (fresh) {
          const key = `${t}|${fresh.accessionNumber}|result`;
          if (!state.alerted[key]) {
            alertOnce(state, key);
            const textFiling = await fetchFilingText(fresh).catch(() => '');
            const parsed = parseRelease(textFiling);
            const consensus = { revenue: entry.consensusRevenue, eps: entry.consensusEps ?? sched?.epsForecast ?? null };
            const analysis = analyze({ parsed, consensus, baseline: state.baselines[t] });
            // Noise guard: a fresh 8-K with NOTHING parsed (no guidance/revenue/EPS/buyback) is usually not earnings.
            // Log it silently instead of sending an empty NEUTRAL alert. Set env EALERT_VERBOSE=1 to keep old behavior.
            const nothingParsed = analysis.guidance === 'unknown' && parsed.revenue == null && parsed.eps == null && !parsed.buyback.mentions.length && !parsed.buyback.asr;
            if (nothingParsed && process.env.EALERT_VERBOSE !== '1') {
              console.log(`${t} filing ${fresh.accessionNumber} (${fresh.form}, items: ${fresh.items || 'n/a'}) — nothing earnings-like parsed, suppressing alert`);
              continue;
            }
            const et = parsed.buyback.mentions.length || parsed.buyback.asr ? 'buyback-or-earnings' : 'earnings-or-material';
            const analogText = await findAnalogs({ ticker: t, group: entry.group, eventType: et, guidance: analysis.guidance, events: state.events }).catch(() => 'Historical analogs: unavailable');
            const body = formatSummaryLines({
              ticker: t, name: entry.name, analysis,
              consensusUsed: entry.consensusEps != null ? 'pinned in watchlist.json' : consensus.eps != null ? 'Nasdaq calendar epsForecast (revenue still Unknown unless pinned)' : 'none available — surprises shown as Unknown',
              filingUrl: fresh.url, analogText,
            });
            await notify(state, body, { kind: 'filing-result', ticker: t, form: fresh.form, accession: fresh.accessionNumber });
            state.events.push({
              key: `${t}|${fresh.filingDate}|${fresh.form}|${fresh.accessionNumber}`, ticker: t, group: entry.group,
              eventDate: fresh.filingDate, form: fresh.form, eventType: et,
              announcementTime: `${fresh.filingDate} (EDGAR acceptance; wire may have crossed earlier)`,
              confirmationTime: null,
              features: { guidanceDirection: analysis.guidance, buybackKind: analysis.buyback.kind, revenueParsed: parsed.revenue, epsParsed: parsed.eps?.eps ?? null },
              filingUrl: fresh.url, rulesVersion: '1.0',
            });
            if (analysis.buyback.amount != null)
              state.baselines[t] = { authorization: analysis.buyback.amount, remaining: null, sharesOutstanding: null, asOfDate: fresh.filingDate, sourceUrl: fresh.url, resetReason: state.baselines[t]?.resetReason ?? null };
          }
        }
      } catch (e) { console.warn(`${t} EDGAR check failed: ${e.message}`); }
    }
    // --- 3) Big-move detection (balanced thresholds) ---
    try {
      const det = await detectBigMove(entry, benchQuotes);
      if (det.triggered) {
        const ep = state.episodes[t];
        const escalated = !ep || Math.abs(det.quote.dayChangePct ?? 0) >= Math.abs(ep.peakPctAbs ?? 0) + 0.02;
        if (escalated) {
          const { ownFilingToday, peerFilingToday } = await import('./bigmove.mjs');
          const own = await ownFilingToday(t, cikMap).catch(() => null);
          const peer = own ? null : await peerFilingToday(entry, watchlist, cikMap).catch(() => null);
          let confidence = confidenceLabel({ ownFiling: own, excessVsBench: det.excessVsBench, excessVsSoxx: det.excessVsSoxx, group: entry.group });
          if (!own && peer && confidence.startsWith('UNEXPLAINED'))
            confidence = `LIKELY PEER-DRIVEN — ${peer.peer} filed ${peer.form} today (check supplier/customer link)`;
          const text = formatBigMove({ entry, det, confidence, filingUrl: own?.url ?? peer?.url ?? null });
          await notify(state, text, { kind: 'big-move', ticker: t, triggers: det.triggers, confidence });
          state.episodes[t] = { startedAt: ep?.startedAt ?? new Date().toISOString(), peakPctAbs: Math.abs(det.quote.dayChangePct ?? 0), lastAlertedPctAbs: Math.abs(det.quote.dayChangePct ?? 0) };
        }
      } else if (state.episodes[t] && Math.abs(det.quote.dayChangePct ?? 0) < 0.01) {
        delete state.episodes[t];
      }
    } catch (e) { console.warn(`${t} big-move check failed: ${e.message}`); }
  }
  // --- 4) ALL-NEWS layer: rotating watchlist checks + standing sector/macro queries ---
  // Rotation: ~6 tickers/run -> full 26 sweep in ~25 min at 5-min cadence. Standing queries run every pass.
  // Scoring: materiality >=4 = instant Telegram; ==3 = queued digest; <=2 = logged only. Rumor-capped items can never exceed 2.
  // FIRST-RUN SEEDING: empty seenNews would flood Telegram with a day of backlog. Seed silently;
  // afterwards only alert on items published within the last 30 min (no trading on stale news).
  try {
    const seeding = !state.seenNews || Object.keys(state.seenNews).length === 0;
    const PER_RUN = 6;
    const slice = [];
    for (let i = 0; i < PER_RUN; i++) slice.push(watchlist[(state.newsCursor + i) % watchlist.length]);
    state.newsCursor = (state.newsCursor + PER_RUN) % watchlist.length;

    const jobs = [];
    for (const e of slice) jobs.push({ label: e.ticker, run: () => fetchGoogleNews(tickerQuery(e)) });
    for (const q of STANDING_QUERIES) jobs.push({ label: 'sector', run: () => fetchGoogleNews(q) });
    jobs.push({ label: 'yahoo', run: () => fetchYahooHeadlines(slice.map((s) => s.ticker).join(',')) });

    for (const job of jobs) {
      let items = [];
      try { items = await job.run(); } catch (e) { console.warn(`news ${job.label} failed: ${e.message}`); continue; }
      for (const item of items) {
        if (item.pubDate && Date.now() - item.pubDate.getTime() > 26 * 3600e3) continue; // >26h old: stale
        const key = headlineKey(item.title);
        if (state.seenNews[key]) continue;
        state.seenNews[key] = new Date().toISOString();
        const cls = classifyNews(item, watchlist);
        const rec = { item: { title: item.title, link: item.link, source: item.source, pubDate: item.pubDate?.toISOString() ?? null }, cls };
        const freshEnough = !seeding && (!item.pubDate || Date.now() - item.pubDate.getTime() <= 30 * 60e3);
        if (seeding || !freshEnough) {
          state.alertsLog.push({ at: new Date().toISOString(), kind: 'news-seeded', type: cls.type, materiality: cls.materiality, scope: cls.scope, title: item.title });
        } else if (cls.materiality >= 4) {
          await notify(state, formatNewsAlert({ item: { ...item, pubDate: item.pubDate }, cls }), { kind: 'news-instant', ticker: cls.tickers[0] ?? null, type: cls.type, materiality: cls.materiality });
        } else if (cls.materiality === 3) {
          state.newsQueue.push(rec);
          if (state.newsQueue.length > 40) state.newsQueue.splice(0, state.newsQueue.length - 40);
        } else {
          state.alertsLog.push({ at: new Date().toISOString(), kind: 'news-logged', type: cls.type, materiality: cls.materiality, scope: cls.scope, title: item.title });
        }
      }
    }
    // Prune seen-news older than 7 days (state stays small; dedupe window is plenty)
    const cutoff = Date.now() - 7 * 864e5;
    for (const k of Object.keys(state.seenNews)) if (new Date(state.seenNews[k]).getTime() < cutoff) delete state.seenNews[k];

    // Digest: flush queue when it reaches 5 items, or at least once per run if non-empty and >=1h since last digest
    const lastDigest = [...(state.alertsLog ?? [])].reverse().find((a) => a.kind === 'news-digest')?.at;
    const digestDue = state.newsQueue.length >= 5 || (state.newsQueue.length > 0 && (!lastDigest || Date.now() - new Date(lastDigest).getTime() > 3600e3));
    if (digestDue && state.newsQueue.length) {
      const items = state.newsQueue.splice(0, state.newsQueue.length).map((r) => ({ item: { ...r.item, pubDate: r.item.pubDate ? new Date(r.item.pubDate) : null }, cls: r.cls }));
      await notify(state, formatDigest(items), { kind: 'news-digest', count: items.length });
    }
  } catch (e) { console.warn(`news layer failed (non-fatal): ${e.message}`); }
  const res = await resolveOutcomes(state.events).catch(() => ({ resolved: 0, pending: 0 }));
  if (res.resolved) console.log(`Resolved ${res.resolved} outcome windows.`);
}
async function main() {
  const watchlist = loadWatchlist();
  const state = loadState(STATE_PATH);
  const cikMap = await tickerToCik().catch(() => new Map());
  const missingCik = watchlist.filter((w) => !cikMap.has(w.ticker)).map((w) => w.ticker);
  if (missingCik.length) console.warn(`CIK not found (SEC file accuracy not guaranteed — verify manually): ${missingCik.join(', ')}`);

  if (has('--simulate')) await simulate(optVal('--simulate'), state);
  else if (has('--backfill')) await backfill(state, watchlist, cikMap);
  else if (has('--scorecard')) console.log(scorecard(state.events));
  else await livePass(state, watchlist, cikMap);

  if (!DRY) saveState(STATE_PATH, state);
  else console.log('[dry-run] state NOT saved');
}

main().catch((e) => { console.error('FATAL:', e); process.exit(1); });
