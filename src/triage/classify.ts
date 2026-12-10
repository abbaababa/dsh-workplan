// 难易判定：规则（零成本）→ 缓存 → 大模型（用你在会话里指定的模型与等级）。
// 失败时按"简单"处理：宁可少插手，也不要在简单对话里烧钱；
// 真需要计划时，主代理可以显式调用 dsh_workplan_plan 强制建计划。

import type { Failure } from '../core/errors.js'
import { clampText } from '../core/text.js'
import type { TriageResult } from '../core/types.js'
import { parseStructured, readNumber, readString } from '../adapt/protocol.js'
import type { TriageCache } from './cache.js'
import { normalizeTaskText, ruleTriage } from './rules.js'

export const TRIAGE_INSTRUCTION = [
  '判断下面的请求属于"简单任务"还是"复杂任务"。',
  '简单任务：一两句话就能答完，不需要读写文件，不需要多步骤或多个产物。',
  '复杂任务：需要多步骤、需要读写文件、需要多个产物、或需要专业分析与验证。',
  '只输出 JSON：{"kind":"simple|complex","confidence":0-1,"reason":"不超过30字"}',
].join('\n')

export interface ClassifyDeps {
  cache?: TriageCache
  /** 调用会话模型（由上层注入，triage 不关心模型细节） */
  callModel?: (prompt: string) => Promise<{ ok: true; text: string } | { ok: false; error: Failure }>
  /** 用于缓存键：provider/model */
  modelKey?: string
  rulesOnly?: boolean
}

export function parseTriagePayload(text: string): TriageResult | null {
  const parsed = parseStructured(text, 'json-text')
  if (!parsed.ok) return null
  const record = parsed.value
  const kindText = readString(record.kind ?? record.type ?? record.result).toLowerCase()
  const kind = kindText.includes('complex') || kindText.includes('复杂') ? 'complex' : kindText.includes('simple') || kindText.includes('简单') ? 'simple' : null
  if (!kind) return null
  const confidence = Math.max(0, Math.min(1, readNumber(record.confidence, 0.6)))
  const reason = readString(record.reason ?? record.why, '').slice(0, 60) || '模型判定'
  return { kind, confidence, reason, source: 'model' }
}

export async function classifyTask(rawText: string, deps: ClassifyDeps = {}): Promise<TriageResult> {
  const text = normalizeTaskText(rawText)
  const cacheKey = deps.cache && deps.modelKey ? deps.cache.keyFor(text, deps.modelKey) : null
  if (cacheKey) {
    const cached = deps.cache?.get(cacheKey)
    if (cached) return { ...cached, source: 'cache' }
  }

  const rule = ruleTriage(text)
  if (rule) {
    if (cacheKey) {
      deps.cache?.set(cacheKey, rule)
      deps.cache?.persist()
    }
    return rule
  }

  if (deps.rulesOnly || typeof deps.callModel !== 'function') {
    return { kind: 'simple', confidence: 0.3, reason: '规则拿不准且模型不可用，按简单处理', source: 'rule' }
  }

  const prompt = `${TRIAGE_INSTRUCTION}\n\n请求：${clampText(text, 800, '原文较长已截断')}`
  const answer = await deps.callModel(prompt)
  if (answer.ok) {
    const parsed = parseTriagePayload(answer.text)
    if (parsed) {
      if (cacheKey) {
        deps.cache?.set(cacheKey, parsed)
        deps.cache?.persist()
      }
      return parsed
    }
  }

  // 模型不可用或输出不可解析时的兜底：
  // 长文本几乎不可能是闲聊，按"复杂"处理；短文本才按"简单"静默跳过。
  // 先建计划并不等于自动执行：真正花 token 的是主代理决定 run 之后。
  if (text.length >= 120) {
    const reason = answer.ok ? '模型输出无法解析，按长文本视为复杂' : `判定模型不可用（${answer.error.code}），按长文本视为复杂`
    return { kind: 'complex', confidence: 0.35, reason, source: 'model' }
  }
  const reason = answer.ok ? '模型输出无法解析，按简单处理' : `判定模型不可用（${answer.error.code}），按简单处理`
  return { kind: 'simple', confidence: 0.25, reason, source: 'model' }
}
