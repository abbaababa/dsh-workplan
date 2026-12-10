// 子代理执行器（9.1.0 重写）。
//
// 9.0.0 的病根：
//   1. 只读 output 文本，从不读 stopReason：aborted/partial 的结果也可能被当成"交卷"。
//   2. 外部取消依赖事件监听，已经 abort 的 signal 不会再触发 → 子代理照跑 10 分钟。
//   3. dispose() 返回 Promise 却被当同步调用，超时/取消时可能产生未处理拒绝。
//   4. maxDepth 写死为 1（绝对深度），父代理只要在深度 ≥1 就全部启动失败。
//
// 9.1.0：只用宿主官方契约（startActivation / result.stopReason / dispose），
// 取消与超时都会真的中断子代理，并等待释放完成。

import type { Agent, DshContext, SubagentResult } from '../core/dsh-types.js'
import { extractTextContent } from '../core/dsh-types.js'
import type { Failure } from '../core/errors.js'
import { failure } from '../core/errors.js'
import { fail, ok } from '../core/result.js'
import type { Result } from '../core/result.js'
import { estimateTokens } from '../core/text.js'
import type { Subtask } from '../core/types.js'

export interface ExecutorRunInput {
  subtask: Subtask
  brief: string
  attempt: number
  signal?: AbortSignal
  onChildStart?(childId: string): void
}

export interface ExecutorRunOutput {
  text: string
  stopReason: SubagentResult['stopReason']
  childId: string | null
  /** 宿不给子代理用量，只能估算；调用方必须如实标"估算" */
  estimatedTokens: number
}

export type SubtaskExecutor = {
  run(input: ExecutorRunInput): Promise<Result<ExecutorRunOutput, Failure>>
}

export interface SubagentExecutorOptions {
  ctx: DshContext
  parent: Agent
  cwd: string
  timeoutMs?: number
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, onTimeout: () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      onTimeout()
      reject(new Error('SUBTASK_TIMEOUT'))
    }, Math.max(5_000, timeoutMs))
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

export function createSubagentExecutor(options: SubagentExecutorOptions): SubtaskExecutor {
  const timeoutMs = Math.max(5_000, options.timeoutMs ?? 600_000)

  return {
    async run(input: ExecutorRunInput): Promise<Result<ExecutorRunOutput, Failure>> {
      const service = options.ctx.get('subagents')
      if (!service || typeof service.startActivation !== 'function') {
        return fail(failure('MODEL_UNAVAILABLE', '当前 profile 没有 subagents 服务，无法派子代理'))
      }
      if (input.signal?.aborted) return fail(failure('CANCELLED', '派活前已被取消', { retryable: false }))

      const controller = new AbortController()
      const onAbort = (): void => controller.abort(input.signal?.reason ?? new Error('CANCELLED'))
      if (input.signal) {
        if (input.signal.aborted) controller.abort(input.signal.reason)
        else input.signal.addEventListener('abort', onAbort, { once: true })
      }

      let childId: string | null = null
      let activation: { childId?: string; result?: Promise<SubagentResult>; dispose?: () => Promise<void> } | null = null
      try {
        activation = await service.startActivation({
          provider: 'spawn',
          label: `workplan:${input.subtask.id} ${input.subtask.title}`.slice(0, 120),
          prompt: [{ type: 'text', text: input.brief }],
          parent: options.parent,
          cwd: options.cwd,
          signal: controller.signal,
          delivery: 'caller',
        })
        childId = activation.childId ?? null
        if (childId) input.onChildStart?.(childId)

        const result = await withTimeout(
          activation.result ?? Promise.reject(new Error('子代理没有返回 result')),
          timeoutMs,
          () => {
            controller.abort(new Error('SUBTASK_TIMEOUT'))
          },
        )

        const text = extractTextContent(result.output)
        if (result.stopReason !== 'completed') {
          const reason = result.diagnostic ? `：${String(result.diagnostic).slice(0, 160)}` : ''
          return fail(
            failure(result.stopReason === 'aborted' ? 'CANCELLED' : 'SUBTASK_FAILED', `子代理未正常完成（${result.stopReason}）${reason}`, {
              retryable: false,
              detail: { stopReason: result.stopReason },
            }),
          )
        }
        if (!text.trim()) {
          return fail(failure('SUBTASK_FAILED', '子代理没有返回任何正文', { retryable: false }))
        }
        return ok({
          text,
          stopReason: result.stopReason,
          childId,
          estimatedTokens: estimateTokens(input.brief) + estimateTokens(text),
        })
      } catch (error) {
        if (controller.signal.aborted) {
          const timedOut = controller.signal.reason instanceof Error && controller.signal.reason.message === 'SUBTASK_TIMEOUT'
          return fail(
            timedOut
              ? failure('SUBTASK_TIMEOUT', `子任务超时（${Math.round(timeoutMs / 1000)} 秒）`, { retryable: false })
              : failure('CANCELLED', '子任务被取消', { retryable: false }),
          )
        }
        const message = error instanceof Error ? error.message : String(error)
        return fail(failure('SUBTASK_FAILED', `派活失败：${message.slice(0, 200)}`, { retryable: false }))
      } finally {
        input.signal?.removeEventListener('abort', onAbort)
        // 取消/超时后必须显式中断并等待释放，否则子代理会继续跑、继续花钱
        if (controller.signal.aborted && childId) {
          try {
            service.interrupt(childId, { kind: 'ancestor', agent: options.parent })
          } catch {
            // 子代理可能已经结束
          }
        }
        try {
          await activation?.dispose?.()
        } catch {
          // 释放失败不应影响主流程（子代理已经结束）
        }
      }
    },
  }
}