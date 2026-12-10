// 计划模型：创建、状态推进、摘要、序列化。
// 原则：计划是"唯一事实来源"——所有状态变化都经过这里，界面与工具读同一份数据。

import { failure } from '../core/errors.js'
import type { Failure } from '../core/errors.js'
import { newPlanId } from '../core/ids.js'
import { fail, ok } from '../core/result.js'
import type { Result } from '../core/result.js'
import { SCHEMA_VERSION } from '../core/types.js'
import type {
  Plan,
  PlanBudget,
  PlanFile,
  PlanState,
  Subtask,
  SubtaskRecord,
  SubtaskState,
  TriageResult,
} from '../core/types.js'
import { readySubtasks } from './graph.js'
import { shortenPaths } from './decompose.js'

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
    inputTokens: 0,
    outputTokens: 0,
  }
}

export interface CreatePlanInput {
  task: string
  intent: string
  subtasks: readonly Subtask[]
  triage: TriageResult
  sessionId?: string | null
  cwd?: string | null
  pendingQuestions?: string[]
  budget?: Partial<PlanBudget>
  now?: number
  planId?: string
}

export function createPlan(input: CreatePlanInput): Plan {
  const now = input.now ?? Date.now()
  const subtasks = [...input.subtasks]
  const records: Record<string, SubtaskRecord> = {}
  for (const subtask of subtasks) records[subtask.id] = createRecord(subtask.id)
  const budget = { ...defaultBudget(subtasks.length), ...(input.budget ?? {}) }
  const plan: Plan = {
    schemaVersion: SCHEMA_VERSION,
    planId: input.planId ?? newPlanId(now),
    sessionId: input.sessionId ?? null,
    cwd: input.cwd ?? null,
    task: input.task,
    intent: input.intent,
    createdAt: now,
    updatedAt: now,
    state: 'draft',
    subtasks,
    records,
    budget,
    usage: { requests: 0, inputTokens: 0, outputTokens: 0 },
    triage: input.triage,
    notes: [],
    pendingQuestions: [...(input.pendingQuestions ?? [])],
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

export interface RecordPatch {
  childId?: string | null
  startedAt?: number | null
  finishedAt?: number | null
  attempts?: number
  repairs?: number
  failure?: SubtaskRecord['failure']
  report?: SubtaskRecord['report']
  verify?: SubtaskRecord['verify']
  judge?: SubtaskRecord['judge']
  inputTokens?: number
  outputTokens?: number
}

export function setSubtaskState(plan: Plan, subtaskId: string, state: SubtaskState, patch: RecordPatch = {}): SubtaskRecord | null {
  const record = plan.records[subtaskId]
  if (!record) return null
  record.state = state
  if (patch.childId !== undefined) record.childId = patch.childId
  if (patch.startedAt !== undefined) record.startedAt = patch.startedAt
  if (patch.finishedAt !== undefined) record.finishedAt = patch.finishedAt
  if (patch.attempts !== undefined) record.attempts = patch.attempts
  if (patch.repairs !== undefined) record.repairs = patch.repairs
  if (patch.failure !== undefined) record.failure = patch.failure
  if (patch.report !== undefined) record.report = patch.report
  if (patch.verify !== undefined) record.verify = patch.verify
  if (patch.judge !== undefined) record.judge = patch.judge
  if (patch.inputTokens !== undefined) record.inputTokens = patch.inputTokens
  if (patch.outputTokens !== undefined) record.outputTokens = patch.outputTokens
  plan.updatedAt = Date.now()
  refreshReady(plan)
  return record
}

export function setPlanState(plan: Plan, state: PlanState): void {
  plan.state = state
  plan.updatedAt = Date.now()
}

export function addNote(plan: Plan, note: string): void {
  const text = note.trim()
  if (!text) return
  plan.notes.push(text.slice(0, 300))
  if (plan.notes.length > 40) plan.notes.splice(0, plan.notes.length - 40)
  plan.updatedAt = Date.now()
}

export interface Progress {
  done: number
  total: number
  running: number
  ready: number
  blocked: number
  percent: number
}

export function planProgress(plan: Plan): Progress {
  let done = 0
  let running = 0
  let ready = 0
  let blocked = 0
  for (const subtask of plan.subtasks) {
    const record = plan.records[subtask.id]
    if (!record) continue
    if (record.state === 'done') done += 1
    else if (record.state === 'running' || record.state === 'judging' || record.state === 'repairing') running += 1
    else if (record.state === 'ready') ready += 1
    else if (record.state === 'blocked') blocked += 1
  }
  const total = plan.subtasks.length
  return { done, total, running, ready, blocked, percent: total > 0 ? Math.floor((done / total) * 100) : 0 }
}

export function isFinished(plan: Plan): boolean {
  return plan.subtasks.every((subtask) => {
    const record = plan.records[subtask.id]
    return record?.state === 'done' || record?.state === 'blocked' || record?.state === 'skipped'
  })
}

export function hasBlocked(plan: Plan): boolean {
  return plan.subtasks.some((subtask) => plan.records[subtask.id]?.state === 'blocked')
}

/** 给模型看的计划摘要：有界（≤600 字符），只保留决策所需的信息 */
export function summarizePlan(plan: Plan, options: { limit?: number } = {}): string {
  const progress = planProgress(plan)
  const lines: string[] = [
    `计划 ${plan.planId}｜状态 ${plan.state}｜进度 ${progress.done}/${progress.total}（${progress.percent}%）`,
    `任务：${shortenPaths(plan.intent || plan.task).slice(0, 60)}`,
    `用量：请求 ${plan.usage.requests} 次｜输入 ${plan.usage.inputTokens} tokens｜输出 ${plan.usage.outputTokens} tokens｜上限 ${plan.budget.maxTokens}`,
  ]
  const limit = Math.max(1, options.limit ?? 12)
  for (const subtask of plan.subtasks.slice(0, limit)) {
    const record = plan.records[subtask.id]
    const state = record?.state ?? 'pending'
    const waitFor = subtask.dependsOn.length > 0 ? `（等 ${subtask.dependsOn.join('、')}）` : ''
    const reason = record?.failure?.publicMessage ?? record?.judge?.gaps?.[0] ?? ''
    const tail = reason ? `｜${reason.slice(0, 60)}` : ''
    lines.push(`${subtask.id} ${subtask.title}｜${state}${waitFor}${tail}`)
  }
  if (plan.subtasks.length > limit) lines.push(`……另有 ${plan.subtasks.length - limit} 个子任务未列出`)
  return lines.join('\n')
}

export function planToFile(plan: Plan): PlanFile {
  return { schemaVersion: SCHEMA_VERSION, plan }
}

function readState(value: unknown): PlanState {
  const text = String(value ?? '').trim()
  const allowed: PlanState[] = ['draft', 'running', 'paused', 'blocked', 'done', 'cancelled']
  return (allowed as string[]).includes(text) ? (text as PlanState) : 'paused'
}

function readSubtaskState(value: unknown): SubtaskState {
  const text = String(value ?? '').trim()
  const allowed: SubtaskState[] = ['pending', 'ready', 'running', 'judging', 'repairing', 'done', 'blocked', 'skipped']
  return (allowed as string[]).includes(text) ? (text as SubtaskState) : 'pending'
}

/** 读档：缺字段就补默认值；结构性损坏才报错（不因小瑕疵丢整份计划） */
export function planFromFile(raw: unknown): Result<Plan, Failure> {
  if (!raw || typeof raw !== 'object') return fail(failure('STORE_CORRUPT', '计划文件不是对象'))
  const file = raw as Partial<PlanFile> & { plan?: unknown }
  const candidate = (file.plan ?? raw) as Record<string, unknown>
  if (Number(candidate.schemaVersion ?? file.schemaVersion) !== SCHEMA_VERSION) {
    return fail(failure('STORE_CORRUPT', `计划文件版本不是 ${SCHEMA_VERSION}`))
  }
  const planId = String(candidate.planId ?? '').trim()
  const subtasksRaw = Array.isArray(candidate.subtasks) ? candidate.subtasks : null
  if (!planId || !subtasksRaw || subtasksRaw.length === 0) return fail(failure('STORE_CORRUPT', '计划缺少 planId 或子任务'))

  const subtasks = subtasksRaw.filter((item): item is Subtask => Boolean(item && typeof item === 'object' && (item as Subtask).id))
  const recordsRaw = candidate.records && typeof candidate.records === 'object' ? (candidate.records as Record<string, SubtaskRecord>) : {}
  const records: Record<string, SubtaskRecord> = {}
  for (const subtask of subtasks) {
    const existing = recordsRaw[subtask.id]
    records[subtask.id] = existing ? { ...createRecord(subtask.id), ...existing, state: readSubtaskState(existing.state) } : createRecord(subtask.id)
  }
  const plan: Plan = {
    schemaVersion: SCHEMA_VERSION,
    planId,
    sessionId: typeof candidate.sessionId === 'string' ? candidate.sessionId : null,
    cwd: typeof candidate.cwd === 'string' ? candidate.cwd : null,
    task: String(candidate.task ?? ''),
    intent: String(candidate.intent ?? ''),
    createdAt: Number(candidate.createdAt) || Date.now(),
    updatedAt: Number(candidate.updatedAt) || Date.now(),
    state: readState(candidate.state),
    subtasks,
    records,
    budget: {
      maxSubtasks: Number((candidate.budget as PlanBudget | undefined)?.maxSubtasks) || defaultBudget(subtasks.length).maxSubtasks,
      maxRequests: Number((candidate.budget as PlanBudget | undefined)?.maxRequests) || DEFAULT_BUDGET.maxRequests,
      maxTokens: Number((candidate.budget as PlanBudget | undefined)?.maxTokens) || DEFAULT_BUDGET.maxTokens,
      reserveTokens: Number((candidate.budget as PlanBudget | undefined)?.reserveTokens) || DEFAULT_BUDGET.reserveTokens,
    },
    usage: {
      requests: Number((candidate.usage as { requests?: number } | undefined)?.requests) || 0,
      inputTokens: Number((candidate.usage as { inputTokens?: number } | undefined)?.inputTokens) || 0,
      outputTokens: Number((candidate.usage as { outputTokens?: number } | undefined)?.outputTokens) || 0,
    },
    triage: (candidate.triage as TriageResult) ?? { kind: 'complex', confidence: 0.5, reason: '读档', source: 'explicit' },
    notes: Array.isArray(candidate.notes) ? candidate.notes.map((item) => String(item)).slice(-40) : [],
    pendingQuestions: Array.isArray(candidate.pendingQuestions)
      ? candidate.pendingQuestions.map((item) => String(item)).filter(Boolean).slice(0, 5)
      : [],
  }
  return ok(plan)
}
