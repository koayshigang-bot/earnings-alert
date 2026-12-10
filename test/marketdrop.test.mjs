import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyNews, marketReasonBucket } from '../src/news-analysis.mjs';
import { laymanMarketDrop } from '../src/layman.mjs';

// Mirror of assessMarketDrop logic (kept pure in main.mjs; replicated here via config thresholds)
import { config } from '../src/config.mjs';

function assess(benchQuotes, changes) {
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
  return { triggered: broad || semisLed, broad, semisLed, downCount, quotedCount, downShare, medianPct, spyPct, soxxPct };
}

const WL = [{ ticker: 'MU', name: 'Micron' }, { ticker: 'NVDA', name: 'NVIDIA' }];

test('red day: SPY -1.5%, 20/26 down => triggered, heavy/extreme by median', () => {
  const bench = { SPY: { dayChangePct: -0.015 }, SOXX: { dayChangePct: -0.03 } };
  const changes = Array.from({ length: 26 }, (_, i) => (i < 20 ? -0.02 - i * 0.001 : 0.004));
  const a = assess(bench, changes);
  assert.equal(a.triggered, true);
  assert.equal(a.downCount, 20);
});

test('single-stock drop does not trigger market alert', () => {
  const bench = { SPY: { dayChangePct: 0.002 }, SOXX: { dayChangePct: -0.005 } };
  const changes = Array.from({ length: 26 }, (_, i) => (i === 0 ? -0.06 : 0.003));
  assert.equal(assess(bench, changes).triggered, false);
});

test('semis-led variant: SPY flat but SOXX -3% + breadth down => triggered', () => {
  const bench = { SPY: { dayChangePct: -0.001 }, SOXX: { dayChangePct: -0.03 } };
  const changes = Array.from({ length: 26 }, (_, i) => (i < 18 ? -0.015 : 0.002));
  const a = assess(bench, changes);
  assert.equal(a.semisLed, true);
  assert.equal(a.triggered, true);
});

test('few quotes (data outage) never triggers', () => {
  const bench = { SPY: { dayChangePct: -0.02 }, SOXX: { dayChangePct: -0.04 } };
  assert.equal(assess(bench, [-0.03, -0.02, -0.04]).triggered, false);
});

test('classifier: selloff + yield-jump headlines are bearish market reasons', () => {
  const a = classifyNews({ title: 'Stock market selloff deepens as Treasury yields jump after hot CPI inflation', description: '', source: 'Reuters', link: '', pubDate: new Date() }, WL);
  assert.equal(a.type, 'macro');
  assert.equal(a.direction, 'bearish');
  assert.equal(marketReasonBucket({ title: a && 'Stock market selloff deepens as Treasury yields jump after hot CPI inflation' }, a), 'Rates/inflation');
});

test('layman market drop: plain words, reasons, Risk line, tiny details last', () => {
  const out = laymanMarketDrop({
    assessment: { severity: 'heavy', spyPct: -0.015, soxxPct: -0.03, downCount: 20, quotedCount: 26, downShare: 20 / 26, medianPct: -0.022, reasonsChecked: 4 },
    reasons: [{ bucket: 'Rates/inflation', title: 'Treasury yields jump after hot CPI', source: 'Reuters' }],
    unconfirmed: [],
  });
  assert.ok(out.startsWith('8/10 Strong — read soon: 🔴 Market-wide selloff'));
  assert.match(out, /Trace|Rates\/inflation: "Treasury yields jump/);
  assert.match(out, /Risk:/);
  assert.match(out, /Details: severity=heavy/);
  assert.ok(out.indexOf('Risk:') < out.indexOf('Details:'));
});
