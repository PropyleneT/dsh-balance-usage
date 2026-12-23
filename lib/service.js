import {
  aggregateCostReport,
  aggregateWalletBalances,
  eastOffsetSeconds,
  getPeriodBounds,
} from './usage.js';

/** Version sent with Platform requests, matching the DSH release this plugin targets. */
export const CLIENT_VERSION = '0.3.0-rc.4';
export const REQUEST_TIMEOUT_MS = 15_000;

const SUMMARY_PATH = '/api/v0/users/get_user_summary';
const WEEK_COST_PATH = '/api/v0/usage/by_api_key/cost';

/** A safe, token-free error that the HTTP layer may expose as an error code. */
export class SummaryError extends Error {
  constructor(code) {
    super(code);
    this.name = 'SummaryError';
    this.code = code;
  }
}

/** Build Platform headers without mutating the session or exposing its token. */
export function buildPlatformHeaders(session, {
  offsetMinutes = new Date().getTimezoneOffset(),
  clientVersion = CLIENT_VERSION,
} = {}) {
  let origin;
  try {
    origin = new URL(session.origin).origin;
  } catch {
    throw new SummaryError('invalid-session');
  }
  const deploymentHeaders = session.requestHeaders !== null
    && typeof session.requestHeaders === 'object' ? session.requestHeaders : {};
  return {
    ...deploymentHeaders,
    accept: 'application/json',
    'x-dsh-auth-token': session.token,
    'x-client-platform': 'web',
    'x-client-version': clientVersion,
    'x-client-locale': 'zh_CN',
    'x-client-timezone-offset': String(eastOffsetSeconds(offsetMinutes)),
    origin,
    referer: `${origin}/usage`,
  };
}

function isTimeout(error) {
  return error?.name === 'TimeoutError'
    || error?.cause?.name === 'TimeoutError'
    || error?.code === 'ETIMEDOUT'
    || error?.cause?.code === 'UND_ERR_CONNECT_TIMEOUT';
}

/**
 * Read one authenticated Platform JSON endpoint and return its biz_data.
 * Errors are deliberately reduced to stable, non-sensitive codes.
 */
export async function requestPlatformBiz(session, path, params = {}, options = {}) {
  if (typeof session?.token !== 'string' || session.token === '') throw new SummaryError('invalid-session');
  let url;
  try {
    url = new URL(path, session.origin);
    if (url.origin !== new URL(session.origin).origin) throw new Error('origin mismatch');
  } catch {
    throw new SummaryError('invalid-session');
  }
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));

  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const init = {
    method: 'GET',
    headers: buildPlatformHeaders(session, options),
    redirect: 'error',
  };
  if (timeoutMs > 0 && typeof AbortSignal?.timeout === 'function') {
    init.signal = AbortSignal.timeout(timeoutMs);
  }

  let response;
  try {
    response = await fetchImpl(url, init);
  } catch (error) {
    throw new SummaryError(isTimeout(error) ? 'timeout' : 'unreachable');
  }
  if (response.status === 401 || response.status === 403) throw new SummaryError('unauthorized');
  if (!response.ok) throw new SummaryError('upstream-http');

  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new SummaryError('invalid-response');
  }
  if (payload === null || typeof payload !== 'object') throw new SummaryError('invalid-response');
  if (payload.code !== 0) throw new SummaryError('upstream-rejected');
  const bizData = payload.data?.biz_data;
  if (bizData === null || typeof bizData !== 'object') throw new SummaryError('invalid-response');
  return bizData;
}

/**
 * Collect the account snapshot in parallel from the Platform. The route uses
 * the DSH account service's in-memory grant; no credential is read from disk,
 * accepted from the browser, or returned in the response.
 */
export async function collectSummary(ctx, options = {}) {
  const account = ctx?.deepseekAccount ?? ctx?.get?.('deepseekAccount');
  if (account === undefined || account === null || typeof account.getPlatformSession !== 'function') {
    throw new SummaryError('account-unavailable');
  }
  let session;
  try {
    session = await account.getPlatformSession();
  } catch {
    throw new SummaryError('account-unavailable');
  }
  if (session === null || session === undefined) return { status: 'signed-out' };
  if (typeof session !== 'object' || typeof session.token !== 'string' || session.token === ''
    || typeof session.origin !== 'string' || session.origin === '') {
    throw new SummaryError('invalid-session');
  }

  const nowMs = options.now ?? Date.now();
  const offsetMinutes = options.offsetMinutes ?? new Date(nowMs).getTimezoneOffset();
  let bounds;
  try {
    bounds = getPeriodBounds(nowMs, offsetMinutes);
  } catch {
    throw new SummaryError('invalid-period');
  }
  const timezoneOffsetSeconds = eastOffsetSeconds(offsetMinutes);
  const requestOptions = {
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs,
    offsetMinutes,
  };
  const query = { end: bounds.tomorrowStartSec, tz: timezoneOffsetSeconds };
  const [summaryBiz, weekBiz, monthBiz] = await Promise.all([
    requestPlatformBiz(session, SUMMARY_PATH, {}, requestOptions),
    requestPlatformBiz(session, WEEK_COST_PATH, { ...query, start: bounds.weekStartSec }, requestOptions),
    requestPlatformBiz(session, WEEK_COST_PATH, { ...query, start: bounds.monthStartSec }, requestOptions),
  ]);

  let balance;
  let weekCost;
  let monthCost;
  try {
    balance = aggregateWalletBalances(summaryBiz);
    weekCost = aggregateCostReport(weekBiz);
    monthCost = aggregateCostReport(monthBiz);
  } catch {
    throw new SummaryError('invalid-response');
  }
  return {
    status: 'ok',
    fetchedAt: new Date(nowMs).toISOString(),
    timezoneOffsetSeconds,
    periods: bounds,
    balance,
    usage: {
      week: { cost: weekCost },
      month: { cost: monthCost },
    },
  };
}
