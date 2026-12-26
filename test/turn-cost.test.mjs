import test from 'node:test';
import assert from 'node:assert/strict';

let definition;
globalThis.window = {
  __ModuleLoader__: {
    load(next) {
      definition = next;
    },
  },
};
await import('../client.js');
assert.ok(definition && definition.id === 'dsh-balance-usage');

const fakeReact = {
  createElement() {},
  useCallback() {},
  useEffect() {},
  useRef() {},
  useState() {},
  Component: class {},
};
const plugin = definition.factory(name => name === 'react' ? fakeReact : { createPortal() {} });
const {
  estimateTurnCost,
  turnCostTooltip,
  isDeepSeekPeak,
  approximateMoney,
  isTurnUsageButton,
  findTurnUsageAnchor,
} = plugin.__test;

// Beijing is permanently UTC+8, so construct its wall-clock instants directly.
const beijing = (year, month, day, hour, minute = 0) =>
  Date.UTC(year, month - 1, day, hour - 8, minute);

const flash = (overrides = {}) => ({
  uncachedInputTokens: 1_000_000,
  cacheReadTokens: 1_000_000,
  cacheWriteTokens: 0,
  outputTokens: 1_000_000,
  totalTokens: 3_000_000,
  routes: [{ provider: 'deepseek-account', model: 'deepseek-flash' }],
  ...overrides,
});
const pro = (overrides = {}) => ({
  uncachedInputTokens: 1_000_000,
  cacheReadTokens: 1_000_000,
  cacheWriteTokens: 0,
  outputTokens: 1_000_000,
  routes: [{ provider: 'deepseek-account', model: 'deepseek-v4-pro' }],
  ...overrides,
});

test('turn pricing uses official peak and off-peak rates with exact decimal amount', () => {
  const atPeak = beijing(2026, 12, 21, 15);
  const flashPeak = estimateTurnCost(flash(), atPeak);
  assert.equal(flashPeak.status, 'ok');
  assert.equal(flashPeak.peak, true);
  assert.equal(flashPeak.periodKnown, true);
  assert.equal(flashPeak.modelKey, 'deepseek-flash');
  assert.equal(flashPeak.amount, '10.04');
  assert.equal(flashPeak.scaled, 1_004_000_000n);
  assert.deepEqual(flashPeak.parts.map(part => part.amount), ['0.04', '2', '8']);
  assert.deepEqual(flashPeak.routes, ['deepseek-account/deepseek-flash']);

  const offPeak = estimateTurnCost(flash(), beijing(2026, 12, 21, 12));
  assert.equal(offPeak.peak, false);
  assert.equal(offPeak.amount, '5.02');

  assert.equal(estimateTurnCost(pro(), atPeak).amount, '36.3');
  assert.equal(estimateTurnCost(pro(), beijing(2026, 12, 21, 20)).amount, '18.15');
});

test('flash model aliases resolve to the same rates and duplicate routes are harmless', () => {
  for (const model of [
    'deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4.1-flash',
    'deepseek-v4.1-flash-1214', ' DeepSeek-V4.1-Flash ',
  ]) {
    const cost = estimateTurnCost(flash({
      routes: [
        { provider: 'deepseek-account', model },
        { provider: 'another-provider', model: 'deepseek-flash' },
      ],
    }), beijing(2026, 12, 21, 15));
    assert.equal(cost.status, 'ok', model);
    assert.equal(cost.amount, '10.04', model);
  }
  for (const model of ['deepseek-v4-pro', 'deepseek-v4-pro-0813']) {
    assert.equal(estimateTurnCost(pro({ routes: [{ model }] }), beijing(2026, 12, 21, 15)).status, 'ok');
  }
});

test('peak schedule follows Beijing weekdays 09–12 and 14–18 with UTC+8 boundaries', () => {
  const monday = [21, 22, 23].map(day => beijing(2026, 12, day, 15));
  for (const ts of monday) assert.equal(isDeepSeekPeak(ts), true);
  assert.equal(isDeepSeekPeak(beijing(2026, 12, 21, 8, 59)), false);
  assert.equal(isDeepSeekPeak(beijing(2026, 12, 21, 9)), true);
  assert.equal(isDeepSeekPeak(beijing(2026, 12, 21, 11, 59)), true);
  assert.equal(isDeepSeekPeak(beijing(2026, 12, 21, 12)), false);
  assert.equal(isDeepSeekPeak(beijing(2026, 12, 21, 13, 59)), false);
  assert.equal(isDeepSeekPeak(beijing(2026, 12, 21, 14)), true);
  assert.equal(isDeepSeekPeak(beijing(2026, 12, 21, 17, 59)), true);
  assert.equal(isDeepSeekPeak(beijing(2026, 12, 21, 18)), false);
  assert.equal(isDeepSeekPeak(Date.UTC(2026, 11, 21, 1, 0)), true); // 09:00 Beijing
  assert.equal(isDeepSeekPeak(beijing(2026, 12, 26, 10)), false); // Saturday
  assert.equal(isDeepSeekPeak(beijing(2026, 12, 27, 15)), false); // Sunday
  assert.equal(isDeepSeekPeak(beijing(2026, 12, 19, 10)), false); // previous Saturday
  assert.equal(isDeepSeekPeak(beijing(2026, 12, 20, 10)), false); // previous Sunday
});

test('official weekday holidays use off-peak rates and the next workday returns to peak', () => {
  for (const date of [
    [2025, 5, 1], [2026, 1, 1], [2026, 2, 23], [2026, 5, 1],
    [2026, 6, 19], [2026, 9, 25], [2026, 10, 1], [2026, 10, 7],
  ]) {
    const ts = beijing(...date, 10);
    assert.equal(isDeepSeekPeak(ts), false, date.join('-'));
    assert.equal(estimateTurnCost(flash(), ts).amount, '5.02');
  }
  for (const date of [[2026, 2, 24], [2026, 5, 6], [2026, 6, 22], [2026, 9, 28], [2026, 10, 8]]) {
    assert.equal(isDeepSeekPeak(beijing(...date, 10)), true, date.join('-'));
  }
});

test('cache-write tokens are explicit and priced conservatively as uncached input', () => {
  const usage = flash({
    uncachedInputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    cacheWriteTokens: 1_000_000,
  });
  const cost = estimateTurnCost(usage, beijing(2026, 12, 21, 15));
  assert.equal(cost.status, 'ok');
  assert.equal(cost.amount, '2');
  const write = cost.parts.find(part => part.key === 'cacheWrite');
  assert.match(write.label, /暂按未命中输入单价/);
  assert.equal(write.rateFen, 200);
});

test('optional cache counters default to zero and very small costs stay exact', () => {
  const cost = estimateTurnCost({
    uncachedInputTokens: 1,
    outputTokens: 0,
    routes: [{ model: 'deepseek-flash' }],
  }, beijing(2026, 12, 21, 15));
  assert.equal(cost.status, 'ok');
  assert.equal(cost.amount, '0.000002');
  assert.equal(cost.scaled, 200n);
  assert.equal(approximateMoney(cost.amount), '<¥0.01');
  assert.match(turnCostTooltip(cost), /未命中输入 1 tok × ¥2\/百万 = ¥0\.000002/);
  assert.match(turnCostTooltip(cost), /估算合计 ¥0\.000002/);
});

test('missing or unknown end time falls back to peak pricing explicitly', () => {
  for (const ts of [undefined, null, 0, -1, Number.NaN, 'not-a-date']) {
    const cost = estimateTurnCost(flash(), ts);
    assert.equal(cost.status, 'ok');
    assert.equal(cost.peak, true);
    assert.equal(cost.periodKnown, false);
    assert.equal(cost.amount, '10.04');
    assert.match(turnCostTooltip(cost), /结束时间未知时按高峰价保守估算/);
  }
  const live = estimateTurnCost(flash(), beijing(2026, 12, 21, 15));
  assert.doesNotMatch(turnCostTooltip(live), /结束时间未知/);
  assert.match(turnCostTooltip(live), /计价时段：高峰（北京时间，按本轮结束时间判断）/);
});

test('unknown, missing, and mixed model routes report a stable non-ok reason', () => {
  const ts = beijing(2026, 12, 21, 15);
  const missing = estimateTurnCost(flash({ routes: undefined }), ts);
  assert.equal(missing.status, 'unsupported');
  assert.equal(missing.reason, 'missing-route');
  assert.match(turnCostTooltip(missing), /未包含模型信息/);

  const empty = estimateTurnCost(flash({ routes: [{ model: '' }, null] }), ts);
  assert.equal(empty.reason, 'missing-route');

  const unknown = estimateTurnCost(flash({ routes: [{ provider: 'other', model: 'gpt-4o' }] }), ts);
  assert.equal(unknown.status, 'unsupported');
  assert.equal(unknown.reason, 'unknown-model');
  assert.deepEqual(unknown.models, ['gpt-4o']);
  assert.match(turnCostTooltip(unknown), /尚未收录模型 gpt-4o/);

  const mixed = estimateTurnCost(flash({
    routes: [{ provider: 'deepseek-account', model: 'deepseek-flash' }, { model: 'deepseek-v4-pro' }],
  }), ts);
  assert.equal(mixed.status, 'mixed');
  assert.deepEqual(mixed.models, ['deepseek-flash', 'deepseek-v4-pro']);
  assert.match(turnCostTooltip(mixed), /使用了多个模型.*无法准确估算/);
  assert.doesNotMatch(turnCostTooltip(mixed), /估算合计/);
});

test('malformed usage returns unavailable or invalid without throwing', () => {
  assert.equal(estimateTurnCost(null, Date.now()).status, 'unavailable');
  assert.equal(estimateTurnCost(undefined, Date.now()).status, 'unavailable');
  assert.equal(turnCostTooltip({ status: 'unavailable' }), '');

  for (const overrides of [
    { uncachedInputTokens: -1 }, { uncachedInputTokens: 1.5 }, { uncachedInputTokens: '100' },
    { outputTokens: -1 }, { outputTokens: undefined }, { cacheReadTokens: -2 },
    { cacheWriteTokens: 0.5 }, { cacheReadTokens: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    const cost = estimateTurnCost(flash(overrides), Date.now());
    assert.equal(cost.status, 'invalid', JSON.stringify(overrides));
    assert.equal(turnCostTooltip(cost), '本轮 token 用量数据无效，无法估算余额消耗。');
  }
});

test('tooltip shows formula, grouped tokens, rates and the billing disclaimer', () => {
  const tip = turnCostTooltip(estimateTurnCost(flash({ cacheWriteTokens: 1_000_000 }), beijing(2026, 12, 21, 15)));
  assert.match(tip, /模型：DeepSeek-V4\.1-Flash（deepseek-account\/deepseek-flash）/);
  assert.match(tip, /缓存命中输入 1,000,000 tok × ¥0\.04\/百万 = ¥0\.040000/);
  assert.match(tip, /缓存未命中输入 1,000,000 tok × ¥2\/百万 = ¥2\.000000/);
  assert.match(tip, /输出 1,000,000 tok × ¥8\/百万 = ¥8\.000000/);
  assert.match(tip, /缓存写入（暂按未命中输入单价估算） 1,000,000 tok × ¥2\/百万 = ¥2\.000000/);
  assert.match(tip, /估算合计 ¥12\.040000/);
  assert.match(tip, /未计平台优惠及其他服务，实际扣费以平台账单为准/);
});

test('badge amount formatting rounds cents and avoids claiming an exact fee', () => {
  assert.equal(approximateMoney('0.260165'), '≈¥0.26');
  assert.equal(approximateMoney('0.005'), '≈¥0.01');
  assert.equal(approximateMoney('1.005'), '≈¥1.01');
  assert.equal(approximateMoney('1.004'), '≈¥1.00');
  assert.equal(approximateMoney('0'), '≈¥0.00');
  assert.equal(approximateMoney('0.004999999'), '<¥0.01');
  assert.equal(approximateMoney('12.04'), '≈¥12.04');
});

function fakeButton(text, ariaLabel, ariaHaspopup, parentElement) {
  return {
    textContent: text,
    parentElement,
    ariaHaspopup,
    getAttribute(name) {
      if (name === 'aria-label') return ariaLabel;
      if (name === 'aria-haspopup') return ariaHaspopup;
      return null;
    },
  };
}

function fakeTurnTailRoot(buttons) {
  return {
    isConnected: true,
    querySelectorAll(selector) {
      if (selector === 'button[aria-haspopup="dialog"]') {
        return buttons.filter(button => button.ariaHaspopup === 'dialog');
      }
      if (selector === 'button') return buttons;
      throw new Error(`unexpected selector: ${selector}`);
    },
  };
}

test('turn cost anchor prefers the built-in usage button over earlier dialog buttons', () => {
  const endInfo = {};
  const usageRoot = { parentElement: endInfo };
  const decoyRoot = { parentElement: endInfo };
  const decoy = fakeButton('查看计划', '查看计划', 'dialog', decoyRoot);
  for (const label of ['用量 712K tok', 'Usage 712K tok', 'Использование 712K tok']) {
    const usage = fakeButton(label, '', 'dialog', usageRoot);
    const root = fakeTurnTailRoot([decoy, usage]);
    const anchor = findTurnUsageAnchor(root);
    assert.equal(anchor.button, usage, label);
    assert.equal(anchor.usageRoot, usageRoot, label);
    assert.equal(anchor.endInfo, endInfo, label);
  }
});

test('turn cost anchor accepts an accessible label and ignores unrelated or detached controls', () => {
  const endInfo = {};
  const usageRoot = { parentElement: endInfo };
  const labelled = fakeButton('', 'Usage 1.2M tok', 'dialog', usageRoot);
  assert.equal(isTurnUsageButton(labelled), true);
  assert.equal(findTurnUsageAnchor(fakeTurnTailRoot([labelled])).button, labelled);

  const decoy = fakeButton('查看计划', '查看计划', 'dialog', { parentElement: endInfo });
  assert.equal(findTurnUsageAnchor(fakeTurnTailRoot([decoy])), null);
  assert.equal(findTurnUsageAnchor({ ...fakeTurnTailRoot([labelled]), isConnected: false }), null);
  assert.equal(findTurnUsageAnchor(null), null);
  assert.equal(findTurnUsageAnchor(fakeTurnTailRoot([fakeButton('用量 1K tok', '', 'dialog', null)])), null);
});
