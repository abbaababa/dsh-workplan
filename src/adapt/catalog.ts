// OpenRouter 公开目录：只读元数据，用来发现"免费但可用"的模型并补齐能力画像。
// 网络失败时使用磁盘缓存；再失败就返回空列表，调用方自动退回宿主运行时信息。

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import type { CatalogEntry } from './capability.js'

export const OPENROUTER_MODELS_URL = 'https://openrouter.ai/api/v1/models'

const DEFAULT_TTL_MS = 30 * 60 * 1000
const DEFAULT_TIMEOUT_MS = 8_000

export interface CatalogModel extends CatalogEntry {
  /** 目录里的完整 id（通常已含提供者前缀） */
  id: string
  name: string
}

function positiveInt(value: unknown): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0
}

function zeroPrice(value: unknown): boolean {
  if (typeof value === 'number') return Number.isFinite(value) && value === 0
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return false
    const parsed = Number(trimmed)
    return Number.isFinite(parsed) && parsed === 0
  }
  return false
}

function uniqueStrings(value: unknown, options: { lower?: boolean; sort?: boolean } = {}): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string') continue
    const text = item.trim()
    if (!text) continue
    seen.add(options.lower ? text.toLowerCase() : text)
  }
  const list = [...seen]
  return options.sort === false ? list : list.sort()
}

export function isFreePricing(pricing: unknown): boolean {
  if (!pricing || typeof pricing !== 'object' || Array.isArray(pricing)) return false
  const record = pricing as Record<string, unknown>
  if (!zeroPrice(record.prompt) || !zeroPrice(record.completion)) return false
  for (const [field, value] of Object.entries(record)) {
    if (field === 'prompt' || field === 'completion') continue
    if (!zeroPrice(value)) return false
  }
  return true
}

export function parseModelEntry(raw: unknown): CatalogModel | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, any>
  const id = String(record.id ?? '').trim()
  if (!id) return null

  const topProvider = record.top_provider && typeof record.top_provider === 'object' ? record.top_provider : {}
  const architecture = record.architecture && typeof record.architecture === 'object' ? record.architecture : {}
  const supportedParameters = uniqueStrings(record.supported_parameters)
  const reasoningEfforts = uniqueStrings(record.reasoning?.supported_efforts, { lower: true })
  const inputModalities = uniqueStrings(architecture.input_modalities, { lower: true })

  return {
    id,
    name: String(record.name ?? id),
    isFree: isFreePricing(record.pricing),
    contextWindow: positiveInt(record.context_length ?? topProvider.context_length),
    maxOutputTokens: positiveInt(topProvider.max_completion_tokens ?? record.max_completion_tokens),
    inputModalities,
    supportedParameters,
    reasoningEfforts,
  }
}

export interface CatalogResult {
  models: CatalogModel[]
  source: 'network' | 'cache' | 'none'
  fetchedAt: number
  error: string | null
}

export async function fetchCatalog(
  options: {
    fetchImpl?: typeof fetch
    timeoutMs?: number
    cacheFile?: string | null
    ttlMs?: number
    now?: () => number
    force?: boolean
  } = {},
): Promise<CatalogResult> {
  const now = options.now ?? Date.now
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const cacheFile =
    options.cacheFile === null ? null : options.cacheFile ?? join(homedir(), '.dsh', 'workplan', 'v9-catalog.json')

  const readCache = (): { models: CatalogModel[]; fetchedAt: number } | null => {
    if (!cacheFile || !existsSync(cacheFile)) return null
    try {
      const raw = JSON.parse(readFileSync(cacheFile, 'utf8')) as { models?: unknown; fetchedAt?: unknown }
      if (!Array.isArray(raw.models)) return null
      const models = raw.models.map(parseModelEntry).filter((item): item is CatalogModel => item !== null)
      return models.length > 0 ? { models, fetchedAt: positiveInt(raw.fetchedAt) || 0 } : null
    } catch {
      return null
    }
  }

  const cached = readCache()
  if (!options.force && cached && now() - cached.fetchedAt < ttlMs) {
    return { models: cached.models, source: 'cache', fetchedAt: cached.fetchedAt, error: null }
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') {
    return cached
      ? { models: cached.models, source: 'cache', fetchedAt: cached.fetchedAt, error: 'no-fetch' }
      : { models: [], source: 'none', fetchedAt: 0, error: 'no-fetch' }
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('CATALOG_TIMEOUT')), timeoutMs)
  try {
    const response = await fetchImpl(OPENROUTER_MODELS_URL, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: controller.signal,
    })
    if (!response.ok) throw new Error(`catalog http ${response.status}`)
    const payload = (await response.json()) as { data?: unknown }
    const list = Array.isArray(payload?.data) ? payload.data : []
    const models = list.map(parseModelEntry).filter((item): item is CatalogModel => item !== null)
    if (models.length === 0) throw new Error('catalog empty')
    const fetchedAt = now()
    if (cacheFile) {
      try {
        mkdirSync(dirname(cacheFile), { recursive: true })
        const temp = `${cacheFile}.tmp-${process.pid}`
        writeFileSync(temp, `${JSON.stringify({ fetchedAt, models }, null, 1)}\n`, 'utf8')
        renameSync(temp, cacheFile)
      } catch {
        // 缓存写不进去不影响使用
      }
    }
    return { models, source: 'network', fetchedAt, error: null }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return cached
      ? { models: cached.models, source: 'cache', fetchedAt: cached.fetchedAt, error: message }
      : { models: [], source: 'none', fetchedAt: 0, error: message }
  } finally {
    clearTimeout(timer)
  }
}

function parametersOf(model: CatalogModel): number | null {
  const matches = [...model.id.matchAll(/(?:^|[-_/])(\d+(?:\.\d+)?)b(?:$|[-_/:])/gi)]
  const values = matches.map((match) => Number(match[1])).filter((value) => Number.isFinite(value) && value > 0)
  return values.length > 0 ? Math.max(...values) : null
}

/** 给免费候选打分：能结构化输出 > 能推理 > 上下文大 > 参数规模别太小 */
export function scoreFreeModel(model: CatalogModel): number {
  let score = 0
  if (model.supportedParameters.includes('tools')) score += 40
  if (model.supportedParameters.includes('structured_outputs') || model.supportedParameters.includes('response_format')) score += 30
  if (model.reasoningEfforts.length > 0 || model.supportedParameters.includes('reasoning')) score += 25
  if (model.contextWindow >= 100_000) score += 20
  else if (model.contextWindow >= 32_000) score += 10
  const billions = parametersOf(model)
  if (billions !== null) {
    if (billions < 4) score -= 30
    else if (billions >= 30) score += 10
  }
  return score
}

export function pickCandidates(
  models: readonly CatalogModel[],
  options: { needTools?: boolean; minContext?: number; limit?: number } = {},
): CatalogModel[] {
  const limit = Math.max(1, Math.floor(options.limit ?? 5))
  return models
    .filter((model) => model.isFree)
    .filter((model) => (options.needTools ? model.supportedParameters.includes('tools') : true))
    .filter((model) => (options.minContext ? model.contextWindow >= options.minContext : true))
    .map((model) => ({ model, score: scoreFreeModel(model) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((item) => item.model)
}
