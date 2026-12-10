// News classification: type + direction + materiality 1-5. Deterministic keyword scoring -- NOT an LLM guess.
// Honesty rules: rumor/anonymous-source stories are capped and labeled UNVERIFIED; numbers required for high materiality
// on company-specific claims; an item matching no ticker is sector/macro only. Every alert prints matched cues so you can audit.

const RULES = [
  {
    type: 'guidance',
    patterns: [/guidance/i, /outlook (raised|lowered|cut|withdrawn)/i, /raises? (its )?forecast/i, /cuts? (its )?forecast/i, /lowers? (its )?forecast/i],
    dir: (t) => /lower|cut|withdraw/i.test(t) ? 'bearish' : /rais|increas|higher/i.test(t) ? 'bullish' : 'neutral',
    base: 4,
  },
  {
    type: 'buyback-dividend',
    patterns: [/buyback/i, /share repurchase/i, /stock repurchase/i, /dividend (increas|initi|rais|cut|suspend)/i, /special dividend/i],
    dir: (t) => /cut|suspend|eliminat/i.test(t) ? 'bearish' : 'bullish',
    base: 3,
  },
  {
    type: 'analyst',
    patterns: [/(upgrade|downgrade)s? (to|by)/i, /price target (rais|increas|cut|lower|slashed)/i, /initiates? (coverage|at)/i, /reiterates? (buy|sell|neutral|overweight)/i],
    dir: (t) => /upgrade|rais|increas|initiates?.*(buy|overweight)/i.test(t) ? 'bullish' : /downgrade|cut|lower|slashed/i.test(t) ? 'bearish' : 'neutral',
    base: 2,
  },
  {
    type: 'earnings',
    patterns: [/earnings/i, /quarterly (results|profit)/i, /beats? (estimates|expectations|forecasts)/i, /misses? (estimates|expectations)/i],
    dir: (t) => /miss|below|shortfall/i.test(t) ? 'bearish' : /beat|above|exceed/i.test(t) ? 'bullish' : 'neutral',
    base: 4,
  },
  {
    type: 'contract-order',
    patterns: [/(wins?|secures?|lands?|awarded) .{0,40}(contract|deal|order)/i, /(billion|multi-year) (deal|contract|order|partnership)/i, /partnership with/i],
    dir: (t) => /wins|secures|lands|awarded|partnership/i.test(t) ? 'bullish' : 'neutral',
    base: 3,
  },
  {
    type: 'supply-demand',
    patterns: [/(demand (surge|soar|weak|drop|fall)|price (increas|cut|hike)|shortage|oversupply|lead times|capex (cut|rais))/i],
    dir: (t) => /weak|drop|fall|cut|oversupply/i.test(t) ? 'bearish' : /surge|soar|increas|hike|ramp/i.test(t) ? 'bullish' : 'neutral',
    base: 3,
  },
  {
    type: 'policy-trade',
    patterns: [/(export control|export ban|tariff|sanction|entity list|chip ban|trade restriction|government (approv|block|restrict))/i],
    dir: (t) => /approv/i.test(t) ? 'bullish' : 'bearish',
    base: 3,
  },
  {
    type: 'ma-legal',
    patterns: [/(acquire|acquires|acquisition|merger|delist|spin-?off|takeover)/i, /(lawsuit|probe|investigation|recall|fraud|indict)/i],
    dir: (t) => /(lawsuit|probe|investigation|recall|fraud)/i.test(t) ? 'bearish' : 'neutral',
    base: 3,
  },
  {
    type: 'product-launch',
    patterns: [/(launch(es|ed)?|unveil|announc(es|ed)?) .{0,50}(chip|gpu|ai|processor|product|platform)/i, /roadmap/i],
    dir: () => 'neutral',
    base: 2,
  },
  {
    type: 'macro',
    patterns: [/(federal reserve|fed (cut|rais|hold)|inflation|cpi\b|jobs report|recession|rate (cut|hike))/i],
    dir: (t) => /rate.*cut|easing/i.test(t) ? 'bullish' : /hike|hot inflation/i.test(t) ? 'bearish' : 'neutral',
    base: 3,
  },
];

const RUMOR = /(rumor|report(ed|s)? (that|to)|sources? (say|tell|familiar)|according to people|may (buy|acquire|merge)|could (buy|acquire|merge)|exploring)/i;
const NUMBERS = /(\$[\d.]+ ?(billion|million)|[\d.]+ ?%|\d+(\.\d+)? ?(billion|million))/i;

export function classifyNews(item, watchlist) {
  const text = `${item.title} ${item.description ?? ''}`;
  const matchedTickers = [];
  for (const w of watchlist) {
    const firstName = (w.name ?? '').toLowerCase().split(' ')[0];
    const nameHit = firstName.length > 2 && text.toLowerCase().includes(firstName);
    const tickerHit = new RegExp(`\\b${w.ticker}\\b`).test(item.title);
    if (tickerHit || nameHit) matchedTickers.push(w.ticker);
  }
  let best = null;
  for (const rule of RULES) {
    const hit = rule.patterns.find((p) => p.test(text));
    if (hit && (!best || rule.base > best.rule.base)) best = { rule, cue: hit.source };
  }
  const isRumor = RUMOR.test(text);
  const hasNumbers = NUMBERS.test(text);

  let type = best?.rule.type ?? 'general';
  let direction = best?.rule.dir(text) ?? 'neutral';
  let materiality = best?.rule.base ?? 1;
  if (hasNumbers) materiality += 1;
  if (isRumor) materiality = Math.min(materiality, 2); // unverified claims capped -- this is where fake pumps live
  if (type === 'product-launch' && !hasNumbers) materiality = 1;
  if (type === 'analyst' && !hasNumbers) materiality = Math.min(materiality, 2);
  materiality = Math.max(1, Math.min(5, materiality));

  const scope = matchedTickers.length ? matchedTickers.join(',') : (type === 'macro' || type === 'policy-trade' ? 'SECTOR/MACRO' : 'UNMATCHED');
  return {
    type, direction, materiality, scope,
    tickers: matchedTickers,
    unverified: isRumor,
    hasNumbers,
    cue: best?.cue ?? 'no strong keyword match',
    source: item.source || 'unknown source',
  };
}

export function formatNewsAlert({ item, cls }) {
  const when = item.pubDate ? item.pubDate.toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : 'time unknown';
  return [
    `NEWS ${cls.materiality}/5 — ${cls.type} — ${cls.direction.toUpperCase()}${cls.unverified ? ' — ⚠️ UNVERIFIED/RUMOR' : ''}`,
    `Scope: ${cls.scope}`,
    `Headline: ${item.title}`,
    `Source: ${cls.source} | ${when}${cls.hasNumbers ? ' | numbers present' : ''}`,
    `Why scored: matched '${cls.cue}'${cls.unverified ? '; rumor language caps materiality at 2' : ''}`,
    item.link ? `Link: ${item.link}` : 'Link: (feed did not provide one — search the headline)',
    'Verify in the underlying filing/press release before acting. Not financial advice.',
  ].join('\n');
}

export function formatDigest(items) {
  const lines = [`📰 News digest — ${items.length} item(s) below instant-alert threshold:`];
  for (const { item, cls } of items.slice(0, 12)) {
    lines.push(`• [${cls.materiality}/5 ${cls.type} ${cls.direction}] ${cls.scope}: ${item.title} (${cls.source})`);
  }
  lines.push('Full headlines/links in the alert log. Not financial advice.');
  return lines.join('\n');
}
