import type {
  FoundationSettings,
  PlanV12,
  PriceSnapshot,
  ShadowUsdBreakdown,
  ShadowUsdEntry,
  ShadowUsdLedger,
  TokenUsageSnapshot,
} from '../core/types.js';

const MILLION = 1_000_000;

/**
 * 官方 DeepSeek 价格快照（来源：方案 §5.1，2026-12-15 实查官方价格页）。
 * 这里取峰值价作为保守上界，避免用低价低估；不是实际账单。
 */
export const DEEPSEEK_OFFICIAL_PRICE_2026_12_15: PriceSnapshot = {
  snapshotId: 'deepseek-official-2026-12-15-peak-conservative',
  capturedAt: '2026-12-15',
  source: 'DeepSeek 官方价格页 https://api-docs.deepseek.com/quick_start/pricing/（2026-12-15 本会话实查；方案 §5.1 同源）；取峰值时段价',
  currency: 'USD',
  perMillion: {
    inputCacheMiss: 0.3,
    inputCacheHit: 0.006,
    output: 1.2,
  },
  priceBasis: 'peak-conservative',
};

/** 没有可核对单价时，明确标未知，绝不用 0 或猜测单价冒充已知。 */
export const UNKNOWN_PRICE_SNAPSHOT: PriceSnapshot = {
  snapshotId: 'unknown-price',
  capturedAt: 'unknown',
  source: '未取得该模型/提供方的可核对单价快照',
  currency: 'USD',
  perMillion: {},
  priceBasis: 'unknown',
};

function roundUsd(n: number): number {
  return Math.round(n * 1_000_000) / 1_000_000;
}

export function resolvePriceSnapshot(model?: string): PriceSnapshot {
  const id = (model ?? '').toLowerCase();
  if (id.includes('deepseek')) return DEEPSEEK_OFFICIAL_PRICE_2026_12_15;
  return UNKNOWN_PRICE_SNAPSHOT;
}

export function computeUsdBreakdown(
  usage: TokenUsageSnapshot,
  snapshot: PriceSnapshot,
): ShadowUsdBreakdown {
  const p = snapshot.perMillion;
  if (snapshot.priceBasis === 'unknown' || p.inputCacheMiss === undefined || p.output === undefined) {
    return {
      inputMissUsd: null,
      cacheReadUsd: null,
      cacheWriteUsd: null,
      outputUsd: null,
      totalUsd: null,
      priceKnown: false,
    };
  }
  const inputMissUsd = (usage.inputTokens / MILLION) * p.inputCacheMiss;
  const cacheReadUsd =
    p.inputCacheHit !== undefined ? (usage.cacheReadTokens / MILLION) * p.inputCacheHit : null;
  // 缓存写入价未知时，保守按“未命中输入价”估算，并在 note 中声明。
  const cacheWriteUsd =
    usage.cacheWriteTokens > 0
      ? (usage.cacheWriteTokens / MILLION) * (p.cacheWrite ?? p.inputCacheMiss)
      : 0;
  const outputUsd = (usage.outputTokens / MILLION) * p.output;
  const inputMissRounded = roundUsd(inputMissUsd);
  const cacheReadRounded = cacheReadUsd === null ? null : roundUsd(cacheReadUsd);
  const cacheWriteRounded = roundUsd(cacheWriteUsd);
  const outputRounded = roundUsd(outputUsd);
  // 合计按“已舍入的分项”求和，保证分项和与合计永远一致（消除 1e-6 对账差）。
  const total = inputMissRounded + (cacheReadRounded ?? 0) + cacheWriteRounded + outputRounded;
  return {
    inputMissUsd: inputMissRounded,
    cacheReadUsd: cacheReadRounded,
    cacheWriteUsd: cacheWriteRounded,
    outputUsd: outputRounded,
    totalUsd: roundUsd(total),
    priceKnown: true,
  };
}

function emptyDelta(): TokenUsageSnapshot {
  return {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    billedTokens: 0,
  };
}

function buildReconciliation(usage: TokenUsageSnapshot): ShadowUsdLedger['reconciliation'] {
  return {
    oldLedgerUnit: 'tokens',
    oldBilledTokens: usage.billedTokens,
    oldBilledFormula: 'inputTokens + outputTokens',
    cacheReadTokensNotInOldBilled: usage.cacheReadTokens,
    cacheReadTokensBillable: 'yes (price known) / unknown (price unknown)',
    internalReasoning:
      'included in reported outputTokens if provider reports it; not independently verified',
    mainSession: 'excluded from plan ledger; tracked separately by DSH',
    planVsMain: 'plan ledger only covers plugin-originated calls',
    explanations: [
      `旧账把 ${usage.billedTokens.toLocaleString('en-US')} 个 billed token（输入+输出）当预算单位；缓存读取 ${usage.cacheReadTokens.toLocaleString('en-US')} tokens 完全不在旧预算里，但新美元账会按缓存价计入（若价格已知）。`,
      '旧账不区分输入、输出、缓存命中、缓存写入的单价差异；新账逐项换算成美元，单价未知时明确写 null/unknown，绝不按 0 或猜测价冒充。',
      '内部推理 token 若提供方计入 outputTokens，则已按输出价估算；我们没有请求级原始用量，无法独立验证其是否已含在 outputTokens 中。',
      '主会话（用户直接对话）用量不在本计划账本内；本账只统计插件发起的调用，因此与整场会话总花费存在已知差异。',
      '旧预算闸门仍是 token 闸门，本批次只并行记美元影子账，不改变暂停/放行判断。',
    ],
  };
}

/** 从当前完整用量构造一份可回放的影子账（用于旧计划查看/样例，不需要写回计划）。 */
export function buildShadowLedgerFromUsage(
  usage: TokenUsageSnapshot,
  opts: { readonly model?: string; readonly trigger?: string; readonly prior?: ShadowUsdLedger } = {},
): ShadowUsdLedger {
  const snapshot = resolvePriceSnapshot(opts.model);
  const usd = computeUsdBreakdown(usage, snapshot);
  const entry: ShadowUsdEntry = {
    at: Date.now(),
    trigger: opts.trigger ?? 'usage-snapshot',
    ...(opts.model !== undefined ? { model: opts.model } : {}),
    delta: emptyDelta(),
    cumulativeUsage: usage,
    priceSnapshotId: snapshot.snapshotId,
    usd,
    note:
      snapshot.priceBasis === 'unknown'
        ? '该模型没有可核对单价：美元金额标未知（null），不能用于判断是否超美元上限。'
        : '按方案 §5.1 峰值价保守估算；cacheWrite 价未单独公布，按未命中输入价保守估算；不是实际账单。',
  };
  const priorSnapshots = opts.prior?.priceSnapshots ?? [];
  const snapshots = priorSnapshots.some((s) => s.snapshotId === snapshot.snapshotId)
    ? priorSnapshots
    : [...priorSnapshots, snapshot];
  return {
    currency: 'USD',
    priceSnapshots: snapshots,
    entries: [...(opts.prior?.entries ?? []), entry],
    cumulative: usd,
    reconciliation: buildReconciliation(usage),
    updatedAt: Date.now(),
  };
}

/**
 * 每次记录 token 用量后并行刷新美元影子账。
 * - 不改变 checkBudgetGate（仍按 token 闸门）；
 * - 开关关闭时不写影子账；
 * - 模型单价未知时写 null 并说明，不编造美元数字。
 */
export function refreshShadowLedger(
  plan: PlanV12,
  delta: TokenUsageSnapshot,
  trigger: string,
): PlanV12 {
  const foundation = plan.foundation;
  if (!foundation) return plan;
  const flags: FoundationSettings | undefined = foundation.switches;
  if (!flags?.shadowUsdLedger) return plan;
  const model = foundation.userModelPolicy?.model;
  const snapshot = resolvePriceSnapshot(model);
  const usd = computeUsdBreakdown(plan.usage, snapshot);
  const entry: ShadowUsdEntry = {
    at: Date.now(),
    trigger,
    ...(model !== undefined ? { model } : {}),
    delta,
    cumulativeUsage: plan.usage,
    priceSnapshotId: snapshot.snapshotId,
    usd,
    note:
      snapshot.priceBasis === 'unknown'
        ? '该模型没有可核对单价：美元金额标未知（null），不能用于判断是否超美元上限。'
        : '按方案 §5.1 峰值价保守估算；cacheWrite 价未单独公布，按未命中输入价保守估算；不是实际账单。',
  };
  const prior = foundation.shadowLedger;
  const priorSnapshots = prior?.priceSnapshots ?? [];
  const snapshots = priorSnapshots.some((s) => s.snapshotId === snapshot.snapshotId)
    ? priorSnapshots
    : [...priorSnapshots, snapshot];
  const ledger: ShadowUsdLedger = {
    currency: 'USD',
    priceSnapshots: snapshots,
    entries: [...(prior?.entries ?? []), entry].slice(-500),
    cumulative: usd,
    reconciliation: buildReconciliation(plan.usage),
    updatedAt: Date.now(),
  };
  return { ...plan, foundation: { ...foundation, shadowLedger: ledger } };
}
