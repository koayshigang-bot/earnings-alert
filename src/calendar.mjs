// Earnings schedule resolution per ticker.
// Priority: watchlist.expectedDate (manual pin) > Nasdaq calendar (auto, labeled) > unknown.
// Times: Nasdaq 'time-after-hours' -> 16:00 ET, 'time-pre-market' -> 07:00 ET. BOTH LABELED 'assumed' -- companies move these.
import { fetchEarningsCalendar } from './prices.mjs';

const ET_OFFSET = '-05:00'; // safe default; ET is -04:00 in DST. Caller displays local too. Keep simple v1: use Intl instead.
const fmtEt = (d) =>
  new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', dateStyle: 'medium', timeStyle: 'short' }).format(d);
const fmtLocal = (d) =>
  new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(d);

export function assumedTime(dateIso, slot) {
  // Build a Date at 16:00 / 07:00 New York time via UTC offset approximation, then verify with Intl in display.
  const hour = slot === 'pre' ? 12 : 21; // UTC hours ~ 07:00/08:00 ET and 16:00/17:00 ET across DST
  return new Date(`${dateIso}T${String(hour).padStart(2, '0')}:00:00Z`);
}

export async function resolveSchedule(entry, todayIso, health = null) {
  if (entry.expectedDate) {
    const d = new Date(entry.expectedDate);
    if (!Number.isNaN(d.getTime()))
      return { when: d, source: 'manual-pin', assumed: false, epsForecast: null, noOfEsts: null };
  }
  try {
    const rows = await fetchEarningsCalendar(todayIso, health);
    const hit = rows.find((r) => r.symbol === entry.ticker);
    if (hit) {
      const slot = hit.time === 'time-pre-market' ? 'pre' : 'after';
      return {
        when: assumedTime(hit.date, slot),
        source: 'nasdaq-calendar',
        assumed: true,
        epsForecast: hit.epsForecast,
        noOfEsts: hit.noOfEsts,
        fiscalQuarterEnding: hit.fiscalQuarterEnding,
      };
    }
  } catch {
    /* calendar down -> unknown, never crash */
  }
  return { when: null, source: 'unknown', assumed: true, epsForecast: null, noOfEsts: null };
}

export const describeWhen = (sched) =>
  !sched?.when
    ? 'Unknown — calendar unavailable, watch EDGAR'
    : `${fmtEt(sched.when)} ET (${fmtLocal(sched.when)} local) — source: ${sched.source}${sched.assumed ? ', time ASSUMED' : ''}`;
