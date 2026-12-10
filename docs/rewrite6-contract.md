# 9.1.0 第六次全量重写 · 施工契约（rewrite6：失败分型 + 阶梯执行 + 省 token）

> 35 个既有源文件再次整份重写，新增 `exec/remedy.ts` 与 `exec/canary.ts`。
> 铁律：原有 288 项测试一项不删、行为不退化；只有"推理不足"才升推理档。

## 1. 新类型（core/types.ts）

```ts
export type FailureClass = 'reasoning' | 'tool' | 'evidence' | 'ambiguity' | 'budget' | 'unknown'
export type Remedy = 'escalate' | 'retry-tool' | 'replay' | 'ask' | 'pause' | 'stop'
// Subtask 增加可选：effortStartTier?: EffortTier
// SubtaskRecord 增加可选：failureClass?: FailureClass; remedy?: Remedy
```

## 2. exec/remedy.ts

```ts
export function classifyFailure(input: {
  failure?: Failure | null
  verify?: VerifyOutcome | null
  judge?: JudgeOutcome | null
}): { kind: FailureClass; remedy: Remedy; reason: string }
```
判定顺序（先命中先返回）：
1. failure.code 为 CANCELLED / PLAN_BUDGET_EXCEEDED / SUBTASK_TIMEOUT → budget/pause；
2. 核验缺口命中 `/退出码|curl|网络|ECONN|权限|not found|命令不存在|timed? ?out/i` → tool/retry-tool；
3. 核验缺口命中 `/证据|暗号|格式|模板/` → evidence/replay；
4. judge 存在且未通过（score<80 或 gaps 非空）→ reasoning/escalate；
5. 其余 VERIFY_FAILED → reasoning/escalate；
6. 其它 → unknown/stop（安全默认，不自动升档）。

## 3. exec/canary.ts

```ts
export function preflight(subtask: Subtask, cwd: string): { ok: true } | { ok: false; kind: 'tool' | 'ambiguity'; reason: string }
```
- cwd 不存在/不可写 → tool；
- inputs 里看起来是路径（含 `/` 或 `\`，非 http）且不存在 → tool；
- 产物目录不可写 → tool；
- 其它 → ok。

## 4. plan/effort.ts

新增 `startTierFor(subtask, policy, stats, planned): EffortTier`：
从风险下限往上找"成功率 ≥ 0.85"的最低档，且不超过 planned；找不到就用 planned。

## 5. exec/scheduler.ts

- 派活前先 `preflight`；失败→直接 blocked + failureClass 'tool'，**不调用模型**。
- 首次尝试用 `subtask.effortStartTier ?? 计划档`；失败时 `classifyFailure`：
  - reasoning → 升一档（最多 1 次）重试；
  - tool → **同档**重试一次（任务书追加"换工具/换数据源"提示）；
  - evidence → 走旧证据重放（已有），不重跑；
  - ask/pause/stop → 标 blocked/paused，并写原因。
- 记录 `failureClass`/`remedy`；预算仍只暂停不降档。

## 6. service.ts

- 定档后写 `subtask.effortStartTier = startTierFor(...)`（需要 stats 与 policy）。
- `SchedulerDeps` 增加 `effortStats`（可选），供 startTier 使用（若 scheduler 自行计算）。
- 备注追加"起跑档/计划档"一句，便于界面解释。

## 7. 测试

新增 `tests/v91-remedy.test.mjs`：分类矩阵（tool/reasoning/evidence/budget/unknown）、preflight 缺文件/正常、scheduler 工具失败不升档且同档重试、ladder 起跑档不高于计划档、旧测试全绿。

## 8. 验收

`tsc` 0 错误、分层通过、全量测试 ≥288 全绿、构建通过、35+2 文件均整份重写。