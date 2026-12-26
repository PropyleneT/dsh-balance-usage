# dsh-balance-usage

一个 DeepSeek Harness 会话页插件，提供两部分信息：

1. 在输入框下方的底栏右侧显示 **DeepSeek 账户余额**、**本周用量** 和 **本月用量**；
2. 在每条已完成的回复末尾、内置 **token 用量** 的右侧，显示 **本轮估算消耗**。

![实际会话底栏：余额、本周和本月用量与刷新按钮在同一行，靠右显示](docs/preview.png)

![实际回复末尾：用量 712K tok 右侧显示“本轮消耗 ≈¥0.26”](docs/preview-turn-cost.png)

## 功能

### 账户余额与周/月用量

- 余额 = 平台返回的充值钱包 + 赠送钱包（按币种分别精确相加）。
- 本周 = 本地时区本周一 00:00 至当前；本月 = 本地时区本月 1 日 00:00 至当前。
- 每 60 秒自动刷新；切回会话页时刷新；可点击刷新图标手动更新。
- 悬停可查看充值/赠送拆分、统计时区、更新时间与统计起始日期。
- 未登录、请求超时、平台暂时不可用等状态都有独立提示；短暂失败保留上次成功数据。
- 余额、本周、本月与刷新图标横向单行显示；整个控件靠右排列，空间不足时整体换行并保持右对齐。
- 亮/暗主题跟随 DSH 的 CSS 变量。

### 每条回复的本轮消耗

- 回复完成后，在内置 token 用量按钮（如 `用量 712K tok`）的右侧、时间戳之前显示 `本轮消耗 ≈¥0.26`。
- 仅当 DSH 的性能用量显示为 `detailed` 并且本轮已有 `tokenUsage`、内置用量按钮已渲染时出现；插件不修改该显示设置。
- 悬停徽章可查看模型、计价时段、缓存命中/未命中输入与输出的 token 数、单价、分项金额和估算合计。
- 估算在浏览器本地完成，只读取 DSH 会话快照中已归一化的本轮 token 计数、模型路由和本轮结束时间；不读取对话正文，不增加网络请求，也不接触账号令牌。
- 如果本轮缺少模型信息、使用尚未收录的模型，或同一轮的用量合并了多个模型而无法按模型拆分，徽章显示 `≈—` 而不给出误导金额，详细原因在提示中。
- 估算逻辑与内置按钮隔离；即使估算或其 DOM 挂载失败，也不会影响内置 token 用量和其他消息操作。切换详细/简洁模式或列表重新渲染后会自动重挂载。

## 本轮估算怎么计算

金额按 **DeepSeek 官方人民币牌价**、以“元 / 百万 tokens”为单位计算：

| 模型 | 时段 | 缓存命中输入 | 缓存未命中输入 | 输出 |
| --- | --- | ---: | ---: | ---: |
| DeepSeek-V4.1-Flash | 高峰 | ¥0.04 | ¥2 | ¥8 |
| DeepSeek-V4.1-Flash | 空闲 | ¥0.02 | ¥1 | ¥4 |
| DeepSeek-V4-Pro | 高峰 | ¥0.30 | ¥9 | ¥27 |
| DeepSeek-V4-Pro | 空闲 | ¥0.15 | ¥4.50 | ¥13.50 |

- 高峰：北京时间周一至周五 09:00–12:00、14:00–18:00；其余时段、周末及内置的中国法定节假日为空闲。内置 2025–2026 年官方放假安排，其他年份按工作日/周末与时段规则判断。
- 高峰/空闲按本轮结束时间判断；如果本轮结束时间缺失，则按高峰价保守估算并在提示中注明。
- 计算使用整数 `BigInt` 保留精确小数，展示时四舍五入到分；`≈` 明确表示这是估算。
- 若出现正向缓存写入 token，官方牌价未在插件中单独收录该价格，暂按“缓存未命中输入”单价估算，提示中会明确标出。
- **估算不是实际账单。** 未计平台优惠、活动、赠送额度及其他服务费用，实际扣费以 DeepSeek 平台账单为准。
- 模型别名（如 `deepseek-v4.1-flash`、`deepseek-v4-pro-0813`）映射到对应档位。牌价或节假日更新时，需要同步更新 `client.js` 顶部的 `DEEPSEEK_PRICES`、`DEEPSEEK_MODEL_ALIASES`、`DEEPSEEK_HOLIDAY_RANGES`。

牌价来源：[DeepSeek API 文档 · 模型与价格](https://api-docs.deepseek.com/zh-cn/quick_start/pricing)。

## 工作方式

```text
账户底栏
  浏览器组件
    └─ GET /dsh-balance-usage/summary（DSH webServer 默认鉴权，same-origin）
         └─ ctx.deepseekAccount.getPlatformSession()
              ├─ GET platform /api/v0/users/get_user_summary
              ├─ GET platform /api/v0/usage/by_api_key/cost（周一 00:00 → 明日 00:00）
              └─ GET platform /api/v0/usage/by_api_key/cost（本月 1 日 00:00 → 明日 00:00）

每条回复
  内置 TurnUsagePanel 渲染 token 用量
    └─ conversation.chat.turnTail 插槽：读取本轮 TurnLocation / tokenUsage / time
         └─ 官方牌价 × token 分类 → 精确估算
              └─ React Portal：只把插件自己的徽章插入内置用量元素右侧
```

账户数据走宿主接口，令牌只存在于 DSH 宿主进程内。浏览器收到的是去标识化后的金额数据；错误也被归并为稳定的错误码，不会把平台响应或认证头写入响应和日志。所有金额使用十进制字符串相加（`BigInt`），只在显示时四舍五入。

DSH 没有为 `TurnUsagePanel` 开放“右侧追加”插槽，因此本轮消耗通过 `turnTail` 插槽的 Portal 完成：不删除、不重写、不复制内置用量按钮，仅插入插件自己的节点；组件卸载时自动清理观察器和节点，异常时降级显示 `≈—`。

## 目录

- `index.js`：宿主入口，注册受鉴权的汇总接口。
- `lib/service.js`：账号会话、平台请求、超时与错误归并。
- `lib/usage.js`：本地日历边界、钱包聚合、用量精确求和。
- `client.js`：账户底栏组件、逐轮消耗估算与徽章、自动刷新、格式化与样式。
- `cordis.patch.yml`：声明插件 bundle 的插入项。
- `locale/`、`icon.svg`、`docs/DETAIL.md`：插件市场与详情页元数据。
- `docs/preview.png`、`docs/preview-turn-cost.png`：在实际 DSH 桌面界面验证后的预览。
- `test/`：不访问真实平台、不使用真实凭据的单元测试。

## 安装

> **不要把插件目录放在 DSH 安装目录内**（例如 `...\DeepSeekHarness\Plugin\...`）。DeepSeek Harness Desktop 升级时会替换安装目录，profile 中指向该目录的本地链接会随之失效，并报 `dsh: cannot resolve profile bundle "dsh-balance-usage" ...`。请把源码和链接目标放在升级不会覆盖的固定目录。

1. 将仓库检出或解压到固定目录，例如 `%USERPROFILE%\Documents\deepseek-harness\dsh-balance-usage`。
2. 在 DSH Desktop 中打开 **Plugins → Add plugin**，填入该目录的绝对路径，让 profile 安装器将它登记为本地依赖和 bundle。
3. 安装后刷新或重新打开一个已有会话：输入框下方右侧会出现账户余额、本周和本月用量；在性能用量为 `detailed` 的会话中，已完成回复的 token 用量右侧会出现本轮消耗徽章。

如果旧版 profile 登记过指向已失效的 `...\DeepSeekHarness\Plugin\dsh-balance-usage-main` 的 `link:` 依赖，先在 Plugins 中移除旧条目，再从固定目录重新安装。卸载时同样在 Plugins 中移除该插件即可，不需要修改 profile 的 `cordis.yml`。

## 开发与测试

```powershell
# 在 dsh-balance-usage 目录中
node --test --test-isolation=none
node --check client.js
```

自动化测试覆盖：

- 上海/纽约时区、跨周/跨月/跨年、充值与赠送钱包合并、高精度十进制相加；
- 两类用量序列合计、平台错误归并、请求头与令牌隔离、HTTP 路由的方法限制；
- 逐轮牌价：模型别名、高峰/空闲、周末、节假日与边界分钟、缓存命中/未命中/写入、多模型/未知模型/缺失路由、无效与缺失字段、时间未知回退、金额舍入、提示明细；
- DSH 0.3.0-rc.5 行尾锚点：在其他对话框按钮之前仍能找到内置用量按钮，并兼容内置本地化文案与 `aria-label`；
- 发布清单：`engines.dsh`、`engines.node` 与平台请求的客户端版本。

## 兼容性

开发与验证基于 DSH `0.3.0-rc.5`（Windows 桌面端，Node.js 24.22.3）。`package.json` 的 `engines.dsh` 声明为 `^0.3.0-rc.5`，`engines.node` 为 `>=24.22.3`，平台请求的 `x-client-version` 为 `0.3.0-rc.5`。

DSH `0.3.0-rc.5` 将内置 `TurnUsagePanel` 移入 `MessageIconActions` 的 `endInfo` 操作区，并会在 `turn-tail` 中渲染其他插件的 tail 控件。本插件按内置用量文案或 `aria-label` 定位用量按钮（而不是取第一个 `aria-haspopup="dialog"` 按钮），再把徽章插到用量与结束时间之间。平台接口是 DeepSeek 平台网页使用的接口；逐轮徽章仍依赖 DSH 的 `conversation.chat.turnTail` 插槽和内置用量按钮的当前 DOM 结构。DSH 或平台更新后，可能需要同步调整请求版本、字段映射或挂载方式；详情见 `docs/DETAIL.md`。
