import {
  DEFAULT_BUDGET_TOKENS,
  type BudgetState,
  type PlanV12,
  type TokenUsageSnapshot,
} from '../core/types.js';
import type { UnitId } from '../core/ids.js';
import { refreshShadowLedger } from './shadow-ledger.js';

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

export function createBudgetState(limitTokens?: number, usdLimit?: number): BudgetState {
  const safeLimit =
    typeof limitTokens === 'number' && Number.isFinite(limitTokens) && limitTokens >= 10_000
      ? Math.floor(limitTokens)
      : DEFAULT_BUDGET_TOKENS;
  return {
    limitTokens: safeLimit,
    ...(typeof usdLimit === 'number' && Number.isFinite(usdLimit) && usdLimit > 0
      ? { usdLimit: Math.round(usdLimit * 100) / 100 }
      : {}),
    pausedByLimit: false,
  };
}

export function checkBudgetGate(plan: PlanV12): BudgetGateResult {
  const limitTokens = Math.max(10_000, plan.budget.limitTokens);
  const usedTokens = plan.usage.billedTokens;
  const remainingTokens = Math.max(0, limitTokens - usedTokens);
  const percentUsed = Math.min(100, Math.round((usedTokens / limitTokens) * 100));
  if (usedTokens >= limitTokens) {
    return {
      ok: false,
      usedTokens,
      limitTokens,
      remainingTokens: 0,
      percentUsed: 100,
      plainNotice: `已达到你设置的安全花费上限（${limitTokens.toLocaleString('en-US')} 额度），先暂停等你确认，已完成的内容不会丢失；调高上限后点「继续执行」即可接着干。`,
    };
  }
  return {
    ok: true,
    usedTokens,
    limitTokens,
    remainingTokens,
    percentUsed,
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
