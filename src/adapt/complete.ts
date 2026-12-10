// 单次模型调用：把流式输出收敛成一段文本，附带真实用量与结束原因。
// 关键约束：永远有硬超时；任何异常都翻译成锁定的失败分类，绝不裸抛。

import type { LlmChunk, LlmService, LlmStreamOptions, LlmUsage } from '../core/dsh-types.js'
import { classifyError, failure } from '../core/errors.js'
import type { Failure } from '../core/errors.js'
import { fail, ok } from '../core/result.js'
import type { Result } from '../core/result.js'

export interface CompleteOutcome {
  text: string
  usage: LlmUsage | null
  finishKind: string
  latencyMs: number
}

interface RawChunk {
  type?: string
  text?: string
  block?: { type?: string; text?: string }
  usage?: LlmUsage
  reason?: { kind?: string; failure?: unknown }
}

export async function completeText(
  service: LlmService,
  options: LlmStreamOptions,
  config: { timeoutMs?: number; signal?: AbortSignal; now?: () => number } = {},
): Promise<Result<CompleteOutcome, Failure>> {
  const now = config.now ?? Date.now
  const timeoutMs = Math.max(1_000, Math.floor(config.timeoutMs ?? 20_000))
  const controller = new AbortController()
  const startedAt = now()

  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new Error('MODEL_TIMEOUT'))
  }, timeoutMs)

  const onExternalAbort = (): void => controller.abort(new Error('EXTERNAL_ABORT'))
  config.signal?.addEventListener('abort', onExternalAbort, { once: true })

  let text = ''
  let usage: LlmUsage | null = null
  let finishKind = 'missing'
  let failureFromStream: Failure | null = null

  try {
    for await (const raw of service.stream({ ...options, signal: controller.signal })) {
      const chunk = raw as LlmChunk & RawChunk
      switch (chunk.type) {
        case 'text-delta':
          if (typeof chunk.text === 'string') text += chunk.text
          break
        case 'block-end':
          if (!text && chunk.block?.type === 'text' && typeof chunk.block.text === 'string') text = chunk.block.text
          break
        case 'usage':
          if (chunk.usage) usage = chunk.usage
          break
        case 'finish': {
          finishKind = String(chunk.reason?.kind ?? 'unknown')
          if (finishKind === 'error' || finishKind === 'aborted') {
            failureFromStream = classifyError(chunk.reason?.failure ?? chunk.reason ?? new Error(finishKind))
          }
          break
        }
        default:
          break
      }
    }
  } catch (error) {
    if (timedOut) {
      return fail(failure('MODEL_TIMEOUT', `模型在 ${timeoutMs}ms 内没有完成响应`))
    }
    if (configuredAbort(config.signal)) {
      return fail(failure('MODEL_TIMEOUT', '调用被外部中止'))
    }
    return fail(classifyError(error))
  } finally {
    clearTimeout(timer)
    config.signal?.removeEventListener('abort', onExternalAbort)
  }

  const latencyMs = now() - startedAt
  if (failureFromStream) return fail(failureFromStream)
  if (!text.trim()) {
    return fail(failure('MODEL_BAD_OUTPUT', `模型没有返回任何文字（结束原因：${finishKind}）`))
  }
  return ok({ text, usage, finishKind, latencyMs })
}

function configuredAbort(signal: AbortSignal | undefined): boolean {
  return Boolean(signal?.aborted)
}
