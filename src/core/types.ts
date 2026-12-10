// 领域模型（9.1.0 第二次全量重写）。
// 纯数据、可 JSON 序列化；行为在各自模块里，便于状态机校验与单测。

import type { Failure } from './errors.js'

export const SCHEMA_VERSION = 10 as const

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'
export type TaskKind = 'analysis' | 'code' | 'data' | 'doc' | 'mixed'
export type Workload = 'small' | 'medium' | 'large'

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
}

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

/**
 * 子任务状态：
 *   waiting = 上游失败，自己在等（不是自己的错）；resume 时上游恢复会自动放回 pending。
 *   blocked = 自己失败，需要返修或人工处理。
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
}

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
  /** 触发这次计划的真人消息 id（持久去重依据） */
  sourceMessageId: string | null
  /** 清洗后的任务指纹：同一件事不重复建计划 */
  fingerprint: string
  cwd: string | null
  /** 用户原始任务原文 + 后续确认；任何改写不得覆盖它 */
  task: string
  /** 共享任务摘要（避免把整段原文复制进每份任务书） */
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
}

export interface PlanFile {
  schemaVersion: typeof SCHEMA_VERSION
  plan: Plan
}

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