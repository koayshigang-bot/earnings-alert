// Item 703 harvester (Reg S-K): the truth table for buybacks in 10-Q/10-K.
// Verified against real NVDA 10-Q 0001045810-26-000101 text (2026-12-11 session):
//   "We repurchased 100 million ... for $22.2 billion during the third quarter ..."
//   rows: "July 27, 2026 - August 23, 2026 28.9 $ 212.96 28.9 $ 93.1" (sharesM, avg$, programSharesM, remaining$B)
// Returns null fields when absent -- never guesses. Execution is ONLY confirmed from here, not headlines.

const num = (s) => (s == null ? null : Number(String(s).replace(/,/g, '')));
const MONTHS = { january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7, august: 8, september: 9, october: 10, november: 11, december: 12 };

export function extractItem703(text) {
  const out = { found: false, rows: [], narrativeRepurchased: null, remainingAuthorization: null, programApprovals: [], note: '' };
  if (!text) return out;
  const segStart = text.search(/Issuer Purchases of Equity Securities/i);
  if (segStart < 0) { out.note = 'no Item 703 section found'; return out; }
  const seg = text.slice(segStart, segStart + 12000);
  out.found = true;

  // Narrative: "repurchased 100 million and 303 million shares ... for $22.2 billion ..."
  const narr = seg.match(/repurchased\s+([\d,]+(?:\.\d+)?)\s*million[^.]{0,120}?for\s+\$([\d,.]+)\s*billion/i);
  if (narr) out.narrativeRepurchased = { sharesApprox: num(narr[1]) * 1e6, dollars: num(narr[2]) * 1e9 };

  // Remaining authorization (several common phrasings).
  const rem = seg.match(/\$([\d,.]+)\s*billion of (?:share )?repurchase authorization remaining/i)
    || seg.match(/had[^.]{0,80}?\$([\d,.]+)\s*billion[^.]{0,80}?remaining/i);
  if (rem) out.remainingAuthorization = num(rem[1]) * 1e9;

  // Board approvals: "approved $80.0 billion and $150.0 billion in additional share repurchase authorizations"
  const apprIdx = seg.search(/share repurchase authorizations/i);
  if (apprIdx >= 0) {
    const windowText = seg.slice(Math.max(0, apprIdx - 200), apprIdx);
    for (const m of windowText.matchAll(/\$([\d,.]+)\s*billion/gi)) out.programApprovals.push(num(m[1]) * 1e9);
  }

  // Monthly rows: "Month DD, YYYY - Month DD, YYYY 28.9 $ 212.96 28.9 $ 93.1"
  const rowRe = /(January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},\s+\d{4}\s*-\s*(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},\s+\d{4}\s+([\d,.]+)\s*\$?\s*([\d,.]+)\s+([\d,.]+)\s*\$?\s*([\d,.]+)/gi;
  let m;
  while ((m = rowRe.exec(seg))) {
    const startMonth = MONTHS[m[1].toLowerCase()];
    out.rows.push({
      month: startMonth,
      totalShares: num(m[2]) * 1e6,
      avgPrice: num(m[3]),
      programShares: num(m[4]) * 1e6,
      remainingAuthorization: num(m[5]) * 1e9,
    });
    if (out.rows.length >= 12) break;
  }
  if (!out.rows.length) out.note = 'Item 703 section present but monthly table not parsed';
  else out.remainingAuthorization = out.rows[out.rows.length - 1].remainingAuthorization;
  return out;
}

// Fold a 703 result into a baseline record (pure -- testable).
export function applyItem703(baseline, t703, { filingDate, sourceUrl }) {
  const b = { ...(baseline ?? {}) };
  if (t703?.remainingAuthorization != null) b.remaining = t703.remainingAuthorization;
  if (t703?.rows?.length) {
    const last = t703.rows[t703.rows.length - 1];
    b.lastMonthSharesPurchased = last.totalShares;
    b.lastMonthAvgPrice = last.avgPrice;
    b.lastMonthProgramShares = last.programShares;
    b.item703Rows = t703.rows;
  }
  if (t703?.narrativeRepurchased) b.lastPeriodRepurchased = t703.narrativeRepurchased;
  if (t703?.programApprovals?.length) b.approvedPrograms = t703.programApprovals;
  b.asOfDate = filingDate; b.sourceUrl = sourceUrl; b.item703At = new Date().toISOString();
  return b;
}
