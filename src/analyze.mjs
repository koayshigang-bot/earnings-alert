// Classification + verdict. Guidance direction OUTWEIGHS headline surprise (beat+guide-down is bearish).
// Buyback classification compares against stored baseline -- this is what separates NEW news from a recycled headline.

export function surprisePct(actual, expected) {
  if (actual == null || expected == null || expected === 0) return null;
  return (actual - expected) / Math.abs(expected);
}

export function classifyBuyback(extracted, baseline) {
  const amt = extracted.mentions?.[0]?.amount ?? null;
  const hasBaseline = baseline?.authorization != null;
  if (extracted.asr) return { kind: 'asr', amount: amt, note: 'Accelerated share repurchase mentioned' };
  if (amt == null && !extracted.executed) return { kind: 'none', amount: null, note: 'No buyback amount parsed' };
  if (extracted.executed && amt == null)
    return { kind: 'execution-confirmed', amount: null, note: 'Repurchase execution language present, amount not parsed' };
  if (!hasBaseline) return { kind: 'new', amount: amt, note: 'No baseline on file -- cannot tell new vs repeat yet' };
  const prev = baseline.authorization;
  if (amt > prev * 1.05) return { kind: 'increased', amount: amt, note: `Authorization up from $${(prev / 1e9).toFixed(2)}B baseline` };
  if (amt < prev * 0.95) return { kind: 'reduced-or-remainder', amount: amt, note: `Amount below $${(prev / 1e9).toFixed(2)}B baseline (may be remaining capacity)` };
  return { kind: 'stale-repeat', amount: amt, note: `Matches $${(prev / 1e9).toFixed(2)}B baseline -- likely re-announcement, not new money` };
}

export function analyze({ parsed, consensus, baseline }) {
  const revSurp = surprisePct(parsed.revenue, consensus?.revenue);
  const epsSurp = surprisePct(parsed.eps?.eps, consensus?.eps);
  const guidance = parsed.guidance?.direction ?? 'unknown';
  const buyback = classifyBuyback(parsed.buyback ?? { mentions: [] }, baseline);

  let verdict = 'neutral';
  let materiality = 1;
  const good = [], bad = [], unknown = [];

  if (revSurp != null) (revSurp > 0.01 ? good : revSurp < -0.01 ? bad : []).push(`Revenue surprise ${(revSurp * 100).toFixed(1)}% vs consensus`);
  else unknown.push('Revenue vs consensus (not parsed or no consensus pinned)');
  if (epsSurp != null) (epsSurp > 0.02 ? good : epsSurp < -0.02 ? bad : []).push(`EPS surprise ${(epsSurp * 100).toFixed(1)}% vs consensus (${parsed.eps?.basis ?? 'basis unknown'})`);
  else unknown.push('EPS vs consensus (not parsed or basis mismatch risk)');

  if (guidance === 'raised') { good.push('Guidance RAISED — weighs heaviest'); materiality = Math.max(materiality, 4); }
  if (guidance === 'lowered') { bad.push('Guidance LOWERED — outweighs any headline beat'); materiality = Math.max(materiality, 5); verdict = verdict === 'neutral' ? 'bearish' : verdict; }
  if (guidance === 'withdrawn') { bad.push('Guidance WITHDRAWN'); materiality = 5; verdict = 'bearish'; }
  if (guidance === 'maintained') materiality = Math.max(materiality, 2);
  if (guidance === 'unknown') unknown.push('Guidance direction not parsed — check release/call');

  if (buyback.kind === 'increased' || buyback.kind === 'new') { good.push(`Buyback ${buyback.kind}: ${buyback.note}`); materiality = Math.max(materiality, 3); }
  if (buyback.kind === 'stale-repeat') bad.push(`Buyback headline appears STALE: ${buyback.note}`);
  if (buyback.kind === 'execution-confirmed') good.push(`Buyback execution confirmed: ${buyback.note}`);
  if (buyback.kind === 'asr') { good.push('ASR (accelerated share repurchase) mentioned'); materiality = Math.max(materiality, 4); }

  if (parsed.margin === 'expanded') good.push('Margin expanded');
  if (parsed.margin === 'compressed') bad.push('Margin compressed');

  if (verdict === 'neutral') {
    if (good.length > bad.length + 1) verdict = 'bullish';
    else if (bad.length > good.length + 1) verdict = 'bearish';
  }
  if ((revSurp != null && Math.abs(revSurp) > 0.05) || (epsSurp != null && Math.abs(epsSurp) > 0.1)) materiality = Math.max(materiality, 4);
  if (guidance === 'unknown' && revSurp == null && epsSurp == null) materiality = 1;

  return { verdict, materiality, revSurprise: revSurp, epsSurprise: epsSurp, guidance, buyback, good, bad, unknown };
}

export function formatSummaryLines({ ticker, name, analysis, consensusUsed, filingUrl, analogText }) {
  const L = [];
  L.push(`${ticker} (${name ?? ''}) — filing detected`);
  L.push(`Verdict: ${analysis.verdict.toUpperCase()} | Materiality: ${analysis.materiality}/5`);
  L.push(`Guidance: ${analysis.guidance}`);
  L.push(`Buyback: ${analysis.buyback.kind} — ${analysis.buyback.note}`);
  if (consensusUsed) L.push(`Consensus used: ${consensusUsed}`);
  if (analysis.good.length) L.push(`Good:\n- ${analysis.good.join('\n- ')}`);
  if (analysis.bad.length) L.push(`Bad:\n- ${analysis.bad.join('\n- ')}`);
  if (analysis.unknown.length) L.push(`Unknown (verify in filing):\n- ${analysis.unknown.join('\n- ')}`);
  if (analogText) L.push(analogText);
  if (filingUrl) L.push(`Source: ${filingUrl}`);
  L.push('Not financial advice. Verify guidance + Item 703 in the filing before acting.');
  return L.join('\n');
}
