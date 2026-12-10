// 意图判定（9.1.0 重写）。
//
// 三类 + 一个"忽略"：
//   ask    —— 需要先向用户确认（用户明确要求先问，或任务确实信息不足）
//   meta   —— 在讨论/抱怨/要求修改插件本身，不是提任务
//   clear  —— 信息足够，可以直接拆解执行
//   ignore —— 不是任务（系统提醒、代理消息、空消息等），什么都不做
//
// 注意：这里只是"解析与兜底"。真正的判定由 service 调一次模型完成（合并难易+意图），
// 提示词在 classify.ts 的 ASSESS_INSTRUCTION 里；本文件保留独立的解析器以便单测与复用。

import type { Failure } from '../core/errors.js'
import type { Result } from '../core/result.js'
import { clampText } from '../core/text.js'
import { parseJsonObject, pickString, readStringArray } from '../adapt/json.js'

export type IntentKind = 'ask' | 'meta' | 'clear' | 'ignore'

export interface IntentResult {
  kind: IntentKind
  questions: string[]
  reason: string
  source: 'model' | 'fallback'
}

export const INTENT_INSTRUCTION = [
  '判断这条用户消息属于哪一类，只输出 JSON：',
  '{"kind":"ask|meta|clear","questions":["需要问用户的具体问题"],"reason":"不超过30字"}',
  'ask：用户明确要求"不清楚先问/确认后再开始"，或者任务信息确实不足、不确认就做不好；',
  'meta：用户在讨论、抱怨或要求修改插件本身，不是提出一项任务；',
  'clear：信息足够，可以直接开始做。',
  'questions 只在 ask 时填写，最多 3 条；每条必须指向任务里的具体内容，不许问"你要我问什么"这种空话。',
].join('\n')

const META_QUESTION = /(哪些地方需要我|你要我问|需要我先向你确认什么|告诉我要问什么|你想让我问)/

/** 校验"模型生成的问题"：必须是具体问题，且能对上任务内容 */
export function validateQuestions(questions: readonly string[], task: string): string[] {
  const text = task.toLowerCase()
  const accepted: string[] = []
  for (const raw of questions) {
    const question = raw.trim()
    if (question.length < 6 || question.length > 160) continue
    if (META_QUESTION.test(question)) continue
    // 至少要有一个 2 字以上的片段出现在任务里，避免"放之四海而皆准"的空问题
    const grams = new Set<string>()
    for (let index = 0; index + 2 <= question.length; index += 2) grams.add(question.slice(index, index + 2))
    let matched = false
    for (const gram of grams) {
      if (text.includes(gram.toLowerCase())) {
        matched = true
        break
      }
    }
    if (!matched) continue
    accepted.push(question)
    if (accepted.length >= 3) break
  }
  return accepted
}

export function parseIntentPayload(text: string): IntentResult | null {
  const record = parseJsonObject(text)
  if (!record) return null
  const raw = (pickString(record, ['kind', 'type', 'intent'], 20) ?? '').toLowerCase()
  const kind: IntentKind | null = raw.includes('ignore') || raw.includes('忽略')
    ? 'ignore'
    : raw.includes('ask') || raw.includes('问')
      ? 'ask'
      : raw.includes('meta') || raw.includes('插件') || raw.includes('元')
        ? 'meta'
        : raw.includes('clear') || raw.includes('直接') || raw.includes('执行')
          ? 'clear'
          : null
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

export async function classifyIntent(text: string, deps: IntentDeps = {}): Promise<IntentResult> {
  const key = deps.cacheKey
  if (key && deps.cache?.has(key)) return { ...(deps.cache.get(key) as IntentResult), source: 'model' }

  if (typeof deps.callModel === 'function') {
    const prompt = `${INTENT_INSTRUCTION}\n\n用户消息：\n${clampText(text, 800, '原文较长已截断')}`
    const answer = await deps.callModel(prompt)
    if (answer.ok) {
      const parsed = parseIntentPayload(answer.text)
      if (parsed) {
        if (key && deps.cache) deps.cache.set(key, parsed)
        return parsed
      }
    }
  }

  if (deps.fallback) return { ...deps.fallback(text), source: 'fallback' }
  return { kind: 'clear', questions: [], reason: '没有可用的判定器，按直接执行处理', source: 'fallback' }
}