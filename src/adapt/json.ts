// 结构化输出解析（9.1.0 第三次全量重写）。
//
// 模型交回来的"JSON"几乎从不干净：前后夹着解释、示例、代码围栏，甚至正文里还有 [1] 这类引用。
// 本模块的纪律只有三条，且一条都不许松：
//   1. 只认**最后一个**"能完整解析且类型对得上"的 JSON（示例在前、答案在后）。
//   2. 字段类型不对一律按"没有"处理——绝不把字符串当数字、把对象当数组、把脏值当成功。
//   3. 解析不出来就返回 null / 空集合，绝不编造半个对象让调用方误以为拿到了结果。
//
// 为什么自己带扫描器、不直接用 core/text.ts：那里的 extractJson 只回答"最后一个任意 JSON"，
// 而这里必须把"最后一个对象"和"最后一个数组"分开挑；否则文本末尾随便一个数组，
// 就会把前面本来合法的对象整份丢掉（旧实现正是这样丢结果的）。

export type JsonRecord = Record<string, unknown>

/** 解析前必须抹掉的不可见字符：BOM、零宽空格/连接符等 */
const INVISIBLE_CHARS = /[\u0000\u200b-\u200d\ufeff]/g

/** 整段围栏：```json ... ```；只剥最外层一对，内层花括号照旧交给扫描器 */
const FENCE = /^```(?:[a-zA-Z0-9_-]+)?\s*\n([\s\S]*?)\n?```\s*$/

const STRING_LIMIT = 2_000
const ARRAY_ITEMS = 20
const ARRAY_STRING_LIMIT = 200

/** 去掉最外层代码围栏；不是"整段围栏"就原样返回（不做猜测式清理） */
function unwrapFence(text: string): string {
  const trimmed = text.trim()
  const fenced = FENCE.exec(trimmed)
  return fenced?.[1]?.trim() ?? trimmed
}

/**
 * 从 start 处的 `{` 或 `[` 起，找到与它配对的收尾下标。
 * 字符串里的括号、转义引号必须整体跳过，否则 `{"a":"}"}` 会被提前截断。
 */
function closingIndex(source: string, start: number): number | null {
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
    if (char === opener) {
      depth += 1
      continue
    }
    if (char !== closer) continue
    depth -= 1
    if (depth === 0) return index
  }
  return null
}

/** 一个候选片段：起点、终点（含）、解析出来的值 */
interface Candidate {
  start: number
  end: number
  value: unknown
}

/**
 * 扫描全文，返回"最后一个被 accept 认可的完整 JSON"。
 *
 * 两条规则保证不会挑错：
 *   - 嵌套：一旦某个外层候选被认可，落在它内部的位置直接跳过（否则会拿到 `{"a":{"b":1}}` 的内层）；
 *   - 脏片段：解析失败的片段不算候选，继续往后找，绝不因为它就放弃后面的真答案。
 */
function scanLastAccepted(text: string, accept: (value: unknown) => boolean): unknown {
  if (typeof text !== 'string' || text.length === 0) return null
  const source = unwrapFence(text.replace(INVISIBLE_CHARS, ''))
  let chosen: Candidate | null = null
  for (let index = 0; index < source.length; index += 1) {
    const char = source.charAt(index)
    if (char !== '{' && char !== '[') continue
    const end = closingIndex(source, index)
    if (end === null) continue
    // 已经选中的候选把它整个包住了：内层不可能是"最终答案"
    if (chosen !== null && index > chosen.start && end <= chosen.end) continue
    let value: unknown
    try {
      value = JSON.parse(source.slice(index, end + 1)) as unknown
    } catch {
      // 正文里的花括号、半截 JSON：都不是候选，继续往后找
      continue
    }
    if (!accept(value)) continue
    chosen = { start: index, end, value }
  }
  return chosen?.value ?? null
}

/** 解析成对象：最后一个合法 JSON 若是数组/标量，返回 null（不硬凑） */
export function parseJsonObject(text: string): JsonRecord | null {
  const value = scanLastAccepted(text, (candidate) => !!candidate && typeof candidate === 'object' && !Array.isArray(candidate))
  return value === null ? null : (value as JsonRecord)
}

/** 解析成数组：最后一个合法 JSON 若不是数组，返回 null */
export function parseJsonArray(text: string): unknown[] | null {
  const value = scanLastAccepted(text, (candidate) => Array.isArray(candidate))
  return Array.isArray(value) ? value : null
}

function limitOf(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}

/** 非空字符串；超长按上限截断（截断是确定的，调用方拿到的长度可预期） */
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
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

/** 布尔：只有真正的 true/false 才算，其余给 fallback */
export function readBoolean(value: unknown, fallback = false): boolean {
  return typeof value === 'boolean' ? value : fallback
}

/** 字符串数组：非字符串项、空串、重复项统统丢掉（顺序保持原样） */
export function readStringArray(value: unknown, maxItems = ARRAY_ITEMS, maxLength = ARRAY_STRING_LIMIT): string[] {
  if (!Array.isArray(value)) return []
  const limit = limitOf(maxItems, ARRAY_ITEMS)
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

/** 对象数组：数组/标量/null 这些项一律丢掉 */
export function readObjectArray(value: unknown, maxItems = ARRAY_ITEMS): JsonRecord[] {
  if (!Array.isArray(value)) return []
  const limit = limitOf(maxItems, ARRAY_ITEMS)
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
