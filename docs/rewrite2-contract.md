# 9.1.0 第二次全量重写 · 施工契约（rewrite2）

> 本文件是第二次全量重写的唯一依据。**每个源文件都必须整份重写**，不允许在旧实现上做零散补丁。
> 现有源码只作为"行为参考"，不是要保留的代码。

## 0. 铁律

1. 34 个 `src/**/*.ts` 全部重写；导出名尽量保持稳定（工具名、路由、数据目录、界面外观不变）。
2. TypeScript 严格模式（strict / noUncheckedIndexedAccess / exactOptionalPropertyTypes）；相对导入带 `.js`；不用 `any`。
3. 不抛异常跨边界：对外返回 `Result<T, Failure>`；只吞自己能处理的异常，且写明原因。
4. 禁止静默降级：降级写进返回值/计划备注/界面。
5. 单一事实来源：计划状态只经 `plan/state.ts`；模型调用只经 `adapt/llm.ts`；存储只经 `persist/store.ts`；证据解析只经 `plan/evidence.ts`。

## 1. 必须原生化到设计里的机制（不是补丁）

### 1.1 触发与身份
- 只处理 `source.kind === 'user'` 的真人消息；goal/tool-goal/agent-message/runtime-context 一律忽略。
- 按 `message.id` 持久去重；同一会话同一任务指纹只允许一份活计划。
- **终态（done/cancelled）计划不得霸占"当前计划"位**：任何入口取当前计划时必须跳过终态。
- 已有活计划时，后续真人消息按"确认/补充"吸收进该计划，不另建计划、不重复提问。

### 1.2 澄清（选择题）
- 问题与选项都由会话模型读任务后生成：每个问题 2-4 个互斥、具体、可点选选项 + `recommended` + `multiSelect`。
- 没有选项的问题拒收；模型不可用时兜底问题也必须带选项。
- 同一任务只问一次；问出去的问题原文保存；回答按同序拼成 `【用户补充确认】` 写入 `plan.task`，并刷新摘要；子任务任务书/评审/终检都读这份任务。
- 用户没点卡片、直接在对话里回答，也要能被吸收（同上路径）。

### 1.3 证据协议（容错解析 + 严格核验）
- 格式：`<<<WP-EVIDENCE nonce=XXXXXXXXXX>>>` … `<<<END-WP-EVIDENCE>>>`，暗号必须匹配。
- **产物路径容错**：先砍 `|` 之后字段，再从第一个 `（`/`(`/`，`/`,`/`；`/`;`/`。` 处截断注释；目录产物存在即通过。
- **命令容错**：支持单行 `cmd | exit | output` 与多行 `cmd` / `exit` / `output`；执行必须用引号感知的分词器（见 1.6）。
- 空话证据（"已核对/见上文/无"）与抄模板 → 判不合规。
- 交卷原文保存在 `record.evidenceText`。

### 1.4 核验、失败隔离、恢复
- 核验只信可复核事实：文件存在/非空/字节/指纹、验收逐条 pass、代码任务有命令退出码。
- 失败分两类：**自身失败**（blocked）与**等待上游**（waiting）。只有真正依赖失败上游的分支才等待；不相关分支继续跑。
- `resume`：先用当前解析器**重放旧证据**重新核验；通过即 done（不重跑子代理）；再复位剩余 blocked/skipped。
- 上游恢复后，等待它的下游自动放回 pending。
- 计划 done 的唯一口径：每个子任务 done 且核验+评审都通过。

### 1.5 状态机与预算
- 显式迁移表；非法迁移返回失败且不改字段。
- 计划：draft → awaiting-confirm/ready → running → paused/blocked/done/cancelled；子任务：pending → ready → running → judging → done/repairing/blocked/skipped。
- 预算：派活前原子预留、结束按实测结算；子代理用量只能估算，必须与实测分开记。
- 每个 await 之后检查取消；取消贯穿到模型调用与子代理 dispose。

### 1.6 命令执行
- 自己分词（支持 `"…"`/`'…'`/转义），禁止 `; | & > <`、反引号、`$()`、`{}[]()`；
- 白名单：npm test/run test|check|build|lint、node --test/--version、npx tsc、pytest、python3 -m pytest、git status|diff|log、ls/wc/head/tail/cat/shasum/sha256sum/find；
- 白名单内真实执行并记录真实退出码；其余如实标 `source:'self'`。

### 1.7 模型调用
- 单一入口：`adapt/llm.ts`。取消 ≠ 超时；usage 中 `inputTokens` 与 `cacheRead/Write` 分开累加；`max-tokens` 且需要 JSON 时加额度重试（上限 16384）；只对可重试错误重试。
- JSON 解析只认最后一个合法对象；字段类型不对按"没有"处理。

### 1.8 存储与看板
- v10 目录：原子写 + fsync + 索引对账 + 会话状态；v9 只读展示。
- 看板外观不变；`skipped` 不计完成；`waiting` 与 `blocked` 分开显示；待确认展示问题；评审通过不显示"无"。

## 2. 文件归属（34 个）

| 负责人 | 文件 |
|---|---|
| lead | core/{types,dsh-types,errors,ids,result,text,task-text}.ts、plan/state.ts、service.ts、host.ts |
| agent-A | triage/{rules,classify,intent,cache}.ts、plan/{ask,ambiguity}.ts |
| agent-B | plan/{decompose,atomicity,brief,evidence}.ts |
| agent-C | exec/{scheduler,verify,judge,repair,subagent}.ts |
| agent-D | adapt/{llm,json}.ts、economy/usage.ts、persist/store.ts、plan/{plan,graph}.ts |
| agent-E | tools/{define,workplan}.ts |
| agent-F | client.ts |

## 3. 接口（不变量）

```ts
// core
export type Result<T, E = Failure> = { ok: true; value: T } | { ok: false; error: E }
export function ok<T>(v: T): { ok: true; value: T }
export function fail<E>(e: E): { ok: false; error: E }

// plan/state
export function setPlanState(plan: Plan, to: PlanState, note?: string): Result<PlanState, Failure>
export function setSubtaskState(plan: Plan, id: string, to: SubtaskState, patch?: RecordPatch): Result<SubtaskRecord, Failure>
export function resetRetryableSubtasks(plan: Plan): number
export function canFinalizePlan(plan: Plan): boolean

// plan/evidence
export function parseEvidence(text: string, opts?: { nonce?: string | null; subtask?: Subtask }): EvidenceParseResult
export function cleanPathRef(raw: string): string
export function toEvidenceBlock(report: SubtaskReport, nonce?: string): string

// exec/verify
export function verifyReport(subtask, input: { report: SubtaskReport; evidenceOk: boolean }, ctx: VerifyContext): VerifyOutcome
export function tokenizeCommand(cmd: string): { bin: string; args: string[] } | null
export function commandAllowed(cmd: string): boolean

// exec/scheduler
export async function runPlan(plan, deps: SchedulerDeps, opts?: { signal?: AbortSignal }): Promise<Result<RunSummary, Failure>>
```

## 4. 测试

- 每个 agent 对自己负责的文件补/改 `tests/v91-*.test.mjs`（node:test，导入 `../lib/**`）。
- 必须覆盖：状态机、来源过滤、去重、选择题协议、答案融合、证据容错（路径注释/目录/多行命令）、旧证据重放、失败隔离、终态不挡新任务、预算预留、取消、存储对账。
- `npm run check` 与 `npm test` 全绿才算完成。
