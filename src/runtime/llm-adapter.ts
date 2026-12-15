import { classifyErrorCode, isTransientErrorCode } from '../core/errors.js';
import type { ReasoningEffort } from '../core/types.js';
import {
  pickUtilityCallEffort,
  type ModelReasoningCapabilities,
} from '../economy/effort.js';
import type {
  ContentBlock,
  LlmCompletionResult,
  LlmModelUsage,
  LlmServiceLike,
} from './host-types.js';

export interface LlmCallRequest {
  readonly provider: string;
  readonly model: string;
  readonly prompt: string;
  readonly system?: string;
  readonly maxTokens?: number;
  readonly reasoningEffort?: ReasoningEffort;
  readonly signal?: AbortSignal;
  readonly purpose?: string;
  readonly maxRetries?: number;
  readonly retryBaseDelayMs?: number;
}

function posInt(n: unknown): number {
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function extractTextFromBlocks(blocks: readonly ContentBlock[]): string {
  const parts: string[] = [];
  for (const b of blocks) {
    if (b && b.type === 'text' && typeof (b as { text?: unknown }).text === 'string') {
      parts.push(String((b as { text: string }).text));
    }
  }
  return parts.join('\n');
}

const modelReasoningCache = new Map<string, { caps: ModelReasoningCapabilities; cachedAt: number }>();
const REASONING_CACHE_TTL_MS = 60_000;

/**
 * 探测官方 DSH `ctx.llm.resolveModelInfo(provider, model)` 返回的真实支持推理档位集合：
 * 若模型不支持调档（`reasoning === undefined`），返回 `supported: false` 防止发错参数抛错；
 * 若宿主未实现 `resolveModelInfo`（如简化测试环境），返回 `undefined` 沿用默认行为。
 */
export async function queryModelReasoningCapabilities(
  llm: LlmServiceLike | undefined,
  provider: string,
  model: string,
  signal?: AbortSignal,
): Promise<ModelReasoningCapabilities | undefined> {
  if (!llm || typeof llm.resolveModelInfo !== 'function') return undefined;
  const key = `${provider}\0${model}`;
  const cached = modelReasoningCache.get(key);
  if (cached && Date.now() - cached.cachedAt < REASONING_CACHE_TTL_MS) {
    return cached.caps;
  }
  try {
    const info = await llm.resolveModelInfo(provider, model, signal);
    if (!info || typeof info !== 'object') return undefined;
    const rawEfforts = info.reasoning?.efforts;
    const efforts = Array.isArray(rawEfforts)
      ? rawEfforts.map((e) => e?.id).filter((id): id is string => typeof id === 'string' && id.length > 0)
      : [];
    const caps: ModelReasoningCapabilities =
      efforts.length > 0
        ? {
            supported: true,
            efforts,
            ...(typeof info.reasoning?.defaultEffort === 'string' && info.reasoning.defaultEffort
              ? { defaultEffort: info.reasoning.defaultEffort }
              : {}),
          }
        : { supported: false, efforts: [] };
    modelReasoningCache.set(key, { caps, cachedAt: Date.now() });
    return caps;
  } catch {
    return undefined;
  }
}

function cancellableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function callOnce(
  llm: LlmServiceLike,
  req: LlmCallRequest,
  effectiveEffort: string | undefined,
): Promise<LlmCompletionResult> {
  if (typeof llm.stream === 'function') {
    let text = '';
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let cacheWriteTokens = 0;
    let failureMsg: string | undefined;

    for await (const chunk of llm.stream({
      provider: req.provider,
      model: req.model,
      messages: [{ role: 'user', content: [{ type: 'text', text: req.prompt }] }],
      ...(req.system !== undefined ? { system: req.system } : {}),
      maxTokens: req.maxTokens ?? 4096,
      ...(effectiveEffort !== undefined ? { reasoningEffort: effectiveEffort } : {}),
      ...(req.signal !== undefined ? { signal: req.signal } : {}),
      ...(req.purpose !== undefined ? { purpose: req.purpose } : {}),
    })) {
      if (!chunk || typeof chunk !== 'object') continue;
      if (chunk.type === 'text-delta' && typeof (chunk as { text?: unknown }).text === 'string') {
        text += String((chunk as { text: string }).text);
      } else if (chunk.type === 'block-end' && text.length === 0) {
        const blk = (chunk as { block?: ContentBlock }).block;
        if (blk && blk.type === 'text' && typeof (blk as { text?: unknown }).text === 'string') {
          text = String((blk as { text: string }).text);
        } else if (Array.isArray(blk)) {
          text = extractTextFromBlocks(blk);
        }
      } else if (chunk.type === 'usage' && chunk.usage && typeof chunk.usage === 'object') {
        const u = chunk.usage as LlmModelUsage;
        inputTokens += posInt(u.inputTokens);
        outputTokens += posInt(u.outputTokens);
        cacheReadTokens += posInt(u.cacheReadTokens);
        cacheWriteTokens += posInt(u.cacheWriteTokens);
      } else if (chunk.type === 'finish') {
        const reason = (chunk as { reason?: { kind?: string; failure?: { message?: string; code?: string; status?: number } } }).reason;
        if (reason?.kind === 'error' || reason?.kind === 'aborted') {
          const f = reason.failure;
          const parts = [f?.status ? `HTTP ${f.status}` : '', f?.code ?? '', f?.message ?? ''].filter(Boolean);
          failureMsg = parts.join(' ') || `llm finish: ${reason.kind}`;
        }
      }
    }

    if (failureMsg) {
      throw new Error(failureMsg);
    }

    return {
      text,
      usage: {
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
      },
    };
  }

  if (typeof llm.complete === 'function') {
    return await llm.complete({
      provider: req.provider,
      model: req.model,
      prompt: req.prompt,
      ...(req.reasoningEffort !== undefined ? { reasoningEffort: req.reasoningEffort } : {}),
      ...(req.signal !== undefined ? { signal: req.signal } : {}),
    });
  }

  throw new Error('当前宿主未提供可用的模型推理接口');
}

/**
 * 统一适配 DSH 0.3.0-rc.1 `ctx.llm.stream(...)` 与单测中的 `ctx.llm.complete(...)`：
 * 在官方 DSH 运行时里只有 `stream()`，没有 `complete()`；遇到 429/网络抖动自动做温和退避重试。
 */
export async function callLlmText(
  llm: LlmServiceLike,
  req: LlmCallRequest,
): Promise<LlmCompletionResult> {
  let effectiveEffort: string | undefined = req.reasoningEffort;
  if (req.reasoningEffort !== undefined && typeof llm.resolveModelInfo === 'function') {
    const caps = await queryModelReasoningCapabilities(llm, req.provider, req.model, req.signal);
    if (caps !== undefined) {
      effectiveEffort = pickUtilityCallEffort(req.reasoningEffort, caps);
    }
  }

  const maxRetries = Math.max(0, Math.min(4, Math.floor(req.maxRetries ?? 2)));
  const baseDelayMs = Math.max(0, Math.floor(req.retryBaseDelayMs ?? 2_000));

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      return await callOnce(llm, req, effectiveEffort);
    } catch (error) {
      const code = classifyErrorCode(error);
      if (attempt >= maxRetries || req.signal?.aborted || !isTransientErrorCode(code)) {
        throw error;
      }
      const delayMs = Math.min(8_000, Math.round(baseDelayMs * Math.pow(2, attempt)));
      await cancellableSleep(delayMs, req.signal);
    }
  }

  throw new Error('当前宿主未提供可用的模型推理接口');
}
