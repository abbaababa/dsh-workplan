import test from 'node:test'
import assert from 'node:assert/strict'

process.env.DSH_WORKPLAN_DISABLE_QUIRKS_DISK = '1'

const catalog = await import('../lib/model-catalog.js')
const policy = await import('../lib/request-policy.js')
const free = await import('../lib/openrouter-free.js')
const adaptive = await import('../lib/adaptive-request.js')
const { createAdaptiveProbeTool } = await import('../lib/adaptive-probe.js')

const payload = {
  data: [
    {
      id: 'liquid/lfm-3-1.7b:free',
      context_length: 262144,
      architecture: { input_modalities: ['text'] },
      supported_parameters: ['max_tokens', 'reasoning', 'tools', 'tool_choice', 'response_format'],
      reasoning: { mandatory: true },
      top_provider: { context_length: 262144, max_completion_tokens: 8192 },
      pricing: { prompt: '0', completion: '0' },
    },
    {
      id: 'vendor/large:free',
      context_length: 1000000,
      architecture: { input_modalities: ['text', 'image'] },
      supported_parameters: ['max_tokens', 'tools', 'tool_choice'],
      top_provider: { context_length: 1000000, max_completion_tokens: 65536 },
      pricing: { prompt: '0', completion: '0' },
    },
    {
      id: 'vendor/paid',
      context_length: 999999,
      supported_parameters: ['max_tokens', 'tools'],
      top_provider: { context_length: 999999, max_completion_tokens: 999999 },
      pricing: { prompt: '0.000001', completion: '0.000002' },
    },
    {
      id: 'openrouter/free',
      context_length: 200000,
      supported_parameters: ['max_tokens', 'tools'],
      top_provider: { context_length: 200000, max_completion_tokens: 8192 },
      pricing: { prompt: '0', completion: '0' },
    },
    {
      id: 'vendor/tiny:free',
      context_length: 4096,
      supported_parameters: ['max_tokens'],
      top_provider: { context_length: 4096, max_completion_tokens: 512 },
      pricing: { prompt: '0', completion: '0' },
    },
    {
      id: 'scaledown/toolcall:free',
      context_length: 1000000,
      supported_parameters: ['tools', 'tool_choice'],
      top_provider: { context_length: 1000000, max_completion_tokens: 900000 },
      pricing: { prompt: '0', completion: '0' },
    },
  ],
}

const endpointsPayload = {
  data: {
    id: 'liquid/lfm-3-1.7b:free',
    endpoints: [
      {
        tag: 'provider-a', status: 'online', context_length: 262144,
        max_prompt_tokens: 200000, max_completion_tokens: 8192,
        supported_parameters: ['max_tokens', 'reasoning', 'tools', 'tool_choice', 'response_format'],
      },
      {
        tag: 'provider-b', status: 'online', context_length: 131072,
        max_prompt_tokens: 100000, max_completion_tokens: 4096,
        supported_parameters: ['max_tokens', 'tools'],
      },
    ],
  },
}

function response(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body }
}

async function loadCatalog(t, withEndpoints = true) {
  catalog.resetModelCatalog()
  free.resetOpenRouterFreeStateForTests()
  adaptive.resetAdaptiveRequestStateForTests()
  const urls = []
  catalog.setCatalogFetch(async (url) => {
    urls.push(url)
    if (url.includes('/endpoints')) {
      if (!withEndpoints) return response({}, 503)
      return response(endpointsPayload)
    }
    return response(payload)
  })
  await catalog.ensureModelCatalog({ force: true, cacheFile: null })
  t.after(() => {
    catalog.resetModelCatalog()
    free.resetOpenRouterFreeStateForTests()
    adaptive.resetAdaptiveRequestStateForTests()
  })
  return urls
}

test('request budgets use real per-model limits and never exceed a small model cap', async (t) => {
  await loadCatalog(t)
  const liquid = catalog.getCatalogCapability('liquid/lfm-3-1.7b:free')
  const root = policy.resolveRequestBudget({ capability: liquid, role: 'root', requestedMaxTokens: 128000 })
  assert.equal(root.maxTokens, 8192)
  assert.equal(root.catalogSource, 'official-catalog')
  assert.equal(root.estimatedCostUsd, 0)
  assert.ok(root.reasons.includes('output-clamped:128000->8192'))
  const planner = policy.resolveRequestBudget({ capability: liquid, role: 'planner', requestedMaxTokens: 128000 })
  assert.equal(planner.maxTokens, 4096)
  assert.equal(planner.maxInputTokens, 262144 - 4096 - 256)
  const tiny = policy.resolveRequestBudget({ capability: catalog.getCatalogCapability('vendor/tiny:free'), role: 'executor', requestedMaxTokens: 8192 })
  assert.equal(tiny.maxTokens, 512)
  assert.equal(tiny.maxInputTokens, 4096 - 512 - 256)
})

test('catalog never borrows paid base capabilities for an unknown free variant', async (t) => {
  await loadCatalog(t)
  assert.equal(catalog.getCatalogCapability('vendor/paid:free'), null)
  assert.equal(catalog.getCatalogCapability('vendor/paid').isFree, false)
  const paidCost = policy.estimateOpenRouterRequestCost({
    capability: catalog.getCatalogCapability('vendor/paid'), inputTokens: 1000, maxTokens: 500,
  })
  assert.ok(Math.abs(paidCost - 0.002) < 1e-12)
})

test('endpoint facts use data.endpoints and conservative cross-provider minima/intersection', async (t) => {
  const urls = await loadCatalog(t)
  const cap = await catalog.ensureCatalogCapability('liquid/lfm-3-1.7b:free')
  assert.ok(urls.some((url) => url.includes('lfm-3-1.7b%3Afree/endpoints')))
  assert.equal(cap.endpointCount, 2)
  assert.equal(cap.contextWindow, 131072)
  assert.equal(cap.maxPromptTokens, 100000)
  assert.equal(cap.maxOutputTokens, 4096)
  assert.equal(cap.supportsTools, 'yes')
  assert.equal(cap.supportsToolChoice, 'no')
  assert.equal(cap.supportsResponseFormat, 'no')
  const budget = policy.resolveRequestBudget({ capability: cap, role: 'planner' })
  assert.equal(budget.maxTokens, 4096)
  assert.equal(budget.maxInputTokens, 100000)
})

test('unsupported max_tokens is omitted and catalog misses use a bounded safe cap', async (t) => {
  await loadCatalog(t)
  const noMax = catalog.buildCatalogAdaptation('scaledown/toolcall:free', 'high', 50000, catalog.getCatalogCapability('scaledown/toolcall:free'))
  assert.equal(noMax.maxTokens, 0)
  const missing = catalog.buildCatalogAdaptation('unknown/model:free', 'high', 999999, null)
  assert.equal(missing.maxTokens, 8192)
  assert.equal(missing.catalogMiss, true)
})

test('402 metadata has separate recovery paths and downgrade is bounded to two attempts', () => {
  assert.equal(policy.classifyOpenRouterFailure({ status: 402, metadata: { limit_source: 'openrouter_credits', reason: 'weight_exceeds_budget' } }), 'affordability')
  assert.equal(policy.classifyOpenRouterFailure({ status: 402, metadata: { limit_source: 'openrouter_in_flight_budget', reason: 'in_flight_budget_exhausted' } }), 'rate-limit')
  assert.equal(policy.classifyOpenRouterFailure({ status: 402, metadata: { limit_source: 'openrouter_key_limit' } }), 'other')
  assert.equal(policy.classifyOpenRouterFailure({ status: 429, message: 'free-models-per-day: daily limit of 50 free requests' }), 'daily-free-quota')
  const base = { role: 'root', maxTokens: 8192, maxInputTokens: 100000, maxContextChars: 8000, estimatedInputTokens: 1000, estimatedCostUsd: 0, catalogSource: 'official-catalog', reasons: [] }
  const first = policy.downgradeForAffordability(base, { status: 402 }, 1)
  assert.equal(first.maxTokens, 4096)
  assert.equal(first.maxContextChars, 4000)
  const second = policy.downgradeForAffordability(first, { status: 402 }, 2)
  assert.equal(second.maxTokens, 2048)
  assert.equal(policy.downgradeForAffordability(second, { status: 402 }, 3), null)
  assert.equal(policy.downgradeForAffordability(base, { message: 'free-models-per-day daily limit' }, 1), null)
})

test('agent request controls cap existing root agents and retry generic 402 smaller', async (t) => {
  await loadCatalog(t)
  const listeners = new Map()
  const ctx = { on: (name, fn) => { listeners.set(name, fn); return () => listeners.delete(name) } }
  const dispose = adaptive.installAdaptiveRequestControls(ctx)
  t.after(dispose)
  const agent = { id: 'agent-1', model: { current: () => ({ provider: 'openrouter', model: 'liquid/lfm-3-1.7b:free', reasoningEffort: 'low' }) } }
  const original = Object.freeze({ provider: 'openrouter', model: 'liquid/lfm-3-1.7b:free', reasoningEffort: 'low', maxTokens: 128000 })
  const first = await listeners.get('agent/request')({ agent, turn: 1, step: 1 }, async () => original)
  assert.equal(first.maxTokens, 4096, 'endpoint minimum 4096 must beat provider default 128000')
  assert.equal(first.provider, original.provider)
  assert.equal(first.model, original.model)
  assert.equal(first.reasoningEffort, original.reasoningEffort)
  const action = await listeners.get('agent/request-error')({ agent, turn: 1, step: 1, failure: { status: 402, message: 'insufficient credits', metadata: { limit_source: 'openrouter_credits', reason: 'weight_exceeds_budget' } } }, async () => undefined)
  assert.deepEqual(action, { kind: 'retry' })
  const second = await listeners.get('agent/request')({ agent, turn: 1, step: 1 }, async () => first)
  assert.equal(second.maxTokens, 2048)
})

test('daily free quota is account-wide and delegates instead of retrying another model', async (t) => {
  await loadCatalog(t)
  const listeners = new Map()
  const ctx = { on: (name, fn) => { listeners.set(name, fn); return () => {} } }
  adaptive.installAdaptiveRequestControls(ctx)
  const agent = { id: 'agent-2', model: { current: () => ({ provider: 'openrouter', model: 'liquid/lfm-3-1.7b:free' }) } }
  let delegated = false
  const action = await listeners.get('agent/request-error')({ agent, turn: 1, step: 1, failure: { status: 429, message: 'free-models-per-day: daily limit of 50 free requests' } }, async () => { delegated = true; return undefined })
  assert.equal(action, undefined)
  assert.equal(delegated, true)
  assert.equal(free.isOpenRouterModelHealthy('openrouter', 'liquid/lfm-3-1.7b:free'), false)
  assert.equal(free.isOpenRouterModelHealthy('openrouter', 'vendor/large:free'), false)
})

test('routing preserves the selected healthy model and unknown limits are not fabricated', async (t) => {
  await loadCatalog(t)
  const a = free.profileFreeModelCandidate('openrouter', 'liquid/lfm-3-1.7b:free')
  const pick = free.selectFreePoolModelForRole({ activeProvider: 'openrouter', activeModel: a.model, pool: [a], role: 'planner' })
  assert.equal(pick.rerouted, false)
  assert.equal(pick.reason, 'active-model-preserved')
  catalog.resetModelCatalog()
  const unknown = free.profileFreeModelCandidate('openrouter', 'unknown/new-model:free')
  assert.equal(unknown.contextWindow, 0)
  assert.equal(unknown.defaultMaxTokens, 0)
  assert.equal(unknown.supportsVision, false)
  assert.equal(free.shouldUseNoToolsDirectMode({ provider: 'openrouter', model: unknown.model }).enabled, true)
})

test('real-probe tool stays free, uses bounded output, and counts non-empty truncated output as connectivity', async (t) => {
  await loadCatalog(t)
  const requests = []
  const ctx = {
    llm: {
      stream: (options) => {
        requests.push(options)
        return (async function* () {
          yield { type: 'text-delta', text: 'OK' }
          yield { type: 'usage', usage: { inputTokens: 5, outputTokens: 1 } }
          yield { type: 'finish', reason: { kind: 'max-tokens' } }
        })()
      },
    },
  }
  const tool = createAdaptiveProbeTool(ctx)
  const exec = {
    agent: { session: { id: 'root', header: {} }, model: { current: () => ({ provider: 'openrouter' }) } },
    signal: new AbortController().signal,
  }
  const result = await tool.execute({ model: 'liquid/lfm-3-1.7b:free', maxTokens: 64 }, exec)
  assert.equal(result.ok, true, 'non-empty content behind max-tokens still proves the route works')
  assert.equal(result.finishKind, 'max-tokens')
  assert.equal(result.decision.maxTokens, 64, 'diagnostic cap must stay bounded')
  assert.equal(requests[0].maxTokens, 64, 'diagnostic cap remains bounded even below the model limit')
  const paid = await tool.execute({ model: 'vendor/paid' }, exec)
  assert.equal(paid.ok, false)
  assert.equal(requests.length, 1, 'paid model must never reach the adapter')
})

test('real-probe tool serializes bigint usage into safe numeric evidence', async (t) => {
  await loadCatalog(t)
  const ctx = {
    llm: {
      stream: () => (async function* () {
        yield { type: 'text-delta', text: 'OK' }
        yield { type: 'usage', usage: { inputTokens: 5n, outputTokens: 1n } }
        yield { type: 'finish', reason: { kind: 'completed' } }
      })(),
    },
  }
  const tool = createAdaptiveProbeTool(ctx)
  const exec = {
    agent: { session: { id: 'root', header: {} }, model: { current: () => ({ provider: 'openrouter' }) } },
    signal: new AbortController().signal,
  }
  const result = await tool.execute({ model: 'liquid/lfm-3-1.7b:free', maxTokens: 64 }, exec)
  assert.equal(result.ok, true)
  assert.deepEqual(result.usage, { inputTokens: 5, outputTokens: 1 })
  assert.doesNotThrow(() => JSON.stringify(result))
})

test('real-probe tool rejects models absent from the configured DSH route', async (t) => {
  await loadCatalog(t)
  let requests = 0
  const tool = createAdaptiveProbeTool({
    llm: {
      isModelInCatalog: () => false,
      stream: () => { requests += 1; throw new Error('must not run') },
    },
  })
  const exec = {
    agent: { session: { id: 'root', header: {} }, model: { current: () => ({ provider: 'openrouter' }) } },
    signal: new AbortController().signal,
  }
  const result = await tool.execute({ model: 'liquid/lfm-3-1.7b:free' }, exec)
  assert.equal(result.ok, false)
  assert.equal(result.finishKind, 'not-configured')
  assert.equal(requests, 0)
})

test('real-probe tool finds the configured freemodels route for openrouter/free', async (t) => {
  await loadCatalog(t)
  const requests = []
  const tool = createAdaptiveProbeTool({
    llm: {
      listProviders: () => ['openrouter', 'freemodels'],
      isModelInCatalog: (provider) => provider === 'freemodels',
      stream: (options) => {
        requests.push(options)
        return (async function* () {
          yield { type: 'text-delta', text: 'OK' }
          yield { type: 'finish', reason: { kind: 'completed' } }
        })()
      },
    },
  })
  const exec = {
    agent: { session: { id: 'root', header: {} }, model: { current: () => ({ provider: 'openrouter' }) } },
    signal: new AbortController().signal,
  }
  const result = await tool.execute({ model: 'openrouter/free', maxTokens: 32 }, exec)
  assert.equal(result.ok, true)
  assert.equal(result.provider, 'freemodels')
  assert.equal(requests[0].provider, 'freemodels')
})

test('real-probe tool awaits async isModelInCatalog instead of treating the Promise as false', async (t) => {
  await loadCatalog(t)
  let requests = 0
  const tool = createAdaptiveProbeTool({
    llm: {
      isModelInCatalog: async () => true,
      stream: () => {
        requests += 1
        return (async function* () {
          yield { type: 'text-delta', text: 'OK' }
          yield { type: 'finish', reason: { kind: 'completed' } }
        })()
      },
    },
  })
  const exec = {
    agent: { session: { id: 'root', header: {} }, model: { current: () => ({ provider: 'openrouter' }) } },
    signal: new AbortController().signal,
  }
  const result = await tool.execute({ model: 'liquid/lfm-3-1.7b:free', maxTokens: 32 }, exec)
  assert.equal(result.ok, true)
  assert.equal(requests, 1, 'async membership true must not be misread as not-configured')
})

test('reasoning-only free-model output counts as empty output so the pool fails over', () => {
  const reasoningOnly = new Error('模型未返回完整非空答案｜finish=stop｜seen=block-start reasoning-delta｜thinking=230')
  assert.equal(free.isEmptyOrTruncatedOutputError(reasoningOnly), true)
  const starved = new Error('本次预算全部用于思考（reasoning-delta），没有可见正文')
  assert.equal(free.isEmptyOrTruncatedOutputError(starved), true)
  const realFailure = new Error('401 unauthorized')
  assert.equal(free.isEmptyOrTruncatedOutputError(realFailure), false)
})

test('real-probe tool accepts a non-empty answer with provider-style stop finish', async (t) => {
  await loadCatalog(t)
  const tool = createAdaptiveProbeTool({
    llm: {
      isModelInCatalog: async () => true,
      stream: () => (async function* () {
        yield { type: 'text-delta', text: 'OK' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })(),
    },
  })
  const exec = {
    agent: { session: { id: 'root', header: {} }, model: { current: () => ({ provider: 'openrouter' }) } },
    signal: new AbortController().signal,
  }
  const result = await tool.execute({ model: 'liquid/lfm-3-1.7b:free', maxTokens: 32 }, exec)
  assert.equal(result.ok, true)
  assert.equal(result.finishKind, 'stop')
  assert.equal(result.text, 'OK')
})
