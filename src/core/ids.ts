// 标识生成（9.1.0 重写）。
// 目标：同一输入永远得到同一个 id（用于缓存与去重）；计划 id 人可读、可排序、不撞车。

import { createHash, randomBytes } from 'node:crypto'

/** 内容指纹：同样的输入永远得到同样的 id（用于缓存键、重复检测） */
export function stableId(input: string, length = 12): string {
  return createHash('sha256').update(input, 'utf8').digest('hex').slice(0, length)
}

/** 计划 id：wp-<时间 base36>-<随机 4 位>，人能读、日志能排序；随机数用 crypto，避免同毫秒撞车 */
export function newPlanId(now: number = Date.now()): string {
  const time = Math.max(0, Math.floor(now)).toString(36)
  const random = randomBytes(2).toString('hex')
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

/**
 * 防回显暗号：每个子任务一枚，交卷时必须原样带回。
 * 用 crypto 随机，保证"抄任务书里的示例"不可能恰好命中。
 */
export function newNonce(): string {
  return randomBytes(5).toString('hex').toUpperCase()
}

/** 会话+消息的持久键：用于"同一条真人消息只处理一次" */
export function messageKey(sessionId: string, messageId: string): string {
  return stableId(`${sessionId}::msg::${messageId}`, 32)
}