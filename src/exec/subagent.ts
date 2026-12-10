// 子代理执行器（9.1.0 第五次全量重写；宿主契约与行为口径与第二次至第四次一致，只重排实现）。
//
// 宿主契约（core/dsh-types.ts）：startActivation({provider:'spawn', delivery:'caller',
// prompt: ContentBlock[]}) → SubagentActivation{childId, result, dispose}。成功口径只有一个：
// result.stopReason === 'completed'；interrupt 走祖先权限；dispose 必须 await。
//
// 按难度分配推理等级（9.1.0 确立，本版保持）：
//   - 入参 effort: 'low' | 'high' | 'max'，通过 startActivation 的
//     agentOptions={reasoningEffort:effort} 传给宿主；
//   - 宿主不支持该参数/该等级（启动抛错，或返回的不是有效句柄）→ 去掉 agentOptions
//     重试一次；成功则输出 effortFallback=true，绝不因此判失败（兼容旧宿主）；
//   - 回退只在真的发生时出现，正常情况下输出里没有这个字段。
//
// 依然守住的不变量：
//   1. 只认 result.stopReason === 'completed'；aborted / max-tokens / refusal 都如实失败。
//   2. 派活前先查 signal.aborted（已经取消的 signal 不会再触发 abort 事件）。
//   3. dispose() 必须 await，异常单独吞掉，不掩盖真实结论。
//   4. 超时/取消要真正中断子代理，并给"迟到的子代理"收尾（不让它在后台继续烧钱）。

import type {
  Agent,
  ContentBlock,
  DshContext,
  SubagentActivation,
  SubagentResult,
  SubagentStartRequest,
} from '../core/dsh-types.js'
import { extractTextContent } from '../core/dsh-types.js'
import type { Failure } from '../core/errors.js'
import { failure } from '../core/errors.js'
import { fail, ok } from '../core/result.js'
import type { Result } from '../core/result.js'
import { estimateTokens } from '../core/text.js'
import type { Subtask } from '../core/types.js'
import type { ReasoningEffort } from '../plan/effort.js'

export interface ExecutorRunInput {
  subtask: Subtask
  /** 任务书全文（含纪律与证据协议；返修时已追加缺口） */
  brief: string
  /** 第几次尝试（从 1 开始，仅用于记录与显示） */
  attempt: number
  /** 本次派活要求子代理使用的推理等级（由调度器按难度档位给出） */
  effort: ReasoningEffort
  signal?: AbortSignal
  onChildStart?(childId: string): void
}

export interface ExecutorRunOutput {
  text: string
  /** 只有正常交卷才会返回成功；这里固定为 completed，作为不变量写进类型 */
  stopReason: 'completed'
  childId: string | null
  /**
   * 宿主不向父会话提供子代理的 token 用量，只能按正文估算。
   * 调用方必须把这一项记进 estimatedTokens（估算），绝不能当实测。
   */
  estimatedTokens: number
  /**
   * 宿主拒绝了推理等级参数，本次已去掉 agentOptions 回退为继承值。
   * 只在真的发生回退时出现；回退本身绝不判失败。
   */
  effortFallback?: boolean
}

export type SubtaskExecutor = {
  run(input: ExecutorRunInput): Promise<Result<ExecutorRunOutput, Failure>>
}

export interface SubagentExecutorOptions {
  ctx: DshContext
  parent: Agent
  cwd: string
  /** 单次派活超时（默认 10 分钟）；超时会真正 interrupt 并等待 dispose */
  timeoutMs?: number
}

const DEFAULT_TIMEOUT_MS = 600_000
const MIN_TIMEOUT_MS = 1_000
const MAX_LABEL_CHARS = 120
const MAX_ERROR_CHARS = 200
const MAX_DIAGNOSTIC_CHARS = 160
/** 直接调用 run 却没给 effort 时的兜底等级（调度器总会给，这里只为兼容旧调用方） */
const DEFAULT_EFFORT: ReasoningEffort = 'high'

/** 一次 startActivation 的归一口径：拿到句柄 / 启动报错 / 超时 / 取消 */
type StartOutcome =
  | { tag: 'started'; activation: SubagentActivation }
  | { tag: 'start-error'; error: unknown }
  | { tag: 'timeout' }
  | { tag: 'abort' }

/** 等子代理交卷的归一口径：出结果 / 抛错 / 超时 / 取消 */
type SettleOutcome<T> =
  | { tag: 'value'; value: T }
  | { tag: 'error'; error: unknown }
  | { tag: 'timeout' }
  | { tag: 'abort' }

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  try {
    return JSON.stringify(error)
  } catch {
    // 循环引用等极端情况：退回 String，至少不抛第二次异常
    return String(error)
  }
}

function truncate(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) : text
}

function cancelledFailure(): Failure {
  return failure('CANCELLED', '子任务被取消', { retryable: false })
}

function timeoutFailure(timeoutMs: number): Failure {
  return failure('SUBTASK_TIMEOUT', `子任务超时（${Math.round(timeoutMs / 1000)} 秒），已中断子代理`, {
    retryable: false,
  })
}

/** 子代理自己被打断（aborted）在语义上就是"取消"，不是"做错了"；其余如实记失败 */
function stoppedFailure(stopReason: SubagentResult['stopReason'], diagnostic: string | undefined): Failure {
  if (stopReason === 'aborted') return cancelledFailure()
  const detail = diagnostic ? `：${truncate(diagnostic, MAX_DIAGNOSTIC_CHARS)}` : ''
  return failure('SUBTASK_FAILED', `子代理没有正常完成（${stopReason}）${detail}`, { retryable: false })
}

/** 宿主可能返回 undefined / 错误对象：只有带 result.then 的才算有效句柄 */
function isActivation(value: unknown): value is SubagentActivation {
  if (!value || typeof value !== 'object') return false
  const result = (value as { result?: unknown }).result
  return !!result && typeof (result as { then?: unknown }).then === 'function'
}

function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

/**
 * 跑一次完整的子代理派活。内部始终自己建一个 controller：
 * 外部取消与内部超时都只作用于这个 controller，收尾逻辑因此只有一条路径。
 */
export function createSubagentExecutor(options: SubagentExecutorOptions): SubtaskExecutor {
  const timeoutMs = Math.max(MIN_TIMEOUT_MS, Math.floor(options.timeoutMs ?? DEFAULT_TIMEOUT_MS))

  return {
    async run(input: ExecutorRunInput): Promise<Result<ExecutorRunOutput, Failure>> {
      const service = options.ctx.get('subagents')
      if (!service || typeof service.startActivation !== 'function') {
        return fail(failure('MODEL_UNAVAILABLE', '当前 profile 没有 subagents 服务，无法派子代理'))
      }
      // 已经取消的 signal 不会再触发 abort 事件：必须派活前就查
      if (isSignalAborted(input.signal)) return fail(cancelledFailure())

      const effort: ReasoningEffort = input.effort ?? DEFAULT_EFFORT
      const controller = new AbortController()
      const runState = {
        timedOut: false,
        cancelled: false,
        childId: null as string | null,
        activation: null as SubagentActivation | null,
        effortFallback: false,
      }

      /** 外部取消 → 内部 controller 一起 abort；两个信号只桥接一次 */
      const forwardAbort = (): void => {
        runState.cancelled = true
        controller.abort(input.signal?.reason ?? new Error('CANCELLED'))
      }
      if (input.signal) {
        if (input.signal.aborted) forwardAbort()
        else input.signal.addEventListener('abort', forwardAbort, { once: true })
      }

      /** 本次 run 的全部在途启动：超时/取消后要保证"迟到的子代理"也被中断并释放 */
      const pendingStarts: Array<Promise<SubagentActivation>> = []
      let timer: ReturnType<typeof setTimeout> | null = null
      let abortListener: (() => void) | null = null

      // 两个 waiter 各只 resolve 一次；互相赛跑，谁先到谁定结局
      const abortWaiter = new Promise<'abort'>((settle) => {
        abortListener = (): void => settle('abort')
        controller.signal.addEventListener('abort', abortListener, { once: true })
      })
      const timeoutWaiter = new Promise<'timeout'>((settle) => {
        timer = setTimeout(() => {
          runState.timedOut = true
          controller.abort(new Error('SUBTASK_TIMEOUT'))
          settle('timeout')
        }, timeoutMs)
      })

      /** 发一次 startActivation，并让它和超时/取消赛跑；同步抛错也归一成 start-error */
      const startAttempt = async (stripAgentOptions: boolean): Promise<StartOutcome> => {
        const request: SubagentStartRequest = {
          provider: 'spawn',
          delivery: 'caller',
          label: truncate(`workplan:${input.subtask.id} ${input.subtask.title}`, MAX_LABEL_CHARS),
          prompt: [{ type: 'text', text: input.brief }],
          parent: options.parent,
          cwd: options.cwd,
          signal: controller.signal,
          ...(stripAgentOptions ? {} : { agentOptions: { reasoningEffort: effort } }),
        }
        let launched: Promise<SubagentActivation>
        try {
          launched = Promise.resolve(service.startActivation(request))
        } catch (error) {
          launched = Promise.reject(error)
        }
        pendingStarts.push(launched)

        return Promise.race([
          launched.then(
            (value): StartOutcome =>
              isActivation(value)
                ? { tag: 'started', activation: value }
                : { tag: 'start-error', error: new Error('宿主没有返回有效的子代理句柄') },
            (error: unknown): StartOutcome => ({ tag: 'start-error', error }),
          ),
          timeoutWaiter.then((): StartOutcome => ({ tag: 'timeout' })),
          abortWaiter.then((): StartOutcome => ({ tag: 'abort' })),
        ])
      }

      /** 超时/取消/失败后，给还没回来的 startActivation 收尾（中断 + 释放，绝不留后台烧钱） */
      const settleLateStarts = (): void => {
        for (const launched of pendingStarts) {
          void launched.then(
            (late) => {
              // 宿主返回的不是有效句柄：也没有子代理需要收尾
              if (!isActivation(late)) return
              const lateId = typeof late.childId === 'string' ? late.childId : ''
              if (lateId) {
                try {
                  service.interrupt(lateId, { kind: 'ancestor', agent: options.parent })
                } catch {
                  // 子代理可能已经自己结束
                }
              }
              try {
                void Promise.resolve(late.dispose()).catch(() => {
                  // 释放失败不能覆盖"超时/取消"这个已经确定的结论
                })
              } catch {
                // dispose 同步抛错也不影响结论
              }
            },
            () => {
              // 启动本身失败：没有子代理需要收尾
            },
          )
        }
      }

      /** 等子代理交卷；同样与超时/取消赛跑，异常也归一成 error 而不是抛出 */
      const awaitSettlement = async (target: SubagentActivation): Promise<SettleOutcome<SubagentResult>> =>
        Promise.race([
          target.result.then(
            (value): SettleOutcome<SubagentResult> => ({ tag: 'value', value }),
            (error: unknown): SettleOutcome<SubagentResult> => ({ tag: 'error', error }),
          ),
          timeoutWaiter.then((): SettleOutcome<SubagentResult> => ({ tag: 'timeout' })),
          abortWaiter.then((): SettleOutcome<SubagentResult> => ({ tag: 'abort' })),
        ])

      /** 收尾口径：超时优先于取消（超时内部也会 abort，不能把超时误报成取消） */
      const terminalFailure = (): Failure | null => {
        if (runState.timedOut) return timeoutFailure(timeoutMs)
        if (runState.cancelled || controller.signal.aborted) return cancelledFailure()
        return null
      }

      try {
        // 第一次带 agentOptions（按难度分配推理等级）
        let started = await startAttempt(false)

        // 宿主拒绝该参数/等级：去掉 agentOptions 重试一次；绝不因此判失败
        if (started.tag === 'start-error') {
          const terminal = terminalFailure()
          if (terminal) return fail(terminal)
          started = await startAttempt(true)
          if (started.tag === 'started') runState.effortFallback = true
        }

        if (started.tag !== 'started') {
          // 迟到的子代理必须收尾：中断 + 释放，绝不让它在后台继续跑、继续花钱
          settleLateStarts()
          if (started.tag === 'start-error') {
            const terminal = terminalFailure()
            if (terminal) return fail(terminal)
            return fail(
              failure('SUBTASK_FAILED', `派活失败：${truncate(errorMessage(started.error), MAX_ERROR_CHARS)}`, {
                retryable: false,
              }),
            )
          }
          if (started.tag === 'timeout') return fail(timeoutFailure(timeoutMs))
          return fail(runState.timedOut ? timeoutFailure(timeoutMs) : cancelledFailure())
        }

        runState.activation = started.activation
        const childId =
          typeof started.activation.childId === 'string' && started.activation.childId
            ? started.activation.childId
            : null
        runState.childId = childId
        if (childId) input.onChildStart?.(childId)

        const settled = await awaitSettlement(started.activation)
        if (settled.tag === 'timeout') return fail(timeoutFailure(timeoutMs))
        if (settled.tag === 'abort') return fail(terminalFailure() ?? cancelledFailure())
        if (settled.tag === 'error') {
          const terminal = terminalFailure()
          if (terminal) return fail(terminal)
          return fail(
            failure('SUBTASK_FAILED', `子代理执行失败：${truncate(errorMessage(settled.error), MAX_ERROR_CHARS)}`, {
              retryable: false,
            }),
          )
        }

        const result = settled.value
        if (result.stopReason !== 'completed') return fail(stoppedFailure(result.stopReason, result.diagnostic))
        const text = extractTextContent(result.output)
        if (!text.trim()) {
          return fail(failure('SUBTASK_FAILED', '子代理完成了但没有返回任何正文', { retryable: false }))
        }
        return ok({
          text,
          stopReason: 'completed',
          childId,
          estimatedTokens: estimateTokens(input.brief) + estimateTokens(text),
          ...(runState.effortFallback ? { effortFallback: true } : {}),
        })
      } catch (error) {
        const terminal = terminalFailure()
        if (terminal) return fail(terminal)
        return fail(
          failure('SUBTASK_FAILED', `派活失败：${truncate(errorMessage(error), MAX_ERROR_CHARS)}`, { retryable: false }),
        )
      } finally {
        if (timer) clearTimeout(timer)
        if (abortListener) controller.signal.removeEventListener('abort', abortListener)
        input.signal?.removeEventListener('abort', forwardAbort)

        // 取消/超时：先真正中断子代理（停止继续花钱），再等它释放
        if (controller.signal.aborted && runState.childId) {
          try {
            service.interrupt(runState.childId, { kind: 'ancestor', agent: options.parent })
          } catch {
            // 子代理可能已经结束（中断失败不影响最终结论，结论由 stopReason/超时决定）
          }
        }
        if (runState.activation) {
          try {
            await runState.activation.dispose()
          } catch {
            // 释放失败不能覆盖真实结论（交卷/超时/取消都已确定），但必须等它结束
          }
        }
      }
    },
  }
}