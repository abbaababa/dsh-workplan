# 9.1.0 第四次全量重写 · 施工契约（rewrite4：期望值选档）

> 35 个源文件再次整份重写；不变量沿用 rewrite2/rewrite3（真人消息、去重、硬闸门、
> 选择题、融合、证据容错/重放、waiting 隔离、终态让位、状态机、预算、取消、存储对账）。

## 1. 新的定档链路（每个子任务一次）

1. **双维度**
   - 复杂度分（0-100）：沿用现有信号（类型/工作量/验收/依赖/外部资料/长度/产物）。
   - 风险下限 `riskFloor`：只读且无写入→light；会写/改/删文件→heavy；
     涉及资金/投资建议/不可逆操作/最终对外交付→critical。
2. **两票 + 风险下限**
   - 规则票：复杂度分定档；
   - 模型票：拆解同一次调用返回 `effortHint{tier,confidence}`；缺失/非法弃权；
   - 共识档 = max(规则票, 模型票, riskFloor)（不一致向上取整）。
3. **期望值选档（本版核心）**
   - 成功率看"相对差距"：`gap = 选档序号 − 共识档序号`（clamp −2..+2）。
   - 先验：gap −2/−1/0/+1/+2 → 0.45/0.72/0.90/0.95/0.97。
   - 历史混合：`P = w×实际 + (1−w)×先验`，`w = n/(n+20)`；键 = `任务类型|gap`。
   - 花费：基础（1500/3500/7000）×工作量系数（0.8/1/1.3）×只读系数（0.7/1）+ 评审 600。
   - 质量目标 q：quality 0.95 / balanced 0.90 / economy 0.80。
   - 选档：候选 ≥ riskFloor；可行 = P≥q；选花费最低；无可行→最高档并标 `shortfall`。
   - 省钱模式（用户显式）：降一档，不低于 riskFloor，critical 不降，标 economy。
   - uniform：全 critical，跳过期望值。
4. **记录**：Subtask 增加可选 `effortConsensus`、`effortConfidence`、`effortCost`、`effortHint`；
   Plan 增加可选 `qualityMode`。旧档缺字段按旧默认，行为不变。
5. **记账与校准**：每次执行后把 `(任务类型, gap)` 的成功/失败写入
   `~/.dsh/workplan/v10/effort-stats.json`（原子写、上限 5000 桶）；
   `w=n/(n+20)` 即为校准，只影响未来计划。
6. **失败升级**：核验有真缺口或评审 <80，且 `escalations<1`、`effortSource` 属于
   rule/model/manual/escalated/economy 时升一档重试一次；fallback 旧档不升。
7. **预算**：只预警与暂停询问，绝不降档、绝不超支。

## 2. 模块接口

```ts
// plan/effort.ts
export type QualityMode = 'quality' | 'balanced' | 'economy'
export interface EffortStats { schemaVersion: 1; buckets: Record<string, { success: number; fail: number }>; updatedAt: number }
export function riskFloorOf(subtask: Subtask): EffortTier
export function complexityScore(subtask: Subtask): { score: number; signals: string[] }
export function consensusTier(subtask, hint, riskFloor, policy): { tier: EffortTier; votes: string }
export function successProbability(kind, gap, stats): number
export function estimateCost(subtask, tier): number
export function chooseTierByExpectedValue(input): EvDecision
export function recordOutcome(stats, kind, consensus, usedTier, success): EffortStats
export function qualityTarget(mode): number
// persist/store.ts
loadEffortStats(): EffortStats
saveEffortStats(stats): Result<void, Failure>
```

## 3. 文件归属（35 个）

| 负责人 | 文件 |
|---|---|
| lead | core/types.ts、plan/effort.ts、plan/state.ts、service.ts、host.ts |
| agent-A | triage 4 + plan/ask + plan/ambiguity |
| agent-B | plan/decompose（模型票）、atomicity、brief、evidence |
| agent-C | exec 5（升级规则） |
| agent-D | adapt 2 + economy + persist/store（stats）+ plan/plan、graph |
| agent-E | tools 2 + client |
| agent-F | core 其余 6（dsh-types/errors/ids/result/text/task-text） |

## 4. 验收

- 35/35 与上一版不同；tsc 0 错误；分层通过；旧 234 项测试全绿 + 新增测试。
- 真实 A/B：adaptive vs uniform，轻/重任务 token 降 ≥15%，评审分不低于 uniform，失败 0。
- 旧计划可读可跑；预算不足暂停不降档。
