// 标识生成（9.1.0 第六次全量重写）。
// 三类 id 各有职责，互不混用：
//   1) 内容指纹：同样输入永远同样 id（缓存键、消息去重、任务指纹）；
//   2) 计划号：人可读、可排序、同毫秒也不易撞车；
//   3) 暗号（nonce）：不可猜，交卷证据必须原样带回。
// 数字入参一律先收敛成"从 floor 起步的整数"：负数、零、小数不会产生 T-1 这种怪编号。

import { createHash, randomBytes } from 'node:crypto'

/** 把任意数值收敛成"从 floor 起步的整数编号"，负数、零、小数都按 floor 起步 */
function floorAtLeast(value: number, floor: number): number {
  return Math.max(floor, Math.floor(value))
}

/** 内容指纹：sha256 十六进制前 length 位；同样输入永远同样结果 */
export function stableId(input: string, length = 12): string {
  const digest = createHash('sha256').update(input, 'utf8').digest('hex')
  return digest.slice(0, length)
}

/** 计划 id：wp-<时间 base36>-<随机 2 字节 hex>；可排序、可读，同毫秒靠随机位错开 */
export function newPlanId(now: number = Date.now()): string {
  const stamp = Math.max(0, Math.floor(now)).toString(36)
  const salt = randomBytes(2).toString('hex')
  return `wp-${stamp}-${salt}`
}

/** 子任务编号：T1、T2……（从 1 开始；负数与零都按 1 处理） */
export function subtaskId(index: number): string {
  return `T${floorAtLeast(index, 1)}`
}

/** 下一个可用编号：扫已有 T 编号取最大值 +1；被删号不会复用 */
export function nextSubtaskId(existing: readonly string[]): string {
  let highest = 0
  for (const id of existing) {
    const match = /^T(\d+)$/.exec(id)
    if (!match) continue
    highest = Math.max(highest, Number(match[1]))
  }
  return subtaskId(highest + 1)
}

/** 验收条目编号：A1、A2……（规则同子任务编号） */
export function acceptanceId(index: number): string {
  return `A${floorAtLeast(index, 1)}`
}

/** 防回显暗号：每个子任务一枚，10 位大写十六进制；交卷证据块必须原样带回 */
export function newNonce(): string {
  return randomBytes(5).toString('hex').toUpperCase()
}

/** 会话内消息去重键：同一会话同一消息 id 永远同一个 32 位指纹 */
export function messageKey(sessionId: string, messageId: string): string {
  return stableId(`${sessionId}::msg::${messageId}`, 32)
}
