// 调用编排：适配 → 调用 → 失败学习 → 改写 → 重试。
// 这是"越用越顺"的核心：每种失败都不是终点，而是一次能力修正。

import type { LlmMessage, LlmService, LlmUsage } from '../core/dsh-types.js'
import type { Failure } from '../core/errors.js'
import { fail } from '../core/result.js'
import type { Result } from '../core/result.js'
import type { ModelCapability } from './capability.js'
import { completeText } from './complete.js'
import { adaptRequest } from './protocol.js'
import type { Protocol } from './protocol.js'
import type { ModelRegistry } from './registry.js'

export interface RunnerDeps {
  llm: LlmService
  registry: ModelRegistry
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

export interface RunnerRequest {
  provider: string
  model: string
  messages: LlmMessage[]
  system?: string
  maxTokens?: number
  reasoningEffort?: string
  /** 显式给定的能力画像（例如刚探测过）；缺省用档案里的有效画像 */
  capability?: ModelCapability
  maxInputTokens?: number
  /** 输出格式校验：返回 false 时按"格式不合规"走修复梯（换更简单的协议重试） */
  validate?: (text: string) => boolean
}

export interface RunnerPolicy {
  timeoutMs?: number
  maxAttempts?: number
  backoffMs?: number
}

export interface RunnerOutcome {
  text: string
  protocol: Protocol
  attempts: number
  notes: string[]
  usage: LlmUsage | null
  latencyMs: number
}

const DEFAULT_BACKOFF_MS = 600
const MAX_BACKOFF_MS = 5_000

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.min(ms, MAX_BACKOFF_MS))))
}

export async function callAdapted(
  deps: RunnerDeps,
  request: RunnerRequest,
  policy: RunnerPolicy = {},
): Promise<Result<RunnerOutcome, Failure>> {
  const now = deps.now ?? Date.now
  const sleep = deps.sleep ?? defaultSleep
  const maxAttempts = Math.max(1, Math.floor(policy.maxAttempts ?? 3))
  const backoffMs = Math.max(0, Math.floor(policy.backoffMs ?? DEFAULT_BACKOFF_MS))

  const profile = deps.registry.ensure(request.provider, request.model, request.capability)
  const notes: string[] = []
  let maxInputTokens = request.maxInputTokens
  let forceSimpleLines = profile.quirks.prefersSimpleLines
  let lastFailure: Failure | null = null
  let attempts = 0

  // 推理型模型会把输出额度先花在"思考"上：额度不够时会出现"没有返回任何文字"。
  // 遇到这种情况就把额度翻倍重试（最多两次、上限 8192），而不是直接判失败。
  let outputBudget = request.maxTokens
  let budgetBoost = 0
  const baseOptions = {
    provider: request.provider,
    model: request.model,
    messages: request.messages,
    ...(request.system !== undefined ? { system: request.system } : {}),
    ...(request.reasoningEffort !== undefined ? { reasoningEffort: request.reasoningEffort } : {}),
  }

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    attempts = attempt + 1
    if (forceSimpleLines) deps.registry.learnQuirk(request.provider, request.model, { prefersSimpleLines: true })
    const capability = deps.registry.effectiveCapability(request.provider, request.model)
    const quirks = deps.registry.get(request.provider, request.model)?.quirks
    const adapted = adaptRequest({
      options: { ...baseOptions, ...(outputBudget !== undefined ? { maxTokens: outputBudget } : {}) },
      capability,
      ...(quirks !== undefined ? { quirks } : {}),
      ...(maxInputTokens !== undefined ? { maxInputTokens } : {}),
    })
    notes.push(...adapted.notes)

    const outcome = await completeText(deps.llm, adapted.options, {
      ...(policy.timeoutMs !== undefined ? { timeoutMs: policy.timeoutMs } : {}),
      now,
    })

    if (outcome.ok) {
      if (request.validate && !request.validate(outcome.value.text)) {
        const error = { code: 'MODEL_BAD_OUTPUT' as const, message: '模型输出未通过格式校验', publicMessage: '模型返回的内容格式不合规', retryable: true }
        lastFailure = error
        deps.registry.recordOutcome(request.provider, request.model, { ok: false, latencyMs: 0, errorCode: error.code })
        if (!forceSimpleLines) {
          forceSimpleLines = true
          deps.registry.learnQuirk(request.provider, request.model, { prefersSimpleLines: true })
          continue
        }
        break
      }
      deps.registry.recordOutcome(request.provider, request.model, {
        ok: true,
        latencyMs: outcome.value.latencyMs,
        errorCode: null,
      })
      deps.registry.persist()
      return {
        ok: true,
        value: {
          text: outcome.value.text,
          protocol: adapted.protocol,
          attempts,
          notes,
          usage: outcome.value.usage,
          latencyMs: outcome.value.latencyMs,
        },
      }
    }

    const error = outcome.error
    lastFailure = error
    deps.registry.recordOutcome(request.provider, request.model, {
      ok: false,
      latencyMs: 0,
      errorCode: error.code,
    })

    if (error.code === 'MODEL_UNSUPPORTED_PARAM') {
      // 错误信息不点名具体参数：按"最可能被拒"的顺序逐个去掉，下一轮自然生效
      if (adapted.options.reasoningEffort !== undefined) {
        deps.registry.learnQuirk(request.provider, request.model, { noReasoning: true })
      } else if (adapted.options.system !== undefined) {
        deps.registry.learnQuirk(request.provider, request.model, { noSystemRole: true })
      } else if (adapted.options.maxTokens !== undefined) {
        deps.registry.learnQuirk(request.provider, request.model, { noMaxTokens: true })
      } else {
        break
      }
      continue
    }

    if (error.code === 'MODEL_CONTEXT_OVERFLOW') {
      const current = maxInputTokens ?? Math.max(1_000, Math.floor(capability.contextWindow * 0.7))
      const next = Math.max(600, Math.floor(current * 0.55))
      if (next >= current) break
      maxInputTokens = next
      deps.registry.learnQuirk(request.provider, request.model, { maxSafeInputTokens: next })
      continue
    }

    if (error.code === 'MODEL_BAD_OUTPUT' && /max-tokens/i.test(error.message) && budgetBoost < 2 && outputBudget !== undefined && outputBudget < 8192) {
      budgetBoost += 1
      outputBudget = Math.min(8192, outputBudget * 2)
      notes.push(`模型把额度用在思考上：输出额度提升到 ${outputBudget}`)
      continue
    }

    if (error.code === 'MODEL_BAD_OUTPUT') {
      if (!forceSimpleLines) {
        forceSimpleLines = true
        deps.registry.learnQuirk(request.provider, request.model, { prefersSimpleLines: true })
        continue
      }
      break
    }

    if (error.code === 'MODEL_RATE_LIMITED') {
      if (attempt + 1 >= maxAttempts) break
      const wait = Math.min(error.retryAfterMs ?? backoffMs * (attempt + 1), MAX_BACKOFF_MS)
      await sleep(wait)
      continue
    }

    if (error.retryable && attempt + 1 < maxAttempts) {
      await sleep(backoffMs * 2 ** attempt)
      continue
    }

    break
  }

  deps.registry.persist()
  if (!lastFailure) return fail({ code: 'UNEXPECTED', message: '没有任何调用尝试', publicMessage: '没有执行模型调用', retryable: false })
  return fail(lastFailure)
}
