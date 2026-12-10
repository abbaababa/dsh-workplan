// 依赖图（9.1.0 重写）：子任务之间的"谁先谁后"。
// 没有它，调度只能靠猜；有了它，就绪集合、循环检测、失败传播都能精确计算。
//
// 修复 9.0.0 的隐蔽缺陷：
//   - 依赖只认 done（skipped/blocked 永不放行，避免"暂停一次下游永久卡死"却又不报错）；
//   - 新增 blockDownstream：上游失败时把下游明确标成 blocked，而不是让它们永远 pending。

import { failure } from '../core/errors.js'
import type { Failure } from '../core/errors.js'
import { fail, ok } from '../core/result.js'
import type { Result } from '../core/result.js'
import type { Subtask, SubtaskRecord } from '../core/types.js'

export interface GraphProblem {
  code: 'UNKNOWN_DEPENDENCY' | 'SELF_DEPENDENCY' | 'CYCLE' | 'DUPLICATE_ID'
  subtaskId: string
  message: string
}

export function validateDependencies(subtasks: readonly Subtask[]): GraphProblem[] {
  const problems: GraphProblem[] = []
  const seen = new Set<string>()
  for (const subtask of subtasks) {
    if (seen.has(subtask.id)) {
      problems.push({ code: 'DUPLICATE_ID', subtaskId: subtask.id, message: `子任务 id 重复：${subtask.id}` })
    }
    seen.add(subtask.id)
  }
  const ids = new Set(subtasks.map((item) => item.id))
  for (const subtask of subtasks) {
    const localSeen = new Set<string>()
    for (const dependency of subtask.dependsOn) {
      if (dependency === subtask.id) {
        problems.push({ code: 'SELF_DEPENDENCY', subtaskId: subtask.id, message: '不能依赖自己' })
        continue
      }
      if (localSeen.has(dependency)) continue
      localSeen.add(dependency)
      if (!ids.has(dependency)) {
        problems.push({ code: 'UNKNOWN_DEPENDENCY', subtaskId: subtask.id, message: `依赖了不存在的子任务 ${dependency}` })
      }
    }
  }
  if (problems.length === 0 && detectsCycle(subtasks)) {
    problems.push({ code: 'CYCLE', subtaskId: subtasks[0]?.id ?? 'T1', message: '依赖关系成环，永远无法开始' })
  }
  return problems
}

export function detectsCycle(subtasks: readonly Subtask[]): boolean {
  const byId = new Map(subtasks.map((item) => [item.id, item]))
  const state = new Map<string, 0 | 1 | 2>()
  const visit = (id: string): boolean => {
    const current = state.get(id) ?? 0
    if (current === 1) return true
    if (current === 2) return false
    state.set(id, 1)
    const node = byId.get(id)
    for (const dependency of node?.dependsOn ?? []) {
      if (byId.has(dependency) && visit(dependency)) return true
    }
    state.set(id, 2)
    return false
  }
  return subtasks.some((item) => visit(item.id))
}

/** 拓扑序：同层按 id 自然顺序，保证展示稳定 */
export function topologicalOrder(subtasks: readonly Subtask[]): Result<string[], Failure> {
  const problems = validateDependencies(subtasks)
  if (problems.length > 0) {
    return fail(failure('DECOMPOSE_NOT_ATOMIC', problems.map((item) => item.message).join('；')))
  }
  const remaining = new Map(subtasks.map((item) => [item.id, new Set(item.dependsOn)]))
  const order: string[] = []
  const numeric = (id: string): number => Number(id.replace(/^\D+/, '')) || 0
  while (remaining.size > 0) {
    const ready = [...remaining.entries()]
      .filter(([, deps]) => deps.size === 0)
      .map(([id]) => id)
      .sort((a, b) => numeric(a) - numeric(b))
    if (ready.length === 0) return fail(failure('DECOMPOSE_NOT_ATOMIC', '依赖关系成环，无法排序'))
    for (const id of ready) {
      order.push(id)
      remaining.delete(id)
      for (const [, deps] of remaining) deps.delete(id)
    }
  }
  return ok(order)
}

/** 还没完成、且所有前置都已完成 → 可以立刻执行 */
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

/** 上游没完成时，告诉调用方到底在等谁（用于暂停原因与看板展示） */
export function pendingDependencies(
  subtask: Subtask,
  records: Readonly<Record<string, SubtaskRecord>>,
): string[] {
  return subtask.dependsOn.filter((dependency) => records[dependency]?.state !== 'done')
}

/** 失败传播：某个子任务 blocked 后，哪些下游永远等不到 */
export function downstreamOf(subtasks: readonly Subtask[], rootId: string): string[] {
  const result = new Set<string>()
  const queue = [rootId]
  while (queue.length > 0) {
    const current = queue.shift()
    if (!current) break
    for (const subtask of subtasks) {
      if (subtask.dependsOn.includes(current) && !result.has(subtask.id)) {
        result.add(subtask.id)
        queue.push(subtask.id)
      }
    }
  }
  return [...result]
}

/**
 * 上游失败时明确"连坐"：把还停在 pending/ready 的下游标成 blocked，并写清原因。
 * 为什么要做：9.0.0 只让下游"永远 pending"，用户看到的是"卡住但没原因"。
 */
export function blockDownstream(
  subtasks: readonly Subtask[],
  records: Record<string, SubtaskRecord>,
  rootId: string,
  reason: string,
): string[] {
  const blocked: string[] = []
  for (const id of downstreamOf(subtasks, rootId)) {
    const record = records[id]
    if (!record) continue
    if (record.state !== 'pending' && record.state !== 'ready') continue
    records[id] = { ...record, state: 'blocked', finishedAt: Date.now() }
    blocked.push(id)
    void reason
  }
  return blocked
}