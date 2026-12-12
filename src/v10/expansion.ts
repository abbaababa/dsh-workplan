// 10.0 展开编排：判定 + JIT 模型调用 + 落图 + 回退。
//
// 关键纪律：
//   1) 先判定，再调用模型：算账不划算就不花这次模型钱；
//   2) 模型失败/JSON 非法/展开校验收敛失败 → 按叶子跑，不把计划判失败；
//   3) 任何展开决策都写 decisionLog，界面能看见"为什么拆/不拆"。

import type { DecisionLogEntry, FanoutConfig, FanoutDecision, Plan10, WorkNode } from './types.js';
import { DEFAULT_FANOUT_CONFIG, MAX_LANES, MIN_LANES } from './types.js';
import { decideFanout } from './fanout.js';
import { estimateNodeTokens } from './ledger.js';
import type { UsageDelta } from './ledger.js';
import { expandPackage, refreshReady, setNodeState } from './plan.js';
import { isExpanded } from './graph.js';
import { expandWithModel } from './planner.js';
import type { ModelCall } from './planner.js';

export interface ExpandEligibility {
  eligible: boolean;
  reason: string;
  decision: FanoutDecision;
  laneCount: number;
}

/** 每车道固定开销与归并成本：给判定器算账用，属于保守常量 */
const FIXED_OVERHEAD = 2_000;
const MERGE_COST = 800;
const MAX_DECISIONS_KEPT = 200;

/** 预估表：只用于"值不值得拆"的算账，不作为事实 */
const SERIAL_STEPS: Readonly<Record<WorkNode['taskKind'], number>> = {
  code: 40,
  data: 32,
  doc: 24,
  analysis: 28,
  mixed: 32,
};

const STEP_TOKENS: Readonly<Record<WorkNode['taskKind'], number>> = {
  code: 600,
  data: 900,
  doc: 700,
  analysis: 800,
  mixed: 800,
};

const FAILURE_PROB: Readonly<Record<WorkNode['taskKind'], number>> = {
  code: 0.08,
  data: 0.16,
  doc: 0.06,
  analysis: 0.1,
  mixed: 0.12,
};

const NETWORK_INPUT = /https?:|www\.|\.pdf|\.html|api/i;

function hasNetworkInput(pkg: WorkNode): boolean {
  return pkg.inputs.some((item) => NETWORK_INPUT.test(item));
}

function laneCountOf(pkg: WorkNode): number {
  const hinted = pkg.laneHints.length > 0 ? pkg.laneHints.length : 3;
  return Math.max(MIN_LANES, Math.min(MAX_LANES, hinted));
}

/** 串行步数预估：按任务类型和 workload 给一个保守值 */
export function estimateSerialSteps(pkg: WorkNode): number {
  const base = SERIAL_STEPS[pkg.taskKind] ?? SERIAL_STEPS.mixed;
  const factor = pkg.workload === 'large' ? 1.5 : pkg.workload === 'medium' ? 1 : 0.7;
  const fromInputs = Math.min(20, pkg.inputs.length * 3);
  return Math.max(6, Math.round((base + fromInputs) * factor));
}

/** 每步新增 token 预估：来源型任务网页/PDF 输出大，代码/文档小 */
export function estimateStepTokens(pkg: WorkNode): number {
  const base = STEP_TOKENS[pkg.taskKind] ?? STEP_TOKENS.mixed;
  return Math.round(base * (hasNetworkInput(pkg) ? 1.4 : 1));
}

/** 单车道失败概率：来源型/网络型更高；代码/文档更低 */
export function estimateFailureProb(pkg: WorkNode): number {
  const base = FAILURE_PROB[pkg.taskKind] ?? FAILURE_PROB.mixed;
  return Math.min(0.6, base + (hasNetworkInput(pkg) ? 0.04 : 0));
}

function logDecision(plan: Plan10, entry: DecisionLogEntry): void {
  plan.decisions.push(entry);
  if (plan.decisions.length > MAX_DECISIONS_KEPT) {
    plan.decisions.splice(0, plan.decisions.length - MAX_DECISIONS_KEPT);
  }
}

function neutralDecision(): FanoutDecision {
  return {
    expand: false,
    laneCount: 1,
    reason: '',
    estimated: {
      serialTokens: 0,
      parallelTokens: 0,
      extraTokens: 0,
      serialWallMs: 0,
      parallelWallMs: 0,
      speedup: 0,
      failureGain: 0,
    },
  };
}

function refusal(reason: string, decision: FanoutDecision): ExpandEligibility {
  return { eligible: false, reason, decision, laneCount: 1 };
}

/** 判定一个包是否值得展开；不调用模型，不花钱 */
export function evaluateExpansion(
  plan: Plan10,
  pkg: WorkNode,
  capacity: number,
  config: FanoutConfig = DEFAULT_FANOUT_CONFIG,
): ExpandEligibility {
  const neutral = neutralDecision();

  if (pkg.kind !== 'package') return refusal('不是 package', neutral);
  if (pkg.state !== 'ready' && pkg.state !== 'pending') return refusal(`状态是 ${pkg.state}，不能展开`, neutral);
  if (pkg.expandPolicy === 'never') return refusal('expandPolicy=never', neutral);
  if (pkg.axis === 'none') return refusal('axis=none', neutral);
  if (pkg.workload === 'small' && pkg.expandPolicy !== 'always') return refusal('workload=small，拆开不划算', neutral);
  if (isExpanded(plan.nodes, pkg.id)) return refusal('已经展开过', neutral);

  const laneCount = laneCountOf(pkg);
  const decision = decideFanout(
    {
      laneCount,
      serialSteps: estimateSerialSteps(pkg),
      stepTokens: estimateStepTokens(pkg),
      fixedOverhead: FIXED_OVERHEAD,
      mergeCost: MERGE_COST,
      capacity,
      failureProb: estimateFailureProb(pkg),
      packageBudget: pkg.budget.maxTokens,
      coverageGain: pkg.acceptance.length >= 3 ? 0.15 : 0.05,
    },
    config,
  );

  if (pkg.expandPolicy === 'always') {
    const room = decision.laneCount >= MIN_LANES && capacity >= MIN_LANES;
    return {
      eligible: room,
      reason: room ? 'expandPolicy=always，强制展开' : 'expandPolicy=always 但没有并发槽',
      decision,
      laneCount: decision.laneCount,
    };
  }
  return { eligible: decision.expand, reason: decision.reason, decision, laneCount: decision.laneCount };
}

export interface ExpandRun {
  attempted: boolean;
  expanded: boolean;
  reason: string;
  laneIds: string[];
  mergeId: string | null;
  /** 本次展开模型调用花的 token（未展开/未调用时为 undefined） */
  usage?: Partial<UsageDelta>;
}

/** 判定 + 模型展开 + 落图；任何失败都回退成"按叶子跑"，不抛给调度器 */
export async function maybeExpand(
  plan: Plan10,
  pkg: WorkNode,
  capacity: number,
  contextPackPath: string,
  call: ModelCall,
  config: FanoutConfig = DEFAULT_FANOUT_CONFIG,
  now = Date.now(),
): Promise<ExpandRun> {
  const eligibility = evaluateExpansion(plan, pkg, capacity, config);
  logDecision(plan, {
    at: now,
    nodeId: pkg.id,
    action: eligibility.eligible ? 'expand' : 'skip-expand',
    reason: eligibility.reason,
    data: {
      ...eligibility.decision.estimated,
      laneCount: eligibility.laneCount,
    },
  });

  if (!eligibility.eligible) {
    return { attempted: false, expanded: false, reason: eligibility.reason, laneIds: [], mergeId: null };
  }

  const outcome = await expandWithModel(pkg, contextPackPath, call);
  if (!outcome.ok || !outcome.payload) {
    const reason = `车道模型失败（${outcome.error ?? '未知'}），按叶子跑`;
    logDecision(plan, { at: Date.now(), nodeId: pkg.id, action: 'skip-expand', reason });
    // 明确告警：不悄悄退回单任务，把“本该并行却没能并行”写进计划备注，用户和主代理都能看到
    plan.notes.push(`${pkg.id} 本该展开并行车道但车道模型失败，已按单任务执行：${reason}`);
    return {
      attempted: true,
      expanded: false,
      reason,
      laneIds: [],
      mergeId: null,
      ...(outcome.usage ? { usage: outcome.usage } : {}),
    };
  }

  try {
    const expansion = expandPackage(plan, pkg.id, outcome.payload.lanes, outcome.payload.merge, Date.now());
    const reason = `展开 ${expansion.lanes.length} 条车道 + 1 个归并`;
    logDecision(plan, {
      at: Date.now(),
      nodeId: pkg.id,
      action: 'expand',
      reason,
      data: { lanes: expansion.lanes.length, nodes: plan.nodes.length },
    });
    return {
      attempted: true,
      expanded: true,
      reason,
      laneIds: expansion.lanes.map((lane) => lane.id),
      mergeId: expansion.merge.id,
    };
  } catch (error) {
    const reason = `展开校验失败（${error instanceof Error ? error.message : String(error)}），按叶子跑`;
    logDecision(plan, { at: Date.now(), nodeId: pkg.id, action: 'skip-expand', reason });
    // expandPackage 在校验通过前不会写节点/状态；这里只兜底"已经进入 expanding"的极端情况
    if (pkg.state === 'expanding') {
      setNodeState(pkg, 'running');
      setNodeState(pkg, 'blocked');
    }
    refreshReady(plan);
    return {
      attempted: true,
      expanded: false,
      reason,
      laneIds: [],
      mergeId: null,
      ...(outcome.usage ? { usage: outcome.usage } : {}),
    };
  }
}

/** 估算这个包如果展开，大概能省多少墙钟/多少 token；给界面用 */
export function previewExpansion(plan: Plan10, pkg: WorkNode, capacity: number): FanoutDecision {
  return evaluateExpansion(plan, pkg, capacity).decision;
}

/** 给测试用：判断默认配置下 T1 型包是否值得展开 */
export function isFanoutWorthwhile(pkg: WorkNode, capacity = 8): boolean {
  return decideFanout({
    laneCount: laneCountOf(pkg),
    serialSteps: estimateSerialSteps(pkg),
    stepTokens: estimateStepTokens(pkg),
    fixedOverhead: FIXED_OVERHEAD,
    mergeCost: MERGE_COST,
    capacity,
    failureProb: estimateFailureProb(pkg),
    packageBudget: pkg.budget.maxTokens,
    coverageGain: 0.15,
  }).expand;
}

export { estimateNodeTokens };
