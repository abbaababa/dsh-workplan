# dsh-workplan 10.0 契约（v11 schema）

- 版本：10.0.0
- 状态：重写基线（P0）
- 适用：`src/v10/` 新核心；9.1.0 旧计划按 legacy 模式兼容
- 原则：字段只增不减；未知字段不报错；非法值不猜；缺能力就回退

---

## 1. 为什么要有这份契约

9.1.0 的失败不是某一行代码写错，而是**模型、数据、调度、账本、核验五层各自为政**：

- 模型只能输出扁平的 `Subtask[]`；
- 调度器只能按子任务整段重试；
- 账本按子任务估算；
- 核验按子任务收证据；
- 没有“包 → 车道 → 归并”的表达。

10.0 先把契约写死，再按契约重写实现。任何实现与契约冲突，以契约为准；契约要改，必须先改本文件并补测试。

---

## 2. 节点模型

计划是一张有向无环图（DAG），节点只有三种：

```ts
type NodeKind = 'package' | 'lane' | 'merge'

interface WorkNode {
  id: string                 // P1 / L1.1 / M1
  kind: NodeKind
  parentId: string | null    // lane/merge 指向所属 package；顶层 package 为 null
  title: string              // ≤ 60 字
  goal: string               // 单一目标
  inputs: string[]           // 需要的输入（路径/来源/上游 id）
  deliverable: string        // 唯一主产物（路径或可核对产物名）
  acceptance: Acceptance[]   // 至少 1 条，可机器核验优先
  quality: string[]          // 质量要求
  dependsOn: string[]        // 只允许指向已存在的节点；lane 可依赖同包 lane
  readOnly: boolean
  workload: 'small' | 'medium' | 'large'
  // 规划字段
  axis: ParallelAxis         // 该节点可用的并行轴；none 表示不可拆
  expandPolicy: 'never' | 'auto' | 'always'
  laneHints: string[]        // 2-6 条候选车道提示，可为空
  // 运行字段
  effort: EffortTier         // light | heavy | critical
  effortSource: 'rule' | 'model' | 'manual' | 'escalated' | 'economy' | 'fallback'
  effortHint?: { tier: EffortTier; confidence: number }
  budget: NodeBudget         // 预留/实测
  state: NodeState
  attempts: number
  repairs: number
  startedAt: number | null
  finishedAt: number | null
  report: NodeReport | null
  verify: VerifyOutcome | null
  failure: Failure | null
  nonce: string
}
```

### 2.1 顶层 package

- `kind='package'`、`parentId=null`；
- 3-6 个；
- 可以有 `dependsOn`，形成阶段 DAG；
- 可以展开，也可以直接当叶子执行；
- 展开后，父 package 本身不再单独派子代理，只负责汇总。

### 2.2 lane

- `kind='lane'`、`parentId` 指向 package；
- 2-6 条；
- 同一 package 内的 lane 默认互不依赖；
- lane 的 `deliverable` 必须是**互不冲突**的路径/产物名；
- lane 的 `inputs` 必须能追溯到 package 的输入或 Context Pack。

### 2.3 merge

- `kind='merge'`、`parentId` 指向 package；
- 每个展开的 package 恰好 1 个 merge；
- 默认不调用子代理（确定性归并）；
- 验收必须包含：覆盖矩阵、产物存在、一致性检查；
- `dependsOn` 必须包含该 package 的全部 lane。

### 2.4 并行轴

```ts
type ParallelAxis =
  | 'source'     // 按数据源/网站/文件
  | 'component'  // 按模块/组件/服务
  | 'section'    // 按章节/段落/文档部分
  | 'scenario'   // 按情景/分支/假设
  | 'dataset'    // 按数据集/表/指标
  | 'question'   // 按研究问题/待验证命题
  | 'batch'      // 按批次/分片/时间窗口
  | 'none'       // 不可并行
```

判定规则：

- `axis='none'` → 永不展开；
- `expandPolicy='never'` → 永不展开；
- `expandPolicy='always'` → 满足容量/预算就展开；
- `expandPolicy='auto'` → 由扇出判定器算账后决定。

---

## 3. 状态机

### 3.1 节点状态

```ts
type NodeState =
  | 'pending'    // 尚未就绪
  | 'ready'      // 前置完成，可派活
  | 'waiting'    // 上游失败/未完成，在等（不是自身失败）
  | 'expanding'  // 正在展开成 lane/merge
  | 'running'    // 子代理在跑
  | 'judging'    // 交卷后核验/评审中
  | 'merging'    // merge 节点归并中
  | 'done'
  | 'blocked'    // 自身失败
  | 'skipped'    // 取消/上游失败
```

### 3.2 计划状态

```ts
type PlanState =
  | 'draft'
  | 'awaiting-confirm'
  | 'ready'
  | 'running'
  | 'paused'
  | 'blocked'
  | 'done'
  | 'cancelled'
```

### 3.3 合法迁移（只允许这些）

```
draft          -> awaiting-confirm | ready | cancelled
awaiting-confirm -> ready | cancelled
ready          -> running | cancelled
running        -> paused | blocked | done | cancelled
paused         -> running | cancelled
blocked        -> running | cancelled
done / cancelled -> 终态
```

节点迁移：

```
pending -> ready | waiting | skipped
ready -> expanding | running | merging | waiting | skipped
waiting -> pending | skipped
expanding -> running (lane) | merging (merge) | done (package after merge) | blocked
running -> judging | blocked | skipped
judging -> running (repair) | merging (merge) | done | blocked
merging -> done | blocked
done -> 终态
blocked/skipped -> pending（只在显式恢复时，由 resetForRetry 触发）
```

**禁止**：`done` 被覆盖；`blocked` 直接跳 `done`；`skipped` 被算作完成；跨过 `running` 直接 `done`。

---

## 4. 展开契约

### 4.1 何时展开

包满足全部条件才展开：

1. `kind='package'`；
2. 状态为 `ready`；
3. `expandPolicy !== 'never'`；
4. `axis !== 'none'`；
5. 扇出判定器返回 `expand=true`；
6. 宿主可用并发 ≥ 2；
7. 剩余预算 ≥ 该包预算；
8. 本地校验通过。

任何一条不满足 → 按叶子执行，不报错、不降级。

### 4.2 展开产物

一次展开必须产生：

- 2-6 个 lane；
- 恰好 1 个 merge；
- merge 依赖全部 lane；
- 所有 lane 的 `dependsOn` 只能指向同包 lane 或包外已存在节点；
- 所有 lane 的 `deliverable` 不重复、不与包外产物冲突；
- 总节点数不超过 `MAX_NODES_PER_PACKAGE = 8`。

### 4.3 展开失败

- 模型不可用 → 按叶子跑；
- JSON 非法 → 一次修复重试；仍失败 → 按叶子跑；
- 车道数/依赖/产物冲突 → 按叶子跑；
- 预算不足 → 按叶子跑；
- 任何失败都必须写入 `decisionLog`，但**不把计划判失败**。

---

## 5. 扇出判定器

输入：

```ts
interface FanoutInput {
  laneCount: number          // 候选车道数 N
  serialSteps: number        // 预估串行步数 L
  stepTokens: number         // 每步新增 token s
  fixedOverhead: number      // 每车道固定开销 B
  mergeCost: number          // 归并成本 M
  capacity: number           // 宿主可用并发 c
  failureProb: number        // 单车道失败概率 p
  budgetRemaining: number
  packageBudget: number
}
```

输出：

```ts
interface FanoutDecision {
  expand: boolean
  laneCount: number
  reason: string
  estimated: {
    serialTokens: number
    parallelTokens: number
    extraTokens: number
    serialWallMs: number
    parallelWallMs: number
    speedup: number
    failureGain: number
  }
}
```

规则（按顺序，第一条命中即返回）：

1. `laneCount < 2` 或 `capacity < 2` → 不展开；
2. `N = min(laneCount, capacity, 6)`；若 `N < 2` → 不展开；
3. `extraTokens = (N-1)*B + M`；若 `extraTokens > packageBudget * 0.35` → 不展开；
4. `speedup = serialWallMs / (parallelWallMs + mergeWallMs)`；若 `speedup < 1.5` 且 `failureGain < 0.3` 且 `coverageGain < 0.1` → 不展开；
5. 否则展开，返回 `N`。

公式：

```
serialTokens   = L*B + s*L*(L+1)/2
parallelTokens = L*B + s*L*(L/N+1)/2 + N*B + M
serialWallMs   = L*t
parallelWallMs = ceil(N/c) * (L/N) * t
failureGain    = 1 - parallelRetry / serialRetry
serialRetry    = (1/(1-p)^L - 1) * serialCost
parallelRetry  = N * (1/(1-p)^(L/N) - 1) * laneCost
```

所有阈值可配置，默认：

```ts
{
  minSpeedup: 1.5,
  minFailureGain: 0.3,
  minCoverageGain: 0.1,
  maxOverheadRatio: 0.35,
  maxLanes: 6
}
```

---

## 6. 归并契约

### 6.1 输入

- 父 package；
- 全部 lane 的 `NodeReport`；
- Context Pack（共享常量/口径）。

### 6.2 必须做的检查

1. **覆盖矩阵**：父 package 的每条 acceptance 至少被一条 lane 覆盖；
2. **产物存在**：每个声明产物存在、非空、bytes/sha256 一致；
3. **状态**：所有 lane 必须 `done`；有 `blocked/skipped` → 归并失败；
4. **一致性**：共享常量（日期、标的、单位、口径）一致；同一事实多源冲突 → 记录冲突；
5. **证据**：每条 check 有证据；证据不能是“已完成/质量好”这类空话；
6. **未解决项**：显式列出，不隐藏。

### 6.3 输出

```ts
interface MergeReport {
  status: 'done' | 'blocked'
  summary: string
  coverage: CoverageRow[]
  artifacts: Artifact[]
  conflicts: string[]
  openQuestions: string[]
  checks: Check[]
}
```

### 6.4 模型调用

- 默认 0 次；
- 只有需要“人类可读总结”时才调用 1 次；
- 调用预算 ≤ package 预算的 10%；
- 失败不影响机器检查结果，只把 summary 标为“未生成”。

---

## 7. 账本契约

三层：

```
PlanBudget -> PackageBudget -> NodeBudget
```

每层字段：

```ts
interface NodeBudget {
  maxTokens: number
  reserveTokens: number
  reserved: number
  used: number
  estimated: number
  requests: number
  cacheRead: number
  cacheWrite: number
}
```

规则：

1. 派活前“查额 + 占额”在同一个同步片段完成；
2. 跑完按实测结算；实测超预估如实记账；
3. 预算不足只暂停，不降档、不超支、不偷偷少验收；
4. 估算加入 `kind/workload/来源类型/步数`，不再一律 8k 封顶；
5. 缓存命中单独记账，不冒充实测。

---

## 8. 质量门契约

### 8.1 验收编译

优先级：

1. 文件存在/非空/bytes/sha256；
2. 命令退出码；
3. 文本包含/不包含；
4. 行数/条数/正则；
5. JSON schema；
6. 覆盖矩阵；
7. 以上都不行 → 独立评审（最多 1 次）。

### 8.2 只读强制

只读节点必须满足：

- 不声明文件产物；
- 子代理工具层禁止写（宿主支持时）；
- 父级审计工作区变化：出现未声明写入 → 判失败；
- 审计失败只重跑该节点，不污染其他节点。

### 8.3 假完成

以下一律判失败：

- `status=done` 但验收不是全 pass；
- 验收 pass 但没有证据；
- 产物不存在/空/指纹不符；
- 命令退出码非 0 且不是探测类命令；
- 只读节点有未声明写入；
- 归并覆盖矩阵有缺口。

---

## 9. 适配层契约

| 能力 | 探测 | 缺失时 |
|---|---|---|
| `subagents.startActivation` | 必须 | 插件不可用，明确报错 |
| `subagents.capacityOf` | 可选 | 用配置 `maxConcurrency`（默认 2） |
| `outputSchema` | 可选 | 回退文本证据协议 |
| `agentOptions.reasoningEffort` | 可选 | 去掉参数重试一次 |
| `sandbox` | 可选 | 只读审计回退 |
| `workspaceChanges` | 可选 | 只读只查声明产物 + 明确警告 |
| `userQuestions` | 可选 | 计划停在 awaiting-confirm |
| `llm` | 可选 | 规则拆解/模板兜底 |

模型档位映射：

```ts
interface ModelEffortMap {
  light: string
  heavy: string
  critical: string
}
```

DeepSeek：`low/high/max`；Qwen：`low/medium/xhigh`；未知模型：继承父模型或默认 `high`。

---

## 10. 兼容与迁移

- schema v10（9.1.0）→ v11（10.0）：
  - 顶层 `Subtask` 映射为 `package`；
  - `dependsOn` 原样保留；
  - `readOnly/workload/acceptance/quality` 原样保留；
  - `axis='none'`、`expandPolicy='never'`（旧计划默认不展开）；
  - 旧的 `effortTier/effortSource/records` 映射到新字段；
- v11 → v10 不支持（只升不降）；
- 迁移失败：保留原文件，只读加载，明确提示；
- 工具名/参数只增不改；
- `dsh_workplan_status/control/learn` 行为保持。

---

## 11. 验收清单（P0 冻结）

| 编号 | 验收 | 命令/证据 |
|---|---|---|
| A1 | 9.1.0 基线可构建 | `npm run check` 退出码 0 |
| A2 | 9.1.0 基线测试通过 | `npm test` 退出码 0 |
| A3 | 新核心类型可编译 | `npx tsc -p tsconfig.v10.json --noEmit` 退出码 0 |
| A4 | 图算法无环/就绪/关键路径 | `node --test tests/v10-graph.test.mjs` |
| A5 | 扇出判定器边界 | `node --test tests/v10-fanout.test.mjs` |
| A6 | 归并覆盖/冲突/假完成 | `node --test tests/v10-merge.test.mjs` |
| A7 | 账本不超支 | `node --test tests/v10-ledger.test.mjs` |
| A8 | 只读未声明写入必败 | `node --test tests/v10-readonly.test.mjs` |
| A9 | 旧档迁移 | `node --test tests/v10-migration.test.mjs` |
| A10 | 端到端 mock 计划 | `node --test tests/v10-e2e.test.mjs` |

---

## 12. 不做的事

- 不硬编码股票/报告/HTML 等领域词；
- 不把未公开的宿主 API 当依赖；
- 不在系统提示里放动态时间戳（破坏前缀缓存）；
- 不静默截断清单/大纲；
- 不把“没做”写成“通过”；
- 不为并行而并行。
