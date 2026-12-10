// 领域模型（9.1.0 第五次全量重写）。
// 纯数据类型，可安全 JSON 序列化；所有行为放在各自模块里，便于状态机与单测。
// 字段只增不减：旧档缺字段由 planFromFile 补默认，运行期不依赖"字段一定存在"。

import type { Failure } from './errors.js'

export const SCHEMA_VERSION = 10 as const

// ───────────────────────── 枚举与档位 ─────────────────────────

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'
export type TaskKind = 'analysis' | 'code' | 'data' | 'doc' | 'mixed'
export type Workload = 'small' | 'medium' | 'large'

/** 难度档：只由任务本身决定，预算永不改档 */
export type EffortTier = 'light' | 'heavy' | 'critical'
/** 档位来源：规则 / 模型 / 人工 / 失败升级 / 省钱模式 / 旧档默认 */
export type EffortSource = 'rule' | 'model' | 'manual' | 'escalated' | 'economy' | 'fallback'
/** 质量目标：quality=0.95、balanced=0.90、economy=0.80 */
export type QualityMode = 'quality' | 'balanced' | 'economy'
/** adaptive=按难度分配；uniform=全部 critical（复现旧行为，供 A/B） */
export type EffortMode = 'adaptive' | 'uniform'

// ───────────────────────── 子任务 ─────────────────────────

export interface AcceptanceCriterion {
  id: string
  text: string
}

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

  // 以下均为可选：旧档/测试构造可缺省，运行时按默认档补齐
  effortTier?: EffortTier
  effortReason?: string
  effortSource?: EffortSource
  /** 共识档（规则+模型+风险下限），记账时用它计算"差距" */
  effortConsensus?: EffortTier
  /** 期望值给出的成功率（0-1） */
  effortConfidence?: number
  /** 期望值给出的预估 token 花费 */
  effortCost?: number
  /** 拆解模型顺手给的难度建议（同一次调用，不额外收费） */
  effortHint?: { tier: EffortTier; confidence: number }
}

// ───────────────────────── 交卷与核验 ─────────────────────────

export type ArtifactKind = 'file' | 'url' | 'note'

export interface Artifact {
  kind: ArtifactKind
  ref: string
  sha256: string | null
  bytes: number | null
}

export type CheckResult = 'pass' | 'fail' | 'unverified'

export interface Check {
  id: string
  criterion: string
  result: CheckResult
  evidence: string
}

export type CommandSource = 'self' | 'executed'

export interface CommandProof {
  cmd: string
  exit: number | null
  source: CommandSource
  output?: string | null
}

export interface SubtaskReport {
  status: 'done' | 'blocked' | 'partial'
  summary: string
  acceptance: Check[]
  artifacts: Artifact[]
  commands: CommandProof[]
  question: string | null
  options: string[]
}

export interface VerifyOutcome {
  passed: boolean
  checks: Check[]
  gaps: string[]
  evidenceOk: boolean
}

export interface JudgeOutcome {
  passed: boolean
  score: number
  gaps: string[]
  reason: string
}

// ───────────────────────── 状态与记录 ─────────────────────────

/**
 * waiting = 上游失败、自己在等（不是自身失败），上游恢复后自动放回 pending；
 * blocked = 自身失败，需要返修或人工处理。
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
}

// ───────────────────────── 计划 ─────────────────────────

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

export type TriageKind = 'simple' | 'complex' | 'unknown'
export type TriageSource = 'explicit' | 'rule' | 'model' | 'cache' | 'fallback'

export interface TriageResult {
  kind: TriageKind
  confidence: number
  reason: string
  source: TriageSource
}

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

  // 可选：旧档/测试构造可缺省，运行时按 adaptive / balanced 处理
  effortMode?: EffortMode
  qualityMode?: QualityMode
  /** 用户显式开启省钱模式：降一档，critical 不降 */
  economyMode?: boolean
  /** 建计划时按档位估算的 token 花费（null=未估算） */
  estimatedCost?: number | null
}

export interface PlanFile {
  schemaVersion: typeof SCHEMA_VERSION
  plan: Plan
}

// ───────────────────────── 会话状态 ─────────────────────────

export interface SessionEntry {
  handledMessageIds: string[]
  currentPlanId: string | null
  fingerprinedAt: Record<string, number>
  updatedAt: number
}

export interface SessionState {
  schemaVersion: typeof SCHEMA_VERSION
  sessions: Record<string, SessionEntry>
}