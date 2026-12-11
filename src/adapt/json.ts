// 模型结构化输出解析层（兼容层源码重写；对外契约不变）。
//
// 这层的唯一职责：从一段"混着解释、示例、代码围栏"的模型正文里，认出**哪一段才是答案**。
// 三条规则：
//   1) 取"最后一个、类型匹配、能完整解析"的 JSON —— 示例一般在前，答案在后；
//   2) 类型精确匹配：对象不冒充数组、数组不冒充对象、半截 JSON 不冒充成功；
//   3) 解析不出来就返回 null / 空集合，绝不拼半个对象交给上层。
//
// 与 core/text.ts 的 extractJson 分工不同：那边只找"最后一个任意 JSON"，
// 这边要分别锁定"最后一个对象"和"最后一个数组"，否则答案后面跟一个数组，
// 会把前面合法的对象整份顶掉。
//
// 实现要点（重写版）：
//   - 先把不可见字符与最外层代码围栏剥掉，再逐字符扫描；
//   - 扫描时只把 `{`/`[` 当作候选起点，用"引号感知 + 深度计数"找配对闭括号；
//   - 候选落在已选中答案的内部就跳过（那只是同一段答案的碎片）；
//   - 解析失败的片段只当噪声，继续往后找，绝不因此放弃后面的真答案。

export type JsonRecord = Record<string, unknown>

/** 解析前统一抹掉的不可见字符：BOM、零宽空格、零宽连接符等 */
const INVISIBLE = /[\u0000\u200b-\u200d\ufeff]/g

/** 整段代码围栏：```json … ```；只剥最外层的一对，内部结构交给扫描器 */
const WHOLE_FENCE = /^```(?:[a-zA-Z0-9_-]+)?\s*\n([\s\S]*?)\n?```\s*$/

/** 单个字符串默认上限；超长按上限截断（确定，不随机） */
const STRING_LIMIT = 2_000
/** 数组默认取前多少项 */
const ITEMS_LIMIT = 20
/** 数组内单个字符串默认上限 */
const ITEM_LIMIT = 200
/** 括号配对扫描的初值：深度从 1 开始（起点本身算一层） */
const INITIAL_DEPTH = 1

/* ── 一、清洗：去不可见字符与整段围栏 ─────────────────────────────── */

/** 去掉整段围栏；不是"整段围栏"就原样返回，不做猜测式清理 */
function stripWholeFence(text: string): string {
  const trimmed = text.trim()
  const fenced = WHOLE_FENCE.exec(trimmed)
  return fenced?.[1]?.trim() ?? trimmed
}

/** 非字符串输入按空串处理：调用方可能来自旧版本/外部脚本 */
function cleanSource(text: unknown): string {
  if (typeof text !== 'string' || text.length === 0) return ''
  return stripWholeFence(text.replace(INVISIBLE, ''))
}

/* ── 二、配对闭括号：字符串里的括号不算结构 ───────────────────────── */

/**
 * 从 start（指向 `{` 或 `[`）出发，返回配对闭括号的下标；找不到返回 -1。
 * 字符串内部的括号与转义引号必须整体跳过，否则 `{"a":"}"}` 会被提前截断。
 */
function matchingEnd(source: string, start: number): number {
  const opener = source.charAt(start)
  if (opener !== '{' && opener !== '[') return -1
  const closer = opener === '{' ? '}' : ']'
  let depth = INITIAL_DEPTH
  let inString = false
  let escaped = false

  for (let cursor = start + 1; cursor < source.length; cursor += 1) {
    const char = source.charAt(cursor)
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
    if (char === closer) {
      depth -= 1
      if (depth === 0) return cursor
    }
  }
  return -1
}

/* ── 三、扫描：取最后一个被认可的可解析候选 ───────────────────────── */

/** 已选中的候选：起止下标与解析后的值 */
interface Selected {
  start: number
  end: number
  value: unknown
}

/** 解析一段候选文本；失败返回"没有值"而不是抛出去 */
function parseCandidate(text: string): { ok: boolean; value: unknown } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown }
  } catch {
    return { ok: false, value: null }
  }
}

/**
 * 逐字符扫描，返回"最后一个被 accept 认可、且不在已选答案内部"的解析结果。
 *
 * 为什么不跳过候选内部：模型可能先吐一个坏对象，再在里面/后面吐一个合法答案，
 * 逐个开括号试解析才能把"坏片段里的好答案"捞出来；代价只是文本长度级的开销。
 */
function lastAccepted(source: string, accept: (value: unknown) => boolean): unknown {
  if (source.length === 0) return null
  let chosen: Selected | null = null

  for (let cursor = 0; cursor < source.length; cursor += 1) {
    const char = source.charAt(cursor)
    if (char !== '{' && char !== '[') continue

    const end = matchingEnd(source, cursor)
    if (end < 0) continue

    // 内层不算：命中外层候选后，落在它内部的起点只是同一段答案的碎片
    if (chosen !== null && cursor > chosen.start && end <= chosen.end) continue

    const parsed = parseCandidate(source.slice(cursor, end + 1))
    if (!parsed.ok || !accept(parsed.value)) continue
    chosen = { start: cursor, end, value: parsed.value }
  }

  return chosen === null ? null : chosen.value
}

/** 对象判定：非 null、非数组的 object */
function isJsonObject(value: unknown): boolean {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** 数组判定：真正的数组（null 不算） */
function isJsonArray(value: unknown): boolean {
  return Array.isArray(value)
}

/** 解析成对象：最后一个合法 JSON 若不是对象，返回 null（不硬凑） */
export function parseJsonObject(text: string): JsonRecord | null {
  const value = lastAccepted(cleanSource(text), isJsonObject)
  return isJsonObject(value) ? (value as JsonRecord) : null
}

/** 解析成数组：最后一个合法 JSON 若不是数组，返回 null */
export function parseJsonArray(text: string): unknown[] | null {
  const value = lastAccepted(cleanSource(text), isJsonArray)
  return Array.isArray(value) ? value : null
}

/* ── 四、字段读取：类型不对就是"没有"，绝不猜 ─────────────────────── */

/** 上限归一：必须是正的有限数，否则用兜底值（避免 0 或负数把结果清空） */
function usableLimit(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}

/** 非空字符串；超长按上限截断（截断长度可预期，调用方不用二次校验） */
export function readString(value: unknown, maxLength = STRING_LIMIT): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!text) return null
  const limit = usableLimit(maxLength, STRING_LIMIT)
  return text.length <= limit ? text : text.slice(0, limit)
}

/**
 * 数字：只认真正的有限 number；字符串、null、布尔、NaN、Infinity 一律给 fallback。
 * 不做"字符串转数字"的猜测：类型不对就是没有，免得把"约 80 分"当成 80。
 */
export function readNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

/** 布尔：只认真正的 true/false，其余给 fallback */
export function readBoolean(value: unknown, fallback = false): boolean {
  return typeof value === 'boolean' ? value : fallback
}

/**
 * 字符串数组：非字符串项、空串、重复项全部丢掉（保留原有顺序）。
 * 只看前 maxItems 项：更后面的项即使合法也不再收，避免"跳过坏项后偷偷越界"。
 */
export function readStringArray(value: unknown, maxItems = ITEMS_LIMIT, maxLength = ITEM_LIMIT): string[] {
  if (!Array.isArray(value)) return []
  const limit = usableLimit(maxItems, ITEMS_LIMIT)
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
  const limit = usableLimit(maxItems, ITEMS_LIMIT)
  const upper = Math.min(value.length, limit)
  const result: JsonRecord[] = []
  for (let index = 0; index < upper; index += 1) {
    const item = value[index]
    if (isJsonObject(item)) result.push(item as JsonRecord)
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
