import type { PlanV12 } from '../core/types.js';
import { checkBudgetGate } from './ledger.js';
import {
  computeUsdCost,
  getObservedUsageProfile,
  DEFAULT_USD_RESERVE_TOKENS,
  resolvePriceSpec,
  type ModelPriceSpec,
  type UsdCostEstimate,
} from './pricing.js';

/**
 * 批次3 美元预算闸门（硬上限）：
 * - 每个新计划带 `budget.usdLimit`（默认 US$2.00/复杂任务，用户 2026-12-15 认可的建议默认）；
 * - 派发/返修/终审前做“已花 + 本次最坏情况预留 ≤ 上限”的预检，超过就暂停等用户决定；
 * - 未知单价用保守上界（estimated=true），不让上限因“不知道价格”而失效；
 * - 响应后按实际用量结算（spent 由聚合用量实时重算，预留只为预检，不写进旧 token 账）。
 */

export const USD_DEFAULT_TASK_LIMIT = 2.0;

/** ⑥1×③ 微小动作小额探针预留：终审/热续跑这类轻动作，无实测画像时按小额探针预留，
 * 不再按整箱最坏情况预付（比喻：顺手拿瓶水不用预付整箱钱）。 */
const PROBE_USD_RESERVE_TOKENS = {
  inputTokens: 32_000,
  outputTokens: 8_192,
} as const;

export type UsdBudgetPhase = 'unit-dispatch' | 'unit-running' | 'repair' | 'critic' | 'warm-resume';

export interface UsdBudgetGateResult {
  readonly ok: boolean;
  readonly limitUsd?: number;
  readonly spentUsd: number;
  readonly reservedUsd: number;
  readonly projectedUsd: number;
  readonly remainingUsd?: number;
  readonly estimated: boolean;
  readonly specId: string;
  readonly priceBasis: ModelPriceSpec['priceBasis'];
  readonly notice?: string;
  readonly spikeNotice?: string;
}

function modelOf(plan: PlanV12): { provider?: string; model?: string } {
  const policy = plan.foundation?.userModelPolicy;
  return {
    ...(policy?.provider ? { provider: policy.provider } : {}),
    ...(policy?.model ? { model: policy.model } : {}),
  };
}

/** 当前计划按价格函数重算已花美元估算（未知单价用保守上界并标 estimated）。 */
export function estimateSpentUsd(
  plan: PlanV12,
  model?: { readonly provider?: string; readonly model?: string },
): UsdCostEstimate {
  const target = model ?? modelOf(plan);
  const spec = resolvePriceSpec(target);
  return computeUsdCost(plan.usage, spec);
}

/**
 * 单次操作的最坏情况预留（⑥1×③ 预检小额预留＋实测校正）：
 * - 有实测用量画像 → 按该模型实测峰值 ×1.25 收缩预留（只收缩不放大，封顶默认整箱预留）；
 * - 无画像且属微小动作（终审 critic / 热续跑 warm-resume）→ 固定小额探针；
 * - 其余情况 → 默认整箱预留。
 * 比喻：常客按上次真实饭量备菜；新客点轻量小食只备小份；拿不准时才备整箱。
 */
export function estimateReserveUsd(
  plan: PlanV12,
  model?: { readonly provider?: string; readonly model?: string },
  params?: { readonly phase?: UsdBudgetPhase },
): { readonly usd: number; readonly estimated: boolean; readonly specId: string } {
  const target = model ?? modelOf(plan);
  const spec = resolvePriceSpec(target);
  const phase = params?.phase;
  const profile = getObservedUsageProfile(target);
  let reserveTokens: { readonly inputTokens: number; readonly outputTokens: number };
  if (profile) {
    reserveTokens = {
      inputTokens: Math.min(DEFAULT_USD_RESERVE_TOKENS.inputTokens, Math.ceil(profile.peak.inputTokens * 1.25)),
      outputTokens: Math.min(DEFAULT_USD_RESERVE_TOKENS.outputTokens, Math.ceil(profile.peak.outputTokens * 1.25)),
    };
  } else if (phase === 'critic' || phase === 'warm-resume') {
    reserveTokens = {
      inputTokens: Math.min(DEFAULT_USD_RESERVE_TOKENS.inputTokens, PROBE_USD_RESERVE_TOKENS.inputTokens),
      outputTokens: Math.min(DEFAULT_USD_RESERVE_TOKENS.outputTokens, PROBE_USD_RESERVE_TOKENS.outputTokens),
    };
  } else {
    reserveTokens = DEFAULT_USD_RESERVE_TOKENS;
  }
  const estimate = computeUsdCost(
    {
      requests: 1,
      inputTokens: reserveTokens.inputTokens,
      outputTokens: reserveTokens.outputTokens,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      billedTokens: reserveTokens.inputTokens + reserveTokens.outputTokens,
    },
    spec,
  );
  return { usd: estimate.usd, estimated: estimate.estimated, specId: estimate.specId };
}

export function usdLimitOf(plan: PlanV12): number | undefined {
  const limit = plan.budget.usdLimit;
  return typeof limit === 'number' && Number.isFinite(limit) && limit > 0 ? limit : undefined;
}

export function checkUsdBudgetGate(
  plan: PlanV12,
  params: {
    readonly phase: UsdBudgetPhase;
    readonly provider?: string;
    readonly model?: string;
  },
): UsdBudgetGateResult {
  const model = {
    ...(params.provider ?? modelOf(plan).provider
      ? { provider: params.provider ?? modelOf(plan).provider }
      : {}),
    ...(params.model ?? modelOf(plan).model ? { model: params.model ?? modelOf(plan).model } : {}),
  };
  const spent = estimateSpentUsd(plan, model);
  const reserve = estimateReserveUsd(plan, model, { phase: params.phase });
  const limitUsd = usdLimitOf(plan);
  const projectedUsd = Math.round((spent.usd + reserve.usd) * 1_000_000) / 1_000_000;
  if (limitUsd === undefined) {
    return {
      ok: true,
      spentUsd: spent.usd,
      reservedUsd: reserve.usd,
      projectedUsd,
      estimated: spent.estimated || reserve.estimated,
      specId: spent.specId,
      priceBasis: spent.priceBasis,
    };
  }
  const remainingUsd = Math.max(0, Math.round((limitUsd - spent.usd) * 1_000_000) / 1_000_000);
  const ok = projectedUsd <= limitUsd;
  const usedRatio = limitUsd > 0 ? spent.usd / limitUsd : 0;
  const estimateLabel = spent.estimated || reserve.estimated ? '（含未知单价保守上界估算，标 estimated）' : '';
  const notice = ok
    ? undefined
    : `美元预算预检未通过（阶段=${params.phase}）：已花估算 $${spent.usd.toFixed(4)}，本次最坏情况需预留 $${reserve.usd.toFixed(4)}，合计 $${projectedUsd.toFixed(4)} 将超过任务上限 $${limitUsd.toFixed(2)}${estimateLabel}。已暂停等你决定加预算、缩小范围或改模型。`;
  const spikeNotice =
    usedRatio >= 0.8 && ok
      ? `美元预算提醒：已花估算 $${spent.usd.toFixed(4)}，已达到任务上限 $${limitUsd.toFixed(2)} 的 ${Math.round(usedRatio * 100)}%${estimateLabel}。`
      : undefined;
  return {
    ok,
    limitUsd,
    spentUsd: spent.usd,
    reservedUsd: reserve.usd,
    projectedUsd,
    remainingUsd,
    estimated: spent.estimated || reserve.estimated,
    specId: spent.specId,
    priceBasis: spent.priceBasis,
    ...(notice ? { notice } : {}),
    ...(spikeNotice ? { spikeNotice } : {}),
  };
}

/** 兼容旧 token 闸门：两个闸门都看，任一不过都要暂停。 */
export function checkAllBudgetGates(
  plan: PlanV12,
  params: { readonly phase: UsdBudgetPhase; readonly provider?: string; readonly model?: string },
): { readonly ok: boolean; readonly tokenGate: ReturnType<typeof checkBudgetGate>; readonly usdGate: UsdBudgetGateResult } {
  const tokenGate = checkBudgetGate(plan);
  const usdGate = checkUsdBudgetGate(plan, params);
  return { ok: tokenGate.ok && usdGate.ok, tokenGate, usdGate };
}

/** 用于报告/看板的一段人类可读摘要。 */
export function describeUsdBudget(plan: PlanV12, model?: { provider?: string; model?: string }): string {
  const spent = estimateSpentUsd(plan, model);
  const limit = usdLimitOf(plan);
  const estLabel = spent.estimated ? '（未知单价，按保守上界估算）' : '';
  return limit === undefined
    ? `已花估算 $${spent.usd.toFixed(4)}${estLabel}；未设美元上限`
    : `已花估算 $${spent.usd.toFixed(4)} / 上限 $${limit.toFixed(2)}${estLabel}（${Math.round((spent.usd / limit) * 100)}%）`;
}
