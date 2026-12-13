// 11.5.0 核心契约：严格收尾（429 原地热唤醒 / 严防崩溃跳过）→ 终端车道装配防重 → 精化语义合并 → 严格验真对账。
//
// 11.5.0 架构原则：
//   1) 所有核心类型集中在此文件，保证上下层依赖严格单向无环；
//   2) schemaVersion 维持 11，确保旧计划与现有网页看板完全兼容；
//   3) 失败分类明确区分“限流/网络拥堵（不升档、不扣返修、原地热唤醒）”与“质量缺口”及“致命不可恢复故障”；
//   4) 数据流自动拓扑 + 隔离沙盒 + 终端车道装配 + 精化事实融合 + 信息守恒审稿 + 严格单调对账；
//   5) 原生对接 DSH 0.3.0-rc.1 tools.guard、sendMessage 热续跑与生命周期对账。

/** schema 版本号；11.5.0 沿用 11，兼容现有看板与旧档 */
export const SCHEMA_VERSION = 11 as const;

/** 引擎版本：写进计划，标识本次规划与执行所用的引擎版本 */
export const ENGINE_VERSION = '11.5.0' as const;

/** 节点类型：顶层工作包 / 并行车道 / 确定性归并 */
export type NodeKind = 'package' | 'lane' | 'merge';

/** 工作量：影响预算估算，不压低模型选出的推理等级 */
export type Workload = 'small' | 'medium' | 'large';

/** 任务类型：估算基线按它取 */
export type TaskKind = 'code' | 'data' | 'doc' | 'analysis' | 'mixed';

/** 五档推理语义刻度 */
export type EffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** 档位来源 */
export type EffortSource = 'model' | 'floor' | 'escalated' | 'fallback';

/** 计划状态 */
export type PlanState =
  | 'draft'
  | 'awaiting-confirm'
  | 'ready'
  | 'running'
  | 'paused'
  | 'blocked'
  | 'done'
  | 'cancelled';

/** 节点状态 */
export type NodeState =
  | 'pending'
  | 'ready'
  | 'waiting'
  | 'expanding'
  | 'running'
  | 'judging'
  | 'merging'
  | 'done'
  | 'blocked'
  | 'skipped';

export type CheckResult = 'pass' | 'fail' | 'unverified';
export type ReportStatus = 'done' | 'blocked' | 'partial';

/** 失败类别：彻底分离线路拥堵与内容质量缺口 */
export type FailureKind = 'rate_limit' | 'transient' | 'quality_gap' | 'fatal';

/** 最小能力白名单标签（DSH 0.3.0-rc.1 tools.restrict({ allow }) 驱动） */
export type CapabilityTag = 'read' | 'write' | 'shell' | 'web';

/** DSH 0.3.0-rc.1 原生上下文压力快照（来自 ctx.tokenMeter.contextPressure） */
export interface ContextPressureSnapshot {
  pressureTokens: number;
  contextWindow: number;
  /** pressureTokens / contextWindow，区间 [0, 1+] */
  ratio: number;
}

/** 四象限自适应诊断返修路由决策类型 */
export type RepairRoute =
  | 'congestion_backoff'
  | 'capability_grant'
  | 'inline_hot'
  | 'clean_slate_distilled'
  | 'escalate_budget'
  | 'stop';

/* ───────────────────────── 需求与验收 ───────────────────────── */

export interface Requirement {
  id: string;
  text: string;
  source: 'user' | 'answer' | 'assumption';
}

export type AcceptanceCheck =
  | { kind: 'file'; path: string; minBytes?: number }
  | { kind: 'contains'; path: string; text: string }
  | { kind: 'absent'; path: string; text: string }
  | { kind: 'chars'; path: string; min: number; max: number }
  | { kind: 'words'; path: string; min: number; max: number }
  | { kind: 'lines'; path: string; min: number; max: number }
  | { kind: 'json_keys'; path: string; keys: string[] };

export interface Acceptance {
  id: string;
  text: string;
  check?: AcceptanceCheck;
}

export interface Artifact {
  path: string;
  bytes: number | null;
  sha256: string | null;
}

export interface CommandProof {
  cmd: string;
  exit: number | null;
  source: 'self' | 'executed';
  outputTail: string | null;
}

export interface Check {
  id: string;
  criterion: string;
  result: CheckResult;
  evidence: string;
}

export interface NodeReport {
  status: ReportStatus;
  summary: string;
  checks: Check[];
  artifacts: Artifact[];
  commands: CommandProof[];
  openQuestions: string[];
  question: string | null;
  options: string[];
  facts?: Record<string, string>;
}

export interface VerifyOutcome {
  passed: boolean;
  checks: Check[];
  gaps: string[];
  evidenceOk: boolean;
}

export interface Failure {
  code: string;
  message: string;
  publicMessage: string;
  retryable: boolean;
  kind?: FailureKind;
}

/* ───────────────────────── 主动报到交卷协议 ───────────────────────── */

export type ReportAction = 'done' | 'progress' | 'blocked' | 'escalate';

export interface ReportSubmission {
  childSessionId?: string;
  parentSessionId: string;
  action: ReportAction;
  note?: string;
  reportPayload?: Record<string, unknown>;
}

export interface ReportHandshakeResult {
  ok: boolean;
  accepted?: boolean;
  concludeTurn?: boolean;
  nodeId?: string;
  inlineRepair?: number;
  remainingInlineRepairs?: number;
  gaps?: string[];
  grantedCapabilities?: CapabilityTag[];
  message?: string;
  note: string;
}

/* ───────────────────────── 规划草稿（供 planner 与 plan 共用） ───────────────────────── */

export interface TaskDraft {
  title: string;
  goal: string;
  inputs: string[];
  deliverable: string;
  acceptance: Acceptance[];
  quality: string[];
  readOnly: boolean;
  workload: Workload;
  taskKind: TaskKind;
  difficulty: number;
  effort: EffortLevel;
  effortReason: string;
  covers: string[];
  steps: string[];
  dependsOnLanes: number[];
  /** 可选能力标签（缺失时按 taskKind / readOnly / goal 自动推导最小白名单） */
  capabilities?: CapabilityTag[];
}

export type LaneDraft = TaskDraft;

export interface PackageDraft extends TaskDraft {
  dependsOn: number[];
  mergeCovers: string[];
  lanes: LaneDraft[];
}

/* ───────────────────────── 预算与真实用量账本 ───────────────────────── */

export interface UsageDelta {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  estimatedTokens: number;
}

export interface NodeBudget {
  maxTokens: number;
  reserveTokens: number;
  reserved: number;
  used: number;
  estimated: number;
  requests: number;
  cacheRead: number;
  cacheWrite: number;
  /** 实测未缓存输入与输出（便于精细核对，不改变看板兼容字段） */
  realInputTokens?: number;
  realOutputTokens?: number;
}

export interface PlanBudget {
  maxNodes: number;
  maxRequests: number;
  maxTokens: number;
  reserveTokens: number;
}

export interface PlanUsage {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  estimatedTokens: number;
}

/* ───────────────────────── 图节点与执行契约 ───────────────────────── */

export interface CoverageRow {
  acceptanceId: string;
  text: string;
  coveredBy: string[];
  ok: boolean;
}

export interface AssembleSpec {
  mode: 'auto' | 'concat' | 'json' | 'csv' | 'none';
  separator?: string;
}

/** 11.4.0 信息守恒指纹卡：0 Token 从硬盘产物提取结构、日期与核心指标，防止下游/终稿遗漏上游成果 */
export interface ArtifactManifest {
  nodeId: string;
  nodeTitle: string;
  path: string;
  bytes: number;
  kind: 'json' | 'html' | 'markdown' | 'csv' | 'code' | 'text';
  headings: string[];
  dates: string[];
  keyMetrics: string[];
  topKeys?: string[];
  itemCount?: number;
  summary: string;
  facts?: Record<string, string>;
}

export interface WorkNode {
  id: string;
  kind: NodeKind;
  parentId: string | null;
  title: string;
  goal: string;
  inputs: string[];
  deliverable: string;
  acceptance: Acceptance[];
  quality: string[];
  dependsOn: string[];
  readOnly: boolean;
  workload: Workload;
  taskKind: TaskKind;
  steps: string[];
  effort: EffortLevel;
  effortReason: string;
  effortSource: EffortSource;
  covers?: string[];
  budget: NodeBudget;
  state: NodeState;
  attempts: number;
  repairs: number;
  startedAt: number | null;
  finishedAt: number | null;
  report: NodeReport | null;
  verify: VerifyOutcome | null;
  failure: Failure | null;
  nonce: string;
  laneIds?: string[];
  mergeId?: string;
  coverage?: CoverageRow[];
  workspaceWrites?: string[];
  assemble?: AssembleSpec;
  constants?: Record<string, string>;
  /** 最小能力白名单标签（支持干活中途通过 escalate 安全申领） */
  capabilities?: CapabilityTag[];
  /** 11.4.0 节点完成时 0 Token 提取的产物信息守恒指纹 */
  manifest?: ArtifactManifest;
}

export interface Triage {
  kind: 'simple' | 'complex';
  confidence: number;
  reason: string;
  source: 'rule' | 'model' | 'fallback';
}

export interface DecisionLogEntry {
  at: number;
  nodeId: string | null;
  action: 'plan' | 'dispatch' | 'verify' | 'repair' | 'merge' | 'stop';
  reason: string;
  data?: Record<string, number | string | boolean | null>;
}

export interface ClarificationQuestion {
  id: string;
  question: string;
  /** 一句大白话说明：为什么这道题的答案会实质改变最终成果（展示在 DSH 原生问答卡 detail 字段） */
  whyMatters?: string;
  options: string[];
  default: string;
}

export interface PlanAnswer {
  id: string;
  question: string;
  answer: string;
}

export interface DeliverableSummary {
  nodeId: string;
  title: string;
  deliverable: string;
  verified: boolean;
  summary: string;
  artifacts: Artifact[];
  facts?: Record<string, string>;
}

export interface Plan10 {
  schemaVersion: typeof SCHEMA_VERSION;
  engineVersion: string;
  planId: string;
  sessionId: string;
  sourceMessageId: string | null;
  fingerprint: string;
  cwd: string;
  task: string;
  intent: string;
  taskSummary: string;
  createdAt: number;
  updatedAt: number;
  state: PlanState;
  nodes: WorkNode[];
  budget: PlanBudget;
  usage: PlanUsage;
  triage: Triage;
  notes: string[];
  pendingQuestions: string[];
  requirements: Requirement[];
  clarification?: ClarificationQuestion[];
  /** 阶段一产出的深度理解摘要（供阶段二蓝图拆解与深度理解确认卡复用） */
  deepUnderstanding?: string;
  /** 阶段一零 token 轻量工作目录侦察摘要 */
  workspaceRecon?: string;
  /** 已完成的澄清轮数（最多允许在用户引入新分叉时追加 1 轮极简确认） */
  clarificationRound?: number;
  /** 惰性蓝图标记：等待用户答复期间尚未生成终稿施工蓝图，答完后一次性生成（省掉第一版作废蓝图 token） */
  blueprintPending?: boolean;
  assumptions?: string[];
  answers?: PlanAnswer[];
  pendingDecisionNodeId?: string;
  degradation: string | null;
  decisions: DecisionLogEntry[];
  qualityMode: 'quality' | 'balanced' | 'economy';
  economyMode: boolean;
  /** 11.3.0：通过 DSH tools/result 记录到主对话已正式交付或落盘的路径（用于自动对账结项） */
  presentedDeliverables?: string[];
  /** 11.5.0：仅记录主对话通过写/改文件工具（非仅 present 展示）真实修改并落盘的路径，用作失败后严格对账依据 */
  hostWrittenDeliverables?: string[];
  /** 11.3.0：当主对话直接补齐交付且回合结束自动对账完成时为 true */
  reconciledByHost?: boolean;
  /** 11.3.0：停滞计划被手动或批量归档收走的时间戳 */
  archivedAt?: number | null;
  /** 11.4.0：用户明确要求“完全从零开始、不参考旧文件”，开启隔离沙盒与单调防偷看门禁 */
  freshStart?: boolean;
  /** 11.4.0：本轮中间产物专属隔离目录（如 .workplan-runs/<planId>） */
  runDir?: string;
  /** 11.4.0：任务原文中用户显式点名允许读取的工作区相对路径白名单 */
  userReferencedPaths?: string[];
}

/* ───────────────────────── 运行期抽象接口 ───────────────────────── */

export interface ExecutorResult {
  report: NodeReport;
  usage: Partial<UsageDelta>;
  childId?: string;
  error?: string;
  failureKind?: FailureKind;
  stopReason?: string;
  writes?: string[];
  /** DSH 0.3.0-rc.1 tokenMeter 实测上下文拥挤度 */
  pressure?: ContextPressureSnapshot;
  /** 子任务通过 escalate 申领的额外能力标签 */
  capabilityRequest?: CapabilityTag[];
  /** 子代理是否仍在线可热续跑（DSH 0.3.0-rc.1 continuable） */
  canContinue?: boolean;
}

export interface NodeExecutor {
  run(node: WorkNode, brief: string, signal?: AbortSignal): Promise<ExecutorResult>;
  /** DSH 0.3.0-rc.1 原生热续跑：保留子代理上下文与 KV Cache，原地升档补改 */
  continueChild?(
    childId: string,
    node: WorkNode,
    repairPrompt: string,
    nextEffort?: EffortLevel,
    signal?: AbortSignal,
  ): Promise<ExecutorResult>;
  /** 显式释放暂留的可延续子代理句柄 */
  disposeChild?(childId: string): Promise<void>;
}

export interface NodeVerifier {
  verify(node: WorkNode, report: NodeReport): VerifyOutcome;
}

export interface JudgeResult {
  passed: boolean;
  gaps: string[];
  reason: string;
  usage?: Partial<UsageDelta>;
}

export interface NodeJudge {
  judge(node: WorkNode, report: NodeReport, verifyPassed: boolean, isFinal?: boolean): Promise<JudgeResult>;
}

export interface MergeOutcome {
  ok: boolean;
  report: NodeReport;
  coverage: CoverageRow[];
  conflicts: string[];
  gaps: string[];
}

export interface MergeRunner {
  (
    mergeNode: WorkNode,
    pkg: WorkNode,
    lanes: readonly WorkNode[],
    reports: readonly NodeReport[],
  ): MergeOutcome | Promise<MergeOutcome>;
}

export interface RunSummary10 {
  state: Plan10['state'];
  done: number;
  total: number;
  blocked: string[];
  waiting: string[];
  summary: string;
  usage: PlanUsage;
  deliverables?: DeliverableSummary[];
}

/* ───────────────────────── 默认值与上限 ───────────────────────── */

/** 真实用量统计下（含子代理全步数），默认总计费预算给足 60 万，预留 3 万 */
export const DEFAULT_BUDGET: Readonly<PlanBudget> = {
  maxNodes: 48,
  maxRequests: 120,
  maxTokens: 600_000,
  reserveTokens: 30_000,
};

export const MAX_PACKAGES = 16;
export const MAX_NODES_PER_PACKAGE = 9;
export const MIN_LANES = 2;
export const MAX_LANES = 8;

export const EFFORT_LEVELS: readonly EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max'];
export const TASK_KINDS: readonly TaskKind[] = ['code', 'data', 'doc', 'analysis', 'mixed'];
export const WORKLOADS: readonly Workload[] = ['small', 'medium', 'large'];

/* ───────────────────────── 宽容解析工具 ───────────────────────── */

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function textOf(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function numOf(
  value: unknown,
  fallback: number,
  min = 0,
  max = Number.MAX_SAFE_INTEGER,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

export function boolOf(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value !== 0 : fallback;
  if (typeof value === 'string') {
    const clean = value.trim().toLowerCase();
    if (clean === 'true' || clean === '1' || clean === 'yes' || clean === 'on') return true;
    if (clean === 'false' || clean === '0' || clean === 'no' || clean === 'off' || clean === '') return false;
  }
  return fallback;
}

export function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}
