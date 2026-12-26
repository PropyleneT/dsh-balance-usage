window.__ModuleLoader__.load({
  id: 'dsh-balance-usage',
  factory(require) {
    const React = require('react');
    const { createPortal } = require('react-dom');
    const h = React.createElement;
    const { useCallback, useEffect, useRef, useState } = React;

    const ENDPOINT = '/dsh-balance-usage/summary';
    const REFRESH_MS = 60_000;
    const TURN_COST_SLOT_ID = 'dsh-balance-usage-turn-cost';

    // DeepSeek 官方人民币牌价，单位：分 / 百万 tokens。
    // https://api-docs.deepseek.com/zh-cn/quick_start/pricing
    // 这里只用于逐轮估算；账户底栏的余额、本周和本月仍以平台账单接口为准。
    const DEEPSEEK_PRICES = {
      'deepseek-flash': {
        label: 'DeepSeek-V4.1-Flash',
        peak: { cacheRead: 4, uncachedInput: 200, output: 800 },
        offPeak: { cacheRead: 2, uncachedInput: 100, output: 400 },
      },
      'deepseek-v4-pro': {
        label: 'DeepSeek-V4-Pro',
        peak: { cacheRead: 30, uncachedInput: 900, output: 2700 },
        offPeak: { cacheRead: 15, uncachedInput: 450, output: 1350 },
      },
    };

    const DEEPSEEK_MODEL_ALIASES = {
      'deepseek-flash': 'deepseek-flash',
      'deepseek-v4-flash': 'deepseek-flash',
      'deepseek-v4.1-flash': 'deepseek-flash',
      'deepseek-v4.1-flash-1214': 'deepseek-flash',
      'deepseek-v4-flash-vision-exp': 'deepseek-flash',
      'deepseek-v4-pro': 'deepseek-v4-pro',
      'deepseek-v4-pro-0813': 'deepseek-v4-pro',
    };

    // 官方计费规则：北京时间周一至周五 09:00–12:00、14:00–18:00 为高峰，
    // 其余时段（含周末及中国法定节假日全天）为空闲。覆盖 2025–2026 年官方放假安排。
    const DEEPSEEK_HOLIDAY_RANGES = [
      ['2025-01-01', '2025-01-01'],
      ['2025-01-28', '2025-02-04'],
      ['2025-04-04', '2025-04-06'],
      ['2025-05-01', '2025-05-05'],
      ['2025-05-31', '2025-06-02'],
      ['2025-10-01', '2025-10-08'],
      ['2026-01-01', '2026-01-03'],
      ['2026-02-15', '2026-02-23'],
      ['2026-04-04', '2026-04-06'],
      ['2026-05-01', '2026-05-05'],
      ['2026-06-19', '2026-06-21'],
      ['2026-09-25', '2026-09-27'],
      ['2026-10-01', '2026-10-07'],
    ];

    function buildHolidaySet(ranges) {
      const days = new Set();
      for (const [start, end] of ranges) {
        const from = Date.parse(`${start}T00:00:00Z`);
        const to = Date.parse(`${end}T00:00:00Z`);
        for (let day = from; day <= to; day += 86_400_000) {
          days.add(new Date(day).toISOString().slice(0, 10));
        }
      }
      return days;
    }

    const DEEPSEEK_HOLIDAYS = buildHolidaySet(DEEPSEEK_HOLIDAY_RANGES);

    function normalizeDeepSeekModel(model) {
      return String(model || '').trim().toLowerCase();
    }

    function deepSeekModelKey(model) {
      const normalized = normalizeDeepSeekModel(model);
      return Object.prototype.hasOwnProperty.call(DEEPSEEK_MODEL_ALIASES, normalized)
        ? DEEPSEEK_MODEL_ALIASES[normalized]
        : null;
    }

    function beijingDateParts(timestampMs) {
      const date = new Date(Number(timestampMs) + 8 * 3_600_000);
      return {
        day: date.getUTCDay(),
        dateKey: date.toISOString().slice(0, 10),
        minutes: date.getUTCHours() * 60 + date.getUTCMinutes(),
      };
    }

    function isDeepSeekPeak(timestampMs) {
      const ms = Number(timestampMs);
      if (!Number.isFinite(ms)) return true;
      const { day, dateKey, minutes } = beijingDateParts(ms);
      if (day === 0 || day === 6) return false;
      if (DEEPSEEK_HOLIDAYS.has(dateKey)) return false;
      return (minutes >= 9 * 60 && minutes < 12 * 60)
        || (minutes >= 14 * 60 && minutes < 18 * 60);
    }

    function tokenBigInt(value) {
      return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
        ? BigInt(value)
        : null;
    }

    function optionalTokenBigInt(value) {
      return value === undefined || value === null ? 0n : tokenBigInt(value);
    }

    // scaled 的单位是 0.00000001 元：tokens × (分 / 百万) ÷ 1e8。
    function scaledYuanString(scaled) {
      const digits = scaled.toString().padStart(9, '0');
      const whole = digits.slice(0, -8).replace(/^0+(?=\d)/, '');
      const fraction = digits.slice(-8).replace(/0+$/, '');
      return fraction ? `${whole}.${fraction}` : whole;
    }

    function formatScaledYuan(scaled, places) {
      const digits = Math.max(0, Math.min(8, places));
      const factor = 10n ** BigInt(8 - digits);
      const rounded = (scaled + factor / 2n) / factor;
      const text = rounded.toString().padStart(digits + 1, '0');
      const whole = groupDigits(text.slice(0, text.length - digits));
      if (digits === 0) return `¥${whole}`;
      return `¥${whole}.${text.slice(-digits)}`;
    }

    function fenRateText(rateFen) {
      const text = String(rateFen).padStart(3, '0');
      const whole = text.slice(0, -2).replace(/^0+(?=\d)/, '');
      const fraction = text.slice(-2).replace(/0+$/, '');
      return fraction ? `${whole}.${fraction}` : whole;
    }

    function approximateMoney(amount) {
      const money = formatMoney(amount, 'CNY');
      return money.startsWith('<') ? money : `≈${money}`;
    }

    // 逐轮费用估算：只使用 DSH 已归一化的 TurnTokenUsage，不读取会话内容。
    function estimateTurnCost(usage, timestampMs) {
      if (!usage || typeof usage !== 'object') return { status: 'unavailable' };
      const uncachedInput = tokenBigInt(usage.uncachedInputTokens);
      const output = tokenBigInt(usage.outputTokens);
      const cacheRead = optionalTokenBigInt(usage.cacheReadTokens);
      const cacheWrite = optionalTokenBigInt(usage.cacheWriteTokens);
      if (uncachedInput === null || output === null || cacheRead === null || cacheWrite === null) {
        return { status: 'invalid' };
      }

      const routes = Array.isArray(usage.routes) ? usage.routes : [];
      const labels = [];
      const models = [];
      for (const route of routes) {
        if (!route || typeof route !== 'object' || typeof route.model !== 'string') continue;
        const label = route.provider ? `${route.provider}/${route.model}` : route.model;
        if (!labels.includes(label)) labels.push(label);
        const model = normalizeDeepSeekModel(route.model);
        if (model && !models.includes(model)) models.push(model);
      }
      if (models.length === 0) {
        return { status: 'unsupported', reason: 'missing-route', labels };
      }
      const keys = [];
      for (const model of models) {
        const key = deepSeekModelKey(model);
        if (!key) {
          return { status: 'unsupported', reason: 'unknown-model', models, labels };
        }
        if (!keys.includes(key)) keys.push(key);
      }
      if (keys.length > 1) {
        return { status: 'mixed', models: keys, labels };
      }

      const modelKey = keys[0];
      const price = DEEPSEEK_PRICES[modelKey];
      const periodKnown = Number.isFinite(Number(timestampMs)) && Number(timestampMs) > 0;
      const peak = periodKnown ? isDeepSeekPeak(timestampMs) : true;
      const rates = peak ? price.peak : price.offPeak;
      const components = [
        { key: 'cacheRead', label: '缓存命中输入', tokens: cacheRead, rateFen: rates.cacheRead },
        { key: 'uncachedInput', label: '缓存未命中输入', tokens: uncachedInput, rateFen: rates.uncachedInput },
        { key: 'output', label: '输出', tokens: output, rateFen: rates.output },
      ];
      if (cacheWrite > 0n) {
        components.push({
          key: 'cacheWrite',
          label: '缓存写入（暂按未命中输入单价估算）',
          tokens: cacheWrite,
          rateFen: rates.uncachedInput,
        });
      }
      let scaled = 0n;
      const parts = components.map(component => {
        const subtotal = component.tokens * BigInt(component.rateFen);
        scaled += subtotal;
        return {
          key: component.key,
          label: component.label,
          tokens: Number(component.tokens),
          rateFen: component.rateFen,
          amount: scaledYuanString(subtotal),
        };
      });
      return {
        status: 'ok',
        currency: 'CNY',
        modelKey,
        modelLabel: price.label,
        routes: labels,
        peak,
        periodKnown,
        amount: scaledYuanString(scaled),
        scaled,
        parts,
      };
    }

    function turnCostTooltip(cost) {
      if (cost.status === 'unavailable') return '';
      if (cost.status === 'invalid') return '本轮 token 用量数据无效，无法估算余额消耗。';
      if (cost.status === 'unsupported') {
        if (cost.reason === 'missing-route') {
          return '无法估算本轮余额消耗：本轮用量未包含模型信息。';
        }
        const names = (cost.models || []).join('、');
        return `无法估算本轮余额消耗：尚未收录模型 ${names} 的 DeepSeek 官方牌价。`;
      }
      if (cost.status === 'mixed') {
        return `本轮使用了多个模型（${(cost.routes || cost.models).join('、')}），token 用量未按模型拆分，无法准确估算单轮余额消耗。`;
      }
      const lines = ['本轮 DeepSeek 余额消耗估算'];
      lines.push(`模型：${cost.modelLabel}（${(cost.routes || []).join('、') || cost.modelKey}）`);
      lines.push(`计价时段：${cost.peak ? '高峰' : '空闲'}（北京时间${cost.periodKnown ? '，按本轮结束时间判断' : '，结束时间未知时按高峰价保守估算'}）`);
      for (const part of cost.parts) {
        lines.push(`${part.label} ${groupDigits(String(part.tokens))} tok × ¥${fenRateText(part.rateFen)}/百万 = ${formatScaledYuan(BigInt(0) + parseScaledYuan(part.amount), 6)}`);
      }
      lines.push(`估算合计 ${formatScaledYuan(cost.scaled, 6)}`);
      lines.push('按 DeepSeek 官方人民币牌价估算；未计平台优惠及其他服务，实际扣费以平台账单为准。');
      return lines.join('\n');
    }

    function parseScaledYuan(amount) {
      const [whole, fraction = ''] = String(amount).split('.');
      return BigInt(whole) * 100_000_000n + BigInt((fraction + '00000000').slice(0, 8));
    }

    const CSS = `
[data-composer-dock]:has([data-dsh-balance-usage]) {
  width: 100%;
  max-width: var(--dsh-composer-card-max-width, 100%);
  flex-wrap: wrap;
  justify-content: flex-end;
}
.dsh-bu {
  display: flex;
  flex: 0 0 auto;
  justify-content: flex-end;
  order: 1;
  font-family: inherit;
}
.dsh-bu, .dsh-bu * { box-sizing: border-box; }
.dsh-bu__card {
  display: inline-flex;
  flex-direction: row;
  align-items: center;
  gap: 6px;
  min-height: 24px;
  padding: 2px 4px 2px 9px;
  white-space: nowrap;
  color: var(--dsw-alias-label-tertiary, #8c93a3);
  background: color-mix(in srgb, currentColor 4%, transparent);
  border: 1px solid color-mix(in srgb, currentColor 11%, transparent);
  border-radius: 9px;
  font-size: calc(var(--dsh-content-font-size-secondary, 13px) - 1px);
  line-height: 17px;
  font-variant-numeric: tabular-nums;
  pointer-events: auto;
  transition: border-color 140ms ease, background-color 140ms ease;
}
.dsh-bu__card:hover {
  background: color-mix(in srgb, currentColor 6%, transparent);
  border-color: color-mix(in srgb, currentColor 19%, transparent);
}
.dsh-bu__row { display: flex; align-items: center; }
.dsh-bu__row--top { gap: 8px; }
.dsh-bu__item { display: inline-flex; align-items: baseline; gap: 4px; white-space: nowrap; }
.dsh-bu__label { color: var(--dsw-alias-label-tertiary, #8c93a3); }
.dsh-bu__value { color: var(--dsw-alias-label-secondary, #b2b8c5); font-weight: 550; letter-spacing: 0.1px; }
.dsh-bu__balance .dsh-bu__value { color: var(--dsw-alias-label-primary, #eceff5); font-weight: 600; }
.dsh-bu__sep { color: var(--dsw-alias-separator-primary, #505667); user-select: none; }
.dsh-bu__warning { color: #e4a853; white-space: nowrap; font-size: 11px; }
.dsh-bu__refresh {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  flex: 0 0 20px;
  padding: 0;
  color: inherit;
  background: transparent;
  border: 0;
  border-radius: 6px;
  cursor: pointer;
  opacity: 0.8;
}
.dsh-bu__refresh:hover { opacity: 1; background: var(--dsw-alias-interactive-bg-hover, rgba(255,255,255,.08)); }
.dsh-bu__refresh:focus-visible { outline: 2px solid var(--dsw-alias-border-focus, #5b9dff); outline-offset: 1px; }
.dsh-bu__refresh[data-loading="true"] svg { animation: dsh-bu-spin 900ms linear infinite; }
.dsh-bu__notice { display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; }
.dsh-bu__spin { animation: dsh-bu-spin 900ms linear infinite; }
@keyframes dsh-bu-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) {
  .dsh-bu__refresh[data-loading="true"] svg, .dsh-bu__spin { animation: none; }
  .dsh-bu__card { transition: none; }
}
.dsh-bu-turncost-slot {
  display: inline-flex;
  align-items: center;
  align-self: center;
  flex: 0 0 auto;
  font-family: inherit;
}
.dsh-bu-turncost {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 7px;
  color: var(--dsw-alias-label-tertiary, #8c93a3);
  background: color-mix(in srgb, currentColor 5%, transparent);
  border: 1px solid color-mix(in srgb, currentColor 11%, transparent);
  border-radius: 999px;
  font-family: inherit;
  font-size: calc(var(--dsh-content-font-size-secondary, 13px) - 1px);
  line-height: 20px;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
  cursor: help;
  user-select: none;
  transition: border-color 140ms ease, background-color 140ms ease;
}
.dsh-bu-turncost:hover {
  background: color-mix(in srgb, currentColor 8%, transparent);
  border-color: color-mix(in srgb, currentColor 19%, transparent);
}
.dsh-bu-turncost__value {
  color: var(--dsw-alias-label-secondary, #b2b8c5);
  font-weight: 550;
  letter-spacing: 0.05px;
}
.dsh-bu-turncost[data-dsh-turn-cost="mixed"] .dsh-bu-turncost__value,
.dsh-bu-turncost[data-dsh-turn-cost="unsupported"] .dsh-bu-turncost__value,
.dsh-bu-turncost[data-dsh-turn-cost="invalid"] .dsh-bu-turncost__value {
  color: var(--dsw-alias-label-tertiary, #8c93a3);
  font-weight: 500;
}
`;

    const ERROR_TEXT = {
      unauthorized: '登录状态已失效，请重新登录',
      timeout: 'DeepSeek 平台响应超时，请稍后重试',
      unreachable: '暂时无法连接 DeepSeek 平台',
      'upstream-rejected': 'DeepSeek 平台暂时拒绝了用量查询',
      'invalid-response': '平台返回了无法识别的账务数据',
      'account-unavailable': 'DSH 账号服务尚未就绪',
      'invalid-session': '账号会话无效，请重新登录',
      'upstream-http': 'DeepSeek 平台暂时不可用',
      internal: '余额与用量暂时无法获取',
    };

    function errorText(code) {
      return ERROR_TEXT[code] || ERROR_TEXT.internal;
    }

    function currencySymbol(code) {
      switch (String(code || '').toUpperCase()) {
        case 'CNY': return '¥';
        case 'USD': return '$';
        case 'EUR': return '€';
        case 'GBP': return '£';
        case 'JPY': return '¥';
        default: return `${String(code || '').toUpperCase()} `;
      }
    }

    function groupDigits(digits) {
      return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    }

    // Round half up to two decimals using integer arithmetic. The caller only
    // passes normalized decimal strings from the host (or '0').
    function formatMoney(raw, currency) {
      const code = String(currency || 'CNY').toUpperCase();
      const symbol = currencySymbol(code);
      const text = String(raw ?? '0').trim();
      const match = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(text);
      if (match === null) return '—';
      const negative = match[1] === '-';
      const whole = match[2].replace(/^0+(?=\d)/, '');
      const fraction = match[3] || '';
      const firstTwo = (fraction + '00').slice(0, 2);
      const third = fraction.length > 2 ? fraction.charCodeAt(2) - 48 : 0;
      let cents = BigInt(whole) * 100n + BigInt(firstTwo) + (third >= 5 ? 1n : 0n);
      if (cents === 0n && !negative && /[1-9]/.test(fraction)) return `<${symbol}0.01`;
      if (cents === 0n) return `${symbol}0.00`;
      const digits = cents.toString().padStart(3, '0');
      const integerPart = groupDigits(digits.slice(0, -2));
      return `${negative ? '-' : ''}${symbol}${integerPart}.${digits.slice(-2)}`;
    }

    function primaryCurrency(data) {
      const balanceCodes = (data.balance || []).map(item => item.currency);
      const usageCodes = [
        ...((data.usage?.week?.cost) || []),
        ...((data.usage?.month?.cost) || []),
      ].map(item => item.currency);
      if (balanceCodes.includes('CNY')) return 'CNY';
      return balanceCodes[0] || usageCodes.find(code => code === 'CNY') || usageCodes[0] || 'CNY';
    }

    function balanceFor(data, currency) {
      return (data.balance || []).find(item => item.currency === currency)
        || (data.balance || [])[0]
        || { currency, total: '0', normal: '0', bonus: '0' };
    }

    function costFor(data, period, currency) {
      const list = data.usage?.[period]?.cost || [];
      return list.find(item => item.currency === currency) || list[0] || { currency, amount: '0' };
    }

    function localDate(seconds, offsetSeconds) {
      const date = new Date((seconds + offsetSeconds) * 1000);
      const month = String(date.getUTCMonth() + 1).padStart(2, '0');
      const day = String(date.getUTCDate()).padStart(2, '0');
      return `${month}-${day}`;
    }

    function timeText(iso) {
      const date = new Date(iso);
      if (Number.isNaN(date.getTime())) return '';
      return date.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
    }

    function tooltipFor(data) {
      const tz = data.timezoneOffsetSeconds;
      const sign = tz >= 0 ? '+' : '-';
      const abs = Math.abs(tz);
      const tzText = `UTC${sign}${String(Math.floor(abs / 3600)).padStart(2, '0')}:${String(Math.floor((abs % 3600) / 60)).padStart(2, '0')}`;
      const lines = [];
      for (const wallet of data.balance || []) {
        lines.push(`余额 ${formatMoney(wallet.total, wallet.currency)}（充值 ${formatMoney(wallet.normal, wallet.currency)}，赠送 ${formatMoney(wallet.bonus, wallet.currency)}）`);
      }
      for (const item of data.usage?.week?.cost || []) {
        lines.push(`本周用量 ${formatMoney(item.amount, item.currency)}（自 ${localDate(data.periods.weekStartSec, tz)} 起）`);
      }
      for (const item of data.usage?.month?.cost || []) {
        lines.push(`本月用量 ${formatMoney(item.amount, item.currency)}（自 ${localDate(data.periods.monthStartSec, tz)} 起）`);
      }
      lines.push(`统计时区 ${tzText} · 更新于 ${timeText(data.fetchedAt)}`);
      lines.push('点击刷新');
      return lines.join('\n');
    }

    function RefreshIcon(props) {
      return h('svg', {
        viewBox: '0 0 16 16', width: 12, height: 12, fill: 'none', 'aria-hidden': 'true',
        ...props,
      },
      h('path', {
        d: 'M13 5.2A5.6 5.6 0 1 0 13.3 9M13 2.5v3h-3',
        stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round',
      }));
    }

    function Spinner() {
      return h(RefreshIcon, { className: 'dsh-bu__spin' });
    }

    function BalanceUsage() {
      const [state, setState] = useState({ data: null, error: null, loading: true });
      const [nonce, setNonce] = useState(0);
      const stateRef = useRef(state);
      stateRef.current = state;

      useEffect(() => {
        let cancelled = false;
        let interval;
        let inFlight = false;
        async function load() {
          if (inFlight) return;
          inFlight = true;
          if (stateRef.current.data) setState(previous => ({ ...previous, loading: true }));
          try {
            const response = await fetch(ENDPOINT, {
              method: 'GET',
              credentials: 'same-origin',
              cache: 'no-store',
              headers: { accept: 'application/json' },
            });
            let body = null;
            try { body = await response.json(); } catch { body = null; }
            if (!response.ok || !body) {
              const error = new Error('summary request failed');
              error.code = body && typeof body.code === 'string' ? body.code : 'upstream-http';
              throw error;
            }
            if (cancelled) return;
            if (body.status === 'ok') {
              setState({ data: body, error: null, loading: false });
            } else if (body.status === 'signed-out') {
              setState({ data: null, error: 'signed-out', loading: false });
            } else {
              const error = new Error('summary route error');
              error.code = typeof body.code === 'string' ? body.code : 'internal';
              throw error;
            }
          } catch (error) {
            if (cancelled) return;
            const code = error && typeof error.code === 'string' ? error.code : 'unreachable';
            if (code === 'signed-out') {
              setState({ data: null, error: code, loading: false });
            } else {
              // Keep the last good snapshot visible during a transient failure.
              setState(previous => ({ ...previous, error: code, loading: false }));
            }
          } finally {
            inFlight = false;
          }
        }
        load();
        interval = setInterval(() => {
          if (document.visibilityState === 'visible') load();
        }, REFRESH_MS);
        const onVisibility = () => {
          if (document.visibilityState === 'visible') load();
        };
        document.addEventListener('visibilitychange', onVisibility);
        return () => {
          cancelled = true;
          clearInterval(interval);
          document.removeEventListener('visibilitychange', onVisibility);
        };
      }, [nonce]);

      const refresh = useCallback(() => setNonce(value => value + 1), []);
      const { data, error, loading } = state;

      if (error === 'signed-out') {
        return h('div', { className: 'dsh-bu', 'data-dsh-balance-usage': '', role: 'status' },
          h('div', { className: 'dsh-bu__card' },
            h('span', { className: 'dsh-bu__notice' }, '登录 DeepSeek 账号后可查看余额与用量')));
      }
      if (!data && loading) {
        return h('div', { className: 'dsh-bu', 'data-dsh-balance-usage': '', role: 'status' },
          h('div', { className: 'dsh-bu__card' },
            h('span', { className: 'dsh-bu__notice' }, h(Spinner), '正在读取余额与用量…')));
      }
      if (!data) {
        return h('div', { className: 'dsh-bu', 'data-dsh-balance-usage': '', role: 'status' },
          h('div', { className: 'dsh-bu__card', title: errorText(error) },
            h('div', { className: 'dsh-bu__row dsh-bu__row--top' },
              h('span', { className: 'dsh-bu__notice' }, '余额与用量暂不可用'),
              h('button', {
                type: 'button', className: 'dsh-bu__refresh', onClick: refresh,
                'aria-label': '重试获取余额与用量', title: `${errorText(error)}。点击重试`,
              }, h(RefreshIcon)))));
      }

      const currency = primaryCurrency(data);
      const wallet = balanceFor(data, currency);
      const week = costFor(data, 'week', currency);
      const month = costFor(data, 'month', currency);
      const warning = error ? '更新失败' : null;
      return h('div', {
        className: 'dsh-bu', 'data-dsh-balance-usage': '', role: 'group',
        'aria-label': 'DeepSeek 账户余额与用量（含逐轮消耗估算）', 'aria-busy': loading ? 'true' : 'false',
      },
      h('div', { className: 'dsh-bu__card', title: tooltipFor(data) + (warning ? `\n最近一次刷新失败：${errorText(error)}` : '') },
        h('span', { className: 'dsh-bu__item dsh-bu__balance' },
          h('span', { className: 'dsh-bu__label' }, '余额'),
          h('span', { className: 'dsh-bu__value' }, formatMoney(wallet.total, wallet.currency))),
        h('span', { className: 'dsh-bu__sep', 'aria-hidden': 'true' }, '·'),
        h('span', { className: 'dsh-bu__item' },
          h('span', { className: 'dsh-bu__label' }, '本周'),
          h('span', { className: 'dsh-bu__value' }, formatMoney(week.amount, week.currency))),
        h('span', { className: 'dsh-bu__sep', 'aria-hidden': 'true' }, '·'),
        h('span', { className: 'dsh-bu__item' },
          h('span', { className: 'dsh-bu__label' }, '本月'),
          h('span', { className: 'dsh-bu__value' }, formatMoney(month.amount, month.currency))),
        warning ? h('span', { className: 'dsh-bu__warning' }, warning) : null,
        h('button', {
          type: 'button', className: 'dsh-bu__refresh', onClick: refresh,
          disabled: loading, 'data-loading': loading ? 'true' : 'false',
          'aria-label': loading ? '正在刷新余额与用量' : '刷新余额与用量',
          title: loading ? '正在刷新…' : '刷新余额与用量',
        }, h(RefreshIcon))));
    }

    function turnTailDataFromSnapshot(snapshot, turn) {
      const keys = snapshot?.locations?.getTurn?.(turn);
      if (!keys) return undefined;
      for (const key of keys) {
        const node = snapshot.nodes.get(key);
        if (node?.kind === 'turn-tail' && node.data && node.data.turn === turn) return node.data;
      }
      return undefined;
    }

    function findTurnTailRoot(turn) {
      const roots = document.querySelectorAll('[data-turn-tail]');
      for (const root of roots) {
        if (root.getAttribute('data-turn-tail') === String(turn)) return root;
      }
      return null;
    }

    function isTurnUsageButton(button) {
      if (!button) return false;
      const text = `${button.textContent || ''} ${button.getAttribute?.('aria-label') || ''}`;
      return /tok|用量|token/i.test(text);
    }

    function findTurnUsageAnchor(root) {
      if (!root || !root.isConnected) return null;
      // DSH 0.3.0-rc.5 把内置用量按钮放进行尾的操作区，tail 插槽中的其他控件
      // 也可能带 aria-haspopup="dialog"。按内置文案定位，避免误把徽章挂到别的按钮旁。
      let button = null;
      for (const candidate of root.querySelectorAll('button[aria-haspopup="dialog"]')) {
        if (isTurnUsageButton(candidate)) {
          button = candidate;
          break;
        }
      }
      if (!button) {
        for (const candidate of root.querySelectorAll('button')) {
          if (isTurnUsageButton(candidate)) {
            button = candidate;
            break;
          }
        }
      }
      if (!button) return null;
      const usageRoot = button.parentElement;
      if (!usageRoot || !usageRoot.parentElement) return null;
      return { button, usageRoot, endInfo: usageRoot.parentElement };
    }

    function TurnCostBadge({ cost }) {
      const title = turnCostTooltip(cost);
      if (!title) return null;
      const display = cost.status === 'ok' ? approximateMoney(cost.amount) : '≈—';
      const ariaLabel = cost.status === 'ok'
        ? `本轮余额消耗估算：约 ${formatMoney(cost.amount, 'CNY')}`
        : title;
      return h('span', {
        className: 'dsh-bu-turncost',
        'data-dsh-turn-cost': cost.status,
        role: 'note',
        title,
        'aria-label': ariaLabel,
      },
      h('span', { className: 'dsh-bu-turncost__label' }, '本轮消耗'),
      h('span', { className: 'dsh-bu-turncost__value' }, display));
    }

    // DSH 没有为内置 TurnUsagePanel 提供“右侧追加”插槽，因此在这个对话回复尾部的
    // turnTail 插槽中用 Portal 把徽章挂到内置 token 用量的旁边。rc5 中用量按钮位于
    // MessageIconActions 的 endInfo 内；锚点选中它的 root 后，徽章插在用量与时间之间。
    // 仅操作插件自己的 DOM，不移除或重写内置元素；切换性能显示模式、虚拟列表重渲染时
    // 自动重新挂载。
    function TurnCostAnchor(props) {
      const { turn: turnLocation, useChat } = props;
      const turn = typeof turnLocation === 'object' && turnLocation !== null ? turnLocation.turn : turnLocation;
      const usage = useChat(snapshot => {
        const data = turnTailDataFromSnapshot(snapshot, turn);
        return data ? data.tokenUsage : undefined;
      });
      const timestampMs = useChat(snapshot => {
        const data = turnTailDataFromSnapshot(snapshot, turn);
        return data ? data.time : undefined;
      });
      const usagePresent = usage !== undefined && usage !== null;
      const [mountTarget, setMountTarget] = useState(null);

      useEffect(() => {
        if (!usagePresent) {
          setMountTarget(null);
          return undefined;
        }
        let container = null;
        let disposed = false;
        let frame = 0;
        let observedScope = null;
        const observer = new MutationObserver(() => schedule());

        function schedule() {
          if (disposed || frame) return;
          frame = requestAnimationFrame(() => {
            frame = 0;
            sync();
          });
        }

        function watch(scope) {
          if (!scope || scope === observedScope) return;
          observedScope = scope;
          observer.disconnect();
          observer.observe(scope, { childList: true, subtree: true });
        }

        function hide() {
          if (container) {
            container.remove();
            container = null;
          }
          setMountTarget(previous => previous === null ? previous : null);
        }

        function sync() {
          if (disposed) return;
          const root = findTurnTailRoot(turn);
          if (!root) {
            watch(document.body);
            hide();
            return;
          }
          watch(root.parentElement || document.body);
          const anchor = findTurnUsageAnchor(root);
          if (!anchor) {
            hide();
            return;
          }
          if (!container) {
            container = document.createElement('span');
            container.className = 'dsh-bu-turncost-slot';
            container.setAttribute('data-dsh-turn-cost-slot', String(turn));
          }
          if (anchor.usageRoot.nextSibling !== container || container.parentNode !== anchor.endInfo) {
            anchor.usageRoot.insertAdjacentElement('afterend', container);
          }
          setMountTarget(previous => previous === container ? previous : container);
        }

        sync();
        return () => {
          disposed = true;
          if (frame) cancelAnimationFrame(frame);
          observer.disconnect();
          if (container) container.remove();
        };
      }, [turn, usagePresent]);

      if (!usagePresent || !mountTarget) return null;
      const cost = estimateTurnCost(usage, timestampMs);
      return createPortal(h(TurnCostBadge, { cost }), mountTarget);
    }

    // A slot occupant must never take the built-in message actions down with it.
    // Keep failures local and leave the native token-usage control untouched.
    class TurnCostBoundary extends React.Component {
      constructor(props) {
        super(props);
        this.state = { error: null };
      }

      static getDerivedStateFromError(error) {
        return { error };
      }

      render() {
        if (this.state.error) {
          const reason = String(this.state.error?.message || this.state.error);
          return h('span', {
            className: 'dsh-bu-turncost dsh-bu-turncost--error',
            role: 'note',
            title: `本轮余额消耗估算暂不可用：${reason}`,
            'aria-label': `本轮余额消耗估算暂不可用：${reason}`,
          }, '本轮消耗 ≈—');
        }
        return h(TurnCostAnchor, this.props);
      }
    }

    const plugin = {
      inject: ['slots'],
      apply(ctx) {
        ctx.effect(() => {
          const style = document.createElement('style');
          style.setAttribute('data-dsh-balance-usage-style', '');
          style.textContent = CSS;
          document.head.appendChild(style);
          return () => style.remove();
        }, 'dsh-balance-usage: widget styles');
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'dsh-balance-usage',
          order: 20,
        }, BalanceUsage));
        ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
          name: 'conversation.chat.turnTail',
          id: TURN_COST_SLOT_ID,
          order: 20,
        }, TurnCostBoundary));
      },
    };
    // Pure pricing helpers are exposed for the offline unit tests only.
    Object.defineProperty(plugin, '__test', {
      enumerable: false,
      value: {
        estimateTurnCost,
        turnCostTooltip,
        isDeepSeekPeak,
        approximateMoney,
        formatMoney,
        isTurnUsageButton,
        findTurnUsageAnchor,
      },
    });
    return plugin;
  },
});
