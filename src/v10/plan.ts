// 计划工厂与状态机。
//
// 这个模块只做三件事：
//   1) 把“包草稿”变成合法的 WorkNode[]；
//   2) 展开：把 package 变成 lane + merge（先校验，后落盘）；
//   3) 状态迁移：只允许契约里的迁移，绝不跳步。
//
// 所有节点都放在一个扁平数组里，用 kind/parentId 表达两级关系：
// 这样持久化、图算法、回放都简单，也不需要嵌套 JSON。
// 本模块不派子代理、不写文件，调用方（服务/调度器）负责持久化。

import type {
  Acceptance,
  EffortTier,
  NodeState,
  Plan10,
  PlanBudget,
  PlanState,
  TaskKind,
  Triage,
  WorkNode,
} from './types.js';
import { DEFAULT_BUDGET, MAX_PACKAGES, SCHEMA_VERSION, numOf } from './types.js';
import { acceptanceId, laneId, mergeId, newNonce, newPlanId, packageId, stableId } from './ids.js';
import { defaultNodeBudget, estimateNodeTokens } from './ledger.js';
import { applyConsensusEffort } from './effort.js';
import { validateExpansion, validateGraph } from './graph.js';

/** 包草稿：规划器的输出，展开前的形态 */
export interface PackageDraft {
  title: string;
  goal: string;
  inputs: string[];
  deliverable: string;
  acceptance: string[];
  quality: string[];
  dependsOn: number[];
  readOnly: boolean;
  workload: WorkNode['workload'];
  taskKind: TaskKind;
  axis: WorkNode['axis'];
  expandPolicy: WorkNode['expandPolicy'];
  laneHints: string[];
  effort: EffortTier;
  effortSource: WorkNode['effortSource'];
  effortHint?: { tier: EffortTier; confidence: number };
}

/** 车道草稿：JIT 展开时模型按包产出的切片 */
export interface LaneDraft {
  title: string;
  goal: string;
  inputs: string[];
  deliverable: string;
  acceptance: string[];
  quality: string[];
  dependsOnLanes: number[];
  covers?: string[];
  readOnly: boolean;
  workload: WorkNode['workload'];
  taskKind: TaskKind;
  effort: EffortTier;
}

/** 归并草稿：每个展开包恰好一个 */
export interface MergeDraft {
  title: string;
  goal: string;
  deliverable: string;
  acceptance: string[];
  quality: string[];
  /** 确定性装配策略；缺省时按产出内容自动判断（JSON 合并 / 文本拼接） */
  assemble?: { mode: 'auto' | 'concat' | 'json' | 'none'; separator?: string };
  /** 共享常量表：车道任务书与归并一致性都按它统一口径 */
  constants?: Record<string, string>;
}

/** 建计划入参 */
export interface CreatePlanInput {
  task: string;
  sessionId: string;
  cwd: string;
  packages: PackageDraft[];
  triage: Triage;
  sourceMessageId?: string | null;
  intent?: string;
  budget?: Partial<PlanBudget>;
  effortMode?: Plan10['effortMode'];
  qualityMode?: Plan10['qualityMode'];
  economyMode?: boolean;
  pendingQuestions?: string[];
  now?: number;
}

/** 计划状态迁移表：未列出的迁移一律拒绝 */
const PLAN_TRANSITIONS: Readonly<Record<PlanState, readonly PlanState[]>> = {
  draft: ['awaiting-confirm', 'ready', 'cancelled'],
  'awaiting-confirm': ['ready', 'cancelled'],
  ready: ['running', 'cancelled'],
  running: ['paused', 'blocked', 'done', 'cancelled'],
  paused: ['awaiting-confirm', 'running', 'cancelled'],
  blocked: ['awaiting-confirm', 'running', 'cancelled'],
  done: [],
  cancelled: [],
};

/** 节点状态迁移表：done 是终态；恢复只能走 resetForRetry */
const NODE_TRANSITIONS: Readonly<Record<NodeState, readonly NodeState[]>> = {
  pending: ['ready', 'waiting', 'skipped'],
  ready: ['expanding', 'running', 'merging', 'waiting', 'skipped'],
  waiting: ['pending', 'expanding', 'skipped'],
  expanding: ['running', 'merging', 'done', 'blocked'],
  running: ['judging', 'blocked', 'skipped'],
  judging: ['running', 'merging', 'done', 'blocked'],
  merging: ['done', 'blocked'],
  done: [],
  blocked: ['pending', 'expanding'],
  skipped: ['pending', 'expanding'],
};

/** 归并没有显式验收时的默认验收：确定性检查三项 */
const DEFAULT_MERGE_ACCEPTANCE: readonly string[] = [
  '覆盖矩阵无缺口',
  '所有车道产物存在且非空',
  '跨车道共享常量一致',
];

export function canTransitionPlan(from: PlanState, to: PlanState): boolean {
  return (PLAN_TRANSITIONS[from] ?? []).includes(to);
}

export function canTransitionNode(from: NodeState, to: NodeState): boolean {
  return (NODE_TRANSITIONS[from] ?? []).includes(to);
}

/** 字符串列表清洗：trim、丢空、保序；limit 只在需要时截断 */
function cleanList(values: readonly unknown[], limit = Number.MAX_SAFE_INTEGER): string[] {
  const result: string[] = [];
  for (const value of values) {
    const text = String(value ?? '').trim();
    if (!text) continue;
    result.push(text);
    if (result.length >= limit) break;
  }
  return result;
}

/** 验收清洗：空文本丢弃，编号按位次重排 A1..An */
function acceptanceList(texts: readonly string[]): Acceptance[] {
  return cleanList(texts).map((text, index) => ({ id: acceptanceId(index + 1), text }));
}

/** 依赖序号 → 节点号：只接受 1..count，去重保序，越界忽略（不静默“修正”） */
function normalizeDeps(deps: readonly number[], count: number): string[] {
  const seen = new Set<number>();
  const result: string[] = [];
  for (const raw of deps) {
    const value = Math.floor(raw);
    if (!Number.isInteger(value) || value < 1 || value > count) continue;
    if (seen.has(value)) continue;
    seen.add(value);
    result.push(packageId(value));
  }
  return result;
}

/** 包草稿 → 顶层 package 节点 */
export function packageToNode(draft: PackageDraft, index: number, total: number): WorkNode {
  const node: WorkNode = {
    id: packageId(index),
    kind: 'package',
    parentId: null,
    title: String(draft.title ?? '').trim().slice(0, 60),
    goal: String(draft.goal ?? '').trim(),
    inputs: cleanList(draft.inputs),
    deliverable: String(draft.deliverable ?? '').trim(),
    acceptance: acceptanceList(draft.acceptance),
    quality: cleanList(draft.quality),
    dependsOn: normalizeDeps(draft.dependsOn, total),
    readOnly: draft.readOnly === true,
    workload: draft.workload,
    taskKind: draft.taskKind,
    axis: draft.axis,
    expandPolicy: draft.expandPolicy,
    laneHints: cleanList(draft.laneHints, 6),
    effort: draft.effort,
    effortSource: draft.effortSource,
    ...(draft.effortHint ? { effortHint: { ...draft.effortHint } } : {}),
    budget: defaultNodeBudget(20_000),
    state: 'pending',
    attempts: 0,
    repairs: 0,
    startedAt: null,
    finishedAt: null,
    report: null,
    verify: null,
    failure: null,
    nonce: newNonce(),
  };
  // 智能选档：模型票 + 规则票 + 风险下限合成最终档位，如实标注来源（问题 6/12）
  applyConsensusEffort(node, draft.effortHint?.tier ?? draft.effort);
  return node;
}

/** 计划级默认预算：节点上限随包数放大，token 上限保持默认，预留不超过总额 */
function defaultBudgetFor(count: number): PlanBudget {
  const base = DEFAULT_BUDGET;
  return {
    maxNodes: Math.max(base.maxNodes, count * 8),
    maxRequests: base.maxRequests,
    maxTokens: base.maxTokens,
    reserveTokens: Math.min(base.reserveTokens, base.maxTokens),
  };
}

/**
 * 校验脚本归一（保留修复）：
 * 负责“写校验脚本”的节点，不能在脚本还没写出来时就要求运行 `--all` 扫描全部产物。
 * 这里只删掉这类验收；删空了就给一条最小可核验的“文件存在且非空”。
 */
function normalizeValidationNodes(nodes: WorkNode[]): void {
  for (const node of nodes) {
    const isScript = /\.(?:py|sh|mjs|cjs)$/i.test(node.deliverable.trim());
    const isCreator = /(建立|编写|创建|write|create|生成).{0,12}(脚本|script|校验|验收)/i.test(
      `${node.title} ${node.goal}`,
    );
    if (!isScript || !isCreator) continue;
    const kept = node.acceptance.filter(
      (item) => !/(?:python3?|node|bash|sh)\b[^\n]*(?:--all|validate|check|校验|验收)/i.test(item.text),
    );
    node.acceptance =
      kept.length > 0 ? kept : [{ id: acceptanceId(1), text: `test -s ${node.deliverable}` }];
  }
}

/** 建计划：校验包数量/图合法/预算，然后写默认状态 */
export function createPlan10(input: CreatePlanInput): Plan10 {
  const now = input.now ?? Date.now();
  const packages = [...input.packages];
  if (packages.length < 1 || packages.length > MAX_PACKAGES) {
    throw new Error(`顶层 package 必须在 1-${MAX_PACKAGES} 个之间（收到 ${packages.length} 个）`);
  }

  const nodes = packages.map((draft, index) => packageToNode(draft, index + 1, packages.length));
  normalizeValidationNodes(nodes);
  const problems = validateGraph(nodes);
  if (problems.length > 0) throw new Error(problems.map((item) => item.message).join('；'));

  const budget: PlanBudget = {
    ...defaultBudgetFor(nodes.length),
    ...(input.budget?.maxNodes !== undefined
      ? { maxNodes: numOf(input.budget.maxNodes, DEFAULT_BUDGET.maxNodes, 1, 200) }
      : {}),
    ...(input.budget?.maxRequests !== undefined
      ? { maxRequests: numOf(input.budget.maxRequests, DEFAULT_BUDGET.maxRequests, 1, 500) }
      : {}),
    ...(input.budget?.maxTokens !== undefined
      ? { maxTokens: numOf(input.budget.maxTokens, DEFAULT_BUDGET.maxTokens, 2_000, 10_000_000) }
      : {}),
    ...(input.budget?.reserveTokens !== undefined
      ? { reserveTokens: numOf(input.budget.reserveTokens, DEFAULT_BUDGET.reserveTokens, 0, 10_000_000) }
      : {}),
  };
  if (budget.reserveTokens > budget.maxTokens) budget.reserveTokens = budget.maxTokens;

  const plan: Plan10 = {
    schemaVersion: SCHEMA_VERSION,
    planId: newPlanId(now),
    sessionId: input.sessionId,
    sourceMessageId: input.sourceMessageId ?? null,
    fingerprint: stableId(input.task),
    cwd: input.cwd,
    task: input.task,
    intent: String(input.intent ?? input.task).slice(0, 500),
    taskSummary: String(input.task).replace(/\s+/g, ' ').trim().slice(0, 200),
    createdAt: now,
    updatedAt: now,
    state: 'draft',
    nodes,
    budget,
    usage: {
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      estimatedTokens: 0,
    },
    triage: input.triage,
    notes: [],
    pendingQuestions: [...(input.pendingQuestions ?? [])],
    degradation: null,
    decisions: [],
    effortMode: input.effortMode === 'uniform' ? 'uniform' : 'adaptive',
    qualityMode: input.qualityMode ?? 'balanced',
    economyMode: input.economyMode === true,
  };
  distributeBudget(plan);
  // 有阻塞问题就先停在等待确认；没有才允许执行
  plan.state = plan.pendingQuestions.length > 0 ? 'awaiting-confirm' : 'ready';
  refreshReady(plan);
  return plan;
}

/** 把计划预算按包数平均分到每个 package；展开时再分给 lane/merge */
export function distributeBudget(plan: Plan10): void {
  const packages = plan.nodes.filter((node) => node.kind === 'package');
  if (packages.length === 0) return;
  // 预留是“不能花”的底仓；可用额度至少留 2000，避免除零后每包 0
  const usable = Math.max(2_000, plan.budget.maxTokens - plan.budget.reserveTokens);
  const each = Math.max(800, Math.floor(usable / packages.length));
  for (const node of packages) {
    node.budget = defaultNodeBudget(each);
    node.budget.estimated = estimateNodeTokens(node);
  }
}

/**
 * 真正会派子代理执行的叶子节点：
 *   - 展开后的 package 不再重复计数（它自己不派活，只等 merge）；
 *   - merge 是主流程确定性步骤，也不计入“子任务数”。
 */
export function executableNodes(plan: Plan10): WorkNode[] {
  const parentIds = new Set(
    plan.nodes
      .filter(
        (node) =>
          node.kind === 'package' &&
          plan.nodes.some(
            (child) =>
              child.parentId === node.id && (child.kind === 'lane' || child.kind === 'merge'),
          ),
      )
      .map((node) => node.id),
  );
  return plan.nodes.filter((node) => node.kind !== 'merge' && !parentIds.has(node.id));
}

/** 计划状态迁移：非法迁移返回 false，不改任何字段 */
export function setPlanState(plan: Plan10, next: PlanState, note?: string): boolean {
  if (!canTransitionPlan(plan.state, next)) return false;
  plan.state = next;
  plan.updatedAt = Date.now();
  if (note && note.trim()) plan.notes.push(note.trim());
  return true;
}

/** 节点状态迁移：非法迁移返回 false；合法迁移顺手维护 startedAt/finishedAt */
export function setNodeState(node: WorkNode, next: NodeState, now = Date.now()): boolean {
  if (!canTransitionNode(node.state, next)) return false;
  node.state = next;
  if (next === 'running' && node.startedAt === null) node.startedAt = now;
  if (next === 'done' || next === 'blocked' || next === 'skipped') node.finishedAt = now;
  return true;
}

/** 把 pending/waiting 且前置全部 done 的节点放回 ready；返回被放回的 id */
export function refreshReady(plan: Plan10): string[] {
  const byId = new Map(plan.nodes.map((node) => [node.id, node]));
  const changed: string[] = [];
  for (const node of plan.nodes) {
    if (node.state !== 'pending' && node.state !== 'waiting') continue;
    const depsDone = node.dependsOn.every((dep) => byId.get(dep)?.state === 'done');
    if (!depsDone) continue;
    if (node.state === 'waiting') {
      // waiting 不能直接 ready：先回 pending，再走正常就绪迁移
      if (!setNodeState(node, 'pending')) continue;
    }
    if (setNodeState(node, 'ready')) changed.push(node.id);
  }
  return changed;
}

/**
 * 上游失败 → 下游 waiting；只动 pending/ready/waiting，
 * 不打断已经 running/judging/merging 的节点（它们正在花钱，不能被状态覆盖）。
 */
export function markWaitingDownstream(plan: Plan10, rootId: string, reason: string): string[] {
  const text = reason.trim() || `上游 ${rootId} 未完成，正在等待`;
  const changed: string[] = [];
  const seen = new Set<string>();
  const queue: string[] = [rootId];
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) break;
    for (const node of plan.nodes) {
      if (seen.has(node.id) || !node.dependsOn.includes(current)) continue;
      seen.add(node.id);
      queue.push(node.id);
      if (node.state === 'running' || node.state === 'judging' || node.state === 'merging' || node.state === 'done') {
        continue;
      }
      if (node.state === 'waiting') {
        changed.push(node.id);
        continue;
      }
      if (setNodeState(node, 'waiting')) {
        node.failure = {
          code: 'UPSTREAM_WAITING',
          message: text,
          publicMessage: text,
          retryable: true,
        };
        changed.push(node.id);
      }
    }
  }
  return changed;
}

/**
 * 展开：package → lanes + merge。
 *
 * 纪律：所有校验都在写状态/推节点之前完成；校验失败时计划保持原样，
 * 由调用方决定“按叶子跑”。这样不会出现“半展开”的坏图。
 */
export function expandPackage(
  plan: Plan10,
  packageNodeId: string,
  lanesDraft: readonly LaneDraft[],
  mergeDraft: MergeDraft,
  now = Date.now(),
): { lanes: WorkNode[]; merge: WorkNode } {
  const pkg = plan.nodes.find((node) => node.id === packageNodeId && node.kind === 'package');
  if (!pkg) throw new Error(`找不到 package ${packageNodeId}`);
  if (pkg.laneIds && pkg.laneIds.length > 0) throw new Error(`package ${packageNodeId} 已经展开过`);
  if (lanesDraft.length < 2 || lanesDraft.length > 6) {
    throw new Error(`车道数必须在 2-6 之间（收到 ${lanesDraft.length}）`);
  }
  // 节点数上限：拆过头就拒绝（问题 8），绝不静默放行把整张图撑爆
  const wouldBeNodes = plan.nodes.length + lanesDraft.length + 1;
  if (wouldBeNodes > plan.budget.maxNodes) {
    throw new Error(`展开后将达 ${wouldBeNodes} 个节点，超过计划上限 ${plan.budget.maxNodes}`);
  }
  const match = /^P(\d+)$/.exec(packageNodeId);
  const packageIndex = match?.[1] ? Number(match[1]) : Number.NaN;
  if (!Number.isInteger(packageIndex) || packageIndex < 1) {
    throw new Error(`package id 不合法：${packageNodeId}`);
  }

  const laneNodes = lanesDraft.map((draft, offset) =>
    laneToNode(draft, packageIndex, offset + 1, pkg, lanesDraft.length),
  );
  const mergeNode = mergeToNode(mergeDraft, packageIndex, pkg, laneNodes);
  const nextNodes = [...plan.nodes, ...laneNodes, mergeNode];

  const problems = validateGraph(nextNodes);
  if (problems.length > 0) throw new Error(problems.map((item) => item.message).join('；'));
  const expansionProblems = validateExpansion(nextNodes, packageNodeId);
  if (expansionProblems.length > 0) throw new Error(expansionProblems.join('；'));

  // 预算：包预算的 90% 给 lane，10%（至少 800）给 merge
  const total = Math.max(2_000, pkg.budget.maxTokens);
  const mergeBudget = Math.max(800, Math.floor(total * 0.1));
  const laneBudget = Math.max(800, Math.floor((total - mergeBudget) / laneNodes.length));
  for (const lane of laneNodes) {
    lane.budget = defaultNodeBudget(laneBudget);
    lane.budget.estimated = estimateNodeTokens(lane);
  }
  mergeNode.budget = defaultNodeBudget(mergeBudget);
  mergeNode.budget.estimated = estimateNodeTokens(mergeNode);

  pkg.laneIds = laneNodes.map((lane) => lane.id);
  pkg.mergeId = mergeNode.id;
  // 走状态机迁移（ready→expanding），不直接赋值（问题 13）
  if (!setNodeState(pkg, 'expanding', now)) {
    throw new Error(`package ${pkg.id} 无法从 ${pkg.state} 进入 expanding`);
  }
  // 父包不再自己花钱：清掉本层占额/用量，预算留给 lane/merge
  pkg.budget = { ...pkg.budget, reserved: 0, used: 0, requests: 0 };
  plan.nodes.push(...laneNodes, mergeNode);
  plan.updatedAt = now;
  refreshReady(plan);
  return { lanes: laneNodes, merge: mergeNode };
}

/** 车道草稿 → lane 节点：继承父包依赖，同包内依赖转成 lane id */
function laneToNode(
  draft: LaneDraft,
  packageIndex: number,
  laneIndex: number,
  pkg: WorkNode,
  laneCount: number,
): WorkNode {
  const allLaneIds = Array.from({ length: laneCount }, (_, index) => laneId(packageIndex, index + 1));
  const rawDeps = draft.dependsOnLanes.map((value) => Math.floor(value));
  const laneDeps: string[] = [];
  for (let index = 0; index < rawDeps.length; index += 1) {
    const value = rawDeps[index];
    if (value === undefined) continue;
    // 只接受同包其它车道；越界/自依赖忽略，重复只取第一次
    if (!Number.isInteger(value) || value < 1 || value > laneCount || value === laneIndex) continue;
    if (rawDeps.indexOf(value) !== index) continue;
    laneDeps.push(laneId(packageIndex, value));
  }
  const inherited = [...pkg.dependsOn];
  const lane: WorkNode = {
    id: allLaneIds[laneIndex - 1] ?? laneId(packageIndex, laneIndex),
    kind: 'lane',
    parentId: pkg.id,
    title: String(draft.title ?? '').trim().slice(0, 60),
    goal: String(draft.goal ?? '').trim(),
    inputs: cleanList(draft.inputs),
    deliverable: String(draft.deliverable ?? '').trim(),
    acceptance: acceptanceList(draft.acceptance),
    quality: cleanList(draft.quality),
    dependsOn: [...new Set([...inherited, ...laneDeps])],
    readOnly: draft.readOnly === true,
    workload: draft.workload,
    taskKind: draft.taskKind,
    axis: 'none',
    expandPolicy: 'never',
    laneHints: [],
    ...(draft.covers && draft.covers.length > 0 ? { covers: [...draft.covers] } : {}),
    effort: draft.effort,
    effortSource: 'rule',
    budget: defaultNodeBudget(),
    state: 'pending',
    attempts: 0,
    repairs: 0,
    startedAt: null,
    finishedAt: null,
    report: null,
    verify: null,
    failure: null,
    nonce: newNonce(),
  };
  // 车道同样走智能选档，避免车道把父包模型票直接当最终档（问题 6/12）
  applyConsensusEffort(lane, draft.effort);
  return lane;
}

/** 归并草稿 → merge 节点：依赖全部车道，主产物无显式声明时继承父包 */
function mergeToNode(
  draft: MergeDraft,
  packageIndex: number,
  pkg: WorkNode,
  lanes: readonly WorkNode[],
): WorkNode {
  const laneIds = lanes.map((lane) => lane.id);
  const acceptance =
    draft.acceptance.length > 0 ? acceptanceList(draft.acceptance) : acceptanceList(DEFAULT_MERGE_ACCEPTANCE);
  return {
    id: mergeId(packageIndex),
    kind: 'merge',
    parentId: pkg.id,
    title: String(draft.title ?? `归并 ${pkg.title}`).trim().slice(0, 60),
    goal: String(draft.goal ?? '把车道产物合并成可验收的结论').trim(),
    inputs: laneIds,
    deliverable: String(draft.deliverable ?? pkg.deliverable ?? '（会话内）').trim(),
    acceptance,
    quality: cleanList(draft.quality),
    dependsOn: laneIds,
    readOnly: false,
    workload: 'small',
    taskKind: pkg.taskKind,
    axis: 'none',
    expandPolicy: 'never',
    laneHints: [],
    effort: 'light',
    effortSource: 'rule',
    budget: defaultNodeBudget(),
    state: 'pending',
    attempts: 0,
    repairs: 0,
    startedAt: null,
    finishedAt: null,
    report: null,
    verify: null,
    failure: null,
    nonce: newNonce(),
    ...(draft.assemble ? { assemble: { ...draft.assemble } } : {}),
    ...(draft.constants && Object.keys(draft.constants).length > 0 ? { constants: { ...draft.constants } } : {}),
  };
}

/** 只有全部节点 done 才允许计划 done；空计划不算完成 */
export function canFinalizePlan(plan: Plan10): boolean {
  return plan.nodes.length > 0 && plan.nodes.every((node) => node.state === 'done');
}

/**
 * 从 blocked/paused 恢复：只复位未完成节点，done 永不复位。
 * 已展开的 package 必须回到 expanding，等 merge 重跑；
 * 若回 pending，父包会永远等不到自己的 merge。
 */
export function resetForRetry(plan: Plan10): string[] {
  const changed: string[] = [];
  for (const node of plan.nodes) {
    if (node.state === 'done' || node.state === 'pending' || node.state === 'ready' || node.state === 'expanding') {
      continue;
    }
    if (node.state === 'running' || node.state === 'judging' || node.state === 'merging') continue;
    if (node.kind === 'package' && node.mergeId) {
      // 走状态机迁移，不直接赋值（问题 13）；blocked/skipped/waiting 都可合法回到 expanding
      if (setNodeState(node, 'expanding')) {
        node.failure = null;
        changed.push(node.id);
      }
      continue;
    }
    if (setNodeState(node, 'pending')) {
      node.failure = null;
      changed.push(node.id);
    }
  }
  refreshReady(plan);
  return changed;
}
