import type { AssignedModelRef, ModelRef, SidekickConfig, UnitRole } from '../core/types.js';

export interface CatalogModelEntry {
  readonly id: string;
  readonly provider?: string;
}

export interface CatalogChecker {
  isModelInCatalog?(provider: string, model: string): boolean | Promise<boolean>;
  listModels?(provider: string): readonly CatalogModelEntry[] | Promise<readonly CatalogModelEntry[]>;
}

export function isFreeTierModel(model: string): boolean {
  const lower = model.trim().toLowerCase();
  if (!lower) return false;
  return lower.endsWith(':free') || lower.includes(':free') || /(^|\/)free($|[-_:])/.test(lower);
}

/**
 * 免费通道连续拥堵时，仅在当前主模型本身是 `:free` 免费模型的前提下，
 * 从同 provider 目录里挑另一个未尝试过的 `:free` 模型原地接力（绝不私自切到收费模型）。
 */
export async function findBackupFreeModel(
  current: ModelRef,
  excludedModelIds: ReadonlySet<string>,
  catalog?: CatalogChecker,
): Promise<ModelRef | null> {
  if (!isFreeTierModel(current.model) || typeof catalog?.listModels !== 'function') {
    return null;
  }
  try {
    const models = await catalog.listModels(current.provider);
    if (!Array.isArray(models)) return null;
    for (const entry of models) {
      const id = typeof entry?.id === 'string' ? entry.id.trim() : '';
      if (!id || id === current.model || excludedModelIds.has(id)) continue;
      if (!isFreeTierModel(id)) continue;
      return {
        provider: entry.provider?.trim() || current.provider,
        model: id,
      };
    }
    return null;
  } catch {
    return null;
  }
}

function validModelRef(ref: ModelRef | undefined): ref is ModelRef {
  return Boolean(ref && ref.provider.trim().length > 0 && ref.model.trim().length > 0);
}

/**
 * 单模型优先 + 可选副手路由器：
 * - 默认（sidekick.enabled === false）100% 仅使用用户当前主模型；
 * - 用户显式启用副手开关后，仅将 collect（资料收集）与 verify（初检核对）路由给对应副手模型，
 *   且先通过 DSH `llm.isModelInCatalog` 校验可用性，不可用时无缝回落到主模型。
 */
export async function resolveUnitModel(
  role: UnitRole,
  primary: ModelRef,
  sidekick: SidekickConfig,
  checker?: CatalogChecker,
  smartRoutingAuthorized = true,
): Promise<AssignedModelRef> {
  if (!sidekick.enabled || !smartRoutingAuthorized) {
    return { provider: primary.provider, model: primary.model, isSidekick: false };
  }

  let candidate: ModelRef | undefined;
  if (role === 'collect') {
    candidate = sidekick.lightModel;
  } else if (role === 'verify') {
    candidate = sidekick.verifyModel ?? sidekick.lightModel;
  }

  if (!validModelRef(candidate)) {
    return { provider: primary.provider, model: primary.model, isSidekick: false };
  }

  if (checker && typeof checker.isModelInCatalog === 'function') {
    try {
      const ok = await checker.isModelInCatalog(candidate.provider, candidate.model);
      if (!ok) {
        return { provider: primary.provider, model: primary.model, isSidekick: false };
      }
    } catch {
      return { provider: primary.provider, model: primary.model, isSidekick: false };
    }
  }

  return {
    provider: candidate.provider.trim(),
    model: candidate.model.trim(),
    isSidekick:
      candidate.provider.trim() !== primary.provider.trim() ||
      candidate.model.trim() !== primary.model.trim(),
  };
}
