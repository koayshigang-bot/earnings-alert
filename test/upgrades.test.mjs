import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { emptyState, loadState, saveState, pruneState } from '../src/state.mjs';
import { makeHealth } from '../src/health.mjs';
import { extractItem703, applyItem703 } from '../src/item703.mjs';
import { classifyNews } from '../src/news-analysis.mjs';
import { laymanSummary } from '../src/layman.mjs';
import { findNewsLink } from '../src/bigmove.mjs';

// Verbatim-shaped sample from real NVDA 10-Q 0001045810-26-000101 (Item 703 section).
const NVDA_703 = `Item 2. Unregistered Sales of Equity Securities and Use of Proceeds Issuer Purchases of Equity Securities We repurchased 100 million and 303 million shares of our common stock for $22.2 billion and $62.1 billion during the third quarter and first nine months of fiscal year 2027, respectively. In May and September 2026, our Board of Directors approved $80.0 billion and $150.0 billion in additional share repurchase authorizations, respectively, without expiration. As of October 25, 2026, we had, subject to certain specifications, $227.3 billion of share repurchase authorization remaining for our common stock. The following table presents details of our share repurchase transactions during the third quarter of fiscal year 2027: Period Total Number of Shares Purchased (In millions) Average Price Paid per Share (1) Total Number of Shares Purchased as Part of Publicly Announced Program (In millions) Approximate Dollar Value of Shares that May Yet Be Purchased Under the Program (In billions) July 27, 2026 - August 23, 2026 28.9 $ 212.96 28.9 $ 93.1 August 24, 2026 - September 20, 2026 27.2 $ 219.34 27.2 $ 87.2 September 21, 2026 - October 25, 2026 43.8 $ 225.89 43.8 $ 227.3 Total 99.9 99.9 (1) Average price paid per share includes broker commissions`;

test('Item 703: parses real NVDA-shaped table (all 4 columns + remaining)', () => {
  const t = extractItem703(NVDA_703);
  assert.equal(t.found, true);
  assert.equal(t.rows.length, 3);
  assert.ok(Math.abs(t.rows[0].totalShares - 28.9e6) < 1);
  assert.ok(Math.abs(t.rows[0].avgPrice - 212.96) < 0.01);
  assert.ok(Math.abs(t.rows[2].remainingAuthorization - 227.3e9) < 1e6);
  assert.ok(Math.abs(t.remainingAuthorization - 227.3e9) < 1e6);
  assert.equal(t.programApprovals.length, 2);
  assert.ok(Math.abs(t.narrativeRepurchased.sharesApprox - 100e6) < 1);
});

test('Item 703: applyItem703 folds rows into baseline without guessing', () => {
  const b = applyItem703({ authorization: 80e9 }, extractItem703(NVDA_703), { filingDate: '2026-12-09', sourceUrl: 'https://x' });
  assert.ok(Math.abs(b.remaining - 227.3e9) < 1e6);
  assert.equal(b.item703Rows.length, 3);
  assert.equal(b.authorization, 80e9);
});

test('state v2: checksum roundtrip + backup restore on corruption', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ea-state-'));
  const p = join(dir, 'state.json');
  const s = emptyState();
  s.alerted['MU|x'] = new Date().toISOString();
  saveState(p, s);
  const first = loadState(p);
  assert.equal(first.state.alerted['MU|x'], s.alerted['MU|x']);
  assert.equal(first.warning, null);
  saveState(p, { ...s, alerted: { ...s.alerted, 'NVDA|y': 'now' } });
  assert.ok(existsSync(`${p}.bak1`));
  writeFileSync(p, '{"payload":{"alerted":{}},"checksum":"deadbeef"}');
  const second = loadState(p);
  assert.ok(second.state.alerted['MU|x'], 'restored MU key from backup');
  assert.match(second.warning ?? '', /restored from backup/);
});

test('state v2: legacy v1 plain file still loads', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ea-state-'));
  const p = join(dir, 'state.json');
  writeFileSync(p, JSON.stringify({ version: 1, alerted: { A: 't' } }));
  const { state } = loadState(p);
  assert.equal(state.alerted.A, 't');
  assert.equal(state.version, 2);
});

test('circuit breaker: opens after 3 fails, half-opens after window, ok() resets', () => {
  const state = emptyState();
  const h = makeHealth(state);
  h.fail('yahoo-quote', new Error('boom'));
  h.fail('yahoo-quote', new Error('boom'));
  assert.equal(h.isOpen('yahoo-quote'), false);
  h.fail('yahoo-quote', new Error('boom'));
  assert.equal(h.isOpen('yahoo-quote'), true);
  assert.equal(h.isOpen('yahoo-quote', Date.now() + 61 * 60e3), false);
  h.ok('yahoo-quote');
  assert.equal(state.sourceHealth['yahoo-quote'].consecutiveFails, 0);
});
test('classifier v2: denial neutralizes direction and caps materiality', () => {
  const WL = [{ ticker: 'MU', name: 'Micron' }];
  const c = classifyNews({ title: 'Micron denies report it will buy back $5 billion of shares, says no plans to repurchase', description: '', source: 'Reuters', link: '', pubDate: new Date() }, WL);
  assert.equal(c.direction, 'neutral');
  assert.ok(c.materiality <= 2);
  assert.equal(c.denied, true);
});

test('classifier v2: source tier drives confidence, rumor stays low', () => {
  const WL = [{ ticker: 'MU', name: 'Micron' }];
  const wire = classifyNews({ title: 'Micron raises guidance to $14 billion', description: '', source: 'Reuters', link: '', pubDate: new Date() }, WL);
  assert.equal(wire.confidence, 'high');
  const rumor = classifyNews({ title: 'Sources say Micron may raise guidance', description: '', source: 'RandomBlog', link: '', pubDate: new Date() }, WL);
  assert.equal(rumor.confidence, 'low (rumor)');
});

test('classifier v2: stopwords prevent false first-word matches', () => {
  const WL = [{ ticker: 'ARM', name: 'Arm Holdings' }, { ticker: 'MU', name: 'Micron' }];
  const c = classifyNews({ title: 'Man with a broken arm wins lawsuit for $2 billion', description: '', source: 'AP', link: '', pubDate: new Date() }, WL);
  assert.ok(!c.tickers.includes('ARM'), 'bare word arm must not match ARM');
});

test('layman summary: plain words first, Risk line present, tech line last', () => {
  const analysis = {
    verdict: 'bearish', materiality: 5, guidance: 'lowered',
    buyback: { kind: 'stale-repeat', note: 'matches baseline' },
    good: [], bad: ['Guidance LOWERED — outweighs headline beat'],
    unknown: ['EPS vs consensus (not parsed)'], parseConfidence: 'high',
  };
  const out = laymanSummary({ ticker: 'MU', name: 'Micron', analysis, filingUrl: 'https://sec.example/x', itemCode: '8-K items=2.02' });
  assert.ok(out.startsWith('⭐ 10/10 ⭐ MUST NOTICE: MU — looks bad news (huge size)'));
  assert.match(out, /Risk: guidance was cut/);
  assert.match(out, /Details: Micron filing https:\/\/sec\.example\/x \| 8-K items=2\.02/);
  assert.ok(!/Verdict:/.test(out));
});

test('news-link: finds fresh headline for ticker within window only', () => {
  const now = Date.now();
  const idx = [
    { at: new Date(now - 30 * 60e3).toISOString(), title: 'Micron wins $4 billion deal', tickers: ['MU'] },
    { at: new Date(now - 5 * 3600e3).toISOString(), title: 'Old Micron news', tickers: ['MU'] },
  ];
  assert.equal(findNewsLink('MU', idx, 2 * 3600e3, now).title, 'Micron wins $4 billion deal');
  assert.equal(findNewsLink('NVDA', idx, 2 * 3600e3, now), null);
});

test('pruneState caps recentNews and drops stale seenNews', () => {
  const s = emptyState();
  s.seenNews = { old: new Date(Date.now() - 8 * 864e5).toISOString(), fresh: new Date().toISOString() };
  s.recentNews = Array.from({ length: 300 }, () => ({ at: new Date().toISOString(), title: 'x' }));
  pruneState(s);
  assert.equal(s.seenNews.old, undefined);
  assert.ok(s.recentNews.length <= 200);
});
