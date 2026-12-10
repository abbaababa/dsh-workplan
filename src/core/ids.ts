// 标识生成（9.1.0 第三次全量重写）。
// 三类 id 各有用途：内容指纹要可复现，计划号要人可读且不撞车，暗号要不可猜。

import { createHash, randomBytes } from 'node:crypto'

/** 内容指纹：同样输入永远同样 id（用于缓存键、消息去重、任务指纹） */
export function stableId(input: string, length = 12): string {
  return createHash('sha256').update(input, 'utf8').digest('hex').slice(0, length)
}

/** 计划 id：wp-<时间 base36>-<随机 2 字节 hex>，可排序、可读、同毫秒也不易撞车 */
export function newPlanId(now: number = Date.now()): string {
  const time = Math.max(0, Math.floor(now)).toString(36)
  return `wp-${time}-${randomBytes(2).toString('hex')}`
}

/** 子任务编号：T1、T2……（从 1 开始，负数/零按 1 处理） */
export function subtaskId(index: number): string {
  return `T${Math.max(1, Math.floor(index))}`
}

/** 下一个可用编号：扫已有 T 编号取最大值 +1，跳过被删号避免复用 */
export function nextSubtaskId(existing: readonly string[]): string {
  let highest = 0
  for (const id of existing) {
    const match = /^T(\d+)$/.exec(id)
    if (match) highest = Math.max(highest, Number(match[1]))
  }
  return subtaskId(highest + 1)
}

/** 验收条目编号：A1、A2…… */
export function acceptanceId(index: number): string {
  return `A${Math.max(1, Math.floor(index))}`
}

/** 防回显暗号：每个子任务一枚，交卷证据块必须原样带回 */
export function newNonce(): string {
  return randomBytes(5).toString('hex').toUpperCase()
}

/** 会话内消息去重键：同一会话同一消息 id 永远同键 */
export function messageKey(sessionId: string, messageId: string): string {
  return stableId(`${sessionId}::msg::${messageId}`, 32)
}
