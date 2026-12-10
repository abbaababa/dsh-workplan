// 模型结构化输出的解析层（9.1.0 第五次全量重写）。
//
// 模型返回的"JSON"经常夹着解释、示例和代码围栏，正文里还可能带引用标记。
// 这一层只做三件事，且每件都必须守住：
//   1. 全文里只挑**最后一份**类型匹配、能完整解析的 JSON（示例往往在前，答案在后）。
//   2. 类型不合要求就当作没有——字符串不冒充数字、对象不冒充数组、脏值不冒充成功。
//   3. 解析失败返回 null 或空集合，绝不拼出半个对象让上层误判。
//
// 为什么不复用 core/text.ts 的 extractJson：那个函数只找"最后一个任意 JSON"，
// 这里必须分别锁定"最后一个对象"和"最后一个数组"；否则答案后面附带的一个数组
// 会把前面合法的对象整份顶掉。为此扫描器独立实现，字符串内部的括号要整体跳过。

export type JsonRecord = Record<string, unknown>

/** 解析前统一抹掉的不可见字符：BOM、零宽空格、零宽连接符等 */
const INVISIBLE_CHARS = /[\u0000\u200b-\u200d\ufeff]/g

/** 整段围栏：```json ... ```；只剥最外层的一对，内层结构交给扫描器 */
const FENCE = /^```(?:[a-zA-Z0-9_-]+)?\s*\n([\s\S]*?)\n?```\s*$/

const STRING_LIMIT = 2_000
const ARRAY_ITEMS = 20
const ARRAY_STRING_LIMIT = 200

/** 去掉整段代码围栏；不是"整段围栏"就原样返回，不做猜测式清理 */
function unwrapFence(text: string): string {
  const trimmed = text.trim()
  const fenced = FENCE.exec(trimmed)
  return fenced?.[1]?.trim() ?? trimmed
}

/**
 * 从 start 位置的 `{` 或 `[` 出发，找与之配对的收尾下标。
 * 字符串内的括号与转义引号必须整体跳过，否则 `{"a":"}"}` 会被提前截断。
 */
function matchingEnd(source: string, start: number): number | null {
  const opener = source.charAt(start)
  if (opener !== '{' && opener !== '[') return null
  const closer = opener === '{' ? '}' : ']'
  let depth = 0
  let quoted = false
  let escaping = false
  let cursor = start
  while (cursor < source.length) {
    const char = source.charAt(cursor)
    if (quoted) {
      if (escaping) escaping = false
      else if (char === '\\') escaping = true
      else if (char === '"') quoted = false
    } else if (char === '"') {
      quoted = true
    } else if (char === opener) {
      depth += 1
    } else if (char === closer) {
      depth -= 1
      if (depth === 0) return cursor
    }
    cursor += 1
  }
  return null
}

interface Chosen {
  start: number
  end: number
  value: unknown
}

/** 已选中的片段是否把候选整个包住（内层结构不可能是最终答案） */
function nestedInside(index: number, end: number, chosen: Chosen): boolean {
  return index > chosen.start && end <= chosen.end
}

/** 下一个候选起点：只关心 `{` 与 `[`，其它字符整段跳过 */
function nextOpener(source: string, from: number): number {
  let cursor = from
  while (cursor < source.length) {
    const char = source.charAt(cursor)
    if (char === '{' || char === '[') return cursor
    cursor += 1
  }
  return -1
}

/**
 * 扫描全文，返回"最后一个被 accept 认可的完整 JSON"。
 *
 * 两条规则缺一不可：
 *   - 嵌套：命中外层候选后，落在它内部的位置直接跳过，避免把内层对象当答案；
 *   - 脏片段：解析失败的片段只是噪声，继续向后找，不能因此放弃后面的真答案。
 */
function lastAccepted(text: string, accept: (value: unknown) => boolean): unknown {
  if (typeof text !== 'string' || text.length === 0) return null
  const source = unwrapFence(text.replace(INVISIBLE_CHARS, ''))
  let chosen: Chosen | null = null
  let cursor = nextOpener(source, 0)
  while (cursor >= 0) {
    const end = matchingEnd(source, cursor)
    if (end === null) {
      cursor = nextOpener(source, cursor + 1)
      continue
    }
    if (chosen !== null && nestedInside(cursor, end, chosen)) {
      cursor = nextOpener(source, cursor + 1)
      continue
    }
    let value: unknown
    try {
      value = JSON.parse(source.slice(cursor, end + 1)) as unknown
    } catch {
      // 正文里的花括号、半截 JSON 都不是候选，继续向后找
      cursor = nextOpener(source, cursor + 1)
      continue
    }
    if (accept(value)) chosen = { start: cursor, end, value }
    cursor = nextOpener(source, cursor + 1)
  }
  return chosen?.value ?? null
}

/** 对象判定：非 null、非数组的 object */
function isRecordShape(candidate: unknown): boolean {
  return !!candidate && typeof candidate === 'object' && !Array.isArray(candidate)
}

/** 解析成对象：最后一个合法 JSON 若是数组/标量，返回 null（不硬凑） */
export function parseJsonObject(text: string): JsonRecord | null {
  const value = lastAccepted(text, isRecordShape)
  return value === null ? null : (value as JsonRecord)
}

/** 解析成数组：最后一个合法 JSON 若不是数组，返回 null */
export function parseJsonArray(text: string): unknown[] | null {
  const value = lastAccepted(text, (candidate) => Array.isArray(candidate))
  return Array.isArray(value) ? value : null
}

/** 上限归一：必须是正的有限数，否则用兜底值 */
function limitOf(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}

/** 非空字符串；超长时按上限截断（截断确定，调用方拿到的长度可预期） */
export function readString(value: unknown, maxLength = STRING_LIMIT): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!text) return null
  const limit = limitOf(maxLength, STRING_LIMIT)
  return text.length <= limit ? text : text.slice(0, limit)
}

/**
 * 数字：类型不对（字符串、null、布尔、NaN、Infinity）一律给 fallback。
 * 不做"字符串转数字"的猜测：类型不对就是没有，免得把"约 80 分"解析成 80。
 */
export function readNumber(value: unknown, fallback = 0): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return value
}

/** 布尔：只认真正的 true/false，其余给 fallback */
export function readBoolean(value: unknown, fallback = false): boolean {
  return typeof value === 'boolean' ? value : fallback
}

/** 字符串数组：非字符串项、空串、重复项全部丢掉（保留原有顺序） */
export function readStringArray(value: unknown, maxItems = ARRAY_ITEMS, maxLength = ARRAY_STRING_LIMIT): string[] {
  if (!Array.isArray(value)) return []
  const limit = limitOf(maxItems, ARRAY_ITEMS)
  const result: string[] = []
  const seen = new Set<string>()
  const upper = Math.min(value.length, limit)
  for (let index = 0; index < upper; index += 1) {
    const text = readString(value[index], maxLength)
    if (!text || seen.has(text)) continue
    seen.add(text)
    result.push(text)
  }
  return result
}

/** 对象数组：数组、标量、null 这些项一律丢掉 */
export function readObjectArray(value: unknown, maxItems = ARRAY_ITEMS): JsonRecord[] {
  if (!Array.isArray(value)) return []
  const limit = limitOf(maxItems, ARRAY_ITEMS)
  const result: JsonRecord[] = []
  const upper = Math.min(value.length, limit)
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
