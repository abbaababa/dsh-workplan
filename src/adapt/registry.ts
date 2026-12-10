// 模型档案：能力画像 + 学到的"怪癖" + 成功率统计。
// 这是"越用越顺"的记忆体：某个模型不认 system、JSON 不稳、输入一长就崩，
// 记下来以后，下一次直接换它听得懂的说法，不用再撞一遍南墙。

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import type { ModelCapability } from './capability.js'
import { defaultCapability } from './capability.js'

export interface ModelQuirks {
  noToolCalling: boolean
  noSystemRole: boolean
  noJsonMode: boolean
  noMaxTokens: boolean
  noReasoning: boolean
  prefersSimpleLines: boolean
  /** 实测安全输入上限（token）；0 表示未知 */
  maxSafeInputTokens: number
}

export interface ModelStats {
  attempts: number
  successes: number
  failures: number
  totalLatencyMs: number
  lastErrorCode: string | null
  updatedAt: number
}

export interface ModelProfile {
  key: string
  provider: string
  model: string
  capability: ModelCapability
  quirks: ModelQuirks
  stats: ModelStats
}

const MAX_PROFILES = 200

function emptyQuirks(): ModelQuirks {
  return {
    noToolCalling: false,
    noSystemRole: false,
    noJsonMode: false,
    noMaxTokens: false,
    noReasoning: false,
    prefersSimpleLines: false,
    maxSafeInputTokens: 0,
  }
}

function emptyStats(now: number): ModelStats {
  return {
    attempts: 0,
    successes: 0,
    failures: 0,
    totalLatencyMs: 0,
    lastErrorCode: null,
    updatedAt: now,
  }
}

export function profileKey(provider: string, model: string): string {
  return `${provider}/${model}`.toLowerCase()
}

export class ModelRegistry {
  private readonly profiles = new Map<string, ModelProfile>()
  private readonly file: string | null
  private readonly now: () => number
  private dirty = false

  constructor(options: { file?: string | null; now?: () => number; autoload?: boolean } = {}) {
    this.now = options.now ?? Date.now
    this.file =
      options.file === null
        ? null
        : options.file ?? join(homedir(), '.dsh', 'workplan', 'v9-models.json')
    if (options.autoload !== false) this.load()
  }

  get(provider: string, model: string): ModelProfile | undefined {
    return this.profiles.get(profileKey(provider, model))
  }

  /** 取档案；没有就按默认能力建一个（不落盘，等第一次真正使用再落盘） */
  ensure(provider: string, model: string, capability?: ModelCapability): ModelProfile {
    const key = profileKey(provider, model)
    const existing = this.profiles.get(key)
    if (existing) {
      if (capability) existing.capability = capability
      return existing
    }
    const profile: ModelProfile = {
      key,
      provider,
      model,
      capability: capability ?? defaultCapability(provider, model, this.now()),
      quirks: emptyQuirks(),
      stats: emptyStats(this.now()),
    }
    this.profiles.set(key, profile)
    this.dirty = true
    return profile
  }

  setCapability(capability: ModelCapability): ModelProfile {
    const profile = this.ensure(capability.provider, capability.model)
    profile.capability = capability
    this.dirty = true
    return profile
  }

  learnQuirk(provider: string, model: string, patch: Partial<ModelQuirks>): ModelProfile {
    const profile = this.ensure(provider, model)
    profile.quirks = { ...profile.quirks, ...patch }
    profile.stats.updatedAt = this.now()
    this.dirty = true
    return profile
  }

  recordOutcome(
    provider: string,
    model: string,
    outcome: { ok: boolean; latencyMs: number; errorCode?: string | null },
  ): ModelProfile {
    const profile = this.ensure(provider, model)
    const stats = profile.stats
    stats.attempts += 1
    stats.totalLatencyMs += Math.max(0, Math.round(outcome.latencyMs))
    if (outcome.ok) stats.successes += 1
    else stats.failures += 1
    stats.lastErrorCode = outcome.ok ? null : outcome.errorCode ?? 'UNKNOWN'
    stats.updatedAt = this.now()
    this.dirty = true
    return profile
  }

  /** 把学到的怪癖叠加到能力画像上：真正发请求前看的是这个 */
  effectiveCapability(provider: string, model: string): ModelCapability {
    const profile = this.profiles.get(profileKey(provider, model))
    if (!profile) return defaultCapability(provider, model, this.now())
    const capability: ModelCapability = { ...profile.capability, reasoningEfforts: [...profile.capability.reasoningEfforts] }
    const quirks = profile.quirks
    if (quirks.noToolCalling) capability.supportsTools = false
    if (quirks.noSystemRole) capability.supportsSystemRole = false
    if (quirks.noJsonMode) capability.supportsStructuredOutput = false
    if (quirks.noMaxTokens) capability.supportsMaxTokens = false
    if (quirks.noReasoning) {
      capability.supportsReasoning = false
      capability.reasoningEfforts = []
    }
    if (quirks.maxSafeInputTokens > 0 && quirks.maxSafeInputTokens < capability.contextWindow) {
      capability.contextWindow = quirks.maxSafeInputTokens
    }
    return capability
  }

  /** 拉普拉斯平滑后的成功率，用于挑选备用模型 */
  successRate(profile: ModelProfile): number {
    const { successes, failures } = profile.stats
    return (successes + 1) / (successes + failures + 2)
  }

  averageLatencyMs(profile: ModelProfile): number {
    return profile.stats.attempts > 0 ? Math.round(profile.stats.totalLatencyMs / profile.stats.attempts) : 0
  }

  snapshot(): ModelProfile[] {
    return [...this.profiles.values()].sort((a, b) => b.stats.successes - a.stats.successes)
  }

  /** 原子落盘（临时文件 + rename）；失败只影响"记忆"，绝不影响主流程 */
  persist(): boolean {
    if (!this.file) return false
    try {
      const payload = {
        version: 9,
        savedAt: this.now(),
        models: [...this.profiles.values()]
          .sort((a, b) => b.stats.updatedAt - a.stats.updatedAt)
          .slice(0, MAX_PROFILES),
      }
      mkdirSync(dirname(this.file), { recursive: true })
      const temp = `${this.file}.tmp-${process.pid}`
      writeFileSync(temp, `${JSON.stringify(payload, null, 1)}\n`, 'utf8')
      renameSync(temp, this.file)
      this.dirty = false
      return true
    } catch {
      return false
    }
  }

  get hasUnsavedChanges(): boolean {
    return this.dirty
  }

  load(): void {
    if (!this.file || !existsSync(this.file)) return
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8')) as { models?: unknown }
      if (!Array.isArray(raw?.models)) return
      for (const item of raw.models) {
        if (!item || typeof item !== 'object') continue
        const record = item as Partial<ModelProfile>
        if (!record.provider || !record.model || !record.capability) continue
        const key = profileKey(String(record.provider), String(record.model))
        this.profiles.set(key, {
          key,
          provider: String(record.provider),
          model: String(record.model),
          capability: record.capability as ModelCapability,
          quirks: { ...emptyQuirks(), ...(record.quirks ?? {}) },
          stats: { ...emptyStats(this.now()), ...(record.stats ?? {}) },
        })
      }
    } catch {
      // 档案损坏就当作没有记忆：清空内存，重新学习，不影响插件运行
      this.profiles.clear()
    }
  }

  reset(): void {
    this.profiles.clear()
    this.dirty = true
  }
}
