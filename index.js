import { collectSummary, SummaryError } from './lib/service.js';

export const name = 'dsh-balance-usage';
export const ROUTE_PATH = '/dsh-balance-usage/summary';

function sendJson(response, status, body) {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  response.end(text);
}

/**
 * Create the exact HTTP route handler. Kept separate so its method guard and
 * error reduction can be tested without a live web server or account token.
 */
export function createSummaryHandler(getAccount, options = {}) {
  return async (request, response) => {
    if (request.method !== 'GET') {
      response.setHeader?.('allow', 'GET');
      sendJson(response, 405, { status: 'error', code: 'method-not-allowed' });
      return;
    }
    try {
      const ctx = { deepseekAccount: getAccount() };
      sendJson(response, 200, await collectSummary(ctx, options));
    } catch (error) {
      const code = error instanceof SummaryError ? error.code : 'internal';
      if (!(error instanceof SummaryError)) {
        console.warn('[dsh-balance-usage] summary failed:', error instanceof Error ? error.message : 'unknown error');
      }
      sendJson(response, 502, { status: 'error', code });
    }
  };
}

/**
 * Host entry. The route is an exact registration on the authenticated
 * webServer; the browser only ever sees our normalized snapshot.
 */
export function apply(ctx) {
  ctx.inject(['deepseekAccount', 'webServer'], hostCtx => {
    hostCtx.effect(
      () => hostCtx.webServer.register({
        kind: 'exact',
        path: ROUTE_PATH,
        handler: createSummaryHandler(() => hostCtx.get('deepseekAccount')),
      }),
      'dsh-balance-usage: HTTP summary route',
    );
  });
}
