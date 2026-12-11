// 子任务依赖图（兼容层源码重写）：先后顺序的唯一算法来源。
//
// 三条硬约束，任何一条都不放松：
//   1. 依赖只认 done。pending/ready/waiting/running/blocked/skipped 都不算完成。
//   2. 上游失败时下游标 waiting（在等上游，不是自己的错），绝不标 blocked；
//      blocked 只表示"自己失败、需要返修或人工处理"，界面与恢复逻辑才分得清。
//   3. 上游恢复后，等待它的下游由调度器（或 plan.refreshReady）放回 pending 自动继续。
//
// 对外只暴露"问图"的函数：校验、拓扑序、就绪集合、下游闭包、失败传播。
// 所有函数都不改入参，唯一的写操作在 markWaitingDownstream（经状态机写记录）。

import { failure } from '../core/errors.js'
import type { Failure } from '../core/errors.js'
import { fail, ok } from '../core/result.js'
import type { Result } from '../core/result.js'
import type { Plan, Subtask, SubtaskRecord } from '../core/types.js'
import { markWaiting } from './state.js'

/** 图问题：结构性问题（重复/自依赖/未知依赖）与成环分开上报 */
export interface GraphProblem {
  code: 'UNKNOWN_DEPENDENCY' | 'SELF_DEPENDENCY' | 'CYCLE' | 'DUPLICATE_ID'
  subtaskId: string
  message: string
}

/** 重复 id：每个重复出现的子任务各报一次（第一次出现算合法） */
function findDuplicates(subtasks: readonly Subtask[]): GraphProblem[] {
  const problems: GraphProblem[] = []
  const known = new Set<string>()
  for (const subtask of subtasks) {
    if (known.has(subtask.id)) {
      problems.push({ code: 'DUPLICATE_ID', subtaskId: subtask.id, message: `子任务 id 重复：${subtask.id}` })
    }
    known.add(subtask.id)
  }
  return problems
}

/** 自依赖与指向不存在节点的依赖；同一子任务重复写同一未知依赖只报一次 */
function findBrokenReferences(subtasks: readonly Subtask[]): GraphProblem[] {
  const problems: GraphProblem[] = []
  const allIds = new Set(subtasks.map((item) => item.id))
  for (const subtask of subtasks) {
    const reported = new Set<string>()
    for (const dependency of subtask.dependsOn) {
      if (dependency === subtask.id) {
        problems.push({ code: 'SELF_DEPENDENCY', subtaskId: subtask.id, message: '子任务不能依赖自己' })
        continue
      }
      if (reported.has(dependency)) continue
      reported.add(dependency)
      if (!allIds.has(dependency)) {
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

/**
 * 三色标记找环：访问中=1，已完成=2；回到"访问中"的节点即成环。
 * 只沿存在的依赖走，未知依赖已由结构校验单独报告，这里不重复报错。
 */
export function detectsCycle(subtasks: readonly Subtask[]): boolean {
  const nodes = new Map(subtasks.map((item) => [item.id, item]))
  const color = new Map<string, 0 | 1 | 2>()
  const walk = (id: string): boolean => {
    const current = color.get(id) ?? 0
    if (current === 1) return true
    if (current === 2) return false
    color.set(id, 1)
    for (const dependency of nodes.get(id)?.dependsOn ?? []) {
      if (nodes.has(dependency) && walk(dependency)) return true
    }
    color.set(id, 2)
    return false
  }
  return subtasks.some((item) => walk(item.id))
}

/** 静态校验依赖图：重复 id、自依赖、未知依赖、成环。空数组 = 图合法 */
export function validateDependencies(subtasks: readonly Subtask[]): GraphProblem[] {
  const structural = [...findDuplicates(subtasks), ...findBrokenReferences(subtasks)]
  // 已有结构性问题时先不报环：让调用方先修最直接的一条，避免一次报一堆互相掩盖
  if (structural.length > 0) return structural
  if (detectsCycle(subtasks)) {
    structural.push({ code: 'CYCLE', subtaskId: subtasks[0]?.id ?? 'T1', message: '依赖关系成环，永远无法开始' })
  }
  return structural
}

/** T 序号：用于同层稳定排序；其它命名排在后面 */
function taskNumber(id: string): number {
  const match = /^T(\d+)$/.exec(id)
  return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER
}

/** 同层排序：先按 T 序号，再按字符串，保证展示与调度稳定 */
function stableCompare(left: string, right: string): number {
  return taskNumber(left) - taskNumber(right) || left.localeCompare(right)
}

/**
 * 拓扑序：同层按 T 序号升序，保证展示与调度稳定。
 * 采用"按层剥离"：每轮取所有前置已放出的节点，排序后整批放出；
 * 已校验无环，万一空轮也如实失败，绝不返回半个顺序。
 */
export function topologicalOrder(subtasks: readonly Subtask[]): Result<string[], Failure> {
  const problems = validateDependencies(subtasks)
  if (problems.length > 0) {
    return fail(failure('DECOMPOSE_NOT_ATOMIC', problems.map((item) => item.message).join('；')))
  }
  const waiting = new Map(subtasks.map((item) => [item.id, new Set(item.dependsOn)]))
  const order: string[] = []
  while (waiting.size > 0) {
    const layer: string[] = []
    for (const [id, dependencies] of waiting) {
      if (dependencies.size === 0) layer.push(id)
    }
    layer.sort(stableCompare)
    if (layer.length === 0) return fail(failure('DECOMPOSE_NOT_ATOMIC', '依赖关系成环，无法排序'))
    for (const id of layer) {
      order.push(id)
      waiting.delete(id)
      for (const dependencies of waiting.values()) dependencies.delete(id)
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
    if (!record || (record.state !== 'pending' && record.state !== 'ready')) return false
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

/**
 * 失败传播的计算：某个子任务的全部下游（传递闭包），不含自己，按发现顺序返回。
 * 广度优先：先发现的下游先返回，保证结果稳定、可测试。
 */
export function downstreamOf(subtasks: readonly Subtask[], rootId: string): string[] {
  const found = new Set<string>()
  const queue: string[] = [rootId]
  let head = 0
  while (head < queue.length) {
    const current = queue[head]
    head += 1
    if (current === undefined) break
    for (const subtask of subtasks) {
      if (found.has(subtask.id) || !subtask.dependsOn.includes(current)) continue
      found.add(subtask.id)
      queue.push(subtask.id)
    }
  }
  return [...found]
}

/** 只有"尚可改道"的状态才允许进入 waiting：running/judging 不打断，终态不覆盖 */
function canWait(state: string): boolean {
  return state === 'pending' || state === 'ready' || state === 'waiting'
}

/**
 * 上游失败 → 下游"等待"（不是 blocked）。
 * 只动 pending/ready/waiting：running/judging 的不打断，done/skipped/blocked 的不覆盖。
 * 返回被标记为 waiting 的子任务 id，便于调度器写备注与界面展示。
 */
export function markWaitingDownstream(plan: Plan, rootId: string, reason: string): string[] {
  const text = reason.trim() || `上游 ${rootId} 未完成，正在等待`
  const changed: string[] = []
  for (const id of downstreamOf(plan.subtasks, rootId)) {
    const record = plan.records[id]
    if (!record || !canWait(record.state)) continue
    markWaiting(plan, id, text)
    if (plan.records[id]?.state === 'waiting') changed.push(id)
  }
  return changed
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
  // 旧签名：没有 plan 对象，只能就地把下游记录改成 waiting；迁移规则与 markWaiting 相同：
  // 只有 pending/ready/waiting 可以进入 waiting，其余保持原状
  const records = second as Record<string, SubtaskRecord>
  const fallback = `上游 ${third} 未完成，正在等待`
  const text = (fourth ?? fallback).trim() || fallback
  const changed: string[] = []
  for (const id of downstreamOf(first, third)) {
    const record = records[id]
    if (!record || !canWait(record.state)) continue
    record.state = 'waiting'
    // 等待不是自己的错：用独立失败码，界面/日志不再显示成"卡住了"
    record.failure = failure('SUBTASK_WAITING', text)
    changed.push(id)
  }
  return changed
}
