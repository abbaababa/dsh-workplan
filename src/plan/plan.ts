// 计划模型（9.1.0 重写）：创建、状态推进、摘要、序列化。
// 原则：计划是"唯一事实来源"——所有状态变化都经过这里，界面与工具读同一份数据。
//
// 与 9.0.0 的关键差别：
//   1. 状态推进走显式迁移表（./state.ts），非法迁移返回失败，不再"赋值就算"。
//   2. 计划记录来源消息 id 与任务指纹（同一条消息/同一件事不重复建计划）。
//   3. 用量分实测与估算；缓存命中的输入单独记账。
//   4. 读档做严格校验与 v9→v10 升级，坏档明确报错，不再静默改成 paused。

import { failure } from '../core/errors.js'
import type { Failure } from '../core/errors.js'
import { newPlanId, newNonce, stableId } from '../core/ids.js'
import { fail, ok } from '../core/result.js'
import type { Result } from '../core/result.js'
import { SCHEMA_VERSION } from '../core/types.js'
import type {
  Plan,
  PlanBudget,
  PlanFile,
  PlanState,
  PlanUsage,
  Subtask,
  SubtaskRecord,
  SubtaskState,
  TriageResult,
} from '../core/types.js'
import { readySubtasks } from './graph.js'
import {
  setPlanState as transitionPlan,
  setSubtaskState as transitionSubtask,
  type SubtaskPatch,
} from './state.js'
import { pushNote } from './state.js'

export const DEFAULT_BUDGET = {
  maxRequests: 40,
  maxTokens: 120_000,
  reserveTokens: 18_000,
} as const

export function defaultBudget(subtaskCount: number): PlanBudget {
  return {
    maxSubtasks: Math.max(12, subtaskCount),
    maxRequests: DEFAULT_BUDGET.maxRequests,
    maxTokens: DEFAULT_BUDGET.maxTokens,
    reserveTokens: DEFAULT_BUDGET.reserveTokens,
  }
}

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
  now?: number
  planId?: string
}

export function createPlan(input: CreatePlanInput): Plan {
  const now = input.now ?? Date.now()
  const subtasks = input.subtasks.map((subtask) => ({
    ...subtask,
    nonce: subtask.nonce || newNonce(),
  }))
  const records: Record<string, SubtaskRecord> = {}
  for (const subtask of subtasks) records[subtask.id] = createRecord(subtask.id)
  const budget: PlanBudget = { ...defaultBudget(subtasks.length), ...(input.budget ?? {}) }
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
    budget,
    usage: { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, estimatedTokens: 0 },
    triage: input.triage,
    notes: [],
    pendingQuestions: [...(input.pendingQuestions ?? [])],
    degradation: input.degradation ?? null,
  }
  refreshReady(plan)
  return plan
}

/** 重算"就绪"：前置全部完成的 pending 子任务改为 ready */
export function refreshReady(plan: Plan): void {
  for (const subtask of plan.subtasks) {
    const record = plan.records[subtask.id]
    if (!record) continue
    if (record.state !== 'pending' && record.state !== 'ready') continue
    const blockedBy = subtask.dependsOn.filter((dependency) => plan.records[dependency]?.state !== 'done')
    record.state = blockedBy.length === 0 ? 'ready' : 'pending'
  }
  plan.updatedAt = Date.now()
}

export function nextReadyIds(plan: Plan): string[] {
  return readySubtasks(plan.subtasks, plan.records).map((item) => item.id)
}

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
}

/** 状态 + 记录字段一起改：先写字段，再做迁移检查；迁移失败则整体不改 */
export function setSubtaskState(
  plan: Plan,
  subtaskId: string,
  state: SubtaskState,
  patch: RecordPatch = {},
): Result<SubtaskRecord, Failure> {
  const record = plan.records[subtaskId]
  if (!record) return fail(failure('PLAN_NOT_FOUND', `计划 ${plan.planId} 里没有子任务 ${subtaskId}`))
  const snapshot: SubtaskRecord = { ...record }
  applyRecordPatch(record, patch)
  const moved = transitionSubtask(plan, subtaskId, state, patch)
  if (!moved.ok) {
    Object.assign(record, snapshot)
    return fail(moved.error)
  }
  return moved
}

function applyRecordPatch(record: SubtaskRecord, patch: RecordPatch): void {
  if (patch.failure !== undefined) record.failure = patch.failure
  if (patch.report !== undefined) record.report = patch.report
  if (patch.verify !== undefined) record.verify = patch.verify
  if (patch.judge !== undefined) record.judge = patch.judge
  if (patch.evidenceText !== undefined) record.evidenceText = patch.evidenceText
  if (patch.inputTokens !== undefined) record.inputTokens = Math.max(0, Math.floor(patch.inputTokens))
  if (patch.outputTokens !== undefined) record.outputTokens = Math.max(0, Math.floor(patch.outputTokens))
  if (patch.cacheReadTokens !== undefined) record.cacheReadTokens = Math.max(0, Math.floor(patch.cacheReadTokens))
  if (patch.cacheWriteTokens !== undefined) record.cacheWriteTokens = Math.max(0, Math.floor(patch.cacheWriteTokens))
  if (patch.estimatedTokens !== undefined) record.estimatedTokens = Math.max(0, Math.floor(patch.estimatedTokens))
}

/** 计划状态推进（薄封装，保证只有一个实现） */
export function setPlanState(plan: Plan, state: PlanState, note?: string): Result<PlanState, Failure> {
  return transitionPlan(plan, state, note)
}

export function addNote(plan: Plan, note: string): void {
  pushNote(plan, note)
  plan.updatedAt = Date.now()
}

/** 把一次真实模型调用的用量记到计划账本（缓存命中单独记，不并进 input） */
export function addUsage(
  plan: Plan,
  usage: { requests?: number; inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number; estimatedTokens?: number },
): void {
  plan.usage.requests += Math.max(0, Math.floor(usage.requests ?? 0))
  plan.usage.inputTokens += Math.max(0, Math.floor(usage.inputTokens ?? 0))
  plan.usage.outputTokens += Math.max(0, Math.floor(usage.outputTokens ?? 0))
  plan.usage.cacheReadTokens += Math.max(0, Math.floor(usage.cacheReadTokens ?? 0))
  plan.usage.cacheWriteTokens += Math.max(0, Math.floor(usage.cacheWriteTokens ?? 0))
  plan.usage.estimatedTokens += Math.max(0, Math.floor(usage.estimatedTokens ?? 0))
  plan.updatedAt = Date.now()
}

export interface Progress {
  done: number
  total: number
  blocked: number
  skipped: number
  running: number
  pending: number
  ready: number
  percent: number
}

export function planProgress(plan: Plan): Progress {
  const total = plan.subtasks.length
  let done = 0
  let blocked = 0
  let skipped = 0
  let running = 0
  let pending = 0
  let ready = 0
  for (const subtask of plan.subtasks) {
    const record = plan.records[subtask.id]
    const state = record?.state ?? 'pending'
    if (state === 'done') done += 1
    else if (state === 'blocked') blocked += 1
    else if (state === 'skipped') skipped += 1
    else if (state === 'running' || state === 'judging' || state === 'repairing') running += 1
    else if (state === 'ready') ready += 1
    else pending += 1
  }
  return {
    done,
    total,
    blocked,
    skipped,
    running,
    pending,
    ready,
    percent: total === 0 ? 0 : Math.round((done / total) * 100),
  }
}

/** 是否已经没有可推进的工作（终态：done/blocked/skipped）；skipped 不算完成 */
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

export function hasBlocked(plan: Plan): boolean {
  return plan.subtasks.some((subtask) => plan.records[subtask.id]?.state === 'blocked')
}

export function summarizePlan(plan: Plan, options: { limit?: number } = {}): string {
  const progress = planProgress(plan)
  const lines = [
    `计划 ${plan.planId}｜状态 ${plan.state}｜进度 ${progress.done}/${progress.total}（${progress.percent}%）`,
    `任务：${plan.intent}`,
    `用量：请求 ${plan.usage.requests} 次｜输入 ${plan.usage.inputTokens} tokens｜输出 ${plan.usage.outputTokens} tokens｜上限 ${plan.budget.maxTokens}`,
  ]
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

/** 读档：严格校验；v9 老档按只读方式升级（字段缺失给默认值），坏档明确报错 */
export function planFromFile(raw: unknown, options: { allowLegacy?: boolean } = {}): Result<Plan, Failure> {
  if (!raw || typeof raw !== 'object') return fail(failure('STORE_CORRUPT', '计划文件不是对象'))
  const file = raw as { schemaVersion?: unknown; plan?: unknown }
  const body = (file.plan ?? raw) as Record<string, unknown>
  const version = Number(file.schemaVersion ?? body.schemaVersion ?? 0)
  if (version === 9) {
    if (options.allowLegacy === false) return fail(failure('STORE_CORRUPT', '计划文件是旧版本（v9），已拒绝加载'))
    return upgradeV9(body)
  }
  if (version !== SCHEMA_VERSION) return fail(failure('STORE_CORRUPT', `计划文件版本不支持：${version}`))
  return validateV10(body)
}

function baseUsage(raw: unknown): PlanUsage {
  const record = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0)
  return {
    requests: num(record.requests),
    inputTokens: num(record.inputTokens),
    outputTokens: num(record.outputTokens),
    cacheReadTokens: num(record.cacheReadTokens),
    cacheWriteTokens: num(record.cacheWriteTokens),
    estimatedTokens: num(record.estimatedTokens),
  }
}

function baseBudget(raw: unknown, count: number): PlanBudget {
  const record = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const num = (value: unknown, fallback: number): number => (typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : fallback)
  return {
    maxSubtasks: num(record.maxSubtasks, Math.max(12, count)),
    maxRequests: num(record.maxRequests, DEFAULT_BUDGET.maxRequests),
    maxTokens: num(record.maxTokens, DEFAULT_BUDGET.maxTokens),
    reserveTokens: num(record.reserveTokens, DEFAULT_BUDGET.reserveTokens),
  }
}

function validateV10(body: Record<string, unknown>): Result<Plan, Failure> {
  const planId = typeof body.planId === 'string' ? body.planId : ''
  if (!planId) return fail(failure('STORE_CORRUPT', '计划缺少 planId'))
  const subtasksRaw = Array.isArray(body.subtasks) ? body.subtasks : []
  if (subtasksRaw.length === 0) return fail(failure('STORE_CORRUPT', '计划没有子任务'))
  const subtasks: Subtask[] = []
  for (const item of subtasksRaw) {
    if (!item || typeof item !== 'object') return fail(failure('STORE_CORRUPT', '子任务不是对象'))
    const record = item as Record<string, unknown>
    const id = typeof record.id === 'string' ? record.id : ''
    if (!id) return fail(failure('STORE_CORRUPT', '子任务缺少 id'))
    subtasks.push({
      id,
      title: typeof record.title === 'string' ? record.title : id,
      goal: typeof record.goal === 'string' ? record.goal : '',
      inputs: Array.isArray(record.inputs) ? record.inputs.filter((value): value is string => typeof value === 'string') : [],
      deliverable: typeof record.deliverable === 'string' ? record.deliverable : '',
      acceptance: Array.isArray(record.acceptance)
        ? record.acceptance
            .filter((value): value is { id?: unknown; text?: unknown } => !!value && typeof value === 'object')
            .map((value, index) => ({
              id: typeof value.id === 'string' ? value.id : `A${index + 1}`,
              text: typeof value.text === 'string' ? value.text : '',
            }))
        : [],
      quality: Array.isArray(record.quality) ? record.quality.filter((value): value is string => typeof value === 'string') : [],
      dependsOn: Array.isArray(record.dependsOn) ? record.dependsOn.filter((value): value is string => typeof value === 'string') : [],
      kind: (record.kind as Subtask['kind']) ?? 'mixed',
      readOnly: record.readOnly === true,
      nonce: typeof record.nonce === 'string' ? record.nonce : '',
      workload: (record.workload as Subtask['workload']) ?? 'medium',
    })
  }
  const recordsRaw = (body.records && typeof body.records === 'object' ? body.records : {}) as Record<string, unknown>
  const records: Record<string, SubtaskRecord> = {}
  for (const subtask of subtasks) {
    const rawRecord = (recordsRaw[subtask.id] && typeof recordsRaw[subtask.id] === 'object' ? recordsRaw[subtask.id] : {}) as Record<string, unknown>
    const base = createRecord(subtask.id)
    records[subtask.id] = {
      ...base,
      ...(typeof rawRecord.state === 'string' ? { state: rawRecord.state as SubtaskState } : {}),
      ...(typeof rawRecord.attempts === 'number' ? { attempts: Math.max(0, Math.floor(rawRecord.attempts)) } : {}),
      ...(typeof rawRecord.repairs === 'number' ? { repairs: Math.max(0, Math.floor(rawRecord.repairs)) } : {}),
      ...(typeof rawRecord.childId === 'string' || rawRecord.childId === null ? { childId: (rawRecord.childId as string | null) ?? null } : {}),
      ...(typeof rawRecord.startedAt === 'number' || rawRecord.startedAt === null ? { startedAt: (rawRecord.startedAt as number | null) ?? null } : {}),
      ...(typeof rawRecord.finishedAt === 'number' || rawRecord.finishedAt === null ? { finishedAt: (rawRecord.finishedAt as number | null) ?? null } : {}),
      ...(rawRecord.report && typeof rawRecord.report === 'object' ? { report: rawRecord.report as SubtaskRecord['report'] } : {}),
      ...(rawRecord.verify && typeof rawRecord.verify === 'object' ? { verify: rawRecord.verify as SubtaskRecord['verify'] } : {}),
      ...(rawRecord.judge && typeof rawRecord.judge === 'object' ? { judge: rawRecord.judge as SubtaskRecord['judge'] } : {}),
      ...(rawRecord.failure && typeof rawRecord.failure === 'object' ? { failure: rawRecord.failure as SubtaskRecord['failure'] } : {}),
      ...(typeof rawRecord.evidenceText === 'string' ? { evidenceText: rawRecord.evidenceText } : {}),
    }
  }
  const plan: Plan = {
    schemaVersion: SCHEMA_VERSION,
    planId,
    sessionId: typeof body.sessionId === 'string' ? body.sessionId : null,
    sourceMessageId: typeof body.sourceMessageId === 'string' ? body.sourceMessageId : null,
    fingerprint: typeof body.fingerprint === 'string' ? body.fingerprint : stableId(String(body.task ?? ''), 32),
    cwd: typeof body.cwd === 'string' ? body.cwd : null,
    task: typeof body.task === 'string' ? body.task : '',
    taskSummary: typeof body.taskSummary === 'string' ? body.taskSummary : String(body.intent ?? ''),
    intent: typeof body.intent === 'string' ? body.intent : '',
    createdAt: typeof body.createdAt === 'number' ? body.createdAt : Date.now(),
    updatedAt: typeof body.updatedAt === 'number' ? body.updatedAt : Date.now(),
    state: (body.state as PlanState) ?? 'draft',
    subtasks,
    records,
    budget: baseBudget(body.budget, subtasks.length),
    usage: baseUsage(body.usage),
    triage: (body.triage as TriageResult) ?? { kind: 'unknown', confidence: 0, reason: '读档补齐', source: 'fallback' },
    notes: Array.isArray(body.notes) ? body.notes.filter((value): value is string => typeof value === 'string').slice(-40) : [],
    pendingQuestions: Array.isArray(body.pendingQuestions)
      ? body.pendingQuestions.filter((value): value is string => typeof value === 'string')
      : [],
    degradation: typeof body.degradation === 'string' ? body.degradation : null,
  }
  const titleCount = plan.subtasks.length
  if (titleCount === 0) return fail(failure('STORE_CORRUPT', '计划没有可执行的子任务'))
  return ok(plan)
}

/** v9 → v10：只读升级，填默认值；不执行、不改写原文件 */
function upgradeV9(body: Record<string, unknown>): Result<Plan, Failure> {
  const upgraded: Record<string, unknown> = {
    ...body,
    schemaVersion: SCHEMA_VERSION,
    sourceMessageId: null,
    fingerprint: stableId(String(body.task ?? ''), 32),
    taskSummary: typeof body.intent === 'string' ? body.intent : '',
    degradation: '9.0.0 旧计划，仅只读展示',
    subtasks: Array.isArray(body.subtasks)
      ? body.subtasks.map((item) => {
          const record = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>
          return { ...record, nonce: '', workload: 'medium' }
        })
      : [],
  }
  return validateV10(upgraded)
}