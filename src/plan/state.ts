// 状态机（9.1.0 新增）。
//
// 为什么单独一个文件：9.0.0 的 setPlanState/setSubtaskState 只做"赋值 + 打时间戳"，
// 任意状态可以覆盖任意状态——用户在会话里按了"暂停"，后台调度器收尾时又把它写成
// "blocked"；已经取消的计划还能被写成 running。这类缺陷极难发现，所以这里把
// "允许怎么走"写成一张显式的迁移表，非法迁移一律拒绝并留痕，绝不静默改状态。

import { failure } from '../core/errors.js'
import type { Failure } from '../core/errors.js'
import { fail, ok } from '../core/result.js'
import type { Result } from '../core/result.js'
import type { Plan, PlanState, SubtaskRecord, SubtaskState } from '../core/types.js'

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

export const SUBTASK_TRANSITIONS: Readonly<Record<SubtaskState, readonly SubtaskState[]>> = {
  pending: ['ready', 'blocked', 'skipped'],
  ready: ['running', 'blocked', 'skipped'],
  running: ['judging', 'blocked', 'skipped'],
  judging: ['done', 'repairing', 'blocked', 'skipped'],
  repairing: ['running', 'judging', 'blocked', 'skipped'],
  done: [],
  blocked: ['pending', 'ready', 'running', 'done', 'skipped'],
  skipped: ['pending', 'ready'],
}

export function canTransitionPlan(from: PlanState, to: PlanState): boolean {
  return PLAN_TRANSITIONS[from].includes(to)
}

export function canTransitionSubtask(from: SubtaskState, to: SubtaskState): boolean {
  return SUBTASK_TRANSITIONS[from].includes(to)
}

export function isTerminalPlanState(state: PlanState): boolean {
  return state === 'done' || state === 'cancelled'
}

export function isTerminalSubtaskState(state: SubtaskState): boolean {
  return state === 'done' || state === 'blocked' || state === 'skipped'
}

/** 只有 done 算"完成"；skipped/blocked 一律不算（9.0.0 把 skipped 当完成 → 假 done） */
export function countsAsComplete(state: SubtaskState): boolean {
  return state === 'done'
}

/** 计划状态迁移：非法则返回失败，且不改动任何字段 */
export function setPlanState(plan: Plan, to: PlanState, note?: string): Result<PlanState, Failure> {
  const from = plan.state
  if (from === to) return ok(to)
  if (!canTransitionPlan(from, to)) {
    return fail(
      failure('PLAN_STATE_INVALID', `非法状态迁移 ${from} → ${to}（计划 ${plan.planId}）`, {
        detail: { planId: plan.planId, from, to },
      }),
    )
  }
  plan.state = to
  plan.updatedAt = Date.now()
  if (note) pushNote(plan, note)
  return ok(to)
}

export interface SubtaskPatch {
  startedAt?: number | null
  finishedAt?: number | null
  childId?: string | null
  attempts?: number
  repairs?: number
}

/** 子任务状态迁移：非法则返回失败，且不改动任何字段 */
export function setSubtaskState(
  plan: Plan,
  subtaskId: string,
  to: SubtaskState,
  patch: SubtaskPatch = {},
): Result<SubtaskRecord, Failure> {
  const record = plan.records[subtaskId]
  if (!record) {
    return fail(failure('PLAN_NOT_FOUND', `计划 ${plan.planId} 里没有子任务 ${subtaskId}`))
  }
  const from = record.state
  if (from === to) {
    applyPatch(record, patch)
    plan.updatedAt = Date.now()
    return ok(record)
  }
  if (!canTransitionSubtask(from, to)) {
    return fail(
      failure('PLAN_STATE_INVALID', `非法子任务状态迁移 ${subtaskId}: ${from} → ${to}`, {
        detail: { planId: plan.planId, subtaskId, from, to },
      }),
    )
  }
  record.state = to
  applyPatch(record, patch)
  plan.updatedAt = Date.now()
  return ok(record)
}

/** 恢复执行时把"被跳过 / 卡住"的复位成 pending：只有用户明确 resume 才会走到这里 */
export function resetRetryableSubtasks(plan: Plan): number {
  let reset = 0
  for (const subtask of plan.subtasks) {
    const record = plan.records[subtask.id]
    if (!record) continue
    if (record.state !== 'skipped' && record.state !== 'blocked') continue
    record.state = 'pending'
    record.finishedAt = null
    record.failure = null
    reset += 1
  }
  if (reset > 0) plan.updatedAt = Date.now()
  return reset
}

/** 恢复执行时把"被跳过"的复位成 pending：这是唯一允许 skipped 回退的入口 */
export function resetSkippedSubtasks(plan: Plan): number {
  let reset = 0
  for (const subtask of plan.subtasks) {
    const record = plan.records[subtask.id]
    if (!record || record.state !== 'skipped') continue
    record.state = 'pending'
    record.finishedAt = null
    record.failure = null
    reset += 1
  }
  if (reset > 0) plan.updatedAt = Date.now()
  return reset
}

/** 计划是否可以"最终判定为 done"：必须每个子任务都 done，且不允许 skipped 充数 */
export function canFinalizePlan(plan: Plan): boolean {
  if (plan.subtasks.length === 0) return false
  return plan.subtasks.every((subtask) => plan.records[subtask.id]?.state === 'done')
}

function applyPatch(record: SubtaskRecord, patch: SubtaskPatch): void {
  if ('startedAt' in patch) record.startedAt = patch.startedAt ?? null
  if ('finishedAt' in patch) record.finishedAt = patch.finishedAt ?? null
  if ('childId' in patch) record.childId = patch.childId ?? null
  if ('attempts' in patch && typeof patch.attempts === 'number') record.attempts = patch.attempts
  if ('repairs' in patch && typeof patch.repairs === 'number') record.repairs = patch.repairs
}

/** 备注最多保留 40 条，超出丢最旧的；绝不无限增长 */
export function pushNote(plan: Plan, note: string): void {
  const text = note.trim()
  if (!text) return
  plan.notes.push(text)
  if (plan.notes.length > 40) plan.notes.splice(0, plan.notes.length - 40)
}