// 领域模型（9.1.0 重写）。
// 全部是纯数据，可 JSON 序列化，不含行为；行为在各自模块里，便于单测与状态机校验。
//
// 与 9.0.0 的差别（都是病根修复）：
//   1. 计划多两态：awaiting-confirm（等你回答）、ready（可以跑但还没跑）。
//   2. 计划记录"来源消息 id"与"任务指纹"——同一件事不重复建计划的依据。
//   3. 子任务多 nonce（防回显）、workload（工作量预算）、writeScope（读写边界）。
//   4. 用量区分"实测"与"估算"，缓存命中的输入单独记账，不再把估算冒充实测。

import type { Failure } from './errors.js'

export const SCHEMA_VERSION = 10 as const

/** 推理等级：与 DSH 的 low/high/max 及 qwen 系的 medium/xhigh 并集保持一致 */
export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

/** 任务种类：决定任务书模板与核验方式（代码类必须有真实命令退出码或可核验产物） */
export type TaskKind = 'analysis' | 'code' | 'data' | 'doc' | 'mixed'

/** 工作量预算：拆解时必须估算，超预算的子任务要被继续拆分 */
export type Workload = 'small' | 'medium' | 'large'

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
  /** 输入：路径、引用、上游产物；不再复制整段任务原文 */
  inputs: string[]
  /** 单一主产物：文件路径或可判定的交付物 */
  deliverable: string
  acceptance: AcceptanceCriterion[]
  /** 质量要求：什么算合格、什么算不合格 */
  quality: string[]
  /** 依赖的子任务 id（DAG） */
  dependsOn: string[]
  kind: TaskKind
  /** 是否允许写文件（由交付物决定，不再由 kind 一刀切） */
  readOnly: boolean
  /** 防回显暗号：交卷证据块必须原样带回 */
  nonce: string
  /** 工作量预算：large 必须继续拆 */
  workload: Workload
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

/** 命令证据来源：self=子代理自报；executed=插件真实执行并拿到退出码 */
export type CommandSource = 'self' | 'executed'

export interface CommandProof {
  cmd: string
  exit: number | null
  source: CommandSource
  /** 真实执行的输出摘要（最多 400 字符），自报时为 null */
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
  /** 证据块是否合规（暗号/格式） */
  evidenceOk: boolean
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
  /** 子代理最后一次交卷的原文（用于解析器修复后重新核验，避免重跑子代理白花钱） */
  evidenceText: string | null
  /** 实测用量（来自模型 usage） */
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  /** 子代理那部分只能估算，必须如实标注 */
  estimatedTokens: number
}

export type PlanState = 'draft' | 'awaiting-confirm' | 'ready' | 'running' | 'paused' | 'blocked' | 'done' | 'cancelled'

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
  cacheReadTokens: number
  cacheWriteTokens: number
  /** 只能估算的部分（子代理），与实测分开记 */
  estimatedTokens: number
}

export type TriageKind = 'simple' | 'complex' | 'unknown'
export type TriageSource = 'explicit' | 'rule' | 'model' | 'cache' | 'fallback'

export interface TriageResult {
  kind: TriageKind
  /** 0-1；规则判定按规则自评，模型判定按模型自评 */
  confidence: number
  reason: string
  source: TriageSource
}

export interface Plan {
  schemaVersion: typeof SCHEMA_VERSION
  planId: string
  /** 创建计划的会话 id（用于"每个会话只跟一个计划"与看板过滤） */
  sessionId: string | null
  /** 触发这次计划的真人消息 id（去重依据，重启后仍然有效） */
  sourceMessageId: string | null
  /** 清洗后的任务指纹（同一件事不重复建计划） */
  fingerprint: string
  /** 计划的工作目录（产物核验与子代理工作目录的基准） */
  cwd: string | null
  /** 用户原始任务原文（只读锚点，任何改写都不得覆盖它） */
  task: string
  /** 给子任务共享的一段任务摘要（避免把整段原文复制进每份任务书） */
  taskSummary: string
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
  /** 拆解降级说明：非空表示"没用上模型/没用上某种策略"，必须对用户可见 */
  degradation: string | null
}

export interface PlanFile {
  schemaVersion: typeof SCHEMA_VERSION
  plan: Plan
}

/** 会话级持久状态：重启后仍然记得"哪条消息处理过、哪个计划是当前的" */
export interface SessionState {
  schemaVersion: typeof SCHEMA_VERSION
  sessions: Record<
    string,
    {
      handledMessageIds: string[]
      currentPlanId: string | null
      fingerprinedAt: Record<string, number>
      updatedAt: number
    }
  >
}