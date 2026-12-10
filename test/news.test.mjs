import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyNews } from '../src/news-analysis.mjs';
import { headlineKey, parseRss } from '../src/news.mjs';

const WL = [
  { ticker: 'MU', name: 'Micron' }, { ticker: 'NVDA', name: 'NVIDIA' },
  { ticker: 'INTC', name: 'Intel' }, { ticker: 'AVGO', name: 'Broadcom' },
];
const item = (title, extra = {}) => ({ title, description: '', source: 'Reuters', link: 'https://x', pubDate: new Date(), ...extra });

test('guidance raise with numbers => bullish 5, matched to ticker', () => {
  const c = classifyNews(item('Micron raises guidance after $12 billion quarter, expects $14 billion'), WL);
  assert.equal(c.type, 'guidance');
  assert.equal(c.direction, 'bullish');
  assert.equal(c.materiality, 5);
  assert.ok(c.tickers.includes('MU'));
});

test('rumor is capped at 2 and flagged unverified', () => {
  const c = classifyNews(item('Sources say Micron may acquire a $3 billion company, according to people familiar'), WL);
  assert.ok(c.unverified);
  assert.ok(c.materiality <= 2);
});

test('export control => policy-trade bearish', () => {
  const c = classifyNews(item('US weighs new export controls on AI chips to China, tariffs $50 billion trade'), WL);
  assert.equal(c.type, 'policy-trade');
  assert.equal(c.direction, 'bearish');
});

test('plain product launch without numbers => materiality 1', () => {
  const c = classifyNews(item('NVIDIA announces new AI platform roadmap'), WL);
  assert.equal(c.materiality, 1);
});

test('headline key: syndicated reprints collide', () => {
  const a = headlineKey('Micron raises guidance after strong quarter');
  const b = headlineKey('Micron raises guidance after strong quarter!');
  assert.equal(a, b);
});

test('RSS parser extracts title/link/source/pubDate', () => {
  const xml = `<rss><channel><item><title>Intel &amp; test</title><link>https://example.com/a</link><pubDate>Thu, 10 Dec 2026 12:00:00 GMT</pubDate><source>Reuters</source></item></channel></rss>`;
  const [it] = parseRss(xml);
  assert.equal(it.title, 'Intel & test');
  assert.equal(it.source, 'Reuters');
  assert.ok(it.pubDate instanceof Date);
});
