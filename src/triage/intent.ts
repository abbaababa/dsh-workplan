// 意图解析与校验（9.1.0 第六次全量重写）。
//
// 四类结论：
//   ask    —— 需要先向用户确认（用户明确要求先问，或任务信息确实不足）
//   meta   —— 在讨论/抱怨插件本身，不是提任务
//   clear  —— 信息足够，可以直接拆解执行
//   ignore —— 不是任务（空消息/系统内容等），什么都不做
//
// 分工：真正的"难易 + 要不要问"由 classify.ts 用**一次**模型调用合并判定；
// 本文件只负责三件确定性的事：
//   1) 把模型返回的 JSON 严格收窄成 IntentResult（字段类型不对按"没有"处理）；
//   2) 校验模型生成的问题确实是"具体、能回答、能对上任务"的问题；
//   3) 保留独立的 classifyIntent 入口，供单测与工具复用（不参与主流程）。
//
// 第六次的组织方式（与第五次逐条对应）：
//   ── QUESTION_GATES：一条问题被判"不合格"的全部理由，命中任一即拒收；
//   ── GROUNDING：两字片段 + 数字/英文锚点，判断问题是否扎根在任务里；
//   ── KIND_MATCHERS：kind 同义写法的有序匹配表，先命中先算；
//   ── 三个入口：validateQuestions 只走过滤表，parseIntentPayload 只走收窄表，
//      classifyIntent 负责"模型调用 → 收窄 → 兜底"的顺序。
// 判定顺序、过滤口径、兜底文字与第五次完全一致，行为差异应为零。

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

/** 意图提示词：原文与第五次逐字一致（提示词改了就等于改了行为） */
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

/* ── 一、问题过滤口径 ─────────────────────────────────────────────── */

/** 空话问题：等于把"该问什么"又丢回给用户，问了也补不出信息 */
const FILLER_QUESTION =
  /(哪些地方需要我|你要我问|需要我先向你确认什么|告诉我要问什么|你想让我问|需要确认什么|还有什么要补充)/

/** 是否题：不是选择题，答完仍然是空的 */
const YES_NO_QUESTION = /^(?:是|否|对|不对|要|不要|可以|不可以|好|不好|行|不行)[？?]?$/

/** 纯空泛问法："你希望怎么做？"—— 没有指向任何具体内容 */
const VAGUE_QUESTION = /^(?:你|您)?(?:希望|想要|需要)(?:我)?(?:怎么|如何)(?:做|处理|办|弄)[？?]?$/

/** 问题长度门槛：太短问不出东西，太长模型在堆废话 */
const MIN_QUESTION_CHARS = 6
const MAX_QUESTION_CHARS = 160

/** 一次最多收几条问题（与卡片协议一致） */
const MAX_QUESTIONS = 3

/** 一条问题被判"不合格"的全部理由；命中任一即拒收 */
interface QuestionGate {
  readonly name: string
  readonly reject: (question: string) => boolean
}

const QUESTION_GATES: readonly QuestionGate[] = [
  {
    name: '长度',
    reject: (question) => question.length < MIN_QUESTION_CHARS || question.length > MAX_QUESTION_CHARS,
  },
  { name: '空话', reject: (question) => FILLER_QUESTION.test(question) },
  { name: '是否题', reject: (question) => YES_NO_QUESTION.test(question) },
  { name: '空泛问法', reject: (question) => VAGUE_QUESTION.test(question) },
]

function isRejectedQuestion(question: string): boolean {
  return QUESTION_GATES.some((gate) => gate.reject(question))
}

/* ── 二、问题是否"扎根"在任务里 ───────────────────────────────────── */

/** 两字片段：中文里最小的、能表达含义的比对单位 */
const GRAM_SIZE = 2
/** 任务里的数字/英文锚点："12月31日""iPhone""csv"这类关键词 */
const ANCHOR = /[a-z][a-z0-9_.-]{2,}|\d{2,}/g
/** 纯空白/纯标点的片段没有区分度，不参与比对 */
const NOISE_GRAM = /^[\s\p{P}]+$/u

/**
 * 问题是否"扎根"在任务里：与任务有 2 字共同片段，或命中任务里的数字/英文锚点。
 * 只做事实比对，不做语义猜测——宁可少问一个，也不问一个跟任务无关的问题。
 */
function isGroundedInTask(question: string, task: string): boolean {
  const lowerTask = task.toLowerCase()
  const lowerQuestion = question.toLowerCase()
  if (!lowerTask) return false

  // ① 与任务有 2 字以上的共同片段（中文最常见；空白与标点不算）
  for (let index = 0; index + GRAM_SIZE <= lowerQuestion.length; index += 1) {
    const gram = lowerQuestion.slice(index, index + GRAM_SIZE)
    if (NOISE_GRAM.test(gram)) continue
    if (lowerTask.includes(gram)) return true
  }

  // ② 任务里的数字/英文词出现在问题里
  const anchors = lowerTask.match(ANCHOR) ?? []
  return anchors.some((anchor) => lowerQuestion.includes(anchor))
}

/**
 * 校验"模型生成的问题"：必须具体、能回答、能对上任务内容。
 * 只做过滤，不编造：一条都不合格就返回空数组，由上层决定兜底或放弃提问。
 */
export function validateQuestions(questions: readonly string[], task: string): string[] {
  const taskText = String(task ?? '').trim()
  const accepted: string[] = []
  const seen = new Set<string>()
  for (const raw of questions) {
    const question = String(raw ?? '').trim()
    if (isRejectedQuestion(question)) continue
    if (seen.has(question)) continue
    if (!isGroundedInTask(question, taskText)) continue
    seen.add(question)
    accepted.push(question)
    if (accepted.length >= MAX_QUESTIONS) break
  }
  return accepted
}

/* ── 三、kind 收窄 ─────────────────────────────────────────────────── */

type KindMatcher = { readonly kind: IntentKind; readonly hit: (value: string, has: (word: string) => boolean) => boolean }

/**
 * kind 的同义写法，按顺序匹配（先命中先算）。
 * 用分词判断，避免把 "task" 里的 "ask" 误认成提问。
 */
const KIND_MATCHERS: readonly KindMatcher[] = [
  { kind: 'ignore', hit: (value, has) => has('ignore') || value.includes('忽略') },
  {
    kind: 'ask',
    hit: (value, has) =>
      has('ask') || has('clarify') || has('confirm') || value.includes('询问') || value.includes('提问'),
  },
  { kind: 'meta', hit: (value, has) => has('meta') || value.includes('meta') || value.includes('插件') },
  { kind: 'clear', hit: (value, has) => has('clear') || has('ready') || value.includes('直接执行') },
]

/** 把 kind 的同义写法收窄成四类；认不出返回 null（宁可当解析失败，也不猜） */
function readIntentKind(raw: string | null): IntentKind | null {
  const value = (raw ?? '').trim().toLowerCase()
  if (!value) return null
  const words = value.split(/[\s_\-/,]+/).filter(Boolean)
  const has = (word: string): boolean => words.includes(word) || value === word
  for (const matcher of KIND_MATCHERS) if (matcher.hit(value, has)) return matcher.kind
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
  const questions = kind === 'ask' ? readStringArray(record.questions ?? record.qs, MAX_QUESTIONS, 200) : []
  const reason = (pickString(record, ['reason', 'why'], 60) ?? '模型判定').slice(0, 60)
  return { kind, questions, reason, source: 'model' }
}

/* ── 四、独立入口（兼容用） ────────────────────────────────────────── */

export interface IntentDeps {
  callModel?: (prompt: string) => Promise<{ ok: true; text: string } | { ok: false; error: Failure }>
  fallback?: (text: string) => IntentResult
  cache?: Map<string, IntentResult>
  cacheKey?: string
}

/** 调一次模型并收窄结果；抛异常/失败/解析不出都返回 null，由调用方走兜底 */
async function askModelForIntent(deps: IntentDeps, prompt: string): Promise<IntentResult | null> {
  if (typeof deps.callModel !== 'function') return null
  let answer: { ok: true; text: string } | { ok: false; error: Failure } | null = null
  try {
    answer = await deps.callModel(prompt)
  } catch {
    // 调用方本应返回 Result；这里兜住"实现违约抛异常"，按不可用处理并把原因写进 fallback
    answer = null
  }
  if (!answer || !answer.ok) return null
  return parseIntentPayload(answer.text)
}

/** 空消息的固定结论：不是任务，什么都不做 */
function emptyIntent(): IntentResult {
  return { kind: 'ignore', questions: [], reason: '空消息', source: 'fallback' }
}

/** 没有任何判定器时的保守结论：直接执行（不假装问过用户） */
function noJudgeIntent(): IntentResult {
  return { kind: 'clear', questions: [], reason: '没有可用的判定器，按直接执行处理', source: 'fallback' }
}

/**
 * 独立意图判定入口（主流程走 classify.ts 的合并调用，这里是兼容入口）。
 * 失败路径永远返回可见的 source:'fallback'，绝不假装是模型结论。
 */
export async function classifyIntent(text: string, deps: IntentDeps = {}): Promise<IntentResult> {
  const task = String(text ?? '').trim()
  if (!task) return emptyIntent()

  const key = deps.cacheKey
  if (key && deps.cache?.has(key)) {
    const cached = deps.cache.get(key) as IntentResult
    return { ...cached, source: 'model' }
  }

  const prompt = `${INTENT_INSTRUCTION}\n\n用户消息：\n${clampText(task, 800, '原文较长已截断')}`
  const parsed = await askModelForIntent(deps, prompt)
  if (parsed) {
    if (key && deps.cache) deps.cache.set(key, parsed)
    return parsed
  }

  if (deps.fallback) return { ...deps.fallback(task), source: 'fallback' }
  return noJudgeIntent()
}
