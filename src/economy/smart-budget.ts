import type {
  BudgetState,
  PlanV12,
  SmartBudgetState,
  UnitRuntime,
  WorkplanSettingsV12,
} from '../core/types.js';
import type { UnitId } from '../core/ids.js';
import { applyPlanBudgetOptions, ensureWorkLimits } from './ledger.js';

/** 与旧计划兼容的默认策略；新计划在设置没有明确选择时使用智能方式。 */
export type AutoBudgetMode = 'smart' | 'milestone' | 'fixed';

export interface BudgetHistorySample {
  readonly complexityScore: number;
  readonly tokens: number;
}

export interface SmartReconcileOptions {
  /** 当前这一批将要派发的步骤；用于只放行下一批需要的工作量。 */
  readonly nextUnitIds?: readonly UnitId[];
  /** 允许根据验收过的真实用量上调自动顶线。 */
  readonly allowCeilingGrowth?: boolean;
}

export interface SmartReconcileResult {
  readonly plan: PlanV12;
  readonly changed: boolean;
  readonly reason?: string;
}

const CALIBRATION_VERSION = 'smart-budget-v1';
const RESERVE_RATIO = 0.2;
const INITIAL_MARGIN = 1.25;
const CEILING_MARGIN = 1.35;

function nonNegativeInt(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

export function autoBudgetModeOf(settings: WorkplanSettingsV12): AutoBudgetMode {
  if (settings.autoBudgetMode === 'smart' || settings.autoBudgetMode === 'milestone' || settings.autoBudgetMode === 'fixed') {
    return settings.autoBudgetMode;
  }
  // 旧设置明确关闭过里程碑，视为明确不要自动追加；其余升级为新的智能方式。
  if (settings.milestoneMode === 'off') return 'fixed';
  return 'smart';
}

function tokensPerComplexityPoint(history: readonly BudgetHistorySample[] | undefined, defaultBudgetTokens: number): number {
  const fallback = Math.max(500, Math.round(defaultBudgetTokens / 300));
  const observations = (history ?? [])
    .filter((item) => Number.isFinite(item.tokens) && item.tokens >= 1_000 && Number.isFinite(item.complexityScore))
    .map((item) => item.tokens / (Math.max(5, Math.min(100, item.complexityScore)) + 20))
    .filter((value) => Number.isFinite(value) && value >= 100 && value <= 100_000)
    .sort((a, b) => a - b);
  if (observations.length === 0) return fallback;
  const middle = Math.floor(observations.length / 2);
  const median = observations.length % 2 === 1
    ? observations[middle]!
    : (observations[middle - 1]! + observations[middle]!) / 2;
  return Math.max(500, Math.round(median));
}

function estimateUnit(unit: Pick<UnitRuntime, 'spec'>, perPoint: number): number {
  const complexity = Math.max(5, Math.min(100, unit.spec.complexityScore ?? 50));
  return Math.max(5_000, Math.round(perPoint * (complexity + 20)));
}

function initialWave(units: readonly UnitRuntime[]): readonly UnitRuntime[] {
  const ready = units.filter((unit) => unit.spec.dependsOn.length === 0);
  return ready.length > 0 ? ready : units.slice(0, 1);
}

export function createSmartBudget(
  units: readonly UnitRuntime[],
  settings: WorkplanSettingsV12,
  history?: readonly BudgetHistorySample[],
): BudgetState {
  const baseTokens = Math.max(10_000, Math.floor(settings.defaultBudgetTokens));
  const perPoint = tokensPerComplexityPoint(history, baseTokens);
  const unitForecasts: Record<string, number> = {};
  let production = 0;
  for (const unit of units) {
    const forecast = estimateUnit(unit, perPoint);
    unitForecasts[unit.spec.id] = forecast;
    production += forecast;
  }
  if (units.length === 0) production = Math.max(10_000, Math.round(baseTokens / 4));
  const reserve = Math.max(20_000, Math.round(production * RESERVE_RATIO));
  const wanted = production + reserve;
  // 有限的自保护上界：默认最多按估算起点的 8 倍自动准备；再大就必须请用户明确提高上限。
  const hardCeiling = baseTokens * 8;
  const autoCeiling = Math.max(50_000, Math.min(hardCeiling, Math.round(wanted * CEILING_MARGIN)));
  const wave = initialWave(units);
  const waveTokens = wave.reduce((sum, unit) => sum + (unitForecasts[unit.spec.id] ?? 0), 0);
  const initialLimit = Math.max(10_000, Math.min(
    autoCeiling - reserve,
    Math.round(waveTokens * INITIAL_MARGIN),
  ));
  const mode = autoBudgetModeOf(settings);
  const oldStyle = applyPlanBudgetOptions(ensureWorkLimits(createBaseBudget(baseTokens, units.length), units.length), units.length, {
    milestoneMode: mode === 'milestone' ? 'auto' : 'off',
    ...(settings.walletGuard ? { walletGuard: settings.walletGuard } : {}),
  });
  if (mode !== 'smart') return oldStyle;
  const smartBudget: SmartBudgetState = {
    version: 1,
    estimateTokens: production,
    autoCeilingTokens: autoCeiling,
    hardCeilingTokens: hardCeiling,
    qualityReserveTokens: reserve,
    reserveReleased: false,
    unitForecasts,
    historySamples: history?.length ?? 0,
    basis: CALIBRATION_VERSION,
    lastDecision: `按 ${units.length} 个步骤的复杂程度${history?.length ? `与本机 ${history.length} 条真实步骤用量` : '估算'}；为验收预留 ${reserve.toLocaleString('en-US')} token。`,
    lastChangedAt: Date.now(),
  };
  return {
    ...oldStyle,
    limitTokens: initialLimit,
    totalLimitTokens: autoCeiling,
    autoMilestone: false,
    smartBudget,
  };
}

function createBaseBudget(limitTokens: number, steps: number): BudgetState {
  // 只构造旧预算的基础骨架；智能模式随后会覆盖它自己的额度字段。
  const workLimitVersion = 1 as const;
  const n = Math.max(1, Math.floor(steps));
  return {
    limitTokens,
    limitRequests: Math.max(200, Math.min(1000, Math.round(80 * n))),
    limitRounds: Math.max(6, Math.round(4 * n + 6)),
    workLimitsVersion: workLimitVersion,
    pausedByLimit: false,
  };
}

function effectiveCeiling(smart: SmartBudgetState): number {
  const automatic = Math.max(10_000, Math.min(smart.autoCeilingTokens, smart.hardCeilingTokens));
  return smart.userCeilingTokens !== undefined ? Math.max(10_000, smart.userCeilingTokens) : automatic;
}

function median(values: readonly number[]): number {
  const sorted = [...values].filter(Number.isFinite).sort((a, b) => a - b);
  if (sorted.length === 0) return 0;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/**
 * 唯一允许自动改动额度的入口。额度闸门只负责放行或拦截，绝不自己加钱。
 * - 普通步骤按“下一批”放行，不能提前烧完整笔预算；
 * - 验收开始时才放行验收专款；
 * - 只用已经验收过的真实用量修正估算，不因为单纯花完额度就加钱。
 */
export function reconcileSmartBudget(
  plan: PlanV12,
  trigger: 'dispatch' | 'audit' | 'mid-unit',
  options: SmartReconcileOptions = {},
): SmartReconcileResult {
  const smart = plan.budget.smartBudget;
  if (!smart || plan.budget.autoMilestone === true) return { plan, changed: false };
  const used = nonNegativeInt(plan.usage.billedTokens);
  // 验收专款一旦放行，普通生产派发/返修续跑不得再把它扣回去；否则会反复
  // 在全额上限与“上限减预留”之间摇摆，甚至在已用额接近上限时把限额定成
  // used 导致 checkBudgetGate 立刻判定超限。只有显式重新锁定才可清零该标志。
  const reserve = smart.reserveReleased ? 0 : smart.qualityReserveTokens;
  const productionCap = Math.max(used, effectiveCeiling(smart) - reserve);
  let nextSmart = smart;
  let reason = '';

  if (trigger === 'audit') {
    const ceiling = effectiveCeiling(smart);
    if (plan.budget.limitTokens >= ceiling && smart.reserveReleased) return { plan, changed: false };
    nextSmart = {
      ...smart,
      reserveReleased: true,
      lastDecision: '所有步骤已收卷，放行验收专款用于最终核对和针对缺口的修补。',
      lastChangedAt: Date.now(),
    };
    return {
      plan: {
        ...plan,
        budget: { ...plan.budget, limitTokens: ceiling, totalLimitTokens: ceiling, smartBudget: nextSmart },
      },
      changed: true,
      reason: '放行验收专款',
    };
  }

  if (options.allowCeilingGrowth && smart.userCeilingTokens === undefined) {
    const completed = plan.units.filter((unit) => unit.state === 'done' && (unit.tokens?.billedTokens ?? 0) > 0);
    const ratios = completed
      .map((unit) => {
        const forecast = smart.unitForecasts[unit.spec.id];
        return forecast && unit.tokens.billedTokens > forecast * 2 ? unit.tokens.billedTokens / forecast : 0;
      })
      .filter((ratio) => ratio > 1.25 && ratio < 20);
    if (ratios.length > 0) {
      const ratio = median(ratios);
      const remaining = plan.units
        .filter((unit) => unit.state === 'pending' || unit.state === 'running' || unit.state === 'blocked')
        .reduce((sum, unit) => sum + (smart.unitForecasts[unit.spec.id] ?? 0) * ratio, 0);
      const wanted = Math.round(used + remaining + smart.qualityReserveTokens);
      const grown = Math.min(smart.hardCeilingTokens, Math.round(wanted * 1.1));
      if (grown > smart.autoCeilingTokens && grown > effectiveCeiling(smart) - smart.qualityReserveTokens) {
        nextSmart = {
          ...smart,
          autoCeilingTokens: grown,
          lastDecision: `已验收步骤的真实用量高于原估算，按实际比例把自动顶线调到 ${grown.toLocaleString('en-US')} token，仍受绝对安全上限约束。`,
          lastChangedAt: Date.now(),
        };
        reason = '按验收过的真实用量修正顶线';
      }
    }
  }

  let targetLimit = plan.budget.limitTokens;
  let batchIds = options.nextUnitIds ?? [];
  if (trigger === 'mid-unit' && batchIds.length === 0) {
    // 先按正在干/正在修的那几步估算“过桥费”，一次只补一个步长，不把整笔生产额度一次放完。
    batchIds = plan.units
      .filter((unit) => unit.state === 'running' || unit.state === 'verifying' || unit.state === 'repairing')
      .map((unit) => unit.spec.id);
  }
  const batch = batchIds.reduce((sum, id) => sum + (smart.unitForecasts[id] ?? 0), 0);
  const nextForecast = batch > 0 ? Math.round((used + batch) * INITIAL_MARGIN) : used;
  targetLimit = Math.min(productionCap, Math.max(targetLimit, nextForecast));
  targetLimit = Math.max(used, targetLimit);
  if (targetLimit === plan.budget.limitTokens && nextSmart === smart) return { plan, changed: false };

  const decision = reason || '已验收当前步骤；按下一批工作自动放行额度，没有向用户要额度。';
  nextSmart = { ...nextSmart, lastDecision: decision, lastChangedAt: Date.now() };
  return {
    plan: {
      ...plan,
      budget: {
        ...plan.budget,
        limitTokens: targetLimit,
        totalLimitTokens: effectiveCeiling(nextSmart),
        smartBudget: nextSmart,
      },
    },
    changed: true,
    reason: reason || '按验收进展自动放行下一批额度',
  };
}

/** 用户在界面明确设定上限时使用：亲手设的数永远优先，自动机制只能在它下面工作。 */
export function applyUserCeiling(plan: PlanV12, value: number, autoResume: boolean): PlanV12 {
  const requested = Math.max(10_000, Math.floor(value));
  const smart = plan.budget.smartBudget;
  if (!smart || plan.budget.autoMilestone === true) return plan;
  const reserve = smart.reserveReleased ? 0 : smart.qualityReserveTokens;
  const productionCap = Math.max(0, requested - reserve);
  const nextLimit = smart.reserveReleased ? requested : Math.max(plan.usage.billedTokens, productionCap);
  return {
    ...plan,
    budget: {
      ...plan.budget,
      smartBudget: {
        ...smart,
        userCeilingTokens: requested,
        lastDecision: `用户亲手设定本次上限为 ${requested.toLocaleString('en-US')} token；自动机制不会越过它。`,
        lastChangedAt: Date.now(),
      },
      totalLimitTokens: requested,
      limitTokens: nextLimit,
      pausedByLimit: false,
    },
    state: plan.state === 'paused_budget' && !autoResume ? 'paused_user' : plan.state,
    updatedAt: Date.now(),
  };
}

/** 从本机既有计划里收集真实子步骤用量；不读取模型配置、不联网、不产生任何调用。 */
export function budgetHistoryFromPlans(plans: readonly PlanV12[]): BudgetHistorySample[] {
  const samples: BudgetHistorySample[] = [];
  for (const plan of plans) {
    if (plan.archived) continue;
    for (const unit of plan.units) {
      if (unit.state !== 'done') continue;
      const score = unit.spec.complexityScore;
      const tokens = unit.tokens?.billedTokens ?? 0;
      if (typeof score !== 'number' || !Number.isFinite(score) || tokens < 1_000) continue;
      samples.push({ complexityScore: score, tokens });
    }
  }
  return samples;
}
