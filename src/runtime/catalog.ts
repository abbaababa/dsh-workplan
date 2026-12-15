import type { ModelCatalogSnapshot } from '../core/types.js';
import { queryModelReasoningCapabilities } from './llm-adapter.js';
import type { LlmServiceLike } from './host-types.js';

/**
 * 批次3 模型目录/能力指纹捕获：
 * - 通过宿主 ctx.llm.listModels(provider) 抓取目录并记录抓取时间与来源；
 * - 通过 ctx.llm.resolveModelInfo 探测主模型支持的推理档位；
 * - 宿主不提供接口/调用失败时如实标 available=false 并写明原因，绝不编造目录或能力；
 * - 宿主目录条目只有 provider/id/name 时，不伪造端点/量化/上下文/价格等未提供字段（缺失即未知，由价格函数保守上界处理）。
 */
export async function captureCatalogSnapshot(
  llm: LlmServiceLike | undefined,
  params: { readonly provider?: string; readonly model?: string },
): Promise<ModelCatalogSnapshot> {
  const capturedAt = Date.now();
  if (!llm || typeof llm.listModels !== 'function') {
    return {
      capturedAt,
      available: false,
      source: 'ctx.llm.listModels 不可用',
      ...(params.provider ? { provider: params.provider } : {}),
      note: '当前宿主未提供模型目录查询接口；未编造目录。主模型价格未知时由保守上界处理。',
    };
  }
  try {
    const raw = await llm.listModels(params.provider ?? '');
    const models = (Array.isArray(raw) ? raw : [])
      .filter((m): m is { provider?: string; id: string; name?: string } => Boolean(m && typeof m.id === 'string' && m.id.length > 0))
      .map((m) => ({
        ...(typeof m.provider === 'string' && m.provider ? { provider: m.provider } : {}),
        id: m.id,
        ...(typeof m.name === 'string' && m.name ? { name: m.name } : {}),
      }))
      .slice(0, 1000);
    let primaryCapabilities: ModelCatalogSnapshot['primaryCapabilities'];
    if (params.provider && params.model) {
      const caps = await queryModelReasoningCapabilities(llm, params.provider, params.model);
      if (caps) {
        primaryCapabilities = {
          supported: caps.supported,
          efforts: [...caps.efforts],
          ...(caps.defaultEffort ? { defaultEffort: caps.defaultEffort } : {}),
        };
      }
    }
    return {
      capturedAt,
      available: true,
      source: 'ctx.llm.listModels(provider)',
      ...(params.provider ? { provider: params.provider } : {}),
      modelCount: models.length,
      models,
      ...(primaryCapabilities ? { primaryCapabilities } : {}),
      note:
        '目录条目仅记录宿主实际返回的 provider/id/name；未返回的端点、量化、上下文、价格、服务档等字段保持未知，不推测。',
    };
  } catch (error) {
    return {
      capturedAt,
      available: false,
      source: 'ctx.llm.listModels(provider) 调用失败',
      ...(params.provider ? { provider: params.provider } : {}),
      note: `目录查询失败：${error instanceof Error ? error.message : String(error)}（未编造目录；未知价格由保守上界处理）`,
    };
  }
}
