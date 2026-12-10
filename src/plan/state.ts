// 状态机（9.1.0 第六次全量重写）。
// 迁移表是唯一裁判：表里没有的迁移一律拒绝，且拒绝时不许改动任何字段。
// 三个易混口径在这里钉死：
//   1) waiting = 上游失败、自己在等，不是自己的错；上游恢复自动放回 pending；
//   2) blocked 只代表自身失败，但允许"旧证据重放核验通过"后直接 done；
//   3) 只有 done 算完成，skipped / blocked / waiting 都不算。
//
// 第六次重写新增：复位时把"失败分型/补救动作"随失败一起清空。
// 否则界面会出现"失败原因还挂着、计划却已重新排队"的自相矛盾状态。

import { failure } from '../core/errors.js'
import type { Failure } from '../core/errors.js'
import { fail, ok } from '../core/result.js'
import type { Result } from '../core/result.js'
import type { Plan, PlanState, SubtaskRecord, SubtaskState } from '../core/types.js'

/* ── 一、迁移表：表外迁移一律非法 ───────────────────────────────────── */

/** 计划状态迁移表 */
export const PLAN_TRANSITIONS: Readonly<Record<PlanState, readonly PlanState[]>> = {
  draft: ['awaiting-confirm', 'ready', 'cancelled'],
  'awaiting-confirm': ['ready', 'cancelled'],
  ready: ['running', 'cancelled'],
  running: ['paused', 'blocked', 'done', 'cancelled'],
  paused: ['running', 'ready', 'blocked', 'cancelled'],
  blocked: ['running', 'ready', 'cancelled'],
  done: [],
  cancelled: [],
}

/** 子任务状态迁移表 */
export const SUBTASK_TRANSITIONS: Readonly<Record<SubtaskState, readonly SubtaskState[]>> = {
  pending: ['ready', 'waiting', 'blocked', 'skipped'],
  ready: ['running', 'waiting', 'blocked', 'skipped'],
  // waiting 的恢复路径：上游恢复 → pending/ready；直接派活 → running
  waiting: ['pending', 'ready', 'running', 'blocked', 'skipped'],
  running: ['judging', 'blocked', 'skipped'],
  judging: ['done', 'repairing', 'blocked', 'skipped'],
  repairing: ['running', 'judging', 'blocked', 'skipped'],
  done: [],
  // blocked 可以经"旧证据重放核验"直接 done，也可以复位重试
  blocked: ['pending', 'ready', 'running', 'done', 'skipped'],
  skipped: ['pending', 'ready'],
}

/* ── 二、判定口径 ───────────────────────────────────────────────────── */

/** 计划终态：到了这里就没有下一步，只能留在原地 */
const TERMINAL_PLAN_STATES: ReadonlySet<PlanState> = new Set(['done', 'cancelled'])
/** 复位时视为"可重试"的子任务状态：用户明确要求重试才走这里 */
const RESETTABLE_SUBTASK_STATES: ReadonlySet<SubtaskState> = new Set(['skipped', 'blocked', 'waiting'])
/** 允许被标成 waiting 的来源状态：已经在跑/已经失败的不能倒回等待 */
const WAITING_FROM_STATES: ReadonlySet<SubtaskState> = new Set(['pending', 'ready', 'waiting'])
/** 计划备注上限：只保留最近这么多条，避免计划文件无限长大 */
const MAX_PLAN_NOTES = 40

/** 表驱动判定：表里有目标才允许 */
function allowedBy<S extends string>(table: Readonly<Record<S, readonly S[]>>, from: S, to: S): boolean {
  return table[from].includes(to)
}

export function canTransitionPlan(from: PlanState, to: PlanState): boolean {
  return allowedBy(PLAN_TRANSITIONS, from, to)
}

export function canTransitionSubtask(from: SubtaskState, to: SubtaskState): boolean {
  return allowedBy(SUBTASK_TRANSITIONS, from, to)
}

export function isTerminalPlanState(state: PlanState): boolean {
  return TERMINAL_PLAN_STATES.has(state)
}

/** 只有 done 算完成；waiting / blocked / skipped 一律不算 */
export function countsAsComplete(state: SubtaskState): boolean {
  return state === 'done'
}

/* ── 三、拒绝原因：带定位信息的失败对象 ─────────────────────────────── */

/** 计划迁移被拒时的失败对象：带计划号与起止状态，界面与日志都能定位 */
function invalidPlanTransition(plan: Plan, from: PlanState, to: PlanState): Failure {
  return failure('PLAN_STATE_INVALID', `非法状态迁移 ${from} → ${to}（计划 ${plan.planId}）`, {
    detail: { planId: plan.planId, from, to },
  })
}

/** 子任务迁移被拒时的失败对象：带计划号、子任务号与起止状态 */
function invalidSubtaskTransition(plan: Plan, subtaskId: string, from: SubtaskState, to: SubtaskState): Failure {
  return failure('PLAN_STATE_INVALID', `非法子任务状态迁移 ${subtaskId}: ${from} → ${to}`, {
    detail: { planId: plan.planId, subtaskId, from, to },
  })
}

/* ── 四、写入口 ─────────────────────────────────────────────────────── */

/**
 * 设置计划状态：
 * - 目标与当前相同：直接成功，不刷新 updatedAt、不写备注；
 * - 表里没有：返回失败且一个字段都不改；
 * - 合法：改状态、刷新 updatedAt、按需追加备注。
 */
export function setPlanState(plan: Plan, to: PlanState, note?: string): Result<PlanState, Failure> {
  const from = plan.state
  if (from === to) return ok(to)
  if (!canTransitionPlan(from, to)) return fail(invalidPlanTransition(plan, from, to))
  plan.state = to
  plan.updatedAt = Date.now()
  if (note) pushNote(plan, note)
  return ok(to)
}

/** 子任务状态补丁：只写显式给出的字段；null 表示"清空" */
export interface SubtaskPatch {
  startedAt?: number | null
  finishedAt?: number | null
  childId?: string | null
  attempts?: number
  repairs?: number
}

/**
 * 设置子任务状态：
 * - 目标与当前相同：仍应用补丁并刷新 updatedAt（例如 running 时续写子代理 id）；
 * - 表里没有：返回失败且一个字段都不改；
 * - 合法：改状态、应用补丁、刷新 updatedAt。
 */
export function setSubtaskState(
  plan: Plan,
  subtaskId: string,
  to: SubtaskState,
  patch: SubtaskPatch = {},
): Result<SubtaskRecord, Failure> {
  const record = plan.records[subtaskId]
  if (!record) return fail(failure('PLAN_NOT_FOUND', `计划 ${plan.planId} 里没有子任务 ${subtaskId}`))

  const from = record.state
  if (from !== to) {
    if (!canTransitionSubtask(from, to)) return fail(invalidSubtaskTransition(plan, subtaskId, from, to))
    record.state = to
  }

  applyPatch(record, patch)
  plan.updatedAt = Date.now()
  return ok(record)
}

/**
 * 恢复时复位：skipped、blocked、waiting 都回到 pending（用户明确要求重试）。
 * 旧证据重放由调度器在复位之前完成，已通过的直接 done，不会被这里重置。
 * 失败记录与失败分型一并清空：它们描述的是"上一次为什么没成"，复位后已不再适用。
 */
export function resetRetryableSubtasks(plan: Plan): number {
  let resetCount = 0
  for (const subtask of plan.subtasks) {
    const record = plan.records[subtask.id]
    if (!record) continue
    if (!RESETTABLE_SUBTASK_STATES.has(record.state)) continue
    record.state = 'pending'
    record.finishedAt = null
    record.failure = null
    delete record.failureClass
    delete record.remedy
    resetCount += 1
  }
  if (resetCount > 0) plan.updatedAt = Date.now()
  return resetCount
}

/** 兼容旧名：语义与 resetRetryableSubtasks 完全一致（历史上只复位 skipped） */
export const resetSkippedSubtasks = resetRetryableSubtasks

/** 上游失败时把自己标成"等待"（不是自己的错）；上游恢复后由复位放回 pending */
export function markWaiting(plan: Plan, subtaskId: string, reason: string): void {
  const record = plan.records[subtaskId]
  if (!record) return
  if (!WAITING_FROM_STATES.has(record.state)) return
  record.state = 'waiting'
  record.failure = failure('SUBTASK_BLOCKED', reason)
  plan.updatedAt = Date.now()
}

/** 计划可最终判 done 的唯一口径：至少一个子任务，且每个子任务都 done */
export function canFinalizePlan(plan: Plan): boolean {
  if (plan.subtasks.length === 0) return false
  return plan.subtasks.every((subtask) => plan.records[subtask.id]?.state === 'done')
}

/** 追加备注：去掉首尾空白；只保留最近 40 条，避免计划文件无限长大 */
export function pushNote(plan: Plan, note: string): void {
  const text = note.trim()
  if (!text) return
  plan.notes.push(text)
  if (plan.notes.length > MAX_PLAN_NOTES) plan.notes.splice(0, plan.notes.length - MAX_PLAN_NOTES)
}

/* ── 五、补丁应用 ───────────────────────────────────────────────────── */

/** 应用补丁：用 in 判断"是否提供"，null 与 undefined 都归为清空 */
function applyPatch(record: SubtaskRecord, patch: SubtaskPatch): void {
  if ('startedAt' in patch) record.startedAt = patch.startedAt ?? null
  if ('finishedAt' in patch) record.finishedAt = patch.finishedAt ?? null
  if ('childId' in patch) record.childId = patch.childId ?? null
  if ('attempts' in patch && typeof patch.attempts === 'number') record.attempts = patch.attempts
  if ('repairs' in patch && typeof patch.repairs === 'number') record.repairs = patch.repairs
}
