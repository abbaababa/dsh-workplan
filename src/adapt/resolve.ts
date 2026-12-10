// 能力解析：优先问宿主运行时（最准），其次查 OpenRouter 目录，最后用保守默认值。
// 结果写进档案并落盘，下一次直接用，不再重复探测。

import type { DshContext } from '../core/dsh-types.js'
import type { RuntimeInfo } from './capability.js'
import { defaultCapability, fromCatalog, fromRuntime } from './capability.js'
import type { ModelCapability } from './capability.js'
import { fetchCatalog } from './catalog.js'
import type { ModelRegistry } from './registry.js'

const MAX_AGE_MS = 12 * 60 * 60 * 1000

function isOpenRouter(provider: string): boolean {
  return /openrouter|freemodel/i.test(provider)
}

export async function resolveCapability(
  ctx: DshContext,
  registry: ModelRegistry,
  provider: string,
  model: string,
  options: { now?: number; force?: boolean; catalog?: { fetchImpl?: typeof fetch } } = {},
): Promise<ModelCapability> {
  const clock = (): number => options.now ?? Date.now()
  const profile = registry.get(provider, model)
  if (!options.force && profile && clock() - profile.capability.updatedAt < MAX_AGE_MS && profile.capability.source !== 'default') {
    return registry.effectiveCapability(provider, model)
  }

  // 1) 宿主运行时信息
  if (typeof ctx.llm.resolveModelInfo === 'function') {
    try {
      const info = (await ctx.llm.resolveModelInfo(provider, model)) as RuntimeInfo | null
      if (info && typeof info === 'object') {
        const capability = fromRuntime(provider, model, info, { now: clock() })
        registry.setCapability(capability)
        registry.persist()
        return registry.effectiveCapability(provider, model)
      }
    } catch {
      // 继续查目录
    }
  }

  // 2) OpenRouter 目录
  if (isOpenRouter(provider)) {
    const catalog = await fetchCatalog(options.catalog ?? {})
    const hit = catalog.models.find((item) => item.id === model || item.id.endsWith(`/${model}`))
    if (hit) {
      const capability = fromCatalog(provider, model, hit, clock())
      registry.setCapability(capability)
      registry.persist()
      return registry.effectiveCapability(provider, model)
    }
  }

  // 3) 保守默认（不假设支持工具/结构化输出）
  const fallback = defaultCapability(provider, model, clock())
  registry.setCapability(fallback)
  return registry.effectiveCapability(provider, model)
}
