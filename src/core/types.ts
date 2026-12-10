// 领域模型：计划、子任务、证据、核验与评审结果。
// 全部是纯数据（可 JSON 序列化），不含行为；行为在各自模块里，便于单元测试。

import type { Failure } from './errors.js'

export const SCHEMA_VERSION = 9 as const

/** 推理等级：与 DSH 的 low/high/max 及 qwen 系的 medium/xhigh 并集保持一致 */
export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

/** 任务种类：决定任务书模板与核验方式（代码类必须有测试退出码） */
export type TaskKind = 'analysis' | 'code' | 'data' | 'doc' | 'mixed'

export interface AcceptanceCriterion {
  /** A1、A2… 与子任务内部编号一致 */
  id: string
  text: string
}

export interface Subtask {
  id: string
  title: string
  /** 单一目标：一句话说清要达成什么 */
  goal: string
  /** 输入：路径、引用、上游产物 */
  inputs: string[]
  /** 单一主产物：文件路径或可判定的交付物 */
  deliverable: string
  acceptance: AcceptanceCriterion[]
  /** 质量要求：什么算合格、什么算不合格 */
  quality: string[]
  /** 依赖的子任务 id（DAG） */
  dependsOn: string[]
  kind: TaskKind
  /** 只读子任务禁止使用可写工具 */
  readOnly: boolean
}

export type ArtifactKind = 'file' | 'url' | 'note'

export interface Artifact {
  kind: ArtifactKind
  ref: string
  /** 文件指纹（仅 file 类，核验时用于防"说写没写"） */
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

export interface SubtaskReport {
  status: 'done' | 'blocked' | 'partial'
  summary: string
  acceptance: Check[]
  artifacts: Artifact[]
  /** 代码类任务的命令证据：命令 + 真实退出码（没有就说明没跑） */
  commands: CommandProof[]
  question: string | null
  options: string[]
}

export interface CommandProof {
  cmd: string
  exit: number | null
}

export interface VerifyOutcome {
  passed: boolean
  checks: Check[]
  gaps: string[]
}

export interface JudgeOutcome {
  passed: boolean
  /** 0-100，仅用于展示与记录，不参与通过判定的唯一依据 */
  score: number
  gaps: string[]
  reason: string
}

export type SubtaskState =
  | 'pending'
  | 'ready'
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
  inputTokens: number
  outputTokens: number
}

export type PlanState = 'draft' | 'running' | 'paused' | 'blocked' | 'done' | 'cancelled'

export interface PlanBudget {
  maxSubtasks: number
  maxRequests: number
  maxTokens: number
  /** 预留给"最终汇总 + 终检"的额度，避免子任务把钱花光导致无法交付 */
  reserveTokens: number
}

export interface PlanUsage {
  requests: number
  inputTokens: number
  outputTokens: number
}

export type TriageKind = 'simple' | 'complex'
export type TriageSource = 'explicit' | 'rule' | 'model' | 'cache'

export interface TriageResult {
  kind: TriageKind
  /** 0-1；规则判定的置信度固定给 1，模型判定按自评 */
  confidence: number
  reason: string
  source: TriageSource
}

export interface Plan {
  schemaVersion: typeof SCHEMA_VERSION
  planId: string
  /** 创建计划的会话 id（用于"每个会话只跟一个计划"与看板过滤） */
  sessionId: string | null
  /** 计划的工作目录（产物核验与子代理工作目录的基准） */
  cwd: string | null
  /** 用户原始任务原文（只读锚点，任何改写都不得覆盖它） */
  task: string
  /** 一句话复述，用于展示 */
  intent: string
  createdAt: number
  updatedAt: number
  state: PlanState
  subtasks: Subtask[]
  records: Record<string, SubtaskRecord>
  budget: PlanBudget
  usage: PlanUsage
  triage: TriageResult
  /** 运行期的简短备注（最多保留 40 条） */
  notes: string[]
  /** 需要先向用户确认的问题；非空时不得自动执行 */
  pendingQuestions: string[]
}

export interface PlanFile {
  schemaVersion: typeof SCHEMA_VERSION
  plan: Plan
}
