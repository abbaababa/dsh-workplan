// 任务会诊（9.1.0 第三次全量重写）：用**一次**模型调用同时回答三件事：
//   1) 这活是简单还是复杂？
//   2) 要不要先问用户？
//   3) 要问哪几个问题（必须带 2-4 个可点选选项、推荐项、multiSelect）？
//
// 为什么合并成一次：每多一次调用就多一份输入钱，而且两次结论会互相打架
// （一个说复杂、一个说信息够），最终让用户看到自相矛盾的计划。
//
// 顺序（省钱的硬约束）：
//   规则能定"明显简单"          → 直接结束，0 次模型调用；
//   规则能定"明显复杂且结构清楚" → 0 次模型调用（编号步骤 + 明确产物，且用户没要求先问）；
//   其余                        → 1 次模型调用（结论按"文本 + 模型 + 规则版本"缓存）。
//
// 硬闸门（契约 1.2）：
//   用户明确写"不清楚先问、确认后再开始" → 必须问。模型只能补充问题，
//   不能把"要问"改成"不用问"；模型说"简单"也不能否决（问就意味着要建计划）。
//
// 降级纪律：模型不可用时不假装成功。source='fallback' 会写进返回值，
// 上层据此"建计划但不自动执行"，并在界面上说明原因。
//
// 第三次重写新增（可选、本次不产出）：TaskAssessment.effortHint 预留接口，
// 供后续"按难度分配推理等级"时把规则/模型给出的档位建议一并带出；不填就是没有，不影响任何旧路径。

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
import { hasWorkSignal, normalizeTaskText, ruleTriage } from './rules.js'

export interface TaskAssessment {
  triage: TriageResult
  intent: IntentResult
  questions: AskQuestion[]
  /** rule=规则定案（0 调用）；model=模型定案；cache=缓存；fallback=模型不可用 */
  source: 'rule' | 'model' | 'cache' | 'fallback'
  /**
   * 预留接口（第三次重写新增，本次不产出）：
   * 等"按难度分配推理等级"接进来时，由这里带出档位建议；不填=没有建议，行为与旧版一致。
   */
  effortHint?: EffortHint
}

export interface AssessDeps {
  callModel?: (prompt: string) => Promise<{ ok: true; text: string } | { ok: false; error: Failure }>
  cache?: TriageCache
  /** 会话当前模型标识（provider/model），进缓存键 */
  modelKey?: string
}

export const ASSESS_INSTRUCTION = [
  '你是任务会诊器。读完用户消息，只输出一个 JSON：',
  '{"complex":true,"ask":false,"questions":[{"header":"不超过6字","question":"具体问题","options":["选项1","选项2","选项3"],"recommended":0,"multiSelect":false}],"reason":"不超过30字"}',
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
  ask: boolean
  questions: AskQuestion[]
  meta: boolean
  reason: string
  confidence: number
}

/** 置信度只做展示：没有就给 0.7，越界收回 [0.3, 0.95] */
function clampConfidence(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0.7
  return Math.min(0.95, Math.max(0.3, value))
}

/**
 * 解析会诊 JSON：只认最后一个合法对象；字段类型不对按"没有"处理。
 * 返回 null = 完全没解析出对象（调用方据此走兜底，绝不编造结论）。
 */
export function parseAssessmentPayload(text: string, task = ''): ParsedAssessment | null {
  const record = parseJsonObject(text)
  if (!record) return null

  const kind = (pickString(record, ['kind', 'type'], 20) ?? '').toLowerCase()
  const meta = /meta|插件/.test(kind)
  const kindComplex = /complex|复杂/.test(kind) ? true : /simple|简单/.test(kind) ? false : null
  const complex = typeof record.complex === 'boolean' ? record.complex : kindComplex
  const askFromKind = /ask|问/.test(kind)
  const ask = meta ? false : typeof record.ask === 'boolean' ? record.ask : askFromKind
  const questions = meta ? [] : parseQuestionsPayload(text, task)
  const reason = (pickString(record, ['reason', 'why'], 60) ?? '模型判定').slice(0, 60)

  return {
    complex,
    ask,
    questions,
    meta,
    reason,
    confidence: clampConfidence(record.confidence),
  }
}

/** 结构已经清楚（编号步骤 + 明确产物），且用户没要求先问：不需要模型也敢直接做 */
function looksStructurallyClear(text: string): boolean {
  const steps = text.split('\n').filter((line) => /^\s*(?:\d+[.、)）]|[-*•])\s+\S/.test(line)).length
  const deliverable = /(报告|文档|表格|清单|脚本|代码|方案|readme|ppt|文件|页面|html)/i.test(text)
  return steps >= 2 && deliverable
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
  const intent = askIntent(questions, cached.intent.reason || '用户要求先问', 'model')
  return { triage, intent, questions }
}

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
 * 任务会诊：规则 → 缓存 → 一次模型调用。
 * 永不抛异常（模型调用异常按不可用处理）；降级一律写进 source 与 reason。
 */
export async function assessTask(rawText: string, deps: AssessDeps = {}): Promise<TaskAssessment> {
  const text = normalizeTaskText(rawText)
  if (!text) return quietAssessment('空消息：没有可执行内容', 'rule')

  const rule = ruleTriage(text)
  // 明显简单：插件完全不参与（不建计划），因此不存在"问不问"的问题
  if (rule?.kind === 'simple') {
    return {
      triage: rule,
      intent: { kind: 'ignore', questions: [], reason: rule.reason, source: 'fallback' },
      questions: [],
      source: 'rule',
    }
  }

  // 硬闸门：用户写了"不清楚先问"就必须问（不看"直接做"授权；后者在没有提问要求时才生效）
  const directive = hasClarifyDirective(text)

  // 用户没要求先问、规则已判复杂、且结构清楚：0 次模型调用
  if (!directive && rule?.kind === 'complex' && looksStructurallyClear(text)) {
    return {
      triage: { kind: 'complex', confidence: 0.8, reason: '编号步骤 + 明确产物，结构清楚', source: 'rule' },
      intent: { kind: 'clear', questions: [], reason: '结构清楚，无需先问', source: 'fallback' },
      questions: [],
      source: 'rule',
    }
  }

  // ——— 缓存：同样的文本 + 同样的模型 + 同样的规则版本，才允许复用旧结论 ———
  const modelKey = deps.modelKey ?? 'unknown'
  const cacheKey = deps.cache ? deps.cache.keyFor(text, modelKey) : null
  const cached = cacheKey && deps.cache ? deps.cache.get(cacheKey) : null
  if (cached) {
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

  // ——— 一次模型会诊 ———
  const prompt = `${ASSESS_INSTRUCTION}\n\n用户消息：\n${clampText(text, 1_200, '原文较长已截断')}`
  const parsed = await consultModel(deps, prompt, text)
  if (parsed) {
    const meta = parsed.meta && !directive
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
    return { triage, intent, questions, source: 'model' }
  }

  // ——— 兜底：模型不可用/输出无法解析。如实标注来源，绝不编造成"模型结论" ———
  const reasonSuffix = '判定模型不可用，按保守策略处理且不自动执行'
  if (!directive && isMetaAboutPlugin(text) && !hasWorkSignal(text)) {
    return {
      triage: { kind: 'simple', confidence: 0.6, reason: '在讨论插件本身，不是提任务', source: 'fallback' },
      intent: { kind: 'meta', questions: [], reason: '在讨论插件本身', source: 'fallback' },
      questions: [],
      source: 'fallback',
    }
  }

  if (directive) {
    const questions = fallbackQuestions()
    return {
      triage: { kind: 'complex', confidence: 0.4, reason: `用户要求先问再开始；${reasonSuffix}`, source: 'fallback' },
      intent: askIntent(questions, '用户要求先问，模型不可用，使用兜底选择题', 'fallback'),
      questions,
      source: 'fallback',
    }
  }

  const work = hasWorkSignal(text) || rule?.kind === 'complex'
  if (work) {
    return {
      triage: { kind: 'complex', confidence: 0.35, reason: `有干活信号；${reasonSuffix}`, source: 'fallback' },
      intent: { kind: 'clear', questions: [], reason: '模型不可用，按最小方案执行', source: 'fallback' },
      questions: [],
      source: 'fallback',
    }
  }

  return quietAssessment('没有干活信号；判定模型不可用，按简单处理', 'fallback')
}

/**
 * 兼容入口：只要难易结论（供单测/工具复用），内部走同一次会诊。
 * 注意：这里**不做"降级成简单"**的伪装——模型不可用时 source='fallback' 会如实带出来，
 * 由调用方决定是否自动执行，而不是把"没判出来"说成"任务简单"。
 */
export async function classifyTask(rawText: string, deps: AssessDeps = {}): Promise<TriageResult> {
  const assessment = await assessTask(rawText, deps)
  return assessment.triage
}
