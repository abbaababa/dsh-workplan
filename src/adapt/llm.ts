// 模型调用唯一入口（兼容层源码重写；对外契约与行为保持不变）。
//
// 为什么只留一个入口：多入口各自重试、各自解析、各自吞异常时，才会出现
// "取消被当超时重试""截断被当成功""缓存 token 漏记""一次抖动永久降级"。
// 本模块只做四件事，每件都有明确边界：
//   1. 取消与超时分开：外部 signal 是用户取消（不重试），本地计时器才是超时（可重试）；
//   2. 用量只累加：input / output / cacheRead / cacheWrite 四个口袋分别记账，重试也累加；
//   3. 截断加额度重试：要 JSON 却拿到 max-tokens 半截时翻倍额度（最多 2 次、上限 16384）；
//   4. 只对可重试错误重试：限流/超时/网络抖动重试一次；配额、鉴权、取消一律一次即止。
//
// 重写版把"一次尝试"压成一条流水线：合成信号 → 读流 → 归因（取消/超时/宿主错误）
// → 外层按失败码决定重试或收尾。归因顺序就是契约顺序，不能调换。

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
  /** 含重试在内一共发了几次请求 */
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
  /** 期望正文的 token 额度；截断时最多翻倍两次，硬上限 16384 */
  maxTokens?: number
  timeoutMs?: number
  /** 外部取消信号：取消不重试、也不算超时 */
  signal?: AbortSignal
  /** 调用用途（写进失败信息，便于排查） */
  purpose: string
  /** 期望 JSON：被截断时加额度重试，而不是把半截交给解析器 */
  expectJson?: boolean
}

/* ── 一、阈值：全部收敛成常量，禁止散落魔法数 ─────────────────────── */

const TOKENS_DEFAULT = 800
const TOKENS_FLOOR = 64
/** 契约上限：额度翻倍最多到 16384 */
const TOKENS_CEILING = 16_384
/** 可重试错误最多再试 1 次（总请求数 ≤ 2） */
const ERROR_RETRY_LIMIT = 1
/** JSON 截断时的加额度重试最多 2 次（契约 1.7） */
const TOKEN_ESCALATION_LIMIT = 2
const TIMEOUT_DEFAULT_MS = 30_000
const TIMEOUT_FLOOR_MS = 5_000
const TIMEOUT_CEILING_MS = 10 * 60_000
const RETRY_WAIT_MS = 400
/** 重试前等待上限：宁可早点失败，也不把用户挂在这里 */
const RETRY_WAIT_CEILING_MS = 5_000
/** 单次调用的总请求上限：1 正常 + 1 错误重试 + 2 截断加额度 */
const REQUEST_CAP = 1 + ERROR_RETRY_LIMIT + TOKEN_ESCALATION_LIMIT
/** 等待计时器的地板值：setTimeout 不接受 0 或负数 */
const MIN_WAIT_MS = 1

/* ── 二、模型选择：读不到不是错误 ─────────────────────────────────── */

/**
 * 从代理对象里读会话当前模型选择。
 * 读不到（还没选模型、宿主没实现、宿主实现抛错）都返回 null，让调用方走兜底路径。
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
    // 只读探测：宿主实现异常时按"没有选择"处理，别把主流程带崩
    return null
  }
  if (!selection || typeof selection !== 'object') return null

  const record = selection as { provider?: unknown; model?: unknown; reasoningEffort?: unknown }
  const provider = typeof record.provider === 'string' ? record.provider : ''
  const name = typeof record.model === 'string' ? record.model : ''
  if (!provider || !name) return null

  const picked: ModelSelection = { provider, model: name }
  if (typeof record.reasoningEffort === 'string' && record.reasoningEffort) {
    picked.reasoningEffort = record.reasoningEffort
  }
  return picked
}

/* ── 三、数值清洗 ─────────────────────────────────────────────────── */

/** 额度归一：非有限值用默认，合法值夹在 [64, 16384] */
function clampTokens(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return TOKENS_DEFAULT
  return Math.min(TOKENS_CEILING, Math.max(TOKENS_FLOOR, Math.floor(value)))
}

/** 超时归一：非有限/非正数用默认，合法值夹在 [5s, 10min] */
function clampTimeout(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return TIMEOUT_DEFAULT_MS
  return Math.min(TIMEOUT_CEILING_MS, Math.max(TIMEOUT_FLOOR_MS, Math.floor(value)))
}

/** 用量计数：只收正的有限数；脏值按 0（绝不污染账本） */
function tokenCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

function noUsage(): ModelCallUsage {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
}

/** 累加用量：四个口袋各加各的；非法值按 0 处理 */
function absorbUsage(target: ModelCallUsage, incoming: unknown): void {
  if (!incoming || typeof incoming !== 'object') return
  const usage = incoming as Record<string, unknown>
  target.inputTokens += tokenCount(usage.inputTokens)
  target.outputTokens += tokenCount(usage.outputTokens)
  target.cacheReadTokens += tokenCount(usage.cacheReadTokens)
  target.cacheWriteTokens += tokenCount(usage.cacheWriteTokens)
}

/* ── 四、信号合成：分清"用户取消"与"本地超时" ───────────────────── */

/** 合成信号的句柄：timedOut 是判断失败码的唯一依据，dispose 必须调用 */
interface SignalGuard {
  signal: AbortSignal
  /** 是我们自己的超时计时器触发的（对外部取消必须返回 false） */
  timedOut(): boolean
  dispose(): void
}

/**
 * 把"外部取消"与"本地超时"合成一个 signal，并保留"到底是谁触发的"。
 * 这个事实决定失败码是 CANCELLED（不重试）还是 MODEL_TIMEOUT（可重试）。
 */
function guardSignals(external: AbortSignal | undefined, timeoutMs: number): SignalGuard {
  const controller = new AbortController()
  let expired = false
  const timer = setTimeout(() => {
    expired = true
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
    timedOut: () => expired,
    dispose: () => {
      clearTimeout(timer)
      external?.removeEventListener('abort', onAbort)
    },
  }
}

/* ── 五、流式读取：任何异常都转成 Result ──────────────────────────── */

/** 一次请求的产出：正文、用量、停止原因 */
interface AttemptValue {
  text: string
  usage: ModelCallUsage
  stopReason: 'stop' | 'max-tokens'
}

/** 流式请求参数：可选字段只在有值时写入，避免把空值传给宿主 */
function streamRequest(options: ModelCallOptions, maxTokens: number, signal: AbortSignal): LlmStreamOptions {
  const request: LlmStreamOptions = {
    provider: options.selection.provider,
    model: options.selection.model,
    messages: [{ role: 'user', content: [{ type: 'text', text: options.prompt }] }],
    maxTokens,
    signal,
    purpose: options.purpose,
  }
  if (options.system) request.system = options.system
  if (options.selection.reasoningEffort) request.reasoningEffort = options.selection.reasoningEffort
  return request
}

/** 读流过程中的累计状态：文本、用量、停止原因、宿主自己报告的终止原因 */
interface StreamState {
  text: string
  usage: ModelCallUsage
  stopReason: 'stop' | 'max-tokens'
  abortedByHost: Failure | null
  hostError: Failure | null
}

function emptyStreamState(): StreamState {
  return { text: '', usage: noUsage(), stopReason: 'stop', abortedByHost: null, hostError: null }
}

/** 处理一个流式分片：拼接文本、累加用量、把结束原因翻译成失败或停止原因 */
function absorbChunk(state: StreamState, chunk: LlmChunk): void {
  const record = chunk as {
    type?: unknown
    text?: unknown
    block?: unknown
    usage?: unknown
    reason?: unknown
  }

  switch (record.type) {
    case 'text-delta':
      if (typeof record.text === 'string' && record.text) state.text += record.text
      return

    case 'block-end': {
      // 有些宿主只在 block-end 汇总整段文本；已经有 delta 时以 delta 为准，避免重复拼接
      const block = record.block as { type?: unknown; text?: unknown } | undefined
      if (state.text.length === 0 && block?.type === 'text' && typeof block.text === 'string') {
        state.text = block.text
      }
      return
    }

    case 'usage':
      absorbUsage(state.usage, record.usage)
      return

    case 'finish': {
      const reason = record.reason as { kind?: unknown; failure?: Record<string, unknown> } | undefined
      if (reason?.kind === 'max-tokens') {
        state.stopReason = 'max-tokens'
      } else if (reason?.kind === 'aborted') {
        state.abortedByHost = failure('CANCELLED', '模型调用被中止', { retryable: false })
      } else if (reason?.kind === 'error') {
        const detail = reason.failure ?? {}
        state.hostError = classifyError({
          ...detail,
          message: typeof detail.message === 'string' ? detail.message : 'model error',
        })
      }
      return
    }

    default:
      // 思考增量、工具调用等其它分片一律忽略：本模块只要正文
      return
  }
}

/** 超时失败：带用途与额度，便于日志定位是哪个调用 */
function timeoutFailure(purpose: string, maxTokens: number): Failure {
  return failure('MODEL_TIMEOUT', `模型调用超时（${purpose}，${maxTokens} tokens 额度）`, { retryable: true })
}

function cancelledFailure(purpose: string): Failure {
  return failure('CANCELLED', `模型调用被取消（${purpose}）`, { retryable: false })
}

/**
 * 发一次流式请求并读完。任何异常都转成 Failure，绝不向上抛。
 * 取消/超时的判定统一在 catch 与流结束处：宿主可能用 finish.reason 报告，也可能直接抛。
 */
async function runStream(
  options: ModelCallOptions,
  maxTokens: number,
  guard: SignalGuard,
): Promise<Result<AttemptValue, Failure>> {
  const llm: LlmService | undefined = options.ctx?.llm
  if (!llm || typeof llm.stream !== 'function') {
    return fail(failure('MODEL_UNAVAILABLE', '宿主没有提供 llm 服务', { retryable: false }))
  }

  const state = emptyStreamState()
  try {
    const stream = llm.stream(streamRequest(options, maxTokens, guard.signal))
    for await (const chunk of stream as AsyncIterable<LlmChunk>) {
      absorbChunk(state, chunk)
    }
  } catch (error) {
    // 用户取消优先于本地超时：哪怕同时发生，也按"用户要求停"报，不诱导上层重试
    if (options.signal?.aborted) return fail(cancelledFailure(options.purpose))
    if (guard.timedOut()) return fail(timeoutFailure(options.purpose, maxTokens))
    if (guard.signal.aborted) return fail(cancelledFailure(options.purpose))
    return fail(classifyError(error))
  }

  // 流正常结束也要复核：宿主可能中途 abort，却仍把 finish 事件发完
  if (guard.signal.aborted) {
    if (options.signal?.aborted) return fail(cancelledFailure(options.purpose))
    if (guard.timedOut()) return fail(timeoutFailure(options.purpose, maxTokens))
    return fail(cancelledFailure(options.purpose))
  }
  if (state.abortedByHost) return fail(state.abortedByHost)
  if (state.hostError) return fail(state.hostError)
  return ok({ text: state.text, usage: state.usage, stopReason: state.stopReason })
}

/* ── 六、可取消等待 ───────────────────────────────────────────────── */

/** 可被取消打断的等待：取消时立刻返回，让主循环检查 signal 后退出 */
function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve()
      return
    }

    let timer: ReturnType<typeof setTimeout> | null = null
    const finish = (): void => {
      if (timer !== null) clearTimeout(timer)
      signal?.removeEventListener('abort', finish)
      resolve()
    }

    timer = setTimeout(finish, Math.max(MIN_WAIT_MS, Math.floor(ms)))
    signal?.addEventListener('abort', finish, { once: true })
    // 兜底：signal 可能在"检查"与"挂监听"之间被取消，此时事件不会再触发
    if (signal?.aborted) finish()
  })
}

/* ── 七、调用循环：重试、加额度、收尾 ─────────────────────────────── */

/** 一次调用过程中累计的状态（含重试次数与已发请求数） */
interface CallProgress {
  totals: ModelCallUsage
  maxTokens: number
  requests: number
  errorRetries: number
  tokenEscalations: number
  lastFailure: Failure | null
}

/** 额度翻倍，但不超过硬上限 */
function doubledTokens(maxTokens: number): number {
  return Math.min(TOKENS_CEILING, maxTokens * 2)
}

/** 失败能否再试：取消与不可重试错误一律不试；普通错误只有一次机会 */
function canRetry(error: Failure, progress: CallProgress): boolean {
  if (error.code === 'CANCELLED' || !error.retryable) return false
  return progress.errorRetries < ERROR_RETRY_LIMIT
}

/** 重试前的等待：优先尊重服务端给的 Retry-After，其次按次数递增，并有上限 */
function retryWaitMs(error: Failure, progress: CallProgress): number {
  const suggested = error.retryAfterMs ?? RETRY_WAIT_MS * progress.errorRetries
  return Math.min(RETRY_WAIT_CEILING_MS, Math.max(MIN_WAIT_MS, Math.floor(suggested)))
}

/** 空正文：额度还没到顶就给一次加额度机会，否则如实失败 */
function handleEmptyText(
  options: ModelCallOptions,
  progress: CallProgress,
): { retry: boolean; failure: Failure } {
  const canGrow = progress.errorRetries < ERROR_RETRY_LIMIT && progress.maxTokens < TOKENS_CEILING
  if (canGrow) {
    progress.errorRetries += 1
    progress.maxTokens = doubledTokens(progress.maxTokens)
    return {
      retry: true,
      failure: failure('MODEL_EMPTY_OUTPUT', `模型没有返回正文（${options.purpose}），已加大额度重试`, {
        retryable: true,
      }),
    }
  }
  return {
    retry: false,
    failure: failure('MODEL_EMPTY_OUTPUT', `模型没有返回正文（${options.purpose}）`, {
      retryable: true,
      detail: { requests: progress.requests, maxTokens: progress.maxTokens },
    }),
  }
}

/** 要 JSON 却被截断：额度还能加就加额度，否则如实失败（绝不把半截交给解析器） */
function handleTruncatedJson(
  options: ModelCallOptions,
  progress: CallProgress,
): { retry: boolean; failure: Failure } {
  const canGrow = progress.tokenEscalations < TOKEN_ESCALATION_LIMIT && progress.maxTokens < TOKENS_CEILING
  if (canGrow) {
    progress.tokenEscalations += 1
    progress.maxTokens = doubledTokens(progress.maxTokens)
    return {
      retry: true,
      failure: failure('MODEL_BAD_OUTPUT', `输出被截断（${options.purpose}），已加大额度重试`, {
        retryable: true,
      }),
    }
  }
  return {
    retry: false,
    failure: failure('MODEL_BAD_OUTPUT', `输出被截断且额度已到上限（${options.purpose}）`, {
      retryable: false,
      detail: { requests: progress.requests, maxTokens: progress.maxTokens },
    }),
  }
}

/**
 * 调一次模型（含重试与额度翻倍）。绝不抛异常：失败一律返回 Result。
 * 成功时返回累计用量与请求次数（含被重试消耗的请求），调用方据此记账。
 */
export async function callModel(options: ModelCallOptions): Promise<Result<ModelCallResult, Failure>> {
  if (!options.selection?.provider || !options.selection.model) {
    return fail(failure('MODEL_UNAVAILABLE', '当前会话没有可用的模型选择', { retryable: false }))
  }
  if (options.signal?.aborted) return fail(failure('CANCELLED', '调用前已被取消', { retryable: false }))

  const progress: CallProgress = {
    totals: noUsage(),
    maxTokens: clampTokens(options.maxTokens),
    requests: 0,
    errorRetries: 0,
    tokenEscalations: 0,
    lastFailure: null,
  }
  const timeoutMs = clampTimeout(options.timeoutMs)

  while (progress.requests < REQUEST_CAP) {
    if (options.signal?.aborted) return fail(failure('CANCELLED', '模型调用被取消', { retryable: false }))

    const guard = guardSignals(options.signal, timeoutMs)
    let outcome: Result<AttemptValue, Failure>
    try {
      outcome = await runStream(options, progress.maxTokens, guard)
    } finally {
      guard.dispose()
    }
    progress.requests += 1

    if (!outcome.ok) {
      const error = outcome.error
      progress.lastFailure = error
      if (!canRetry(error, progress)) return fail(error)
      progress.errorRetries += 1
      await pause(retryWaitMs(error, progress), options.signal)
      continue
    }

    const value = outcome.value
    absorbUsage(progress.totals, value.usage)
    const empty = value.text.trim().length === 0
    const truncated = value.stopReason === 'max-tokens'

    if (empty) {
      // 空正文通常是额度被思考吃光：允许加额度重试一次，仍空就如实报 MODEL_EMPTY_OUTPUT
      const handled = handleEmptyText(options, progress)
      progress.lastFailure = handled.failure
      if (handled.retry) continue
      return fail(handled.failure)
    }

    if (truncated && options.expectJson) {
      const handled = handleTruncatedJson(options, progress)
      progress.lastFailure = handled.failure
      if (handled.retry) continue
      return fail(handled.failure)
    }

    return ok({
      text: value.text,
      usage: progress.totals,
      requests: progress.requests,
      // 不要求 JSON 时，截断的文本仍如实返回，但 stopReason 明确写 max-tokens，调用方自行决定
      stopReason: truncated ? 'max-tokens' : 'stop',
    })
  }

  return fail(
    progress.lastFailure ??
      failure('MODEL_BAD_OUTPUT', `模型调用失败（${options.purpose}）`, {
        retryable: true,
        detail: { requests: progress.requests },
      }),
  )
}
