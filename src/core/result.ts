// 结果类型（9.1.0 第五次全量重写）。
// 用返回值表达"可预期的失败"：限流、超时、核验不过都是日常事件，
// 不让它们以异常形式冒到宿主主流程；调度器才能按失败码决定重试、暂停还是升级。
// 约定：成功分支必有 value，失败分支必有 error，两个分支绝不互相携带对方字段。

import type { Failure } from './errors.js'

/** 成功带值，失败带错误对象；失败类型默认就是 Failure */
export type Result<T, E = Failure> = { ok: true; value: T } | { ok: false; error: E }

export function ok<T>(value: T): { ok: true; value: T } {
  const wrapped: { ok: true; value: T } = { ok: true, value }
  return wrapped
}

export function fail<E>(error: E): { ok: false; error: E } {
  const wrapped: { ok: false; error: E } = { ok: false, error }
  return wrapped
}

/** 成功判定：同时把类型收窄成"有 value" */
export function isOk<T, E>(result: Result<T, E>): result is { ok: true; value: T } {
  return result.ok === true
}

/** 失败时取兜底值：只用于"失败了也能继续"的展示层 */
export function unwrapOr<T, E>(result: Result<T, E>, fallback: T): T {
  return result.ok ? result.value : fallback
}

/** 只变换成功值；失败原样透传，错误类型保持不变 */
export function mapResult<T, U, E>(result: Result<T, E>, map: (value: T) => U): Result<U, E> {
  if (!result.ok) return result
  const mapped: { ok: true; value: U } = { ok: true, value: map(result.value) }
  return mapped
}

/** 取失败对象；成功返回 null，便于日志与界面统一处理 */
export function unwrapError<T>(result: Result<T, Failure>): Failure | null {
  return result.ok ? null : result.error
}

/** 同步执行并分类异常：把 throw 收敛成 Result，绝不漏异常 */
export function attempt<T>(run: () => T, classify: (error: unknown) => Failure): Result<T, Failure> {
  try {
    return ok(run())
  } catch (error) {
    return fail(classify(error))
  }
}
