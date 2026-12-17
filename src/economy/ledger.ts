import {
  DEFAULT_BUDGET_TOKENS,
  type BudgetState,
  type PlanV12,
  type TokenUsageSnapshot,
} from '../core/types.js';
import type { UnitId } from '../core/ids.js';
import { refreshShadowLedger } from './shadow-ledger.js';
import { computeUsdCost, resolvePriceSpec } from './pricing.js';

export interface TokenDelta {
  readonly requests?: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
}

export interface BudgetGateResult {
  readonly ok: boolean;
  readonly usedTokens: number;
  readonly limitTokens: number;
  readonly remainingTokens: number;
  readonly percentUsed: number;
  readonly plainNotice?: string;
  readonly usedRequests: number;
  readonly limitRequests?: number;
  readonly remainingRequests?: number;
  readonly requestPercent?: number;
  readonly usedRounds: number;
  readonly limitRounds?: number;
  readonly remainingRounds?: number;
  readonly roundPercent?: number;
  readonly worstPercent: number;
  readonly worstRuler: 'tokens' | 'requests' | 'rounds' | 'wallet';
  readonly level: 'green' | 'yellow' | 'red';
}

export function emptyUsage(): TokenUsageSnapshot {
  return {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    billedTokens: 0,
  };
}

function nonNegInt(n: number | undefined): number {
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return 0;
  return Math.floor(n);
}

/**
 * 累加用量：严格遵循 DSH 0.3.0-rc.1 `dsh-token-meter` / `dsh-llm-pi-ai` 口径：
 * `inputTokens` 与 `cacheReadTokens` 分离计量，避免把命中缓存的 Token 重复算入计费压力。
 */
export function addUsage(base: TokenUsageSnapshot, delta: TokenDelta): TokenUsageSnapshot {
  const requests = base.requests + nonNegInt(delta.requests ?? 1);
  const inputTokens = base.inputTokens + nonNegInt(delta.inputTokens);
  const outputTokens = base.outputTokens + nonNegInt(delta.outputTokens);
  const cacheReadTokens = base.cacheReadTokens + nonNegInt(delta.cacheReadTokens);
  const cacheWriteTokens = base.cacheWriteTokens + nonNegInt(delta.cacheWriteTokens);
  return {
    requests,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    billedTokens: inputTokens + outputTokens,
  };
}

export function recordPlanUsage(
  plan: PlanV12,
  delta: TokenDelta,
  unitId?: UnitId,
): PlanV12 {
  const nextPlanUsage = addUsage(plan.usage, delta);
  const nextUnits =
    unitId === undefined
      ? plan.units
      : plan.units.map((u) =>
          u.spec.id === unitId ? { ...u, tokens: addUsage(u.tokens, delta) } : u,
        );
  const nextPlan: PlanV12 = {
    ...plan,
    usage: nextPlanUsage,
    units: nextUnits,
    updatedAt: Date.now(),
  };
  // 批次1：并行记两套账（旧 token 账保持原样、新美元影子账只追加），不改变预算闸门。
  return refreshShadowLedger(nextPlan, addUsage(emptyUsage(), delta), unitId ? `unit:${unitId}` : 'plan-usage');
}

/** 按计划步数给出请求/轮数的候选工作上限；这只是初值，不是统计结论。 */
export function workLimitsForSteps(steps: number): { readonly limitRequests: number; readonly limitRounds: number } {
  const n = Math.max(1, Math.floor(steps));
  return {
    limitRequests: Math.max(200, Math.min(1000, Math.round(80 * n))),
    limitRounds: Math.max(6, Math.round(4 * n + 6)),
  };
}

/** 给预算补上四把尺子（请求/轮数）并标记版本；已有值不被覆盖。 */
export function ensureWorkLimits(budget: BudgetState, steps: number): BudgetState {
  if (budget.workLimitsVersion === 1 && typeof budget.limitRequests === 'number' && typeof budget.limitRounds === 'number') {
    return budget;
  }
  const defaults = workLimitsForSteps(steps);
  return {
    ...budget,
    workLimitsVersion: 1,
    limitRequests: budget.limitRequests ?? defaults.limitRequests,
    limitRounds: budget.limitRounds ?? defaults.limitRounds,
  };
}

/** 把“四把尺子 + 可选里程碑 + 可选钱包护栏”应用到新计划预算上。
 * 默认不启用里程碑/钱包；只有设置中明确开启才生效。已有里程碑字段不会被重置。 */
export function applyPlanBudgetOptions(
  base: BudgetState,
  steps: number,
  opts: {
    readonly milestoneMode?: 'off' | 'auto';
    readonly walletGuard?: { readonly enabled: boolean; readonly limitUsd?: number };
  },
): BudgetState {
  let budget = ensureWorkLimits(base, steps);
  const validUsd =
    opts.walletGuard?.enabled === true &&
    typeof opts.walletGuard.limitUsd === 'number' &&
    Number.isFinite(opts.walletGuard.limitUsd) &&
    opts.walletGuard.limitUsd >= 0.01
      ? Math.round(opts.walletGuard.limitUsd * 100) / 100
      : undefined;
  if (validUsd !== undefined) budget = { ...budget, walletGuardLimitUsd: validUsd };
  if (opts.milestoneMode === 'auto' && budget.totalLimitTokens === undefined) {
    const total = budget.limitTokens;
    const segment = Math.max(10_000, Math.min(total, Math.round(total / 4)));
    if (segment > 0 && segment < total) {
      budget = {
        ...budget,
        totalLimitTokens: total,
        limitTokens: segment,
        milestoneTokens: segment,
        autoMilestone: true,
      };
    }
  }
  return budget;
}

/** “回合/返修轮”使用记录：累计各步骤的尝试次数与返修轮数。 */
export function usedRoundsOf(plan: PlanV12): number {
  return plan.units.reduce(
    (sum, unit) => sum + Math.max(0, Math.floor(unit.attempts ?? 0)) + Math.max(0, Math.floor(unit.repairRounds ?? 0)),
    0,
  );
}

export function createBudgetState(limitTokens?: number, usdLimit?: number, steps?: number): BudgetState {
  const safeLimit =
    typeof limitTokens === 'number' && Number.isFinite(limitTokens) && limitTokens >= 10_000
      ? Math.floor(limitTokens)
      : DEFAULT_BUDGET_TOKENS;
  return {
    limitTokens: safeLimit,
    ...(steps !== undefined
      ? { workLimitsVersion: 1 as const, ...workLimitsForSteps(steps) }
      : {}),
    ...(typeof usdLimit === 'number' && Number.isFinite(usdLimit) && usdLimit > 0
      ? { usdLimit: Math.round(usdLimit * 100) / 100 }
      : {}),
    pausedByLimit: false,
  };
}

export function checkBudgetGate(plan: PlanV12): BudgetGateResult {
  // 里程碑模式下“当前段”只是进度检查点；真正硬上限是总上限。自动解锁器会在安全点推进“当前段”。
  const limitTokens = Math.max(
    10_000,
    plan.budget.autoMilestone === true && typeof plan.budget.totalLimitTokens === 'number'
      ? Math.max(plan.budget.limitTokens, plan.budget.totalLimitTokens)
      : plan.budget.limitTokens,
  );
  const usedTokens = plan.usage.billedTokens;
  const remainingTokens = Math.max(0, limitTokens - usedTokens);
  const percentUsed = Math.min(100, Math.round((usedTokens / limitTokens) * 100));
  const workLimitsOn =
    plan.budget.workLimitsVersion === 1 &&
    typeof plan.budget.limitRequests === 'number' &&
    typeof plan.budget.limitRounds === 'number';
  const limitRequests = workLimitsOn ? Math.max(1, Math.floor(plan.budget.limitRequests!)) : undefined;
  const limitRounds = workLimitsOn ? Math.max(1, Math.floor(plan.budget.limitRounds!)) : undefined;
  const usedRequests = Math.max(0, plan.usage.requests);
  const usedRounds = usedRoundsOf(plan);
  const remainingRequests = limitRequests !== undefined ? Math.max(0, limitRequests - usedRequests) : undefined;
  const remainingRounds = limitRounds !== undefined ? Math.max(0, limitRounds - usedRounds) : undefined;
  const requestRatio = limitRequests !== undefined ? usedRequests / limitRequests : 0;
  const roundRatio = limitRounds !== undefined ? usedRounds / limitRounds : 0;
  const tokenRatio = usedTokens / limitTokens;
  const requestPercent = limitRequests !== undefined ? Math.min(100, Math.round(requestRatio * 100)) : undefined;
  const roundPercent = limitRounds !== undefined ? Math.min(100, Math.round(roundRatio * 100)) : undefined;

  let worstRuler: 'tokens' | 'requests' | 'rounds' = 'tokens';
  let worstRatio = tokenRatio;
  if (limitRequests !== undefined && requestRatio > worstRatio) {
    worstRuler = 'requests';
    worstRatio = requestRatio;
  }
  if (limitRounds !== undefined && roundRatio > worstRatio) {
    worstRuler = 'rounds';
    worstRatio = roundRatio;
  }
  const worstPercent = Math.round(worstRatio * 100);
  const level: BudgetGateResult['level'] = worstRatio >= 1 ? 'red' : worstRatio >= 0.8 ? 'yellow' : 'green';
  const common = {
    usedTokens,
    limitTokens,
    remainingTokens,
    percentUsed,
    usedRequests,
    ...(limitRequests !== undefined && remainingRequests !== undefined && requestPercent !== undefined
      ? { limitRequests, remainingRequests, requestPercent }
      : {}),
    usedRounds,
    ...(limitRounds !== undefined && remainingRounds !== undefined && roundPercent !== undefined
      ? { limitRounds, remainingRounds, roundPercent }
      : {}),
    worstPercent,
    worstRuler,
    level,
  };
  if (usedTokens >= limitTokens || (limitRequests !== undefined && usedRequests >= limitRequests) || (limitRounds !== undefined && usedRounds >= limitRounds)) {
    const hit =
      worstRuler === 'requests'
        ? `已达到请求次数工作上限（${limitRequests!.toLocaleString('en-US')} 次请求）：先暂停等你确认，已完成内容不会丢失。`
        : worstRuler === 'rounds'
          ? `已达到回合/返修轮数上限（${limitRounds!.toLocaleString('en-US')} 轮）：先暂停等你确认，已完成内容不会丢失。`
          : `已达到 token 工作额度（${limitTokens.toLocaleString('en-US')} tokens），先暂停等你确认，已完成的内容不会丢失；调高额度后即可接着干。`;
    return { ...common, ok: false, plainNotice: hit };
  }
  // 可选钱包护栏：默认不存在；仅当用户在设置里明确开启、且能拿到“已知单价”时才自动停。
  // 未知单价不会拿猜测金额叫停（旧版正是在这里误停免费/低价模型）。
  const walletLimit = plan.budget.walletGuardLimitUsd;
  if (typeof walletLimit === 'number' && walletLimit > 0) {
    const modelPolicy = plan.foundation?.userModelPolicy;
    const spec = resolvePriceSpec({
      ...(modelPolicy?.provider !== undefined ? { provider: modelPolicy.provider } : {}),
      ...(modelPolicy?.model !== undefined ? { model: modelPolicy.model } : {}),
    });
    if (spec.known) {
      try {
        const estimated = computeUsdCost(plan.usage, spec, { requests: plan.usage.requests });
        if (estimated.usd >= walletLimit) {
          return {
            ...common,
            ok: false,
            worstRuler: 'wallet',
            level: 'red',
            plainNotice: `可选钱包护栏达到上限：按已知单价估算约 $${estimated.usd.toFixed(4)}，已达到您设的 $${walletLimit.toFixed(2)}；先暂停等你确认（这是估算，不是真实账单）。`,
          };
        }
      } catch {
        // 估价失败不阻塞；未知价/计算失败只提示不自动停。
      }
    }
  }
  return {
    ...common,
    ok: true,
  };
}

export function cacheSavingsSummary(usage: TokenUsageSnapshot): {
  readonly cacheReadTokens: number;
  readonly reusePercent: number;
} {
  const totalInputView = usage.inputTokens + usage.cacheReadTokens;
  if (totalInputView <= 0) return { cacheReadTokens: 0, reusePercent: 0 };
  const reusePercent = Math.round((usage.cacheReadTokens / totalInputView) * 100);
  return {
    cacheReadTokens: usage.cacheReadTokens,
    reusePercent,
  };
}
