import test from 'node:test';
import assert from 'node:assert/strict';

import {
  addDecimal,
  aggregateCostReport,
  aggregateWalletBalances,
  eastOffsetSeconds,
  getPeriodBounds,
  normalizeDecimal,
  sumDecimals,
} from '../lib/usage.js';

const utc = (year, month, day, hour = 0, minute = 0, second = 0) =>
  Date.UTC(year, month - 1, day, hour, minute, second);

test('period bounds use Monday, local month start, and the next local midnight', () => {
  // Monday 2026-12-21 14:24 in Shanghai. This also guards against mistakenly
  // treating 2026-12-15 as the start of the current week.
  const bounds = getPeriodBounds(utc(2026, 12, 21, 6, 24), -480);
  assert.equal(bounds.todayStartSec, utc(2026, 12, 20, 16) / 1000);
  assert.equal(bounds.weekStartSec, bounds.todayStartSec);
  assert.equal(bounds.monthStartSec, utc(2026, 11, 30, 16) / 1000);
  assert.equal(bounds.tomorrowStartSec, utc(2026, 12, 21, 16) / 1000);
});

test('period bounds roll the week on Monday and the month on day one', () => {
  const sunday = getPeriodBounds(utc(2026, 12, 27, 15, 59, 59), -480);
  assert.equal(sunday.weekStartSec, utc(2026, 12, 20, 16) / 1000);
  assert.equal(sunday.monthStartSec, utc(2026, 11, 30, 16) / 1000);

  const monday = getPeriodBounds(utc(2026, 12, 27, 16), -480);
  assert.equal(monday.weekStartSec, utc(2026, 12, 27, 16) / 1000);
  assert.equal(monday.monthStartSec, utc(2026, 11, 30, 16) / 1000);

  const newYear = getPeriodBounds(utc(2026, 12, 31, 16, 10), -480);
  assert.equal(newYear.todayStartSec, utc(2026, 12, 31, 16) / 1000);
  assert.equal(newYear.monthStartSec, newYear.todayStartSec);
  assert.equal(newYear.weekStartSec, utc(2026, 12, 27, 16) / 1000);
  assert.ok(newYear.weekStartSec < newYear.todayStartSec);
});

test('period bounds handle western negative UTC offsets on the same instant', () => {
  // It is already Monday in Shanghai but still Sunday evening in New York.
  const instant = utc(2026, 12, 21, 3);
  const bounds = getPeriodBounds(instant, 300);
  assert.equal(bounds.todayStartSec, utc(2026, 12, 20, 5) / 1000);
  assert.equal(bounds.tomorrowStartSec, utc(2026, 12, 21, 5) / 1000);
  assert.equal(bounds.weekStartSec, utc(2026, 12, 14, 5) / 1000);
  assert.equal(bounds.monthStartSec, utc(2026, 12, 1, 5) / 1000);
});

test('timezone offsets use the Platform UTC-plus sign convention', () => {
  assert.equal(eastOffsetSeconds(-480), 28_800);
  assert.equal(eastOffsetSeconds(300), -18_000);
  assert.equal(eastOffsetSeconds(-330), 19_800);
});

test('decimal arithmetic is exact and canonicalizes zero and exponents', () => {
  assert.equal(addDecimal('0.1', '0.2'), '0.3');
  assert.equal(addDecimal('8.6510832000000000', '0'), '8.6510832');
  assert.equal(addDecimal('0.0000000000000001', '0.0000000000000002'), '0.0000000000000003');
  assert.equal(addDecimal('-0.1', '0.1'), '0');
  assert.equal(addDecimal('1e-7', '2e-7'), '0.0000003');
  assert.equal(addDecimal(), '0');
  assert.equal(addDecimal('0.000', '', null, undefined), '0');
  assert.equal(sumDecimals(['0.50', '0.50', '0.0000000000000001']), '1.0000000000000001');
  assert.equal(sumDecimals([]), '0');
  assert.equal(normalizeDecimal('00012.34000'), '12.34');
  assert.equal(normalizeDecimal('-0.0'), '0');
  assert.throws(() => addDecimal('NaN'), TypeError);
  assert.throws(() => addDecimal('1,000'), TypeError);
});

test('wallet balances add normal and bonus wallets by currency', () => {
  const balance = aggregateWalletBalances({
    normal_wallets: [
      { currency: 'CNY', balance: '8.6510832000000000' },
      { currency: 'USD', balance: '1.10' },
      { currency: 'CNY', balance: '0.3489168' },
    ],
    bonus_wallets: [{ currency: 'CNY', balance: '2.0000001' }, { currency: 'USD', balance: '0' }],
  });
  assert.deepEqual(balance, [
    { currency: 'CNY', total: '11.0000001', normal: '9', bonus: '2.0000001' },
    { currency: 'USD', total: '1.1', normal: '1.1', bonus: '0' },
  ]);
});

test('wallet balances tolerate missing wallet lists and reject malformed entries', () => {
  assert.deepEqual(aggregateWalletBalances({}), []);
  assert.deepEqual(aggregateWalletBalances({ normal_wallets: null, bonus_wallets: [] }), []);
  assert.throws(() => aggregateWalletBalances(null), TypeError);
  assert.throws(() => aggregateWalletBalances({ normal_wallets: [{ currency: 'cny!', balance: '1' }] }), TypeError);
  assert.throws(() => aggregateWalletBalances({ normal_wallets: [{ currency: 'CNY', balance: 'oops' }] }), TypeError);
});

test('cost sum includes every series and function bucket and keeps exact precision', () => {
  const report = aggregateCostReport({
    data: [{
      currency: 'CNY',
      series: [
        { buckets: [{ cost: '0' }, { cost: '0.5000000000000000' }, { cost: '0.25' }, {}] },
        { buckets: [{ cost: '0.0000000000000001' }] },
      ],
      function_series: [{ buckets: [{ cost: '0.25' }] }],
    }],
  });
  assert.deepEqual(report, [{ currency: 'CNY', amount: '1.0000000000000001' }]);
});

test('cost sum combines repeated currencies and sorts separate currencies', () => {
  const report = aggregateCostReport({
    data: [
      { currency: 'USD', series: [{ buckets: [{ cost: '1.25' }] }] },
      { currency: 'CNY', series: [{ buckets: [{ cost: '1.3489168' }] }], function_series: [] },
      { currency: 'CNY', series: [], function_series: [{ buckets: [{ cost: '0.0010832' }] }] },
    ],
  });
  assert.deepEqual(report, [
    { currency: 'CNY', amount: '1.35' },
    { currency: 'USD', amount: '1.25' },
  ]);
  assert.deepEqual(aggregateCostReport({ data: [] }), []);
  assert.deepEqual(aggregateCostReport({ data: [{ currency: 'CNY', series: [] }] }), [{ currency: 'CNY', amount: '0' }]);
  assert.throws(() => aggregateCostReport({}), TypeError);
  assert.throws(() => aggregateCostReport({ data: [{ currency: 'CNY', series: [{ buckets: [{ cost: 'bad' }] }] }] }), TypeError);
});
