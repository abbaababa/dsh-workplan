// 计划模型（9.1.0 第六次全量重写）：创建、状态推进、进度、摘要、序列化。
//
// 唯一事实来源原则没变：计划对象就是账本，状态只经 state.ts 迁移表变更，用量只经
// economy/usage.ts 入账；这里负责把它们拼成一份可保存、可校验、可展示的数据。
//
// 本版相对上一版只多"白名单"三个可选字段（契约 §1）：
//   - Subtask.effortStartTier：起跑档，缺省表示"直接按计划档"；
//   - SubtaskRecord.failureClass / remedy：失败分型与补救动作，缺省表示"还没分过类"。
// 三者在读档时必须原样保留，否则"定档省钱 + 失败分型"落盘一次就丢，且不会报错。
//
// 与旧实现一致的四条底线：
//   1. waiting（在等上游）在进度里单独一项，绝不并进 blocked；
//   2. setSubtaskState 支持 RecordPatch：状态与记录字段一起改，迁移失败则字段一个都不动；
//   3. 读档严格校验：非法状态/重复 id/没有子任务都报 STORE_CORRUPT，绝不静默改成 paused；
//   4. v9 旧档只读升级：填默认值并写明"旧计划"，不冒充 9.1.0 计划。

import type { Failure } from '../core/errors.js'
import { failure } from '../core/errors.js'
import { newNonce, newPlanId, stableId } from '../core/ids.js'
import { fail, ok } from '../core/result.js'
import type { Result } from '../core/result.js'
import { SCHEMA_VERSION } from '../core/types.js'
import type {
  EffortMode,
  EffortSource,
  EffortTier,
  FailureClass,
  Plan,
  PlanBudget,
  PlanFile,
  PlanState,
  PlanUsage,
  QualityMode,
  Remedy,
  Subtask,
  SubtaskRecord,
  SubtaskState,
  TaskKind,
  TriageResult,
  Workload,
} from '../core/types.js'
import { readySubtasks } from './graph.js'
import {
  canTransitionSubtask,
  pushNote,
  setPlanState as transitionPlan,
  setSubtaskState as transitionSubtask,
} from './state.js'
import type { SubtaskPatch } from './state.js'

/** 默认预算：够跑一个中等复杂任务，同时把"必须留住的额度"留出来给评审与返修 */
export const DEFAULT_BUDGET = {
  maxRequests: 40,
  maxTokens: 120_000,
  reserveTokens: 18_000,
} as const

/** 子任务越多，预算上限按数量放宽（但绝不因数量把预算降到不够跑一个） */
export function defaultBudget(subtaskCount: number): PlanBudget {
  const count = Number.isFinite(subtaskCount) ? Math.max(0, Math.floor(subtaskCount)) : 0
  return {
    maxSubtasks: Math.max(12, count),
    maxRequests: DEFAULT_BUDGET.maxRequests,
    maxTokens: DEFAULT_BUDGET.maxTokens,
    reserveTokens: DEFAULT_BUDGET.reserveTokens,
  }
}

// ————————————————————————— 难度与质量目标的默认值 —————————————————————————
//
// 9.1.0 契约（docs/rewrite4-contract.md §1）：新字段全部可选，旧档可读。
// 缺档位时按"重档"处理，与 plan/effort.ts 的 tierOf() 口径一致——读档、建计划、
// 运行时三处必须是同一个默认值，否则同一个计划在内存里和磁盘上会给出不同答案。
// 质量目标缺省按"均衡"（success 目标 0.90）；quality/economy 只由用户显式选择。

const TIER_VALUES: readonly EffortTier[] = ['light', 'heavy', 'critical']
const SOURCE_VALUES: readonly EffortSource[] = ['rule', 'model', 'manual', 'escalated', 'economy', 'fallback']
const MODE_VALUES: readonly EffortMode[] = ['adaptive', 'uniform']
const QUALITY_VALUES: readonly QualityMode[] = ['quality', 'balanced', 'economy']
/** 失败分型与补救动作的合法值（契约 §1，与 core/types.ts 的封闭枚举一一对应） */
const FAILURE_CLASSES: readonly FailureClass[] = ['reasoning', 'tool', 'evidence', 'ambiguity', 'budget', 'unknown']
const REMEDY_VALUES: readonly Remedy[] = ['escalate', 'retry-tool', 'replay', 'ask', 'pause', 'stop']
/** 档位高低次序：起跑档只允许 ≤ 计划档 */
const TIER_ORDER: Readonly<Record<EffortTier, number>> = { light: 0, heavy: 1, critical: 2 }

/** 旧档/未定档计划缺档位时用的默认值：一句人话，界面直接能显示 */
export const DEFAULT_EFFORT_TIER: EffortTier = 'heavy'
export const DEFAULT_EFFORT_SOURCE: EffortSource = 'fallback'
export const DEFAULT_EFFORT_REASON = '旧计划默认'
/** 新建计划时没带档位（例如测试或降级路径）用的理由：说清"没定档，按默认" */
export const UNSET_EFFORT_REASON = '未定档，按默认重档处理'
/** 质量目标缺省值：均衡（契约 §1 的默认 q=0.90） */
export const DEFAULT_QUALITY_MODE: QualityMode = 'balanced'

/** 非负整数；非法值给 fallback（账本与记录字段共用这一套清洗口径） */
function clampCount(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback
}

/** 新建一条子任务记录：所有计数字段从 0 开始，状态从 pending 开始 */
export function createRecord(subtaskId: string): SubtaskRecord {
  return {
    subtaskId,
    state: 'pending',
    attempts: 0,
    repairs: 0,
    childId: null,
    startedAt: null,
    finishedAt: null,
    report: null,
    verify: null,
    judge: null,
    failure: null,
    evidenceText: null,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    estimatedTokens: 0,
    effortUsed: null,
    effortFallback: false,
    escalations: 0,
    // failureClass / remedy 故意不填：缺省 = 还没分过类（types.ts 的注释即契约）
  }
}

export interface CreatePlanInput {
  task: string
  intent: string
  subtasks: readonly Subtask[]
  triage: TriageResult
  sessionId?: string | null
  sourceMessageId?: string | null
  fingerprint?: string
  taskSummary?: string
  cwd?: string | null
  pendingQuestions?: string[]
  budget?: Partial<PlanBudget>
  degradation?: string | null
  /** 难度分配模式：adaptive=按难度（默认）；uniform=全部最高档（A/B 对照） */
  effortMode?: EffortMode
  /** 质量目标：quality / balanced（默认）/ economy */
  qualityMode?: QualityMode
  /** 用户显式开启的"省钱模式"：降一档，critical 不降 */
  economyMode?: boolean
  /** 按档位估算的计划花费（null=未估算）；只用于提前算账，绝不参与定档 */
  estimatedCost?: number | null
  now?: number
  planId?: string
}

/** 估算花费：只接受非负有限数；脏值按"没估算"处理（null），绝不写 NaN 进档案 */
function parseCost(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null
}

/** 质量目标：只认三个合法值；缺失/脏值按契约默认 balanced */
function qualityModeOf(value: unknown): QualityMode {
  return isOneOf(value, QUALITY_VALUES) ? value : DEFAULT_QUALITY_MODE
}

/** 档位三件套：非法值一律回落到默认，绝不把脏字符串带进运行时 */
function effortDefaults(subtask: Subtask): { effortTier: EffortTier; effortReason: string; effortSource: EffortSource } {
  const tier = isOneOf(subtask.effortTier, TIER_VALUES) ? subtask.effortTier : DEFAULT_EFFORT_TIER
  const source = isOneOf(subtask.effortSource, SOURCE_VALUES) ? subtask.effortSource : DEFAULT_EFFORT_SOURCE
  const reason =
    typeof subtask.effortReason === 'string' && subtask.effortReason.trim()
      ? subtask.effortReason
      : UNSET_EFFORT_REASON
  return { effortTier: tier, effortReason: reason, effortSource: source }
}

/**
 * 起跑档白名单：合法且不高于计划档才保留；其余一律"没有"（运行时按计划档派活）。
 * 不把非法值改成计划档写回去，是为了让"没设置"和"被压回计划档"在档案里保持可区分。
 */
function startTierOf(raw: unknown, planned: EffortTier): EffortTier | null {
  if (!isOneOf(raw, TIER_VALUES)) return null
  return TIER_ORDER[raw] <= TIER_ORDER[planned] ? raw : null
}

/** 可选档位扩展：只保留类型正确的值；缺失/非法就是"没有"，绝不硬凑 */
type EffortExtras = Pick<Subtask, 'effortConsensus' | 'effortConfidence' | 'effortCost' | 'effortHint'>

function parseEffortExtras(raw: Record<string, unknown>): EffortExtras {
  const extras: EffortExtras = {}
  if (isOneOf(raw.effortConsensus, TIER_VALUES)) extras.effortConsensus = raw.effortConsensus
  if (typeof raw.effortConfidence === 'number' && Number.isFinite(raw.effortConfidence)) {
    extras.effortConfidence = Math.max(0, Math.min(1, raw.effortConfidence))
  }
  if (typeof raw.effortCost === 'number' && Number.isFinite(raw.effortCost) && raw.effortCost >= 0) {
    extras.effortCost = Math.floor(raw.effortCost)
  }
  const hint = raw.effortHint
  if (hint && typeof hint === 'object' && !Array.isArray(hint)) {
    const record = hint as Record<string, unknown>
    if (isOneOf(record.tier, TIER_VALUES) && typeof record.confidence === 'number' && Number.isFinite(record.confidence)) {
      extras.effortHint = { tier: record.tier, confidence: Math.max(0, Math.min(1, record.confidence)) }
    }
  }
  return extras
}

/** 建计划时复制一条子任务：补齐暗号与档位默认值，可选扩展只保留合法值 */
function cloneSubtask(subtask: Subtask): Subtask {
  const {
    effortConsensus: _consensus,
    effortConfidence: _confidence,
    effortCost: _cost,
    effortHint: _hint,
    effortStartTier: _start,
    ...rest
  } = subtask
  const planned = effortDefaults(subtask)
  const start = startTierOf(subtask.effortStartTier, planned.effortTier)
  return {
    ...rest,
    nonce: subtask.nonce || newNonce(),
    dependsOn: [...subtask.dependsOn],
    ...planned,
    ...parseEffortExtras(subtask as unknown as Record<string, unknown>),
    ...(start === null ? {} : { effortStartTier: start }),
  }
}

/**
 * 预算归一：默认值兜底，用户值只覆盖合法部分。
 * 预留额度不能超过总预算，否则账本一开机就等于没钱。
 */
function normalizeBudget(raw: Partial<PlanBudget> | undefined, count: number): PlanBudget {
  const base = defaultBudget(count)
  if (!raw) return base
  const maxTokens = Math.max(1, clampCount(raw.maxTokens, base.maxTokens))
  const budget: PlanBudget = {
    maxSubtasks: Math.max(1, clampCount(raw.maxSubtasks, base.maxSubtasks)),
    maxRequests: Math.max(1, clampCount(raw.maxRequests, base.maxRequests)),
    maxTokens,
    reserveTokens: clampCount(raw.reserveTokens, base.reserveTokens),
  }
  budget.reserveTokens = Math.min(budget.reserveTokens, maxTokens)
  return budget
}

/** 计划的用量初值：六项全零，绝不从别处借用预算数 */
function zeroUsage(): PlanUsage {
  return {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    estimatedTokens: 0,
  }
}

/**
 * 建计划：复制子任务（补齐暗号与档位默认值）、建记录、算预算、按依赖刷新就绪。
 *
 * 档位与质量目标在这里补齐，好处是"计划对象自己就是完整档案"：落盘再读回、
 * 界面展示、调度派活都看同一份值，不用各自再猜默认。
 */
export function createPlan(input: CreatePlanInput): Plan {
  const now = input.now ?? Date.now()
  const subtasks: Subtask[] = input.subtasks.map((subtask) => cloneSubtask(subtask))
  const records: Record<string, SubtaskRecord> = {}
  for (const subtask of subtasks) records[subtask.id] = createRecord(subtask.id)
  const plan: Plan = {
    schemaVersion: SCHEMA_VERSION,
    planId: input.planId ?? newPlanId(now),
    sessionId: input.sessionId ?? null,
    sourceMessageId: input.sourceMessageId ?? null,
    fingerprint: input.fingerprint ?? stableId(input.task.trim().toLowerCase(), 32),
    cwd: input.cwd ?? null,
    task: input.task,
    taskSummary: input.taskSummary ?? input.intent,
    intent: input.intent,
    createdAt: now,
    updatedAt: now,
    state: 'draft',
    subtasks,
    records,
    budget: normalizeBudget(input.budget, subtasks.length),
    usage: zeroUsage(),
    triage: input.triage,
    notes: [],
    pendingQuestions: [...(input.pendingQuestions ?? [])],
    degradation: input.degradation ?? null,
    // 预算只决定"跑不跑"，永不降档：这里只记录用户的模式选择与估算，不改任何档位
    effortMode: input.effortMode ?? 'adaptive',
    qualityMode: qualityModeOf(input.qualityMode),
    economyMode: input.economyMode === true,
    estimatedCost: parseCost(input.estimatedCost),
  }
  refreshReady(plan)
  // 新建计划的时间戳以调用方给的 now 为准（refreshReady 只负责状态，不改"创建时刻"的语义）
  plan.updatedAt = now
  return plan
}

/** 所有前置是否都真的完成（只有 done 放行） */
function upstreamDone(plan: Plan, subtask: Subtask): boolean {
  return subtask.dependsOn.every((dependency) => plan.records[dependency]?.state === 'done')
}

/**
 * 重算就绪：只走合法迁移（pending→ready、waiting→pending→ready）。
 * 上游恢复时，把"等待上游"的子任务自动放回 pending 再推进，不让它永久卡住。
 * 返回被改动的记录数（0 表示什么都没变，调用方可以据此少写一次盘）。
 */
export function refreshReady(plan: Plan): number {
  let changed = 0
  for (const subtask of plan.subtasks) {
    const record = plan.records[subtask.id]
    if (!record) continue
    if (record.state === 'waiting' && upstreamDone(plan, subtask) && canTransitionSubtask('waiting', 'pending')) {
      // 上游已恢复：先放回 pending（契约 1.4），并清掉"在等上游"的旧失败信息
      record.state = 'pending'
      record.failure = null
      changed += 1
    }
    if (record.state !== 'pending' || !upstreamDone(plan, subtask)) continue
    if (!canTransitionSubtask('pending', 'ready')) continue
    record.state = 'ready'
    changed += 1
  }
  if (changed > 0) plan.updatedAt = Date.now()
  return changed
}

/** 当前可以立刻派活的子任务 id（不修改计划） */
export function nextReadyIds(plan: Plan): string[] {
  return readySubtasks(plan.subtasks, plan.records).map((item) => item.id)
}

/** 记录字段补丁：除了状态迁移自带的时间/次数，还包含交卷、核验、评审、暗号、用量与档位 */
export interface RecordPatch extends SubtaskPatch {
  failure?: SubtaskRecord['failure']
  report?: SubtaskRecord['report']
  verify?: SubtaskRecord['verify']
  judge?: SubtaskRecord['judge']
  evidenceText?: string | null
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  estimatedTokens?: number
  /** 这次实际用的推理等级（null=没执行过） */
  effortUsed?: string | null
  /** 宿主拒绝该推理等级后回退为继承值 */
  effortFallback?: boolean
  /** 因连续失败升档的次数（最多 1） */
  escalations?: number
  /** 失败分型：只接受封闭枚举；null=清空（重试成功/人工复位时用） */
  failureClass?: FailureClass | null
  /** 补救动作：与 failureClass 同时写入；null=清空 */
  remedy?: Remedy | null
}

/** 只挑出属于状态迁移的字段；其它字段由内容补丁处理 */
function statePatchOf(patch: RecordPatch): SubtaskPatch {
  const moved: SubtaskPatch = {}
  if ('startedAt' in patch) moved.startedAt = patch.startedAt ?? null
  if ('finishedAt' in patch) moved.finishedAt = patch.finishedAt ?? null
  if ('childId' in patch) moved.childId = patch.childId ?? null
  if (typeof patch.attempts === 'number') moved.attempts = Math.max(0, Math.floor(patch.attempts))
  if (typeof patch.repairs === 'number') moved.repairs = Math.max(0, Math.floor(patch.repairs))
  return moved
}

/** 把补丁里的"记录内容"字段写到记录上；计数字段统一清洗，档位字段只认合法类型 */
function applyContentPatch(record: SubtaskRecord, patch: RecordPatch): void {
  if ('failure' in patch) record.failure = patch.failure ?? null
  if ('report' in patch) record.report = patch.report ?? null
  if ('verify' in patch) record.verify = patch.verify ?? null
  if ('judge' in patch) record.judge = patch.judge ?? null
  if ('evidenceText' in patch) record.evidenceText = patch.evidenceText ?? null
  if ('inputTokens' in patch) record.inputTokens = clampCount(patch.inputTokens)
  if ('outputTokens' in patch) record.outputTokens = clampCount(patch.outputTokens)
  if ('cacheReadTokens' in patch) record.cacheReadTokens = clampCount(patch.cacheReadTokens)
  if ('cacheWriteTokens' in patch) record.cacheWriteTokens = clampCount(patch.cacheWriteTokens)
  if ('estimatedTokens' in patch) record.estimatedTokens = clampCount(patch.estimatedTokens)
  // 档位字段：只接受非空字符串（空串=没记录），布尔只认真 true
  if ('effortUsed' in patch) {
    record.effortUsed = typeof patch.effortUsed === 'string' && patch.effortUsed ? patch.effortUsed : null
  }
  if ('effortFallback' in patch) record.effortFallback = patch.effortFallback === true
  if ('escalations' in patch) record.escalations = clampCount(patch.escalations)
  // 失败分型/补救动作：null 表示清空；非法值不写（宁可保持原样，也不把脏字符串带进档案）
  if ('failureClass' in patch) {
    if (patch.failureClass === null) delete record.failureClass
    else if (isOneOf(patch.failureClass, FAILURE_CLASSES)) record.failureClass = patch.failureClass
  }
  if ('remedy' in patch) {
    if (patch.remedy === null) delete record.remedy
    else if (isOneOf(patch.remedy, REMEDY_VALUES)) record.remedy = patch.remedy
  }
}

/**
 * 状态 + 记录字段一起改：先按迁移表校验，非法迁移直接返回失败且**一个字段都不改**。
 * （旧实现先写字段再做迁移检查，失败后字段已经脏了，恢复重跑时读到的是半成品。）
 */
export function setSubtaskState(
  plan: Plan,
  subtaskId: string,
  state: SubtaskState,
  patch: RecordPatch = {},
): Result<SubtaskRecord, Failure> {
  const record = plan.records[subtaskId]
  if (!record) return fail(failure('PLAN_NOT_FOUND', `计划 ${plan.planId} 里没有子任务 ${subtaskId}`))
  const snapshot: SubtaskRecord = { ...record }
  const moved = transitionSubtask(plan, subtaskId, state, statePatchOf(patch))
  if (!moved.ok) {
    // 防御性回滚：迁移函数保证不改字段，但这里再兜一层，避免将来改动让它悄悄漏改
    Object.assign(record, snapshot)
    return fail(moved.error)
  }
  applyContentPatch(record, patch)
  plan.updatedAt = Date.now()
  return ok(record)
}

/** 计划状态推进（薄封装，保证只有一个实现） */
export function setPlanState(plan: Plan, state: PlanState, note?: string): Result<PlanState, Failure> {
  return transitionPlan(plan, state, note)
}

/** 写一条计划备注（最多保留最近 40 条，避免文件无限膨胀） */
export function addNote(plan: Plan, note: string): void {
  pushNote(plan, note)
  plan.updatedAt = Date.now()
}

/**
 * 把一次真实模型调用的用量记到计划账本。
 * 缓存命中单独记，不并进 input；估算单独记，不冒充实测；非法值清洗为 0。
 */
export function addUsage(
  plan: Plan,
  usage: {
    requests?: number
    inputTokens?: number
    outputTokens?: number
    cacheReadTokens?: number
    cacheWriteTokens?: number
    estimatedTokens?: number
  },
): void {
  plan.usage.requests = addCountSafely(plan.usage.requests, usage.requests)
  plan.usage.inputTokens = addCountSafely(plan.usage.inputTokens, usage.inputTokens)
  plan.usage.outputTokens = addCountSafely(plan.usage.outputTokens, usage.outputTokens)
  plan.usage.cacheReadTokens = addCountSafely(plan.usage.cacheReadTokens, usage.cacheReadTokens)
  plan.usage.cacheWriteTokens = addCountSafely(plan.usage.cacheWriteTokens, usage.cacheWriteTokens)
  plan.usage.estimatedTokens = addCountSafely(plan.usage.estimatedTokens, usage.estimatedTokens)
  plan.updatedAt = Date.now()
}

/** 安全加法：超过安全整数就截断，账本里永远不出现不精确的大数 */
function addCountSafely(current: unknown, incoming: unknown): number {
  const total = clampCount(current) + clampCount(incoming)
  return Number.isSafeInteger(total) ? total : Number.MAX_SAFE_INTEGER
}

export interface Progress {
  done: number
  total: number
  blocked: number
  /** 在等上游失败恢复：不是自己的错，界面与 blocked 分开显示 */
  waiting: number
  skipped: number
  running: number
  pending: number
  ready: number
  percent: number
}

/** 进度统计：只有 done 计入完成百分比；waiting/blocked/skipped 都不算完成 */
export function planProgress(plan: Plan): Progress {
  const total = plan.subtasks.length
  const counts = { done: 0, blocked: 0, waiting: 0, skipped: 0, running: 0, ready: 0, pending: 0 }
  for (const subtask of plan.subtasks) {
    const state = plan.records[subtask.id]?.state ?? 'pending'
    if (state === 'done') counts.done += 1
    else if (state === 'blocked') counts.blocked += 1
    else if (state === 'waiting') counts.waiting += 1
    else if (state === 'skipped') counts.skipped += 1
    else if (state === 'running' || state === 'judging' || state === 'repairing') counts.running += 1
    else if (state === 'ready') counts.ready += 1
    else counts.pending += 1
  }
  return {
    ...counts,
    total,
    percent: total === 0 ? 0 : Math.round((counts.done / total) * 100),
  }
}

/** 是否已经没有可推进的工作（done/blocked/skipped）；waiting 仍然"有希望"，不算收尾 */
export function isFinished(plan: Plan): boolean {
  return plan.subtasks.every((subtask) => {
    const state = plan.records[subtask.id]?.state ?? 'pending'
    return state === 'done' || state === 'blocked' || state === 'skipped'
  })
}

/** 是否所有子任务都真的完成（唯一可以对外说"完成"的口径） */
export function isSuccessful(plan: Plan): boolean {
  return plan.subtasks.length > 0 && plan.subtasks.every((subtask) => plan.records[subtask.id]?.state === 'done')
}

/** 是否有"自己失败"的子任务（等待上游不算） */
export function hasBlocked(plan: Plan): boolean {
  return plan.subtasks.some((subtask) => plan.records[subtask.id]?.state === 'blocked')
}

/** 摘要：给用户/工具看的一段话，进度口径与看板一致 */
export function summarizePlan(plan: Plan, options: { limit?: number } = {}): string {
  const progress = planProgress(plan)
  const lines = [
    `计划 ${plan.planId}｜状态 ${plan.state}｜进度 ${progress.done}/${progress.total}（${progress.percent}%）`,
    `任务：${plan.intent}`,
    `用量：请求 ${plan.usage.requests} 次｜输入 ${plan.usage.inputTokens} tokens｜输出 ${plan.usage.outputTokens} tokens｜缓存读 ${plan.usage.cacheReadTokens}｜缓存写 ${plan.usage.cacheWriteTokens}｜估算 ${plan.usage.estimatedTokens}｜上限 ${plan.budget.maxTokens}`,
  ]
  if (progress.waiting > 0) lines.push(`等待上游：${progress.waiting} 个子任务（上游恢复后会自动继续）`)
  if (progress.blocked > 0) lines.push(`受阻：${progress.blocked} 个子任务需要处理`)
  if (progress.skipped > 0) lines.push(`跳过：${progress.skipped} 个子任务（不计完成）`)
  const limit = Math.max(1, Math.min(plan.subtasks.length, options.limit ?? 12))
  for (const subtask of plan.subtasks.slice(0, limit)) {
    const state = plan.records[subtask.id]?.state ?? 'pending'
    const deps = subtask.dependsOn.length > 0 ? `（等 ${subtask.dependsOn.join('、')}）` : ''
    lines.push(`${subtask.id} ${subtask.title}｜${state}${deps}`)
  }
  if (plan.subtasks.length > limit) lines.push(`…还有 ${plan.subtasks.length - limit} 个未列出`)
  return lines.join('\n')
}

export function planToFile(plan: Plan): PlanFile {
  return { schemaVersion: SCHEMA_VERSION, plan }
}

// ————————————————————————— 读档校验 —————————————————————————

const PLAN_STATES: readonly PlanState[] = [
  'draft',
  'awaiting-confirm',
  'ready',
  'running',
  'paused',
  'blocked',
  'done',
  'cancelled',
]

const SUBTASK_STATES: readonly SubtaskState[] = [
  'pending',
  'ready',
  'waiting',
  'running',
  'judging',
  'repairing',
  'done',
  'blocked',
  'skipped',
]

const TASK_KINDS: readonly TaskKind[] = ['analysis', 'code', 'data', 'doc', 'mixed']
const WORKLOADS: readonly Workload[] = ['small', 'medium', 'large']
const REPORT_STATUSES: ReadonlySet<string> = new Set(['done', 'blocked', 'partial'])

function isOneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value)
}

function textOf(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function textOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function idOrNull(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string' && item.length > 0)
}

function timestampOf(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : fallback
}

function timestampOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : null
}

/** 用量读档：每个计数单独清洗，缺字段按 0 */
function parseUsage(raw: unknown): PlanUsage {
  const record = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  return {
    requests: clampCount(record.requests),
    inputTokens: clampCount(record.inputTokens),
    outputTokens: clampCount(record.outputTokens),
    cacheReadTokens: clampCount(record.cacheReadTokens),
    cacheWriteTokens: clampCount(record.cacheWriteTokens),
    estimatedTokens: clampCount(record.estimatedTokens),
  }
}

/** 分流结果读档：未知值按最保守的 unknown/fallback，把握截到 0..1 */
function parseTriage(raw: unknown): TriageResult {
  const record = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const kind = isOneOf(record.kind, ['simple', 'complex', 'unknown'] as const) ? record.kind : 'unknown'
  const source = isOneOf(record.source, ['explicit', 'rule', 'model', 'cache', 'fallback'] as const)
    ? record.source
    : 'fallback'
  const confidence =
    typeof record.confidence === 'number' && Number.isFinite(record.confidence)
      ? Math.min(1, Math.max(0, record.confidence))
      : 0
  return { kind, confidence, reason: textOf(record.reason, '读档补齐'), source }
}

/** 预算读档：用同一套归一逻辑，避免与建计划时的预算口径分叉 */
function parseBudget(raw: unknown, count: number): PlanBudget {
  const record = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const base = defaultBudget(count)
  const budget: PlanBudget = {
    maxSubtasks: Math.max(1, clampCount(record.maxSubtasks, base.maxSubtasks)),
    maxRequests: Math.max(1, clampCount(record.maxRequests, base.maxRequests)),
    maxTokens: Math.max(1, clampCount(record.maxTokens, base.maxTokens)),
    reserveTokens: clampCount(record.reserveTokens, base.reserveTokens),
  }
  budget.reserveTokens = Math.min(budget.reserveTokens, budget.maxTokens)
  return budget
}

/** 交卷报告：只认三种状态；其余整份当没有（不硬凑半份报告） */
function parseReport(raw: unknown): SubtaskRecord['report'] {
  if (!raw || typeof raw !== 'object') return null
  return REPORT_STATUSES.has(String((raw as Record<string, unknown>).status))
    ? (raw as SubtaskRecord['report'])
    : null
}

/** 核验结果：passed 必须是真正的布尔值，否则整份当没有 */
function parseVerify(raw: unknown): SubtaskRecord['verify'] {
  if (!raw || typeof raw !== 'object') return null
  return typeof (raw as Record<string, unknown>).passed === 'boolean' ? (raw as SubtaskRecord['verify']) : null
}

/** 评审结果：与核验一样只认真正的布尔 passed；字段差由调用方保证 */
function parseJudge(raw: unknown): SubtaskRecord['judge'] {
  if (!raw || typeof raw !== 'object') return null
  return typeof (raw as Record<string, unknown>).passed === 'boolean' ? (raw as SubtaskRecord['judge']) : null
}

/** 失败信息：code 必须是字符串，否则整份当没有 */
function parseFailure(raw: unknown): Failure | null {
  if (!raw || typeof raw !== 'object') return null
  return typeof (raw as Record<string, unknown>).code === 'string' ? (raw as Failure) : null
}

function readRecord(raw: unknown, subtaskId: string, planId: string): Result<SubtaskRecord, Failure> {
  const record = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const base = createRecord(subtaskId)
  // 状态是恢复与展示的唯一依据：非法值必须报错，绝不能悄悄当成 pending 重跑已完成的工作
  if (record.state !== undefined && !isOneOf(record.state, SUBTASK_STATES)) {
    return fail(
      failure('STORE_CORRUPT', `计划 ${planId} 子任务 ${subtaskId} 的状态不合法：${String(record.state)}`, {
        detail: { planId, subtaskId },
      }),
    )
  }
  const failureClass = isOneOf(record.failureClass, FAILURE_CLASSES) ? record.failureClass : null
  const remedy = isOneOf(record.remedy, REMEDY_VALUES) ? record.remedy : null
  return ok({
    ...base,
    state: isOneOf(record.state, SUBTASK_STATES) ? record.state : 'pending',
    attempts: clampCount(record.attempts),
    repairs: clampCount(record.repairs),
    childId: idOrNull(record.childId),
    startedAt: timestampOrNull(record.startedAt),
    finishedAt: timestampOrNull(record.finishedAt),
    report: parseReport(record.report),
    verify: parseVerify(record.verify),
    judge: parseJudge(record.judge),
    failure: parseFailure(record.failure),
    evidenceText: textOrNull(record.evidenceText),
    inputTokens: clampCount(record.inputTokens),
    outputTokens: clampCount(record.outputTokens),
    cacheReadTokens: clampCount(record.cacheReadTokens),
    cacheWriteTokens: clampCount(record.cacheWriteTokens),
    estimatedTokens: clampCount(record.estimatedTokens),
    effortUsed: textOrNull(record.effortUsed),
    effortFallback: record.effortFallback === true,
    escalations: clampCount(record.escalations),
    // 第六次重写新增：合法枚举原样保留，缺失/非法就是"没分过类"，绝不拒载整份计划
    ...(failureClass === null ? {} : { failureClass }),
    ...(remedy === null ? {} : { remedy }),
  })
}

/** 验收项读档：id 缺失用序号补，文本缺失给空串，绝不因一个坏项拒载整条子任务 */
function parseAcceptance(raw: unknown): Subtask['acceptance'] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((value): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value))
    .map((value, position) => ({
      id: typeof value.id === 'string' && value.id ? value.id : `A${position + 1}`,
      text: textOf(value.text),
    }))
}

function readSubtask(raw: unknown, index: number): Result<Subtask, Failure> {
  if (!raw || typeof raw !== 'object') return fail(failure('STORE_CORRUPT', `第 ${index + 1} 个子任务不是对象`))
  const record = raw as Record<string, unknown>
  const id = typeof record.id === 'string' ? record.id.trim() : ''
  if (!id) return fail(failure('STORE_CORRUPT', `第 ${index + 1} 个子任务缺少 id`))
  const effortTier = isOneOf(record.effortTier, TIER_VALUES) ? record.effortTier : DEFAULT_EFFORT_TIER
  const effortStartTier = startTierOf(record.effortStartTier, effortTier)
  return ok({
    id,
    title: textOf(record.title, id),
    goal: textOf(record.goal),
    inputs: stringList(record.inputs),
    deliverable: textOf(record.deliverable),
    acceptance: parseAcceptance(record.acceptance),
    quality: stringList(record.quality),
    dependsOn: [...new Set(stringList(record.dependsOn))],
    kind: isOneOf(record.kind, TASK_KINDS) ? record.kind : 'mixed',
    readOnly: record.readOnly === true,
    nonce: textOf(record.nonce),
    workload: isOneOf(record.workload, WORKLOADS) ? record.workload : 'medium',
    // 9.1.0 新增：档位缺失/不合法时按契约 §2 的升级默认值补齐（旧档不许因此被拒载）
    effortTier,
    effortSource: isOneOf(record.effortSource, SOURCE_VALUES) ? record.effortSource : DEFAULT_EFFORT_SOURCE,
    effortReason: textOf(record.effortReason).trim() || DEFAULT_EFFORT_REASON,
    // 起跑档：合法且不高于计划档才保留；缺省=运行时直接用计划档（types.ts 的注释即契约）
    ...(effortStartTier === null ? {} : { effortStartTier }),
    // 可选扩展：缺失就是缺失（保持"没给建议/没算过"），非法值丢弃，不拒载也不硬凑
    ...parseEffortExtras(record),
  })
}

/**
 * 读档：严格校验 v10；v9 旧档只读升级（填默认值并写明"旧计划"）。
 * options.allowLegacy === false 时拒绝 v9（存储层只执行 v10）。
 */
export function planFromFile(raw: unknown, options: { allowLegacy?: boolean } = {}): Result<Plan, Failure> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return fail(failure('STORE_CORRUPT', '计划文件不是对象'))
  }
  const file = raw as Record<string, unknown>
  const nested = file.plan
  const body = nested && typeof nested === 'object' && !Array.isArray(nested) ? (nested as Record<string, unknown>) : file
  const version = Number(file.schemaVersion ?? body.schemaVersion ?? 0)
  if (version === 9) {
    if (options.allowLegacy === false) {
      return fail(failure('STORE_CORRUPT', '计划文件是 9.0.0 旧版本（v9），9.1.0 不再执行旧计划'))
    }
    return upgradeV9(body)
  }
  if (version !== SCHEMA_VERSION) {
    return fail(failure('STORE_CORRUPT', `计划文件版本不支持：${String(version)}`))
  }
  return validateV10(body)
}

/** 子任务数组：逐条解析并查重；任何一条坏掉整份失败（不返回半个计划） */
function readSubtasks(raw: unknown, planId: string): Result<Subtask[], Failure> {
  if (!Array.isArray(raw) || raw.length === 0) {
    return fail(failure('STORE_CORRUPT', `计划 ${planId} 没有可执行的子任务`))
  }
  const subtasks: Subtask[] = []
  const seen = new Set<string>()
  for (const [index, item] of raw.entries()) {
    const parsed = readSubtask(item, index)
    if (!parsed.ok) return fail(parsed.error)
    if (seen.has(parsed.value.id)) {
      return fail(failure('STORE_CORRUPT', `计划 ${planId} 的子任务 id 重复：${parsed.value.id}`))
    }
    seen.add(parsed.value.id)
    subtasks.push(parsed.value)
  }
  return ok(subtasks)
}

function validateV10(body: Record<string, unknown>): Result<Plan, Failure> {
  const planId = typeof body.planId === 'string' ? body.planId.trim() : ''
  if (!planId) return fail(failure('STORE_CORRUPT', '计划缺少 planId'))

  const stateRaw = body.state
  if (stateRaw !== undefined && !isOneOf(stateRaw, PLAN_STATES)) {
    return fail(failure('STORE_CORRUPT', `计划 ${planId} 的状态不合法：${String(stateRaw)}`))
  }

  const subtasksParsed = readSubtasks(body.subtasks, planId)
  if (!subtasksParsed.ok) return fail(subtasksParsed.error)
  const subtasks = subtasksParsed.value

  const recordsRaw = body.records && typeof body.records === 'object' ? (body.records as Record<string, unknown>) : {}
  const records: Record<string, SubtaskRecord> = {}
  for (const subtask of subtasks) {
    const parsed = readRecord(recordsRaw[subtask.id], subtask.id, planId)
    if (!parsed.ok) return fail(parsed.error)
    records[subtask.id] = parsed.value
  }

  const createdAt = timestampOf(body.createdAt, Date.now())
  const updatedAt = timestampOf(body.updatedAt, createdAt)
  const task = textOf(body.task)
  const intent = textOf(body.intent)
  return ok({
    schemaVersion: SCHEMA_VERSION,
    planId,
    sessionId: idOrNull(body.sessionId),
    sourceMessageId: idOrNull(body.sourceMessageId),
    fingerprint: textOf(body.fingerprint) || stableId(task.trim().toLowerCase(), 32),
    cwd: idOrNull(body.cwd),
    task,
    taskSummary: textOf(body.taskSummary) || intent,
    intent,
    createdAt,
    updatedAt,
    state: isOneOf(stateRaw, PLAN_STATES) ? stateRaw : 'draft',
    subtasks,
    records,
    budget: parseBudget(body.budget, subtasks.length),
    usage: parseUsage(body.usage),
    triage: parseTriage(body.triage),
    notes: stringList(body.notes).slice(-40),
    pendingQuestions: stringList(body.pendingQuestions),
    degradation: textOrNull(body.degradation),
    // 9.1.0 新增：缺字段按默认补齐（旧 v10 档照样能读，不许因此拒载）
    effortMode: isOneOf(body.effortMode, MODE_VALUES) ? body.effortMode : 'adaptive',
    qualityMode: qualityModeOf(body.qualityMode),
    economyMode: body.economyMode === true,
    estimatedCost: parseCost(body.estimatedCost),
  })
}

/**
 * v9 → v10 只读升级：补齐 9.1.0 必填字段；不执行、不改写原文件。
 * 状态无法识别时按 blocked 展示（这样最安全：不会把旧计划直接拿去跑），并把原因写进 degradation。
 */
function upgradeV9(body: Record<string, unknown>): Result<Plan, Failure> {
  const rawSubtasks = Array.isArray(body.subtasks) ? body.subtasks : []
  const subtasks = rawSubtasks.map((item) => {
    const record = item && typeof item === 'object' ? (item as Record<string, unknown>) : {}
    // 契约 §2 的升级默认值：旧计划一律按"重档 + 旧计划默认"展示，不冒充新定档结果
    return {
      ...record,
      nonce: '',
      workload: 'medium',
      effortTier: DEFAULT_EFFORT_TIER,
      effortReason: DEFAULT_EFFORT_REASON,
      effortSource: DEFAULT_EFFORT_SOURCE,
      // 旧档没有起跑档：不硬造，运行时按计划档（types.ts 约定"缺省=直接用计划档"）
      effortStartTier: undefined,
    }
  })
  // 旧档记录里的状态名可能对不上 9.1.0：无法识别的按 blocked 展示（最安全，不会被当成可执行）
  const rawRecords = body.records && typeof body.records === 'object' ? (body.records as Record<string, unknown>) : {}
  const records: Record<string, unknown> = {}
  let stateFixes = 0
  for (const [key, value] of Object.entries(rawRecords)) {
    const record = value && typeof value === 'object' ? { ...(value as Record<string, unknown>) } : {}
    if (record.state !== undefined && !isOneOf(record.state, SUBTASK_STATES)) {
      record.state = 'blocked'
      stateFixes += 1
    }
    records[key] = record
  }
  const stateRaw = body.state
  const state: PlanState = isOneOf(stateRaw, PLAN_STATES) ? stateRaw : 'blocked'
  const stateNote = stateRaw !== undefined && state !== stateRaw ? `；旧状态 ${String(stateRaw)} 无法识别，按 blocked 展示` : ''
  const recordNote = stateFixes > 0 ? `；${stateFixes} 个子任务状态无法识别，按 blocked 展示` : ''
  const degradation = `9.0.0 旧计划，仅只读展示${stateNote}${recordNote}`
  return validateV10({
    ...body,
    schemaVersion: SCHEMA_VERSION,
    state,
    sourceMessageId: null,
    fingerprint: stableId(textOf(body.task), 32),
    taskSummary: textOf(body.intent),
    subtasks,
    records,
    notes: [],
    pendingQuestions: [],
    degradation,
    // 旧档没有这些新字段：一律按契约默认值补齐，保证只读展示也不缺信息
    effortMode: 'adaptive',
    qualityMode: DEFAULT_QUALITY_MODE,
    economyMode: false,
    estimatedCost: null,
  })
}
