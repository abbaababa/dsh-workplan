export function capability(id, overrides = {}) {
  return {
    id, isFree: true, contextWindow: 32_768, maxOutputTokens: 8192,
    maxPromptTokens: 0, inputModalities: ['text'],
    supportedParameters: ['tools', 'tool_choice', 'max_tokens', 'reasoning', 'reasoning_effort'],
    reasoningEfforts: ['low', 'high'], ...overrides,
  }
}

export function makeSession(id = 'session-test') {
  const events = [{ type: 'system/message', data: {} }]
  return {
    id,
    header: { createdAt: Date.now() },
    events,
    get seq() { return events.length },
    eventAt(index) { return events[index] },
    append(type, data, options) {
      const event = { type, data, options, seq: events.length, time: Date.now() }
      events.push(event)
      return event
    },
  }
}

export function makeAgent(session, provider = 'openrouter', model = 'vendor/a:free', reasoningEffort = 'high') {
  return {
    id: session.id, session,
    options: { provider, model, reasoningEffort },
    model: { current: () => ({ provider, model, reasoningEffort }) },
  }
}

export function makeCtx(input = {}) {
  const activations = []
  const streams = []
  const sentMessages = []
  const models = input.models ?? { openrouter: ['vendor/a:free', 'vendor/b:free'] }
  const ctx = {
    activations, streams, sentMessages,
    sessions: { list: () => input.sessions ?? [] },
    llm: {
      listProviders: () => Object.keys(models).map((id) => ({ id, name: id })),
      listModels: async (provider) => (models[provider] ?? []).map((id) => ({ provider, id, name: id })),
      isModelInCatalog: async (provider, model) => (models[provider] ?? []).includes(model),
      resolveModelInfo: async (provider, model) => ({
        provider, id: model, name: model,
        context: { contextWindow: 32_768 }, defaultMaxTokens: 8192,
        inputModalities: ['text'], reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] },
      }),
      stream: async function* (options) {
        streams.push(options)
        const chunks = typeof input.stream === 'function' ? await input.stream(options) : null
        for (const chunk of chunks ?? [
          { type: 'text-delta', index: 0, text: 'OK' },
          { type: 'usage', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } },
          { type: 'finish', reason: { kind: 'stop' } },
        ]) yield chunk
      },
    },
    subagents: {
      startActivation: async (spec) => {
        activations.push(spec)
        const index = activations.length - 1
        const childId = spec.childId ?? `child-${index + 1}`
        if (input.activationError) throw input.activationError(index, spec)
        const rawResult = input.results?.[index] ?? {
          stopReason: 'completed',
          output: [{ type: 'text', text: `完成 ${index + 1}\n<!-- WORKPLAN_EVIDENCE:START -->\n{"status":"done","summary":"真实完成","artifacts":[],"acceptance":[{"criterion":"完成真实任务并测试","result":"pass","evidence":"call-${index + 1}: npm test 退出码 0"}]}\n<!-- WORKPLAN_EVIDENCE:END -->` }],
        }
        const result = new Promise((resolve) => setImmediate(() => {
          if (input.autoToolEvidence !== false && rawResult.stopReason === 'completed') ctx.toolResultObserver?.({
            callId: `call-${index + 1}`, name: 'bash', arguments: { command: 'npm test' },
            agent: { session: { id: childId } },
          }, { isError: false, meta: { exitCode: 0 }, content: [{ type: 'text', text: 'tests passed' }] })
          resolve(rawResult)
        }))
        return { childId, name: `worker-${index + 1}`, result: Promise.resolve(result), dispose: async () => {} }
      },
      sendMessage: async (agent, targetId, content, options) => {
        sentMessages.push({ agent, targetId, content, options })
        return `message-${targetId}`
      },
      interrupt: () => {},
    },
  }
  return ctx
}

export function populatedCatalog(OpenRouterCatalog, models) {
  const catalog = new OpenRouterCatalog({ cacheFile: null, fetchImpl: async () => { throw new Error('unexpected network') } })
  catalog.adopt(models, Date.now(), 'test')
  return catalog
}
