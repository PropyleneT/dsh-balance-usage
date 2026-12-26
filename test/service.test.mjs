import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { apply, createSummaryHandler, ROUTE_PATH } from '../index.js';
import {
  CLIENT_VERSION,
  SummaryError,
  buildPlatformHeaders,
  collectSummary,
  requestPlatformBiz,
} from '../lib/service.js';

const NOW = Date.UTC(2026, 11, 21, 6, 24); // Monday 14:24 in Shanghai
const OFFSET = -480;
const SESSION = {
  origin: 'https://platform.deepseek.com',
  token: 'test-secret-token-never-return',
  requestHeaders: { cookie: 'deployment=test-cookie', 'x-custom-deployment': 'yes' },
};

test('manifest and platform request target DSH 0.3.0-rc.5', async () => {
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(manifest.version, '1.1.1');
  assert.equal(manifest.engines.dsh, '^0.3.0-rc.5');
  assert.equal(CLIENT_VERSION, '0.3.0-rc.5');
});

const ok = biz => ({ status: 200, ok: true, json: async () => ({ code: 0, data: { biz_data: biz } }) });

function fixtureFetch(calls = []) {
  return async (url, init) => {
    calls.push({ url, init });
    if (url.pathname === '/api/v0/users/get_user_summary') {
      return ok({
        normal_wallets: [{ currency: 'CNY', balance: '8.6510832000000000' }],
        bonus_wallets: [{ currency: 'CNY', balance: '0' }],
      });
    }
    if (url.pathname === '/api/v0/usage/by_api_key/cost') {
      const month = url.searchParams.get('start') === String(Date.UTC(2026, 10, 30, 16) / 1000);
      return ok({
        data: [{
          currency: 'CNY',
          series: [{ buckets: [{ cost: month ? '1.1000000' : '0.9000000' }] }],
          function_series: [{ buckets: [{ cost: '0.2489168' }] }],
        }],
      });
    }
    throw new Error(`unexpected URL: ${url}`);
  };
}

test('summary returns normalized balances and costs, and builds authenticated requests', async () => {
  const calls = [];
  const result = await collectSummary(
    { deepseekAccount: { getPlatformSession: async () => SESSION } },
    { now: NOW, offsetMinutes: OFFSET, fetchImpl: fixtureFetch(calls), timeoutMs: 1234 },
  );

  assert.equal(calls.length, 3);
  assert.equal(result.status, 'ok');
  assert.equal(result.fetchedAt, new Date(NOW).toISOString());
  assert.equal(result.timezoneOffsetSeconds, 28_800);
  assert.deepEqual(result.balance, [
    { currency: 'CNY', total: '8.6510832', normal: '8.6510832', bonus: '0' },
  ]);
  assert.deepEqual(result.usage, {
    week: { cost: [{ currency: 'CNY', amount: '1.1489168' }] },
    month: { cost: [{ currency: 'CNY', amount: '1.3489168' }] },
  });
  assert.equal(result.periods.weekStartSec, Date.UTC(2026, 11, 20, 16) / 1000);
  assert.equal(result.periods.monthStartSec, Date.UTC(2026, 10, 30, 16) / 1000);
  assert.equal(JSON.stringify(result).includes(SESSION.token), false);
  assert.equal(JSON.stringify(result).includes('deployment=test-cookie'), false);

  const summaryCall = calls.find(call => call.url.pathname === '/api/v0/users/get_user_summary');
  const weekCall = calls.find(call =>
    call.url.pathname === '/api/v0/usage/by_api_key/cost'
    && call.url.searchParams.get('start') === String(result.periods.weekStartSec));
  const monthCall = calls.find(call =>
    call.url.pathname === '/api/v0/usage/by_api_key/cost'
    && call.url.searchParams.get('start') === String(result.periods.monthStartSec));
  assert.ok(summaryCall && weekCall && monthCall);
  for (const call of calls) {
    assert.equal(call.init.method, 'GET');
    assert.equal(call.init.redirect, 'error');
    assert.ok(call.init.signal instanceof AbortSignal);
    assert.equal(call.init.headers.accept, 'application/json');
    assert.equal(call.init.headers['x-dsh-auth-token'], SESSION.token);
    assert.equal(call.init.headers['x-client-platform'], 'web');
    assert.equal(call.init.headers['x-client-version'], CLIENT_VERSION);
    assert.equal(call.init.headers['x-client-locale'], 'zh_CN');
    assert.equal(call.init.headers['x-client-timezone-offset'], '28800');
    assert.equal(call.init.headers.origin, 'https://platform.deepseek.com');
    assert.equal(call.init.headers.referer, 'https://platform.deepseek.com/usage');
    assert.equal(call.init.headers.cookie, 'deployment=test-cookie');
    assert.equal(call.init.headers['x-custom-deployment'], 'yes');
  }
  for (const call of [weekCall, monthCall]) {
    assert.equal(call.url.searchParams.get('tz'), '28800');
    assert.equal(call.url.searchParams.get('end'), String(Date.UTC(2026, 11, 21, 16) / 1000));
  }
});

test('buildPlatformHeaders does not mutate session metadata and rejects an invalid origin', () => {
  const before = structuredClone(SESSION);
  const headers = buildPlatformHeaders(SESSION, { offsetMinutes: 300 });
  assert.equal(headers['x-client-timezone-offset'], '-18000');
  assert.deepEqual(SESSION, before);
  assert.throws(() => buildPlatformHeaders({ ...SESSION, origin: 'not a URL' }), error =>
    error instanceof SummaryError && error.code === 'invalid-session');
});

test('signed-out session does not make a network request', async () => {
  let called = false;
  const result = await collectSummary(
    { deepseekAccount: { getPlatformSession: async () => null } },
    { fetchImpl: async () => { called = true; throw new Error('must not fetch'); } },
  );
  assert.deepEqual(result, { status: 'signed-out' });
  assert.equal(called, false);
});

test('platform errors map to stable token-free codes', async t => {
  const cases = [
    ['unauthorized on 401', async () => ({ status: 401, ok: false }), 'unauthorized'],
    ['unauthorized on 403', async () => ({ status: 403, ok: false }), 'unauthorized'],
    ['upstream HTTP error', async () => ({ status: 503, ok: false }), 'upstream-http'],
    ['rejected business response', async () => ({ status: 200, ok: true, json: async () => ({ code: 40003, msg: 'x' }) }), 'upstream-rejected'],
    ['not JSON', async () => ({ status: 200, ok: true, json: async () => { throw new SyntaxError('bad'); } }), 'invalid-response'],
    ['missing biz_data', async () => ({ status: 200, ok: true, json: async () => ({ code: 0, data: {} }) }), 'invalid-response'],
    ['network failure', async () => { throw new TypeError('fetch failed'); }, 'unreachable'],
    ['timeout', async () => { const error = new Error('timed out'); error.name = 'TimeoutError'; throw error; }, 'timeout'],
  ];
  for (const [name, response, expected] of cases) {
    await t.test(name, async () => {
      await assert.rejects(
        requestPlatformBiz(SESSION, '/api/v0/users/get_user_summary', {}, { fetchImpl: response, timeoutMs: 1 }),
        error => error instanceof SummaryError && error.code === expected && !error.message.includes(SESSION.token),
      );
    });
  }
});

test('malformed upstream rows become invalid-response, and unavailable account is explicit', async () => {
  const badFetch = async url => {
    if (url.pathname.endsWith('get_user_summary')) return ok({ normal_wallets: [{ currency: 'CNY', balance: 'bad' }] });
    return ok({ data: [] });
  };
  await assert.rejects(
    collectSummary(
      { deepseekAccount: { getPlatformSession: async () => SESSION } },
      { now: NOW, offsetMinutes: OFFSET, fetchImpl: badFetch },
    ),
    error => error instanceof SummaryError && error.code === 'invalid-response',
  );
  await assert.rejects(
    collectSummary({}, {}),
    error => error instanceof SummaryError && error.code === 'account-unavailable',
  );
  await assert.rejects(
    collectSummary({ deepseekAccount: { getPlatformSession: async () => { throw new Error('no service'); } } }, {}),
    error => error instanceof SummaryError && error.code === 'account-unavailable',
  );
});

function fakeResponse() {
  return {
    status: 0,
    headers: {},
    body: '',
    headersSent: false,
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    writeHead(status, headers = {}) {
      this.status = status;
      for (const [name, value] of Object.entries(headers)) this.headers[name.toLowerCase()] = value;
    },
    end(text = '') { this.body = String(text); },
  };
}

test('HTTP handler serves only GET, sets no-store, and never exposes the token', async () => {
  const handler = createSummaryHandler(
    () => ({ getPlatformSession: async () => SESSION }),
    { now: NOW, offsetMinutes: OFFSET, fetchImpl: fixtureFetch() },
  );
  const response = fakeResponse();
  await handler({ method: 'GET' }, response);
  assert.equal(response.status, 200);
  assert.equal(response.headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.equal(response.headers['x-content-type-options'], 'nosniff');
  assert.equal(response.body.includes(SESSION.token), false);
  assert.equal(JSON.parse(response.body).balance[0].total, '8.6510832');

  const postResponse = fakeResponse();
  await handler({ method: 'POST' }, postResponse);
  assert.equal(postResponse.status, 405);
  assert.equal(postResponse.headers.allow, 'GET');
  assert.equal(JSON.parse(postResponse.body).code, 'method-not-allowed');
});

test('HTTP handler reduces errors to a 502 JSON code', async () => {
  const handler = createSummaryHandler(
    () => ({ getPlatformSession: async () => SESSION }),
    { fetchImpl: async () => ({ status: 500, ok: false }) },
  );
  const response = fakeResponse();
  await handler({ method: 'GET' }, response);
  assert.equal(response.status, 502);
  assert.deepEqual(JSON.parse(response.body), { status: 'error', code: 'upstream-http' });
  assert.equal(response.body.includes(SESSION.token), false);

  const signedOut = createSummaryHandler(() => ({ getPlatformSession: async () => null }));
  const signedOutResponse = fakeResponse();
  await signedOut({ method: 'GET' }, signedOutResponse);
  assert.equal(signedOutResponse.status, 200);
  assert.deepEqual(JSON.parse(signedOutResponse.body), { status: 'signed-out' });
});

test('host plugin registers one exact route and returns its disposer', () => {
  let injectDependencies;
  let registered;
  let disposerCalled = false;
  let cleanup;
  const account = { getPlatformSession: async () => SESSION };
  const ctx = {
    inject(dependencies, callback) {
      injectDependencies = dependencies;
      callback({
        webServer: {
          register(route) {
            registered = route;
            return () => { disposerCalled = true; };
          },
        },
        get(name) {
          assert.equal(name, 'deepseekAccount');
          return account;
        },
        effect(callback) {
          cleanup = callback();
        },
      });
    },
  };
  apply(ctx);
  assert.deepEqual(injectDependencies, ['deepseekAccount', 'webServer']);
  assert.equal(registered.kind, 'exact');
  assert.equal(registered.path, '/dsh-balance-usage/summary');
  assert.equal(registered.path, ROUTE_PATH);
  assert.equal(typeof registered.handler, 'function');
  assert.equal(registered.auth, undefined);
  cleanup();
  assert.equal(disposerCalled, true);
});
