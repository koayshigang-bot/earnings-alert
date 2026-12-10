import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rating10, ratingLabel, ratingBadge, laymanSummary, laymanNews, bigMoveRating } from '../src/layman.mjs';
import { classifyNews } from '../src/news-analysis.mjs';

const WL = [{ ticker: 'MU', name: 'Micron' }, { ticker: 'NVDA', name: 'NVIDIA' }];

test('rating mapping: 1->2, 2->4, 3->6, 4->8, 5->10', () => {
  assert.deepEqual([1, 2, 3, 4, 5].map(rating10), [2, 4, 6, 8, 10]);
});

test('rating labels: 9-10 MUST NOTICE, 7-8 strong, 4-6 medium, 1-3 weak', () => {
  assert.match(ratingLabel(10), /MUST NOTICE/);
  assert.match(ratingLabel(9), /MUST NOTICE/);
  assert.match(ratingLabel(8), /Strong/);
  assert.match(ratingLabel(6), /Medium/);
  assert.match(ratingLabel(2), /Weak/);
  assert.equal(ratingBadge(5), '⭐ 10/10 ⭐ MUST NOTICE');
});

test('rumor can never exceed 4/10', () => {
  const c = classifyNews({ title: 'Sources say Micron may acquire a $3 billion company', description: '', source: 'RandomBlog', link: '', pubDate: new Date() }, WL);
  assert.ok(rating10(c.materiality) <= 4);
});

test('layman summary first line carries the /10 badge', () => {
  const out = laymanSummary({
    ticker: 'MU', name: 'Micron',
    analysis: { verdict: 'bearish', materiality: 5, guidance: 'lowered', buyback: { kind: 'none' }, good: [], bad: ['Guidance LOWERED'], unknown: [], parseConfidence: 'high' },
    filingUrl: 'https://sec.example/x', itemCode: '8-K items=2.02',
  });
  assert.ok(out.startsWith('⭐ 10/10 ⭐ MUST NOTICE: MU — looks bad news (huge size)'));
});

test('layman news first line carries the /10 badge + unverified flag', () => {
  const item = { title: 'Micron may raise guidance, sources say', description: '', source: 'RandomBlog', link: '', pubDate: new Date() };
  const cls = classifyNews(item, WL);
  const out = laymanNews({ item, cls });
  assert.match(out.split('\n')[0], /^\d+\/10 .*MU news/);
  assert.match(out, /NOT CONFIRMED yet/);
});

test('big-move rating: huge move = 10/10, normal trigger = 6/10', () => {
  assert.equal(bigMoveRating({ quote: { dayChangePct: -0.07 }, volumeMultiple: 1 }), 5);
  assert.equal(bigMoveRating({ quote: { dayChangePct: 0.01 }, volumeMultiple: 3.5 }), 5);
  assert.equal(bigMoveRating({ quote: { dayChangePct: -0.04 }, volumeMultiple: 1 }), 4);
  assert.equal(bigMoveRating({ quote: { dayChangePct: -0.035 }, volumeMultiple: 1.2 }), 3);
});
