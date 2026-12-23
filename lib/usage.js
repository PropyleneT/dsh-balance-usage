/**
 * Pure helpers for the balance and usage plugin.
 *
 * Money is kept as decimal strings end to end. The Platform returns up to
 * sixteen fractional digits; binary floating point is not needed to add them.
 */

const DECIMAL = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/;
const CURRENCY = /^[A-Z]{3}$/;

function parseDecimal(value) {
  if (typeof value !== 'string' && typeof value !== 'number') {
    throw new TypeError('money value must be a decimal string or number');
  }
  const text = String(value).trim();
  const match = DECIMAL.exec(text);
  if (match === null) throw new TypeError(`invalid decimal value: ${text.slice(0, 48)}`);

  const sign = match[1] === '-' ? -1n : 1n;
  const whole = match[2] ?? '0';
  const fraction = match[3] ?? match[4] ?? '';
  let digits = (whole + fraction).replace(/^0+/, '') || '0';
  let scale = fraction.length - Number(match[5] ?? 0);
  if (!Number.isSafeInteger(scale) || Math.abs(scale) > 10_000) {
    throw new RangeError('decimal exponent is out of range');
  }
  if (digits === '0') return { value: 0n, scale: 0 };
  if (scale < 0) {
    digits += '0'.repeat(-scale);
    scale = 0;
  }
  return { value: sign * BigInt(digits), scale };
}

function formatScaled(value, scale) {
  if (value === 0n) return '0';
  const negative = value < 0n;
  let digits = (negative ? -value : value).toString();
  if (scale === 0) return (negative ? '-' : '') + digits;
  digits = digits.padStart(scale + 1, '0');
  const whole = digits.slice(0, -scale);
  const fraction = digits.slice(-scale).replace(/0+$/, '');
  return (negative ? '-' : '') + whole + (fraction === '' ? '' : `.${fraction}`);
}

/** Validate a decimal value and return its canonical (no exponent/trailing zeros) form. */
export function normalizeDecimal(value) {
  const parsed = parseDecimal(value);
  return formatScaled(parsed.value, parsed.scale);
}

/** Add decimal strings or numbers exactly. */
export function addDecimal(...values) {
  const parts = [];
  for (const value of values) {
    if (value === undefined || value === null || value === '') continue;
    parts.push(parseDecimal(value));
  }
  if (parts.length === 0) return '0';
  const scale = Math.max(...parts.map(part => part.scale));
  let total = 0n;
  for (const part of parts) {
    total += part.value * 10n ** BigInt(scale - part.scale);
  }
  return formatScaled(total, scale);
}

/** Add an iterable of decimal strings or numbers exactly. */
export function sumDecimals(values) {
  const parts = [];
  for (const value of values) {
    if (value === undefined || value === null || value === '') continue;
    parts.push(parseDecimal(value));
  }
  if (parts.length === 0) return '0';
  const scale = Math.max(...parts.map(part => part.scale));
  let total = 0n;
  for (const part of parts) total += part.value * 10n ** BigInt(scale - part.scale);
  return formatScaled(total, scale);
}

function currencyCode(value) {
  if (typeof value !== 'string') throw new TypeError('wallet currency must be a string');
  const code = value.trim().toUpperCase();
  if (!CURRENCY.test(code)) throw new TypeError(`invalid currency code: ${value.slice(0, 16)}`);
  return code;
}

/** Convert JavaScript's UTC-minus-local offset to the Platform's UTC+ offset. */
export function eastOffsetSeconds(offsetMinutes) {
  if (!Number.isFinite(offsetMinutes)) throw new TypeError('offsetMinutes must be finite');
  return Math.round(-offsetMinutes * 60);
}

/**
 * Local calendar boundaries for "this week" (Monday 00:00) and "this month".
 *
 * offsetMinutes is the value returned by Date#getTimezoneOffset (UTC minus
 * local, so Shanghai is -480). The API end is the next local midnight; it is
 * exclusive and lets today's buckets be included. The supplied offset is used
 * consistently for both the queried range and its tz parameter.
 */
export function getPeriodBounds(nowMs = Date.now(), offsetMinutes = new Date(nowMs).getTimezoneOffset()) {
  if (!Number.isFinite(nowMs)) throw new TypeError('nowMs must be finite');
  if (!Number.isFinite(offsetMinutes)) throw new TypeError('offsetMinutes must be finite');
  const local = new Date(nowMs - offsetMinutes * 60_000);
  const year = local.getUTCFullYear();
  const month = local.getUTCMonth();
  const day = local.getUTCDate();
  const shiftMs = offsetMinutes * 60_000;
  const toSeconds = ms => Math.floor(ms / 1_000);
  const startOfLocalDay = (y, m, d) => toSeconds(Date.UTC(y, m, d) + shiftMs);
  const weekDaysSinceMonday = (local.getUTCDay() + 6) % 7;
  return {
    todayStartSec: startOfLocalDay(year, month, day),
    tomorrowStartSec: startOfLocalDay(year, month, day + 1),
    weekStartSec: startOfLocalDay(year, month, day - weekDaysSinceMonday),
    monthStartSec: startOfLocalDay(year, month, 1),
  };
}

/** Combine normal and bonus wallets by currency. */
export function aggregateWalletBalances(bizData) {
  if (bizData === null || typeof bizData !== 'object') throw new TypeError('missing wallet data');
  const wallets = new Map();
  const accumulate = (list, key) => {
    if (list === undefined || list === null) return;
    if (!Array.isArray(list)) throw new TypeError(`${key} must be an array`);
    for (const wallet of list) {
      if (wallet === null || typeof wallet !== 'object') throw new TypeError('invalid wallet entry');
      const currency = currencyCode(wallet.currency);
      const balance = normalizeDecimal(wallet.balance);
      const entry = wallets.get(currency) ?? { normal: '0', bonus: '0' };
      entry[key] = addDecimal(entry[key], balance);
      wallets.set(currency, entry);
    }
  };
  accumulate(bizData.normal_wallets, 'normal');
  accumulate(bizData.bonus_wallets, 'bonus');
  return [...wallets].map(([currency, entry]) => ({
    currency,
    total: addDecimal(entry.normal, entry.bonus),
    normal: entry.normal,
    bonus: entry.bonus,
  })).sort((a, b) => a.currency.localeCompare(b.currency));
}

/**
 * Sum every cost bucket, in both series and function_series, by currency.
 * The numeric amount stays a decimal string for the caller/UI to format.
 */
export function aggregateCostReport(bizData) {
  if (bizData === null || typeof bizData !== 'object' || !Array.isArray(bizData.data)) {
    throw new TypeError('missing usage cost data');
  }
  const totals = new Map();
  for (const group of bizData.data) {
    if (group === null || typeof group !== 'object') throw new TypeError('invalid cost group');
    const currency = currencyCode(group.currency);
    let total = totals.get(currency) ?? '0';
    for (const field of ['series', 'function_series']) {
      const seriesList = group[field];
      if (seriesList === undefined || seriesList === null) continue;
      if (!Array.isArray(seriesList)) throw new TypeError(`${field} must be an array`);
      for (const series of seriesList) {
        if (series === null || typeof series !== 'object' || !Array.isArray(series.buckets)) {
          throw new TypeError('invalid cost series');
        }
        for (const bucket of series.buckets) {
          if (bucket === null || typeof bucket !== 'object') throw new TypeError('invalid cost bucket');
          if (bucket.cost === undefined || bucket.cost === null) continue;
          total = addDecimal(total, normalizeDecimal(bucket.cost));
        }
      }
    }
    totals.set(currency, total);
  }
  return [...totals].map(([currency, amount]) => ({ currency, amount }))
    .sort((a, b) => a.currency.localeCompare(b.currency));
}
