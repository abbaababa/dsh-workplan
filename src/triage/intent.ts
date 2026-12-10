// 意图解析与校验（9.1.0 第二次全量重写）。
//
// 四类结论：
//   ask    —— 需要先向用户确认（用户明确要求先问，或任务信息确实不足）
//   meta   —— 在讨论/抱怨插件本身，不是提任务
//   clear  —— 信息足够，可以直接拆解执行
//   ignore —— 不是任务（空消息、系统内容等），什么都不做
//
// 分工：真正的"难易 + 要不要问"由 classify.ts 用**一次**模型调用合并判定。
// 本文件负责：
//   1) 把模型返回的 JSON 严格解析成 IntentResult（字段类型不对按"没有"处理）；
//   2) 校验"模型生成的问题"确实是具体问题（不是空话、不是是/否题、能对上任务）；
//   3) 保留一个独立的 classifyIntent 入口，供单测与工具复用（不参与主流程）。

import type { Failure } from '../core/errors.js'
import { clampText } from '../core/text.js'
import { parseJsonObject, pickString, readStringArray } from '../adapt/json.js'

export type IntentKind = 'ask' | 'meta' | 'clear' | 'ignore'

export interface IntentResult {
  kind: IntentKind
  /** 需要向用户确认的问题原文（只存文字；带选项的问题对象在 plan/ask.ts） */
  questions: string[]
  reason: string
  source: 'model' | 'fallback'
}

export const INTENT_INSTRUCTION = [
  '判断这条用户消息属于哪一类，只输出一个 JSON：',
  '{"kind":"ask|meta|clear|ignore","questions":["需要问用户的具体问题"],"reason":"不超过30字"}',
  'ask：用户明确要求"不清楚先问/确认后再开始"，或者任务信息确实不足、不确认就会做错；',
  'meta：用户在讨论、抱怨或要求修改插件本身，不是提出一项任务；',
  'clear：信息足够，可以直接开始做；',
  'ignore：不是任务（寒暄、纯提问、系统内容）。',
  'questions 只在 ask 时填写，最多 3 条；每条必须指向任务里的具体内容（对象/数据/时间/格式/验收口径），',
  '不许问"你要我问什么""哪些地方需要确认"这种空话，也不许问"是/否"废话题。',
].join('\n')

/** 空话问题：等于把"该问什么"又丢回给用户 */
const META_QUESTION =
  /(哪些地方需要我|你要我问|需要我先向你确认什么|告诉我要问什么|你想让我问|需要确认什么|还有什么要补充)/

/** 是否题：不是选择题，问了也补不出信息 */
const YES_NO_ONLY = /^(?:是|否|对|不对|要|不要|可以|不可以|好|不好|行|不行)[？?]?$/

/** 纯空泛问法："你希望怎么做？"这类没有指向的问题 */
const VAGUE_QUESTION = /^(?:你|您)?(?:希望|想要|需要)(?:我)?(?:怎么|如何)(?:做|处理|办|弄)[？?]?$/

function isGroundingQuestion(question: string, task: string): boolean {
  const lowerTask = task.toLowerCase()
  const lowerQuestion = question.toLowerCase()
  if (!lowerTask) return false

  // ① 与任务有 2 字以上的共同片段（中文最常见）
  for (let index = 0; index + 2 <= lowerQuestion.length; index += 1) {
    const gram = lowerQuestion.slice(index, index + 2)
    if (/^[\s\p{P}]+$/u.test(gram)) continue
    if (lowerTask.includes(gram)) return true
  }

  // ② 任务里的数字/英文词出现在问题里（"12月31日""iPhone""csv"这类锚点）
  const anchors = lowerTask.match(/[a-z][a-z0-9_.-]{2,}|\d{2,}/g) ?? []
  for (const anchor of anchors) {
    if (lowerQuestion.includes(anchor)) return true
  }
  return false
}

/**
 * 校验"模型生成的问题"：必须是具体、能回答、且能对上任务内容的问题。
 * 只做过滤，不编造：一条都不合格就返回空数组，由上层决定兜底或放弃提问。
 */
export function validateQuestions(questions: readonly string[], task: string): string[] {
  const text = String(task ?? '').trim()
  const accepted: string[] = []
  const seen = new Set<string>()
  for (const raw of questions) {
    const question = String(raw ?? '').trim()
    if (question.length < 6 || question.length > 160) continue
    if (META_QUESTION.test(question)) continue
    if (YES_NO_ONLY.test(question)) continue
    if (VAGUE_QUESTION.test(question)) continue
    if (seen.has(question)) continue
    if (!isGroundingQuestion(question, text)) continue
    seen.add(question)
    accepted.push(question)
    if (accepted.length >= 3) break
  }
  return accepted
}

/** 把 kind 的同义写法收窄成四类；认不出返回 null（宁可当解析失败，也不猜） */
function readIntentKind(raw: string | null): IntentKind | null {
  const value = (raw ?? '').trim().toLowerCase()
  if (!value) return null
  // 按分词匹配，避免把 "task" 里的 "ask" 误认成提问
  const words = value.split(/[\s_\-/,]+/).filter(Boolean)
  const has = (word: string): boolean => words.includes(word) || value === word
  if (has('ignore') || value.includes('忽略')) return 'ignore'
  if (has('ask') || has('clarify') || has('confirm') || value.includes('询问') || value.includes('提问')) return 'ask'
  if (has('meta') || value.includes('meta') || value.includes('插件')) return 'meta'
  if (has('clear') || has('ready') || value.includes('直接执行')) return 'clear'
  return null
}

/**
 * 解析意图 JSON。
 * 规则：只认最后一个合法 JSON；字段类型不对按"没有"处理；认不出 kind 直接返回 null。
 */
export function parseIntentPayload(text: string): IntentResult | null {
  const record = parseJsonObject(text)
  if (!record) return null
  const kind = readIntentKind(pickString(record, ['kind', 'type', 'intent'], 20))
  if (!kind) return null
  const questions = kind === 'ask' ? readStringArray(record.questions ?? record.qs, 3, 200) : []
  const reason = (pickString(record, ['reason', 'why'], 60) ?? '模型判定').slice(0, 60)
  return { kind, questions, reason, source: 'model' }
}

export interface IntentDeps {
  callModel?: (prompt: string) => Promise<{ ok: true; text: string } | { ok: false; error: Failure }>
  fallback?: (text: string) => IntentResult
  cache?: Map<string, IntentResult>
  cacheKey?: string
}

/**
 * 独立意图判定入口（主流程走 classify.ts 的合并调用，这里是兼容入口）。
 * 失败路径永远返回可见的 source:'fallback'，绝不假装是模型结论。
 */
export async function classifyIntent(text: string, deps: IntentDeps = {}): Promise<IntentResult> {
  const task = String(text ?? '').trim()
  if (!task) return { kind: 'ignore', questions: [], reason: '空消息', source: 'fallback' }

  const key = deps.cacheKey
  if (key && deps.cache?.has(key)) {
    const cached = deps.cache.get(key) as IntentResult
    return { ...cached, source: 'model' }
  }

  if (typeof deps.callModel === 'function') {
    const prompt = `${INTENT_INSTRUCTION}\n\n用户消息：\n${clampText(task, 800, '原文较长已截断')}`
    let answer: { ok: true; text: string } | { ok: false; error: Failure } | null = null
    try {
      answer = await deps.callModel(prompt)
    } catch {
      // 调用方本应返回 Result；这里兜住"实现违约抛异常"，按不可用处理并把原因写进 fallback
      answer = null
    }
    if (answer && answer.ok) {
      const parsed = parseIntentPayload(answer.text)
      if (parsed) {
        if (key && deps.cache) deps.cache.set(key, parsed)
        return parsed
      }
    }
  }

  if (deps.fallback) return { ...deps.fallback(task), source: 'fallback' }
  return { kind: 'clear', questions: [], reason: '没有可用的判定器，按直接执行处理', source: 'fallback' }
}
