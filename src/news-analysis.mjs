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
    patterns: [/(federal reserve|fed (cut|rais|hold)|inflation|cpi\b|jobs report|recession|rate (cut|hike)|treasury yields? (jump|surge|climb|rise)|bond yields? (jump|surge|climb|rise))/i],
    dir: (t) => /rate.*cut|easing/i.test(t) ? 'bullish' : /hike|hot inflation|yields?.*(jump|surge|climb|rise)|recession/i.test(t) ? 'bearish' : 'neutral',
    base: 3,
  },
  {
    type: 'macro',
    patterns: [/(stock market selloff|market rout|stocks (fall|slide|plunge|tumble)|wall street (slides|tumbles|falls)|sell-?off)/i],
    dir: (t) => /sell-?off|rout|plunge|tumble|slide/i.test(t) ? 'bearish' : 'neutral',
    base: 3,
  },
  {
    type: 'supply-demand',
    patterns: [/(semiconductor (stocks? )?(fall|selloff|drop)|chip stocks? (fall|selloff|drop)|nvidia (shares? )?(fall|drop)|micron (shares? )?(fall|drop))/i],
    dir: () => 'bearish',
    base: 3,
  },
];

const RUMOR = /(rumor|report(ed|s)? (that|to)|sources? (say|tell|familiar)|according to people|may (buy|acquire|merge)|could (buy|acquire|merge)|exploring)/i;
const NUMBERS = /(\$[\d.]+ ?(billion|million)|[\d.]+ ?%|\d+(\.\d+)? ?(billion|million))/i;
// P1-6: denials negate the headline claim -- score as neutral, never bullish/bearish on the rumor alone.
const DENIAL = /(denie[sd]?|no plans to|no intention to|not (planning|considering)|false (report|rumor)|dismiss(es|ed) (report|rumor))/i;
// Source tiers: wire/official > major outlets > everything else. Tier affects CONFIDENCE, not materiality by itself.
const TIER1 = /(reuters|associated press|\bAP\b|bloomberg|company|press release|sec filing)/i;
const TIER2 = /(cnbc|wsj|wall street journal|financial times|barron|marketwatch|yahoo finance|investing\.com|seeking alpha)/i;
// Common words that must never match a ticker by first-word name matching.
const NAME_STOPWORDS = new Set(['arm', 'apple', 'meta', 'broadcom', 'intel', 'oracle']);
const tickerBoundaries = (t) => new RegExp(`(^|[^A-Za-z0-9])\\$?${t}([^A-Za-z0-9]|$)`);

export function matchTickers(item, watchlist) {
  const text = `${item.title} ${item.description ?? ''}`;
  const low = text.toLowerCase();
  const matched = [];
  for (const w of watchlist) {
    const fullNameHit = (w.name ?? '').length > 3 && low.includes(w.name.toLowerCase());
    const cashtagHit = new RegExp(`\\$${w.ticker}\\b`).test(text);
    const titleTickerHit = w.ticker.length >= 3 && new RegExp(`\\b${w.ticker}\\b`).test(item.title);
    const firstWord = (w.name ?? '').toLowerCase().split(' ')[0];
    const nameHit = firstWord.length > 3 && !NAME_STOPWORDS.has(firstWord) && low.includes(firstWord);
    if (fullNameHit || cashtagHit || titleTickerHit || nameHit) matched.push(w.ticker);
    else if (tickerBoundaries(w.ticker).test(text)) matched.push(w.ticker);
  }
  return matched;
}

export function classifyNews(item, watchlist) {
  const text = `${item.title} ${item.description ?? ''}`;
  const matchedTickers = matchTickers(item, watchlist);
  let best = null;
  for (const rule of RULES) {
    const hit = rule.patterns.find((p) => p.test(text));
    if (hit && (!best || rule.base > best.rule.base)) best = { rule, cue: hit.source };
  }
  const isRumor = RUMOR.test(text);
  const hasNumbers = NUMBERS.test(text);
  const denied = DENIAL.test(text);

  let type = best?.rule.type ?? 'general';
  let direction = denied ? 'neutral' : (best?.rule.dir(text) ?? 'neutral');
  let materiality = best?.rule.base ?? 1;
  if (hasNumbers) materiality += 1;
  if (denied) { materiality = Math.min(materiality, 2); }
  if (isRumor) materiality = Math.min(materiality, 2); // unverified claims capped -- this is where fake pumps live
  if (type === 'product-launch' && !hasNumbers) materiality = 1;
  if (type === 'analyst' && !hasNumbers) materiality = Math.min(materiality, 2);
  materiality = Math.max(1, Math.min(5, materiality));

  // Confidence is SEPARATE from materiality (P1-6).
  const tier = TIER1.test(item.source ?? '') || TIER1.test(item.title) ? 1 : TIER2.test(item.source ?? '') ? 2 : 3;
  const confidence = denied ? 'low (denied)' : isRumor ? 'low (rumor)' : tier === 1 ? 'high' : tier === 2 ? 'medium' : 'low';

  const scope = matchedTickers.length ? matchedTickers.join(',') : (type === 'macro' || type === 'policy-trade' ? 'SECTOR/MACRO' : 'UNMATCHED');
  return {
    type, direction, materiality, scope,
    tickers: matchedTickers,
    unverified: isRumor || denied,
    denied,
    confidence,
    hasNumbers,
    cue: best?.cue ?? 'no strong keyword match',
    source: item.source || 'unknown source',
  };
}

const MARKET_BUCKETS = [
  { label: 'Rates/inflation', re: /(federal reserve|\bfed\b|inflation|cpi\b|jobs report|treasury yields?|bond yields?|recession|rate (cut|hike|hold))/i },
  { label: 'Trade/China rules', re: /(export control|tariff|sanction|entity list|chip ban|trade tension|china restrictions?)/i },
  { label: 'Chip-sector selling', re: /(semiconductor|chip stocks?|nvidia|micron|amd|broadcom|tsmc)/i },
  { label: 'Company news', re: /(earnings|guidance|outlook|buyback|dividend|contract|acquis)/i },
  { label: 'Market-wide selling', re: /(stock market|stocks? (fall|slide|plunge|tumble)|sell-?off|market rout|wall street)/i },
];

export function marketReasonBucket(item, cls) {
  const text = `${item.title ?? ''} ${item.description ?? ''}`;
  return MARKET_BUCKETS.find((b) => b.re.test(text))?.label ?? (cls?.type === 'macro' ? 'Rates/inflation' : 'Market news');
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
