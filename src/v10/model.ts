// 10.0 模型适配层：模型选择、档位映射、流式调用（超时/取消/重试/截断）。
//
// 这一层只做三件事，且每件都必须是确定性的：
//   1) 读：从父代理读当前模型，读不到就明确返回"没有可用模型"；
//   2) 算：把内部三档（轻/重/关键）换算成宿主认识的推理等级；
//   3) 调：把一次流式调用包成可取消、可超时、可重试、可计量的操作，永不抛异常。
//
// 纪律：
//   - 用户取消不是超时，取消后不重试；
//   - 每次尝试的用量都累加，失败也不丢账；
//   - 期望 JSON 却被截断时先加额度重试，绝不把半截 JSON 交给解析器。

import type { Agent, DshContext, LlmChunk, ModelSelection } from './host-types.js';
import type { EffortTier } from './types.js';

export interface ModelUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  estimatedTokens: number;
}

export interface CallModelResult {
  ok: boolean;
  text: string;
  usage: ModelUsage;
  requests: number;
  stopReason: 'stop' | 'max-tokens' | 'aborted' | 'error';
  error?: string;
}

export interface CallModelOptions {
  ctx: Pick<DshContext, 'llm'>;
  selection: ModelSelection;
  prompt: string;
  system?: string;
  maxTokens?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  purpose: string;
  expectJson?: boolean;
}

/** 预算与重试的硬边界：集中在这里，避免散落成魔法数字 */
const BUDGET = {
  tokensDefault: 900,
  tokensFloor: 64,
  tokensCeiling: 16_384,
  timeoutDefault: 60_000,
  timeoutFloor: 5_000,
  timeoutCeiling: 600_000,
  retries: 1,
  retryWaitMs: 400,
} as const;

/** 可重试的宿主错误特征；明确不算重试的（如鉴权失败）直接返回，别花第二次钱 */
const RETRYABLE_ERROR = /429|rate|timeout|ECONNRESET|ETIMEDOUT|network|fetch/i;

function emptyUsage(): ModelUsage {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, estimatedTokens: 0 };
}

function positiveInteger(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/** 用量四口袋分开累加：输入、输出、缓存读、缓存写 */
function accumulateUsage(target: ModelUsage, incoming: unknown): void {
  if (!incoming || typeof incoming !== 'object') return;
  const usage = incoming as Record<string, unknown>;
  target.inputTokens += positiveInteger(usage.inputTokens);
  target.outputTokens += positiveInteger(usage.outputTokens);
  target.cacheReadTokens += positiveInteger(usage.cacheReadTokens);
  target.cacheWriteTokens += positiveInteger(usage.cacheWriteTokens);
}

function boundedInteger(value: number | undefined, fallback: number, floor: number, ceiling: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(ceiling, Math.max(floor, Math.floor(value)));
}

function tokensFor(value: number | undefined): number {
  return boundedInteger(value, BUDGET.tokensDefault, BUDGET.tokensFloor, BUDGET.tokensCeiling);
}

function timeoutFor(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return BUDGET.timeoutDefault;
  return Math.min(BUDGET.timeoutCeiling, Math.max(BUDGET.timeoutFloor, Math.floor(value)));
}

/** 从 Agent 读当前模型选择；读不到返回 null，不抛 */
export function selectionOf(agent: Agent | undefined): ModelSelection | null {
  try {
    const current = agent?.model?.current?.();
    if (!current || typeof current.provider !== 'string' || typeof current.model !== 'string') return null;
    const selection: ModelSelection = { provider: current.provider, model: current.model };
    if (typeof current.reasoningEffort === 'string' && current.reasoningEffort.length > 0) {
      selection.reasoningEffort = current.reasoningEffort;
    }
    return selection;
  } catch {
    return null;
  }
}

/**
 * 档位 → 宿主推理等级。
 * Qwen 家族：low / medium / xhigh；其余（含 DeepSeek 与未知模型）：low / high / max。
 * 宿主拒绝具体等级时，由调用方去掉该参数重试一次，不把计划判死。
 */
export function effortForTier(tier: EffortTier, selection: ModelSelection): string {
  const family = `${selection.provider}/${selection.model}`.toLowerCase();
  const qwen = family.includes('qwen');
  if (tier === 'light') return 'low';
  if (tier === 'heavy') return qwen ? 'medium' : 'high';
  return qwen ? 'xhigh' : 'max';
}

/** 模型能力探测：只回答"这个模型大概能干什么"，不猜具体上下文窗口 */
export function modelCapabilities(selection: ModelSelection): {
  supportsReasoningEffort: boolean;
  supportsJson: boolean;
  cheapTier: EffortTier;
  strongTier: EffortTier;
} {
  const family = `${selection.provider}/${selection.model}`.toLowerCase();
  const knownFamily =
    family.includes('deepseek') ||
    family.includes('qwen') ||
    family.includes('openai') ||
    family.includes('anthropic');
  return {
    supportsReasoningEffort: knownFamily,
    supportsJson: true,
    cheapTier: 'light',
    // Qwen 的最高可用等级是 xhigh（对应 heavy），其余家族可以到 max（对应 critical）
    strongTier: family.includes('qwen') ? 'heavy' : 'critical',
  };
}

/* ───────────────────────── 单次流式尝试 ───────────────────────── */

interface AttemptState {
  text: string;
  usage: ModelUsage;
  maxedOut: boolean;
  failure: string | null;
}

function freshAttempt(): AttemptState {
  return { text: '', usage: emptyUsage(), maxedOut: false, failure: null };
}

/** 把宿主返回的 chunk 折叠进本次尝试的状态；未知 chunk 一律忽略 */
function foldChunk(state: AttemptState, chunk: LlmChunk): void {
  const record = chunk as {
    type?: unknown;
    text?: unknown;
    block?: unknown;
    usage?: unknown;
    reason?: unknown;
  };
  if (record.type === 'text-delta') {
    if (typeof record.text === 'string' && record.text.length > 0) state.text += record.text;
    return;
  }
  if (record.type === 'block-end') {
    const block = record.block as { type?: unknown; text?: unknown } | undefined;
    // 有的宿主只发 block-end，不发逐字 delta：正文为空时才用整块补齐，避免重复
    if (state.text.length === 0 && block?.type === 'text' && typeof block.text === 'string') {
      state.text = block.text;
    }
    return;
  }
  if (record.type === 'usage') {
    accumulateUsage(state.usage, record.usage);
    return;
  }
  if (record.type === 'finish') {
    const reason = record.reason as { kind?: unknown; failure?: { message?: unknown } } | undefined;
    if (reason?.kind === 'max-tokens') state.maxedOut = true;
    else if (reason?.kind === 'aborted') state.failure = '模型调用被中止';
    else if (reason?.kind === 'error') {
      state.failure = typeof reason.failure?.message === 'string' ? reason.failure.message : '模型错误';
    }
  }
}

/** 可被取消打断的等待；取消时立即返回，绝不把定时器留到计划结束 */
function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (): void => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    timer = setTimeout(finish, Math.max(1, Math.floor(ms)));
    signal?.addEventListener('abort', finish, { once: true });
  });
}

/**
 * 调一次模型（含一次错误重试、一次 JSON 截断加额度）。
 * 绝不抛异常；失败一律返回 ok:false，并把已经花掉的用量带回去。
 */
export async function callModel10(options: CallModelOptions): Promise<CallModelResult> {
  const selection = options.selection;
  if (!selection || !selection.provider || !selection.model) {
    return { ok: false, text: '', usage: emptyUsage(), requests: 0, stopReason: 'error', error: '当前会话没有可用的模型选择' };
  }
  if (options.signal?.aborted) {
    return { ok: false, text: '', usage: emptyUsage(), requests: 0, stopReason: 'aborted', error: '调用前已被取消' };
  }
  const llm = options.ctx.llm;
  if (!llm || typeof llm.stream !== 'function') {
    return { ok: false, text: '', usage: emptyUsage(), requests: 0, stopReason: 'error', error: '宿主没有提供 llm 服务' };
  }

  const totalUsage = emptyUsage();
  let requests = 0;
  let maxTokens = tokensFor(options.maxTokens);
  let retries = 0;
  let reasoningEffort: string | undefined = selection.reasoningEffort;
  const timeoutMs = timeoutFor(options.timeoutMs);

  for (;;) {
    if (options.signal?.aborted) {
      return { ok: false, text: '', usage: totalUsage, requests, stopReason: 'aborted', error: '模型调用被取消' };
    }

    const controller = new AbortController();
    let timedOut = false;
    const guard = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error('MODEL_TIMEOUT'));
    }, timeoutMs);
    const relayAbort = (): void => controller.abort(options.signal?.reason ?? new Error('CANCELLED'));
    if (options.signal) {
      if (options.signal.aborted) relayAbort();
      else options.signal.addEventListener('abort', relayAbort, { once: true });
    }

    const attempt = freshAttempt();
    let thrown: string | null = null;
    try {
      const request: Record<string, unknown> = {
        provider: selection.provider,
        model: selection.model,
        messages: [{ role: 'user', content: [{ type: 'text', text: options.prompt }] }],
        maxTokens,
        signal: controller.signal,
        purpose: options.purpose,
      };
      if (options.system) request.system = options.system;
      if (reasoningEffort) request.reasoningEffort = reasoningEffort;
      for await (const chunk of llm.stream(request as never) as AsyncIterable<LlmChunk>) {
        foldChunk(attempt, chunk);
      }
    } catch (error) {
      thrown = error instanceof Error ? error.message : String(error);
    } finally {
      clearTimeout(guard);
      options.signal?.removeEventListener('abort', relayAbort);
    }

    requests += 1;
    accumulateUsage(totalUsage, attempt.usage);

    if (options.signal?.aborted) {
      return { ok: false, text: attempt.text, usage: totalUsage, requests, stopReason: 'aborted', error: '模型调用被取消' };
    }
    if (timedOut) {
      if (retries < BUDGET.retries) {
        retries += 1;
        // 超时多半是推理等级把时间耗在“思考”上：重试时去掉推理等级、翻倍额度，
        // 让正文优先产出，避免第二次又因同样的思考耗时再次超时（真机 2/2 超时即此因）。
        reasoningEffort = undefined;
        maxTokens = Math.min(BUDGET.tokensCeiling, maxTokens * 2);
        await pause(BUDGET.retryWaitMs, options.signal);
        continue;
      }
      return { ok: false, text: attempt.text, usage: totalUsage, requests, stopReason: 'error', error: `模型调用超时（${options.purpose}）` };
    }
    if (thrown) {
      if (RETRYABLE_ERROR.test(thrown) && retries < BUDGET.retries) {
        retries += 1;
        await pause(BUDGET.retryWaitMs, options.signal);
        continue;
      }
      return { ok: false, text: attempt.text, usage: totalUsage, requests, stopReason: 'error', error: thrown };
    }
    if (attempt.failure) {
      return { ok: false, text: attempt.text, usage: totalUsage, requests, stopReason: 'error', error: attempt.failure };
    }
    if (attempt.text.trim().length === 0) {
      // 有些推理模型在 high/max 下只产出思考、不产出正文：加额度并去掉推理等级，让正文优先
      if (retries < BUDGET.retries) {
        retries += 1;
        maxTokens = Math.min(BUDGET.tokensCeiling, maxTokens * 2);
        reasoningEffort = undefined;
        await pause(BUDGET.retryWaitMs, options.signal);
        continue;
      }
      return { ok: false, text: '', usage: totalUsage, requests, stopReason: 'error', error: '模型没有返回正文' };
    }
    if (attempt.maxedOut && options.expectJson) {
      if (maxTokens < BUDGET.tokensCeiling) {
        maxTokens = Math.min(BUDGET.tokensCeiling, maxTokens * 2);
        await pause(BUDGET.retryWaitMs, options.signal);
        continue;
      }
      return {
        ok: false,
        text: attempt.text,
        usage: totalUsage,
        requests,
        stopReason: 'max-tokens',
        error: 'JSON 输出被截断且额度已到上限',
      };
    }
    return {
      ok: true,
      text: attempt.text,
      usage: totalUsage,
      requests,
      stopReason: attempt.maxedOut ? 'max-tokens' : 'stop',
    };
  }
}
