// 难度分级与推理等级（9.1.0 第三次全量重写，新增）。
//
// 设计口径（docs/rewrite3-contract.md §1）：
//   1. 档位只由任务本身决定：light / heavy / critical；
//   2. 预算永远不改档——钱不够就暂停问用户，绝不偷偷降档；
//   3. 唯一降档途径是用户显式开启"省钱模式"，且 critical 不降；
//   4. 连续失败两次可升一档（最多一次），这是质量驱动；
//   5. 边界任务才批量问一次模型，避免"拍脑袋"和额外开销。

import type { Failure } from '../core/errors.js'
import { failure } from '../core/errors.js'
import { ok } from '../core/result.js'
import type { Result } from '../core/result.js'
import { clampText, estimateTokens, oneLine, safeJsonParse } from '../core/text.js'
import type { EffortSource, EffortTier, Subtask } from '../core/types.js'

export type ReasoningEffort = 'low' | 'high' | 'max'

export interface EffortPolicy {
  /** false = 统一最高档（复现旧行为，用于 A/B 或紧急关闭） */
  enabled: boolean
  /** 用户显式开启的省钱模式：降一档，critical 不降 */
  economy: boolean
  /** 边界任务是否允许问一次模型 */
  smart: boolean
  thresholds: { heavy: number; critical: number }
  map: Record<EffortTier, ReasoningEffort>
}

export const DEFAULT_EFFORT_POLICY: EffortPolicy = {
  enabled: true,
  economy: false,
  smart: true,
  thresholds: { heavy: 30, critical: 60 },
  map: { light: 'low', heavy: 'high', critical: 'max' },
}

export interface EffortDecision {
  tier: EffortTier
  effort: ReasoningEffort
  score: number
  reason: string
  source: EffortSource
}

export interface EffortHint {
  tier?: EffortTier
  source?: EffortSource
  reason?: string
}

const KIND_POINTS: Record<Subtask['kind'], number> = { code: 25, data: 15, analysis: 15, doc: 10, mixed: 15 }
const EXTERNAL = /采集|抓取|下载|检索|搜索|行情|数据源|外部|联网|实时|新闻|财报|公告/
const STRICT = /\d|必须|不得|不超过|至少|格式|字数|条数|口径/

export function tierOf(subtask: Subtask): EffortTier {
  return subtask.effortTier ?? 'heavy'
}

/** 纯规则打分：0-100，分数只用于定档与解释，不参与预算 */
export function scoreSubtask(subtask: Subtask): { score: number; signals: string[] } {
  const signals: string[] = []
  let score = 0

  const kindPoints = KIND_POINTS[subtask.kind] ?? 15
  score += kindPoints
  signals.push(`${subtask.kind} 类任务 +${kindPoints}`)

  if (subtask.workload === 'large') {
    score += 25
    signals.push('工作量大 +25')
  } else if (subtask.workload === 'medium') {
    score += 10
    signals.push('工作量中 +10')
  }

  if (subtask.acceptance.length >= 4) {
    score += 10
    signals.push(`验收 ${subtask.acceptance.length} 条 +10`)
  }
  if (subtask.acceptance.some((item) => STRICT.test(item.text))) {
    score += 5
    signals.push('验收含硬指标 +5')
  }
  if (subtask.dependsOn.length >= 2) {
    score += 5
    signals.push('依赖 ≥2 个上游 +5')
  }
  if (subtask.readOnly) {
    score -= 5
    signals.push('只读 -5')
  }
  const context = `${subtask.title} ${subtask.goal} ${subtask.inputs.join(' ')}`
  if (EXTERNAL.test(context)) {
    score += 10
    signals.push('需要外部资料 +10')
  }
  if (subtask.goal.length > 800) {
    score += 5
    signals.push('目标描述较长 +5')
  }
  if (/[\\/]/.test(subtask.deliverable) || /\.[a-z0-9]{1,8}$/i.test(subtask.deliverable)) {
    score += 5
    signals.push('产物是文件 +5')
  }

  return { score: Math.max(0, Math.min(100, score)), signals }
}

function tierFromScore(score: number, policy: EffortPolicy): EffortTier {
  if (score >= policy.thresholds.critical) return 'critical'
  if (score >= policy.thresholds.heavy) return 'heavy'
  return 'light'
}

function effortOf(tier: EffortTier, policy: EffortPolicy): ReasoningEffort {
  return policy.map[tier] ?? (tier === 'critical' ? 'max' : tier === 'heavy' ? 'high' : 'low')
}

/** 定档：规则为主；hint 可来自模型/人工/升级/省钱模式 */
export function decideEffort(subtask: Subtask, policy: EffortPolicy = DEFAULT_EFFORT_POLICY, hint: EffortHint = {}): EffortDecision {
  const { score, signals } = scoreSubtask(subtask)
  const reasonText = `${signals.slice(0, 3).join('；')}（得分 ${score}）`

  if (!policy.enabled) {
    return { tier: 'critical', effort: 'max', score, reason: '自适应已关闭：统一最高档', source: 'manual' }
  }

  let tier = hint.tier ?? tierFromScore(score, policy)
  let source: EffortSource = hint.tier ? (hint.source ?? 'manual') : 'rule'
  let reason = hint.tier && hint.reason ? hint.reason : reasonText

  if (policy.economy && tier !== 'critical') {
    const cheaper: EffortTier = tier === 'heavy' ? 'light' : 'light'
    if (cheaper !== tier) {
      tier = cheaper
      source = 'economy'
      reason = `${reason}；省钱模式降一档`
    }
  }

  return { tier, effort: effortOf(tier, policy), score, reason, source }
}

export function effortForTier(tier: EffortTier, policy: EffortPolicy = DEFAULT_EFFORT_POLICY): ReasoningEffort {
  return effortOf(tier, policy)
}

export function escalateTier(tier: EffortTier): EffortTier | null {
  if (tier === 'light') return 'heavy'
  if (tier === 'heavy') return 'critical'
  return null
}

export function isBorderline(score: number, policy: EffortPolicy = DEFAULT_EFFORT_POLICY): boolean {
  const { heavy, critical } = policy.thresholds
  return (score >= heavy - 5 && score <= heavy + 5) || (score >= critical - 5 && score <= critical + 5)
}

const BASE_TOKENS: Record<EffortTier, number> = { light: 1_500, heavy: 3_500, critical: 7_000 }

/** 估算单个子任务花费：只用于"提前算账"，不参与定档 */
export function estimateSubtaskTokens(subtask: Subtask, policy: EffortPolicy = DEFAULT_EFFORT_POLICY): number {
  const tier = tierOf(subtask)
  const workload = subtask.workload === 'large' ? 1.3 : subtask.workload === 'medium' ? 1 : 0.8
  const readOnly = subtask.readOnly ? 0.7 : 1
  const judge = 600
  const raw = BASE_TOKENS[tier] * workload * readOnly + judge
  return Math.round(raw / 100) * 100
}

export function estimatePlanTokens(subtasks: readonly Subtask[], policy: EffortPolicy = DEFAULT_EFFORT_POLICY): number {
  return subtasks.reduce((sum, item) => sum + estimateSubtaskTokens(item, policy), 0)
}

export interface RefineDeps {
  /** 一次批量调用（low 档），失败不阻断计划 */
  callModel: (prompt: string) => Promise<Result<string, Failure>>
  policy?: EffortPolicy
}

export const REFINE_INSTRUCTION = [
  '你是任务难度分级器。只输出一个 JSON：',
  '{"decisions":[{"id":"T1","tier":"light|heavy|critical","reason":"不超过20字"}]}',
  'tier 含义：light=读取/整理/简单改写；heavy=多步分析/写文档/改代码；critical=高风险/强约束/需要权衡。',
  '只给下面列出的 id 定档，不要新增或遗漏。',
].join('\n')

/**
 * 边界任务批量问一次模型。只改 tier 与理由，不动别的字段；
 * 任何失败都保留规则档（不阻断、不降级）。
 */
export async function refineEfforts(
  subtasks: Subtask[],
  deps: RefineDeps,
): Promise<{ refined: number; error: Failure | null }> {
  const policy = deps.policy ?? DEFAULT_EFFORT_POLICY
  if (!policy.enabled || !policy.smart) return { refined: 0, error: null }

  const borderline = subtasks.filter((item) => isBorderline(scoreSubtask(item).score, policy))
  if (borderline.length === 0) return { refined: 0, error: null }

  const listing = borderline
    .map((item) => `- id:${item.id} | 类型:${item.kind} | 工作量:${item.workload} | 验收:${item.acceptance.length}条 | 标题:${clampText(oneLine(item.title, 60), 60)} | 目标:${clampText(oneLine(item.goal, 120), 120)}`)
    .join('\n')
  const prompt = `${REFINE_INSTRUCTION}\n\n任务列表：\n${listing}`

  let answer: Result<string, Failure>
  try {
    answer = await deps.callModel(prompt)
  } catch {
    return { refined: 0, error: failure('MODEL_UNAVAILABLE', '边界定档调用异常，保持规则档') }
  }
  if (!answer.ok) return { refined: 0, error: answer.error }

  const parsed = safeJsonParse<{ decisions?: Array<{ id?: unknown; tier?: unknown; reason?: unknown }> }>(answer.value)
  const decisions = Array.isArray(parsed?.decisions) ? parsed.decisions : []
  if (decisions.length === 0) return { refined: 0, error: failure('MODEL_BAD_OUTPUT', '边界定档没有返回可用结果，保持规则档') }

  let refined = 0
  for (const decision of decisions) {
    const id = typeof decision.id === 'string' ? decision.id : ''
    const tier = decision.tier
    if (!id || (tier !== 'light' && tier !== 'heavy' && tier !== 'critical')) continue
    const target = subtasks.find((item) => item.id === id)
    if (!target) continue
    target.effortTier = tier
    target.effortSource = 'model'
    const reason = typeof decision.reason === 'string' && decision.reason.trim() ? oneLine(decision.reason, 40) : '边界任务由模型定档'
    target.effortReason = `${reason}（规则得分 ${scoreSubtask(target).score}）`
    refined += 1
  }
  return refined > 0 ? { refined, error: null } : { refined: 0, error: failure('MODEL_BAD_OUTPUT', '边界定档结果无法匹配子任务，保持规则档') }
}

/** 计划级估算：把档位换算成一句话，供界面/提示 */
export function describeEffort(subtask: Subtask): string {
  const tier = tierOf(subtask)
  const label = tier === 'light' ? '轻' : tier === 'heavy' ? '重' : '关键'
  return `${label}档（${effortForTier(tier)}）`
}

/** 任务书里告诉子代理"预期深度"，不暴露评分细节 */
export function effortBriefLine(subtask: Subtask): string {
  const tier = tierOf(subtask)
  if (tier === 'light') return '本任务为轻量任务：直接给出结论与证据，不要展开无关分析。'
  if (tier === 'heavy') return '本任务为常规任务：按验收逐条完成，必要时说明关键取舍。'
  return '本任务为关键任务：先把边界条件与取舍想清楚，再动手；证据要能复核。'
}

export const effortPolicyFor = (enabled: boolean, economy: boolean, smart = true): EffortPolicy => ({
  ...DEFAULT_EFFORT_POLICY,
  enabled,
  economy,
  smart,
})

export function effortLineForPlan(subtasks: readonly Subtask[]): string {
  const counts = { light: 0, heavy: 0, critical: 0 }
  for (const item of subtasks) counts[tierOf(item)] += 1
  return `难度分布：轻 ${counts.light} / 重 ${counts.heavy} / 关键 ${counts.critical}`
}

export const effortTokenEstimate = (subtask: Subtask): number => estimateSubtaskTokens(subtask)
export const effortTokensOf = estimatePlanTokens
export const effortOfTier = effortForTier
export { estimateTokens as estimateTextTokens }