import assert from 'node:assert/strict';
import test from 'node:test';

import { formatFullDate, formatRelativeDate } from '../src/utils/date.ts';
import { getDomainFromUrl, getFeedLogoUrl } from '../src/utils/feedLogo.ts';
import { areFeedUrlsEqual, normalizeFeedUrl } from '../src/utils/url.ts';

test('normalizeFeedUrl handles missing scheme, protocol-relative, and feed:// wrappers', () => {
  assert.equal(normalizeFeedUrl('  '), '');
  assert.equal(normalizeFeedUrl('example.com/rss'), 'https://example.com/rss');
  assert.equal(normalizeFeedUrl('//example.com/rss'), 'https://example.com/rss');
  assert.equal(normalizeFeedUrl('feed:https://example.com/rss'), 'https://example.com/rss');
  assert.equal(normalizeFeedUrl('feed://example.com/rss'), 'https://example.com/rss');
});

test('areFeedUrlsEqual ignores scheme, host case, and trailing slash', () => {
  assert.equal(
    areFeedUrlsEqual('http://Example.COM/rss/', 'https://example.com/rss'),
    true
  );
  assert.equal(
    areFeedUrlsEqual('https://example.com/rss?a=1', 'https://example.com/rss?a=2'),
    false
  );
});

test('getFeedLogoUrl resolves explicit icons and falls back to Google Favicon', () => {
  assert.equal(getDomainFromUrl('https://www.blog.google/ai/rss/'), 'blog.google');
  assert.equal(getDomainFromUrl('http://localhost:8000/rss'), null);
  assert.equal(getDomainFromUrl('http://127.0.0.1/rss'), null);

  assert.equal(
    getFeedLogoUrl({ url: 'https://example.com/rss', iconUrl: '/icon.png' }),
    'https://example.com/icon.png'
  );
  assert.equal(
    getFeedLogoUrl({ url: 'https://www.example.com/rss' }),
    'https://www.google.com/s2/favicons?domain=example.com&sz=64'
  );
});

test('date formatters handle invalid dates and relative buckets', () => {
  assert.equal(formatRelativeDate('not-a-date'), '');
  assert.equal(formatFullDate('not-a-date'), '');

  const now = Date.now();
  assert.equal(formatRelativeDate(new Date(now - 10_000).toISOString()), 'Just now');
  assert.equal(formatRelativeDate(new Date(now - 15 * 60_000).toISOString()), '15m ago');
  assert.equal(formatRelativeDate(new Date(now - 3 * 3600_000).toISOString()), '3h ago');
  assert.equal(formatRelativeDate(new Date(now - 26 * 3600_000).toISOString()), 'Yesterday');
});
