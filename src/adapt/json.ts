// 模型结构化输出解析层（9.1.0 第六次全量重写）。
//
// 模型给出的"JSON"常常混着解释、示例和代码围栏，正文后还可能跟一段引用。
// 这一层只回答一个问题：**哪一段是答案**。规则只有三条：
//   1. 全文里挑"最后一个、类型匹配、能完整解析"的 JSON——示例通常在前，答案在后；
//   2. 类型只能精确匹配：字符串不冒充数字、对象不冒充数组、半截 JSON 不冒充成功；
//   3. 解析失败给 null / 空集合，绝不拼出半个对象交给上层。
//
// 与 core/text.ts 的 extractJson 分开实现的原因没变：那边只找"最后一个任意 JSON"，
// 这里必须分别锁定"最后一个对象"和"最后一个数组"；否则答案后面跟一个数组，
// 就会把前面合法的对象整份顶掉。扫描器按字符前进，字符串内部的括号整体跳过。

export type JsonRecord = Record<string, unknown>

/** 解析前统一抹掉的不可见字符：BOM、零宽空格、零宽连接符等 */
const INVISIBLE = /[\u0000\u200b-\u200d\ufeff]/g

/** 整段代码围栏：```json ... ```；只剥最外层的一对，内部结构交给扫描器 */
const WHOLE_FENCE = /^```(?:[a-zA-Z0-9_-]+)?\s*\n([\s\S]*?)\n?```\s*$/

/** 单个字符串的默认上限；超长按上限截断（确定，不随机） */
const STRING_LIMIT = 2_000
/** 数组默认取前多少项 */
const ITEMS_LIMIT = 20
/** 数组内单个字符串的默认上限 */
const ITEM_LIMIT = 200

/** 去掉整段围栏；不是"整段围栏"就原样返回，不做猜测式清理 */
function stripFence(text: string): string {
  const trimmed = text.trim()
  const fenced = WHOLE_FENCE.exec(trimmed)
  return fenced?.[1]?.trim() ?? trimmed
}

/**
 * 从 start 的 `{`/`[` 出发找配对的收尾下标（start 指向开括号）。
 * 字符串里的括号与转义引号必须整体跳过，否则 `{"a":"}"}` 会被提前截断。
 */
function closingIndexOf(source: string, start: number): number | null {
  const opener = source.charAt(start)
  if (opener !== '{' && opener !== '[') return null
  const closer = opener === '{' ? '}' : ']'
  let depth = 1
  let quoted = false
  let escaping = false
  for (let index = start + 1; index < source.length; index += 1) {
    const char = source.charAt(index)
    if (quoted) {
      if (escaping) escaping = false
      else if (char === '\\') escaping = true
      else if (char === '"') quoted = false
      continue
    }
    if (char === '"') quoted = true
    else if (char === opener) depth += 1
    else if (char === closer) {
      depth -= 1
      if (depth === 0) return index
    }
  }
  return null
}

/** 从 from 起找下一个候选开括号；找不到返回 -1（其它字符整段跳过） */
function nextOpener(source: string, from: number): number {
  for (let index = from; index < source.length; index += 1) {
    const char = source.charAt(index)
    if (char === '{' || char === '[') return index
  }
  return -1
}

interface Candidate {
  start: number
  end: number
  value: unknown
}

/**
 * 全文扫描，返回"最后一个被 accept 认可的完整 JSON"。
 *
 * 两个必须同时成立的细节：
 *   - 内层不算：命中外层候选后，落在它内部的起点直接跳过，内层对象不能顶替答案；
 *   - 脏片段不算：解析失败的片段只是噪声，继续往后找，不能因此放弃后面的真答案。
 */
function lastAccepted(text: string, accept: (value: unknown) => boolean): unknown {
  if (typeof text !== 'string' || text.length === 0) return null
  const source = stripFence(text.replace(INVISIBLE, ''))
  let chosen: Candidate | null = null
  let cursor = nextOpener(source, 0)
  while (cursor !== -1) {
    const end = closingIndexOf(source, cursor)
    if (end === null) {
      cursor = nextOpener(source, cursor + 1)
      continue
    }
    if (chosen !== null && cursor > chosen.start && end <= chosen.end) {
      cursor = nextOpener(source, cursor + 1)
      continue
    }
    let value: unknown
    try {
      value = JSON.parse(source.slice(cursor, end + 1)) as unknown
    } catch {
      cursor = nextOpener(source, cursor + 1)
      continue
    }
    if (accept(value)) chosen = { start: cursor, end, value }
    cursor = nextOpener(source, cursor + 1)
  }
  return chosen === null ? null : chosen.value
}

/** 对象判定：非 null、非数组的 object */
function looksLikeObject(value: unknown): boolean {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** 解析成对象：最后一个合法 JSON 若是数组/标量，返回 null（不硬凑） */
export function parseJsonObject(text: string): JsonRecord | null {
  const value = lastAccepted(text, looksLikeObject)
  return value === null ? null : (value as JsonRecord)
}

/** 解析成数组：最后一个合法 JSON 若不是数组，返回 null */
export function parseJsonArray(text: string): unknown[] | null {
  const value = lastAccepted(text, (candidate) => Array.isArray(candidate))
  return Array.isArray(value) ? value : null
}

/** 上限归一：必须是正的有限数，否则用兜底值（避免 0 或负数把结果清空） */
function positiveLimit(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}

/** 非空字符串；超长按上限截断（截断长度可预期，调用方不用二次校验） */
export function readString(value: unknown, maxLength = STRING_LIMIT): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!text) return null
  const limit = positiveLimit(maxLength, STRING_LIMIT)
  return text.length <= limit ? text : text.slice(0, limit)
}

/**
 * 数字：类型不对（字符串、null、布尔、NaN、Infinity）一律给 fallback。
 * 不做"字符串转数字"的猜测：类型不对就是没有，免得把"约 80 分"当成 80。
 */
export function readNumber(value: unknown, fallback = 0): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return value
}

/** 布尔：只认真正的 true/false，其余给 fallback */
export function readBoolean(value: unknown, fallback = false): boolean {
  return typeof value === 'boolean' ? value : fallback
}

/**
 * 字符串数组：非字符串项、空串、重复项全部丢掉（保留原有顺序）。
 * 只看前 maxItems 项：第 21 项之后即使合法也不再收，避免"跳过坏项后偷偷越界"。
 */
export function readStringArray(value: unknown, maxItems = ITEMS_LIMIT, maxLength = ITEM_LIMIT): string[] {
  if (!Array.isArray(value)) return []
  const limit = positiveLimit(maxItems, ITEMS_LIMIT)
  const upper = Math.min(value.length, limit)
  const seen = new Set<string>()
  const result: string[] = []
  for (let index = 0; index < upper; index += 1) {
    const text = readString(value[index], maxLength)
    if (!text || seen.has(text)) continue
    seen.add(text)
    result.push(text)
  }
  return result
}

/** 对象数组：数组、标量、null 这些项一律丢掉；同样只看前 maxItems 项 */
export function readObjectArray(value: unknown, maxItems = ITEMS_LIMIT): JsonRecord[] {
  if (!Array.isArray(value)) return []
  const limit = positiveLimit(maxItems, ITEMS_LIMIT)
  const upper = Math.min(value.length, limit)
  const result: JsonRecord[] = []
  for (let index = 0; index < upper; index += 1) {
    const item = value[index]
    if (item && typeof item === 'object' && !Array.isArray(item)) result.push(item as JsonRecord)
  }
  return result
}

/** 枚举：大小写不敏感；不在允许集合里就是 null（不猜近义词） */
export function readEnum<T extends string>(value: unknown, allowed: readonly T[]): T | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  if (!normalized) return null
  return allowed.find((candidate) => candidate.toLowerCase() === normalized) ?? null
}

/** 从多个候选键里取第一个非空字符串（兼容模型换字段名的习惯） */
export function pickString(record: JsonRecord, keys: readonly string[], maxLength = STRING_LIMIT): string | null {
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
