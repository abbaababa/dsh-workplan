// 向用户提问（9.1.0 重写）。
//
// 三条铁律：
//   1. 问什么，由"你指定的大模型 + 你指定的推理等级"读完任务后自己生成；
//      代码里只保留中性的兜底问题（仅在模型不可用时用），并明确标注。
//   2. 问出去的那一组问题会被原样保存；用户回答后按同一顺序拼回任务，
//      从根上修掉 9.0.0 的"Q 空 / A 错位"。
//   3. 不回答就不执行：超时或没有问答服务时返回 null，计划停在"待确认"，0 次派活。

import type { DshContext } from '../core/dsh-types.js'
import type { Failure } from '../core/errors.js'
import type { Agent } from '../core/dsh-types.js'
import { clampText } from '../core/text.js'
import { parseJsonObject, readStringArray } from '../adapt/json.js'
import { validateQuestions } from '../triage/intent.js'

export const QUESTIONS_INSTRUCTION = [
  '你要为用户的一项任务补问"不确认就会做错"的信息。只输出 JSON：',
  '{"questions":["具体问题"]}',
  '规则：最多 3 条；每条必须指向任务里的具体内容（对象/数据/时间/格式/验收口径）；',
  '答案必须会改变最终交付物；任务里已经写明的不要问；',
  '禁止问"你要我问什么""哪些地方需要确认"这类空话；每条不超过 80 字。',
].join('\n')

export interface GenerateQuestionsDeps {
  task: string
  callModel: (prompt: string) => Promise<{ ok: true; text: string } | { ok: false; error: Failure }>
}

export interface GeneratedQuestions {
  questions: string[]
  source: 'model' | 'fallback'
}

/**
 * 让模型读任务后生成问题；校验不过重出一次；仍不行就返回空（由上层决定用兜底）。
 * 只调用模型，不接触用户界面。
 */
export async function generateQuestions(deps: GenerateQuestionsDeps): Promise<GeneratedQuestions> {
  const prompt = `${QUESTIONS_INSTRUCTION}\n\n任务原文：\n${clampText(deps.task, 1_500, '原文较长已截断')}`
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const answer = await deps.callModel(prompt)
    if (!answer.ok) break
    const record = parseJsonObject(answer.text)
    if (!record) continue
    const raw = readStringArray(record.questions, 3, 200)
    const accepted = validateQuestions(raw, deps.task)
    if (accepted.length > 0) return { questions: accepted, source: 'model' }
  }
  return { questions: [], source: 'fallback' }
}

export interface AskDeps {
  ctx: DshContext
  agent: Agent
  questions: readonly string[]
  signal?: AbortSignal
  timeoutMs?: number
}

export interface AskOutcome {
  ok: boolean
  answers: string[]
  reason: 'answered' | 'timeout' | 'unavailable' | 'cancelled'
}

/** 把问题交给宿主问答服务；超时/不可用/取消都返回 ok=false，绝不卡死 */
export async function askClarification(deps: AskDeps): Promise<AskOutcome> {
  const questions = deps.questions.map((item) => item.trim()).filter(Boolean).slice(0, 3)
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
      questions: questions.map((text, index) => ({ id: `q${index + 1}`, question: text })),
    })
    const list = Array.isArray(answer?.answers) ? answer.answers : []
    const values = questions.map((_, index) => {
      const item = list.find((entry) => entry.id === `q${index + 1}`) ?? list[index]
      if (!item) return ''
      const custom = typeof item.custom === 'string' ? item.custom.trim() : ''
      const selected = Array.isArray(item.selected) ? item.selected.join('、').trim() : ''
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
export function spliceAnswers(task: string, questions: readonly string[], answers: readonly string[]): string {
  const lines = questions.map((question, index) => {
    const answer = (answers[index] ?? '').trim()
    return `Q${index + 1}: ${question}\nA${index + 1}: ${answer || '（未回答）'}`
  })
  return `${task}\n\n【用户补充确认】\n${lines.join('\n')}`
}