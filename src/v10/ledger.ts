// 层级账本：计划 → 包/节点；派活前查额+占额，跑完按实测结算。
//
// 三条纪律：
//   1) 预算不足只暂停：不降档、不超支、不偷偷少验收；
//   2) 估算用于“占额”，不是事实；跑完以实测覆盖；
//   3) 缓存命中单独记账，不冒充实测输入。
//
// 与 9.1.0 的差别：旧版只有计划一层、估算一律 8k 封顶；
// 新版每层都有预算，估算看任务类型/工作量/验收条数，封顶 20k，
// 且节点预算只是软上限：计划池还有额度时可以借用，避免单节点卡死整张计划。

import type { NodeBudget, Plan10, PlanUsage, WorkNode } from './types.js';
import { numOf } from './types.js';

/** 一次结算/记账的增量；字段全部可选，缺省按 0 */
export interface UsageDelta {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  estimatedTokens: number;
}

/** 账本快照：给界面展示用 */
export interface LedgerSnapshot {
  max: number;
  reserve: number;
  used: number;
  reserved: number;
  remaining: number;
  usage: PlanUsage;
}

/** 任务类型的估算基线 token */
const KIND_BASE: Readonly<Record<WorkNode['taskKind'], number>> = {
  analysis: 1_000,
  code: 2_600,
  data: 1_800,
  doc: 1_500,
  mixed: 2_000,
};

/** 工作量因子：大任务给更多额度，小任务保守 */
const WORKLOAD_FACTOR: Readonly<Record<WorkNode['workload'], number>> = {
  small: 0.8,
  medium: 1,
  large: 1.3,
};

const MIN_ESTIMATE = 800;
const MAX_ESTIMATE = 20_000;
/** 中英混合场景下按每 2 字符 ≈ 1 token 粗算 */
const CHARS_PER_TOKEN = 2;
/** 每条验收平均需要 120 token 去核验/写证据 */
const ACCEPTANCE_COST = 120;

/** 取字符串长度；旧档/坏档字段缺失时按 0 处理，不让估值函数抛错 */
function charCount(value: unknown): number {
  return typeof value === 'string' ? value.length : 0;
}

/** 统计节点任务书的字符数（标题/目标/产物/输入/质量/验收） */
function briefChars(node: WorkNode): number {
  let total = charCount(node.title) + charCount(node.goal) + charCount(node.deliverable);
  for (const item of node.inputs) total += charCount(item);
  for (const item of node.quality) total += charCount(item);
  for (const item of node.acceptance) total += charCount(item.text);
  return total;
}

/**
 * 估算一个节点要花多少 token：只用于派活前占额，跑完用实测覆盖。
 * 估算与任务类型、工作量、任务书长度、验收条数相关，夹在 [800, 20000]。
 */
export function estimateNodeTokens(node: WorkNode): number {
  const briefTokens = Math.ceil(briefChars(node) / CHARS_PER_TOKEN);
  const acceptanceCost = node.acceptance.length * ACCEPTANCE_COST;
  const base = KIND_BASE[node.taskKind] ?? KIND_BASE.mixed;
  const factor = WORKLOAD_FACTOR[node.workload] ?? 1;
  const raw = Math.ceil((briefTokens * 2 + acceptanceCost + base) * factor);
  if (!Number.isFinite(raw)) return MIN_ESTIMATE;
  return Math.min(MAX_ESTIMATE, Math.max(MIN_ESTIMATE, Math.floor(raw)));
}

/** 新节点预算：只有上限，其余计数从 0 开始 */
export function defaultNodeBudget(maxTokens = 20_000): NodeBudget {
  return {
    maxTokens: Math.max(800, Math.floor(maxTokens)),
    reserveTokens: 0,
    reserved: 0,
    used: 0,
    estimated: 0,
    requests: 0,
    cacheRead: 0,
    cacheWrite: 0,
  };
}

/** 增量清洗：负数与小数一律按 0/整数处理，避免账目出现 NaN */
function cleanDelta(delta: Partial<UsageDelta>): UsageDelta {
  return {
    requests: numOf(delta.requests, 0),
    inputTokens: numOf(delta.inputTokens, 0),
    outputTokens: numOf(delta.outputTokens, 0),
    cacheReadTokens: numOf(delta.cacheReadTokens, 0),
    cacheWriteTokens: numOf(delta.cacheWriteTokens, 0),
    estimatedTokens: numOf(delta.estimatedTokens, 0),
  };
}

/** 一次 delta 的真实花销：输入 + 输出 + 缓存读 + 缓存写 + 估算 */
function deltaCost(delta: UsageDelta): number {
  return (
    delta.inputTokens +
    delta.outputTokens +
    delta.cacheReadTokens +
    delta.cacheWriteTokens +
    delta.estimatedTokens
  );
}

function addUsage(usage: PlanUsage, delta: UsageDelta): void {
  usage.requests += delta.requests;
  usage.inputTokens += delta.inputTokens;
  usage.outputTokens += delta.outputTokens;
  usage.cacheReadTokens += delta.cacheReadTokens;
  usage.cacheWriteTokens += delta.cacheWriteTokens;
  usage.estimatedTokens += delta.estimatedTokens;
}

/** 计划累计计费口径 */
export function billed(usage: PlanUsage): number {
  return (
    usage.inputTokens +
    usage.outputTokens +
    usage.cacheReadTokens +
    usage.cacheWriteTokens +
    usage.estimatedTokens
  );
}

export class Ledger10 {
  readonly plan: Plan10;

  constructor(plan: Plan10) {
    this.plan = plan;
  }

  /** 计划层当前被占用的额度（所有节点 reserved 之和） */
  reserved(): number {
    let total = 0;
    for (const node of this.plan.nodes) total += Math.max(0, node.budget.reserved);
    return total;
  }

  /** 计划层已花（按计费口径，而不是只看输入） */
  used(): number {
    return billed(this.plan.usage);
  }

  /** 计划层剩余可用：总额 - 预留 - 已花 - 已占 */
  remaining(): number {
    const max = Math.max(0, this.plan.budget.maxTokens);
    const reserve = Math.min(Math.max(0, this.plan.budget.reserveTokens), max);
    return Math.max(0, max - reserve - this.used() - this.reserved());
  }

  snapshot(): LedgerSnapshot {
    return {
      max: this.plan.budget.maxTokens,
      reserve: this.plan.budget.reserveTokens,
      used: this.used(),
      reserved: this.reserved(),
      remaining: this.remaining(),
      usage: { ...this.plan.usage },
    };
  }

  /** 节点还剩多少额度（软上限，可以为 0） */
  private nodeRemaining(budget: NodeBudget): number {
    return Math.max(0, budget.maxTokens - budget.reserved - budget.used);
  }

  /**
   * 能不能付得起：
   *   - 计划总账是硬上限：不够就是不够；
   *   - 节点预算是软上限：计划池还有额度就允许借用，避免单节点因为估算偏小卡死整张计划。
   */
  canAfford(estimate: number, node?: WorkNode | null): boolean {
    const cost = Math.max(0, Math.floor(estimate));
    if (cost === 0) return true;
    if (cost > this.remaining()) return false;
    const budget = node?.budget;
    if (!budget) return true;
    return cost <= this.nodeRemaining(budget) || this.remaining() >= cost;
  }

  /** 占额：成功返回 true；失败不改任何账本 */
  reserve(estimate: number, node?: WorkNode | null): boolean {
    const cost = Math.max(0, Math.floor(estimate));
    if (!this.canAfford(cost, node)) return false;
    const budget = node?.budget;
    if (budget) {
      const remaining = this.nodeRemaining(budget);
      if (cost > remaining) {
        // 软性补额：最多补到计划总上限；总账仍然有上限
        budget.maxTokens = Math.min(this.plan.budget.maxTokens, budget.maxTokens + (cost - remaining));
      }
      budget.reserved += cost;
      budget.estimated = Math.max(budget.estimated, cost);
    }
    return true;
  }

  /** 记账但不退预留：同一次派活内多次尝试时用，最后统一 settle 释放 */
  charge(delta: Partial<UsageDelta>, node?: WorkNode | null): void {
    const clean = cleanDelta(delta);
    const budget = node?.budget;
    if (budget) {
      budget.used += deltaCost(clean);
      budget.requests += clean.requests;
      budget.cacheRead += clean.cacheReadTokens;
      budget.cacheWrite += clean.cacheWriteTokens;
    }
    addUsage(this.plan.usage, clean);
    this.plan.updatedAt = Date.now();
  }

  /** 结算：先退回预留，再按实测入账；实测超预留也如实记 */
  settle(reserved: number, delta: Partial<UsageDelta>, node?: WorkNode | null): void {
    const clean = cleanDelta(delta);
    const budget = node?.budget;
    if (budget) {
      budget.reserved = Math.max(0, budget.reserved - Math.max(0, Math.floor(reserved)));
      budget.used += deltaCost(clean);
      budget.requests += clean.requests;
      budget.cacheRead += clean.cacheReadTokens;
      budget.cacheWrite += clean.cacheWriteTokens;
    }
    addUsage(this.plan.usage, clean);
    this.plan.updatedAt = Date.now();
  }

  /** 只暂停，不降档：调用方拿到 false 后必须暂停计划并写原因 */
  ensure(estimate: number, node?: WorkNode | null): boolean {
    return this.canAfford(estimate, node);
  }
}
