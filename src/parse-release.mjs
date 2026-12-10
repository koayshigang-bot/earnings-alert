// Deterministic press-release / filing text parser. NO LLM, NO guessing:
// a field that cannot be extracted confidently stays null and is reported as Unknown.

const money = (s) => {
  if (!s) return null;
  const m = String(s).replace(/,/g, '').match(/-?\d+(\.\d+)?/);
  return m ? Number(m[0]) : null;
};

function firstMatch(text, patterns) {
  for (const p of patterns) {
    const m = text.match(p);
    if (m) return m;
  }
  return null;
}

// Revenue: prose lines AND table-style "Revenue 35,400" (millions) / "net sales $X" layouts.
export function extractRevenue(text) {
  const prose = firstMatch(text, [
    /(?:total\s+)?(?:net\s+)?revenue[s]?\s+(?:was|of|were|:)?\s*\$([\d,]+(?:\.\d+)?)\s*(billion|million)/i,
    /revenue[s]?\s+of\s+\$([\d,]+(?:\.\d+)?)\s*(billion|million)/i,
    /(?:net\s+)?sales\s+(?:was|of|were|:)?\s*\$([\d,]+(?:\.\d+)?)\s*(billion|million)/i,
  ]);
  if (prose) {
    const v = money(prose[1]);
    if (v != null) return /billion/i.test(prose[2]) ? v * 1e9 : v * 1e6;
  }
  const table = text.match(/(?:total\s+)?(?:net\s+)?revenue[s]?\s+\$?([\d,]{4,})\b(?!\s*(?:billion|million|%))/i)
    || text.match(/(?:net\s+)?sales\s+\$?([\d,]{4,})\b/i);
  if (table) {
    const v = money(table[1]);
    if (v != null && v > 1000) return v * 1e6; // statements are in $ millions
  }
  return null;
}

export function extractRemainingAuthorization(text) {
  const m = text.match(/\$([\d,.]+)\s*billion of (?:share )?repurchase authorization remaining/i)
    || text.match(/\$([\d,.]+)\s*billion[^.]{0,60}?remaining[^.]{0,40}?repurchase/i);
  return m ? money(m[1]) * 1e9 : null;
}

// EPS (diluted, GAAP preferred when both present): "diluted EPS ... $X" / "net income per diluted share $X"
export function extractEps(text) {
  const gaap = firstMatch(text, [
    /(?:diluted\s+)?(?:GAAP\s+)?(?:EPS|earnings per (?:diluted )?share|income per (?:diluted )?share)[^\d$-]{0,40}\$(-?[\d.]+)/i,
  ]);
  if (gaap) return { eps: money(gaap[1]), basis: 'GAAP-ish (as labeled in release)' };
  const non = firstMatch(text, [
    /non-GAAP[^\d$-]{0,60}\$(-?[\d.]+)/i,
  ]);
  if (non) return { eps: money(non[1]), basis: 'non-GAAP' };
  return null;
}

// Guidance direction: keyword windows around "guidance/outlook/expect". Returns { direction, snippet }.
export function extractGuidance(text) {
  const windows = [];
  const re = /(guidance|outlook|we expect|expects?|forecast)/gi;
  let m;
  while ((m = re.exec(text)) && windows.length < 12) {
    windows.push(text.slice(Math.max(0, m.index - 60), m.index + 220));
  }
  const blob = windows.join(' \n ');
  const low = blob.toLowerCase();
  if (/withdraw|no longer (?:provide|expect)|suspend/.test(low))
    return { direction: 'withdrawn', snippet: pick(low, blob) };
  if (/lower|reduc|below (?:prior|previous)|decrease the outlook|now expect[s]? (?:lower|less)/.test(low))
    return { direction: 'lowered', snippet: pick(low, blob) };
  if (/rais|increas|above (?:prior|previous)|stronger than|now expect[s]? (?:higher|more)/.test(low))
    return { direction: 'raised', snippet: pick(low, blob) };
  if (/maintain|reaffirm|unchanged|on track/.test(low))
    return { direction: 'maintained', snippet: pick(low, blob) };
  return { direction: 'unknown', snippet: '' };
  function pick(l, b) {
    const i = l.search(/withdraw|lower|reduc|rais|increas|maintain|reaffirm/);
    return i >= 0 ? b.slice(Math.max(0, i - 40), i + 160).trim() : '';
  }
}

// Buyback: authorization amounts mentioned near repurchase language.
export function extractBuyback(text) {
  const out = [];
  const re = /([\d,]+(?:\.\d+)?)\s*(billion|million)\s+(?:dollars?\s+)?(?:of\s+)?(?:common\s+stock\s+)?repurchase|repurchase[s]?\s+(?:of\s+up to\s+)?\$([\d,]+(?:\.\d+)?)\s*(billion|million)/gi;
  let m;
  while ((m = re.exec(text)) && out.length < 6) {
    const amt = money(m[1] ?? m[3]);
    if (amt == null) continue;
    const unit = m[2] || m[4];
    const dollars = /billion/i.test(unit) ? amt * 1e9 : amt * 1e6;
    out.push({ amount: dollars, snippet: text.slice(Math.max(0, m.index - 80), m.index + 160).trim() });
  }
  const asr = /accelerated share repurchase|ASR/i.test(text);
  const executed = /repurchased\s+[\d,]+\s+shares|shares repurchased/i.test(text);
  return { mentions: out, asr, executed };
}

// Margin direction keywords.
export function extractMargin(text) {
  if (/gross margin[^\d]{0,60}(expanded|improved|increased|higher)|margin expansion/i.test(text)) return 'expanded';
  if (/gross margin[^\d]{0,60}(contracted|compressed|declined|lower)|margin compression/i.test(text)) return 'compressed';
  return 'unknown';
}

export function parseRelease(text) {
  const parsed = {
    revenue: extractRevenue(text),
    eps: extractEps(text),
    guidance: extractGuidance(text),
    buyback: extractBuyback(text),
    margin: extractMargin(text),
    remainingAuthorization: extractRemainingAuthorization(text),
  };
  // Parse confidence (P1-5): how much of the release we could actually read.
  const hits = [parsed.revenue != null, parsed.eps != null, parsed.guidance.direction !== 'unknown', parsed.remainingAuthorization != null].filter(Boolean).length;
  parsed.confidence = hits >= 3 ? 'high' : hits === 2 ? 'medium' : hits === 1 ? 'low' : 'none';
  return parsed;
}
