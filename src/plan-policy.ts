/**
 * [3.5.1] 计划预算治理与质量档位策略（纯函数，零副作用，可单测）
 *
 * 本模块把 2026-11-30 会话 `session-274e5dab` 复盘出的四组规则固化成可编码、
 * 可测试、可开关的纯函数，供 runtime / step-budget / understanding 调用：
 *
 *  1. 预算分段（正常 → 收缩 → 仅补证 → 硬停）：80% / 100% / 120% 三段，
 *     另加「一次性 +10% 补证宽限」，防止闸门恰好落在「全 done 但验收未过」
 *     的 32.48 秒悬崖上（实测：status 判 3/3，33 秒后交付闸判 0/3）。
 *  2. 预算档位（S/M/L/XL）：把「一个数字」升级为「数字 + 默认质量档」，
 *     让上限决定「做到哪一档」，而不是决定「要不要造假」。
 *  3. 续跑短词纠偏：`重试 / 继续 / 照旧` 这类短词**不得**单独充当任务原文；
 *     上下文被压缩后若只剩它，必须回到上一份任务锚点，或要求用户补全。
 *  4. 质量档位（L1/L2/L3）与四条底线：预算只买「广度与深度」，不买
 *     「结论真假」——标的正确、口径唯一、证据可回溯、失败必须明说。
 *
 * 设计约束：任何开关关闭时行为必须回到 3.5.0（向后兼容）；任何判定都要给出
 * 可读原因串，方便直接进通知与结算证据。
 */

export const POLICY_VERSION = '3.5.1'

/** 单次模型调用的等效计费 token 经验单价（用于把上限换算成「还能跑几次」）。 */
export const DEFAULT_CALL_COST = 12_349

/* ------------------------------------------------------------------ *
 * 一、预算档位
 * ------------------------------------------------------------------ */

export type BudgetTier = 'S' | 'M' | 'L' | 'XL'
export type QualityTier = 'L1' | 'L2' | 'L3'

export interface BudgetTierSpec {
  /** 计划级等效计费 token 硬上限。 */
  cap: number
  label: string
  /** 该档位默认承诺的质量档。 */
  defaultQuality: QualityTier
  /** 换算调用次数（cap ÷ DEFAULT_CALL_COST，下界乐观值）。 */
  callEstimate: number
  purpose: string
}

export const BUDGET_TIERS: Record<BudgetTier, BudgetTierSpec> = {
  S: { cap: 1_200_000, label: '省', defaultQuality: 'L1', callEstimate: 97, purpose: '单点问答、单文件改写、只读核查' },
  M: { cap: 1_600_000, label: '标准', defaultQuality: 'L1', callEstimate: 130, purpose: '小型分析、单轮报告' },
  L: { cap: 2_100_000, label: '扩展', defaultQuality: 'L2', callEstimate: 170, purpose: '多子任务分析、需要一次纠偏' },
  XL: { cap: 2_700_000, label: '完美', defaultQuality: 'L3', callEstimate: 219, purpose: '需要对比/反证/门禁的交付' },
}

/** 质量档位 → 默认预算档位（L1 用 M，避免默认就把人卡死在 S 档）。 */
export function tierForQuality(tier: QualityTier): BudgetTier {
  if (tier === 'L3') return 'XL'
  if (tier === 'L2') return 'L'
  return 'M'
}

/** 由计划级硬上限反推最接近的档位；无上限返回 null。 */
export function resolveBudgetTier(weightedCap: number | null | undefined): BudgetTier | null {
  const cap = Number(weightedCap)
  if (!Number.isFinite(cap) || cap <= 0) return null
  let best: BudgetTier = 'S'
  let bestGap = Number.POSITIVE_INFINITY
  for (const key of Object.keys(BUDGET_TIERS) as BudgetTier[]) {
    const gap = Math.abs(BUDGET_TIERS[key].cap - cap)
    if (gap < bestGap) { best = key; bestGap = gap }
  }
  return best
}

/** 把某个上限换算成「大约还能跑多少次调用」，用于给用户可读的量级。 */
export function estimateCalls(cap: number | null | undefined): number | null {
  const n = Number(cap)
  if (!Number.isFinite(n) || n <= 0) return null
  return Math.floor(n / DEFAULT_CALL_COST)
}

/* ------------------------------------------------------------------ *
 * 二、预算三段阀值与一次性补证宽限
 * ------------------------------------------------------------------ */

export const PLAN_SHRINK_RATIO = 0.8
export const PLAN_EVIDENCE_RATIO = 1.0
export const PLAN_HARD_STOP_RATIO = 1.2
/** 一次性补证宽限：只允许 +10%，且只用一次。 */
export const EVIDENCE_EXTENSION_RATIO = 0.1

export type PlanUsageStage = 'normal' | 'shrink' | 'evidence-only' | 'hard-stop'

export interface PlanUsageClass {
  stage: PlanUsageStage
  ratio: number
  message: string
}

/**
 * 把「已用 / 上限」映射到四段，并给出该段允许做什么。
 * 上限为空（关闭预算）时永远是 normal。
 */
export function classifyPlanUsage(used: number, cap: number | null | undefined): PlanUsageClass {
  const u = Math.max(0, Number(used) || 0)
  const c = Number(cap)
  if (!Number.isFinite(c) || c <= 0) {
    return { stage: 'normal', ratio: 0, message: '未启用计划级预算上限。' }
  }
  const ratio = u / c
  if (ratio >= PLAN_HARD_STOP_RATIO) {
    return {
      stage: 'hard-stop',
      ratio,
      message: `已用 ${Math.round(ratio * 100)}% 上限（≥120%）：必须立即收尾，只允许落盘说明与「未完成 + 剩余项 + 已花费」，禁止再开新分析。`,
    }
  }
  if (ratio >= PLAN_EVIDENCE_RATIO) {
    return {
      stage: 'evidence-only',
      ratio,
      message: `已用 ${Math.round(ratio * 100)}% 上限（≥100%）：只允许补验收证据、统一口径、写未完成说明；禁止开新子任务、禁止把未过闸的产物交付。`,
    }
  }
  if (ratio >= PLAN_SHRINK_RATIO) {
    return {
      stage: 'shrink',
      ratio,
      message: `已用 ${Math.round(ratio * 100)}% 上限（≥80%）：进入收缩档——停止扩展分析（不开新对比、不加反证），只做主线收尾与底线校验。`,
    }
  }
  return { stage: 'normal', ratio, message: `已用 ${Math.round(ratio * 100)}% 上限，预算正常。` }
}

export interface EvidenceExtensionState {
  /** 是否已经用过一次性宽限。 */
  granted: boolean
  grantedAt?: number
  /** 申请时的基准上限，便于审计。 */
  baseCap?: number
}

export interface EvidenceExtensionResult {
  allowed: boolean
  effectiveCap: number
  state: EvidenceExtensionState
  message: string
}

/**
 * 一次性 +10% 补证宽限。
 *
 * 只在「已到/超过 100% 且尚未用过宽限」时放行；放行后把有效上限抬到
 * `cap × 1.1`，且**永久置 granted**——绝不循环申请（防止变相抬高上限）。
 */
export function requestEvidenceExtension(
  state: EvidenceExtensionState | undefined,
  used: number,
  cap: number | null | undefined,
  now: number = Date.now(),
): EvidenceExtensionResult {
  const c = Number(cap)
  const current = state ?? { granted: false }
  if (!Number.isFinite(c) || c <= 0) {
    return { allowed: false, effectiveCap: c, state: current, message: '未启用计划级预算上限，无需补证宽限。' }
  }
  if (current.granted) {
    return {
      allowed: false,
      effectiveCap: c,
      state: current,
      message: '补证宽限已用过一次，不再授予；请按「明说未完成」收尾。',
    }
  }
  const ratio = Math.max(0, Number(used) || 0) / c
  if (ratio < PLAN_EVIDENCE_RATIO) {
    return { allowed: false, effectiveCap: c, state: current, message: '尚未触及 100% 上限，无需补证宽限。' }
  }
  const effectiveCap = Math.floor(c * (1 + EVIDENCE_EXTENSION_RATIO))
  return {
    allowed: true,
    effectiveCap,
    state: { granted: true, grantedAt: now, baseCap: c },
    message: `已授予一次性补证宽限：有效上限 ${c.toLocaleString('en-US')} → ${effectiveCap.toLocaleString('en-US')}（仅用于补齐验收证据，不可用于开新分析）。`,
  }
}

/* ------------------------------------------------------------------ *
 * 三、续跑短词纠偏（Q01 治本）
 * ------------------------------------------------------------------ */

/** 单独出现时**不得**充当任务原文的短词（含英文）。 */
export const SHORT_CONTINUATION_WORDS = [
  '重试', '继续', '接着', '照旧', '再来', '重跑', '重来', '再试一次', '再试', '继续做', '往下做',
  'retry', 'continue', 'again', 'go on', 'resume',
]

const CONTINUATION_MAX_CHARS = 12

function normaliseForContinuation(text: string): string {
  return text
    .replace(/[\s\u3000]+/g, '')
    .replace(/[。，、！？；：,.!?;:~～"'"'（）()【】\[\]…·-]+/g, '')
    .toLowerCase()
}

/** 判断一段文本是否「只是续跑指令」：短、且命中短词表。 */
export function isContinuationOnly(text: unknown): boolean {
  if (typeof text !== 'string') return false
  const raw = text.trim()
  if (!raw || raw.length > CONTINUATION_MAX_CHARS) return false
  const normalised = normaliseForContinuation(raw)
  if (!normalised) return false
  return SHORT_CONTINUATION_WORDS.some((word) => normalised === normaliseForContinuation(word))
}

/** 默认开启；`DSH_WORKPLAN_CONTINUATION_GUARD=0|false|off` 可关闭。 */
export function continuationGuardEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const raw = String(env.DSH_WORKPLAN_CONTINUATION_GUARD ?? '').trim().toLowerCase()
  return !(raw === '0' || raw === 'false' || raw === 'off' || raw === 'no')
}

/**
 * 续跑短词守卫：
 *  - 命中短词且能拿到上一份任务原文 ⇒ 合并成「原任务 + 续跑指令」，放行；
 *  - 命中短词且拿不到上一份任务原文 ⇒ 拦截，要求用户补全任务（不猜标的）；
 *  - 不命中 ⇒ 原样放行。
 */
export function evaluateContinuationAnchor(
  taskText: unknown,
  previousAnchorText: unknown,
  env: Record<string, string | undefined> = process.env,
): { blocked: boolean; merged: string | null; message: string } {
  if (!continuationGuardEnabled(env)) {
    return { blocked: false, merged: null, message: '续跑短词守卫已关闭。' }
  }
  if (!isContinuationOnly(taskText)) {
    return { blocked: false, merged: null, message: '' }
  }
  const previous = typeof previousAnchorText === 'string' ? previousAnchorText.trim() : ''
  if (previous && !isContinuationOnly(previous)) {
    const merged = `${previous}\n\n【用户续跑指令】${String(taskText).trim()}`
    return { blocked: false, merged, message: '检测到续跑短词：已自动接续上一份任务原文，避免生成无标的空壳计划。' }
  }
  return {
    blocked: true,
    merged: null,
    message: '检测到只说了「续跑类短词」而原始任务已不可见（上下文可能被压缩）。为避免把短词当成整个任务、生成没有标的的空壳计划，本轮不自动分解：请把要做的任务（标的、范围、要交什么）补一句，我立刻开工。',
  }
}

/* ------------------------------------------------------------------ *
 * 四、质量档位（L1/L2/L3）与四条不可穿透底线
 * ------------------------------------------------------------------ */

export interface QualityEvidenceInput {
  /** 产物标的与任务标的是否一致（BL-1）。 */
  targetMatches?: boolean
  /** 同一子任务的 status 与交付闸 coverage 是否一致（BL-2）。 */
  coverageConsistent?: boolean
  /** 是否有可回溯证据（文件路径/行号/命令）而非空串（BL-3）。 */
  evidencePresent?: boolean
  /** 是否如实标注未完成（BL-4）。 */
  failureStated?: boolean
  /** 需求要点覆盖数 / 总数（L2）。 */
  requirementsCovered?: number
  requirementsTotal?: number
  /** 是否做过一次独立复核（L2）。 */
  independentReview?: boolean
  /** 是否有多角度交叉验证（L3）：对比矩阵/边界表/影响量化/门禁报告。 */
  crossValidation?: boolean
}

export const QUALITY_TIER_LABELS: Record<QualityTier, string> = {
  L1: '底线档（必须）',
  L2: '标准档（默认）',
  L3: '完美档（可选）',
}

/**
 * 评估当前证据能支撑到哪一档，并列出缺失项。
 *
 * 规则：L1 的四条底线任一缺失 ⇒ 判定为 `L0`（不合格），不允许用任何档位包装；
 * 这是「预算不能买结论真假」的硬编码实现。
 */
export function evaluateQualityTier(input: QualityEvidenceInput): {
  tier: QualityTier | 'L0'
  missing: string[]
  message: string
} {
  const missing: string[] = []
  if (input.targetMatches !== true) missing.push('BL-1 标的正确：产物标的与任务标的不一致或未核对')
  if (input.coverageConsistent !== true) missing.push('BL-2 口径唯一：status 与交付闸对同一子任务的验收结论不一致')
  if (input.evidencePresent !== true) missing.push('BL-3 证据可回溯：存在「自称通过但没有任何证据」的验收项')
  if (input.failureStated !== true) missing.push('BL-4 失败要明说：仍有剩余项却输出「已完成」')
  if (missing.length > 0) {
    return {
      tier: 'L0',
      missing,
      message: `未达底线档：${missing.join('；')}。此时只能如实报「未完成 + 剩余项 + 原因」，不得声称完成。`,
    }
  }

  const standardMissing: string[] = []
  const covered = Number(input.requirementsCovered)
  const total = Number(input.requirementsTotal)
  if (Number.isFinite(total) && total > 0 && !(covered >= total)) {
    standardMissing.push(`需求要点仅覆盖 ${Number.isFinite(covered) ? covered : 0}/${total}`)
  }
  if (input.independentReview !== true) standardMissing.push('尚无一次独立复核（脚本或他人复核）')
  if (standardMissing.length > 0) {
    return {
      tier: 'L1',
      missing: standardMissing,
      message: `已达底线档 L1；离标准档 L2 还缺：${standardMissing.join('；')}。`,
    }
  }

  if (input.crossValidation !== true) {
    return {
      tier: 'L2',
      missing: ['尚无多角度交叉验证（新旧对比 / 边界表 / 影响量化 / 门禁报告）'],
      message: '已达标准档 L2；离完美档 L3 还缺多角度交叉验证。',
    }
  }

  return { tier: 'L3', missing: [], message: '已达完美档 L3：底线、覆盖面、独立复核与交叉验证齐全。' }
}

/* ------------------------------------------------------------------ *
 * 五、锚点去重（减少重复注入，省 token）
 * ------------------------------------------------------------------ */

/** 同一会话内相同锚点只注入一次；`DSH_WORKPLAN_ANCHOR_DEDUP=0` 可关闭。 */
export function shouldSuppressDuplicateAnchor(
  previousSha: string | null | undefined,
  nextSha: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = String(env.DSH_WORKPLAN_ANCHOR_DEDUP ?? '').trim().toLowerCase()
  if (raw === '0' || raw === 'false' || raw === 'off' || raw === 'no') return false
  if (typeof previousSha !== 'string' || typeof nextSha !== 'string') return false
  if (!previousSha || !nextSha) return false
  return previousSha === nextSha
}

/* ------------------------------------------------------------------ *
 * 六、成本控制开关（逐条可关，默认开启）
 * ------------------------------------------------------------------ */

export const COST_CONTROL_FLAGS = {
  /** 续跑短词守卫：防止短词取代任务原文。 */
  continuationGuard: 'DSH_WORKPLAN_CONTINUATION_GUARD',
  /** 锚点去重：相同锚点不重复注入。 */
  anchorDedup: 'DSH_WORKPLAN_ANCHOR_DEDUP',
  /** 计划三段阀值提醒：80%/100%/120% 分级提示。 */
  planUsageStages: 'DSH_WORKPLAN_PLAN_USAGE_STAGES',
  /** 一次性补证宽限。 */
  evidenceExtension: 'DSH_WORKPLAN_EVIDENCE_EXTENSION',
  /** 质量档位门槛（L1/L2/L3）。 */
  qualityTiers: 'DSH_WORKPLAN_QUALITY_TIERS',
} as const

export type CostControlKey = keyof typeof COST_CONTROL_FLAGS

/** 解析全部开关：缺省 = 开启；显式 0/false/off/no = 关闭。 */
export function resolveCostControls(
  env: Record<string, string | undefined> = process.env,
): Record<CostControlKey, boolean> {
  const out = {} as Record<CostControlKey, boolean>
  for (const key of Object.keys(COST_CONTROL_FLAGS) as CostControlKey[]) {
    const raw = String(env[COST_CONTROL_FLAGS[key]] ?? '').trim().toLowerCase()
    out[key] = !(raw === '0' || raw === 'false' || raw === 'off' || raw === 'no')
  }
  return out
}

/* ------------------------------------------------------------------ *
 * 七、[3.5.3] 运行期实质质量评估器（接通 BL-1..BL-4 + L0..L3 + 空洞证据检测）
 * ------------------------------------------------------------------ */

const HOLLOW_EVIDENCE_RE = /^(?:ok|okay|pass|passed|done|yes|true|good|lgtm|verified|checked|通过|已通过|完成|已完成|已核验|已验证|核验通过|验证通过|没问题|无误|正常|符合|达标|满意|ok\.?|passed\.?)$/i
const CONCRETE_EVIDENCE_SIGNAL_RE = /(?:\/|\\|\.[a-z0-9]{1,6}\b|\d+|npm\s|node\s|pytest|tsc\b|vitest|jest|curl\b|http|pass=|exit\s*=?\s*0|行|条|页|字节|bytes?|ms\b|s\b|浏览器|browser|console|network|sha256|assert|测试)/i

/**
 * 判断一条验收证据是否属于「空洞自证盖章」（如仅写 "ok" / "通过" / "已完成" 而无任何可复核实证）。
 */
export function isHollowAcceptanceEvidence(evidence: unknown): boolean {
  if (typeof evidence !== 'string') return true
  const text = evidence.trim()
  if (!text) return true
  if (HOLLOW_EVIDENCE_RE.test(text)) return true
  if (text.length < 6 && !CONCRETE_EVIDENCE_SIGNAL_RE.test(text)) return true
  return false
}

/**
 * 从任务原文锚点提取高置信度具体标的（如 6 位证券/ETF 代码、显式文件路径、英文引号/书名号标的），
 * 用于 BL-1 标的对齐核查，防止「用户要分析 159667，成品却写成沪深 300」的严重跑题通过交付闸。
 */
export function extractAnchorTargetTokens(anchorText: unknown): string[] {
  if (typeof anchorText !== 'string') return []
  const text = anchorText.trim()
  if (!text) return []
  const found = new Set<string>()
  // 1) 6 位数字代码（A 股/ETF/基金代码，排除明显年份如 202612）
  for (const m of text.matchAll(/(?<![\d.])(\d{6})(?![\d.])/g)) {
    const code = m[1]!
    if (!/^20[123]\d[01]\d$/.test(code)) found.add(code)
  }
  // 2) 显式仓库相对路径（含斜杠与扩展名）
  for (const m of text.matchAll(/\b((?:[\w.-]+\/)+[\w.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|json|ya?ml|md|sql|sh|css|html|csv))\b/gi)) {
    found.add(m[1]!.toLowerCase())
  }
  return [...found].slice(0, 8)
}

export interface PlanQualityAssessment {
  tier: QualityTier | 'L0'
  missing: string[]
  message: string
  targetTokens: string[]
  missingTargetTokens: string[]
  hollowEvidenceRows: string[]
  invalidArtifactRows: string[]
  independentReviewDetected: boolean
  crossValidationDetected: boolean
}

const INDEPENDENT_REVIEW_RE = /(?:npm\s+(?:test|run)|node\s+--test|pytest|vitest|jest|tsc\b|eslint|cargo\s+test|go\s+test|verify|复核|回归|独立验证|真实浏览器|playwright|puppeteer|devtools|all\s+passed|pass=\d+)/i
const CROSS_VALIDATION_RE = /(?:交叉验证|双口径|多角度|对比矩阵|边界表|反证|一致性核对|cross[- ]?check|benchmark)/i

/**
 * [3.5.3] 基于真实计划、状态行与交付就绪结果评估 BL-1..BL-4 与 L0/L1/L2/L3 质量档位。
 */
export function assessPlanQuality(
  plan: any,
  statuses: readonly any[],
  readiness: { ready: boolean; remaining?: string[]; blockers?: string[] } | null | undefined,
): PlanQualityAssessment {
  const live = (Array.isArray(statuses) ? statuses : []).filter((s) => s && s.closure !== 'replanned')
  const doneRows = live.filter((s) => s.status === 'done')
  const allDone = live.length > 0 && doneRows.length === live.length
  const anchorText = String(plan?.taskAnchor?.text ?? plan?.taskUnderstanding?.originalRequest ?? '')
  const targetTokens = extractAnchorTargetTokens(anchorText)

  // 汇总全部已交付文本（摘要 + 验收证据 + 产物路径 + 部门汇总 + 子任务标题/目标）用于 BL-1 标的核对
  const deliveredCorpus = doneRows.map((row) => {
    const parts: string[] = [
      String(row.title ?? ''),
      String(row.summary ?? ''),
      ...(Array.isArray(row.acceptance) ? row.acceptance.map((a: any) => `${String(a?.criterion ?? '')} ${String(a?.evidence ?? '')}`) : []),
      ...(Array.isArray(row.artifacts) ? row.artifacts.map((a: any) => String(a?.ref ?? '')) : []),
      ...(Array.isArray(row.departmentSummary?.keyResults) ? row.departmentSummary.keyResults : []),
      ...(Array.isArray(row.departmentSummary?.keyInfo) ? row.departmentSummary.keyInfo : []),
      ...(Array.isArray(row.report?.keyResults) ? row.report.keyResults : []),
    ]
    return parts.join(' ')
  }).join('\n').toLowerCase()

  const missingTargetTokens = doneRows.length > 0 && targetTokens.length > 0
    ? targetTokens.filter((token) => {
        const lower = token.toLowerCase()
        const base = lower.includes('/') ? lower.split('/').pop() ?? lower : lower
        return !deliveredCorpus.includes(lower) && !deliveredCorpus.includes(base)
      })
    : []

  const hollowEvidenceRows: string[] = []
  const invalidArtifactRows: string[] = []
  let totalCriteria = 0
  let coveredCriteria = 0
  let independentReviewDetected = false
  let crossValidationDetected = false

  for (const row of doneRows) {
    const sid = String(row.subtaskId ?? '?')
    const acc = Array.isArray(row.acceptance) ? row.acceptance : []
    totalCriteria += acc.length
    for (const entry of acc) {
      if (entry?.result === 'pass') coveredCriteria += 1
      if (entry?.result === 'pass' && isHollowAcceptanceEvidence(entry?.evidence)) {
        if (!hollowEvidenceRows.includes(sid)) hollowEvidenceRows.push(sid)
      }
      const ev = String(entry?.evidence ?? '')
      if (INDEPENDENT_REVIEW_RE.test(ev)) independentReviewDetected = true
      if (CROSS_VALIDATION_RE.test(ev)) crossValidationDetected = true
    }
    const arts = Array.isArray(row.artifacts) ? row.artifacts : []
    for (const art of arts) {
      if (art?.valid === false || art?.exists === false) {
        if (!invalidArtifactRows.includes(sid)) invalidArtifactRows.push(sid)
      }
    }
  }
  if (INDEPENDENT_REVIEW_RE.test(deliveredCorpus)) independentReviewDetected = true
  if (CROSS_VALIDATION_RE.test(deliveredCorpus)) crossValidationDetected = true

  const targetMatches = targetTokens.length === 0 || missingTargetTokens.length === 0
  const coverageConsistent = readiness ? (allDone ? readiness.ready === true : true) : allDone
  const evidencePresent = doneRows.length > 0 && hollowEvidenceRows.length === 0 && invalidArtifactRows.length === 0
  const failureStated = allDone ? (readiness ? readiness.ready === true : true) : true

  const evaluated = evaluateQualityTier({
    targetMatches,
    coverageConsistent,
    evidencePresent,
    failureStated,
    requirementsCovered: coveredCriteria,
    requirementsTotal: totalCriteria,
    independentReview: independentReviewDetected,
    crossValidation: crossValidationDetected,
  })
  return {
    ...evaluated,
    targetTokens,
    missingTargetTokens,
    hollowEvidenceRows,
    invalidArtifactRows,
    independentReviewDetected,
    crossValidationDetected,
  }
}
