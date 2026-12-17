import { classifyErrorCode, isTransientErrorCode } from '../core/errors.js';
import type { ReasoningEffort } from '../core/types.js';
import {
  pickUtilityCallEffort,
  type ModelReasoningCapabilities,
} from '../economy/effort.js';
import type { VerifiedEffortProfile } from '../economy/effort-profile.js';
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
  /** 单次模型调用的硬上限；超时按可重试的通道故障处理。 */
  readonly attemptTimeoutMs?: number;
}

/** 不给任何一次模型调用无限等待的机会；终审会用更短的专用上限。 */
const DEFAULT_LLM_ATTEMPT_TIMEOUT_MS = 180_000;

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
const modelReasoningInFlight = new Map<string, Promise<ModelReasoningCapabilities | undefined>>();
const modelEffortProfileHints = new Map<string, VerifiedEffortProfile>();
const REASONING_CACHE_TTL_MS = 60_000;

/** 已核实的接受/生效档位档案；key 为 DSH provider/model route。 */
export function registerModelEffortProfileHint(
  provider: string,
  model: string,
  profile: VerifiedEffortProfile,
): void {
  const key = `${provider}\0${model}`;
  modelEffortProfileHints.set(key, profile);
  // 档案会影响有效档位过滤与默认档，旧的能力缓存必须在同一次请求后失效。
  modelReasoningCache.delete(key);
}

export function resetModelEffortProfileHintsForTests(): void {
  modelEffortProfileHints.clear();
  modelReasoningCache.clear();
  modelReasoningInFlight.clear();
}

/** Drop one route's cached capability answer so an official settings rewrite is visible immediately. */
export function invalidateModelReasoningCache(provider: string, model?: string): void {
  if (model === undefined) {
    for (const key of modelReasoningCache.keys()) {
      if (key.startsWith(`${provider}\0`)) modelReasoningCache.delete(key);
    }
    for (const key of modelReasoningInFlight.keys()) {
      if (key.startsWith(`${provider}\0`)) modelReasoningInFlight.delete(key);
    }
    return;
  }
  modelReasoningCache.delete(`${provider}\0${model}`);
  modelReasoningInFlight.delete(`${provider}\0${model}`);
}

/**
 * 探测官方 DSH `ctx.llm.resolveModelInfo(provider, model)` 返回的真实支持推理档位集合：
 * 若模型不支持调档（`reasoning === undefined`），返回 `supported: false` 防止发错参数抛错；
 * 若宿主未实现 `resolveModelInfo`（如简化测试环境），返回 `undefined` 沿用默认行为。
 */
async function queryModelReasoningCapabilitiesDirect(
  llm: LlmServiceLike | undefined,
  provider: string,
  model: string,
  signal?: AbortSignal,
  options?: { readonly forceRefresh?: boolean },
): Promise<ModelReasoningCapabilities | undefined> {
  if (!llm || typeof llm.resolveModelInfo !== 'function') return undefined;
  const key = `${provider}\0${model}`;
  const cached = modelReasoningCache.get(key);
  if (!options?.forceRefresh && cached && Date.now() - cached.cachedAt < REASONING_CACHE_TTL_MS) {
    return cached.caps;
  }
  try {
    const info = await llm.resolveModelInfo(provider, model, signal);
    if (!info || typeof info !== 'object') return undefined;
    const rawEfforts = info.reasoning?.efforts;
    const efforts = Array.isArray(rawEfforts)
      ? rawEfforts.map((e) => e?.id).filter((id): id is string => typeof id === 'string' && id.length > 0)
      : [];
    const hint = modelEffortProfileHints.get(key);
    let caps: ModelReasoningCapabilities;
    if (hint) {
      // DSH 只暴露可接受/可发送的字符串；真正生效集合由已核实档案决定。
      // 这里只把“名字本身就是生效档位”的值交给调度层，避免把 high/max 等折叠别名当成独立档位。
      const effectiveSet = new Set(hint.effectiveEfforts.map((e) => e.toLowerCase()));
      const effective = efforts.filter(
        (id) => effectiveSet.has(id.toLowerCase()) || id.toLowerCase() === 'off',
      );
      const defaultEffort =
        typeof hint.defaultEffort === 'string' && effectiveSet.has(hint.defaultEffort.toLowerCase())
          ? hint.defaultEffort
          : typeof info.reasoning?.defaultEffort === 'string' &&
              info.reasoning.defaultEffort.length > 0 &&
              effectiveSet.has(info.reasoning.defaultEffort.toLowerCase())
            ? info.reasoning.defaultEffort
            : undefined;
      caps =
        effective.length > 0
          ? {
              supported: true,
              efforts: effective,
              acceptedEfforts: [...hint.acceptedEfforts],
              effectiveEfforts: effective,
              ...(hint.canDisable !== undefined ? { canDisable: hint.canDisable } : {}),
              profileSource: hint.source,
              profileCapturedAt: hint.capturedAt,
              ...(defaultEffort !== undefined ? { defaultEffort } : {}),
            }
          : { supported: false, efforts: [] };
    } else {
      caps =
        efforts.length > 0
          ? {
              supported: true,
              efforts,
              ...(typeof info.reasoning?.defaultEffort === 'string' && info.reasoning.defaultEffort
                ? { defaultEffort: info.reasoning.defaultEffort }
                : {}),
              ...(efforts.some((id) => id.toLowerCase() === 'off') ? { canDisable: true } : {}),
            }
          : { supported: false, efforts: [] };
    }
    modelReasoningCache.set(key, { caps, cachedAt: Date.now() });
    return caps;
  } catch {
    return undefined;
  }
}

/**
 * 对外入口：同一线路并发查询共享同一次进行中的探测，避免多个子任务同时启动时重复问宿主；
 * forceRefresh 保持强制重新探测的语义，不共享可能过期的旧请求。
 */
export function queryModelReasoningCapabilities(
  llm: LlmServiceLike | undefined,
  provider: string,
  model: string,
  signal?: AbortSignal,
  options?: { readonly forceRefresh?: boolean },
): Promise<ModelReasoningCapabilities | undefined> {
  if (!llm || typeof llm.resolveModelInfo !== 'function') return Promise.resolve(undefined);
  const key = `${provider}\0${model}`;
  const cached = modelReasoningCache.get(key);
  if (!options?.forceRefresh && cached && Date.now() - cached.cachedAt < REASONING_CACHE_TTL_MS) {
    return Promise.resolve(cached.caps);
  }
  if (!options?.forceRefresh) {
    const pending = modelReasoningInFlight.get(key);
    if (pending) return pending;
  }
  let run: Promise<ModelReasoningCapabilities | undefined>;
  run = queryModelReasoningCapabilitiesDirect(llm, provider, model, signal, options).finally(() => {
    if (modelReasoningInFlight.get(key) === run) modelReasoningInFlight.delete(key);
  });
  modelReasoningInFlight.set(key, run);
  return run;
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
 * 单次调用的超时保护：
 * - 到时间就自动中断这次请求，绝不让界面无限等待；
 * - 父级取消信号照常立即生效（用户暂停/取消不会被包装层吞掉）；
 * - 超时异常文本含 timeout，会按可重试通道故障进入原有重试；
 * - 即便宿主忽略了 AbortSignal，定时器本身也会让等待结束。
 */
function callOnceWithTimeout(
  llm: LlmServiceLike,
  req: LlmCallRequest,
  effectiveEffort: string | undefined,
): Promise<LlmCompletionResult> {
  const timeoutMs = posInt(req.attemptTimeoutMs ?? DEFAULT_LLM_ATTEMPT_TIMEOUT_MS);
  if (timeoutMs <= 0) return callOnce(llm, req, effectiveEffort);

  const controller = new AbortController();
  const attemptReq: LlmCallRequest = { ...req, signal: controller.signal };
  return new Promise<LlmCompletionResult>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onParentAbort = (): void => {
      controller.abort(req.signal?.reason ?? new Error('aborted'));
    };
    const finish = (fn: (value: any) => void, value: unknown): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      req.signal?.removeEventListener('abort', onParentAbort);
      fn(value);
    };
    if (req.signal?.aborted) {
      finish(reject, req.signal.reason ?? new Error('aborted'));
      return;
    }
    req.signal?.addEventListener('abort', onParentAbort, { once: true });
    controller.signal.addEventListener(
      'abort',
      () => finish(reject, controller.signal.reason ?? new Error('aborted')),
      { once: true },
    );
    timer = setTimeout(() => {
      controller.abort(new Error(`request timeout after ${timeoutMs}ms`));
    }, timeoutMs);
    // 超时计时器必须保持事件循环存活：Node 22 下如果它是唯一句柄，unref 会让进程
    // 在超时前直接退出，导致挂起的模型调用永远等不到重试或错误。
    callOnce(llm, attemptReq, effectiveEffort).then(
      (value) => finish(resolve, value),
      (error) => finish(reject, error),
    );
  });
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
      return await callOnceWithTimeout(llm, req, effectiveEffort);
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
