// 模型调用唯一入口（9.1.0 重写）。
//
// 为什么只留一个入口：9.0.0 有 7 个 adapt 模块，各自重试、各自解析、各自吞异常，
// 结果出现"取消被当超时重试""截断被当成功""缓存 token 漏记""一次抖动永久降级"。
// 9.1.0 把所有模型调用收口到这里，统一处理：
//   - 取消：外部 signal 与超时分开，取消不重试、不算超时
//   - 用量：inputTokens 与 cacheRead/Write 分开累加，绝不互相覆盖
//   - 截断：max-tokens 视为"没答完"，可加大额度重试一次，绝不把半截当成功
//   - 重试：只对可重试错误、最多 2 次、尊重 Retry-After、总等待有上限

import type { DshContext, LlmChunk, ModelSelection, TokenUsage } from '../core/dsh-types.js'
import { classifyError, failure } from '../core/errors.js'
import type { Failure } from '../core/errors.js'
import { fail, ok } from '../core/result.js'
import type { Result } from '../core/result.js'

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
  ctx: DshContext
  selection: ModelSelection
  prompt: string
  system?: string
  /** 期望正文的 token 上限；欠额度时最多翻倍两次 */
  maxTokens?: number
  timeoutMs?: number
  signal?: AbortSignal
  purpose: string
  /** 期望 JSON：被截断或为空时自动加大额度重试 */
  expectJson?: boolean
}

const HARD_ATTEMPTS = 2
const DEFAULT_MAX_TOKENS = 800
const MAX_TOKENS_CAP = 8_192
const MAX_WAIT_MS = 5_000

export function modelSelectionOf(agent: { model?: { current(): Readonly<ModelSelection> | undefined } } | undefined): ModelSelection | null {
  const selection = agent?.model?.current?.()
  if (!selection?.provider || !selection.model) return null
  return selection
}

/** 取消与超时分开：外部取消 → CANCELLED；我们自己的计时器 → MODEL_TIMEOUT */
function combineSignals(external: AbortSignal | undefined, timeoutMs: number): { signal: AbortSignal; dispose(): void; timedOut(): boolean } {
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new Error('MODEL_TIMEOUT'))
  }, Math.max(1_000, timeoutMs))
  const onAbort = (): void => controller.abort(external?.reason ?? new Error('CANCELLED'))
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

async function streamOnce(options: ModelCallOptions, maxTokens: number, signal: AbortSignal): Promise<Result<ModelCallResult, Failure>> {
  const llm = options.ctx.llm
  if (!llm?.stream) return fail(failure('MODEL_UNAVAILABLE', '宿主没有提供 llm 服务'))
  const usage: ModelCallUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
  let text = ''
  let stopReason: ModelCallResult['stopReason'] = 'stop'
  let finishFailure: { message?: string; code?: string; status?: number } | null = null

  try {
    const stream = llm.stream({
      provider: options.selection.provider,
      model: options.selection.model,
      messages: [{ role: 'user', content: [{ type: 'text', text: options.prompt }] }],
      ...(options.system ? { system: options.system } : {}),
      ...(options.selection.reasoningEffort ? { reasoningEffort: options.selection.reasoningEffort } : {}),
      maxTokens,
      signal,
      purpose: options.purpose,
    })

    for await (const chunk of stream as AsyncIterable<LlmChunk>) {
      if (chunk.type === 'text-delta' && typeof (chunk as { text?: unknown }).text === 'string') {
        text += (chunk as { text: string }).text
      } else if (chunk.type === 'block-end') {
        const block = (chunk as { block?: { type?: string; text?: string } }).block
        if (block?.type === 'text' && typeof block.text === 'string' && text.length === 0) text = block.text
      } else if (chunk.type === 'usage') {
        addUsage(usage, (chunk as { usage?: TokenUsage }).usage)
      } else if (chunk.type === 'finish') {
        const reason = (chunk as { reason?: { kind?: string; failure?: { message?: string; code?: string; status?: number } } }).reason
        if (reason?.kind === 'max-tokens') stopReason = 'max-tokens'
        else if (reason?.kind === 'aborted') {
          stopReason = 'aborted'
          finishFailure = reason.failure ?? null
        } else if (reason?.kind === 'error') {
          stopReason = 'error'
          finishFailure = reason.failure ?? null
        } else stopReason = 'stop'
      }
    }
  } catch (error) {
    if (signal.aborted) {
      return fail(signal.reason instanceof Error && signal.reason.message === 'MODEL_TIMEOUT'
        ? failure('MODEL_TIMEOUT', `模型调用超时（${options.purpose}）`, { retryable: true })
        : failure('CANCELLED', `模型调用被取消（${options.purpose}）`, { retryable: false }))
    }
    return fail(classifyError(error))
  }

  if (stopReason === 'aborted') {
    return fail(failure('CANCELLED', finishFailure?.message ?? '模型调用被中止', { retryable: false }))
  }
  if (stopReason === 'error') {
    const mapped = classifyError(Object.assign(new Error(finishFailure?.message ?? 'model error'), finishFailure ?? {}))
    return fail(mapped)
  }
  return ok({ text, usage, requests: 1, stopReason })
}

function addUsage(target: ModelCallUsage, usage: TokenUsage | ModelCallUsage | undefined): void {
  if (!usage) return
  const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0)
  target.inputTokens += num(usage.inputTokens)
  target.outputTokens += num(usage.outputTokens)
  target.cacheReadTokens += num(usage.cacheReadTokens)
  target.cacheWriteTokens += num(usage.cacheWriteTokens)
}

/**
 * 调一次模型（含重试与额度翻倍）。
 * 绝不抛异常；失败一律返回 Result。
 */
export async function callModel(options: ModelCallOptions): Promise<Result<ModelCallResult, Failure>> {
  if (!options.selection.provider || !options.selection.model) {
    return fail(failure('MODEL_UNAVAILABLE', '当前会话没有可用的模型选择'))
  }
  const timeoutMs = Math.max(5_000, options.timeoutMs ?? 30_000)
  let maxTokens = Math.max(64, Math.min(MAX_TOKENS_CAP, Math.floor(options.maxTokens ?? DEFAULT_MAX_TOKENS)))
  let attempts = 0
  let lastError: Failure | null = null
  const totals: ModelCallUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
  let requests = 0

  while (attempts < HARD_ATTEMPTS) {
    attempts += 1
    if (options.signal?.aborted) return fail(failure('CANCELLED', '调用前已被取消', { retryable: false }))
    const combined = combineSignals(options.signal, timeoutMs)
    try {
      const outcome = await streamOnce(options, maxTokens, combined.signal)
      if (!outcome.ok) {
        lastError = outcome.error
        if (outcome.error.code === 'CANCELLED' || !outcome.error.retryable) return fail(outcome.error)
        if (attempts >= HARD_ATTEMPTS) return fail(outcome.error)
        await wait(Math.min(MAX_WAIT_MS, outcome.error.retryAfterMs ?? 400 * attempts))
        continue
      }
      const value = outcome.value
      requests += value.requests
      addUsage(totals, value.usage)
      const empty = value.text.trim().length === 0
      const truncated = value.stopReason === 'max-tokens'

      if ((empty || (truncated && options.expectJson)) && maxTokens < MAX_TOKENS_CAP) {
        // 额度被思考吃光或 JSON 被截断：加大额度重试，而不是把半截当答案
        maxTokens = Math.min(MAX_TOKENS_CAP, maxTokens * 2)
        lastError = failure(empty ? 'MODEL_EMPTY_OUTPUT' : 'MODEL_BAD_OUTPUT', `输出${empty ? '为空' : '被截断'}（${options.purpose}），已加大额度重试`)
        if (attempts >= HARD_ATTEMPTS) break
        continue
      }
      if (empty) {
        return fail(failure('MODEL_EMPTY_OUTPUT', `模型没有返回正文（${options.purpose}）`, { retryable: true }))
      }
      return ok({ text: value.text, usage: totals, requests, stopReason: value.stopReason })
    } finally {
      combined.dispose()
    }
  }
  return fail(lastError ?? failure('MODEL_BAD_OUTPUT', `模型调用失败（${options.purpose}）`, { retryable: true }))
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}