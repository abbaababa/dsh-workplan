// 领域模型（兼容层源码重写，契约不变）。
//
// 本文件只有类型与一个版本常量，不含任何行为；逻辑一律放各自模块，状态机才好写单测。
// 两条铁律：
//   1) 字段只增不减：旧计划文件缺字段由读取层补默认值，运行期绝不假设"字段一定存在"；
//   2) 新增一律可选：必填字段会扩散到每个构造函数与测试夹具，还会让旧档读不出来。
//
// 兼容层用的 schemaVersion 固定为 10：它对应 9.1 计划文件的落盘格式（v10 目录），
// 新引擎另有自己的 v11 契约，两者互不覆盖。

import type { Failure } from './errors.js'

/** 兼容层计划文件的 schema 版本（与 9.1 落盘格式一致，不可随手改动） */
export const SCHEMA_VERSION = 10 as const

/* ───────────── 一、档位与口径 ───────────── */

/** 模型推理等级：预算与难度共同决定最终用哪一档 */
export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'
/** 任务大类：决定提示词模板与核验方式 */
export type TaskKind = 'analysis' | 'code' | 'data' | 'doc' | 'mixed'
/** 工作量：只用于估算，不直接决定模型档位 */
export type Workload = 'small' | 'medium' | 'large'

/** 难度档：只由任务本身决定，预算永不改档 */
export type EffortTier = 'light' | 'heavy' | 'critical'
/** 档位来源：规则 / 模型 / 人工 / 失败升级 / 省钱模式 / 旧档默认 */
export type EffortSource = 'rule' | 'model' | 'manual' | 'escalated' | 'economy' | 'fallback'
/** 质量目标：quality=0.95、balanced=0.90、economy=0.80 */
export type QualityMode = 'quality' | 'balanced' | 'economy'
/** adaptive=按难度分配；uniform=全部 critical（复现旧行为，供 A/B） */
export type EffortMode = 'adaptive' | 'uniform'

/* ───────────── 二、失败分型与补救动作 ───────────── */

/**
 * 失败分型回答"这次为什么没成"，而不是"错误码是什么"：
 *   reasoning=模型脑子不够；tool=工具/网络/权限；evidence=证据块不合规；
 *   ambiguity=需求没说清；budget=预算/取消/超时；unknown=拿不准（安全默认）。
 * 分型直接决定下一步动作，所以必须是封闭枚举，不能写自由文本。
 */
export type FailureClass = 'reasoning' | 'tool' | 'evidence' | 'ambiguity' | 'budget' | 'unknown'

/**
 * 补救动作：升档 / 同档换工具重试 / 旧证据重放 / 追问用户 / 暂停等钱 / 停手。
 * 只有 reasoning 才允许升档：其余情况升档既烧钱又不解决问题。
 */
export type Remedy = 'escalate' | 'retry-tool' | 'replay' | 'ask' | 'pause' | 'stop'

/* ───────────── 三、子任务定义 ───────────── */

/** 一条验收标准：id 供报告逐条勾选，text 是能人工核对的句子 */
export interface AcceptanceCriterion {
  id: string
  text: string
}

/**
 * 子任务：拆解产物，也是派活的唯一输入。
 * 必填字段都是"没有就没法执行"的；档位、置信度、起跑档等运行期信息一律可选，
 * 旧计划文件与测试夹具因此不需要跟着升级。
 */
export interface Subtask {
  id: string
  title: string
  goal: string
  inputs: string[]
  deliverable: string
  acceptance: AcceptanceCriterion[]
  quality: string[]
  dependsOn: string[]
  kind: TaskKind
  readOnly: boolean
  /** 防回显暗号：交卷证据块必须原样带回 */
  nonce: string
  workload: Workload

  /** 难度档：缺省时按 fallback 补齐 */
  effortTier?: EffortTier
  /** 定档理由：给用户看的一句话，可缺省 */
  effortReason?: string
  /** 档位来源：规则/模型/人工/升级/省钱/默认 */
  effortSource?: EffortSource
  /** 共识档（规则 + 模型 + 风险下限）：记账时用它计算"差距" */
  effortConsensus?: EffortTier
  /** 期望值给出的成功率（0-1） */
  effortConfidence?: number
  /** 期望值给出的预估 token 花费 */
  effortCost?: number
  /** 拆解模型顺手给的难度建议（同一次调用，不额外收费） */
  effortHint?: { tier: EffortTier; confidence: number }
  /** 起跑档：派活时真正用的档，永不高过计划档；缺省=直接用计划档 */
  effortStartTier?: EffortTier
}

/* ───────────── 四、交卷与核验 ───────────── */

/** 产物形态：文件、链接、文字说明 */
export type ArtifactKind = 'file' | 'url' | 'note'

export interface Artifact {
  kind: ArtifactKind
  ref: string
  sha256: string | null
  bytes: number | null
}

/** 单条验收的核验结果：通过 / 不通过 / 无法机器核验 */
export type CheckResult = 'pass' | 'fail' | 'unverified'

export interface Check {
  id: string
  criterion: string
  result: CheckResult
  evidence: string
}

/** 命令证据来源：self=子代理自己声称跑过，executed=本插件真的执行过 */
export type CommandSource = 'self' | 'executed'

export interface CommandProof {
  cmd: string
  exit: number | null
  source: CommandSource
  output?: string | null
}

/** 子代理交卷的完整内容：结论、逐条验收、产物、命令证据、待决问题 */
export interface SubtaskReport {
  status: 'done' | 'blocked' | 'partial'
  summary: string
  acceptance: Check[]
  artifacts: Artifact[]
  commands: CommandProof[]
  question: string | null
  options: string[]
}

/** 机器核验结果：是否通过、逐条检查、缺口、证据块是否合规 */
export interface VerifyOutcome {
  passed: boolean
  checks: Check[]
  gaps: string[]
  evidenceOk: boolean
}

/** 独立评审结果：是否通过、评分、缺口、理由 */
export interface JudgeOutcome {
  passed: boolean
  score: number
  gaps: string[]
  reason: string
}

/* ───────────── 五、状态与运行记录 ───────────── */

/**
 * 子任务状态：
 *   waiting = 上游失败、自己在等（不是自身失败），上游恢复后自动放回 pending；
 *   blocked = 自身失败，需要返修或人工处理。
 */
export type SubtaskState =
  | 'pending'
  | 'ready'
  | 'waiting'
  | 'running'
  | 'judging'
  | 'repairing'
  | 'done'
  | 'blocked'
  | 'skipped'

/** 单个子任务的运行记录：持久化，任何字段缺失都由读取层补默认值 */
export interface SubtaskRecord {
  subtaskId: string
  state: SubtaskState
  attempts: number
  repairs: number
  childId: string | null
  startedAt: number | null
  finishedAt: number | null
  report: SubtaskReport | null
  verify: VerifyOutcome | null
  judge: JudgeOutcome | null
  failure: Failure | null
  /** 子代理最后一次交卷原文：解析器修复后可重放核验，不必重跑 */
  evidenceText: string | null
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  estimatedTokens: number
  /** 本次实际使用的推理等级（null=还没执行过） */
  effortUsed: string | null
  /** 宿主拒绝该等级后回退为继承值 */
  effortFallback: boolean
  /** 因连续失败升档的次数（最多 1） */
  escalations: number
  /** 失败分型：由 classifyFailure 写入；缺省表示"没分过类"（不是 unknown） */
  failureClass?: FailureClass
  /** 补救动作：与 failureClass 同时写入，说明下一步该怎么走 */
  remedy?: Remedy
}

/* ───────────── 六、计划 ───────────── */

export type PlanState = 'draft' | 'awaiting-confirm' | 'ready' | 'running' | 'paused' | 'blocked' | 'done' | 'cancelled'

export interface PlanBudget {
  maxSubtasks: number
  maxRequests: number
  maxTokens: number
  reserveTokens: number
}

export interface PlanUsage {
  requests: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  estimatedTokens: number
}

/* ───────────── 七、难易判断 ───────────── */

export type TriageKind = 'simple' | 'complex' | 'unknown'
export type TriageSource = 'explicit' | 'rule' | 'model' | 'cache' | 'fallback'

export interface TriageResult {
  kind: TriageKind
  confidence: number
  reason: string
  source: TriageSource
}

/* ───────────── 八、计划本体与落盘格式 ───────────── */

/** 一个计划：用户任务 + 拆解 + 运行记录 + 预算账本 + 难易判断 */
export interface Plan {
  schemaVersion: typeof SCHEMA_VERSION
  planId: string
  sessionId: string | null
  /** 触发计划的真人消息 id（持久去重依据） */
  sourceMessageId: string | null
  /** 清洗后的任务指纹：同一件事不重复建计划 */
  fingerprint: string
  cwd: string | null
  /** 用户原始任务 + 后续确认；任何改写不得覆盖 */
  task: string
  /** 共享摘要：避免把整段原文复制进每份任务书 */
  taskSummary: string
  intent: string
  createdAt: number
  updatedAt: number
  state: PlanState
  subtasks: Subtask[]
  records: Record<string, SubtaskRecord>
  budget: PlanBudget
  usage: PlanUsage
  triage: TriageResult
  notes: string[]
  pendingQuestions: string[]
  degradation: string | null

  /** 档位模式：缺省按 adaptive 处理 */
  effortMode?: EffortMode
  /** 质量目标：缺省按 balanced 处理 */
  qualityMode?: QualityMode
  /** 用户显式开启省钱模式：降一档，critical 不降 */
  economyMode?: boolean
  /** 建计划时按档位估算的 token 花费（null=未估算） */
  estimatedCost?: number | null
}

/** 落盘格式：一个文件只放一个计划，外层带 schemaVersion 便于迁移 */
export interface PlanFile {
  schemaVersion: typeof SCHEMA_VERSION
  plan: Plan
}

/* ───────────── 九、会话状态 ───────────── */

/** 单个会话的去重与当前计划指针 */
export interface SessionEntry {
  handledMessageIds: string[]
  currentPlanId: string | null
  fingerprinedAt: Record<string, number>
  updatedAt: number
}

/** 全量会话状态：sessions 键是会话 id */
export interface SessionState {
  schemaVersion: typeof SCHEMA_VERSION
  sessions: Record<string, SessionEntry>
}
