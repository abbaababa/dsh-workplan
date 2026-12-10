// 任务会诊（9.1.0 第五次全量重写）：用**一次**模型调用同时回答三件事：
//   1) 这活是简单还是复杂？
//   2) 要不要先问用户？
//   3) 要问哪几个问题（必须带 2-4 个可点选选项、推荐项、multiSelect）？
//
// 为什么合并成一次：每多一次调用就多一份输入钱，而且两次结论会互相打架
// （一个说复杂、一个说信息够），最终让用户看到自相矛盾的计划。
//
// 顺序（省钱的硬约束，与上一版完全一致）：
//   规则能定"明显简单"          → 直接结束，0 次模型调用；
//   规则能定"明显复杂且结构清楚" → 0 次模型调用（编号步骤 + 明确产物，且用户没要求先问）；
//   缓存命中                    → 0 次模型调用（键 = 文本 + 模型 + 规则版本）；
//   其余                        → 1 次模型调用；
//   模型不可用/输出不可用        → 如实标注 fallback，绝不编造结论。
//
// 硬闸门（契约 1.2）：
//   用户明确写"不清楚先问、确认后再开始" → 必须问。模型只能补充问题，
//   不能把"要问"改成"不用问"；模型说"简单"也不能否决（问就意味着要建计划）。
//
// 降级纪律：模型不可用时不假装成功。source='fallback' 会写进返回值，
// 上层据此"建计划但不自动执行"，并在界面上说明原因。
//
// 第五次的组织方式：一条"结论来源"流水线 —— 空/讨论 → 规则 → 缓存 → 模型 → 二次研判 → 兜底，
// 每一段都是独立的小函数，返回 null 就表示"这一段给不出结论，交给下一段"。
// 提示词原文、结论对象、缓存写入时机、二次研判的把握区间全部与上一版逐字一致。
//
// TaskAssessment.effortHint 是拆解阶段的透传位（类型来自 plan/effort.ts 的 EffortHint）：
// 会诊本身不产出档位建议，字段缺席即"没有建议"，不改变任何旧路径。

import type { Failure } from '../core/errors.js'
import type { TriageResult } from '../core/types.js'
import type { EffortHint } from '../plan/effort.js'
import { clampText } from '../core/text.js'
import { parseJsonObject, pickString } from '../adapt/json.js'
import { parseQuestionsPayload } from '../plan/ask.js'
import type { AskQuestion } from '../plan/ask.js'
import type { CachedAssessment, TriageCache } from './cache.js'
import type { IntentResult } from './intent.js'
import { fallbackQuestions, hasClarifyDirective, isMetaAboutPlugin } from '../plan/ambiguity.js'
import { hasWorkSignal, isDiscussionOnly, normalizeTaskText, ruleTriage } from './rules.js'

export interface TaskAssessment {
  triage: TriageResult
  intent: IntentResult
  questions: AskQuestion[]
  /** rule=规则定案（0 调用）；model=模型定案；cache=缓存；fallback=模型不可用 */
  source: 'rule' | 'model' | 'cache' | 'fallback'
  /** 语义意图：task=要干活；discussion=提问/讨论；confirmation=确认；meta=讨论插件本身 */
  intentKind?: 'task' | 'discussion' | 'confirmation' | 'meta'
  intentConfidence?: number
  /**
   * 拆解阶段的档位建议透传位（类型来自 plan/effort.ts）：会诊不产出，缺席=没有建议。
   */
  effortHint?: EffortHint
}

export interface AssessDeps {
  callModel?: (prompt: string) => Promise<{ ok: true; text: string } | { ok: false; error: Failure }>
  /** 二次研判（高档）：只在模型把握处于中间地带时调用 */
  callModelHigh?: (prompt: string) => Promise<{ ok: true; text: string } | { ok: false; error: Failure }>
  cache?: TriageCache
  /** 会话当前模型标识（provider/model），进缓存键 */
  modelKey?: string
  /** 最近几条用户消息（仅作语境参考，不当作任务内容） */
  context?: string
}

/** 会诊提示词：原文与上一版逐字一致（提示词也是行为的一部分，不能顺手改） */
export const ASSESS_INSTRUCTION = [
  '你是任务会诊器。先判断用户是在"要干活"还是在"讨论/确认"，再判断难易。只输出一个 JSON：',
  '{"intentKind":"task|discussion|confirmation|meta","intentConfidence":0.0,"complex":true,"ask":false,"questions":[{"header":"不超过6字","question":"具体问题","options":["选项1","选项2","选项3"],"recommended":0,"multiSelect":false}],"reason":"不超过30字"}',
  'intentKind：task=要求做东西/产出/修改/执行；discussion=提问、讨论、评价、求证，不要求执行；',
  'confirmation=对已有计划的确认/同意/开启/继续；meta=在讨论插件本身。intentConfidence 是 0-1 的把握，不确定就写低。',
  '示例（只学语义，不要照抄）：',
  '- "这套机制到底怎么运转的" → discussion；"我想听听你对这个设计的看法" → discussion；',
  '- "行，就按这个做" → confirmation；"已开启" → confirmation；',
  '- "帮我把它整理成文档" → task；"照这个思路来一版" → task。',
  'complex：需要多步骤、读写文件、多个产物、专业分析或验证才为 true；一句话能答完、不读写文件为 false。',
  'ask：只有"不问就会做错"时才为 true；用户明确要求"先问再开始"时必须为 true（这是硬规则，不许多判 false）。',
  'questions：ask 为 true 时给 1-3 个问题；每个问题必须带 2-4 个互斥、具体、能直接点选的选项（每个选项不超过 30 字），',
  '推荐项由 recommended 指定（0 起）；多个选项可以同时成立时 multiSelect=true，只能选一个时 false。',
  '没有 options 的问题会被直接丢弃；禁止问"你要我问什么""哪些地方需要确认"这类空话；任务里已写明的不要问。',
  '如果这条消息只是讨论/抱怨插件本身（不是提任务），输出 {"kind":"meta","reason":"..."}。',
].join('\n')

export interface ParsedAssessment {
  /** null 表示模型没说清，按"没有"处理（由调用方用规则结论兜底） */
  complex: boolean | null
  intentKind: 'task' | 'discussion' | 'confirmation' | 'meta' | null
  intentConfidence: number | null
  ask: boolean
  questions: AskQuestion[]
  meta: boolean
  reason: string
  confidence: number
}

/* ── 一、置信度与枚举的收窄 ────────────────────────────────────────── */

/** 置信度只做展示：没有就给 0.7，越界收回 [0.3, 0.95] */
const CONFIDENCE_DEFAULT = 0.7
const CONFIDENCE_FLOOR = 0.3
const CONFIDENCE_CEIL = 0.95

function clampConfidence(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return CONFIDENCE_DEFAULT
  return Math.min(CONFIDENCE_CEIL, Math.max(CONFIDENCE_FLOOR, value))
}

/** intentKind 的同义写法，按顺序匹配（先命中先算）；都认不出就是 null（不猜） */
const INTENT_KIND_RULES: readonly (readonly ['task' | 'discussion' | 'confirmation' | 'meta', RegExp])[] = [
  ['confirmation', /confirmation|confirm|ack|approval|agree/],
  ['meta', /meta|plugin/],
  ['discussion', /discussion|chat|question|qa|talk/],
  ['task', /task|execute|do|action/],
]

function readIntentKind(value: string | null): ParsedAssessment['intentKind'] {
  if (!value) return null
  const raw = value.toLowerCase()
  for (const [kind, pattern] of INTENT_KIND_RULES) if (pattern.test(raw)) return kind
  return null
}

function readIntentConfidence(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1 ? value : null
}

/** kind 字段的同义写法探测器：模型爱把结论塞进 kind/type 里 */
const KIND_META = /meta|插件/
const KIND_COMPLEX = /complex|复杂/
const KIND_SIMPLE = /simple|简单/
const KIND_ASK = /ask|问/

interface KindFacts {
  /** 讨论插件本身（不是提任务） */
  meta: boolean
  /** null=kind 没表态，交给 complex 布尔字段 */
  complex: boolean | null
  /** kind 说"要问"（ask 布尔字段缺席时的备选） */
  asks: boolean
}

function readKindFacts(kind: string): KindFacts {
  const complex = KIND_COMPLEX.test(kind) ? true : KIND_SIMPLE.test(kind) ? false : null
  return { meta: KIND_META.test(kind), complex, asks: KIND_ASK.test(kind) }
}

/**
 * 解析会诊 JSON：只认最后一个合法对象；字段类型不对按"没有"处理。
 * 返回 null = 完全没解析出对象（调用方据此走兜底，绝不编造结论）。
 */
export function parseAssessmentPayload(text: string, task = ''): ParsedAssessment | null {
  const record = parseJsonObject(text)
  if (!record) return null

  const kindFacts = readKindFacts((pickString(record, ['kind', 'type'], 20) ?? '').toLowerCase())
  // 布尔字段优先，kind 只是备选：两者都在时以显式字段为准
  const complex = typeof record.complex === 'boolean' ? record.complex : kindFacts.complex
  const ask = kindFacts.meta ? false : typeof record.ask === 'boolean' ? record.ask : kindFacts.asks
  // meta 消息不问问题；其余交给问题解析器（没有选项的问题在那里就被拒收）
  const questions = kindFacts.meta ? [] : parseQuestionsPayload(text, task)
  const reason = (pickString(record, ['reason', 'why'], 60) ?? '模型判定').slice(0, 60)
  const intentKind: ParsedAssessment['intentKind'] = kindFacts.meta
    ? 'meta'
    : readIntentKind(pickString(record, ['intentKind', 'intent_kind', 'intent'], 20))
  return {
    complex,
    intentKind,
    intentConfidence: readIntentConfidence(record.intentConfidence),
    ask,
    questions,
    meta: kindFacts.meta,
    reason,
    confidence: clampConfidence(record.confidence),
  }
}

/* ── 二、结论对象的小工厂 ──────────────────────────────────────────── */

/** 结构已经清楚（编号步骤 + 明确产物），且用户没要求先问：不需要模型也敢直接做 */
const CLEAR_BULLET = /^\s*(?:\d+[.、)）]|[-*•])\s+\S/
const CLEAR_DELIVERABLE = /(报告|文档|表格|清单|脚本|代码|方案|readme|ppt|文件|页面|html)/i

function looksStructurallyClear(text: string): boolean {
  let steps = 0
  for (const line of text.split('\n')) if (CLEAR_BULLET.test(line)) steps += 1
  return steps >= 2 && CLEAR_DELIVERABLE.test(text)
}

/** 不需要建计划的会诊结论：给空消息与"模型不可用且没有干活信号"共用 */
function quietAssessment(reason: string, source: 'rule' | 'fallback'): TaskAssessment {
  return {
    triage: { kind: 'simple', confidence: source === 'rule' ? 0.9 : 0.35, reason, source },
    intent: { kind: 'ignore', questions: [], reason, source: 'fallback' },
    questions: [],
    source,
  }
}

function askIntent(questions: readonly AskQuestion[], reason: string, source: 'model' | 'fallback'): IntentResult {
  return { kind: 'ask', questions: questions.map((item) => item.question), reason, source }
}

/**
 * 缓存命中后，硬闸门仍要生效：用户要求先问，就必须有带选项的问题。
 * 缓存里只有"要问"却没有问题对象时，用带选项的兜底题顶上，绝不发填空题。
 */
function forceCachedAsk(cached: CachedAssessment): CachedAssessment {
  const cachedQuestions = cached.intent.kind === 'ask' ? cached.questions : []
  const questions = cachedQuestions.length > 0 ? cachedQuestions : fallbackQuestions()
  const triage: TriageResult =
    cached.triage.kind === 'complex'
      ? cached.triage
      : {
          kind: 'complex',
          confidence: Math.max(cached.triage.confidence, 0.6),
          reason: cached.triage.reason || '用户要求先问，按复杂任务处理',
          source: 'cache',
        }
  return { triage, intent: askIntent(questions, cached.intent.reason || '用户要求先问', 'model'), questions }
}

/* ── 三、结论来源：规则 / 缓存 / 模型 / 兜底 ───────────────────────── */

/** 调一次会诊模型；抛异常/失败/解析不出都返回 null，交由兜底分支处理 */
async function consultModel(
  deps: AssessDeps,
  prompt: string,
  text: string,
): Promise<ParsedAssessment | null> {
  if (typeof deps.callModel !== 'function') return null
  let answer: { ok: true; text: string } | { ok: false; error: Failure } | null = null
  try {
    answer = await deps.callModel(prompt)
  } catch {
    // 调用方本应返回 Result；实现违约抛异常时按"模型不可用"处理，不把异常抛给主流程
    answer = null
  }
  if (!answer || !answer.ok) return null
  return parseAssessmentPayload(answer.text, text)
}

/**
 * 规则层结论：明显简单 / 明显复杂且结构清楚。
 * 只读文本，不碰缓存与模型；返回 null 表示"规则不敢定案"。
 */
function ruleVerdict(text: string, rule: TriageResult | null, directive: boolean): TaskAssessment | null {
  // 明显简单：插件完全不参与（不建计划），因此不存在"问不问"的问题
  if (rule?.kind === 'simple') {
    return {
      triage: rule,
      intent: { kind: 'ignore', questions: [], reason: rule.reason, source: 'fallback' },
      questions: [],
      source: 'rule',
    }
  }

  // 用户没要求先问、规则已判复杂、且结构清楚：0 次模型调用
  if (!directive && rule?.kind === 'complex' && looksStructurallyClear(text)) {
    return {
      triage: { kind: 'complex', confidence: 0.8, reason: '编号步骤 + 明确产物，结构清楚', source: 'rule' },
      intent: { kind: 'clear', questions: [], reason: '结构清楚，无需先问', source: 'fallback' },
      questions: [],
      source: 'rule',
    }
  }

  return null
}

/** 缓存层结论：同样的文本 + 同样的模型 + 同样的规则版本，才允许复用旧结论 */
function cachedVerdict(deps: AssessDeps, text: string, directive: boolean): TaskAssessment | null {
  if (!deps.cache) return null
  const cached = deps.cache.get(deps.cache.keyFor(text, deps.modelKey ?? 'unknown'))
  if (!cached) return null
  const usable = directive ? forceCachedAsk(cached) : cached
  const questions = usable.intent.kind === 'ask' ? usable.questions : []
  // 缓存里只有"要问"没有问题：留给 service 用模型现生成一次；模型失败才用兜底题
  return {
    triage: usable.triage,
    intent: { ...usable.intent, questions: questions.map((item) => item.question) },
    questions,
    source: 'cache',
  }
}

/** 组装会诊提示词：会诊原文 + （可选）二次研判提示 + （可选）语境 + 本次任务原文 */
function buildPrompt(deps: AssessDeps, text: string, second: boolean): string {
  const context =
    deps.context && deps.context.trim()
      ? `\n\n最近用户消息（仅作语境参考，不是本次任务内容）：\n${clampText(deps.context, 600, '语境已截断')}`
      : ''
  const secondNote = second
    ? '\n\n这是二次研判：请更谨慎地区分“任务”与“讨论/确认”，把握不足就把 intentConfidence 写低。'
    : ''
  return `${ASSESS_INSTRUCTION}${secondNote}${context}\n\n用户消息：\n${clampText(text, 1_200, '原文较长已截断')}`
}

/** 模型层结论：一次会诊调用；硬闸门在此重新套用，结论同时写回缓存 */
async function modelVerdict(
  deps: AssessDeps,
  text: string,
  rule: TriageResult | null,
  directive: boolean,
  cacheKey: string | null,
  second = false,
): Promise<TaskAssessment | null> {
  const parsed = await consultModel(deps, buildPrompt(deps, text, second), text)
  if (!parsed) return null

  const meta = parsed.meta && !directive
  // 语义意图：讨论/确认/低把握 → 不建计划（硬闸门"先问"优先，仍按任务处理）
  const semantic = parsed.intentKind
  const uncertain = parsed.intentConfidence !== null && parsed.intentConfidence < 0.55
  if (!directive && (semantic === 'discussion' || semantic === 'confirmation' || uncertain)) {
    const reason = parsed.reason || '模型判定：讨论/确认，不建计划'
    return {
      triage: { kind: 'simple', confidence: parsed.intentConfidence ?? 0.7, reason, source: 'model' },
      intent: { kind: 'meta', questions: [], reason, source: 'model' },
      questions: [],
      source: 'model',
      ...(semantic ? { intentKind: semantic } : { intentKind: 'discussion' as const }),
      ...(parsed.intentConfidence !== null ? { intentConfidence: parsed.intentConfidence } : {}),
    }
  }
  // 模型说"不用问"但用户明确要求先问：硬闸门优先，理由也要如实写清
  const forcedAsk = directive && !parsed.ask
  const reason = forcedAsk ? '用户明确要求先问，按硬闸门必须问' : parsed.reason

  let complex = parsed.complex ?? rule?.kind === 'complex'
  // 硬闸门：要求先问 / 模型说要问，都意味着这是需要建计划的任务
  if (directive || parsed.ask) complex = true
  const ask = meta ? false : parsed.ask || directive
  // 模型说要问却没给出合格问题：留给 service 用专门的提问调用生成；失败才用兜底题
  const questions = ask ? (meta ? [] : parsed.questions) : []

  const triage: TriageResult = meta
    ? { kind: 'simple', confidence: 0.9, reason: parsed.reason, source: 'model' }
    : {
        kind: complex ? 'complex' : 'simple',
        confidence: parsed.confidence,
        reason,
        source: 'model',
      }
  const intent: IntentResult = meta
    ? { kind: 'meta', questions: [], reason: parsed.reason, source: 'model' }
    : ask
      ? askIntent(questions, reason, 'model')
      : { kind: 'clear', questions: [], reason, source: 'model' }

  if (cacheKey && deps.cache) deps.cache.set(cacheKey, { triage, intent, questions })
  return {
    triage,
    intent,
    questions,
    source: 'model',
    ...(meta ? {} : { intentKind: 'task' as const }),
    ...(parsed.intentConfidence !== null ? { intentConfidence: parsed.intentConfidence } : {}),
  }
}

/**
 * 兜底层结论：模型不可用/输出无法解析时，按"确定性规则"给保守结论。
 * 如实标注来源，绝不编造成"模型结论"。
 */
function fallbackVerdict(text: string, rule: TriageResult | null, directive: boolean): TaskAssessment {
  const reasonSuffix = '判定模型不可用，按保守策略处理且不自动执行'

  // 讨论插件本身且没有干活信号：不建计划、不执行
  if (!directive && isMetaAboutPlugin(text) && !hasWorkSignal(text)) {
    return {
      triage: { kind: 'simple', confidence: 0.6, reason: '在讨论插件本身，不是提任务', source: 'fallback' },
      intent: { kind: 'meta', questions: [], reason: '在讨论插件本身', source: 'fallback' },
      questions: [],
      source: 'fallback',
    }
  }

  // 用户要求先问：没有模型也必须给出带选项的兜底题
  if (directive) {
    const questions = fallbackQuestions()
    return {
      triage: { kind: 'complex', confidence: 0.4, reason: `用户要求先问再开始；${reasonSuffix}`, source: 'fallback' },
      intent: askIntent(questions, '用户要求先问，模型不可用，使用兜底选择题', 'fallback'),
      questions,
      source: 'fallback',
    }
  }

  // 有干活信号：按复杂处理但置信度低；没有：按简单处理（都不自动执行）
  if (hasWorkSignal(text) || rule?.kind === 'complex') {
    return {
      triage: { kind: 'complex', confidence: 0.35, reason: `有干活信号；${reasonSuffix}`, source: 'fallback' },
      intent: { kind: 'clear', questions: [], reason: '模型不可用，按最小方案执行', source: 'fallback' },
      questions: [],
      source: 'fallback',
    }
  }

  return quietAssessment('没有干活信号；判定模型不可用，按简单处理', 'fallback')
}

/* ── 四、会诊主流程 ────────────────────────────────────────────────── */

/** 二次研判：任务判定但把握在 0.55-0.75 之间，用高档再问一次；仍不确定就不自动建计划 */
async function secondOpinion(
  deps: AssessDeps,
  text: string,
  rule: TriageResult | null,
  directive: boolean,
  first: TaskAssessment,
  highModel: NonNullable<AssessDeps['callModelHigh']>,
): Promise<TaskAssessment> {
  const second = await modelVerdict({ ...deps, callModel: highModel }, text, rule, directive, null, true)
  if (second && second.intentKind && second.intentKind !== 'task') return second
  if (second && second.intentConfidence !== undefined && second.intentConfidence >= 0.75) return second
  return {
    triage: { kind: 'simple', confidence: 0.6, reason: '二次研判仍未确认是任务，保守不建计划', source: 'model' },
    intent: { kind: 'meta', questions: [], reason: '把握不足：二次研判未确认', source: 'model' },
    questions: [],
    source: 'model',
    intentKind: 'discussion',
    ...(second?.intentConfidence !== undefined
      ? { intentConfidence: second.intentConfidence }
      : first.intentConfidence !== undefined
        ? { intentConfidence: first.intentConfidence }
        : {}),
  }
}

/**
 * 任务会诊：规则 → 缓存 → 一次模型调用 → 确定性兜底。
 * 永不抛异常（模型调用异常按不可用处理）；降级一律写进 source 与 reason。
 */
export async function assessTask(rawText: string, deps: AssessDeps = {}): Promise<TaskAssessment> {
  const text = normalizeTaskText(rawText)
  if (!text) return quietAssessment('空消息：没有可执行内容', 'rule')

  // 真机缺陷修复：讨论/提问/确认不建计划（零成本，先于任何模型调用）
  if (isDiscussionOnly(text)) {
    return {
      triage: { kind: 'simple', confidence: 0.95, reason: '这是讨论/提问/确认，不是要执行的任务', source: 'rule' },
      intent: { kind: 'meta', questions: [], reason: '讨论/提问/确认：不建计划', source: 'fallback' },
      questions: [],
      source: 'rule',
    }
  }

  const rule = ruleTriage(text)
  // 硬闸门：用户写了"不清楚先问"就必须问（不看"直接做"授权；后者在没有提问要求时才生效）
  const directive = hasClarifyDirective(text)

  const byRule = ruleVerdict(text, rule, directive)
  if (byRule) return byRule

  const byCache = cachedVerdict(deps, text, directive)
  if (byCache) return byCache

  const cacheKey = deps.cache ? deps.cache.keyFor(text, deps.modelKey ?? 'unknown') : null
  const byModel = await modelVerdict(deps, text, rule, directive, cacheKey)
  if (!byModel) return fallbackVerdict(text, rule, directive)

  // 只在"模型说是任务、但把握落在中间地带、且没有硬闸门"时才多花一次高档调用
  const band =
    byModel.intentConfidence !== undefined && byModel.intentConfidence >= 0.55 && byModel.intentConfidence < 0.75
  if (band && byModel.intentKind === 'task' && !directive && typeof deps.callModelHigh === 'function') {
    return secondOpinion(deps, text, rule, directive, byModel, deps.callModelHigh)
  }
  return byModel
}

/**
 * 兼容入口：只要难易结论（供单测/工具复用），内部走同一次会诊。
 * 注意：这里**不做"降级成简单"**的伪装——模型不可用时 source='fallback' 会如实带出来，
 * 由调用方决定是否自动执行，而不是把"没判出来"说成"任务简单"。
 */
export async function classifyTask(rawText: string, deps: AssessDeps = {}): Promise<TriageResult> {
  return (await assessTask(rawText, deps)).triage
}
