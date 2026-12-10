// 依赖图（9.1.0 第四次全量重写）：子任务之间"谁先谁后"的唯一算法来源。
//
// 三条与旧实现不同的硬规矩（一条都不许松）：
//   1. 依赖只认 `done`。pending/ready/waiting/running/blocked/skipped 都不放行。
//   2. 上游失败时，下游标 `waiting`（在等上游，不是自己的错），绝不标 `blocked`。
//      blocked 只留给"自己失败、需要返修或人工处理"的分支，界面与恢复逻辑才分得清。
//   3. 上游恢复后，等待它的下游由调度器（或 plan.refreshReady）放回 pending，自动继续。

import { failure } from '../core/errors.js'
import type { Failure } from '../core/errors.js'
import { fail, ok } from '../core/result.js'
import type { Result } from '../core/result.js'
import type { Plan, Subtask, SubtaskRecord } from '../core/types.js'
import { markWaiting } from './state.js'

export interface GraphProblem {
  code: 'UNKNOWN_DEPENDENCY' | 'SELF_DEPENDENCY' | 'CYCLE' | 'DUPLICATE_ID'
  subtaskId: string
  message: string
}

/** 重复 id：每个重复项各报一次（第一个出现的算合法） */
function findDuplicates(subtasks: readonly Subtask[]): GraphProblem[] {
  const problems: GraphProblem[] = []
  const seen = new Set<string>()
  for (const subtask of subtasks) {
    if (seen.has(subtask.id)) {
      problems.push({ code: 'DUPLICATE_ID', subtaskId: subtask.id, message: `子任务 id 重复：${subtask.id}` })
    }
    seen.add(subtask.id)
  }
  return problems
}

/** 自依赖与指向不存在节点的依赖：同一个子任务里重复写同一依赖只报一次 */
function findBadReferences(subtasks: readonly Subtask[]): GraphProblem[] {
  const problems: GraphProblem[] = []
  const known = new Set(subtasks.map((item) => item.id))
  for (const subtask of subtasks) {
    const visited = new Set<string>()
    for (const dependency of subtask.dependsOn) {
      if (dependency === subtask.id) {
        problems.push({ code: 'SELF_DEPENDENCY', subtaskId: subtask.id, message: '子任务不能依赖自己' })
        continue
      }
      if (visited.has(dependency)) continue
      visited.add(dependency)
      if (!known.has(dependency)) {
        problems.push({
          code: 'UNKNOWN_DEPENDENCY',
          subtaskId: subtask.id,
          message: `依赖了不存在的子任务 ${dependency}`,
        })
      }
    }
  }
  return problems
}

/** 静态校验依赖图：重复 id、自依赖、未知依赖、成环。空数组 = 图合法 */
export function validateDependencies(subtasks: readonly Subtask[]): GraphProblem[] {
  const problems = [...findDuplicates(subtasks), ...findBadReferences(subtasks)]
  // 结构性问题已经存在时不再报环：先让调用方修最直接的那一条，避免一次报一堆互相掩盖
  if (problems.length === 0 && detectsCycle(subtasks)) {
    problems.push({ code: 'CYCLE', subtaskId: subtasks[0]?.id ?? 'T1', message: '依赖关系成环，永远无法开始' })
  }
  return problems
}

/** 三色标记找环：1=访问中，2=已完成；回到"访问中"的节点即成环 */
export function detectsCycle(subtasks: readonly Subtask[]): boolean {
  const byId = new Map(subtasks.map((item) => [item.id, item]))
  const color = new Map<string, 0 | 1 | 2>()
  const visit = (id: string): boolean => {
    const current = color.get(id) ?? 0
    if (current === 1) return true
    if (current === 2) return false
    color.set(id, 1)
    const node = byId.get(id)
    for (const dependency of node?.dependsOn ?? []) {
      if (byId.has(dependency) && visit(dependency)) return true
    }
    color.set(id, 2)
    return false
  }
  return subtasks.some((item) => visit(item.id))
}

/** T 序号：用于同层稳定排序；其它命名排在后面 */
function numericId(id: string): number {
  const match = /^T(\d+)$/.exec(id)
  return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER
}

/** 拓扑序：同层按 T 序号升序，保证展示与调度稳定 */
export function topologicalOrder(subtasks: readonly Subtask[]): Result<string[], Failure> {
  const problems = validateDependencies(subtasks)
  if (problems.length > 0) {
    return fail(failure('DECOMPOSE_NOT_ATOMIC', problems.map((item) => item.message).join('；')))
  }
  const remaining = new Map(subtasks.map((item) => [item.id, new Set(item.dependsOn)]))
  const order: string[] = []
  while (remaining.size > 0) {
    const ready = [...remaining.entries()]
      .filter(([, deps]) => deps.size === 0)
      .map(([id]) => id)
      .sort((left, right) => numericId(left) - numericId(right) || left.localeCompare(right))
    // 校验过无环，这里理论上不会为空；万一为空也如实失败，不返回半个顺序
    if (ready.length === 0) return fail(failure('DECOMPOSE_NOT_ATOMIC', '依赖关系成环，无法排序'))
    for (const id of ready) {
      order.push(id)
      remaining.delete(id)
      for (const [, deps] of remaining) deps.delete(id)
    }
  }
  return ok(order)
}

/** 可以立刻执行：pending/ready 且所有前置都是 done。waiting 不算就绪（在等上游） */
export function readySubtasks(
  subtasks: readonly Subtask[],
  records: Readonly<Record<string, SubtaskRecord>>,
): Subtask[] {
  return subtasks.filter((subtask) => {
    const record = records[subtask.id]
    if (!record) return false
    if (record.state !== 'pending' && record.state !== 'ready') return false
    return subtask.dependsOn.every((dependency) => records[dependency]?.state === 'done')
  })
}

/** 上游没完成时，告诉调用方到底在等谁（暂停原因与看板展示都用它） */
export function pendingDependencies(
  subtask: Subtask,
  records: Readonly<Record<string, SubtaskRecord>>,
): string[] {
  return subtask.dependsOn.filter((dependency) => records[dependency]?.state !== 'done')
}

/** 失败传播的计算：某个子任务的下游（传递闭包），不含自己 */
export function downstreamOf(subtasks: readonly Subtask[], rootId: string): string[] {
  const found = new Set<string>()
  const queue: string[] = [rootId]
  while (queue.length > 0) {
    const current = queue.shift()
    if (current === undefined) break
    for (const subtask of subtasks) {
      if (!subtask.dependsOn.includes(current) || found.has(subtask.id)) continue
      found.add(subtask.id)
      queue.push(subtask.id)
    }
  }
  return [...found]
}

/**
 * 上游失败 → 下游"等待"（不是 blocked）。
 * 只动 pending/ready/waiting：running/judging 的不打断，done/skipped/blocked 的不覆盖。
 * 返回被标记为 waiting 的子任务 id，便于调度器写备注与界面展示。
 */
export function markWaitingDownstream(plan: Plan, rootId: string, reason: string): string[] {
  const text = reason.trim() || `上游 ${rootId} 未完成，正在等待`
  const waiting: string[] = []
  for (const id of downstreamOf(plan.subtasks, rootId)) {
    const record = plan.records[id]
    if (!record) continue
    if (record.state !== 'pending' && record.state !== 'ready' && record.state !== 'waiting') continue
    markWaiting(plan, id, text)
    if (plan.records[id]?.state === 'waiting') waiting.push(id)
  }
  return waiting
}

/**
 * 9.0.0 的历史名称。语义已按 9.1.0 契约改成"等待上游"（不再标 blocked），
 * 保留它是为了让还没改到新名字的调用点也走同一条正确路径。
 * 新代码请直接用 `markWaitingDownstream(plan, rootId, reason)`。
 */
export function blockDownstream(plan: Plan, rootId: string, reason: string): string[]
export function blockDownstream(
  subtasks: readonly Subtask[],
  records: Record<string, SubtaskRecord>,
  rootId: string,
  reason: string,
): string[]
export function blockDownstream(
  first: Plan | readonly Subtask[],
  second: string | Record<string, SubtaskRecord>,
  third: string,
  fourth?: string,
): string[] {
  if ('planId' in first) return markWaitingDownstream(first, second as string, third)
  // 旧签名：没有 plan 对象，只能就地把下游记录改成 waiting（与 markWaiting 同一条迁移规则：
  // 只有 pending/ready/waiting 可以进入 waiting，其余保持原状）
  const records = second as Record<string, SubtaskRecord>
  const text = (fourth ?? `上游 ${third} 未完成，正在等待`).trim() || `上游 ${third} 未完成，正在等待`
  const waiting: string[] = []
  for (const id of downstreamOf(first, third)) {
    const record = records[id]
    if (!record) continue
    if (record.state !== 'pending' && record.state !== 'ready' && record.state !== 'waiting') continue
    record.state = 'waiting'
    // 等待不是自己的错：用独立失败码，界面/日志不再显示成"卡住了"
    record.failure = failure('SUBTASK_WAITING', text)
    waiting.push(id)
  }
  return waiting
}
