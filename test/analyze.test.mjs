import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseRelease } from '../src/parse-release.mjs';
import { analyze, classifyBuyback } from '../src/analyze.mjs';
import { chunkMessage } from '../src/telegram.mjs';
import { excessAt, preRunup } from '../src/history.mjs';

const beatGuideDown = `Revenue was $11.30 billion. Diluted EPS was $2.10. The company lowered its guidance and now expects less. Gross margin contracted.`;
const beatGuideUpBuybackUp = `Total net revenue was $11.30 billion. GAAP diluted EPS was $2.10. The company raised its guidance. Board authorized repurchases of up to $6 billion of common stock. Gross margin expanded.`;

test('beat + guidance lowered => bearish, materiality 5', () => {
  const a = analyze({ parsed: parseRelease(beatGuideDown), consensus: { revenue: 10e9, eps: 2.0 }, baseline: null });
  assert.equal(a.verdict, 'bearish');
  assert.equal(a.materiality, 5);
  assert.equal(a.guidance, 'lowered');
});

test('beat + guidance raised + buyback increase vs baseline', () => {
  const a = analyze({ parsed: parseRelease(beatGuideUpBuybackUp), consensus: { revenue: 10e9, eps: 2.0 }, baseline: { authorization: 4e9 } });
  assert.equal(a.guidance, 'raised');
  assert.equal(a.buyback.kind, 'increased');
  assert.ok(a.good.length >= 2);
});

test('stale buyback repeat: same amount as baseline => stale-repeat', () => {
  const c = classifyBuyback({ mentions: [{ amount: 4e9 }], asr: false, executed: false }, { authorization: 4e9 });
  assert.equal(c.kind, 'stale-repeat');
});

test('unknown fields stay unknown (no invented numbers)', () => {
  const a = analyze({ parsed: parseRelease('The company had a great quarter.'), consensus: { revenue: null, eps: null }, baseline: null });
  assert.equal(a.revSurprise, null);
  assert.ok(a.unknown.length >= 2);
});

test('telegram chunking respects limit', () => {
  const long = 'x\n'.repeat(3000);
  const chunks = chunkMessage(long, 4000);
  assert.ok(chunks.every((c) => c.length <= 4000));
  assert.ok(chunks.length >= 2);
});

test('excess return + pre-runup math on synthetic series', () => {
  const mk = (base, growth) => Array.from({ length: 80 }, (_, i) => ({ date: `2026-01-${String((i % 28) + 1).padStart(2, '0')}`, close: base * Math.pow(1 + growth, i), volume: 1e6 }));
  // dates are dummy; index-based math is what matters — but findIndex needs >= eventDate, so use monotonic fake dates:
  const stock = mk(100, 0.01), bench = mk(100, 0);
  stock.forEach((d, i) => (d.date = `2026-${String(1 + Math.floor(i / 28)).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}`));
  bench.forEach((d, i) => (d.date = stock[i].date));
  const ev = stock[60].date;
  const ex = excessAt(stock, bench, ev, 5);
  assert.ok(ex != null && ex > 0.04 && ex < 0.06, `excess ~5% expected, got ${ex}`);
  const run = preRunup(stock, bench, ev, 20);
  assert.ok(run != null && run > 0.15, `pre-runup ~22% expected, got ${run}`);
});
