import { adaptHandBuiltOptions } from './budget.js'
import { isOpenRouterProvider, modelId, providerId } from './catalog.js'
import { classifyFailure, publicFailure } from './errors.js'

const PROBE_TIMEOUT_MS = 45_000

function renderProbeOutput(value) {
  const summary = value.ok
    ? `实测成功：${value.provider}/${value.model}｜正文 ${value.text.length} 字｜输出预算 ${value.budget.maxTokens}｜${value.elapsedMs ?? 0}ms`
    : `实测未通过：${value.provider ?? ''}/${value.model ?? ''}｜${value.error ?? '未知错误'}｜${value.finishKind ?? 'no-finish'}｜${value.failureClass ?? 'unknown'}｜${value.elapsedMs ?? 0}ms`
  return [{ type: 'text', text: summary }]
}

export function createAdaptiveProbeTool(runtime) {
  return {
    name: 'dsh_workplan_adaptive_probe',
    description: '仅诊断时使用：对一个已配置且官方确认免费的 OpenRouter 模型发起一次小请求；不重试、不连发、不读取密钥。',
    parameters: {
      type: 'object',
      properties: {
        provider: { type: 'string' },
        model: { type: 'string' },
        maxTokens: { type: 'integer', minimum: 1, maximum: 512 },
        reasoningEffort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'] },
      },
      required: ['model'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: { ok: { type: 'boolean' } },
        required: ['ok'],
        additionalProperties: true,
      },
      render: (_args, value) => renderProbeOutput(value),
    },
    async execute(args, exec) {
      const at = Date.now()
      const session = exec?.agent?.session
      if (session?.header?.parentSession || session?.header?.origin === 'subagent') {
        return { ok: false, error: '仅根会话可执行诊断', at }
      }

      const selection = exec?.agent?.model?.current?.()
      const explicitProvider = Boolean(args?.provider)
      let provider = String(args?.provider ?? selection?.provider ?? '').trim()
      const model = String(args?.model ?? modelId(selection) ?? '').trim()

      if (!isOpenRouterProvider(provider)) {
        return { ok: false, provider, model, error: '只允许 OpenRouter 路由', at }
      }

      await runtime.catalog.load()
      const capability = runtime.catalog.get(model)
      if (!capability?.isFree) {
        return { ok: false, provider, model, error: '官方目录未确认该模型免费；未发请求', at }
      }

      const ctx = runtime.engine.ctx
      let configured = false
      try {
        configured = typeof ctx.llm?.isModelInCatalog === 'function'
          ? await ctx.llm.isModelInCatalog(provider, model) === true
          : (await runtime.catalog.configuredModels(ctx, provider)).includes(model)
      } catch (cause) {
        const info = publicFailure(cause)
        return { ok: false, provider, model, finishKind: 'not-configured', error: info.message, detail: info.detail, failureClass: info.kind, at }
      }

      if (!configured && !explicitProvider) {
        const providers = (await ctx.llm?.listProviders?.()) ?? []
        for (const row of Array.isArray(providers) ? providers : []) {
          const candidate = providerId(row)
          if (!isOpenRouterProvider(candidate) || candidate === provider) continue
          try {
            if (await ctx.llm.isModelInCatalog(candidate, model) === true) {
              provider = candidate
              configured = true
              break
            }
          } catch { /* try next provider */ }
        }
      }

      if (!configured) {
        return { ok: false, provider, model, finishKind: 'not-configured', error: '模型未配置进当前 DSH；未发请求', at }
      }

      const runtimeInfo = await runtime.catalog.runtimeInfo(ctx, provider, model)
      const adapted = adaptHandBuiltOptions({
        provider,
        model,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Reply with exactly OK.' }] }],
        maxTokens: Math.max(1, Math.min(512, Math.floor(Number(args?.maxTokens) || 64))),
        ...(args?.reasoningEffort ? { reasoningEffort: args.reasoningEffort } : {}),
      }, { capability, runtimeInfo, role: 'probe' })

      const controller = new AbortController()
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        const err = new Error('PROBE_TIMEOUT')
        err.code = 'PROBE_TIMEOUT'
        err.publicMessage = '诊断超过 45 秒，已主动中止'
        controller.abort(err)
      }, PROBE_TIMEOUT_MS)

      const onAbort = () => controller.abort(exec?.signal?.reason)
      exec?.signal?.addEventListener?.('abort', onAbort, { once: true })

      let visible = ''
      let reasoningChars = 0
      let finishKind = 'missing'
      let failure = null
      let usage

      try {
        for await (const chunk of ctx.llm.stream({ ...adapted.options, signal: controller.signal })) {
          if (chunk?.type === 'text-delta') visible += chunk.text ?? ''
          if (chunk?.type === 'reasoning-delta') reasoningChars += String(chunk.text ?? '').length
          if (chunk?.type === 'block-end' && !visible && chunk.block?.type === 'text') visible = chunk.block.text ?? ''
          if (chunk?.type === 'usage') usage = chunk.usage
          if (chunk?.type === 'finish') {
            finishKind = String(chunk.reason?.kind ?? 'unknown')
            if (finishKind === 'error' || finishKind === 'aborted') {
              failure = chunk.reason?.failure ?? chunk.reason
            }
          }
        }

        const normalFinish = finishKind === 'stop' || finishKind === 'completed' || finishKind === 'max-tokens'
        const ok = normalFinish && visible.trim().length > 0

        return {
          ok,
          provider,
          model,
          at,
          elapsedMs: Date.now() - at,
          finishKind,
          text: visible.slice(0, 200),
          thinkingChars: reasoningChars,
          budget: adapted.budget,
          usage,
          modelCapabilities: capability,
          ...(ok ? {} : {
            error: timedOut
              ? '诊断超过 45 秒，已主动中止'
              : failure
                ? publicFailure(failure).message
                : finishKind === 'max-tokens'
                  ? publicFailure({ stopReason: finishKind }).message
                  : reasoningChars > 0
                    ? '只有思考内容，没有可见正文'
                    : '模型没有返回可见正文',
            failureClass: timedOut
              ? 'timeout'
              : failure
                ? classifyFailure(failure)
                : finishKind === 'max-tokens'
                  ? 'max-tokens'
                  : 'empty-response',
          }),
        }
      } catch (cause) {
        const info = publicFailure(cause)
        return {
          ok: false,
          provider,
          model,
          at,
          elapsedMs: Date.now() - at,
          finishKind,
          text: '',
          thinkingChars: reasoningChars,
          budget: adapted.budget,
          error: timedOut ? '诊断超过 45 秒，已主动中止' : info.message,
          detail: info.detail,
          failureClass: timedOut ? 'timeout' : info.kind,
        }
      } finally {
        clearTimeout(timer)
        exec?.signal?.removeEventListener?.('abort', onAbort)
      }
    },
  }
}
