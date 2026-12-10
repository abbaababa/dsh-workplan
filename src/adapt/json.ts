// 结构化输出解析（9.1.0 第二次全量重写）。
//
// 模型返回的"JSON"经常夹着解释文字、示例、代码围栏。这里的纪律只有三条：
//   1. 只认**最后一个**能完整解析的 JSON（示例在前、答案在后；正文里的 [1] 引用不会被误抓）。
//   2. 字段类型不对一律按"没有"处理——绝不把字符串当数字、把对象当数组、把脏值当成功。
//   3. 解析不出来就返回 null / 空集合，绝不编造半个对象让调用方以为拿到了结果。
//
// 为什么自带扫描器而不复用 core/text.ts：JSON 的"最后一个对象"与"最后一个数组"是
// 两种不同的选择（text 里的 extractJson 只给最后一个任意 JSON），这里必须分得清，
// 否则 parseJsonObject 会因为在末尾看到一个数组而把前面合法对象整份丢掉。

export type JsonRecord = Record<string, unknown>

/** JSON 允许出现的空字符：解析前统一去掉 BOM 与零宽字符 */
const INVISIBLE = /[\u0000\u200b-\u200d\ufeff]/g

/** 去掉整段 ```json 围栏（只去最外层一对，内层花括号照旧交给扫描器） */
function stripFence(text: string): string {
  const trimmed = text.trim()
  const fence = /^```(?:[a-zA-Z0-9_-]+)?\s*\n([\s\S]*?)\n?```\s*$/.exec(trimmed)
  return fence?.[1]?.trim() ?? trimmed
}

/**
 * 从 start 位置的 `{` / `[` 开始，找到配对的收尾位置。
 * 字符串内的括号、转义引号都必须跳过，否则 `{"a":"}"}` 会被截断。
 */
function matchBalanced(source: string, start: number): number | null {
  const opener = source.charAt(start)
  if (opener !== '{' && opener !== '[') return null
  const closer = opener === '{' ? '}' : ']'
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = start; index < source.length; index += 1) {
    const char = source.charAt(index)
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') {
      inString = true
      continue
    }
    if (char === opener) depth += 1
    else if (char === closer) {
      depth -= 1
      if (depth === 0) return index
    }
  }
  return null
}

interface Candidate {
  start: number
  end: number
  value: unknown
}

/**
 * 扫描文本里所有"能解析且类型正确"的候选值，返回最后一个。
 * 嵌套：外层合法时，内层一定被包含，直接跳过（否则会取到 `{"a":{"b":1}}` 的内层）。
 * 脏数据：解析失败的片段不算候选，继续往后找。
 */
function lastCandidate(text: string, accept: (value: unknown) => boolean): unknown | null {
  if (typeof (text as unknown) !== 'string' || text.length === 0) return null
  const source = stripFence(text.replace(INVISIBLE, ''))
  let best: Candidate | null = null
  for (let index = 0; index < source.length; index += 1) {
    const char = source.charAt(index)
    if (char !== '{' && char !== '[') continue
    const end = matchBalanced(source, index)
    if (end === null) continue
    // 已经找到的外层候选覆盖了当前位置：内层没有意义
    if (best && index > best.start && end <= best.end) continue
    const slice = source.slice(index, end + 1)
    let value: unknown
    try {
      value = JSON.parse(slice) as unknown
    } catch {
      // 这一段不是合法 JSON（可能是正文里的花括号）：继续找下一段
      continue
    }
    if (!accept(value)) continue
    best = { start: index, end, value }
  }
  return best?.value ?? null
}

/** 解析成对象；最后一个合法 JSON 不是对象（数组/标量）时返回 null */
export function parseJsonObject(text: string): JsonRecord | null {
  const value = lastCandidate(
    text,
    (candidate) => !!candidate && typeof candidate === 'object' && !Array.isArray(candidate),
  )
  return value === null ? null : (value as JsonRecord)
}

/** 解析成数组；最后一个合法 JSON 不是数组时返回 null */
export function parseJsonArray(text: string): unknown[] | null {
  const value = lastCandidate(text, (candidate) => Array.isArray(candidate))
  return Array.isArray(value) ? value : null
}

/** 非空字符串；超长截断（不静默：调用方拿到的就是被截断后的值，长度可预期） */
export function readString(value: unknown, maxLength = 2_000): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!text) return null
  const limit = Number.isFinite(maxLength) && maxLength > 0 ? Math.floor(maxLength) : 2_000
  return text.length <= limit ? text : text.slice(0, limit)
}

/**
 * 数字；类型不对（字符串、null、布尔、NaN、Infinity）一律返回 fallback。
 * 不做"字符串转数字"的猜测：类型不对就是没有，避免把"约 80 分"解析成 80。
 */
export function readNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

/** 布尔；只有真正的 true/false 才算，其余返回 fallback */
export function readBoolean(value: unknown, fallback = false): boolean {
  return typeof value === 'boolean' ? value : fallback
}

/** 字符串数组：非字符串项、空串、重复项都丢弃 */
export function readStringArray(value: unknown, maxItems = 20, maxLength = 200): string[] {
  if (!Array.isArray(value)) return []
  const limit = Number.isFinite(maxItems) && maxItems > 0 ? Math.floor(maxItems) : 20
  const result: string[] = []
  const seen = new Set<string>()
  for (const item of value.slice(0, limit)) {
    const text = readString(item, maxLength)
    if (!text || seen.has(text)) continue
    seen.add(text)
    result.push(text)
  }
  return result
}

/** 对象数组：非对象项（数组/标量/null）丢弃 */
export function readObjectArray(value: unknown, maxItems = 20): JsonRecord[] {
  if (!Array.isArray(value)) return []
  const limit = Number.isFinite(maxItems) && maxItems > 0 ? Math.floor(maxItems) : 20
  const result: JsonRecord[] = []
  for (const item of value.slice(0, limit)) {
    if (item && typeof item === 'object' && !Array.isArray(item)) result.push(item as JsonRecord)
  }
  return result
}

/** 枚举：大小写不敏感；不在允许集合里就是 null（不猜近义词） */
export function readEnum<T extends string>(value: unknown, allowed: readonly T[]): T | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  if (!normalized) return null
  for (const candidate of allowed) {
    if (candidate.toLowerCase() === normalized) return candidate
  }
  return null
}

/** 从多个候选键里取第一个非空字符串（兼容模型换字段名的习惯） */
export function pickString(record: JsonRecord, keys: readonly string[], maxLength = 2_000): string | null {
  if (!record || typeof record !== 'object') return null
  for (const key of keys) {
    const text = readString(record[key], maxLength)
    if (text) return text
  }
  return null
}

/** 从多个候选键里取第一个数组；都不是数组就返回空数组 */
export function pickArray(record: JsonRecord, keys: readonly string[]): unknown[] {
  if (!record || typeof record !== 'object') return []
  for (const key of keys) {
    const value = record[key]
    if (Array.isArray(value)) return value
  }
  return []
}
