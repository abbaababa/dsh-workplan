// 协议适配：同一个请求，按模型的"脾气"改写成它听得懂的样子。
// 这不是兜底，是主路径——免费模型也能被调教到可用，靠的就是这一层。

import type { LlmMessage, LlmStreamOptions } from '../core/dsh-types.js'
import { failure } from '../core/errors.js'
import type { Failure } from '../core/errors.js'
import { ok, fail } from '../core/result.js'
import type { Result } from '../core/result.js'
import { clampText, estimateTokens, extractJson, oneLine, stripCodeFence } from '../core/text.js'
import type { ModelCapability } from './capability.js'
import { chooseEffort, suggestMaxTokens } from './capability.js'
import type { ModelQuirks } from './registry.js'

export type Protocol = 'native' | 'json-text' | 'simple-lines'

const JSON_ONLY = '只输出一个 JSON 对象：不要解释、不要 Markdown 代码块、不要在 JSON 前后加任何文字。'
const SIMPLE_LINES = '按行输出，每行写成「键: 值」；列表用 | 分隔（例如：gaps: 甲 | 乙）。不要使用 JSON 括号。'
const THINK_HINT = '回答前先在脑中列要点，再给最终结论；不要输出思考过程。'

export interface AdaptInput {
  options: LlmStreamOptions
  capability: ModelCapability
  quirks?: Partial<ModelQuirks>
  /** 本次允许的输入 token 上限；为空表示只按模型上下文窗口的 70% 计算 */
  maxInputTokens?: number
}

export interface AdaptResult {
  options: LlmStreamOptions
  protocol: Protocol
  notes: string[]
}

function cloneMessages(messages: readonly LlmMessage[]): LlmMessage[] {
  return messages.map((message) => ({
    role: message.role,
    content: message.content.map((part) => ({ ...part })),
  }))
}

function textOf(message: LlmMessage): string {
  return message.content
    .map((part) => (part.type === 'text' && typeof (part as { text?: unknown }).text === 'string' ? (part as { text: string }).text : ''))
    .join('\n')
}

function withText(message: LlmMessage, text: string): LlmMessage {
  return { role: message.role, content: [{ type: 'text', text }] }
}

/** 估算一个完整请求的输入 token */
export function countOptionsTokens(options: Pick<LlmStreamOptions, 'messages' | 'system'>): number {
  let total = options.system ? estimateTokens(options.system) : 0
  for (const message of options.messages) total += estimateTokens(textOf(message)) + 4
  return total
}

/**
 * 上下文压缩：保留"最前面的任务说明"和"最后一条问题"，中间超长部分截断并显式标注。
 * 绝不静默丢内容——被截断的部分会写明"已截断 N 字符"。
 */
export function compactMessages(messages: readonly LlmMessage[], maxChars: number): LlmMessage[] {
  const cloned = cloneMessages(messages)
  const total = cloned.reduce((sum, message) => sum + textOf(message).length, 0)
  if (total <= maxChars || cloned.length === 0) return cloned

  if (cloned.length <= 2) {
    const half = Math.max(200, Math.floor(maxChars / cloned.length))
    return cloned.map((message) => withText(message, clampText(textOf(message), half, '上下文超限已截断')))
  }

  const first = cloned[0]
  const last = cloned[cloned.length - 1]
  if (!first || !last) return cloned
  const head = Math.floor(maxChars * 0.45)
  const tail = Math.floor(maxChars * 0.45)
  const middleCount = cloned.length - 2
  const compacted: LlmMessage[] = [
    withText(first, clampText(textOf(first), head, '上下文超限已截断')),
    { role: 'user', content: [{ type: 'text', text: `（中间 ${middleCount} 段历史因上下文长度限制被省略）` }] },
    withText(last, clampText(textOf(last), tail, '上下文超限已截断')),
  ]
  return compacted
}

function appendInstruction(message: LlmMessage, instruction: string): LlmMessage {
  const text = textOf(message)
  return withText(message, `${text}\n\n${instruction}`)
}

export function adaptRequest(input: AdaptInput): AdaptResult {
  const notes: string[] = []
  const capability = input.capability
  const quirks = input.quirks ?? {}
  const options: LlmStreamOptions = { ...input.options, messages: cloneMessages(input.options.messages) }

  // 1) system 角色：不支持就合并进第一条消息，而不是让请求 400
  const noSystem = capability.supportsSystemRole === false || quirks.noSystemRole === true
  if (noSystem && options.system) {
    const system = options.system
    delete options.system
    const first = options.messages[0]
    if (first) {
      options.messages[0] = withText(first, `【系统要求】\n${system}\n\n【用户内容】\n${textOf(first)}`)
    } else {
      options.messages.push({ role: 'user', content: [{ type: 'text', text: `【系统要求】\n${system}` }] })
    }
    notes.push('模型不认 system 角色：已合并进用户消息')
  }

  // 2) 推理等级：不支持就不传参数，改用提示词引导
  const wantsEffort = options.reasoningEffort !== undefined
  if (wantsEffort) {
    // 已经学到"这个模型不认推理参数"时，无论能力来源如何都必须去掉
    const chosen = quirks.noReasoning === true ? undefined : chooseEffort(capability, options.reasoningEffort)
    if (chosen === undefined) {
      delete options.reasoningEffort
      notes.push('模型不支持推理等级参数：已改为提示词引导')
      const last = options.messages[options.messages.length - 1]
      if (last) options.messages[options.messages.length - 1] = appendInstruction(last, THINK_HINT)
    } else {
      options.reasoningEffort = chosen
    }
  }

  // 3) 工具：本插件内部调用不传工具；若调用方传了而模型不支持，明确去掉
  if ((capability.supportsTools === false || quirks.noToolCalling === true) && options.tools) {
    delete options.tools
    delete options.toolHistory
    delete options.toolChoice
    notes.push('模型不支持工具调用：已改用纯文本输出')
  }

  // 4) 输出额度：不支持 max_tokens 就去掉；支持就按上下文与模型上限收紧
  if (options.maxTokens !== undefined) {
    if (capability.supportsMaxTokens === false || quirks.noMaxTokens === true) {
      delete options.maxTokens
      notes.push('模型不支持输出额度参数：已去掉')
    } else {
      const estimatedInput = countOptionsTokens(options)
      options.maxTokens = suggestMaxTokens(capability, options.maxTokens, estimatedInput)
    }
  }

  // 5) 上下文：超预算就压缩（保留首尾、中间显式标注）
  const budget =
    input.maxInputTokens ??
    (capability.contextWindow > 0 ? Math.floor(capability.contextWindow * 0.7) : undefined)
  if (budget !== undefined && budget > 0) {
    const estimated = countOptionsTokens(options)
    if (estimated > budget) {
      const maxChars = Math.max(800, Math.floor(budget * 1.6))
      options.messages = compactMessages(options.messages, maxChars)
      notes.push(`输入超出预算（约 ${estimated} tokens）：已压缩上下文`)
    }
  }

  // 6) 输出协议：能原生结构化就用原生，否则用 JSON 文本或更简单的逐行格式
  let protocol: Protocol = 'native'
  if (quirks.prefersSimpleLines === true) protocol = 'simple-lines'
  else if (capability.supportsStructuredOutput === false || quirks.noJsonMode === true) protocol = 'json-text'

  if (protocol !== 'native') {
    const instruction = protocol === 'simple-lines' ? SIMPLE_LINES : JSON_ONLY
    const last = options.messages[options.messages.length - 1]
    if (last) options.messages[options.messages.length - 1] = appendInstruction(last, instruction)
    else options.messages.push({ role: 'user', content: [{ type: 'text', text: instruction }] })
    notes.push(protocol === 'simple-lines' ? '模型 JSON 不稳：已改用逐行键值格式' : '模型不支持结构化输出：已改写为 JSON 文本协议')
  }

  return { options, protocol, notes }
}

function repairJson(text: string): string | null {
  const extracted = extractJson(text) ?? stripCodeFence(text)
  if (!extracted) return null
  return extracted
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/,\s*([}\]])/g, '$1')
    .replace(/([{,]\s*)([A-Za-z_][A-Za-z0-9_]*)(\s*:)/g, '$1"$2"$3')
}

function parseSimpleLines(text: string): Record<string, unknown> | null {
  const result: Record<string, unknown> = {}
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim().replace(/^[-*]\s*/, '')
    if (!line) continue
    const match = /^["']?([A-Za-z_][A-Za-z0-9_]*)["']?\s*[:：]\s*(.*)$/.exec(line)
    if (!match) continue
    const key = String(match[1])
    const value = String(match[2] ?? '').trim()
    if (value.includes('|')) {
      result[key] = value.split('|').map((item) => item.trim()).filter(Boolean)
    } else {
      result[key] = value
    }
  }
  return Object.keys(result).length > 0 ? result : null
}

/** 解析模型输出：JSON 优先，逐行键值兜底，失败给出可重试的失败码 */
export function parseStructured(text: string, protocol: Protocol): Result<Record<string, unknown>, Failure> {
  const trimmed = text.trim()
  if (!trimmed) return fail(failure('MODEL_BAD_OUTPUT', '模型返回空内容'))

  const direct = extractJson(trimmed)
  if (direct) {
    try {
      const parsed = JSON.parse(direct) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return ok(parsed as Record<string, unknown>)
      if (Array.isArray(parsed)) return ok({ items: parsed })
    } catch {
      // 继续走修复
    }
  }

  const repaired = repairJson(trimmed)
  if (repaired) {
    try {
      const parsed = JSON.parse(repaired) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return ok(parsed as Record<string, unknown>)
      if (Array.isArray(parsed)) return ok({ items: parsed })
    } catch {
      // 继续走逐行格式
    }
  }

  const lines = parseSimpleLines(trimmed)
  if (lines) return ok(lines)

  return fail(failure('MODEL_BAD_OUTPUT', `无法解析模型输出：${oneLine(trimmed, 120)}`))
}

// ── 取值助手：模型输出不可信，所有字段都要"宽进严出" ──────────────────────

export function readString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value.trim() : fallback
}

export function readNumber(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    const stripped = value.replace(/[^0-9.+-]/g, '')
    // 没有数字就别硬编成 0：0 是合法分数，会掩盖"模型没给出分数"这一事实
    if (!/[0-9]/.test(stripped)) return fallback
    const parsed = Number(stripped)
    if (Number.isFinite(parsed)) return parsed
  }
  return fallback
}

export function readBoolean(value: unknown, fallback = false): boolean {
  if (typeof value === 'boolean') return value
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase()
    if (['true', 'yes', 'y', '1', '通过', '是', '合格'].includes(normalized)) return true
    if (['false', 'no', 'n', '0', '不通过', '否', '不合格'].includes(normalized)) return false
  }
  if (typeof value === 'number') return value !== 0
  return fallback
}

export function readStringArray(value: unknown, maxItems = 20, maxChars = 400): string[] {
  const list: unknown[] = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[|；;、]/) : []
  const result: string[] = []
  for (const item of list) {
    const text = readString(typeof item === 'string' ? item : JSON.stringify(item))
    if (!text) continue
    result.push(clampText(text, maxChars))
    if (result.length >= maxItems) break
  }
  return result
}
