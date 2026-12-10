// 向用户提问（选择题协议，9.1.0 第六次全量重写）。
//
// 三条铁律（契约 1.2）：
//   1. 问题与选项都由会话模型读完任务后生成；代码只在中性兜底里出现"通用问题"，
//      而**兜底问题也必须带可点选选项**，绝不让用户面对空白输入框做填空题。
//   2. 没有选项的问题一律拒收（2-4 个互斥、具体、可点选）；推荐项用 recommended 标出；
//      多个选项可以同时成立时 multiSelect=true。
//   3. 同一任务只问一次：本模块每次调用只发一次卡片；答案按原顺序拼回任务，
//      不重复问、不自动追问、不编造问题。
//
// 解析纪律：JSON 只经 adapt/json.ts；字段类型不对按"没有"处理；解析不出就返回空数组，
// 由上层决定重出一次或改用兜底问题，绝不生成"半个问题"。
//
// 第六次的组织方式：按"常量 → 收窄 → 解析 → 生成 → 问卡片 → 拼回"六段重排，
// 每段只依赖上一段的纯数据，便于单段测试。导出名、卡片语义、选项文字、
// 推荐项与多选行为全部与第五次一致。

import type { Agent, DshContext, QuestionAnswer, QuestionItem, QuestionRequest } from '../core/dsh-types.js'
import type { Failure } from '../core/errors.js'
import { clampText } from '../core/text.js'
import { parseJsonObject, readObjectArray, readString } from '../adapt/json.js'

export interface AskQuestion {
  question: string
  /** 卡片小标题（不超过 6 字） */
  header?: string
  /** 可点选选项（2-4 个）；第一个为推荐项，除非 recommended 另有指定 */
  options: string[]
  /** 推荐项下标（0 起） */
  recommended?: number
  /** 多个选项可同时成立时为 true（例如"两种口径都要"） */
  multiSelect?: boolean
}

/* ── 一、协议常量与提示词 ──────────────────────────────────────────── */

export const MAX_QUESTIONS = 3
export const MIN_OPTIONS = 2
export const MAX_OPTIONS = 4

/** 一条卡片最多多少个字：超长截断，太短当"问不出东西" */
const Q_LENGTH = { min: 6, max: 160 } as const
const OPTION_MAX_CHARS = 30
/** 模型把选项写成对象时，label/text 字段的读取上限（先读再压平截断） */
const OPTION_RAW_CHARS = 80

/** 提问卡片的两种时间口径：至少 5 秒；不给就等 2 分钟 */
const ASK_MIN_TIMEOUT_MS = 5_000
const ASK_DEFAULT_TIMEOUT_MS = 120_000

/** 纯字符串问题的兜底选项：仍然让用户"点一下"，而不是手打 */
export const DEFAULT_FALLBACK_OPTIONS: readonly string[] = [
  '按你的建议执行',
  '先按最小可行方案做',
  '我要补充说明',
]

/** 出题提示词：原文与第五次逐字一致（提示词也是行为的一部分） */
export const QUESTIONS_INSTRUCTION = [
  '你要为用户的一项任务补问"不确认就会做错"的信息。只输出一个 JSON：',
  '{"questions":[{"header":"不超过6字","question":"具体问题","options":["选项1","选项2","选项3"],"recommended":0,"multiSelect":false}]}',
  '规则：',
  '1) 最多 3 个问题；每个问题必须给 2-4 个**互斥、具体、能直接点选**的选项，每个选项不超过 30 字；',
  '2) 选项必须是"不同做法/不同口径"，不能是"是/否/随便"这种废话；推荐项放在 recommended 指定的位置（0 起）；',
  '3) 问题必须指向任务里的具体内容（对象/数据/时间/格式/验收口径）；任务里已写明的不要问；',
  '4) 禁止问"你要我问什么""哪些地方需要确认"这类空话；',
  '5) 用户永远可以自定义补充，所以不要把"其他"写进选项；',
  '6) 如果多个选项可以同时成立（例如"两种口径都要"），把 multiSelect 设为 true，否则 false。',
  '7) 没有选项的问题会被直接丢弃：不要输出只有 question 没有 options 的问题。',
].join('\n')

/* ── 二、问题文本与选项的收窄 ──────────────────────────────────────── */

/** 空话问题：把"该问什么"又推回给用户 */
const META_QUESTION =
  /(哪些地方需要我|你要我问|需要我先向你确认什么|告诉我要问什么|你想让我问|需要确认什么|还有什么要补充)/
/** 是否题：答完等于没答 */
const YES_NO_ONLY = /^(?:是|否|对|不对|要|不要|可以|不可以|好|不好|行|不行)[？?]?$/
/** 空泛问法：没有指向任何具体内容 */
const VAGUE_QUESTION = /^(?:你|您)?(?:希望|想要|需要)(?:我)?(?:怎么|如何)(?:做|处理|办|弄)[？?]?$/
/** 占位选项："其他/随便/不知道"不是做法，选了也补不出信息 */
const PLACEHOLDER_OPTION = /^(?:其他|其它|其它选项|以上都不是|自定义|随便|都行|无所谓|不知道|不清楚)$/

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/** 问题本身是否像一个"能回答、会改变交付物"的具体问题 */
function isWorthAsking(question: string): boolean {
  if (question.length < Q_LENGTH.min || question.length > Q_LENGTH.max) return false
  if (META_QUESTION.test(question)) return false
  if (YES_NO_ONLY.test(question)) return false
  if (VAGUE_QUESTION.test(question)) return false
  return true
}

/** 把任意形状的选项收成一行短标签；空串/占位词/超长都按"没有"处理 */
function cleanOption(value: unknown): string | null {
  let label: string | null = null
  if (typeof value === 'string') label = value.trim()
  else if (isPlainObject(value)) label = readString(value.label, OPTION_RAW_CHARS) ?? readString(value.text, OPTION_RAW_CHARS)
  if (!label) return null
  const flat = label.replace(/\s+/g, ' ').trim()
  if (!flat) return null
  if (PLACEHOLDER_OPTION.test(flat)) return null
  return flat.slice(0, OPTION_MAX_CHARS)
}

/** 读取选项列表：去空、去重、最多 4 个；少于 2 个视为"没有选项" */
function readOptions(value: unknown): string[] {
  const labels: string[] = []
  for (const item of Array.isArray(value) ? value : []) {
    const label = cleanOption(item)
    if (!label) continue
    if (labels.includes(label)) continue
    labels.push(label)
    if (labels.length >= MAX_OPTIONS) break
  }
  return labels
}

/** 把推荐项下标收进 [0, count-1]；数字字符串也认（模型常把 2 写成 "2"） */
function readRecommended(value: unknown, optionCount: number): number {
  let raw: number | null = null
  if (typeof value === 'number' && Number.isFinite(value)) raw = value
  else if (typeof value === 'string' && /^\d+$/.test(value.trim())) raw = Number(value.trim())
  if (raw === null) return 0
  return Math.min(optionCount - 1, Math.max(0, Math.floor(raw)))
}

/**
 * 把一个原始对象收窄成 AskQuestion。
 * 没有选项（或只有一个选项）→ null：这是"填空题"，按契约拒收。
 */
export function normalizeAskQuestion(raw: unknown): AskQuestion | null {
  if (!isPlainObject(raw)) return null
  const question = readString(raw.question ?? raw.q ?? raw.text, Q_LENGTH.max)
  if (!question || !isWorthAsking(question)) return null
  const options = readOptions(raw.options ?? raw.choices)
  if (options.length < MIN_OPTIONS) return null

  const header = readString(raw.header, 20)
  // 多选只由模型判断：像"两者都要"这种选项本身就是一个互斥的单选项，不能自动改成多选
  const normalized: AskQuestion = {
    question,
    options,
    recommended: readRecommended(raw.recommended, options.length),
    multiSelect: raw.multiSelect === true,
  }
  if (header) normalized.header = header
  return normalized
}

/**
 * 严格校验一个"问题对象"的形状（供缓存与外部复用）。
 * 必要条件：问题文本合格 + 2-4 个合格选项 + recommended 在范围内（缺省按 0）。
 */
export function isValidAskQuestion(value: unknown): value is AskQuestion {
  return normalizeAskQuestion(value) !== null
}

/* ── 三、解析模型输出 ──────────────────────────────────────────────── */

/** 外壳候选键：{questions:[...]} / {qs:[...]} / {items:[...]} 都认 */
const PAYLOAD_KEYS = ['questions', 'qs', 'items'] as const
/** 先按两倍条数读进来，过滤后再截到 MAX_QUESTIONS，保证"坏一条不挤掉好一条" */
const RAW_CANDIDATE_LIMIT = MAX_QUESTIONS * 2

/** 从模型输出里挑出第一个"非空数组"当作候选（空 questions 不挡住非空 items） */
function pickRawCandidates(record: Record<string, unknown>): unknown[] {
  for (const key of PAYLOAD_KEYS) {
    const candidate = record[key]
    if (Array.isArray(candidate) && candidate.length > 0) return candidate
  }
  return []
}

/**
 * 解析模型输出：只接受"带选项"的问题对象；没有选项的问题直接丢弃（绝不代填假选项）。
 * 兼容 {questions:[...]} / {qs:[...]} / {items:[...]} 三种外壳。
 */
export function parseQuestionsPayload(text: string, task = ''): AskQuestion[] {
  const record = parseJsonObject(text)
  if (!record) return []

  // 旧版纯字符串数组会被 readObjectArray 过滤掉，于是"没有选项"的模型输出在这里自然被拒收。
  const raw = pickRawCandidates(record)
  const taskText = String(task ?? '').trim()
  const accepted: AskQuestion[] = []
  const seen = new Set<string>()
  for (const item of readObjectArray(raw, RAW_CANDIDATE_LIMIT)) {
    const question = normalizeAskQuestion(item)
    if (!question) continue
    if (seen.has(question.question)) continue
    // 问题原文与任务原文完全一样：不是"补充信息"，是回显，丢掉
    if (taskText && question.question === taskText) continue
    seen.add(question.question)
    accepted.push(question)
    if (accepted.length >= MAX_QUESTIONS) break
  }
  return accepted
}

/* ── 四、生成问题（最多重出一次） ──────────────────────────────────── */

export interface GenerateQuestionsDeps {
  task: string
  callModel: (prompt: string) => Promise<{ ok: true; text: string } | { ok: false; error: Failure }>
}

export interface GeneratedQuestions {
  questions: AskQuestion[]
  /** model=模型给出的合格问题；fallback=没拿到合格问题（调用方改用兜底问题） */
  source: 'model' | 'fallback'
}

/** 生成任务的原文上限：超长截断并显式标注，绝不静默丢内容 */
const GENERATE_TASK_CHARS = 1_500
/** 只允许重出一次：模型不听话时再问一遍通常也一样不听话 */
const GENERATE_ATTEMPTS = 2

/**
 * 调一次模型并解析问题。
 *   null → 这次调用根本不可用（失败/抛异常）：调用方必须立刻停止，绝不换一次再花钱；
 *   []   → 调通了但没有合格问题：允许按"重出一次"的规矩再试。
 */
async function tryGenerate(
  callModel: GenerateQuestionsDeps['callModel'],
  prompt: string,
  taskText: string,
): Promise<AskQuestion[] | null> {
  let answer: { ok: true; text: string } | { ok: false; error: Failure } | null = null
  try {
    answer = await callModel(prompt)
  } catch {
    // 调用方本应返回 Result；实现违约抛异常时按"模型不可用"处理，不把异常抛给主流程
    answer = null
  }
  if (!answer || !answer.ok) return null
  return parseQuestionsPayload(answer.text, taskText)
}

/**
 * 让模型读任务后生成"带选项"的问题；校验不过最多重出一次（只一次）。
 * 只调用模型，不接触用户界面，也不缓存（同一任务只问一次由上层保证）。
 */
export async function generateQuestions(deps: GenerateQuestionsDeps): Promise<GeneratedQuestions> {
  const taskText = String(deps.task ?? '').trim()
  if (!taskText) return { questions: [], source: 'fallback' }
  const prompt = `${QUESTIONS_INSTRUCTION}\n\n任务原文：\n${clampText(taskText, GENERATE_TASK_CHARS, '原文较长已截断')}`
  for (let attempt = 0; attempt < GENERATE_ATTEMPTS; attempt += 1) {
    const questions = await tryGenerate(deps.callModel, prompt, taskText)
    // 调用不可用就立刻收手；只有"调通了但没合格问题"才允许重出一次
    if (questions === null) break
    if (questions.length > 0) return { questions, source: 'model' }
  }
  return { questions: [], source: 'fallback' }
}

/* ── 五、问卡片 ────────────────────────────────────────────────────── */

export interface AskDeps {
  ctx: DshContext
  agent: Agent
  questions: readonly (AskQuestion | string)[]
  signal?: AbortSignal
  timeoutMs?: number
}

export interface AskOutcome {
  ok: boolean
  answers: string[]
  reason: 'answered' | 'timeout' | 'unavailable' | 'cancelled'
}

/**
 * 把字符串问题补成"带选项"的问题，并统一做形状校验。
 * 兜底路径也走这里，所以兜底问题同样有 2-4 个可点选选项。
 */
export function toAskQuestions(input: readonly (AskQuestion | string)[]): AskQuestion[] {
  const accepted: AskQuestion[] = []
  const seen = new Set<string>()
  for (const item of input) {
    const normalized =
      typeof item === 'string'
        ? normalizeAskQuestion({
            question: item,
            options: [...DEFAULT_FALLBACK_OPTIONS],
            recommended: 0,
          })
        : normalizeAskQuestion(item)
    if (!normalized) continue
    if (seen.has(normalized.question)) continue
    seen.add(normalized.question)
    accepted.push(normalized)
    if (accepted.length >= MAX_QUESTIONS) break
  }
  return accepted
}

/** 把"推荐"标记从宿主回传的选项文字里剥掉，只保留用户看到的选项本身 */
function stripRecommendedMark(label: string): string {
  return label
    .replace(/[（(]\s*推荐\s*[）)]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 一条问题 → 宿主卡片条目：推荐项在文字后加"（推荐）"，选项顺序不变 */
function toQuestionItem(question: AskQuestion, index: number): QuestionItem {
  const recommended = question.recommended ?? 0
  const item: QuestionItem = {
    id: `q${index + 1}`,
    question: question.question,
    options: question.options.map((label, optionIndex) => ({
      label: optionIndex === recommended ? `${label}（推荐）` : label,
    })),
    multiSelect: question.multiSelect === true,
  }
  if (question.header) item.header = question.header
  return item
}

/** 从宿主回传的答案里取一道题的回答：同 id 优先，其次按顺序；自定义优先于点选 */
function readAnswer(answer: QuestionAnswer | null, index: number): string {
  const list = Array.isArray(answer?.answers) ? answer.answers : []
  const id = `q${index + 1}`
  const entry = list.find((item) => item && item.id === id) ?? list[index]
  if (!entry) return ''
  const custom = typeof entry.custom === 'string' ? entry.custom.trim() : ''
  const selected = Array.isArray(entry.selected)
    ? entry.selected
        .filter((value): value is string => typeof value === 'string')
        .map(stripRecommendedMark)
        .filter((value) => value.length > 0)
    : []
  const joined = [...new Set(selected)].join('、')
  // 用户同时点了选项又写了自定义：以自定义为准（更具体，不能被选项盖掉）
  return custom || joined
}

/** 把已校验的问题打包成宿主请求：id 按顺序编号，选项与 multiSelect 原样交给卡片 */
function buildRequest(agent: Agent, signal: AbortSignal, questions: readonly AskQuestion[]): QuestionRequest {
  return {
    agent,
    signal,
    questions: questions.map((question, index) => toQuestionItem(question, index)),
  }
}

/**
 * 把问题交给宿主问答服务：选项与 multiSelect 原样传给卡片，用户点选即回答。
 * 一次调用只发一组问题；未答返回 ok:false（调用方据此保留"待确认"，绝不编造答案）。
 * 超时与取消分开报告：超时不是取消，取消不是超时。
 */
export async function askClarification(deps: AskDeps): Promise<AskOutcome> {
  const questions = toAskQuestions(deps.questions)
  if (questions.length === 0) return { ok: false, answers: [], reason: 'unavailable' }
  if (deps.signal?.aborted) return { ok: false, answers: [], reason: 'cancelled' }

  const service = deps.ctx.get('userQuestions')
  if (!service || typeof service.ask !== 'function') return { ok: false, answers: [], reason: 'unavailable' }

  const timeoutMs = Math.max(ASK_MIN_TIMEOUT_MS, deps.timeoutMs ?? ASK_DEFAULT_TIMEOUT_MS)
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new Error('ASK_TIMEOUT'))
  }, timeoutMs)
  const onAbort = (): void => controller.abort(deps.signal?.reason ?? new Error('CANCELLED'))
  deps.signal?.addEventListener('abort', onAbort, { once: true })

  const failureReason = (): AskOutcome['reason'] =>
    timedOut ? 'timeout' : deps.signal?.aborted ? 'cancelled' : 'unavailable'

  try {
    const askPromise = Promise.resolve(service.ask(buildRequest(deps.agent, controller.signal, questions))).catch(
      () => null,
    )
    // 落单即返回：宿主若忽略 abort，不能让插件永远挂在这里
    const aborted = new Promise<null>((resolve) => {
      if (controller.signal.aborted) resolve(null)
      else controller.signal.addEventListener('abort', () => resolve(null), { once: true })
    })
    const answer = await Promise.race([askPromise, aborted])
    if (!answer) return { ok: false, answers: [], reason: failureReason() }
    const values = questions.map((_, index) => readAnswer(answer, index))
    if (values.every((value) => !value)) return { ok: false, answers: [], reason: 'unavailable' }
    return { ok: true, answers: values, reason: 'answered' }
  } catch {
    // 宿主问答服务报错/被中途打断：如实返回"没拿到答案"，由上层保留待确认，绝不编造回答
    return { ok: false, answers: [], reason: failureReason() }
  } finally {
    clearTimeout(timer)
    deps.signal?.removeEventListener('abort', onAbort)
  }
}

/* ── 六、答案拼回任务 ──────────────────────────────────────────────── */

/** 补充确认块的分隔标题：固定文字，方便上层与用户一眼认出 */
const SPLICE_HEADER = '【用户补充确认】'
/** 没回答的题必须显式写出来，不能假装用户答了 */
const UNANSWERED = '（未回答）'

/**
 * 把问答拼回任务：问题与答案严格同序，空答案显式写"（未回答）"。
 * 追加而不是覆盖：用户原始任务原文一个字都不动。
 */
export function spliceAnswers(
  task: string,
  questions: readonly (AskQuestion | string)[],
  answers: readonly string[],
): string {
  const base = String(task ?? '').trimEnd()
  if (questions.length === 0) return base
  const lines = questions.map((item, index) => {
    const question = typeof item === 'string' ? item.trim() : item.question.trim()
    const answer = String(answers[index] ?? '').trim()
    return `Q${index + 1}: ${question}\nA${index + 1}: ${answer || UNANSWERED}`
  })
  return `${base}\n\n${SPLICE_HEADER}\n${lines.join('\n')}`
}
