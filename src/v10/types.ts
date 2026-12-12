// 11.0.0 核心契约：计划、节点、预算、证据、展开配置。
//
// 本文件是 v11 schema 的唯一事实来源。三条底线：
//   1) 字段只增不减：旧档缺字段由迁移层补默认，运行期不假设可选字段一定存在；
//   2) 非法值不猜：解析/校验失败就报错，不把错数据“修”成合法值；
//   3) 类型即文档：调用方只看这里就能知道一个节点的全部状态与预算含义。
//
// 与 9.1.0 的根本差别：旧版是扁平的 Subtask 列表；新版用 kind（package/lane/merge）
// 加 parentId 表达“工作包 → 并行车道 → 归并”的两级结构，且仍然存成一个扁平数组，
// 方便持久化、图算法与回放。

/** v11 schema 版本号；旧档升级后固定写这个值 */
export const SCHEMA_VERSION = 11 as const;

/** 节点类型：顶层工作包 / 并行车道 / 确定性归并 */
export type NodeKind = 'package' | 'lane' | 'merge';

/** 并行轴：工作包可以按什么维度拆成车道；none 表示不可拆 */
export type ParallelAxis =
  | 'source'
  | 'component'
  | 'section'
  | 'scenario'
  | 'dataset'
  | 'question'
  | 'batch'
  | 'none';

/** 展开策略：never 永不拆；auto 交给算账判定；always 满足容量/预算就拆 */
export type ExpandPolicy = 'never' | 'auto' | 'always';

/** 工作量：只影响估算与是否值得拆，不改变任务难度档 */
export type Workload = 'small' | 'medium' | 'large';

/** 任务类型：估算基线按它取，避免所有节点都用同一个数字 */
export type TaskKind = 'code' | 'data' | 'doc' | 'analysis' | 'mixed';

/** 推理档位：light/heavy/critical，执行器再映射成具体模型的推理等级 */
export type EffortTier = 'light' | 'heavy' | 'critical';

/** 档位来源：规则 / 模型 / 人工 / 升级 / 省钱 / 兜底 */
export type EffortSource = 'rule' | 'model' | 'manual' | 'escalated' | 'economy' | 'fallback';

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

/** 单条验收的核验结果；unverified 表示“没有证据”，不能算通过 */
export type CheckResult = 'pass' | 'fail' | 'unverified';

/** 交卷状态；partial 表示部分完成，按未完成处理 */
export type ReportStatus = 'done' | 'blocked' | 'partial';

/* ───────────────────────── 证据与报告 ───────────────────────── */

/** 一条可机器核验的验收 */
export interface Acceptance {
  id: string;
  text: string;
}

/** 声明产物：路径 + 字节数 + 指纹；字节/指纹未知写 null，绝不猜 */
export interface Artifact {
  path: string;
  bytes: number | null;
  sha256: string | null;
}

/** 命令证据：只有 source=executed 且带真实退出码的命令才算实测 */
export interface CommandProof {
  cmd: string;
  exit: number | null;
  source: 'self' | 'executed';
  outputTail: string | null;
}

/** 一条自检：验收编号 + 判定 + 可复核的证据 */
export interface Check {
  id: string;
  criterion: string;
  result: CheckResult;
  evidence: string;
}

/** 子代理交卷报告 */
export interface NodeReport {
  status: ReportStatus;
  summary: string;
  checks: Check[];
  artifacts: Artifact[];
  commands: CommandProof[];
  openQuestions: string[];
  question: string | null;
  options: string[];
  /** 结构化事实：键值对，用于跨车道一致性检查 */
  facts?: Record<string, string>;
}

/** 机器核验结论 */
export interface VerifyOutcome {
  passed: boolean;
  checks: Check[];
  gaps: string[];
  evidenceOk: boolean;
}

/** 失败信息：message 给内部，publicMessage 给用户 */
export interface Failure {
  code: string;
  message: string;
  publicMessage: string;
  retryable: boolean;
}

/* ───────────────────────── 预算与账本 ───────────────────────── */

/** 单个节点的预算：派活前占 reserved，跑完按实测进 used */
export interface NodeBudget {
  /** 本节点最多能花多少 token（软上限：计划池够时可以借用） */
  maxTokens: number;
  /** 必须留住的额度（当前实现保留字段，默认 0） */
  reserveTokens: number;
  /** 已派出但未结算 */
  reserved: number;
  /** 实测已花（输入+输出+缓存读+缓存写+估算） */
  used: number;
  /** 派活前估算 */
  estimated: number;
  requests: number;
  cacheRead: number;
  cacheWrite: number;
}

/** 计划整体预算 */
export interface PlanBudget {
  maxNodes: number;
  maxRequests: number;
  maxTokens: number;
  reserveTokens: number;
}

/** 计划累计用量；与预算分开记，避免“估算”冒充“实测” */
export interface PlanUsage {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  estimatedTokens: number;
}

/* ───────────────────────── 图节点 ───────────────────────── */

/** 覆盖矩阵的一行：父包某条验收被哪些车道覆盖 */
export interface CoverageRow {
  acceptanceId: string;
  text: string;
  coveredBy: string[];
  ok: boolean;
}

/** 计划图节点：package / lane / merge 都存成 WorkNode */
export interface WorkNode {
  id: string;
  kind: NodeKind;
  /** lane/merge 指向所属 package；顶层 package 为 null */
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
  axis: ParallelAxis;
  expandPolicy: ExpandPolicy;
  laneHints: string[];
  effort: EffortTier;
  effortSource: EffortSource;
  effortHint?: { tier: EffortTier; confidence: number };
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
  /** 展开时写入：这个包展开出的 lane id 列表 */
  laneIds?: string[];
  /** 展开时写入：这个包展开出的 merge id */
  mergeId?: string;
  /** 归并时写入：覆盖矩阵 */
  coverage?: CoverageRow[];
  /** lane 显式声明自己覆盖父包的哪些 acceptance id */
  covers?: string[];
  /** 是否已经尝试过展开（失败/不划算后不再重复问模型） */
  expandTried?: boolean;
  /** 执行器审计到的子代理未声明写入（只读节点用） */
  workspaceWrites?: string[];
  /** merge 节点：确定性装配策略（concat 拼接车道产物 / none 不装配） */
  assemble?: AssembleSpec;
  /** merge 节点：共享常量表（日期/标的/单位/情景标签等），车道任务书与归并一致性都用它 */
  constants?: Record<string, string>;
}

/** 归并装配策略：concat 把车道产物按序拼成最终文件，none 表示不装配（仅校验） */
export interface AssembleSpec {
  /** auto=按产物自动判断(JSON 合并/文本拼接)；concat=按文本拼接；json=按 JSON 合并；none=不装配 */
  mode: 'auto' | 'concat' | 'json' | 'none';
  /** 文本拼接分隔符，默认单个换行 */
  separator?: string;
}

/** 难易判定结果 */
export interface Triage {
  kind: 'simple' | 'complex';
  confidence: number;
  reason: string;
  source: 'rule' | 'model' | 'fallback';
}

/** 决策日志：只记“为什么”，不记大段正文 */
export interface DecisionLogEntry {
  at: number;
  nodeId: string | null;
  action: 'plan' | 'expand' | 'skip-expand' | 'dispatch' | 'verify' | 'repair' | 'merge' | 'stop';
  reason: string;
  data?: Record<string, number | string | boolean | null>;
}

/** 10.1：结构化澄清问题；有它时计划不得抢跑 */
export interface ClarificationQuestion {
  id: string;
  question: string;
  options: string[];
  default: string;
}

/** 10.1：用户已明确回答的问题 */
export interface PlanAnswer {
  id: string;
  question: string;
  answer: string;
}

/** 一份完整计划（v11） */
export interface Plan10 {
  schemaVersion: typeof SCHEMA_VERSION;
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
  /** 10.1：结构化待确认问题；有它时不得抢跑 */
  clarification?: ClarificationQuestion[];
  /** 10.1：模型已经确定、不需要问的假设 */
  assumptions?: string[];
  /** 10.1：用户已经明确回答的问题，重规划时必须逐条落实 */
  answers?: PlanAnswer[];
  /** 10.1：卡住后正在向用户确认的节点；恢复时只重跑该节点 */
  pendingDecisionNodeId?: string;
  degradation: string | null;
  decisions: DecisionLogEntry[];
  effortMode: 'adaptive' | 'uniform';
  qualityMode: 'quality' | 'balanced' | 'economy';
  economyMode: boolean;
  /** 是否由 9.1.0 旧档迁移而来：只读展示，默认不展开 */
  legacy?: boolean;
}

/* ───────────────────────── 展开配置 ───────────────────────── */

/** 扇出判定结果：expand=false 时 laneCount 固定 1 */
export interface FanoutDecision {
  expand: boolean;
  laneCount: number;
  reason: string;
  estimated: {
    serialTokens: number;
    parallelTokens: number;
    extraTokens: number;
    serialWallMs: number;
    parallelWallMs: number;
    speedup: number;
    failureGain: number;
  };
}

/** 扇出阈值：全部可配置，默认保守 */
export interface FanoutConfig {
  minSpeedup: number;
  minFailureGain: number;
  minCoverageGain: number;
  maxOverheadRatio: number;
  maxLanes: number;
  stepMs: number;
}

export const DEFAULT_FANOUT_CONFIG: Readonly<FanoutConfig> = {
  minSpeedup: 1.5,
  minFailureGain: 0.3,
  minCoverageGain: 0.1,
  maxOverheadRatio: 0.35,
  maxLanes: 6,
  stepMs: 2000,
};

export const DEFAULT_BUDGET: Readonly<PlanBudget> = {
  maxNodes: 24,
  maxRequests: 40,
  maxTokens: 120_000,
  reserveTokens: 18_000,
};

/** 每个包最多展开出多少节点（lane + merge）；超过就拒绝展开，绝不静默截断 */
export const MAX_NODES_PER_PACKAGE = 8;

/** 一次计划最多多少个顶层 package */
export const MAX_PACKAGES = 6;

/** 一次展开最少/最多车道 */
export const MIN_LANES = 2;
export const MAX_LANES = 6;

export const AXES: readonly ParallelAxis[] = [
  'source',
  'component',
  'section',
  'scenario',
  'dataset',
  'question',
  'batch',
  'none',
];

export const EFFORT_TIERS: readonly EffortTier[] = ['light', 'heavy', 'critical'];

export const TASK_KINDS: readonly TaskKind[] = ['code', 'data', 'doc', 'analysis', 'mixed'];

export const WORKLOADS: readonly Workload[] = ['small', 'medium', 'large'];

/* ───────────────────────── 宽容解析工具 ───────────────────────── */

/** 普通对象判定：排除 null 与数组 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 取字符串并 trim；其它类型一律当空串，避免把数字/对象塞进文本字段 */
export function textOf(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** 取整数并夹在 [min,max]；非有限数字回退 fallback（fallback 本身不夹） */
export function numOf(
  value: unknown,
  fallback: number,
  min = 0,
  max = Number.MAX_SAFE_INTEGER,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

/** 宽容布尔：true/1/yes/on 为真，false/0/no/off/空串为假，其他回退 */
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

/** 枚举归一：只接受白名单内的字符串，否则回退 */
export function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}
