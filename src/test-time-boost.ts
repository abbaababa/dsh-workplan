/**
 * [3.5.4] 弱模型测试时增智与推理缩放核心引擎（零循环依赖纯函数核）。
 *
 * 将「让弱模型变聪明」四条研究路线中真正适合且能在 DSH 插件层面零权重改动落地的机制
 * 收敛到本模块，同时死守静态 KV 前缀不变性（0 额外开销于首轮一次过的健康任务）：
 *  1. Route 1 + Inference Scaling Laws（arXiv:2408.03314 / arXiv:2502.12118）：
 *     - 校验器耦合的自适应测试时升档（escalateEffortOnVerifierFailure）：
 *       仅在确定性校验器实际拦截失败后才逐级 +1 升档，绝不盲目堆算力；
 *     - 程序化计划可验证性打分 + KV 缓存有界 Best-of-N（scorePlanVerifiability /
 *       shouldTriggerBestOfNPlanning / selectBetterPlanCandidate）：单调择优不倒退。
 *  2. Route 2（能力失配校准 + On-Policy 轨迹纠偏）：
 *     - 模型能力档位检测（classifyModelCapacityTier）：识别 1B–14B/mini/flash/lite/haiku
 *       等轻量模型或 DSH_WORKPLAN_WEAK_MODEL=1，自适应加强原子化拆解与步骤引导；
 *     - On-Policy 轨迹定向纠偏（buildOnPolicyCorrectionDirective /
 *       buildOnPolicyVerifierRetrospective）：学生写错哪一槽就地精准指错自修，并在修通后
 *       蒸馏成可复用的检验教训。
 *  3. Route 3（T1 工具辅助自检 + RAT 读验交替微协议）：
 *     - 提取可机检文件/命令探针（extractVerifiableProbes），在动态尾部按需注入极短 RAT
 *       读-思-验微脚手架（renderTestTimeExecutionTail），强模型健康首跑 0 字节开销。
 *  4. Route 4（插件级会话内测试时自适配 / In-Context TTRL）：
 *     - SessionAdaptationState：同一计划运行期实时统计被校验器拦下的高频失误类型，
 *       零权重更新、零跨项目污染地动态微调后续子任务的防踩坑护栏尾注。
 *
 * 设计红线：除 caps.ts 与 causal-order-macot.ts 的类型外，绝不 import plan.ts / runtime.ts / llm-rules.ts。
 */

import {
  bestOfNPlanningMode,
  testTimeBoostEnabled,
  verifierEffortEscalationEnabled,
  type CostProfile,
} from './caps.js'
import type { CausalOrderAnalysis } from './causal-order-macot.js'
import { isOpenRouterFreeWeakCandidate } from './openrouter-free.js'

export type ModelCapacityTier = 'weak' | 'standard' | 'unknown'

const SMALL_PARAM_RE = /(?:^|[-_/:.])(?:0\.5|1|1\.2|1\.5|1\.7|2|2\.5|3|3\.5|4|6|7|8|9|11|12|14)b(?:$|[-_/:.])/i
const LIGHTWEIGHT_TIER_RE = /(?:^|[-_/:.])(?:mini|nano|tiny|lite|small|flash|haiku|instant|air|phi-?[34]-mini)(?:$|[-_/:.])/i

/**
 * 识别模型能力层级：
 *  - `weak`：参数量 <=14B（如 1b/3b/7b/8b/14b）或 lightweight 档（mini/flash/haiku/nano/lite）；
 *  - `standard`：常规主力推理/通用模型（如 deepseek-chat/qwen3-max/gpt-4o/70b）；
 *  - `unknown`：未传入模型名。
 * 支持 `DSH_WORKPLAN_WEAK_MODEL=1|0` 显式覆盖。
 */
export function classifyModelCapacityTier(
  modelId?: string | null,
  envOverride?: string | null,
): ModelCapacityTier {
  const overrideRaw = String(envOverride ?? process.env.DSH_WORKPLAN_WEAK_MODEL ?? '').trim().toLowerCase()
  if (overrideRaw === '1' || overrideRaw === 'true' || overrideRaw === 'on' || overrideRaw === 'yes') {
    return 'weak'
  }
  if (overrideRaw === '0' || overrideRaw === 'false' || overrideRaw === 'off' || overrideRaw === 'no') {
    return 'standard'
  }
  const id = typeof modelId === 'string' ? modelId.trim() : ''
  if (!id) return 'unknown'
  if (SMALL_PARAM_RE.test(id) || LIGHTWEIGHT_TIER_RE.test(id) || isOpenRouterFreeWeakCandidate(id)) {
    return 'weak'
  }
  return 'standard'
}

export const PLANNER_VERIFIER_FAILURE_CODES = new Set([
  'INVALID_PLAN',
  'CONTEXT_GUARD',
  'INVALID_JSON',
])

export const SUBTASK_VERIFIER_FAILURE_CODES = new Set([
  'EVIDENCE_UNPARSABLE',
  'EVIDENCE_MISSING',
  'EVIDENCE_INCOMPLETE',
  'ARTIFACT_INVALID',
])

const CANONICAL_EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'] as const

/**
 * 校验器耦合的自适应测试时升档（Inference Scaling Allocation）。
 * 仅在确定性校验器实际拒绝上一轮产出时，沿着该模型家族允许的推理等级梯逐级 +1 升档；
 * 传输超时、用户锁档、环境变量锁档、ultra-lean 或已达顶档时绝不乱升档。
 */
export function escalateEffortOnVerifierFailure(input: {
  scope: 'planner' | 'subtask'
  currentEffort: string
  modelId?: string | null
  supportedEfforts?: readonly string[] | null
  failureCode: string
  costProfile?: CostProfile
  lockedByEnv?: boolean
}): { escalated: boolean; from: string; to: string; reason: string } {
  const current = String(input.currentEffort ?? '').trim().toLowerCase()
  if (!verifierEffortEscalationEnabled(input.costProfile) || input.lockedByEnv || !current) {
    return {
      escalated: false,
      from: current,
      to: current,
      reason: 'disabled-or-locked',
    }
  }
  const code = String(input.failureCode ?? '').trim()
  const verifierFailures = input.scope === 'planner'
    ? PLANNER_VERIFIER_FAILURE_CODES
    : SUBTASK_VERIFIER_FAILURE_CODES
  if (!verifierFailures.has(code)) {
    return {
      escalated: false,
      from: current,
      to: current,
      reason: `non-verifier-failure:${code}`,
    }
  }

  const normalizedModel = String(input.modelId ?? '').trim().toLowerCase()
  const isQwen = normalizedModel.startsWith('qwen') || /(?:^|\/)qwen(?:$|[-_.:/0-9])/i.test(normalizedModel)
  const baseLadder: readonly string[] = isQwen
    ? ['low', 'medium', 'xhigh']
    : ['low', 'high', 'max']
  const supported = Array.isArray(input.supportedEfforts) && input.supportedEfforts.length > 0
    ? new Set(input.supportedEfforts.map((item) => String(item).trim().toLowerCase()).filter(Boolean))
    : null
  const ladder = supported
    ? baseLadder.filter((rung) => supported.has(rung))
    : [...baseLadder]
  if (ladder.length === 0) {
    return { escalated: false, from: current, to: current, reason: 'no-supported-rungs' }
  }

  const rankOf = (value: string) => CANONICAL_EFFORT_ORDER.indexOf(value as any)
  const currentRank = rankOf(current)
  if (currentRank < 0) {
    return { escalated: false, from: current, to: current, reason: 'unknown-current-effort' }
  }
  const nextRung = ladder.find((rung) => rankOf(rung) > currentRank)
  if (!nextRung) {
    return { escalated: false, from: current, to: current, reason: 'already-at-ceiling' }
  }
  return {
    escalated: true,
    from: current,
    to: nextRung,
    reason: `verifier-escalation:${code}:${current}->${nextRung}`,
  }
}

export interface PlanVerifiabilityScore {
  score: number
  breakdown: {
    acceptanceVerifiability: number
    artifactMethodConcreteness: number
    causalCleanliness: number
    anchorAlignment: number
    capacityAtomicity: number
  }
  weaknesses: string[]
  hollowCriteria: Array<{ subtaskId: string; criterion: string }>
}

const HOLLOW_CRITERION_RE = /^(?:ok|pass|passed|done|yes|success|good|complete|completed|verified|正确|合理|完整|无误|良好|通过|完成|已完成|可复核|确保完成|检查结果|符合要求|满足需求|无问题|没问题)[。！!.\s]*$/i
const CONCRETE_VERIFIABLE_RE = /(?:[A-Za-z0-9_.\-\/]+\.[A-Za-z][A-Za-z0-9]{0,7}|`[^`]+`|\d+(?:\.\d+)?%?|exit\s*(?:code)?\s*0|HTTP\s*\d{3}|status\s*(?:=|===|:)\s*\d+|JSON|tsc|pytest|npm\s+test|cargo\s+test|go\s+test|node\s+--test|grep|rg\b|assert|curl|browser|console|network|报错|通过数|失败数|退出码|行数|字段|路径|状态码|截图|渲染|字节)/i

function collectActiveSubtasks(plan: any): any[] {
  if (!plan || !Array.isArray(plan.stages)) return []
  const out: any[] = []
  for (const stage of plan.stages) {
    const subtasks = Array.isArray(stage?.subtasks) ? stage.subtasks : []
    for (const subtask of subtasks) {
      if (!subtask || typeof subtask !== 'object' || subtask.supersededAt) continue
      out.push(subtask)
    }
  }
  return out
}

/**
 * 程序化计划可验证性打分器（0-100，确定性零 LLM 调用）：
 * 评估 5 个决定执行成功率的客观维度：验收可机检性、产物/步骤具体度、因果图干净度、
 * 原要求对齐度、以及针对弱模型/主力模型的子任务原子粒度匹配度。
 */
export function scorePlanVerifiability(
  plan: any,
  causalAnalysis?: CausalOrderAnalysis | null,
  options?: { capacityTier?: ModelCapacityTier; understandingAudit?: any },
): PlanVerifiabilityScore {
  const subtasks = collectActiveSubtasks(plan)
  const capacityTier = options?.capacityTier ?? 'standard'
  const weaknesses: string[] = []
  const hollowCriteria: Array<{ subtaskId: string; criterion: string }> = []

  if (subtasks.length === 0) {
    return {
      score: 0,
      breakdown: {
        acceptanceVerifiability: 0,
        artifactMethodConcreteness: 0,
        causalCleanliness: 0,
        anchorAlignment: 0,
        capacityAtomicity: 0,
      },
      weaknesses: ['无有效可执行子任务'],
      hollowCriteria: [],
    }
  }

  let totalCriteria = 0
  let concreteCriteria = 0
  let hollowCount = 0
  let concreteSubtasks = 0
  let bloatedSubtasks = 0

  for (const subtask of subtasks) {
    const sid = String(subtask.id ?? '?')
    const acceptance = Array.isArray(subtask.acceptance) ? subtask.acceptance : []
    for (const rawCriterion of acceptance) {
      const text = typeof rawCriterion === 'string' ? rawCriterion.trim() : ''
      if (!text) continue
      totalCriteria += 1
      if (HOLLOW_CRITERION_RE.test(text) || text.length < 6) {
        hollowCount += 1
        hollowCriteria.push({ subtaskId: sid, criterion: text })
      } else if (CONCRETE_VERIFIABLE_RE.test(text) || text.length >= 16) {
        concreteCriteria += 1
      }
    }

    const outputs = Array.isArray(subtask.outputs)
      ? subtask.outputs.map((item: unknown) => (typeof item === 'string' ? item.trim() : '')).filter(Boolean)
      : []
    const method = Array.isArray(subtask.method)
      ? subtask.method.map((item: unknown) => (typeof item === 'string' ? item.trim() : '')).filter(Boolean)
      : []
    const hasConcreteOutput = outputs.some((item: string) => item.length >= 4 && !HOLLOW_CRITERION_RE.test(item))
    const hasActionableMethod = method.some((item: string) => item.length >= 10)
    if (hasConcreteOutput && hasActionableMethod) {
      concreteSubtasks += 1
    }

    const objLen = typeof subtask.objective === 'string' ? subtask.objective.trim().length : 0
    const isBloated = capacityTier === 'weak'
      ? (outputs.length > 3 || acceptance.length > 5 || objLen > 320)
      : (outputs.length > 6 || acceptance.length > 8 || objLen > 600)
    if (isBloated) bloatedSubtasks += 1
  }

  let acceptanceVerifiability = totalCriteria === 0
    ? 6
    : Math.round(30 * (concreteCriteria / totalCriteria))
  if (hollowCount > 0) {
    acceptanceVerifiability = Math.max(0, acceptanceVerifiability - Math.min(12, hollowCount * 4))
    weaknesses.push(
      `存在 ${hollowCount} 条空泛验收标准（如 ${hollowCriteria.slice(0, 2).map((h) => `${h.subtaskId}:"${h.criterion}"`).join('、')}），需改为具体文件/命令/数值可验条件`,
    )
  } else if (totalCriteria > 0 && concreteCriteria < totalCriteria) {
    weaknesses.push('部分验收标准缺少可执行核验抓手（文件路径、命令输出或明确数值口径）')
  }

  const artifactMethodConcreteness = Math.round(20 * (concreteSubtasks / subtasks.length))
  if (concreteSubtasks < subtasks.length) {
    weaknesses.push(`${subtasks.length - concreteSubtasks} 个子任务缺少明确产物路径或可执行方法步骤`)
  }

  let causalCleanliness = 20
  if (causalAnalysis && causalAnalysis.nodeCount >= 2) {
    const entropy = Math.max(0, Math.min(100, Number(causalAnalysis.tripletEntropyScore ?? 0)))
    const unguardedConvergence = causalAnalysis.issues.filter((i) => i.code === 'UNGUARDED_CONVERGENCE').length
    const gapCount = Array.isArray(causalAnalysis.implicitGaps) ? causalAnalysis.implicitGaps.length : 0
    causalCleanliness = Math.max(
      0,
      Math.round(20 * ((100 - entropy) / 100)) - Math.min(6, unguardedConvergence * 3 + gapCount * 2),
    )
    if (causalCleanliness < 14) {
      weaknesses.push(`因果图风险偏高（entropy=${entropy}，缺连线=${gapCount}，未设核对汇合=${unguardedConvergence}）`)
    }
  }

  const auditCoverage = Number(options?.understandingAudit?.coverage)
  let anchorAlignment = 15
  if (Number.isFinite(auditCoverage) && auditCoverage >= 0 && auditCoverage <= 1) {
    anchorAlignment = Math.round(15 * auditCoverage)
  } else if (!Array.isArray(plan?.taskUnderstanding?.anchors) || plan.taskUnderstanding.anchors.length === 0) {
    anchorAlignment = 10
  }
  if (anchorAlignment < 12) {
    weaknesses.push('原要求核心锚点覆盖率不足，需补全任务边界与约束对应项')
  }

  const capacityAtomicity = bloatedSubtasks === 0
    ? 15
    : Math.max(3, Math.round(15 * ((subtasks.length - bloatedSubtasks) / subtasks.length)))
  if (bloatedSubtasks > 0) {
    weaknesses.push(
      capacityTier === 'weak'
        ? `${bloatedSubtasks} 个子任务粒度偏大，弱模型单次容易漏项，建议拆小到 <=3 产物且 <=5 验收`
        : `${bloatedSubtasks} 个子任务目标或产出清单过于臃肿，建议拆分成职责单一节点`,
    )
  }

  const score = Math.max(
    0,
    Math.min(100, acceptanceVerifiability + artifactMethodConcreteness + causalCleanliness + anchorAlignment + capacityAtomicity),
  )
  return {
    score,
    breakdown: {
      acceptanceVerifiability,
      artifactMethodConcreteness,
      causalCleanliness,
      anchorAlignment,
      capacityAtomicity,
    },
    weaknesses,
    hollowCriteria,
  }
}

/**
 * 决定是否复用 Attempt 1 KV 缓存再做 1 次有界 Best-of-2 精修并择优：
 *  - auto：仅弱模型且 Candidate 1 分数 < 65 时自动触发（强模型与高质量计划 0 额外开销）；
 *  - always：Candidate 1 分数 < 92 时均评估 Candidate 2；
 *  - off：永不触发。
 */
export function shouldTriggerBestOfNPlanning(input: {
  score: PlanVerifiabilityScore
  capacityTier: ModelCapacityTier
  costProfile?: CostProfile
  explicitOption?: boolean
  tripletPromptingOption?: boolean
  willRunTripletPatch?: boolean
  openRouterFree?: boolean
  planningComplexity?: 'light' | 'moderate' | 'heavy'
}): boolean {
  if (input.explicitOption === false) return false
  if (input.explicitOption === true) return true
  const mode = bestOfNPlanningMode(input.costProfile)
  if (mode === 'off') return false
  if (mode === 'always') return input.score.score < 92
  if (input.willRunTripletPatch === true) return false
  if (input.openRouterFree === true) {
    return input.planningComplexity === 'heavy'
      && input.tripletPromptingOption !== false
      && input.score.score < 50
  }
  return input.capacityTier === 'weak'
    && input.tripletPromptingOption !== false
    && input.score.score < 65
}

export function buildBestOfNRefinementPrompt(
  score: PlanVerifiabilityScore,
  capacityTier: ModelCapacityTier,
): string {
  const issues = score.weaknesses.slice(0, 3).map((item, idx) => `${idx + 1}. ${item}`).join('；')
  const capacityHint = capacityTier === 'weak'
    ? '同时控制每个子任务为单目标原子粒度（outputs<=3、acceptance<=4），确保小参数模型能一步一验证。'
    : '保持核心架构清晰，补齐可机检的验证口径。'
  return [
    `程序化验证器对上一版计划评分为 ${score.score}/100。请复用已有理解做第 2 版精修，针对下列扣分点直接升级后再输出完整 JSON 对象（不要输出解释或代码围栏）：`,
    issues || '1. 将笼统的验收条目具体化为文件路径、命令退出码、测试通过数或明确字段核查口径',
    capacityHint,
  ].join('\n').slice(0, 480)
}

/**
 * 单调 Best-of-N 择优：只有 Candidate B 严格优于 Candidate A（b > a）才切换，绝不退化。
 */
export function selectBetterPlanCandidate<T>(
  a: { plan: T; score: PlanVerifiabilityScore },
  b: { plan: T; score: PlanVerifiabilityScore },
): { winner: 'a' | 'b'; plan: T; score: PlanVerifiabilityScore; improvedBy: number } {
  if (b.score.score > a.score.score) {
    return {
      winner: 'b',
      plan: b.plan,
      score: b.score,
      improvedBy: b.score.score - a.score.score,
    }
  }
  return {
    winner: 'a',
    plan: a.plan,
    score: a.score,
    improvedBy: 0,
  }
}

const FILE_PROBE_RE = /(?:^|[\s(（"'`\[,;：:])((?:\.{0,2}\/|src\/|tests\/|docs\/|reports\/|scripts\/|lib\/)?[A-Za-z0-9_.\-\/]+\.[A-Za-z][A-Za-z0-9]{0,7})(?=$|[\s,，。；、)）\]"'`])/g
const CMD_PROBE_RE = /\b(npm\s+test|npm\s+run\s+\w+|pytest(?:\s+[^\s;；,，]+)?|tsc(?:\s+-p\s+\S+)?|node\s+--test(?:\s+\S+)?|cargo\s+test|go\s+test|curl\b[^\s;；,，]*)/gi

/**
 * 从子任务产出与验收条款中提取可机检物理抓手（文件探针、命令探针、真实浏览器门禁信号）。
 */
export function extractVerifiableProbes(subtask: any): {
  files: string[]
  commands: string[]
  needsBrowserCheck: boolean
} {
  const texts: string[] = []
  if (Array.isArray(subtask?.outputs)) {
    for (const item of subtask.outputs) if (typeof item === 'string') texts.push(item)
  }
  if (Array.isArray(subtask?.acceptance)) {
    for (const item of subtask.acceptance) if (typeof item === 'string') texts.push(item)
  }
  if (Array.isArray(subtask?.method)) {
    for (const item of subtask.method) if (typeof item === 'string') texts.push(item)
  }
  const combined = texts.join('\n')
  const files = new Set<string>()
  FILE_PROBE_RE.lastIndex = 0
  for (const m of combined.matchAll(FILE_PROBE_RE)) {
    const token = String(m[1] ?? '').trim().replace(/^\.\//, '')
    if (token.length < 4 || (!token.includes('/') && /^v?\d+\./i.test(token))) continue
    files.add(token)
    if (files.size >= 4) break
  }
  const commands = new Set<string>()
  CMD_PROBE_RE.lastIndex = 0
  for (const m of combined.matchAll(CMD_PROBE_RE)) {
    const cmd = String(m[1] ?? '').replace(/\s+/g, ' ').trim()
    if (cmd) commands.add(cmd)
    if (commands.size >= 3) break
  }
  const needsBrowserCheck = /\.(?:html?|tsx|jsx|vue|svelte)\b|网页|页面|前端|界面|浏览器|\b(?:ui|spa|frontend|browser)\b/i.test(
    `${String(subtask?.title ?? '')}\n${String(subtask?.objective ?? '')}\n${combined}`,
  )
  return {
    files: [...files],
    commands: [...commands],
    needsBrowserCheck,
  }
}

/**
 * 动态尾推理增智与 RAT 交替读验短提示（绝不破坏静态 KV 前缀）：
 *  - 标准强模型 + 首轮正常 + 无本会话踩坑记录 => 返回 ''（0 额外 token）；
 *  - 弱模型（weak）=> 注入简洁 RAT（先查再想再验）微脚手架 + 提取的物理校验抓手；
 *  - 重试轮 / 本会话已有高频踩坑记录 => 附加对应校验护栏。
 */
export function renderTestTimeExecutionTail(input: {
  capacityTier: ModelCapacityTier
  subtask: any
  sessionAdaptationTail?: string
  isRetry?: boolean
  costProfile?: CostProfile
}): string {
  if (!testTimeBoostEnabled(input.costProfile)) return ''
  const parts: string[] = []
  const probes = extractVerifiableProbes(input.subtask)
  const probeSummary = [
    probes.files.length > 0 ? `核盘文件[${probes.files.join('、')}]` : '',
    probes.commands.length > 0 ? `跑通命令[${probes.commands.join(' / ')}]` : '',
  ].filter(Boolean).join('；')

  if (input.capacityTier === 'weak') {
    parts.push(
      '【RAT 读验交替微协议】小步推进不空猜：① 先 read/grep 核实目标文件或上下文现状；② 只做最小精准改动；③ 用真实工具/命令验证；④ 仅凭真实工具输出写 acceptance.evidence（禁写“ok/通过”）。'
      + (probeSummary ? `必核抓手：${probeSummary}。` : ''),
    )
  } else if (input.isRetry && probeSummary) {
    parts.push(`【重试核验抓手】交卷前请先实际核实：${probeSummary}，确保 acceptance.evidence 引用真实观测结果。`)
  }

  const adapt = typeof input.sessionAdaptationTail === 'string' ? input.sessionAdaptationTail.trim() : ''
  if (adapt) {
    parts.push(adapt)
  }
  return parts.join('\n')
}

/**
 * Route 2 On-Policy 轨迹纠偏指令：
 * 根据本次确定性校验器拦截的真实失败码与上下文，生成「只改病灶、勿重做已完成工作」的紧凑指令。
 */
export function buildOnPolicyCorrectionDirective(input: {
  code: string
  message: string
  previousOutputDraft?: string
  expectedAcceptance?: string[]
  invalidArtifacts?: Array<{ ref: string; reason: string }>
  escalatedFrom?: string
  escalatedTo?: string
}): string {
  const code = String(input.code ?? '').trim()
  const msg = String(input.message ?? '')
  const escNote = input.escalatedFrom && input.escalatedTo
    ? `（平台已自动将本轮推理档从 ${input.escalatedFrom} 升至 ${input.escalatedTo}）`
    : ''

  let core = ''
  if (code === 'ARTIFACT_INVALID') {
    const list = (Array.isArray(input.invalidArtifacts) ? input.invalidArtifacts : [])
      .slice(0, 4)
      .map((item) => `${item.ref}(${item.reason})`)
      .join('、')
    core = `声明产物未通过盘上实质核验${list ? `（${list}）` : ''}：请补写完整有效内容（非空、非占位符、JSON/HTML 语法闭合）并复核尺寸与语法后再交卷`
  } else if (code === 'EVIDENCE_UNPARSABLE') {
    const truncated = /截断/.test(msg)
    core = truncated
      ? '结果块因过长被截断：勿重做盘上工作，删掉长段日志，仅保留精简合法 JSON 与成对 WORKPLAN_EVIDENCE 标记后重提交'
      : '结果块 JSON 存在局部语法错误：勿重做工作，定位校验器报错字符修好逗号/引号/括号后原样提交'
  } else if (code === 'EVIDENCE_MISSING') {
    core = '正文缺少完整 WORKPLAN_EVIDENCE 结果块：勿重跑工具，直接按契约包好结构化 JSON 结果块交卷'
  } else if (code === 'EVIDENCE_INCOMPLETE') {
    if (/空洞/.test(msg)) {
      core = '部分 acceptance.evidence 为空洞套话（如 ok/通过）：请填入真实命令退出码、测试通过数或文件路径核查结果'
    } else if (/未被逐条回应/.test(msg)) {
      core = 'acceptance 遗漏条目：只补充缺失的 A1/A2… 编号及实证到顶层 acceptance，勿重做已完成步骤'
    } else if (/变薄|五步/.test(msg)) {
      core = '五步或开工衔接证据缺口：带 phase-0 登记可省略 planning/preparation，仅补全 execution/verification 与 acceptance 即可'
    } else {
      core = '按上方校验器指出的缺口在原草稿上精准补齐后重提交，勿重做已完成工作'
    }
  } else {
    core = '聚焦失败点调整做法并用真实工具输出验证后再回报'
  }
  return `${core}${escNote}`.slice(0, 340)
}

/**
 *当子任务第一轮被确定性校验器拦截、第二轮带着 On-Policy 纠偏修正通过且自己写了 noIssues:true 时，
 * 自动提炼一条基于真实校验轨迹的复盘经验交给 recordLesson，形成「踩坑->校验捕获->纠偏记牢」闭环。
 */
export function buildOnPolicyVerifierRetrospective(
  failure: { code?: string; message?: string } | null | undefined,
  subtaskTitle?: string,
): { problems: string[]; detours: string[]; resolutions: string[]; prevention: string[] } | null {
  if (!failure || !failure.code) return null
  const code = String(failure.code).trim()
  if (!SUBTASK_VERIFIER_FAILURE_CODES.has(code)) return null
  const label = subtaskTitle ? `「${subtaskTitle.slice(0, 48)}」` : '该子任务'
  const reasonSnippet = String(failure.message ?? '').replace(/\s+/g, ' ').trim().slice(0, 120)
  return {
    problems: [`${label}首次提交被校验闸拦截（${code}）：${reasonSnippet || '结构/实质证据未达标'}`],
    detours: [`首轮提交因 ${code} 被退回并触发有界重试`],
    resolutions: ['按定向纠偏指令补齐盘上实质产物/具体可复核实证与合法结构化结果块后通过核验'],
    prevention: [`交付前先对照 ${code} 核对真实文件有效性与逐条具体实证，禁止空洞措辞或非法 JSON`],
  }
}

export type VerifierFailureKind =
  | 'JSON_MALFORMED'
  | 'MISSING_EVIDENCE_BLOCK'
  | 'HOLLOW_EVIDENCE'
  | 'INCOMPLETE_ACCEPTANCE'
  | 'INVALID_ARTIFACT'
  | 'PHASE_EVIDENCE_THIN'
  | 'SELF_EFFORT_MISSING'

export interface SessionAdaptationState {
  totalIntercepts: number
  counts: Partial<Record<VerifierFailureKind, number>>
  recentSubtasks: string[]
  lastUpdatedAt: number
}

const FAILURE_KIND_LABELS: Record<VerifierFailureKind, string> = {
  HOLLOW_EVIDENCE: '禁用"ok/通过"等空洞验收（必须写具体命令/文件/数值实证）',
  INCOMPLETE_ACCEPTANCE: '逐条覆盖 A1..An 验收编号防漏项',
  JSON_MALFORMED: '确保 WORKPLAN_EVIDENCE 内 JSON 引号括号闭合合法',
  MISSING_EVIDENCE_BLOCK: '结尾必附成对 WORKPLAN_EVIDENCE 结构化结果块',
  INVALID_ARTIFACT: '落盘文件须真实非空、非占位符且语法有效',
  PHASE_EVIDENCE_THIN: '保持五步证据完整不变薄',
  SELF_EFFORT_MISSING: 'phase-0 必先交 review/direct 登记',
}

export function createSessionAdaptationState(): SessionAdaptationState {
  return {
    totalIntercepts: 0,
    counts: {},
    recentSubtasks: [],
    lastUpdatedAt: 0,
  }
}

export function classifyVerifierFailureKind(
  code?: string,
  message?: string,
): VerifierFailureKind | null {
  const c = String(code ?? '').trim()
  const msg = String(message ?? '')
  if (c === 'EVIDENCE_UNPARSABLE') return 'JSON_MALFORMED'
  if (c === 'EVIDENCE_MISSING') return 'MISSING_EVIDENCE_BLOCK'
  if (c === 'ARTIFACT_INVALID' || /实质核验|空文件|JSON 语法损坏|占位符/.test(msg)) {
    return 'INVALID_ARTIFACT'
  }
  if (c === 'SELF_EFFORT_MISSING') return 'SELF_EFFORT_MISSING'
  if (/空洞/.test(msg)) return 'HOLLOW_EVIDENCE'
  if (/未被逐条回应|缺少\s*A\d+/.test(msg)) return 'INCOMPLETE_ACCEPTANCE'
  if (c === 'EVIDENCE_INCOMPLETE' || /变薄|五步|PHASE_GATE/.test(msg)) {
    return 'PHASE_EVIDENCE_THIN'
  }
  return null
}

/**
 * Route 4 插件级会话内实时自适配（In-Context TTRL）：
 * 仅在本计划生命周期内存活，零权重修改、零跨会话污染，按高频校验失误动态修正后续子任务护栏。
 */
export function recordSessionVerifierSignal(
  state: SessionAdaptationState,
  input: { subtaskId: string; code?: string; message?: string; now?: number },
): VerifierFailureKind | null {
  const kind = classifyVerifierFailureKind(input.code, input.message)
  if (!kind) return null
  state.totalIntercepts += 1
  state.counts[kind] = (state.counts[kind] ?? 0) + 1
  if (input.subtaskId && !state.recentSubtasks.includes(input.subtaskId)) {
    state.recentSubtasks = [...state.recentSubtasks, input.subtaskId].slice(-8)
  }
  state.lastUpdatedAt = input.now ?? Date.now()
  return kind
}

export function renderSessionAdaptationTail(
  state?: SessionAdaptationState | null,
): string {
  if (!state || state.totalIntercepts <= 0) return ''
  const ranked = (Object.entries(state.counts) as Array<[VerifierFailureKind, number]>)
    .filter(([, count]) => Number(count) > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 2)
  if (ranked.length === 0) return ''
  const topLabels = ranked.map(([kind, count]) => `${FAILURE_KIND_LABELS[kind]}(${count}次)`).join('；')
  const line = `【本计划实时自适配(已拦截 ${state.totalIntercepts} 次校验失误)】本轮易错点：${topLabels}——交卷前务必逐一复核。`
  return line.slice(0, 180)
}
