// ID 工具：稳定、可读、不撞车。
//
// 设计目标：
//   - 计划号能看出创建时间，且同一毫秒多次创建也不重复（带随机后缀）；
//   - 节点号用于人读与排序：P1..P6 / L1.1..L6.6 / M1..M6；
//   - 验收号 A1..A9 可枚举；
//   - 暗号（nonce）用于子代理交卷回显绑定，防止“抄别人的交卷”。
//
// 这些编号一旦写进计划就会被持久化与引用，因此规则保持稳定，不随版本漂移。

import { createHash, randomBytes } from 'node:crypto';

/** 稳定短指纹：同样的输入永远得到同一个 12 位十六进制串 */
export function stableId(text: string): string {
  return createHash('sha256').update(String(text)).digest('hex').slice(0, 12);
}

/** 计划号：wp-<base36 秒级时间后 6 位>-<4 位随机> */
export function newPlanId(now = Date.now()): string {
  const time = Math.max(0, Math.floor(now)).toString(36).slice(-6);
  const rand = randomBytes(3).toString('hex').slice(0, 4);
  return `wp-${time}-${rand}`;
}

/** 顶层工作包编号 */
export function packageId(index: number): string {
  return `P${index}`;
}

/** 车道编号：L<包序号>.<车道序号> */
export function laneId(packageIndex: number, laneIndex: number): string {
  return `L${packageIndex}.${laneIndex}`;
}

/** 归并节点编号：M<包序号> */
export function mergeId(packageIndex: number): string {
  return `M${packageIndex}`;
}

/** 验收编号 */
export function acceptanceId(index: number): string {
  return `A${index}`;
}

/** 交卷暗号：10 位大写十六进制 */
export function newNonce(): string {
  return randomBytes(5).toString('hex').toUpperCase();
}

/** 在现有验收号之后取下一个：只认 A<数字>，其它格式忽略 */
export function nextAcceptanceId(existing: readonly string[]): string {
  let max = 0;
  for (const id of existing) {
    const match = /^A(\d+)$/.exec(id);
    const digits = match?.[1];
    if (digits) max = Math.max(max, Number(digits));
  }
  return acceptanceId(max + 1);
}
