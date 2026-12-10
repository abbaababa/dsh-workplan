// 结果类型：本插件内部用「返回值」表达可预期失败，而不是到处抛异常。
// 理由：抛异常会让「模型限流」这种日常事件冒到宿主主流程；Result 强制调用方
// 显式处理失败分支，类型系统会拦住漏处理。

export type Result<T, E = Failure> = { ok: true; value: T } | { ok: false; error: E }

import type { Failure } from './errors.js'

export function ok<T>(value: T): { ok: true; value: T } {
  return { ok: true, value }
}

export function fail<E>(error: E): { ok: false; error: E } {
  return { ok: false, error }
}

export function isOk<T, E>(result: Result<T, E>): result is { ok: true; value: T } {
  return result.ok
}

export function isFail<T, E>(result: Result<T, E>): result is { ok: false; error: E } {
  return !result.ok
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
