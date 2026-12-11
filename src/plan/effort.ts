// 难度分级与推理等级（兼容层源码重写：期望值选档 + 起跑档，数值与文案保持不变）。
//
// 链路：双维度（复杂度 + 风险下限）→ 两票 + 风险下限得共识档 → 期望值选档 → 起跑档。
// 期望值：成功率看"选档与共识档的差距"，先验与历史按样本量混合；花费按档位/工作量/只读估算。
// 预算只决定"跑不跑"，绝不改档；唯一降档是用户显式省钱模式（critical 不降）。
//
// 起跑档的含义是"第一次派活先用哪一档"：
//   - 从风险下限往上找，成功率 ≥ 0.85 的最低档就是起跑档；
//   - 永远不高于计划档（计划档是这次计划的上限，起跑档只会更省，不会更贵）；
//   - 风险下限绝不被打破：低风险任务才可能从轻档起跑；
//   - 找不到就把计划档原样交回，绝不猜、也绝不为了省 token 去赌。
//
// 判定顺序：规则票（complexityScore/tierFromScore）→ 风险下限 → 共识档 → 期望值；
// 保序是为了可复现：同样的输入永远得到同样的档位与理由。

import type { Failure } from '../core/errors.js'
import { failure } from '../core/errors.js'
import { ok } from '../core/result.js'
import type { Result } from '../core/result.js'
import { clampText, oneLine, safeJsonParse } from '../core/text.js'
import type { EffortSource, EffortTier, QualityMode, Subtask } from '../core/types.js'

/** 宿主真正接受的推理等级：只有三档，档位映射后必须落在这里 */
export type ReasoningEffort = 'low' | 'high' | 'max'

export interface EffortPolicy {
  enabled: boolean
  economy: boolean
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

/** 模型/人工给出的难度建议（拆解同一次调用产出） */
export interface EffortHint {
  tier?: EffortTier
  confidence?: number
}

/** 历史成功率账本：键是 `任务类型|档位差距`，只记成功/失败次数 */
export interface EffortStats {
  schemaVersion: 1
  buckets: Record<string, { success: number; fail: number }>
  updatedAt: number
}

export interface EvDecision {
  tier: EffortTier
  probability: number
  cost: number
  shortfall: boolean
  reason: string
  source: EffortSource
}

/** 档位从低到高；数组下标就是"档位序号"，所有比较都走 tierIndex */
export const TIERS: readonly EffortTier[] = ['light', 'heavy', 'critical']
export const QUALITY_TARGETS: Record<QualityMode, number> = { quality: 0.95, balanced: 0.9, economy: 0.8 }
/** 先验强度：相当于"历史里已经有 20 次样本"，样本少时以先验为主 */
export const PRIOR_STRENGTH = 20
/** 历史桶上限：超过就按插入顺序删最旧的，防止统计文件无限膨胀 */
export const MAX_BUCKETS = 5_000

/**
 * 起跑档的最低把握：低于这条线就宁可按计划档跑。
 * 0.85 低于 balanced 质量目标（0.90）是有意的——起跑档只是"第一次尝试"，
 * 失败还有失败分型与升档兜底；但绝不允许为了省钱把把握压到 0.85 以下去赌。
 */
export const START_TIER_MIN_PROBABILITY = 0.85

/* ───────────── 一、常量表 ───────────── */

/** 档位差距 → 先验成功率；key 是 -2..2 的整数（用对象键存，和其它表保持同一形状） */
const PRIORS: Record<number, number> = { [-2]: 0.45, [-1]: 0.72, [0]: 0.9, [1]: 0.95, [2]: 0.97 }
/** 每档的基础 token 花费 */
const COST_BASE: Record<EffortTier, number> = { light: 1_500, heavy: 3_500, critical: 7_000 }
/** 工作量系数 */
const WORKLOAD_FACTOR: Record<Subtask['workload'], number> = { small: 0.8, medium: 1, large: 1.3 }
/** 任务类型的复杂度起点分 */
const KIND_POINTS: Record<Subtask['kind'], number> = { code: 25, data: 15, analysis: 15, doc: 10, mixed: 15 }

/** 需要外部资料的信号 */
const EXTERNAL = /采集|抓取|下载|检索|搜索|行情|数据源|外部|联网|实时|新闻|财报|公告/
/** 硬指标信号：出现数字或"必须/至少/格式"等强约束 */
const STRICT = /\d|必须|不得|不超过|至少|格式|字数|条数|口径/
/** 高风险信号：不可逆、动钱、对外交付 */
const CRITICAL_RISK = /删除|删掉|覆盖|清空|rm\s|drop\s|truncate|不可逆|转账|买入|卖出|投资建议|对外发布|最终交付|交付给用户/
/** 写操作信号：会改文件就是重档起步 */
const WRITE_RISK = /写入|保存|修改|更新|生成文件|落盘|创建文件/

export const tierIndex = (tier: EffortTier): number => TIERS.indexOf(tier)

/** 档位差距夹到 [-2, 2]：先验表与历史桶都只覆盖这个范围 */
const clampGap = (gap: number): number => Math.max(-2, Math.min(2, gap))

/* ───────────── 二、基础取值 ───────────── */

/** 子任务已定档则用它，否则默认 heavy（旧数据/测试构造可能没有档位） */
export function tierOf(subtask: Subtask): EffortTier {
  return subtask.effortTier ?? 'heavy'
}

export function qualityTarget(mode: QualityMode | undefined): number {
  return QUALITY_TARGETS[mode ?? 'balanced']
}

/** 0..1 的把握写成百分数文案（NaN/越界也不会写出奇怪的数） */
function pct(value: number): string {
  return `${Math.round(Math.max(0, Math.min(1, value)) * 100)}%`
}

/* ───────────── 三、风险下限 ───────────── */

/** 产物是否指向文件：有目录分隔符或有扩展名 */
function isFileLike(ref: string): boolean {
  return /[\\/]/.test(ref) || /\.[a-z0-9]{1,8}$/i.test(ref)
}

/** 风险下限：只读→light；会写/改/删文件或写代码→heavy；资金/不可逆/对外交付→critical */
export function riskFloorOf(subtask: Subtask): EffortTier {
  const text = `${subtask.title} ${subtask.goal} ${subtask.deliverable} ${subtask.inputs.join(' ')}`
  if (CRITICAL_RISK.test(text)) return 'critical'
  const fileDeliverable = isFileLike(subtask.deliverable)
  if (!subtask.readOnly || subtask.kind === 'code' || fileDeliverable || WRITE_RISK.test(text)) return 'heavy'
  return 'light'
}

/* ───────────── 四、复杂度（规则票） ───────────── */

/**
 * 复杂度打分：只回答"需要多聪明"，不掺风险。
 * 每一项都写出可读信号，界面与理由文案直接引用前三条。
 */
export function complexityScore(subtask: Subtask): { score: number; signals: string[] } {
  const signals: string[] = []
  let score = KIND_POINTS[subtask.kind] ?? 15
  signals.push(`${subtask.kind} 类任务 +${KIND_POINTS[subtask.kind] ?? 15}`)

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
  if (EXTERNAL.test(`${subtask.title} ${subtask.goal} ${subtask.inputs.join(' ')}`)) {
    score += 10
    signals.push('需要外部资料 +10')
  }
  if (subtask.goal.length > 800) {
    score += 5
    signals.push('目标描述较长 +5')
  }
  if (isFileLike(subtask.deliverable)) {
    score += 5
    signals.push('产物是文件 +5')
  }
  return { score: Math.max(0, Math.min(100, score)), signals }
}

/** 分数 → 档位：阈值来自策略，默认 30/60 */
export function tierFromScore(score: number, policy: EffortPolicy = DEFAULT_EFFORT_POLICY): EffortTier {
  if (score >= policy.thresholds.critical) return 'critical'
  if (score >= policy.thresholds.heavy) return 'heavy'
  return 'light'
}

/* ───────────── 五、共识档：两票 + 风险下限 ───────────── */

/**
 * 两票 + 风险下限：不一致向上取整；模型票缺失/非法弃权。
 * 三票里取最高档：宁可贵一点，也不让高风险活按轻档跑。
 */
export function consensusTier(
  subtask: Subtask,
  hint?: { tier?: EffortTier; confidence?: number } | null,
  policy: EffortPolicy = DEFAULT_EFFORT_POLICY,
): { tier: EffortTier; votes: string; score: number; riskFloor: EffortTier } {
  const { score } = complexityScore(subtask)
  const rule = tierFromScore(score, policy)
  const model = hint && (hint.tier === 'light' || hint.tier === 'heavy' || hint.tier === 'critical') ? hint.tier : null
  const riskFloor = riskFloorOf(subtask)
  // 三票取最高：规则票、模型票（缺省视为最低档）、风险下限
  const highestIndex = Math.max(tierIndex(rule), model ? tierIndex(model) : 0, tierIndex(riskFloor))
  const tier = TIERS[highestIndex] ?? 'heavy'
  const votes = `规则 ${rule}${model ? ` / 模型 ${model}` : ''} / 风险下限 ${riskFloor}`
  return { tier, votes, score, riskFloor }
}

/* ───────────── 六、成功率与花费 ───────────── */

/** 成功率：先验与历史按 n/(n+20) 混合 */
export function successProbability(kind: Subtask['kind'], gap: number, stats: EffortStats): number {
  const g = clampGap(gap)
  const prior = PRIORS[g] ?? 0.9
  const bucket = stats.buckets[`${kind}|${g}`]
  if (!bucket) return prior
  const n = bucket.success + bucket.fail
  if (n <= 0) return prior
  const empirical = bucket.success / n
  const weight = n / (n + PRIOR_STRENGTH)
  return weight * empirical + (1 - weight) * prior
}

/** 估算花费：档位基础值 × 工作量系数 × 只读折扣 + 固定开销，再取整到 100 */
export function estimateCost(subtask: Subtask, tier: EffortTier): number {
  const workload = WORKLOAD_FACTOR[subtask.workload] ?? 1
  const readOnly = subtask.readOnly ? 0.7 : 1
  return Math.round(((COST_BASE[tier] ?? 3_500) * workload * readOnly + 600) / 100) * 100
}

export function estimateSubtaskTokens(subtask: Subtask, _policy: EffortPolicy = DEFAULT_EFFORT_POLICY): number {
  return estimateCost(subtask, tierOf(subtask))
}

export function estimatePlanTokens(subtasks: readonly Subtask[], policy: EffortPolicy = DEFAULT_EFFORT_POLICY): number {
  return subtasks.reduce((sum, item) => sum + estimateSubtaskTokens(item, policy), 0)
}

/* ───────────── 七、期望值选档 ───────────── */

export interface EvInput {
  subtask: Subtask
  consensus: EffortTier
  qualityMode?: QualityMode
  stats: EffortStats
  economy?: boolean
  uniform?: boolean
}

interface TierCandidate {
  tier: EffortTier
  gap: number
  probability: number
  cost: number
}

/** 对照模式：统一最高档、成功率记 1（不参与可行性判断） */
function uniformDecision(subtask: Subtask): EvDecision {
  return {
    tier: 'critical',
    probability: 1,
    cost: estimateCost(subtask, 'critical'),
    shortfall: false,
    reason: '对照模式：统一最高档',
    source: 'manual',
  }
}

/** 省钱模式：从共识档降一档（关键档不降），是否达到目标只记录不阻断 */
function economyDecision(input: EvInput, q: number, floor: EffortTier, consensusIndex: number): EvDecision {
  const targetIndex = input.consensus === 'critical' ? tierIndex('critical') : Math.max(tierIndex(floor), consensusIndex - 1)
  const tier = TIERS[targetIndex] ?? 'heavy'
  const probability = successProbability(input.subtask.kind, targetIndex - consensusIndex, input.stats)
  return {
    tier,
    probability,
    cost: estimateCost(input.subtask, tier),
    shortfall: probability < q,
    reason: `省钱模式：从共识档降一档（关键档不降），把握 ${pct(probability)}`,
    source: 'economy',
  }
}

/** 候选表：只列不低于风险下限的档位 */
function tierCandidates(input: EvInput, floor: EffortTier, consensusIndex: number): TierCandidate[] {
  return TIERS.slice(tierIndex(floor)).map((tier) => {
    const index = tierIndex(tier)
    return {
      tier,
      gap: index - consensusIndex,
      probability: successProbability(input.subtask.kind, index - consensusIndex, input.stats),
      cost: estimateCost(input.subtask, tier),
    }
  })
}

/** 同花费取低档：低档更便宜时也不改变"最低花费"这条主规则 */
function cheaper(candidate: TierCandidate, best: TierCandidate): boolean {
  return candidate.cost < best.cost || (candidate.cost === best.cost && tierIndex(candidate.tier) < tierIndex(best.tier))
}

/**
 * 期望值选档：候选 ≥ 风险下限；可行 = 成功率 ≥ 质量目标；选花费最低；无可行选最高档并标 shortfall。
 * 这是"选档"的唯一入口；预算不在这里改档。
 */
export function chooseTierByExpectedValue(input: EvInput): EvDecision {
  const q = qualityTarget(input.qualityMode)
  const floor = riskFloorOf(input.subtask)
  const consensusIndex = tierIndex(input.consensus)

  if (input.uniform) return uniformDecision(input.subtask)
  if (input.economy) return economyDecision(input, q, floor, consensusIndex)

  const table = tierCandidates(input, floor, consensusIndex)
  const feasible = table.filter((row) => row.probability >= q)

  if (feasible.length === 0) {
    const best = table[table.length - 1]
    if (!best) {
      return {
        tier: 'critical',
        probability: 0.9,
        cost: estimateCost(input.subtask, 'critical'),
        shortfall: true,
        reason: '没有可选档位，选关键档',
        source: 'manual',
      }
    }
    return {
      tier: best.tier,
      probability: best.probability,
      cost: best.cost,
      shortfall: true,
      reason: `所有档位把握都低于目标 ${pct(q)}，选最高档 ${best.tier}（把握 ${pct(best.probability)}）`,
      source: 'manual',
    }
  }

  const pick = feasible.reduce((best, row) => (cheaper(row, best) ? row : best))
  return {
    tier: pick.tier,
    probability: pick.probability,
    cost: pick.cost,
    shortfall: false,
    reason: `把握 ${pct(pick.probability)} ≥ 目标 ${pct(q)}，且花费最低（${pick.cost} tokens）`,
    source: 'rule',
  }
}

/* ───────────── 八、起跑档 ───────────── */

/**
 * 起跑档：第一次派活用哪一档。
 *
 * 规则：
 *   1) 候选只从风险下限开始，往上一路到计划档为止（风险下限绝不打破）；
 *   2) 从最低候选往上找第一个"成功率 ≥ 0.85"的档位，它就是起跑档；
 *   3) 一个都找不到 → 原样返回计划档（不猜、不赌）；
 *   4) 自适应被全局关闭（policy.enabled=false）→ 原样返回计划档（关闭自适应就该照计划跑）。
 *
 * 成功率用的是**相对计划档的差距**：起跑档只会低于或等于计划档，所以差距 ≤ 0；
 * 空历史下差距 0 的先验是 0.90 ≥ 0.85，因此"没有历史 → 起跑档 = 计划档"，
 * 只有历史反复证明"低一档也够用"时才会提前降档。
 *
 * 注意：对照模式（uniform）在调用方决定，函数本身不认识 uniform；
 * 调用方必须在 uniform 下直接使用计划档（critical），否则 A/B 对照会退化成自适应。
 */
export function startTierFor(subtask: Subtask, policy: EffortPolicy, stats: EffortStats, planned: EffortTier): EffortTier {
  const target: EffortTier = TIERS[tierIndex(planned)] ?? 'heavy'
  if (!policy.enabled) return target

  const plannedIndex = tierIndex(target)
  if (plannedIndex < 0) return 'heavy'

  // 风险下限高于计划档（计划档被人工压过）：候选区间为空，按契约"找不到就用计划档"
  const floorIndex = tierIndex(riskFloorOf(subtask))
  if (floorIndex > plannedIndex) return target

  for (let index = Math.max(0, floorIndex); index <= plannedIndex; index += 1) {
    const tier = TIERS[index]
    if (!tier) continue
    const probability = successProbability(subtask.kind, index - plannedIndex, stats)
    if (probability >= START_TIER_MIN_PROBABILITY) return tier
  }
  return target
}

/* ───────────── 九、历史统计读档/记账 ───────────── */

export function emptyEffortStats(): EffortStats {
  return { schemaVersion: 1, buckets: {}, updatedAt: Date.now() }
}

/** 读档容错：只认 success/fail 非负整数；坏条目丢弃，不阻断 */
export function normalizeEffortStats(raw: unknown): EffortStats {
  const empty = emptyEffortStats()
  if (!raw || typeof raw !== 'object') return empty
  const record = raw as { buckets?: unknown; updatedAt?: unknown }
  if (!record.buckets || typeof record.buckets !== 'object') return empty

  const buckets: EffortStats['buckets'] = {}
  for (const [key, value] of Object.entries(record.buckets as Record<string, unknown>)) {
    if (!value || typeof value !== 'object') continue
    const item = value as { success?: unknown; fail?: unknown }
    const success = Number(item.success)
    const fail = Number(item.fail)
    if (!Number.isFinite(success) || !Number.isFinite(fail) || success < 0 || fail < 0) continue
    buckets[key.slice(0, 80)] = { success: Math.floor(success), fail: Math.floor(fail) }
  }

  const updatedAt =
    typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt) ? record.updatedAt : Date.now()
  return { schemaVersion: 1, buckets, updatedAt }
}

/** 记账：成功/失败按 (任务类型, 差距) 累加；只影响未来计划 */
export function recordOutcome(
  stats: EffortStats,
  kind: Subtask['kind'],
  consensus: EffortTier,
  usedTier: EffortTier,
  success: boolean,
): EffortStats {
  const gap = clampGap(tierIndex(usedTier) - tierIndex(consensus))
  const key = `${kind}|${gap}`
  const buckets = { ...stats.buckets }
  const bucket = buckets[key] ?? { success: 0, fail: 0 }
  buckets[key] = success
    ? { success: bucket.success + 1, fail: bucket.fail }
    : { success: bucket.success, fail: bucket.fail + 1 }

  const keys = Object.keys(buckets)
  if (keys.length > MAX_BUCKETS) {
    for (const old of keys.slice(0, keys.length - MAX_BUCKETS)) delete buckets[old]
  }
  return { schemaVersion: 1, buckets, updatedAt: Date.now() }
}

/* ───────────── 十、档位 → 推理等级 ───────────── */

export function effortForTier(tier: EffortTier, policy: EffortPolicy = DEFAULT_EFFORT_POLICY): ReasoningEffort {
  return policy.map[tier] ?? (tier === 'critical' ? 'max' : tier === 'heavy' ? 'high' : 'low')
}

export function escalateTier(tier: EffortTier): EffortTier | null {
  if (tier === 'light') return 'heavy'
  if (tier === 'heavy') return 'critical'
  return null
}

/** 是否落在阈值附近 ±5：这种边界任务值得问一次模型 */
export function isBorderline(score: number, policy: EffortPolicy = DEFAULT_EFFORT_POLICY): boolean {
  const { heavy, critical } = policy.thresholds
  return (score >= heavy - 5 && score <= heavy + 5) || (score >= critical - 5 && score <= critical + 5)
}

/** 兼容旧调用：纯规则定档（不带期望值/风险下限） */
export function decideEffort(
  subtask: Subtask,
  policy: EffortPolicy = DEFAULT_EFFORT_POLICY,
  hint: { tier?: EffortTier; source?: EffortSource; reason?: string } = {},
): EffortDecision {
  const { score, signals } = complexityScore(subtask)
  if (!policy.enabled) return { tier: 'critical', effort: 'max', score, reason: '自适应已关闭：统一最高档', source: 'manual' }

  const hinted = hint.tier
  let tier: EffortTier = hinted ?? tierFromScore(score, policy)
  let source: EffortSource = hinted ? (hint.source ?? 'manual') : 'rule'
  let reason = hinted && hint.reason ? hint.reason : `${signals.slice(0, 3).join('；')}（得分 ${score}）`
  if (policy.economy && tier !== 'critical') {
    tier = 'light'
    source = 'economy'
    reason = `${reason}；省钱模式降一档`
  }
  return { tier, effort: effortForTier(tier, policy), score, reason, source }
}

/* ───────────── 十一、边界任务批量问模型 ───────────── */

export interface RefineDeps {
  callModel: (prompt: string) => Promise<Result<string, Failure>>
  policy?: EffortPolicy
}

export const REFINE_INSTRUCTION = [
  '你是任务难度分级器。只输出一个 JSON：',
  '{"decisions":[{"id":"T1","tier":"light|heavy|critical","reason":"不超过20字"}]}',
  'tier 含义：light=读取/整理/简单改写；heavy=多步分析/写文档/改代码；critical=高风险/强约束/需要权衡。',
  '只给下面列出的 id 定档，不要新增或遗漏。',
].join('\n')

/** 兼容旧路径：拆解没给建议且任务边界时，批量问一次模型（失败保持规则档） */
export async function refineEfforts(subtasks: Subtask[], deps: RefineDeps): Promise<{ refined: number; error: Failure | null }> {
  const policy = deps.policy ?? DEFAULT_EFFORT_POLICY
  if (!policy.enabled || !policy.smart) return { refined: 0, error: null }

  const borderline = subtasks.filter((item) => isBorderline(complexityScore(item).score, policy))
  if (borderline.length === 0) return { refined: 0, error: null }

  const listing = borderline
    .map(
      (item) =>
        `- id:${item.id} | 类型:${item.kind} | 工作量:${item.workload} | 验收:${item.acceptance.length}条 | 标题:${clampText(oneLine(item.title, 60), 60)}`,
    )
    .join('\n')

  let answer: Result<string, Failure>
  try {
    answer = await deps.callModel(`${REFINE_INSTRUCTION}\n\n任务列表：\n${listing}`)
  } catch {
    return { refined: 0, error: failure('MODEL_UNAVAILABLE', '边界定档调用异常，保持规则档') }
  }
  if (!answer.ok) return { refined: 0, error: answer.error }

  const parsed = safeJsonParse<{ decisions?: Array<{ id?: unknown; tier?: unknown; reason?: unknown }> }>(answer.value)
  const decisions = Array.isArray(parsed?.decisions) ? parsed.decisions : []
  if (decisions.length === 0) {
    return { refined: 0, error: failure('MODEL_BAD_OUTPUT', '边界定档没有返回可用结果，保持规则档') }
  }

  let refined = 0
  for (const decision of decisions) {
    const id = typeof decision.id === 'string' ? decision.id : ''
    const tier = decision.tier
    if (!id || (tier !== 'light' && tier !== 'heavy' && tier !== 'critical')) continue
    const target = subtasks.find((item) => item.id === id)
    if (!target) continue
    target.effortHint = { tier, confidence: 0.6 }
    refined += 1
  }
  return refined > 0
    ? { refined, error: null }
    : { refined: 0, error: failure('MODEL_BAD_OUTPUT', '边界定档结果无法匹配子任务，保持规则档') }
}

/* ───────────── 十二、展示 ───────────── */

export function describeEffort(subtask: Subtask): string {
  const tier = tierOf(subtask)
  const label = tier === 'light' ? '轻' : tier === 'heavy' ? '重' : '关键'
  return `${label}档（${effortForTier(tier)}）`
}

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

/** 兼容别名：旧调用方可能按这几个名字导入 */
export const effortTokenEstimate = estimateSubtaskTokens
export const effortTokensOf = estimatePlanTokens
export const effortOfTier = effortForTier
export { ok as effortOk }
