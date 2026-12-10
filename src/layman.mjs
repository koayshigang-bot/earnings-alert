// ALL user-facing wording lives here. Rule: plain everyday words first, tiny tech line last.
// Every alert carries a SPECIFIC risk line ("Risk: ...") -- never generic boilerplate alone.

export const dirWord = (d) => ({ bullish: 'looks good', bearish: 'looks bad', neutral: 'no clear direction' })[d] ?? d;
export const scoreWord = (n) => ['', 'tiny', 'small', 'medium', 'big', 'huge'][Math.max(0, Math.min(5, n))] ?? '';
export const riskLine = (specific) => `Risk: ${specific} If in doubt, wait and re-read the official announcement.`;

// User-facing 0-10 rating. Internal materiality stays 1-5 everywhere; this is display-only.
// 1->2, 2->4, 3->6, 4->8, 5->10. Rumors/denied are capped at materiality 2 internally, so they can never exceed 4/10.
export const rating10 = (m5) => ({ 1: 2, 2: 4, 3: 6, 4: 8, 5: 10 })[Math.max(1, Math.min(5, Math.round(m5 ?? 1)))] ?? 2;
export const ratingLabel = (r10) => (r10 >= 9 ? '⭐ MUST NOTICE' : r10 >= 7 ? 'Strong — read soon' : r10 >= 4 ? 'Medium — digest' : 'Weak — can ignore');
export const ratingBadge = (m5) => { const r = rating10(m5); return `${r >= 9 ? '⭐ ' : ''}${r}/10 ${ratingLabel(r)}`; };

const SIMPLE_GOOD = [
  [/^Guidance RAISED/, 'Future outlook improved.'],
  [/^Guidance LOWERED/, 'Future outlook got worse.'],
  [/^Guidance WITHDRAWN/, 'They stopped giving an outlook.'],
  [/^Revenue surprise/, 'Sales beat expectations.'],
  [/^EPS surprise/, 'Profit per share beat expectations.'],
  [/^Buyback increased/, 'Buyback plan increased.'],
  [/^Buyback new/, 'New buyback plan announced.'],
  [/^Buyback headline appears STALE/, 'Buyback headline is old news repeated — not new money.'],
  [/^Buyback execution confirmed/, 'They actually bought back shares.'],
  [/^ASR/, 'Accelerated buyback started.'],
  [/^Margin expanded$/, 'Profit margins improved.'],
  [/^Margin compressed$/, 'Profit margins shrank.'],
];
const SIMPLE_UNKNOWN = [
  [/^Revenue vs consensus/, 'Sales vs expectations — we could not read it, or no expectation was recorded.'],
  [/^EPS vs consensus/, 'Profit vs expectations — could not read it clearly.'],
  [/^Guidance direction not parsed/, 'What they expect next — could not read it clearly.'],
];
const simplify = (list) => (s) => list.find(([re]) => re.test(s))?.[1] ?? String(s);
export const laymanGoodBad = simplify(SIMPLE_GOOD);
export const laymanUnknown = simplify(SIMPLE_UNKNOWN);

export function laymanAnalogs(t) {
  if (!t) return null;
  if (/No comparable prior/.test(t)) return 'Past similar news: not enough history yet.';
  const same = t.match(/Same ticker[^\n]*\(n=(\d+)/)?.[1];
  const peer = t.match(/Peer group[^\n]*\(n=(\d+)/)?.[1];
  return `Past similar news: same company ${same ?? 0} time(s), similar companies ${peer ?? 0} time(s). Small samples — treat as a hint, not proof.${/ANECDOTAL/.test(t) ? ' Too few samples to trust.' : ''}`;
}

export function laymanSummary({ ticker, name, analysis, filingUrl, analogText, consensusUsed, itemCode, parsedConfidenceNote = null }) {
  const L = [];
  const good = analysis.good ?? [], bad = analysis.bad ?? [], unknown = analysis.unknown ?? [];
  L.push(`${ratingBadge(analysis.materiality)}: ${ticker} — ${analysis.verdict === 'bullish' ? 'looks good news' : analysis.verdict === 'bearish' ? 'looks bad news' : 'mixed / unclear news'} (${scoreWord(analysis.materiality)} size)`);
  L.push('What happened in simple words:');
  if (analysis.guidance === 'raised') L.push('• The company now expects BETTER results than before. This is the part the market cares about most.');
  else if (analysis.guidance === 'lowered') L.push('• The company now expects WORSE results than before. Even if last quarter was good, this usually hurts the share price.');
  else if (analysis.guidance === 'withdrawn') L.push('• The company stopped telling investors what to expect. That usually means trouble or big uncertainty.');
  else if (analysis.guidance === 'maintained') L.push("• The company's outlook did not change.");
  else L.push('• We could not read what the company said about the future clearly — check the announcement yourself.');
  const bk = analysis.buyback?.kind;
  if (bk === 'increased') L.push('• They increased the money set aside to buy back their own shares. Buying back shares usually helps remaining holders a little.');
  else if (bk === 'new') L.push('• They announced a new plan to buy back their own shares. This can help, but only if they actually buy.');
  else if (bk === 'stale-repeat') L.push('• The buyback headline looks like the SAME announcement repeated — no new money. Do not get excited by this one.');
  else if (bk === 'execution-confirmed') L.push('• They confirmed they actually bought back shares recently. That is stronger than just promising to.');
  else if (bk === 'asr') L.push('• They started an accelerated buyback — shares get retired quickly.');
  else if (bk === 'remaining-disclosed') L.push(`• They told us how much buyback money is left: about $${((analysis.buyback.remaining ?? 0) / 1e9).toFixed(1)}B.`);
  if (parsedConfidenceNote) L.push(parsedConfidenceNote);
  if (good.length) L.push(`Good signs:\n${good.slice(0, 3).map((g) => `• ${laymanGoodBad(g)}`).join('\n')}`);
  if (bad.length) L.push(`Warning signs:\n${bad.slice(0, 3).map((g) => `• ${laymanGoodBad(g)}`).join('\n')}`);
  if (unknown.length) L.push(`We could not tell:\n${unknown.slice(0, 2).map((u) => `• ${laymanUnknown(u)}`).join('\n')}`);
  const ana = laymanAnalogs(analogText);
  if (ana) L.push(ana);
  L.push(riskLine(
    analysis.guidance === 'lowered' || analysis.guidance === 'withdrawn'
      ? 'guidance was cut — shares often keep falling even after the first drop.'
      : analysis.materiality >= 4
        ? 'this is big news, so the price may swing a lot tonight and often overshoots before settling.'
        : 'small news like this is often already expected and the price may barely move.'
  ));
  L.push(`Details: ${name ?? ticker} filing${filingUrl ? ' ' + filingUrl : ''}${itemCode ? ` | ${itemCode}` : ''}${consensusUsed ? ` | ${consensusUsed}` : ''}${analysis.parseConfidence ? ` | parse=${analysis.parseConfidence}` : ''}`);
  L.push('Not financial advice — information only.');
  return L.join('\n');
}
export function laymanNews({ item, cls }) {
  const when = item.pubDate ? new Date(item.pubDate).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : 'time unknown';
  return [
    `${ratingBadge(cls.materiality)}: ${cls.scope === 'SECTOR/MACRO' ? 'Whole-sector' : cls.scope} news — ${scoreWord(cls.materiality)}${cls.unverified ? ' — ⚠️ NOT CONFIRMED yet' : ''}`,
    `Headline: ${item.title}`,
    `Details: type=${cls.type}, direction=${cls.direction}, source=${cls.source}, ${when}${cls.hasNumbers ? ', numbers found' : ''}, matched='${cls.cue}'${cls.unverified ? ', rumor language capped score' : ''}.`,
    riskLine(cls.unverified
      ? 'this is a rumor — rumors get denied often and can push the price the wrong way fast.'
      : cls.materiality >= 4
        ? 'big headline — price may overshoot tonight. Read the original story/filing before deciding anything.'
        : 'medium story — check whether bigger sources (Reuters/company) confirm it.'),
    item.link ? `Link: ${item.link}` : '',
    'Not financial advice — information only.',
  ].filter(Boolean).join('\n');
}

export function laymanDigest(items) {
  return [`📰 News round-up — ${items.length} item(s):`,
    ...items.slice(0, 12).map(({ item, cls }) => `• [${rating10(cls.materiality)}/10] ${cls.scope}: ${item.title} (${cls.source})`),
    'Not financial advice — information only.'].join('\n');
}

// Big-move rating: how much you should care, from the size of the move itself.
export function bigMoveRating(det) {
  const pct = Math.abs(det.quote?.dayChangePct ?? 0);
  const vol = det.volumeMultiple ?? 0;
  if (pct >= 0.06 || vol >= 3) return 5;
  if (pct >= 0.04 || vol >= 2) return 4;
  return 3;
}

export function laymanBigMove({ entry, det, confidence, filingUrl, newsLink }) {
  const L = [
    `${ratingBadge(bigMoveRating(det))}: ${entry.ticker} moved a lot today — ${det.quote.dayChangePct != null && det.quote.dayChangePct < 0 ? 'down' : 'up'} ${det.quote.dayChangePct != null ? Math.abs(det.quote.dayChangePct * 100).toFixed(1) + '%' : 'unknown amount'}`,
    `Trading activity: ${det.volumeMultiple != null ? det.volumeMultiple.toFixed(1) + '× normal pace' : 'normal'}`,
    `Likely reason: ${confidence}`,
  ];
  if (newsLink) L.push(`Related headline: ${newsLink.title} (${newsLink.source ?? 'news'})`);
  if (filingUrl) L.push(`Company filing: ${filingUrl}`);
  L.push(riskLine('big same-day moves often partly reverse tomorrow — check the reason above before reacting.'));
  L.push(`Details: price=$${det.quote.price?.toFixed(2) ?? 'n/a'}, triggers=${det.triggers.join('; ') || 'none'}, excess move=${det.excessVsBench != null ? (det.excessVsBench * 100).toFixed(2) + '%' : 'n/a'} vs ${det.benchUsed ?? 'SPY/SOXX'}, source=${det.quote.source ?? 'unknown'}.`);
  L.push('Not financial advice — information only.');
  return L.join('\n');
}

export function laymanPreEarnings({ entry, schedText, epsTxt, revTxt, prior, baseTxt }) {
  return [
    `${entry.ticker} reports results soon (${schedText}).`,
    `Expected profit per share: ${epsTxt}. Expected sales: ${revTxt}.`,
    `Last outlook they gave: ${prior ?? 'not recorded'}.`,
    `Buyback money set aside so far: ${baseTxt}.`,
    riskLine('most of the price move happens in the first minutes after results — wait for the outlook line, not just the headline.'),
    'Not financial advice — information only.',
  ].join('\n');
}

const pctText = (x, digits = 1) => (x == null ? 'unknown' : `${x < 0 ? 'down ' : 'up '}${Math.abs(x * 100).toFixed(digits)}%`);

export function laymanMarketDrop({ assessment, reasons = [], unconfirmed = [] }) {
  const L = [];
  const m5 = assessment.severity === 'extreme' ? 5 : assessment.severity === 'heavy' ? 4 : 3;
  L.push(`${ratingBadge(m5)}: 🔴 Market-wide selloff today — most watched tech/chip stocks are down (${assessment.severity} selloff) — you MUST notice this`);
  L.push('What the numbers show:');
  L.push(`• Broad market (SPY): ${pctText(assessment.spyPct)}; chip stocks (SOXX): ${pctText(assessment.soxxPct)}.`);
  L.push(`• ${assessment.downCount} of ${assessment.quotedCount} watched stocks are down; the typical watched stock is ${pctText(assessment.medianPct)}.`);
  L.push('• This looks like a market-wide problem, not one company — unless a stock fell much more than the others.');
  L.push('Likely reasons from today\'s headlines:');
  if (reasons.length) {
    for (const r of reasons.slice(0, 5)) L.push(`• ${r.bucket ?? 'Market news'}: "${r.title}" (${r.source ?? 'news'})`);
    L.push('These headlines appeared around the same time; appearing together does not prove each one caused every drop.');
  } else {
    L.push('• No clear single reason found in fresh headlines yet. Broad selling can also come from profit-taking or investors reducing risk after prices ran up.');
  }
  if (unconfirmed.length && reasons.length < 3) {
    L.push(`Not confirmed yet: "${unconfirmed[0].title}" (${unconfirmed[0].source ?? 'news'}).`);
  }
  L.push(riskLine(
    assessment.severity === 'extreme'
      ? 'this is a heavy market-wide drop — moves can snap back quickly or keep falling if more bad news follows. Avoid panic decisions from one headline.'
      : assessment.severity === 'heavy'
        ? 'market-wide drops often bounce partly, but can also continue — check whether your stock has its own company news on top of the market drop.'
        : 'a moderate market-wide drop may be normal volatility — check the reasons above and whether your stock fell more than the market.'
  ));
  L.push(`Details: severity=${assessment.severity}, quoted=${assessment.quotedCount}, down=${assessment.downCount} (${Math.round(assessment.downShare * 100)}%), median=${assessment.medianPct == null ? 'n/a' : (assessment.medianPct * 100).toFixed(2) + '%'}, SPY=${assessment.spyPct == null ? 'n/a' : (assessment.spyPct * 100).toFixed(2) + '%'}, SOXX=${assessment.soxxPct == null ? 'n/a' : (assessment.soxxPct * 100).toFixed(2) + '%'}, reasons_checked=${assessment.reasonsChecked ?? 'n/a'}.`);
  L.push('Not financial advice — information only.');
  return L.join('\n');
}

export function laymanHealth(lines) {
  return [`⚠️ Heads-up about this alert tool:`, ...lines.map((l) => `• ${l}`),
    'Your alerts may be incomplete until the source recovers. Nothing was invented — missing data stays missing.',
    'Not financial advice — information only.'].join('\n');
}

export function laymanScorecard(text) {
  const resolved = text.match(/Resolved events: (\d+)/)?.[1];
  const dir = text.match(/Direction correct: ([^\n]+)/)?.[1];
  return [
    '📊 How accurate have our alerts been?',
    resolved ? `Checked ${resolved} past results.` : 'Not enough finished results to judge yet.',
    dir && dir !== 'n/a (no raised/lowered samples)' ? `Outlook calls matched the next-week move ${dir} times.` : 'Outlook calls: not enough samples yet.',
    riskLine('past accuracy does not guarantee the next result — treat history as a track record to check, not a promise.'),
    `Details: ${text.replace(/\n/g, ' | ')}`,
    'Not financial advice — information only.',
  ].join('\n');
}
