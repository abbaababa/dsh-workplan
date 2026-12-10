// 结果类型（9.1.0 第二次全量重写）。
// 用返回值表达可预期失败，避免"模型限流"这类日常事件以异常形式冒到宿主主流程。

import type { Failure } from './errors.js'

export type Result<T, E = Failure> = { ok: true; value: T } | { ok: false; error: E }

export function ok<T>(value: T): { ok: true; value: T } {
  return { ok: true, value }
}

export function fail<E>(error: E): { ok: false; error: E } {
  return { ok: false, error }
}

export function isOk<T, E>(result: Result<T, E>): result is { ok: true; value: T } {
  return result.ok
}

export function unwrapOr<T, E>(result: Result<T, E>, fallback: T): T {
  return result.ok ? result.value : fallback
}

export function mapResult<T, U, E>(result: Result<T, E>, map: (value: T) => U): Result<U, E> {
  return result.ok ? { ok: true, value: map(result.value) } : result
}

export function unwrapError<T>(result: Result<T, Failure>): Failure | null {
  return result.ok ? null : result.error
}

export function attempt<T>(run: () => T, classify: (error: unknown) => Failure): Result<T, Failure> {
  try {
    return ok(run())
  } catch (error) {
    return fail(classify(error))
  }
}