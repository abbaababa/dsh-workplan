// 标识生成：计划 id 需要"可读 + 不撞车"，子任务 id 需要稳定排序。

import { createHash } from 'node:crypto'

/** 内容指纹：同样的输入永远得到同样的 id（用于缓存键、重复检测） */
export function stableId(input: string, length = 12): string {
  return createHash('sha256').update(input, 'utf8').digest('hex').slice(0, length)
}

/** 计划 id：wp-<时间 base36>-<随机 4 位>，人能读、日志能排序 */
export function newPlanId(now: number = Date.now()): string {
  const time = Math.max(0, Math.floor(now)).toString(36)
  const random = Math.floor(Math.random() * 0xffff)
    .toString(16)
    .padStart(4, '0')
  return `wp-${time}-${random}`
}

/** 子任务 id：T1、T2…（从 1 开始，保持人的直觉） */
export function subtaskId(index: number): string {
  return `T${Math.max(1, Math.floor(index))}`
}

/** 在已有 id 之后取下一个可用编号 */
export function nextSubtaskId(existing: readonly string[]): string {
  let max = 0
  for (const id of existing) {
    const match = /^T(\d+)$/.exec(id)
    if (match) max = Math.max(max, Number(match[1]))
  }
  return subtaskId(max + 1)
}

/** 验收项 id：A1、A2… */
export function acceptanceId(index: number): string {
  return `A${Math.max(1, Math.floor(index))}`
}
