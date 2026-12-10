#!/usr/bin/env node
// Earnings + buyback + big-move alerts. One pass = one GitHub Actions run (or one local invocation).
// Modes: (default) live pass | --once | --dry-run | --simulate TICKER | --backfill | --scorecard
import { join } from 'node:path';
import { config, ROOT, loadDotEnv, loadWatchlist } from './config.mjs';
import { loadState, saveState, alertOnce, pruneState } from './state.mjs';
import { sendTelegram } from './telegram.mjs';
import { tickerToCik, submissionsForCik, recentFilings, fetchFilingText } from './edgar.mjs';
import { resolveSchedule, describeWhen } from './calendar.mjs';
import { parseRelease } from './parse-release.mjs';
import { analyze, formatSummaryLines } from './analyze.mjs';
import { findAnalogs, resolveOutcomes, scorecard, regimeFor } from './history.mjs';
import { detectBigMove, confidenceLabel, findNewsLink } from './bigmove.mjs';
import { fetchBestQuote, fetchDailyHistory } from './prices.mjs';
import { fetchGoogleNews, fetchYahooHeadlines, headlineKey, STANDING_QUERIES, MARKET_REASON_QUERIES, tickerQuery, PRIORITY_TICKERS } from './news.mjs';
import { classifyNews, marketReasonBucket } from './news-analysis.mjs';
import { laymanSummary, laymanNews, laymanDigest, laymanBigMove, laymanMarketDrop, laymanPreEarnings, laymanHealth, laymanScorecard } from './layman.mjs';
import { makeHealth } from './health.mjs';
import { extractItem703, applyItem703 } from './item703.mjs';

loadDotEnv();
const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const optVal = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : null; };
const DRY = has('--dry-run');
const STATE_PATH = join(ROOT, 'data', 'state.json');
const etToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
const etDateOf = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(d);
const fmtMoney = (v) => (v == null ? 'Unknown' : `$${(v / 1e9).toFixed(2)}B`);

let HEALTH = null; // set in main() once state is loaded

async function notify(state, text, logRow) {
  const r = await sendTelegram(text, { dryRun: DRY });
  state.alertsLog.push({ at: new Date().toISOString(), dryRun: DRY, ...logRow });
  return r;
}

const isItem202 = (items) => /(^|,)2\.02(,|$)/.test(items ?? '');

// Market-wide drop assessment (pure): need benchmark quotes + per-ticker day changes.
function assessMarketDrop(benchQuotes, changes) {
  const vals = (changes ?? []).filter((x) => x != null && Number.isFinite(x));
  const quotedCount = vals.length;
  const downCount = vals.filter((x) => x < 0).length;
  const sorted = [...vals].sort((a, b) => a - b);
  const medianPct = quotedCount ? sorted[Math.floor(quotedCount / 2)] : null;
  const downShare = quotedCount ? downCount / quotedCount : 0;
  const spyPct = benchQuotes?.SPY?.dayChangePct ?? null;
  const soxxPct = benchQuotes?.SOXX?.dayChangePct ?? null;
  const cfg = config.marketDrop;
  const broad = spyPct != null && spyPct <= cfg.spyPct && downShare >= cfg.downShare && quotedCount >= cfg.minQuoted;
  const semisLed = soxxPct != null && soxxPct <= cfg.soxxPct && downShare >= cfg.downShare && quotedCount >= cfg.minQuoted;
  const worst = Math.min(spyPct ?? 0, soxxPct ?? 0, medianPct ?? 0);
  const severity = worst <= -0.03 ? 'extreme' : worst <= -0.018 ? 'heavy' : 'moderate';
  return { triggered: broad || semisLed, broad, semisLed, downCount, quotedCount, downShare, medianPct, spyPct, soxxPct, severity };
}

// Reason hunt for a market-wide drop: fresh macro/policy/sector headlines, strongest non-rumor first.
async function huntMarketReasons(state, watchlist, { sinceMs = 6 * 3600e3 } = {}) {
  const seen = new Set();
  const candidates = [];
  const add = (item, sourceQuery) => {
    const key = headlineKey(item.title);
    if (seen.has(key)) return;
    seen.add(key);
    if (item.pubDate && Date.now() - item.pubDate.getTime() > sinceMs) return;
    const cls = classifyNews(item, watchlist);
    if (cls.direction !== 'bearish' && cls.type !== 'macro' && cls.type !== 'policy-trade') return;
    candidates.push({
      title: item.title, link: item.link, source: item.source ?? sourceQuery,
      pubDate: item.pubDate?.toISOString() ?? null,
      bucket: marketReasonBucket(item, cls),
      type: cls.type, materiality: cls.materiality, confidence: cls.confidence,
      unverified: cls.unverified, tickers: cls.tickers,
    });
  };
  for (const n of state.recentNews ?? []) {
    if (Date.now() - new Date(n.at).getTime() <= sinceMs) add({ title: n.title, link: n.link, source: n.source, pubDate: new Date(n.at) }, 'recentNews');
  }
  for (const q of MARKET_REASON_QUERIES) {
    try { for (const item of await fetchGoogleNews(q)) add(item, 'Google News'); }
    catch (e) { console.warn(`market-reason query failed: ${e.message}`); HEALTH?.fail('google-news', e); }
  }
  const score = (r) => r.materiality * 10 - (r.unverified ? 15 : 0) + (r.confidence === 'high' ? 3 : r.confidence === 'medium' ? 1 : 0);
  candidates.sort((a, b) => score(b) - score(a));
  const reasons = candidates.filter((r) => !r.unverified).slice(0, 5);
  const unconfirmed = candidates.filter((r) => r.unverified).slice(0, 2);
  return { reasons, unconfirmed, checked: candidates.length };
}

// P2-10: harvest Item 703 from the newest 10-Q/10-K when it is newer than the stored baseline.
async function harvest703(state, entry, cikMap, submissionsCache) {
  const t = entry.ticker;
  const cik = cikMap.get(t);
  if (!cik) return;
  try {
    if (!submissionsCache.has(t)) submissionsCache.set(t, await submissionsForCik(cik));
    const rows = recentFilings(submissionsCache.get(t), ['10-Q', '10-K'], 2);
    const newest = rows[0];
    if (!newest) return;
    const base = state.baselines[t];
    if (base?.item703At && base.item703ForAccession === newest.accessionNumber) return;
    const text = await fetchFilingText(newest).catch(() => '');
    if (!text) return;
    const t703 = extractItem703(text);
    if (!t703.found) return;
    state.baselines[t] = applyItem703(base, t703, { filingDate: newest.filingDate, sourceUrl: newest.url });
    state.baselines[t].item703ForAccession = newest.accessionNumber;
    console.log(`${t} Item 703 harvested from ${newest.form} ${newest.filingDate}: remaining=${t703.remainingAuthorization ?? 'n/a'}, rows=${t703.rows.length}`);
  } catch (e) { console.warn(`${t} Item 703 harvest failed: ${e.message}`); }
}

// P2-11 audit modes
function auditList(state, n = 10) {
  const rows = (state.alertsLog ?? []).filter((a) => ['filing-result', 'big-move', 'news-instant'].includes(a.kind)).slice(-n * 3);
  const unmarked = rows.filter((a) => !state.audit[`${a.kind}|${a.ticker}|${a.at}`]).slice(0, n);
  if (!unmarked.length) { console.log('No unmarked alerts to audit.'); return; }
  console.log('Mark each with: node src/main.mjs --audit-mark "KIND|TICKER|ISO" correct|wrong');
  for (const a of unmarked) console.log(`${a.kind}|${a.ticker ?? ''}|${a.at}  fingerprint=${JSON.stringify(a).slice(0, 160)}`);
}
function auditMark(state, key, mark) {
  if (!key || !['correct', 'wrong'].includes(mark)) { console.error('Usage: --audit-mark "KIND|TICKER|ISO" correct|wrong'); return; }
  state.audit[key] = mark;
  console.log(`Marked ${key} = ${mark}`);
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
  const text = laymanSummary({ ticker, name: entry.name, analysis, consensusUsed: 'SIMULATED expectations (unless you pinned numbers in watchlist.json)', filingUrl: '(simulated — no real filing)', analogText, itemCode: 'SIM 8-K items=2.02' });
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
  console.log(scorecard(state.events, state.audit));
}
async function livePass(state, watchlist, cikMap) {
  const today = etToday();
  const submissionsCache = new Map();
  const benchQuotes = {};
  for (const b of config.benchmarks) benchQuotes[b] = await fetchBestQuote(b, HEALTH).catch(() => null);
  const benchHist = await fetchDailyHistory('SOXX', '6mo', HEALTH).catch(() => []);
  const dayChanges = [];

  for (const entry of watchlist) {
    const t = entry.ticker;
    // --- 1) Pre-earnings window alerts + D-1 consensus reminder (P1-8) ---
    const sched = await resolveSchedule(entry, today, HEALTH).catch(() => null);
    if (sched?.when) {
      const minsAwayD1 = (sched.when.getTime() - Date.now()) / 60000;
      const pinsMissing = entry.consensusRevenue == null && entry.consensusEps == null;
      const pinStale = entry.consensusPinnedAt && Date.now() - new Date(entry.consensusPinnedAt).getTime() > 120 * 864e5;
      if (minsAwayD1 > 0 && minsAwayD1 <= 24 * 60 && (pinsMissing || pinStale)) {
        const key = `${t}|${etDateOf(sched.when)}|pin-reminder`;
        if (alertOnce(state, key)) {
          await notify(state, [
            `${t} reports in under a day — your expected numbers are ${pinsMissing ? 'not recorded' : 'older than 120 days'}.`,
            `Open watchlist.json and pin consensusRevenue / consensusEps for ${t} (TipRanks/MarketBeat free) so surprise math is real.`,
            `Risk: without your pinned numbers we will show "Unknown" instead of guessing — safe, but less useful.`,
            `Details: pin-reminder, ${pinsMissing ? 'missing' : 'stale >120d'}, when=${describeWhen(sched)}`,
            'Not financial advice — information only.',
          ].join('\n'), { kind: 'pin-reminder', ticker: t });
        }
      }
    }
    if (sched?.when) {
      const minsAway = (sched.when.getTime() - Date.now()) / 60000;
      for (const w of config.preAlertWindowsMin) {
        if (minsAway > 0 && minsAway <= w + 10) {
          const key = `${t}|${etDateOf(sched.when)}|pre${w}`;
          if (alertOnce(state, key)) {
            const epsTxt = entry.consensusEps != null ? `$${entry.consensusEps} (pinned)` : sched.epsForecast != null ? `$${sched.epsForecast} (Nasdaq calendar, ${sched.noOfEsts ?? '?'} ests)` : 'Unknown';
            const revTxt = entry.consensusRevenue != null ? fmtMoney(entry.consensusRevenue) : 'Unknown (pin it in watchlist.json)';
            const base = state.baselines[t];
            const text = laymanPreEarnings({
              entry,
              schedText: describeWhen(sched),
              epsTxt,
              revTxt,
              prior: entry.priorGuidance,
              baseTxt: base?.remaining != null ? `${fmtMoney(base.remaining)} left (from ${base.item703At ? 'Item 703 filing' : 'announcement'})`
                : base?.authorization != null ? `${fmtMoney(base.authorization)} authorized${base.asOfDate ? ' (as of ' + base.asOfDate + ')' : ''}`
                : 'none on file yet',
            });
            await notify(state, text, { kind: 'pre-earnings', ticker: t, windowMin: w });
          }
          break;
        }
      }
    }
    // --- 2) Fresh filing detection (earnings / buyback) + Item 703 harvest ---
    const cik = cikMap.get(t);
    if (cik) {
      try {
        if (!submissionsCache.has(t)) submissionsCache.set(t, await submissionsForCik(cik));
        const sub = submissionsCache.get(t);
        await harvest703(state, entry, cikMap, submissionsCache);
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
            // Noise guard with safety override (P1-4): Item 2.02 (results of operations) ALWAYS alerts,
            // even if parsing failed -- a real print in an odd format must never vanish silently.
            const nothingParsed = analysis.guidance === 'unknown' && parsed.revenue == null && parsed.eps == null && !parsed.buyback.mentions.length && !parsed.buyback.asr;
            const inEarningsWindow = sched?.when && Math.abs(sched.when.getTime() - Date.now()) < 2 * 3600e3;
            if (nothingParsed && !isItem202(fresh.items) && !inEarningsWindow && process.env.EALERT_VERBOSE !== '1') {
              console.log(`${t} filing ${fresh.accessionNumber} (${fresh.form}, items: ${fresh.items || 'n/a'}) — nothing earnings-like parsed, suppressing alert`);
              continue;
            }
            const et = parsed.buyback.mentions.length || parsed.buyback.asr ? 'buyback-or-earnings' : 'earnings-or-material';
            const analogText = await findAnalogs({ ticker: t, group: entry.group, eventType: et, guidance: analysis.guidance, events: state.events }).catch(() => 'Historical analogs: unavailable');
            const parsedNote = analysis.parseConfidence === 'low' || analysis.parseConfidence === 'none'
              ? `⚠️ We could only partially read this announcement (parse=${analysis.parseConfidence}) — the verdict may miss the main point. Read the filing.`
              : null;
            const body = laymanSummary({
              ticker: t, name: entry.name, analysis,
              consensusUsed: entry.consensusEps != null ? 'expectations: your pinned numbers' : consensus.eps != null ? 'expectations: Nasdaq auto forecast for profit/share only (sales still Unknown unless you pin it)' : 'expectations: none recorded — surprises shown as Unknown',
              filingUrl: fresh.url, analogText, itemCode: `${fresh.form} items=${fresh.items || 'n/a'}`, parsedConfidenceNote: parsedNote,
            });
            await notify(state, body, { kind: 'filing-result', ticker: t, form: fresh.form, accession: fresh.accessionNumber });
            state.events.push({
              key: `${t}|${fresh.filingDate}|${fresh.form}|${fresh.accessionNumber}`, ticker: t, group: entry.group,
              eventDate: fresh.filingDate, form: fresh.form, eventType: et,
              announcementTime: `${fresh.filingDate} (EDGAR acceptance; wire may have crossed earlier)`,
              confirmationTime: null,
              regime: benchHist.length ? regimeFor(benchHist, benchHist.length - 1) : 'unknown',
              features: { guidanceDirection: analysis.guidance, buybackKind: analysis.buyback.kind, revenueParsed: parsed.revenue, epsParsed: parsed.eps?.eps ?? null },
              filingUrl: fresh.url, rulesVersion: '2.0',
            });
            if (analysis.buyback.amount != null)
              state.baselines[t] = { authorization: analysis.buyback.amount, remaining: null, sharesOutstanding: null, asOfDate: fresh.filingDate, sourceUrl: fresh.url, resetReason: state.baselines[t]?.resetReason ?? null };
          }
        }
      } catch (e) { console.warn(`${t} EDGAR check failed: ${e.message}`); }
    }
    // --- 3) Big-move detection (balanced thresholds) + news-linked reasons (P2-9) ---
    try {
      const { ownFilingToday, peerFilingToday } = await import('./bigmove.mjs');
      const det = await detectBigMove(entry, benchQuotes, HEALTH);
      if (det.quote?.dayChangePct != null) dayChanges.push(det.quote.dayChangePct);
      if (det.triggered) {
        const ep = state.episodes[t];
        const escalated = !ep || Math.abs(det.quote.dayChangePct ?? 0) >= Math.abs(ep.peakPctAbs ?? 0) + 0.02;
        if (escalated) {
          const own = await ownFilingToday(t, cikMap).catch(() => null);
          const newsLink = own ? null : findNewsLink(t, state.recentNews);
          const peer = own || newsLink ? null : await peerFilingToday(entry, watchlist, cikMap, submissionsCache).catch(() => null);
          let confidence = confidenceLabel({ ownFiling: own, excessVsBench: det.excessVsBench, excessVsSoxx: det.excessVsSoxx, group: entry.group, newsLink });
          if (!own && !newsLink && peer && confidence.startsWith('UNEXPLAINED'))
            confidence = `likely related to ${peer.peer} (they filed ${peer.form} today — check the supplier/customer link)`;
          const text = laymanBigMove({ entry, det, confidence, filingUrl: own?.url ?? peer?.url ?? null, newsLink });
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
    // P1-7: priority tickers every run; others rotate (6/run).
    const priority = watchlist.filter((w) => PRIORITY_TICKERS.includes(w.ticker));
    const rest = watchlist.filter((w) => !PRIORITY_TICKERS.includes(w.ticker));
    const PER_RUN = 6;
    const slice = [];
    for (let i = 0; i < PER_RUN; i++) slice.push(rest[(state.newsCursor + i) % rest.length]);
    state.newsCursor = (state.newsCursor + PER_RUN) % rest.length;
    const checkList = [...priority, ...slice];

    const jobs = [];
    for (const e of checkList) jobs.push({ label: e.ticker, run: () => fetchGoogleNews(tickerQuery(e)) });
    for (const q of STANDING_QUERIES) jobs.push({ label: 'sector', run: () => fetchGoogleNews(q) });
    jobs.push({ label: 'yahoo', run: () => fetchYahooHeadlines(checkList.map((s) => s.ticker).join(',')) });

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
        // P2-9: index every fresh classified headline for big-move reason linking.
        state.recentNews = state.recentNews ?? [];
        if (cls.materiality >= 2) state.recentNews.push({ at: new Date().toISOString(), title: item.title, source: item.source ?? null, link: item.link ?? null, tickers: cls.tickers, type: cls.type });
        const isPriorityItem = cls.tickers.some((x) => PRIORITY_TICKERS.includes(x));
        const freshWindowMs = isPriorityItem ? 45 * 60e3 : 30 * 60e3;
        const freshEnough = !seeding && (!item.pubDate || Date.now() - item.pubDate.getTime() <= freshWindowMs);
        if (seeding || !freshEnough) {
          state.alertsLog.push({ at: new Date().toISOString(), kind: 'news-seeded', type: cls.type, materiality: cls.materiality, scope: cls.scope, title: item.title });
        } else if (cls.materiality >= 4) {
          await notify(state, laymanNews({ item: { ...item, pubDate: item.pubDate }, cls }), { kind: 'news-instant', ticker: cls.tickers[0] ?? null, type: cls.type, materiality: cls.materiality });
        } else if (cls.materiality === 3) {
          state.newsQueue.push(rec);
          if (state.newsQueue.length > 40) state.newsQueue.splice(0, state.newsQueue.length - 40);
        } else {
          state.alertsLog.push({ at: new Date().toISOString(), kind: 'news-logged', type: cls.type, materiality: cls.materiality, scope: cls.scope, title: item.title });
        }
      }
    }
    pruneState(state);

    // Digest: flush queue when it reaches 5 items, or at least once per run if non-empty and >=1h since last digest
    const lastDigest = [...(state.alertsLog ?? [])].reverse().find((a) => a.kind === 'news-digest')?.at;
    const digestDue = state.newsQueue.length >= 5 || (state.newsQueue.length > 0 && (!lastDigest || Date.now() - new Date(lastDigest).getTime() > 3600e3));
    if (digestDue && state.newsQueue.length) {
      const items = state.newsQueue.splice(0, state.newsQueue.length).map((r) => ({ item: { ...r.item, pubDate: r.item.pubDate ? new Date(r.item.pubDate) : null }, cls: r.cls }));
      await notify(state, laymanDigest(items), { kind: 'news-digest', count: items.length });
    }
  } catch (e) { console.warn(`news layer failed (non-fatal): ${e.message}`); HEALTH?.fail('news-layer', e); }

  // --- 5) Market-wide red day: one reason summary instead of a flood of look-alike stock alerts ---
  try {
    const assessment = assessMarketDrop(benchQuotes, dayChanges);
    if (assessment.triggered) {
      const dayKey = `${etToday()}|market-drop`;
      const lastSent = state.alerted[dayKey] ? new Date(state.alerted[dayKey]).getTime() : 0;
      const worsened = !state.marketDropEpisode || assessment.medianPct < (state.marketDropEpisode.medianPct ?? 0) - 0.01;
      if (Date.now() - lastSent >= config.marketDrop.redAlertCooldownMs || worsened) {
        const hunt = await huntMarketReasons(state, watchlist);
        const payload = { ...assessment, reasonsChecked: hunt.checked };
        await notify(state, laymanMarketDrop({ assessment: payload, reasons: hunt.reasons, unconfirmed: hunt.unconfirmed }), {
          kind: 'market-drop', severity: assessment.severity, downCount: assessment.downCount, quotedCount: assessment.quotedCount, reasons: hunt.reasons.length,
        });
        alertOnce(state, dayKey);
        state.marketDropEpisode = { startedAt: state.marketDropEpisode?.startedAt ?? new Date().toISOString(), medianPct: assessment.medianPct, severity: assessment.severity };
      } else {
        console.log(`Market-drop alert suppressed by cooldown (last ${new Date(lastSent).toISOString()}, median ${assessment.medianPct})`);
      }
    } else if (state.marketDropEpisode && (assessment.medianPct == null || assessment.medianPct >= -0.005)) {
      delete state.marketDropEpisode;
    }
  } catch (e) { console.warn(`market-drop check failed (non-fatal): ${e.message}`); }

  const res = await resolveOutcomes(state.events).catch(() => ({ resolved: 0, pending: 0 }));
  if (res.resolved) console.log(`Resolved ${res.resolved} outcome windows.`);

  // P3: degraded-health digest (max 1/day, only when something is actually broken)
  try {
    const lines = HEALTH.degradedLines();
    const lastHealth = state.lastHealthDigestAt ? new Date(state.lastHealthDigestAt).getTime() : 0;
    if (lines.length && Date.now() - lastHealth > 24 * 3600e3) {
      await notify(state, laymanHealth(lines), { kind: 'health-digest', lines: lines.length });
      state.lastHealthDigestAt = new Date().toISOString();
    }
  } catch {}
  // Monthly accuracy scorecard
  try {
    const month = new Date().toISOString().slice(0, 7);
    if (state.lastScorecardMonth !== month && (state.events ?? []).some((e) => e.outcomes?.[5] != null)) {
      await notify(state, laymanScorecard(scorecard(state.events, state.audit)), { kind: 'scorecard-monthly', month });
      state.lastScorecardMonth = month;
    }
  } catch {}
}
async function main() {
  const watchlist = loadWatchlist();
  const { state, warning } = loadState(STATE_PATH);
  HEALTH = makeHealth(state);
  state.lastRunAt = new Date().toISOString();
  if (warning && !DRY) {
    // Visible degradation, once per distinct warning (dedupe by message).
    const key = `state-warning|${warning}`;
    if (alertOnce(state, key)) await notify(state, laymanHealth([`Saved alert memory had a problem: ${warning}. Continuing with backups or a fresh memory — some past alerts may repeat once.`]), { kind: 'state-warning', warning });
  }
  const cikMap = await tickerToCik().catch(() => { HEALTH.fail('edgar-tickers', new Error('unavailable')); return new Map(); });
  if (cikMap.size) HEALTH.ok('edgar-tickers');
  const missingCik = watchlist.filter((w) => !cikMap.has(w.ticker)).map((w) => w.ticker);
  if (missingCik.length) console.warn(`CIK not found (SEC file accuracy not guaranteed — verify manually): ${missingCik.join(', ')}`);

  if (has('--simulate')) await simulate(optVal('--simulate'), state);
  else if (has('--backfill')) await backfill(state, watchlist, cikMap);
  else if (has('--scorecard')) console.log(scorecard(state.events, state.audit));
  else if (has('--audit-list')) auditList(state);
  else if (has('--audit-mark')) auditMark(state, optVal('--audit-mark'), args[args.indexOf('--audit-mark') + 2]);
  else await livePass(state, watchlist, cikMap);

  pruneState(state);
  if (!DRY) saveState(STATE_PATH, state);
  else console.log('[dry-run] state NOT saved');
}

main().catch((e) => { console.error('FATAL:', e); process.exit(1); });
