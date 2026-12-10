# 9.1.0 第三次全量重写 · 施工契约（rewrite3：按难度分配推理等级）

> 34 个源文件再次整份重写。本文件是唯一依据；旧实现只作行为参考。
> 不变量（rewrite2 已有并保持）：只认真人消息 + message.id 去重、先问再做硬闸门、
> 问题带选项/多选、答案融合、证据容错与重放、失败隔离(waiting)、终态让位、显式状态机、
> 预算预留、取消贯穿、存储对账。

## 1. 本次新增：难度分级与推理等级

### 1.1 三档
| 档位 | 推理等级 | 典型 |
|---|---|---|
| light | low | 读取/整理/简单改写 |
| heavy | high | 多步分析/写文档/改代码 |
| critical | max | 高风险/强约束/要权衡 |

### 1.2 打分（纯规则，0-100）
信号：类型（code+25/data+15/analysis+15/doc+10/mixed+15）、工作量（large+25/medium+10）、
验收严格（≥4 条 +10；含数字/必须/不超过/格式 +5）、依赖≥2 +5、只读 -5、
需要外部资料（采集/下载/检索/行情等）+10、目标较长（>800 字）+5、产物是文件 +5。
阈值：<30 light；30-59 heavy；≥60 critical。理由必须是一句人话。

### 1.3 边界才问模型
分数落在 25-35 或 55-65 的"边界任务"，用**一次批量**低推理调用让模型给档位；
失败/超时/解析不了就保持规则档。结果写 `effortSource='model'`。

### 1.4 预算只决定"跑不跑"，绝不降档
- 计划创建时按档位估算 `estimatedCost`；超过预算 90% 在备注里预警。
- 运行中预算不足 → **暂停**，提示"加预算/跳过/取消"；绝不自动降档、绝不超支。
- 唯一降档途径：用户显式打开"省钱模式"（`economyMode`），降一档并标 `effortSource='economy'`；
  critical 不降。

### 1.5 失败升级
同一子任务核验/评审连续失败 2 次且未升过级 → 升一档（heavy→critical，light→heavy），
最多 1 次，标 `effortSource='escalated'`，然后重试一次。

### 1.6 宿主不支持时回退
派活时 `agentOptions={reasoningEffort}`；若宿主拒绝（模型不支持该档/参数不支持），
去掉 agentOptions 重试一次，记录 `effortFallback=true` 并写备注。绝不因此判失败。

### 1.7 辅助调用也分档
assess=low、生成问题=low、拆解=high、评审=light→low / heavy→high / critical→high。
repair 沿用该子任务当前档。

### 1.8 对照模式（A/B）
计划可指定 `effortMode:'uniform'`：所有子任务都用 critical/max（复现旧行为），用于 A/B；
默认 `'adaptive'`。工具 plan 增加可选参数 `effortMode`、`economyMode`。

## 2. 数据结构（只加可选字段，旧档可读）

- Subtask: `effortTier: 'light'|'heavy'|'critical'`、`effortReason: string`、`effortSource: 'rule'|'model'|'manual'|'escalated'|'economy'|'fallback'`
- SubtaskRecord: `effortUsed: string|null`、`effortFallback: boolean`、`escalations: number`
- Plan: `effortMode: 'adaptive'|'uniform'`、`economyMode: boolean`、`estimatedCost: number|null`
- v9 升级默认：tier='heavy'、reason='旧计划默认'、source='fallback'、effortUsed=null、effortFallback=false、escalations=0、effortMode='adaptive'、economyMode=false、estimatedCost=null。

## 3. 模块

- 新增 `src/plan/effort.ts`：`EffortTier/ReasoningEffort/EffortDecision/EffortPolicy`、
  `scoreSubtask`、`decideEffort`、`refineEfforts`（批量边界问模型）、`effortForTier`、
  `escalateTier`、`estimateSubtaskTokens`、`estimatePlanTokens`、`DEFAULT_EFFORT_POLICY`。
- `exec/subagent.ts`：`ExecutorRunInput` 增加 `effort: ReasoningEffort`；startActivation 传
  `agentOptions:{reasoningEffort:effort}`；失败回退并标记。
- `exec/scheduler.ts`：派活传当前档；失败升级（≤1 次）；预算不足暂停并给出三选项提示；
  `SchedulerDeps` 增加 `effortPolicy`、`adaptiveEffort`。
- `service.ts`：辅助调用分档；创建计划时定档（规则+边界批量问模型）、估算成本、预警；
  评审按档；uniform/economy 模式；工具透传。
- `tools/workplan.ts`：plan 增加 `effortMode`/`economyMode`；返回每个子任务档位。
- `client.ts`：子任务卡显示"轻/重/关键 · low/high/max"与理由；不改变布局。
- `plan/plan.ts`：createPlan/createRecord 默认值与校验；planFromFile 升级。
- `plan/decompose.ts`：拆解后给每个子任务定档（调用 effort 模块）。
- `plan/brief.ts`：任务书里写"本任务档位/推理等级"，让子代理知道预期深度（不暴露内部评分）。

## 4. 测试（新增，全部保留旧测试）

- 打分：三类典型任务分别落 light/heavy/critical；只读降分；外部资料加分；边界区间。
- 映射：档位→等级；uniform 全 max；economy 降一档且 critical 不降；escalate 封顶。
- 估算：随档位/工作量单调；计划估算=求和。
- 调度：派活带 effort；失败两次升级一次；预算不足暂停且**不降档**；uniform 模式全 max。
- 子代理：agentOptions 传 effort；宿主拒绝时回退并标记，不判失败。
- 兼容：旧计划（无字段）加载默认值；JSON 往返。
- A/B：同任务 adaptive vs uniform 的 token 对比（真实运行，见验收）。

## 5. 验收

1. `tsc` 0 错误、分层检查通过、全量测试全绿（≥200 + 新增）。
2. 真实 A/B：文档/数据/代码各 1 个任务，adaptive 与 uniform 各跑一次；
   light/heavy 任务 token 降 ≥20%，评审分不低于 uniform，失败数 0。
3. 看板显示档位与理由；预算不足时暂停而非降档。
4. 34/34 源文件与上一版逐文件不同。
