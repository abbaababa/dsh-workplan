// 意图判定：交给"用户指定的大模型"做语义判断，而不是靠关键词硬匹配。
// 机械规则只保留两个用途：① 省钱快速路径（明显问候/空消息）② 模型不可用时的兜底。
//
// 判定结果只有三类：
//   ask   —— 需要先向用户确认（用户明确要求先问，或任务确实信息不足）
//   meta  —— 在讨论/抱怨插件本身，不是在提任务
//   clear —— 信息足够，可以直接拆解执行

import type { Failure } from '../core/errors.js'
import { fail, ok } from '../core/result.js'
import type { Result } from '../core/result.js'
import { clampText } from '../core/text.js'
import { parseStructured, readString, readStringArray } from '../adapt/protocol.js'

export type IntentKind = 'ask' | 'meta' | 'clear'

export interface IntentResult {
  kind: IntentKind
  questions: string[]
  reason: string
  source: 'model' | 'fallback'
}

export const INTENT_INSTRUCTION = [
  '判断这条用户消息属于哪一类，只输出 JSON：',
  '{"kind":"ask|meta|clear","questions":["需要问用户的问题"],"reason":"不超过30字"}',
  'ask：用户明确要求"不清楚先问/确认后再开始"，或者任务信息确实不足、不确认就做不好；',
  'meta：用户在讨论、抱怨或要求修改插件本身，不是提出一项任务；',
  'clear：信息足够，可以直接开始做。',
  'questions 只在 ask 时填写，最多 3 条，必须是具体问题，不要写空话。',
].join('\n')

export function parseIntentPayload(text: string): IntentResult | null {
  const parsed = parseStructured(text, 'json-text')
  if (!parsed.ok) return null
  const record = parsed.value
  const raw = readString(record.kind ?? record.type ?? record.intent).toLowerCase()
  const kind: IntentKind | null = raw.includes('ask') || raw.includes('问')
    ? 'ask'
    : raw.includes('meta') || raw.includes('插件') || raw.includes('元')
      ? 'meta'
      : raw.includes('clear') || raw.includes('直接') || raw.includes('执行')
        ? 'clear'
        : null
  if (!kind) return null
  const questions = kind === 'ask' ? readStringArray(record.questions ?? record.qs, 3, 200) : []
  const reason = readString(record.reason ?? record.why, '').slice(0, 60) || '模型判定'
  return { kind, questions, reason, source: 'model' }
}

export interface IntentDeps {
  /** 调用会话模型（由上层注入，intent 不关心模型细节） */
  callModel?: (prompt: string) => Promise<{ ok: true; text: string } | { ok: false; error: Failure }>
  /** 机械兜底：模型不可用时用规则给出 ask/clear */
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

  // 模型不可用/输出不可解析：退回机械规则（并如实标注来源）
  if (deps.fallback) return { ...deps.fallback(text), source: 'fallback' }
  return { kind: 'clear', questions: [], reason: '没有可用的判定器，按直接执行处理', source: 'fallback' }
}
