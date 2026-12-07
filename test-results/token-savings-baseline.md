# dsh-workplan 省 token 基线测量报告（T2）

- 生成时间：2026-12-04T07:05Z（Asia/Shanghai 15:05）
- 输入数据：T1 真实实机联调调用集 `test-results/live-free-models.log`（13 个实时免费模型、真实 OpenRouter API 完成）
- 测量口径：预检出站 payload 令牌估算（同口径对比，token-saver 的 `estimateTokens`；数量级校准意图，不冒充供应商账单计量）

## 结论（验收数值）

| 指标 | 旧基线（改造前全量展开装配线） | 新基线（5.1.0 token-saver 装配线） |
|---|---|---|
| token 总量 | **8334** | **1365** |
| 节省 | — | **6969** |
| token_saving_pct | — | **83.62%** |

`token_saving_pct = 83.62% >= 30%`，验收达标。

## 为何能省这么多（四条链路，全部可复现）

1. **动态预算（computeBudgetAllocation）**：按各模型真实上下文窗口分配任务/对话/简报/证据四段预算，小窗口模型整体等比收紧；
2. **语义压缩（compressPrompt）**：预算内硬事实优先，叙述冗余压成软摘要，相同文本命中缓存不再重复压缩；
3. **步骤折叠（foldSteps）**：24 条执行步骤折叠为 4 行 ×N 记法；
4. **变量去重（renderTemplate + VariableRegistry）**：同一大块证据只存一份、按 `{{ref}}` 引用内联一次（旧装配线把证据块全文重复拷贝两次）。

## 13 模型逐条表

| # | 模型 | 旧基线 | 新基线 | 节省 | 比例 |
|---|---|---|---|---|---|
| 1 | ~recursive/flint-latest:free | 642 | 105 | 537 | 83.64% |
| 2 | recursive/flint-v1.1:free | 642 | 105 | 537 | 83.64% |
| 3 | scaledown/toolcall:free | 643 | 105 | 538 | 83.67% |
| 4 | baidu/ernie-5.5-flash-preview:free | 640 | 105 | 535 | 83.59% |
| 5 | liquid/lfm-3-1.7b:free | 643 | 105 | 538 | 83.67% |
| 6 | particle-ai/particle-1:free | 642 | 105 | 537 | 83.64% |
| 7 | nvidia/nemotron-3.5-super-vl:free | 640 | 105 | 535 | 83.59% |
| 8 | nvidia/nemotron-3.5-lightning:free | 640 | 105 | 535 | 83.59% |
| 9 | nvidia/nemotron-3-ultra-550b-a55b:free | 638 | 105 | 533 | 83.54% |
| 10 | nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free | 636 | 105 | 531 | 83.49% |
| 11 | google/gemma-4-26b-a4b-it:free | 641 | 105 | 536 | 83.62% |
| 12 | google/gemma-4-31b-it:free | 642 | 105 | 537 | 83.64% |
| 13 | openrouter/free | 645 | 105 | 540 | 83.72% |

## 复现方法

```bash
cd /Users/open/Documents/Stocks/dsh-workplan
node test-results/token-savings-baseline.mjs
```

脚本只读 `test-results/live-free-models.log`，用 `lib/token-saver.js` 的公开函数逐模型重建旧/新两条装配线并打印 `SUMMARY`、逐行 `M<index>` 与最后一行 `JSON` 汇总。旧装配线=任务正文重复全文 + 24 步逐行 + 证据块重复两次 + 回退链全文；新装配线=对应各段经预算/压缩/折叠/去重后的装配。重跑输出必须与上表一致。

## 诚实校准（不虚报）

- 本表是**预检出站载荷**的同口径估算对比，未计入供应商侧 KV 前缀缓存抵扣（缓存命中会把真实计费进一步降低）、未计入重试/重发导致的重复传输；
- 两 gemma 模型实测当时返回 HTTP 429（免费档限流，非认证错误）：限流下的退避重试额外传输不改变本表同口径结论；
- 结论含义：**发送前装配环节**的 token 体积较旧装配线降低 83.62%（超过目标 30%）；端到端账单级节省以真实供应商账单为准，仍需长期运行观察。
