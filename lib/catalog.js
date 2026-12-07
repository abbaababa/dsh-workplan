import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const OPENROUTER_MODELS_URL = 'https://openrouter.ai/api/v1/models'

const DEFAULT_CATALOG_TTL_MS = 30 * 60 * 1000
const CONFIGURED_MODELS_TTL_MS = 30_000
const DEFAULT_FETCH_TIMEOUT_MS = 8_000

const SYNTHETIC_FREE_ROUTER = Object.freeze({
  id: 'openrouter/free',
  isFree: true,
  contextWindow: 200_000,
  maxOutputTokens: 16_384,
  maxPromptTokens: 0,
  inputModalities: Object.freeze(['text']),
  supportedParameters: Object.freeze(['max_tokens', 'tools', 'tool_choice', 'temperature', 'top_p']),
  reasoningEfforts: Object.freeze([]),
})

function positiveInt(value) {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0
}

function isExactNumericZero(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value === 0
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return false
    const parsed = Number(trimmed)
    return Number.isFinite(parsed) && parsed === 0
  }
  return false
}

export function isOpenRouterProvider(provider) {
  return /openrouter|freemodel/i.test(String(provider ?? ''))
}

export function isFreePricing(pricing) {
  if (!pricing || typeof pricing !== 'object' || Array.isArray(pricing)) {
    return false
  }
  if (!isExactNumericZero(pricing.prompt) || !isExactNumericZero(pricing.completion)) {
    return false
  }
  for (const [field, value] of Object.entries(pricing)) {
    if (field === 'prompt' || field === 'completion') continue
    if (!isExactNumericZero(value)) return false
  }
  return true
}

export function parseModelEntry(raw) {
  const id = String(raw?.id ?? '').trim()
  if (!id) return null

  const topProvider = raw?.top_provider && typeof raw.top_provider === 'object' ? raw.top_provider : {}
  const architecture = raw?.architecture && typeof raw.architecture === 'object' ? raw.architecture : {}

  const supportedParameters = Array.isArray(raw?.supported_parameters)
    ? [...new Set(raw.supported_parameters.filter((item) => typeof item === 'string').map((item) => item.trim()).filter(Boolean))].sort()
    : []

  const reasoningEfforts = Array.isArray(raw?.reasoning?.supported_efforts)
    ? [...new Set(raw.reasoning.supported_efforts.filter((item) => typeof item === 'string').map((item) => item.trim().toLowerCase()).filter(Boolean))]
    : []

  const inputModalities = Array.isArray(architecture.input_modalities)
    ? [...new Set(architecture.input_modalities.filter((item) => typeof item === 'string').map((item) => item.trim().toLowerCase()).filter(Boolean))]
    : []

  return {
    id,
    isFree: isFreePricing(raw?.pricing),
    contextWindow: positiveInt(raw?.context_length ?? topProvider.context_length),
    maxOutputTokens: positiveInt(topProvider.max_completion_tokens ?? raw?.max_completion_tokens),
    maxPromptTokens: positiveInt(topProvider.max_prompt_tokens),
    inputModalities,
    supportedParameters,
    reasoningEfforts,
  }
}

export function supports(capability, parameter) {
  return Boolean(Array.isArray(capability?.supportedParameters) && capability.supportedParameters.includes(parameter))
}

export function providerId(value) {
  return typeof value === 'string' ? value.trim() : String(value?.id ?? value?.provider ?? '').trim()
}

export function modelId(value) {
  return typeof value === 'string' ? value.trim() : String(value?.id ?? value?.model ?? '').trim()
}

function parseParameterBillions(id) {
  const matches = [...id.matchAll(/(?:^|[-_/])(\d+(?:\.\d+)?)b(?:$|[-_/:])/gi)]
  if (matches.length === 0) return null
  const values = matches.map((match) => Number(match[1])).filter((num) => Number.isFinite(num) && num > 0)
  return values.length > 0 ? Math.max(...values) : null
}

export function scoreFreeCandidate(item, options = {}) {
  const capability = item?.capability ?? item
  const id = String(item?.model ?? capability?.id ?? '').trim().toLowerCase()
  if (!id) return -10_000

  let score = 0

  if (id === 'openrouter/free') {
    score -= 500
  } else {
    const billions = parseParameterBillions(id)
    if (billions !== null) {
      if (billions < 4) {
        score -= 400
      } else {
        score += Math.min(300, Math.round(billions * 3))
      }
    } else if (/(?:^|[-_/])(?:nano|micro|tiny)(?:$|[-_/:])/i.test(id)) {
      score -= 180
    } else if (/(?:super|large|max|pro|plus|coder|r1|v3)/i.test(id)) {
      score += 90
    } else {
      score += 30
    }
  }

  const contextWindow = positiveInt(capability?.contextWindow)
  const maxOutputTokens = positiveInt(capability?.maxOutputTokens)
  score += Math.min(250, Math.floor(contextWindow / 2048))
  score += Math.min(160, Math.floor(maxOutputTokens / 512))

  if (supports(capability, 'tools')) score += 150
  if (supports(capability, 'structured_outputs')) score += 35
  if (supports(capability, 'response_format')) score += 15
  if (supports(capability, 'reasoning') || supports(capability, 'reasoning_effort')) score += 35

  const effortsCount = Array.isArray(capability?.reasoningEfforts) ? capability.reasoningEfforts.length : 0
  score += Math.min(80, effortsCount * 20)

  const hasVision = Array.isArray(capability?.inputModalities) && capability.inputModalities.includes('image')
  if (hasVision && options.requiresVision) {
    score += 200
  }

  if (options.preferredProvider && item?.provider && String(item.provider).toLowerCase() === String(options.preferredProvider).toLowerCase()) {
    score += 10
  }

  return score
}

function readDiskCache(cacheFile) {
  if (!cacheFile) return null
  try {
    const parsed = JSON.parse(readFileSync(cacheFile, 'utf8'))
    return Array.isArray(parsed?.models) ? parsed : null
  } catch {
    return null
  }
}

function syntheticFreeCapability() {
  return {
    id: SYNTHETIC_FREE_ROUTER.id,
    isFree: true,
    contextWindow: SYNTHETIC_FREE_ROUTER.contextWindow,
    maxOutputTokens: SYNTHETIC_FREE_ROUTER.maxOutputTokens,
    maxPromptTokens: SYNTHETIC_FREE_ROUTER.maxPromptTokens,
    inputModalities: [...SYNTHETIC_FREE_ROUTER.inputModalities],
    supportedParameters: [...SYNTHETIC_FREE_ROUTER.supportedParameters],
    reasoningEfforts: [...SYNTHETIC_FREE_ROUTER.reasoningEfforts],
  }
}

export class OpenRouterCatalog {
  constructor(options = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.cacheFile = options.cacheFile === undefined
      ? join(homedir(), '.dsh', 'workplan', 'v7-model-catalog.json')
      : options.cacheFile
    this.ttlMs = options.ttlMs ?? DEFAULT_CATALOG_TTL_MS
    this.timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS
    this.now = options.now ?? Date.now
    this.models = new Map()
    this.loadedAt = 0
    this.source = 'empty'
    this.error = null
    this.inflight = null
    this.runtimeCache = new Map()
    this.configuredCache = new Map()
  }

  adopt(models, fetchedAt = this.now(), source = 'memory') {
    const entries = Array.isArray(models) ? models.filter((item) => item?.id) : []
    this.models = new Map(entries.map((item) => [String(item.id).trim().toLowerCase(), item]))
    this.loadedAt = Number(fetchedAt) || this.now()
    this.source = source
    return this
  }

  async load(options = {}) {
    const fresh = this.models.size > 0 && this.now() - this.loadedAt < this.ttlMs
    if (!options.force && fresh) return this
    if (this.inflight) return this.inflight
    this.inflight = this.#fetchOrRestore(options).finally(() => {
      this.inflight = null
    })
    return this.inflight
  }

  async #fetchOrRestore(options = {}) {
    const disk = readDiskCache(this.cacheFile)
    if (!options.force && disk && this.now() - Number(disk.fetchedAt) < this.ttlMs) {
      return this.adopt(disk.models, Number(disk.fetchedAt), 'disk')
    }

    try {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(new Error('OPENROUTER_CATALOG_TIMEOUT')), this.timeoutMs)
      const response = await this.fetchImpl(OPENROUTER_MODELS_URL, {
        headers: { accept: 'application/json' },
        signal: controller.signal,
      }).finally(() => clearTimeout(timer))

      if (!response?.ok) {
        throw new Error(`OpenRouter catalog HTTP ${response?.status ?? 'unknown'}`)
      }
      const payload = await response.json()
      if (!Array.isArray(payload?.data)) {
        throw new Error('OpenRouter catalog response missing data[]')
      }

      const models = payload.data.map(parseModelEntry).filter(Boolean)
      const fetchedAt = this.now()
      this.adopt(models, fetchedAt, 'network')
      this.error = null

      if (this.cacheFile) {
        try {
          mkdirSync(dirname(this.cacheFile), { recursive: true })
          const tempPath = `${this.cacheFile}.${process.pid}.tmp`
          writeFileSync(tempPath, JSON.stringify({ fetchedAt, models }), 'utf8')
          renameSync(tempPath, this.cacheFile)
        } catch {
          // Disk persistence is best-effort and never blocks model execution.
        }
      }

      return this
    } catch (cause) {
      this.error = String(cause?.message ?? cause)
      if (disk?.models?.length) {
        return this.adopt(disk.models, Number(disk.fetchedAt) || this.now(), 'stale-disk')
      }
      return this.adopt([], this.now(), 'unavailable')
    }
  }

  get(id) {
    const key = String(id ?? '').trim().toLowerCase()
    if (!key) return null
    const found = this.models.get(key)
    if (found) return found
    if (key === 'openrouter/free') return syntheticFreeCapability()
    return null
  }

  async runtimeInfo(ctx, provider, model) {
    const key = `${provider}/${model}`.toLowerCase()
    const cached = this.runtimeCache.get(key)
    if (cached && this.now() - cached.at < this.ttlMs) {
      return cached.value
    }
    let value = null
    try {
      value = await ctx?.llm?.resolveModelInfo?.(provider, model)
    } catch {
      value = null
    }
    this.runtimeCache.set(key, { at: this.now(), value })
    return value
  }

  async configuredModels(ctx, provider) {
    const key = String(provider ?? '').trim()
    if (!key) return []
    const cached = this.configuredCache.get(key)
    if (cached && this.now() - cached.at < Math.min(this.ttlMs, CONFIGURED_MODELS_TTL_MS)) {
      return cached.value
    }
    try {
      const listed = await ctx?.llm?.listModels?.(key)
      const models = Array.isArray(listed)
        ? [...new Set(listed.map(modelId).filter(Boolean))]
        : []
      this.configuredCache.set(key, { at: this.now(), value: models })
      return models
    } catch {
      return cached?.value ?? []
    }
  }

  async #collectProviderFreeModels(ctx, provider) {
    if (!provider || !isOpenRouterProvider(provider)) return []
    const configured = await this.configuredModels(ctx, provider)
    const entries = []
    for (const model of configured) {
      const capability = this.get(model)
      if (capability?.isFree) {
        entries.push({ provider, model, capability })
      }
    }
    return entries
  }

  async discoverFreePool(ctx, preferredProvider = '', options = {}) {
    await this.load()
    const preferred = String(preferredProvider ?? '').trim()

    if (preferred && isOpenRouterProvider(preferred)) {
      const preferredEntries = await this.#collectProviderFreeModels(ctx, preferred)
      if (preferredEntries.length > 0 && options.allowCrossProvider !== true) {
        return preferredEntries
      }
      if (preferredEntries.length > 0 && options.allowCrossProvider === true) {
        const allProviders = await this.#openRouterProviders(ctx, preferred)
        const rest = []
        for (const provider of allProviders) {
          if (provider === preferred) continue
          rest.push(...await this.#collectProviderFreeModels(ctx, provider))
        }
        return [...preferredEntries, ...rest]
      }
    }

    const providers = await this.#openRouterProviders(ctx, preferred)
    const pool = []
    for (const provider of providers) {
      pool.push(...await this.#collectProviderFreeModels(ctx, provider))
    }
    return pool
  }

  async #openRouterProviders(ctx, preferred = '') {
    let rawProviders = []
    try {
      rawProviders = (await ctx?.llm?.listProviders?.()) ?? []
    } catch {
      rawProviders = []
    }
    const ids = (Array.isArray(rawProviders) ? rawProviders : [])
      .map(providerId)
      .filter(isOpenRouterProvider)
    if (preferred && isOpenRouterProvider(preferred) && !ids.includes(preferred)) {
      ids.unshift(preferred)
    }
    return [...new Set(ids)]
  }

  async chooseCandidate(ctx, input = {}) {
    const pool = input.pool ?? await this.discoverFreePool(ctx, input.provider, {
      allowCrossProvider: input.allowCrossProvider,
    })
    const healthy = typeof input.healthy === 'function' ? input.healthy : () => true

    const excludeSet = new Set()
    if (input.excludeModels) {
      for (const excluded of input.excludeModels) {
        const key = String(excluded ?? '').trim().toLowerCase()
        if (key) excludeSet.add(key)
      }
    }

    const candidates = pool.filter((item) => {
      if (!item?.provider || !item?.model || !item?.capability) return false
      if (!healthy(item.provider, item.model)) return false
      const modelKey = String(item.model).trim().toLowerCase()
      const pairKey = `${item.provider}/${item.model}`.toLowerCase()
      if (excludeSet.has(modelKey) || excludeSet.has(pairKey)) return false
      if (input.requiresTools && !supports(item.capability, 'tools')) return false
      if (input.requiresVision && !(Array.isArray(item.capability.inputModalities) && item.capability.inputModalities.includes('image'))) {
        return false
      }
      return true
    })

    if (candidates.length === 0) return null

    const requestedModel = String(input.model ?? '').trim().toLowerCase()
    const requestedProvider = String(input.provider ?? '').trim().toLowerCase()
    if (requestedModel && requestedModel !== 'openrouter/free') {
      const matched = candidates.find((item) =>
        (!requestedProvider || String(item.provider).toLowerCase() === requestedProvider)
        && String(item.model).toLowerCase() === requestedModel,
      )
      if (matched) return matched
    }

    const ranked = [...candidates].sort((left, right) => {
      const scoreRight = scoreFreeCandidate(right, {
        requiresVision: input.requiresVision,
        preferredProvider: input.provider,
      })
      const scoreLeft = scoreFreeCandidate(left, {
        requiresVision: input.requiresVision,
        preferredProvider: input.provider,
      })
      return scoreRight - scoreLeft
    })

    return ranked[0] ?? null
  }
}

export function resetCatalogForTests(catalog) {
  catalog.models.clear()
  catalog.runtimeCache.clear()
  catalog.configuredCache.clear()
  catalog.loadedAt = 0
  catalog.source = 'empty'
  catalog.error = null
  catalog.inflight = null
}
