// 标识生成（兼容层源码重写，契约不变）。
//
// 三类 id 各管一件事，绝不混用：
//   1) 内容指纹：同样输入永远同样 id，用作缓存键、消息去重、任务指纹；
//   2) 计划号：人可读、可按时间排序，同一毫秒内靠随机位错开；
//   3) 暗号 nonce：不可猜，子代理交卷时必须原样带回，防止回显伪造。
//
// 编号类入参统一先收敛成"从指定下限起步的整数"：
// 负数、零、小数都按下限处理，不会生成 T-1、A0 这种怪编号。

import { createHash, randomBytes } from 'node:crypto'

/** 把任意数值收敛成不小于 floor 的整数（保留原实现的取值口径，包括 NaN 的边界行为） */
function normalizeIndex(value: number, floor: number): number {
  return Math.max(floor, Math.floor(value))
}

/**
 * 内容指纹：对 UTF-8 内容做 sha256，取十六进制前 length 位。
 * 默认 12 位足够在单机计划集里避免碰撞；会话消息去重另用 32 位。
 */
export function stableId(input: string, length = 12): string {
  return createHash('sha256').update(input, 'utf8').digest('hex').slice(0, length)
}

/**
 * 计划号：wp-<时间 base36>-<4 位随机 hex>。
 * 时间部分保证按创建顺序可排序、肉眼能看出早晚；随机部分保证同毫秒创建也不撞车。
 */
export function newPlanId(now: number = Date.now()): string {
  const stamp = Math.max(0, Math.floor(now)).toString(36)
  const salt = randomBytes(2).toString('hex')
  return `wp-${stamp}-${salt}`
}

/** 子任务编号：T1、T2……（从 1 开始） */
export function subtaskId(index: number): string {
  return `T${normalizeIndex(index, 1)}`
}

/**
 * 下一个可用子任务编号：扫已有编号里的最大 T 数字再 +1。
 * 只认形如 T12 的编号；被删掉的号不会复用，避免"旧记录串到新任务"。
 */
export function nextSubtaskId(existing: readonly string[]): string {
  let highest = 0
  for (const id of existing) {
    const match = /^T(\d+)$/.exec(id)
    if (match === null) continue
    highest = Math.max(highest, Number(match[1]))
  }
  return subtaskId(highest + 1)
}

/** 验收条目编号：A1、A2……（规则同子任务编号） */
export function acceptanceId(index: number): string {
  return `A${normalizeIndex(index, 1)}`
}

/** 防回显暗号：5 字节随机数的 10 位大写十六进制，每个子任务一枚 */
export function newNonce(): string {
  return randomBytes(5).toString('hex').toUpperCase()
}

/** 会话内消息去重键：同一会话同一消息 id 永远同一个 32 位指纹 */
export function messageKey(sessionId: string, messageId: string): string {
  return stableId(`${sessionId}::msg::${messageId}`, 32)
}
