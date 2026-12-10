// 向用户提问（9.1.1 修订）。
//
// 三条铁律：
//   1. 问什么、给哪些选项，由"你指定的大模型 + 你指定的推理等级"读完任务后自己生成；
//      代码里只保留中性的兜底问题（仅在模型不可用时用），并明确标注。
//   2. 每次提问都必须同时给**可点选的具体选项**（2-4 个），用户点一下就能回答，
//      不再让用户面对空白输入框"填空题"；需要补充时仍可自定义。
//   3. 问出去的那一组问题会被原样保存；用户回答后按同一顺序拼回任务。

import type { Agent, DshContext } from '../core/dsh-types.js'
import type { Failure } from '../core/errors.js'
import { clampText } from '../core/text.js'
import { parseJsonObject, readObjectArray, readString, readStringArray } from '../adapt/json.js'
import { validateQuestions } from '../triage/intent.js'

export interface AskQuestion {
  question: string
  header?: string
  /** 可点选的选项（2-4 个）；第一个为推荐项（除非 recommended 另有指定） */
  options: string[]
  /** 推荐项下标（0 起），仅用于把"推荐"标出来 */
  recommended?: number
  multiSelect?: boolean
}

export const QUESTIONS_INSTRUCTION = [
  '你要为用户的一项任务补问"不确认就会做错"的信息。只输出 JSON：',
  '{"questions":[{"header":"不超过6字","question":"具体问题","options":["选项1","选项2","选项3"],"recommended":0,"multiSelect":false}]}',
  '规则：',
  '1) 最多 3 个问题；每个问题 2-4 个**互斥、具体、能直接点选**的选项，每个选项不超过 30 字；',
  '2) 选项必须是"不同做法/不同口径"，不能是"是/否/随便"这种废话；推荐项放在 recommended 指定的位置；',
  '3) 问题必须指向任务里的具体内容（对象/数据/时间/格式/验收口径）；任务里已写明的不要问；',
  '4) 禁止问"你要我问什么""哪些地方需要确认"这类空话；',
  '5) 用户永远可以自定义补充，所以不要把"其他"写进选项；',
  '6) 如果多个选项可以同时成立（例如“两种口径都要”），把 multiSelect 设为 true，否则 false。',
].join('\n')

export interface GenerateQuestionsDeps {
  task: string
  callModel: (prompt: string) => Promise<{ ok: true; text: string } | { ok: false; error: Failure }>
}

export interface GeneratedQuestions {
  questions: AskQuestion[]
  source: 'model' | 'fallback'
}

const META_QUESTION = /(哪些地方需要我|你要我问|需要我先向你确认什么|告诉我要问什么|你想让我问)/
const YES_NO_ONLY = /^(?:是|否|对|不对|要|不要|可以|不可以|好|不好)[？?]?$/

/** 一个"合格的问题"：具体、不空话、不是是否题；带选项时不再强求逐字命中任务原文 */
function goodQuestion(question: string): boolean {
  const text = question.trim()
  if (text.length < 6 || text.length > 160) return false
  if (META_QUESTION.test(text)) return false
  if (YES_NO_ONLY.test(text)) return false
  return true
}

function cleanOptions(raw: unknown): string[] {
  const list: string[] = []
  for (const item of Array.isArray(raw) ? raw.slice(0, 4) : []) {
    const label = typeof item === 'string' ? item.trim() : readString((item as { label?: unknown })?.label, 60)
    if (!label) continue
    const text = label.slice(0, 40)
    if (list.includes(text)) continue
    list.push(text)
  }
  return list
}

/** 解析模型输出：支持 {questions:[{...}]} 与旧版 {questions:["..."]} */
export function parseQuestionsPayload(text: string, task: string): AskQuestion[] {
  const record = parseJsonObject(text)
  if (!record) return []
  const objects = readObjectArray(record.questions, 3)
  const accepted: AskQuestion[] = []
  if (objects.length > 0) {
    for (const item of objects) {
      const question = readString(item.question, 200)
      if (!question || !goodQuestion(question)) continue
      const options = cleanOptions(item.options)
      if (options.length < 2) continue
      const recommendedRaw = typeof item.recommended === 'number' ? Math.floor(item.recommended) : 0
      const recommended = recommendedRaw >= 0 && recommendedRaw < options.length ? recommendedRaw : 0
      const header = readString(item.header, 20) ?? undefined
      const multiSelect = item.multiSelect === true
      accepted.push({
        question,
        options,
        recommended,
        ...(header ? { header } : {}),
        ...(multiSelect ? { multiSelect: true } : {}),
      })
      if (accepted.length >= 3) break
    }
    if (accepted.length > 0) return accepted
  }
  // 旧格式（只有问题、没有选项）：补一组通用选项，仍然不让用户做填空题
  for (const question of validateQuestions(readStringArray(record.questions, 3, 200), task)) {
    accepted.push({
      question,
      options: ['按你的建议执行', '按最小可行方案先做', '我要补充说明'],
      recommended: 0,
    })
    if (accepted.length >= 3) break
  }
  return accepted
}

/**
 * 让模型读任务后生成"带选项"的问题；校验不过重出一次；仍不行就返回空（由上层决定用兜底）。
 * 只调用模型，不接触用户界面。
 */
export async function generateQuestions(deps: GenerateQuestionsDeps): Promise<GeneratedQuestions> {
  const prompt = `${QUESTIONS_INSTRUCTION}\n\n任务原文：\n${clampText(deps.task, 1_500, '原文较长已截断')}`
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const answer = await deps.callModel(prompt)
    if (!answer.ok) break
    const parsed = parseQuestionsPayload(answer.text, deps.task)
    if (parsed.length > 0) return { questions: parsed, source: 'model' }
  }
  return { questions: [], source: 'fallback' }
}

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

/** 把字符串问题补成"带选项"的问题（兜底路径也不让用户做填空题） */
export function toAskQuestions(input: readonly (AskQuestion | string)[]): AskQuestion[] {
  return input
    .map((item) =>
      typeof item === 'string'
        ? { question: item.trim(), options: ['按你的建议执行', '按最小可行方案先做', '我要补充说明'], recommended: 0 }
        : {
            question: item.question.trim(),
            ...(item.header ? { header: item.header } : {}),
            options: [...item.options],
            ...(item.recommended !== undefined ? { recommended: item.recommended } : {}),
            ...(item.multiSelect !== undefined ? { multiSelect: item.multiSelect } : {}),
          },
    )
    .filter((item) => item.question.length > 0 && item.options.length >= 2)
    .slice(0, 3)
}

/** 把问题交给宿主问答服务；选项会原样交给宿主渲染成"可点选卡片" */
export async function askClarification(deps: AskDeps): Promise<AskOutcome> {
  const questions = toAskQuestions(deps.questions)
  if (questions.length === 0) return { ok: false, answers: [], reason: 'unavailable' }
  const service = deps.ctx.get('userQuestions')
  if (!service || typeof service.ask !== 'function') return { ok: false, answers: [], reason: 'unavailable' }
  if (deps.signal?.aborted) return { ok: false, answers: [], reason: 'cancelled' }

  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new Error('ASK_TIMEOUT'))
  }, Math.max(5_000, deps.timeoutMs ?? 120_000))
  const onAbort = (): void => controller.abort(deps.signal?.reason ?? new Error('CANCELLED'))
  if (deps.signal) {
    if (deps.signal.aborted) controller.abort(deps.signal.reason)
    else deps.signal.addEventListener('abort', onAbort, { once: true })
  }

  try {
    const answer = await service.ask({
      agent: deps.agent,
      signal: controller.signal,
      questions: questions.map((item, index) => ({
        id: `q${index + 1}`,
        question: item.question,
        ...(item.header ? { header: item.header } : {}),
        options: item.options.map((label, optionIndex) => ({
          label: optionIndex === (item.recommended ?? 0) ? `${label}（推荐）` : label,
        })),
        multiSelect: item.multiSelect === true,
      })),
    })
    const list = Array.isArray(answer?.answers) ? answer.answers : []
    const values = questions.map((_, index) => {
      const item = list.find((entry) => entry.id === `q${index + 1}`) ?? list[index]
      if (!item) return ''
      const custom = typeof item.custom === 'string' ? item.custom.trim() : ''
      const selected = Array.isArray(item.selected) ? item.selected.join('、').replace('（推荐）', '').trim() : ''
      return custom || selected
    })
    if (values.every((value) => !value)) return { ok: false, answers: [], reason: 'unavailable' }
    return { ok: true, answers: values, reason: 'answered' }
  } catch {
    return { ok: false, answers: [], reason: timedOut ? 'timeout' : deps.signal?.aborted ? 'cancelled' : 'unavailable' }
  } finally {
    clearTimeout(timer)
    deps.signal?.removeEventListener('abort', onAbort)
  }
}

/** 把问答拼回任务：问题与答案严格同序，空答案显式写"未回答" */
export function spliceAnswers(task: string, questions: readonly (AskQuestion | string)[], answers: readonly string[]): string {
  const lines = questions.map((item, index) => {
    const question = typeof item === 'string' ? item : item.question
    const answer = (answers[index] ?? '').trim()
    return `Q${index + 1}: ${question}\nA${index + 1}: ${answer || '（未回答）'}`
  })
  return `${task}\n\n【用户补充确认】\n${lines.join('\n')}`
}