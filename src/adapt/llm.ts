// 模型调用唯一入口（9.1.0 第二次全量重写）。
//
// 为什么只留一个入口：9.0.0 有多个 adapt 模块各自重试、各自解析、各自吞异常，
// 于是出现"取消被当超时重试""截断被当成功""缓存 token 漏记""一次抖动永久降级"。
// 9.1.0 把所有模型调用收口到这里，统一处理四件事：
//   1. 取消 ≠ 超时：外部 signal 是用户取消（不重试），我们自己的计时器才是超时（可重试）。
//   2. 用量只累加不覆盖：input / output / cacheRead / cacheWrite 四个口袋分开记账。
//   3. 截断要加额度重试：需要 JSON 却拿到 max-tokens 半截时，额度翻倍重试（最多 2 次，
//      上限 16384），绝不把半截当答案。
//   4. 只对可重试错误重试：限流/超时/网络抖动重试一次；配额、鉴权、取消一律不重试。

import type { LlmChunk, LlmService, LlmStreamOptions, ModelSelection } from '../core/dsh-types.js'
import { classifyError, failure } from '../core/errors.js'
import type { Failure } from '../core/errors.js'
import { fail, ok } from '../core/result.js'
import type { Result } from '../core/result.js'

/** 一次调用（含重试）的累计用量：四个口袋分开累加，永不互相覆盖 */
export interface ModelCallUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
}

export interface ModelCallResult {
  text: string
  usage: ModelCallUsage
  requests: number
  /** 停止原因：stop / max-tokens / aborted / error */
  stopReason: 'stop' | 'max-tokens' | 'aborted' | 'error'
}

export interface ModelCallOptions {
  ctx: { llm?: LlmService }
  /** 会话当前模型 + 推理等级（由 modelSelectionOf 得到） */
  selection: ModelSelection
  prompt: string
  system?: string
  /** 期望正文的 token 上限；截断时最多翻倍两次，硬上限 16384 */
  maxTokens?: number
  timeoutMs?: number
  /** 外部取消信号：取消不重试、不算超时 */
  signal?: AbortSignal
  /** 调用用途（写入失败信息，便于排查） */
  purpose: string
  /** 期望 JSON：被截断时加额度重试，而不是把半截交给解析器 */
  expectJson?: boolean
}

const DEFAULT_MAX_TOKENS = 800
const MIN_MAX_TOKENS = 64
/** 契约上限：额度翻倍最多到 16384 */
const MAX_TOKENS_CAP = 16_384
/** 可重试错误最多重试 1 次（总请求数 ≤ 2） */
const MAX_ERROR_RETRIES = 1
/** JSON 截断时的加额度重试最多 2 次（契约 1.7） */
const MAX_ESCALATIONS = 2
const DEFAULT_TIMEOUT_MS = 30_000
const MIN_TIMEOUT_MS = 5_000
const DEFAULT_RETRY_WAIT_MS = 400
/** 重试前的总等待上限：宁可早点失败，也不把用户挂在这里 */
const MAX_WAIT_MS = 5_000

/**
 * 从"代理对象"里读会话当前模型选择。
 * 读不到不是错误（可能还没选模型、宿主没实现），返回 null 让调用方走兜底路径。
 */
export function modelSelectionOf(agent: unknown): ModelSelection | null {
  if (!agent || typeof agent !== 'object') return null
  const model = (agent as { model?: unknown }).model
  if (!model || typeof model !== 'object') return null
  const current = (model as { current?: unknown }).current
  if (typeof current !== 'function') return null
  let selection: unknown
  try {
    selection = (current as () => unknown).call(model)
  } catch {
    // 读取模型选择是只读探测：宿主实现异常时按"没有选择"处理，让调用方降级而不是崩主流程
    return null
  }
  if (!selection || typeof selection !== 'object') return null
  const record = selection as { provider?: unknown; model?: unknown; reasoningEffort?: unknown }
  if (typeof record.provider !== 'string' || !record.provider) return null
  if (typeof record.model !== 'string' || !record.model) return null
  const result: ModelSelection = { provider: record.provider, model: record.model }
  if (typeof record.reasoningEffort === 'string' && record.reasoningEffort) {
    result.reasoningEffort = record.reasoningEffort
  }
  return result
}

function clampTokens(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_MAX_TOKENS
  return Math.min(MAX_TOKENS_CAP, Math.max(MIN_MAX_TOKENS, Math.floor(value)))
}

function clampTimeout(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return DEFAULT_TIMEOUT_MS
  return Math.min(10 * 60_000, Math.max(MIN_TIMEOUT_MS, Math.floor(value)))
}

function toCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

/** 累加用量：四个口袋各加各的；非法值按 0 处理，绝不污染账本 */
function mergeUsage(target: ModelCallUsage, incoming: unknown): void {
  if (!incoming || typeof incoming !== 'object') return
  const usage = incoming as Record<string, unknown>
  target.inputTokens += toCount(usage.inputTokens)
  target.outputTokens += toCount(usage.outputTokens)
  target.cacheReadTokens += toCount(usage.cacheReadTokens)
  target.cacheWriteTokens += toCount(usage.cacheWriteTokens)
}

function emptyUsage(): ModelCallUsage {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
}

interface SignalGuard {
  signal: AbortSignal
  /** 是我们自己的超时计时器触发的（对外部取消必须返回 false） */
  timedOut(): boolean
  dispose(): void
}

/**
 * 把"外部取消"与"本地超时"合成为一个 signal，并保留"到底是谁触发的"这一事实。
 * 这个事实决定失败码是 CANCELLED（不重试）还是 MODEL_TIMEOUT（可重试）。
 */
function guardSignals(external: AbortSignal | undefined, timeoutMs: number): SignalGuard {
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new Error('MODEL_TIMEOUT'))
  }, timeoutMs)
  const onAbort = (): void => {
    controller.abort(external?.reason ?? new Error('CANCELLED'))
  }
  if (external) {
    if (external.aborted) controller.abort(external.reason ?? new Error('CANCELLED'))
    else external.addEventListener('abort', onAbort, { once: true })
  }
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    dispose: () => {
      clearTimeout(timer)
      external?.removeEventListener('abort', onAbort)
    },
  }
}

interface AttemptValue {
  text: string
  usage: ModelCallUsage
  stopReason: 'stop' | 'max-tokens'
}

/**
 * 发一次流式请求并读完。任何异常都转成 Failure，绝不向上抛。
 * 取消/超时的判定放在 catch 与 finish 统一处理：宿主用 finish.reason 报告，也可能直接抛。
 */
async function streamOnce(
  options: ModelCallOptions,
  maxTokens: number,
  guard: SignalGuard,
): Promise<Result<AttemptValue, Failure>> {
  const llm: LlmService | undefined = options.ctx?.llm
  if (!llm || typeof llm.stream !== 'function') {
    return fail(failure('MODEL_UNAVAILABLE', '宿主没有提供 llm 服务', { retryable: false }))
  }
  const usage = emptyUsage()
  let text = ''
  let stopReason: AttemptValue['stopReason'] = 'stop'
  let abortFailure: Failure | null = null
  let errorFailure: Failure | null = null

  const request: LlmStreamOptions = {
    provider: options.selection.provider,
    model: options.selection.model,
    messages: [{ role: 'user', content: [{ type: 'text', text: options.prompt }] }],
    maxTokens,
    signal: guard.signal,
    purpose: options.purpose,
  }
  if (options.system) request.system = options.system
  if (options.selection.reasoningEffort) request.reasoningEffort = options.selection.reasoningEffort

  try {
    const stream = llm.stream(request)
    for await (const chunk of stream as AsyncIterable<LlmChunk>) {
      const record = chunk as {
        type?: unknown
        text?: unknown
        block?: unknown
        usage?: unknown
        reason?: unknown
      }
      if (record.type === 'text-delta') {
        if (typeof record.text === 'string' && record.text) text += record.text
        continue
      }
      if (record.type === 'block-end') {
        // 有些宿主只在 block-end 汇总整段文本；已经有 delta 时以 delta 为准，避免重复拼接
        const block = record.block as { type?: unknown; text?: unknown } | undefined
        if (text.length === 0 && block?.type === 'text' && typeof block.text === 'string') text = block.text
        continue
      }
      if (record.type === 'usage') {
        mergeUsage(usage, record.usage)
        continue
      }
      if (record.type === 'finish') {
        const reason = record.reason as { kind?: unknown; failure?: Record<string, unknown> } | undefined
        const kind = reason?.kind
        if (kind === 'max-tokens') stopReason = 'max-tokens'
        else if (kind === 'aborted') abortFailure = failure('CANCELLED', '模型调用被中止', { retryable: false })
        else if (kind === 'error') {
          const detail = reason?.failure ?? {}
          errorFailure = classifyError({ ...detail, message: typeof detail.message === 'string' ? detail.message : 'model error' })
        }
      }
    }
  } catch (error) {
    // 用户取消优先于我们自己的超时：哪怕两者同时发生，也按"用户要求停"报，不诱导上层重试
    if (options.signal?.aborted) {
      return fail(failure('CANCELLED', `模型调用被取消（${options.purpose}）`, { retryable: false }))
    }
    if (guard.timedOut()) {
      return fail(
        failure('MODEL_TIMEOUT', `模型调用超时（${options.purpose}，${maxTokens} tokens 额度）`, { retryable: true }),
      )
    }
    if (guard.signal.aborted) {
      return fail(failure('CANCELLED', `模型调用被取消（${options.purpose}）`, { retryable: false }))
    }
    return fail(classifyError(error))
  }

  if (guard.signal.aborted) {
    if (options.signal?.aborted) {
      return fail(failure('CANCELLED', `模型调用被取消（${options.purpose}）`, { retryable: false }))
    }
    if (guard.timedOut()) {
      return fail(
        failure('MODEL_TIMEOUT', `模型调用超时（${options.purpose}，${maxTokens} tokens 额度）`, { retryable: true }),
      )
    }
    return fail(failure('CANCELLED', `模型调用被取消（${options.purpose}）`, { retryable: false }))
  }
  if (abortFailure) return fail(abortFailure)
  if (errorFailure) return fail(errorFailure)
  return ok({ text, usage, stopReason })
}

/** 可被取消打断的等待：取消时立刻返回，让主循环检查 signal 后退出 */
function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve()
      return
    }
    const finish = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, Math.max(1, Math.floor(ms)))
    signal?.addEventListener('abort', finish, { once: true })
    // 兜底：signal 可能在"检查"与"挂监听"之间被取消，此时事件不会再触发
    if (signal?.aborted) finish()
  })
}

/**
 * 调一次模型（含重试与额度翻倍）。绝不抛异常：失败一律返回 Result。
 *
 * 成功路径返回累计用量与请求次数（含被重试消耗的请求），调用方据此记账。
 */
export async function callModel(options: ModelCallOptions): Promise<Result<ModelCallResult, Failure>> {
  if (!options.selection || !options.selection.provider || !options.selection.model) {
    return fail(failure('MODEL_UNAVAILABLE', '当前会话没有可用的模型选择', { retryable: false }))
  }
  if (options.signal?.aborted) return fail(failure('CANCELLED', '调用前已被取消', { retryable: false }))

  const timeoutMs = clampTimeout(options.timeoutMs)
  const totals = emptyUsage()
  let maxTokens = clampTokens(options.maxTokens)
  let requests = 0
  let errorRetries = 0
  let escalations = 0
  let lastFailure: Failure | null = null

  // 总请求上限：1 次正常 + 1 次错误重试 + 2 次截断加额度 = 4；每个分支各自还有闸门
  const maxRequests = 1 + MAX_ERROR_RETRIES + MAX_ESCALATIONS
  while (requests < maxRequests) {
    if (options.signal?.aborted) return fail(failure('CANCELLED', '模型调用被取消', { retryable: false }))
    const guard = guardSignals(options.signal, timeoutMs)
    let outcome: Result<AttemptValue, Failure>
    try {
      outcome = await streamOnce(options, maxTokens, guard)
    } finally {
      guard.dispose()
    }
    requests += 1

    if (!outcome.ok) {
      lastFailure = outcome.error
      // 取消永不重试；不可重试的错误（配额/鉴权/上下文超长）立刻返回
      if (outcome.error.code === 'CANCELLED' || !outcome.error.retryable) return fail(outcome.error)
      if (errorRetries >= MAX_ERROR_RETRIES) return fail(outcome.error)
      errorRetries += 1
      const waitMs = Math.min(MAX_WAIT_MS, outcome.error.retryAfterMs ?? DEFAULT_RETRY_WAIT_MS * errorRetries)
      await sleep(waitMs, options.signal)
      continue
    }

    const value = outcome.value
    mergeUsage(totals, value.usage)
    const empty = value.text.trim().length === 0
    const truncated = value.stopReason === 'max-tokens'

    if (empty) {
      // 空正文通常是额度被思考吃光；允许加额度重试一次，仍空就如实报 MODEL_EMPTY_OUTPUT
      if (errorRetries < MAX_ERROR_RETRIES && maxTokens < MAX_TOKENS_CAP) {
        errorRetries += 1
        maxTokens = Math.min(MAX_TOKENS_CAP, maxTokens * 2)
        lastFailure = failure('MODEL_EMPTY_OUTPUT', `模型没有返回正文（${options.purpose}），已加大额度重试`, {
          retryable: true,
        })
        continue
      }
      return fail(
        failure('MODEL_EMPTY_OUTPUT', `模型没有返回正文（${options.purpose}）`, {
          retryable: true,
          detail: { requests, maxTokens },
        }),
      )
    }

    if (truncated && options.expectJson) {
      // 要 JSON 却被截断：半截 JSON 解析不出对象，加额度重试而不是交给解析器猜
      if (escalations < MAX_ESCALATIONS && maxTokens < MAX_TOKENS_CAP) {
        escalations += 1
        maxTokens = Math.min(MAX_TOKENS_CAP, maxTokens * 2)
        lastFailure = failure('MODEL_BAD_OUTPUT', `输出被截断（${options.purpose}），已加大额度重试`, {
          retryable: true,
        })
        continue
      }
      return fail(
        failure('MODEL_BAD_OUTPUT', `输出被截断且额度已到上限（${options.purpose}）`, {
          retryable: false,
          detail: { requests, maxTokens },
        }),
      )
    }

    return ok({
      text: value.text,
      usage: totals,
      requests,
      // 不要求 JSON 时，截断的文本仍如实返回，但 stopReason 明确写 max-tokens，调用方可自行决定
      stopReason: truncated ? 'max-tokens' : 'stop',
    })
  }

  return fail(
    lastFailure ??
      failure('MODEL_BAD_OUTPUT', `模型调用失败（${options.purpose}）`, { retryable: true, detail: { requests } }),
  )
}
