// 标识生成（9.1.0 第二次全量重写）。

import { createHash, randomBytes } from 'node:crypto'

/** 内容指纹：同样输入永远同样 id（缓存键、去重） */
export function stableId(input: string, length = 12): string {
  return createHash('sha256').update(input, 'utf8').digest('hex').slice(0, length)
}

/** 计划 id：wp-<时间 base36>-<随机 4 位>，人可读、可排序、不撞车 */
export function newPlanId(now: number = Date.now()): string {
  const time = Math.max(0, Math.floor(now)).toString(36)
  return `wp-${time}-${randomBytes(2).toString('hex')}`
}

export function subtaskId(index: number): string {
  return `T${Math.max(1, Math.floor(index))}`
}

export function nextSubtaskId(existing: readonly string[]): string {
  let max = 0
  for (const id of existing) {
    const match = /^T(\d+)$/.exec(id)
    if (match) max = Math.max(max, Number(match[1]))
  }
  return subtaskId(max + 1)
}

export function acceptanceId(index: number): string {
  return `A${Math.max(1, Math.floor(index))}`
}

/** 防回显暗号：每个子任务一枚 */
export function newNonce(): string {
  return randomBytes(5).toString('hex').toUpperCase()
}

export function messageKey(sessionId: string, messageId: string): string {
  return stableId(`${sessionId}::msg::${messageId}`, 32)
}