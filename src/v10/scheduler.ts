// 10.1 DAG 调度器（整份重写）。
//
// 职责边界（这一层只做“图上的推进”，不做任何算法实现）：
//   1) 就绪判定：只有前置全部 done 的节点才会被派活；
//   2) 展开时机：只对 ready 且没试过展开的 package 问一次“值不值得拆”；
//   3) 并发派活：并发槽 = min(宿主容量, 预算允许数)，一轮最多 8 个；
//   4) 预算占额：派活前先占额，占额失败只暂停，不降档、不超支；
//   5) 失败隔离：某个节点失败只把它标 blocked，下游标 waiting，不连坐其它节点；
//   6) 终检：全部节点 done 才允许计划 done，绝不假完成。
//
// 三条硬约束（都来自已经发生过的事故）：
//   - 节点状态每次变化立刻 deps.persist?.()，网页轮询才能看到真实的 running/done/blocked；
//   - 节点失败只在本节点内做“带缺口重试”，绝不在这里自动重建计划（重拆由服务层负责）；
//   - 归并也要校验自己声明的产物，否则会出现“计划 done、但最终文件不存在”。
//
// 执行/核验/评审/归并四件事都由外部注入，本模块只认它们的返回值，不偷看内部实现。

import type {
  DecisionLogEntry,
  Failure,
  NodeReport,
  Plan10,
  PlanUsage,
  WorkNode,
} from './types.js';
import type { ExpandRun } from './expansion.js';
import { estimateNodeTokens, Ledger10 } from './ledger.js';
import type { UsageDelta } from './ledger.js';
import {
  canFinalizePlan,
  executableNodes,
  markWaitingDownstream,
  refreshReady,
  resetForRetry,
  setNodeState,
  setPlanState,
} from './plan.js';
import { criticalPath, isExpanded, lanesOf, mergeOf, readyNodes } from './graph.js';
import type { MergeOutcome } from './merge.js';

/* ───────────────────────── 对外契约 ───────────────────────── */

/** 一次派活的返回：交卷报告 + 实测用量 + 可选诊断 */
export interface ExecutorResult {
  report: NodeReport;
  usage: Partial<UsageDelta>;
  childId?: string;
  error?: string;
  /** 只读节点：子代理未声明写入的路径（宿主支持审计时） */
  writes?: string[];
}

/** 执行器：跑一个叶子节点 */
export interface NodeExecutor {
  run(node: WorkNode, brief: string, signal?: AbortSignal): Promise<ExecutorResult>;
}

/** 机器核验器：只认可复核事实，不认自述 */
export interface NodeVerifier {
  verify(
    node: WorkNode,
    report: NodeReport,
  ): { passed: boolean; gaps: string[]; checks: NodeReport['checks']; evidenceOk: boolean };
}

/** 独立评审结论：passed=false 时必须给出可改的缺口 */
export interface JudgeResult {
  passed: boolean;
  gaps: string[];
  reason: string;
  usage?: Partial<UsageDelta>;
}

/** 独立评审器：机器核验通过之后的语义第二关 */
export interface NodeJudge {
  judge(node: WorkNode, report: NodeReport, verifyPassed: boolean): Promise<JudgeResult>;
}

/** 归并器：确定性合并车道产物 */
export interface MergeRunner {
  (
    mergeNode: WorkNode,
    pkg: WorkNode,
    lanes: readonly WorkNode[],
    reports: readonly NodeReport[],
  ): MergeOutcome | Promise<MergeOutcome>;
}

/** 展开器：判定 + 模型拆车道 + 落图；失败必须自己回退，不抛给调度器 */
export interface ExpandFn {
  (pkg: WorkNode, capacity: number): Promise<ExpandRun>;
}

export interface SchedulerDeps {
  executor: NodeExecutor;
  verify: NodeVerifier;
  judge?: NodeJudge;
  merge: MergeRunner;
  expand?: ExpandFn;
  ledger: Ledger10;
  capacity: number;
  maxAttempts?: number;
  maxRounds?: number;
  signal?: AbortSignal;
  brief?: (node: WorkNode, gaps: readonly string[], attempt: number) => string;
  deliverableGaps?: (node: WorkNode) => string[];
  onEvent?: (entry: DecisionLogEntry) => void;
  /** 每次节点状态变化立刻落盘，网页轮询才能看到真实的 running/done */
  persist?: () => void;
}

/** 一轮执行结束后的摘要：给工具/网页/复盘共用 */
export interface RunSummary10 {
  state: Plan10['state'];
  done: number;
  total: number;
  blocked: string[];
  waiting: string[];
  summary: string;
  usage: PlanUsage;
}

/* ───────────────────────── 常量与小工具 ───────────────────────── */

/** 同一节点最多尝试几次（含首次）；配置在服务层收敛到 1..5 */
const DEFAULT_MAX_ATTEMPTS = 2;
/** 同时派活上限：再多也没有收益，只会把宿主和账本拖崩 */
const MAX_PARALLEL = 8;
/** 决策日志最多保留多少条：只留最近的原因，避免计划文件无限膨胀 */
const MAX_DECISIONS = 300;
/** 最少轮数：节点少时也要给重试/归并留出轮次 */
const MIN_ROUNDS = 4;
/** 关键路径之外的节点优先级 */
const OFF_PATH_RANK = 999;

function now(): number {
  return Date.now();
}

/** 任意异常 → 人话；绝不把异常对象直接塞进日志 */
function describe(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/** 记一条决策：推入计划 + 通知界面；超长时丢最旧的 */
function record(
  plan: Plan10,
  deps: SchedulerDeps,
  action: DecisionLogEntry['action'],
  nodeId: string | null,
  reason: string,
  data?: DecisionLogEntry['data'],
): void {
  const entry: DecisionLogEntry = {
    at: now(),
    nodeId,
    action,
    reason,
    ...(data ? { data } : {}),
  };
  plan.decisions.push(entry);
  if (plan.decisions.length > MAX_DECISIONS) {
    plan.decisions.splice(0, plan.decisions.length - MAX_DECISIONS);
  }
  deps.onEvent?.(entry);
}

/** 状态一改就落盘：这是“网页能实时看到进度”的唯一保证 */
function persist(deps: SchedulerDeps): void {
  deps.persist?.();
}

/** 失败信息：internal 给日志，publicMessage 给用户 */
function failureOf(
  node: WorkNode,
  code: string,
  message: string,
  gaps: readonly string[] = [],
): Failure {
  return {
    code,
    message,
    publicMessage: `${node.id} ${node.title}：${message}`,
    retryable: gaps.length > 0,
  };
}

/** 执行器抛异常时用的空交卷：明确标 blocked，不伪造 done */
function blockedReport(reason: string): NodeReport {
  return {
    status: 'blocked',
    summary: reason.slice(0, 200),
    checks: [],
    artifacts: [],
    commands: [],
    openQuestions: [],
    question: null,
    options: [],
  };
}

/**
 * 兜底任务书：服务层没注入 brief 时才用。
 * 线上路径一律走 evidence.buildNodeBrief（含交卷协议与暗号），这里只保证“有话说”。
 */
function defaultBrief(node: WorkNode, gaps: readonly string[], attempt: number): string {
  const lines = [
    `【你的子任务】${node.id} ${node.title}`,
    '【目标】',
    node.goal,
    '【主产物】',
    node.deliverable,
    '【验收标准】',
    ...node.acceptance.map((item) => `${item.id} ${item.text}`),
    '【纪律】',
    node.readOnly ? '只读：不许创建/修改/删除任何文件。' : '可写：只改本任务声明的产物。',
    '不许编造：禁止编造文件、数字、命令输出；拿不准写 unverified。',
    `【暗号】${node.nonce}`,
  ];
  if (gaps.length > 0) {
    lines.push('【上一轮缺口】');
    lines.push(...gaps.slice(0, 6));
  }
  if (attempt > 1) lines.push(`【第 ${attempt} 次尝试】`);
  return lines.join('\n');
}

/* ───────────────────────── 只读视图 ───────────────────────── */

/**
 * 一轮结束的摘要。
 * 计数口径只数“真正会派子代理的叶子节点”：展开后的父包与 merge 都不重复计数。
 */
function summarize(plan: Plan10): RunSummary10 {
  const leaves = executableNodes(plan);
  const done = leaves.filter((node) => node.state === 'done').length;
  const blocked = leaves.filter((node) => node.state === 'blocked').map((node) => node.id);
  const waiting = leaves.filter((node) => node.state === 'waiting').map((node) => node.id);
  const total = leaves.length;
  const parts: string[] = [];
  if (plan.state === 'done') parts.push('全部节点通过核验与归并');
  else if (plan.state === 'paused') parts.push('预算不足或已取消，计划暂停');
  else parts.push(`未全部完成：${done}/${total}`);
  if (blocked.length > 0) parts.push(`自身失败：${blocked.slice(0, 6).join('、')}`);
  if (waiting.length > 0) parts.push(`在等上游：${waiting.slice(0, 6).join('、')}`);
  return {
    state: plan.state,
    done,
    total,
    blocked,
    waiting,
    summary: parts.join('；'),
    usage: { ...plan.usage },
  };
}

/** 关键路径优先级：越靠前、越重的节点越先派 */
function criticalRank(plan: Plan10): Map<string, number> {
  const rank = new Map<string, number>();
  criticalPath(plan.nodes).forEach((id, index) => rank.set(id, index));
  return rank;
}

/**
 * 派活顺序（确定性）：
 *   1) merge 先走：它通常是收尾节点，晚跑会拖住父包；
 *   2) 关键路径靠前的先走；
 *   3) 其余按 id 字典序，保证同一次输入得到同一次顺序。
 */
function dispatchOrder(plan: Plan10, candidates: readonly WorkNode[]): WorkNode[] {
  const rank = criticalRank(plan);
  return [...candidates].sort((left, right) => {
    if (left.kind === 'merge' && right.kind !== 'merge') return -1;
    if (right.kind === 'merge' && left.kind !== 'merge') return 1;
    const leftRank = rank.get(left.id) ?? OFF_PATH_RANK;
    const rightRank = rank.get(right.id) ?? OFF_PATH_RANK;
    return leftRank - rightRank || left.id.localeCompare(right.id, 'en');
  });
}

/* ───────────────────────── 展开 ───────────────────────── */

/**
 * 一轮展开：只对“ready 且没试过展开”的 package 调一次 expand。
 * 纪律：无论成败都先打上 expandTried，避免同一个包被反复问模型、反复花钱。
 */
async function expandReadyPackages(plan: Plan10, deps: SchedulerDeps, capacity: number): Promise<void> {
  if (!deps.expand) return;
  const targets = readyNodes(plan.nodes).filter(
    (node) => node.kind === 'package' && !isExpanded(plan.nodes, node.id),
  );
  for (const pkg of targets) {
    if (pkg.expandTried === true) continue;
    pkg.expandTried = true;
    try {
      const result = await deps.expand(pkg, capacity);
      if (result.usage) deps.ledger.charge(result.usage, pkg);
      record(plan, deps, result.expanded ? 'expand' : 'skip-expand', pkg.id, result.reason);
      // 展开成功会新增 lane/merge 节点，需要立刻重算就绪
      if (result.expanded) {
        refreshReady(plan);
        // 父包已经进入 expanding、新节点也已入图：立刻落盘，网页才能马上看到拆出的车道
        persist(deps);
      }
    } catch (error) {
      // expand 的实现承诺不抛异常；万一抛了也按“叶子跑”处理，不判计划失败
      record(plan, deps, 'skip-expand', pkg.id, `展开异常（${describe(error)}），按叶子跑`);
    }
  }
}

/* ───────────────────────── 失败处理 ───────────────────────── */

/**
 * 节点失败：自己标 blocked，下游标 waiting。
 * 注意这里只改状态与失败原因，不删节点、不重建计划——恢复走服务的 resume。
 */
function markBlocked(
  plan: Plan10,
  deps: SchedulerDeps,
  node: WorkNode,
  failure: Failure,
  gaps: readonly string[],
): void {
  node.failure = failure;
  // ready/expanding 不能直接 blocked：先走一次 running 再落 blocked，保证迁移合法
  if (node.state === 'ready' || node.state === 'expanding') {
    if (setNodeState(node, 'running')) setNodeState(node, 'blocked');
  } else {
    setNodeState(node, 'blocked');
  }
  // 下游只等不失败：把原因写清楚，避免用户以为是下游自己的错
  markWaitingDownstream(plan, node.id, failure.publicMessage);
  record(plan, deps, 'stop', node.id, failure.publicMessage, {
    gaps: gaps.slice(0, 3).join('；'),
  });
  persist(deps);
}

/* ───────────────────────── 跑叶子节点 ───────────────────────── */

/**
 * 跑一个叶子节点：执行 → 核验 → 可选评审 → 返修或失败。
 *
 * 预算纪律：reserved 在派活前已占好；无论成功、失败、取消、异常，都必须 settle 退回，
 * 否则一次异常就会永久占住额度，让整张计划“看起来没钱”。
 */
async function runLeaf(
  plan: Plan10,
  deps: SchedulerDeps,
  node: WorkNode,
  reserved: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  const maxAttempts = Math.max(1, Math.floor(deps.maxAttempts ?? DEFAULT_MAX_ATTEMPTS));
  node.attempts += 1;

  // ready（首次）与 judging（极端恢复）都能进 running；已经是 running 就直接开跑
  if (!setNodeState(node, 'running') && node.state !== 'running') {
    markBlocked(plan, deps, node, failureOf(node, 'STATE_INVALID', `无法从 ${node.state} 进入 running`), []);
    return;
  }
  // 关键：先落盘再派活，网页轮询才能看到“执行中”
  persist(deps);
  record(plan, deps, 'dispatch', node.id, `第 ${node.attempts} 次派活`, {
    attempt: node.attempts,
    effort: node.effort,
  });

  let gaps: string[] = [];
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (isAborted(signal)) {
      deps.ledger.settle(reserved, {}, node);
      setPlanState(plan, 'paused', '收到取消信号');
      return;
    }

    const brief = deps.brief?.(node, gaps, attempt) ?? defaultBrief(node, gaps, attempt);
    let result: ExecutorResult;
    try {
      result = await deps.executor.run(node, brief, signal);
    } catch (error) {
      // 执行器理论上不抛；抛了就折叠成一次失败交卷，交给后面的重试/隔离逻辑
      result = { report: blockedReport(`执行异常：${describe(error)}`), usage: {}, error: describe(error) };
    }

    deps.ledger.charge(result.usage, node);
    node.report = result.report;
    if (node.readOnly && Array.isArray(result.writes)) node.workspaceWrites = result.writes;

    setNodeState(node, 'judging');
    persist(deps);

    const verify = deps.verify.verify(node, result.report);
    node.verify = verify;
    record(
      plan,
      deps,
      'verify',
      node.id,
      verify.passed ? '核验通过' : `核验未通过：${verify.gaps.slice(0, 3).join('；')}`,
      { gaps: verify.gaps.length },
    );

    if (verify.passed && result.report.status === 'done') {
      let judgePassed = true;
      let judgeReason = '';
      let judgeGaps: string[] = [];
      if (deps.judge) {
        try {
          const judged = await deps.judge.judge(node, result.report, true);
          judgePassed = judged.passed;
          judgeReason = judged.reason;
          judgeGaps = judged.gaps;
          if (judged.usage) deps.ledger.charge(judged.usage, node);
        } catch (error) {
          // 评审异常按“未通过”处理：宁可多返修一次，也不放行可疑交卷
          judgePassed = false;
          judgeReason = `评审异常：${describe(error)}`;
        }
      }
      if (judgePassed) {
        deps.ledger.settle(reserved, {}, node);
        setNodeState(node, 'done');
        node.failure = null;
        persist(deps);
        return;
      }
      // 评审没通过时，必须带上评审给的具体缺口（改哪一句/补哪一项），
      // 而不是只回传一句“评审未通过”，否则返修子代理根本不知道要改什么，
      // 只能整条车道从头重跑——这正是真机上 L4.3/L4.4 各被重跑一遍的根因。
      gaps = judgeGaps.length > 0 ? judgeGaps : [`评审未通过：${judgeReason}`];
    } else if (verify.passed) {
      // 核验过了但交卷状态不是 done（partial/blocked）：按未完成处理
      gaps = [result.error ?? `交卷状态是 ${result.report.status}`];
    } else {
      gaps = result.error ? [result.error, ...verify.gaps] : verify.gaps;
    }

    if (attempt < maxAttempts) {
      // 返修：judging → running 合法；带缺口重跑同一节点，不重建计划
      setNodeState(node, 'running');
      node.repairs += 1;
      persist(deps);
      record(plan, deps, 'repair', node.id, `第 ${attempt} 次未通过，带缺口重试`, {
        gaps: gaps.slice(0, 3).join('；'),
      });
      continue;
    }

    deps.ledger.settle(reserved, {}, node);
    markBlocked(plan, deps, node, failureOf(node, 'SUBTASK_FAILED', result.error ?? '核验/评审未通过', gaps), gaps);
    return;
  }
}

/* ───────────────────────── 跑归并节点 ───────────────────────── */

/** 给交卷报告补一条确定性检查（M5/M6 用） */
function pushCheck(
  outcome: MergeOutcome,
  id: string,
  criterion: string,
  gaps: readonly string[],
): void {
  const passed = gaps.length === 0;
  outcome.report.checks.push({
    id,
    criterion,
    result: passed ? 'pass' : 'fail',
    evidence: passed ? '已确认' : gaps.join('；'),
  });
}

/**
 * 跑归并节点：确定性检查；成功则父包 done，失败则父包 blocked。
 * 额外两道关：归并节点自己声明的产物、父包声明的主产物，都必须真实存在。
 */
async function runMerge(
  plan: Plan10,
  deps: SchedulerDeps,
  node: WorkNode,
  reserved: number,
): Promise<void> {
  if (!setNodeState(node, 'merging')) {
    markBlocked(plan, deps, node, failureOf(node, 'STATE_INVALID', `无法从 ${node.state} 进入 merging`), []);
    return;
  }
  persist(deps);
  record(plan, deps, 'dispatch', node.id, '开始归并');

  const pkg = node.parentId ? plan.nodes.find((item) => item.id === node.parentId) : undefined;
  if (!pkg) {
    deps.ledger.settle(reserved, {}, node);
    markBlocked(plan, deps, node, failureOf(node, 'STATE_INVALID', 'merge 找不到父包'), []);
    return;
  }
  const lanes = lanesOf(plan.nodes, pkg.id);
  const reports = lanes
    .map((lane) => lane.report)
    .filter((report): report is NodeReport => report !== null);

  if (reports.length !== lanes.length) {
    deps.ledger.settle(reserved, {}, node);
    const gaps = lanes.filter((lane) => lane.report === null).map((lane) => `车道 ${lane.id} 没有交卷`);
    markBlocked(plan, deps, node, failureOf(node, 'MERGE_MISSING', '归并缺少车道交卷', gaps), gaps);
    setNodeState(pkg, 'blocked');
    persist(deps);
    return;
  }

  let outcome: MergeOutcome;
  try {
    outcome = await deps.merge(node, pkg, lanes, reports);
  } catch (error) {
    deps.ledger.settle(reserved, {}, node);
    markBlocked(plan, deps, node, failureOf(node, 'MERGE_FAILED', `归并异常：${describe(error)}`), []);
    setNodeState(pkg, 'blocked');
    persist(deps);
    return;
  }
  deps.ledger.settle(reserved, {}, node);

  // 主产物检查：归并自己的产物
  let mergeGaps: string[] = [];
  try {
    mergeGaps = deps.deliverableGaps?.(node) ?? [];
  } catch (error) {
    mergeGaps = [`归并主产物检查失败：${describe(error)}`];
  }
  // 父包可能被标成只读（它自己不写、车道写）；这里只查产物是否存在，不套用只读禁令
  let packageGaps: string[] = [];
  try {
    packageGaps = deps.deliverableGaps?.({ ...pkg, readOnly: false }) ?? [];
  } catch (error) {
    packageGaps = [`父包主产物检查失败：${describe(error)}`];
  }

  if (mergeGaps.length > 0) {
    outcome.ok = false;
    outcome.gaps.push(...mergeGaps);
    outcome.report.status = 'blocked';
  }
  pushCheck(outcome, 'M5', '归并主产物存在', mergeGaps);
  if (packageGaps.length > 0) {
    outcome.ok = false;
    outcome.gaps.push(...packageGaps);
    outcome.report.status = 'blocked';
  }
  pushCheck(outcome, 'M6', '父包主产物存在', packageGaps);

  node.report = outcome.report;
  node.coverage = outcome.coverage;
  node.verify = {
    passed: outcome.ok,
    checks: outcome.report.checks,
    gaps: outcome.gaps,
    evidenceOk: true,
  };
  record(plan, deps, 'merge', node.id, outcome.report.summary, {
    coverage: outcome.coverage.filter((row) => row.ok).length,
    gaps: outcome.gaps.length,
    conflicts: outcome.conflicts.length,
  });

  if (outcome.ok) {
    setNodeState(node, 'done');
    if (pkg.state === 'expanding') setNodeState(pkg, 'done');
    persist(deps);
    return;
  }

  setNodeState(node, 'blocked');
  if (pkg.state === 'expanding') setNodeState(pkg, 'blocked');
  markWaitingDownstream(plan, pkg.id, `归并未通过：${outcome.gaps.slice(0, 3).join('；')}`);
  persist(deps);
}

/* ───────────────────────── 单个节点的守卫 ───────────────────────── */

/** 跑一个节点（叶子或归并）；任何未预期异常都折叠成本节点失败 */
async function runNode(
  plan: Plan10,
  deps: SchedulerDeps,
  node: WorkNode,
  reserved: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  try {
    if (node.kind === 'merge') {
      await runMerge(plan, deps, node, reserved);
      return;
    }
    await runLeaf(plan, deps, node, reserved, signal);
  } catch (error) {
    deps.ledger.settle(reserved, {}, node);
    markBlocked(plan, deps, node, failureOf(node, 'UNEXPECTED', `调度异常：${describe(error)}`), []);
  }
}

/* ───────────────────────── 本轮预算占额 ───────────────────────── */

interface Slot {
  node: WorkNode;
  reserved: number;
}

/**
 * 一轮占额：按派活优先级挑出最多 capacity 个节点并逐个占额。
 * 占额失败就停手（只暂停、不降档），并把“预算不够”这个结论带回去。
 */
function reserveBatch(
  deps: SchedulerDeps,
  ready: readonly WorkNode[],
  capacity: number,
): { slots: Slot[]; budgetShort: boolean } {
  const slots: Slot[] = [];
  let budgetShort = false;
  for (const node of ready) {
    if (slots.length >= capacity) break;
    const estimate = estimateNodeTokens(node);
    if (!deps.ledger.reserve(estimate, node)) {
      budgetShort = true;
      break;
    }
    slots.push({ node, reserved: estimate });
  }
  return { slots, budgetShort };
}

/* ───────────────────────── 主过程 ───────────────────────── */

/** 进入 running：从 paused/blocked 进来时先复位未完成节点，done 永不复位 */
function enterRunning(plan: Plan10): void {
  if (plan.state === 'blocked' || plan.state === 'paused') {
    if (!setPlanState(plan, 'running')) throw new Error(`计划无法从 ${plan.state} 恢复`);
    resetForRetry(plan);
    return;
  }
  if (plan.state !== 'running' && !setPlanState(plan, 'running')) {
    throw new Error(`计划无法从 ${plan.state} 开始`);
  }
}

/** 计划为什么没完成：给用户一句话说得清的原因 */
function blockedReasons(plan: Plan10): string {
  const blocked = plan.nodes.filter((node) => node.state === 'blocked');
  const waiting = plan.nodes.filter((node) => node.state === 'waiting');
  const reasons: string[] = [];
  if (blocked.length > 0) {
    reasons.push(`自身失败：${blocked.slice(0, 6).map((node) => node.id).join('、')}`);
  }
  if (waiting.length > 0) {
    reasons.push(`在等上游：${waiting.slice(0, 6).map((node) => node.id).join('、')}`);
  }
  if (reasons.length === 0) {
    const unfinished = plan.nodes
      .filter((node) => node.state !== 'done')
      .map((node) => `${node.id}:${node.state}`);
    reasons.push(`还有未完成节点：${unfinished.slice(0, 6).join('、')}`);
  }
  return reasons.join('；');
}

/**
 * 跑完整份计划，返回“这一轮正常结束”的摘要。
 *
 * 状态机只走契约允许的迁移：ready → running → done/paused/blocked。
 * 注意：函数在第一个 await 之前就已经把 plan.state 改成 running；
 * 服务层依赖这一点，在调用后立刻落盘，网页才能看到“执行中”。
 */
export async function runPlan10(plan: Plan10, deps: SchedulerDeps): Promise<RunSummary10> {
  if (plan.state === 'cancelled') throw new Error('计划已取消，不能再执行');
  if (plan.state === 'done') return summarize(plan);
  if (plan.nodes.length === 0) throw new Error('计划没有节点');
  if (plan.state === 'draft' || plan.state === 'awaiting-confirm') throw new Error('计划还没就绪');

  enterRunning(plan);

  const signal = deps.signal;
  const capacity = Math.max(1, Math.min(MAX_PARALLEL, Math.floor(deps.capacity || 1)));
  const maxRounds = Math.max(MIN_ROUNDS, Math.floor(deps.maxRounds ?? plan.nodes.length * 6 + 12));
  let rounds = 0;
  let budgetShort = false;
  let requestShort = false;

  while (plan.state === 'running' && rounds < maxRounds) {
    if (isAborted(signal)) {
      setPlanState(plan, 'paused', '收到取消信号');
      break;
    }
    rounds += 1;

    // 1) 先让“本可以就绪”的节点就绪，再决定谁能展开
    refreshReady(plan);
    await expandReadyPackages(plan, deps, capacity);
    refreshReady(plan);

    // 2) 已经展开的父包不再自己派活（它只等 merge）
    const ready = dispatchOrder(
      plan,
      readyNodes(plan.nodes).filter(
        (node) => !(node.kind === 'package' && isExpanded(plan.nodes, node.id)),
      ),
    );
    if (ready.length === 0) break;

    // 请求数上限：拆得再细也不能无限刷模型请求（问题 8），到顶只暂停不超支
    if (plan.usage.requests >= plan.budget.maxRequests) {
      requestShort = true;
      break;
    }

    // 3) 占额 → 并发派活
    const batch = reserveBatch(deps, ready, capacity);
    if (batch.budgetShort) budgetShort = true;
    if (batch.slots.length === 0) break;

    await Promise.all(
      batch.slots.map((slot) => runNode(plan, deps, slot.node, slot.reserved, signal)),
    );

    if (isAborted(signal)) {
      setPlanState(plan, 'paused', '收到取消信号');
      break;
    }
    // 预算不够时立刻收手：本轮已派出去的先跑完，下一轮不再派
    if (budgetShort) break;
  }

  refreshReady(plan);

  // 4) 终检：全部节点 done 才允许 done
  if (canFinalizePlan(plan)) {
    setPlanState(plan, 'done', '全部节点通过核验与归并');
    return summarize(plan);
  }
  // 5) 预算不足只暂停：不降档、不超支、不偷偷少验收
  if (budgetShort) {
    setPlanState(plan, 'paused', '预算不足：已暂停，未降档、未超支');
    return summarize(plan);
  }
  if (requestShort) {
    setPlanState(plan, 'paused', `请求数已达上限 ${plan.budget.maxRequests}：已暂停`);
    return summarize(plan);
  }
  if (rounds >= maxRounds) plan.notes.push('调度达到轮数上限，按当前进度收尾');

  setPlanState(plan, 'blocked', blockedReasons(plan));
  return summarize(plan);
}

/* ───────────────────────── 只读查询 ───────────────────────── */

/** 只读：当前下一步（不派活、不改状态） */
export function nextReady(plan: Plan10): string[] {
  return dispatchOrder(plan, readyNodes(plan.nodes)).map((node) => node.id);
}

/** 只读：这个计划的归并节点是否齐全（给状态/诊断用） */
export function mergeIntegrity(plan: Plan10): string[] {
  const problems: string[] = [];
  for (const pkg of plan.nodes.filter((node) => node.kind === 'package')) {
    if (!isExpanded(plan.nodes, pkg.id)) continue;
    if (!mergeOf(plan.nodes, pkg.id)) problems.push(`${pkg.id} 缺少 merge`);
    if (lanesOf(plan.nodes, pkg.id).length < 2) problems.push(`${pkg.id} 车道少于 2 条`);
  }
  return problems;
}
