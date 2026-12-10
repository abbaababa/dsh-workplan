// 工具层基座（9.1.0 第五次全量重写，行为与上一版逐字节一致）。
//
// 宿主只负责把工具暴露给模型：参数校验、结果渲染、异常兜底、身份判定都在这一层完成。
// 五件事各归其位：
//   1. 校验：必填、类型、枚举、数组元素、数字范围，一条不合格就拒收，并把原因写成模型能懂的中文；
//   2. 归一：JSON 字符串参数、null/缺省、首尾空白、多余字段，统一成干净入参；
//   3. 渲染：压成紧凑 JSON，一个 token 都不浪费；
//   4. 兜底：execute 永不抛异常，异常一律折叠成 {ok:false,error:{code,message}}；
//   5. 身份：主代理与子任务会话在 execute 内分流（宿主不能按身份过滤注册）。
//
// 宿主契约（@deepseek-ai/dsh 0.2.3-alpha.4）：register 只有一个参数；output 必填；
// 模型只看 output.render() 的文本；参数不由宿主校验，必须自己做完。
//
// 实现上把"值 → 人话"拆成三个互不干扰的小函数（类型/枚举/范围），
// 校验顺序固定为「类型 → 数组元素 → 枚举 → 范围」，错误信息只有一处来源。

import type {
  Agent,
  ContentBlock,
  JsonSchema,
  SessionHeader,
  ToolDefinition,
  ToolRunContext,
} from '../core/dsh-types.js'
import type { Failure } from '../core/errors.js'
import { classifyError, failure } from '../core/errors.js'

/** 工具入参/出参的统一形状：可 JSON 序列化的普通对象 */
export type ToolValue = Record<string, unknown>

/** 业务实现：只会拿到「已校验 + 已去空白」的参数；返回值必须是普通对象 */
export type ToolRun = (args: ToolValue, exec: ToolRunContext) => Promise<ToolValue> | ToolValue

export interface ToolSpec {
  /** 工具名（全局唯一，宿主用它派发） */
  name: string
  /** 给模型看的一行说明：越短越省钱，但必须说清"什么时候调" */
  description: string
  /** 参数表：同时用于生成 JSON Schema 与运行时校验 */
  properties: Record<string, JsonSchema>
  required?: readonly string[]
  /** 只在被调用时才加载完整说明（history 类工具用） */
  deferLoading?: boolean
  /** 真正的业务 */
  run: ToolRun
}

/* ───────────────────────────── 一、参数校验 ───────────────────────────── */

/** 错误信息里回显的值最多截这么长：省 token，也避免把用户内容整段写进日志 */
const VALUE_PREVIEW_LIMIT = 20

/** 无法序列化时的固定兜底文本（与 failResult 的形状一致） */
const SERIALIZE_FALLBACK = '{"ok":false,"error":{"code":"UNEXPECTED","message":"工具结果无法序列化"}}'

/** 入参本身不是对象时的统一说法 */
const NOT_OBJECT = '参数必须是 JSON 对象'

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 具体值 → 人能看懂的类型名（只截前 20 个字符，错误信息里绝不回显整段参数） */
function describeValue(value: unknown): string {
  if (value === null) return 'null'
  switch (typeof value) {
    case 'string':
      return `字符串「${value.slice(0, VALUE_PREVIEW_LIMIT)}」`
    case 'number':
      return `数字 ${value}`
    case 'boolean':
      return `布尔值 ${value}`
    default:
      return Array.isArray(value) ? '数组' : typeof value
  }
}

/** JSON Schema 里声明的类型；没写类型就不做类型检查（只查枚举/范围） */
function declaredTypeOf(schema: JsonSchema): string | null {
  return typeof schema.type === 'string' ? schema.type : null
}

/** 只做"类型"这一关：通过返回 null，不通过返回一句中文原因 */
function typeProblem(key: string, declared: string, value: unknown): string | null {
  if (declared === 'string') {
    return typeof value === 'string' ? null : `参数 ${key} 必须是字符串，收到 ${describeValue(value)}`
  }
  if (declared === 'number' || declared === 'integer') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return `参数 ${key} 必须是数字，收到 ${describeValue(value)}`
    }
    if (declared === 'integer' && !Number.isInteger(value)) {
      return `参数 ${key} 必须是整数，收到 ${describeValue(value)}`
    }
    return null
  }
  if (declared === 'boolean') {
    return typeof value === 'boolean' ? null : `参数 ${key} 必须是 true/false，收到 ${describeValue(value)}`
  }
  if (declared === 'array') {
    return Array.isArray(value) ? null : `参数 ${key} 必须是数组，收到 ${describeValue(value)}`
  }
  if (declared === 'object') {
    return isPlainObject(value) ? null : `参数 ${key} 必须是对象，收到 ${describeValue(value)}`
  }
  // 没声明类型（或声明了本层不认识的关键字）：不做类型判断
  return null
}

/** 数组元素逐个校验：报错时带上下标，模型一眼能看出是哪一项坏了 */
function itemsProblem(key: string, schema: JsonSchema, value: readonly unknown[]): string | null {
  const itemSchema = schema.items
  if (!itemSchema) return null
  for (let index = 0; index < value.length; index += 1) {
    const problem = checkValue(`${key}[${index}]`, itemSchema, value[index])
    if (problem) return problem
  }
  return null
}

/** 枚举这一关：值必须原样等于声明里的某一项（不做类型转换） */
function enumProblem(key: string, schema: JsonSchema, value: unknown): string | null {
  if (!Array.isArray(schema.enum) || schema.enum.includes(value)) return null
  const allowed = schema.enum.map((item) => String(item)).join(' / ')
  return `参数 ${key} 只能是：${allowed}；收到 ${describeValue(value)}`
}

/** 数字范围这一关：只对数字生效（非数字已由类型关拦下或本来就不该检查） */
function rangeProblem(key: string, schema: JsonSchema, value: unknown): string | null {
  if (typeof value !== 'number') return null
  const minimum = typeof schema.minimum === 'number' ? schema.minimum : null
  const maximum = typeof schema.maximum === 'number' ? schema.maximum : null
  if (minimum !== null && value < minimum) return `参数 ${key} 不能小于 ${minimum}，收到 ${value}`
  if (maximum !== null && value > maximum) return `参数 ${key} 不能大于 ${maximum}，收到 ${value}`
  return null
}

/** 校验单个值：通过返回 null，不通过返回一句中文原因 */
function checkValue(key: string, schema: JsonSchema, value: unknown): string | null {
  const declared = declaredTypeOf(schema)
  const problem = declared === null ? null : typeProblem(key, declared, value)
  if (problem) return problem
  // 类型关通过后才看数组元素（此时 value 一定真的是数组）
  if (declared === 'array' && Array.isArray(value)) {
    const itemProblem = itemsProblem(key, schema, value)
    if (itemProblem) return itemProblem
  }
  const enumIssue = enumProblem(key, schema, value)
  if (enumIssue) return enumIssue
  return rangeProblem(key, schema, value)
}

type Normalized = { ok: true; value: ToolValue } | { ok: false; message: string }

/** 原始入参 → 普通对象：允许模型把参数写成 JSON 字符串，坏 JSON 如实拒收、绝不猜 */
function asArgumentObject(raw: unknown): { ok: true; value: Record<string, unknown> } | { ok: false; message: string } {
  let input: unknown = raw
  if (typeof input === 'string') {
    const text = input.trim()
    if (!text.startsWith('{')) return { ok: false, message: NOT_OBJECT }
    try {
      input = JSON.parse(text)
    } catch {
      return { ok: false, message: '参数不是合法 JSON，请传 JSON 对象' }
    }
  }
  return isPlainObject(input) ? { ok: true, value: input } : { ok: false, message: NOT_OBJECT }
}

/**
 * 必填检查先做：缺参时不必再看其它字段，错误也最短。
 * null / 缺省 / 纯空白字符串都算"没给"。
 */
function requiredProblem(spec: ToolSpec, record: Record<string, unknown>): string | null {
  for (const key of spec.required ?? []) {
    const schema = spec.properties[key]
    if (!schema) continue
    const current = record[key]
    const missing =
      current === undefined || current === null || (typeof current === 'string' && current.trim() === '')
    if (!missing) continue
    const hint = typeof schema.description === 'string' ? `（${schema.description}）` : ''
    return `缺少必填参数：${key}${hint}`
  }
  return null
}

/**
 * 参数归一化：
 *   - JSON 字符串参数能解析就当对象；
 *   - null / 缺省一律视为"没给"；
 *   - 字符串去首尾空白（必填的空串已在上面拒收）；
 *   - 未声明的多余字段直接丢弃（不报错，省一轮往返）。
 */
function normalizeArgs(spec: ToolSpec, raw: unknown): Normalized {
  const parsed = asArgumentObject(raw)
  if (!parsed.ok) return parsed
  const record = parsed.value

  const missing = requiredProblem(spec, record)
  if (missing) return { ok: false, message: missing }

  const value: ToolValue = {}
  for (const [key, schema] of Object.entries(spec.properties)) {
    const current = record[key]
    if (current === undefined || current === null) continue
    const problem = checkValue(key, schema, current)
    if (problem) return { ok: false, message: problem }
    value[key] = typeof current === 'string' ? current.trim() : current
  }
  return { ok: true, value }
}

/* ───────────────────────────── 二、结果与渲染 ───────────────────────────── */

/** 紧凑 JSON：不加缩进与空格，一个 token 都不浪费 */
export function compactJson(value: unknown): string {
  // undefined 没有 JSON 表示：渲染成空对象，避免宿主收到字符串 "undefined"
  if (value === undefined) return '{}'
  try {
    const text = JSON.stringify(value)
    if (typeof text === 'string') return text
  } catch {
    // 循环引用等无法序列化的值：渲染层绝不能把异常抛回宿主
  }
  return SERIALIZE_FALLBACK
}

/** 失败结果的唯一形状：{ok:false,error:{code,message}} */
export function failResult(error: Failure): ToolValue {
  const message = typeof error.message === 'string' ? error.message.trim() : ''
  const code = typeof error.code === 'string' && error.code ? error.code : 'UNEXPECTED'
  return { ok: false, error: { code, message: message || error.publicMessage } }
}

/** 宿主调用 output.render 时用它；args 不参与渲染（结果自带下一步所需字段） */
export function renderToolValue(_args: Record<string, unknown>, value: unknown): ContentBlock[] {
  return [{ type: 'text', text: compactJson(value) }]
}

/** 把 spec 变成宿主认识的 ToolDefinition：注册、校验、渲染、兜底一次装好 */
export function defineTool(spec: ToolSpec): ToolDefinition {
  const declared = spec.required ?? []
  // required 里只保留真正声明过的字段：写错的键不能进 schema，否则模型会照错的填
  const required = declared.filter((key) => Object.prototype.hasOwnProperty.call(spec.properties, key))
  const parameters: Record<string, unknown> = {
    type: 'object',
    properties: spec.properties,
    ...(required.length > 0 ? { required: [...required] } : {}),
    additionalProperties: false,
  }

  const execute = async (raw: unknown, exec?: ToolRunContext): Promise<ToolValue> => {
    const checked = normalizeArgs(spec, raw)
    if (!checked.ok) return failResult(failure('CONFIG_INVALID', checked.message))
    try {
      const produced: unknown = await spec.run(checked.value, exec ?? {})
      if (!isPlainObject(produced)) {
        // 业务返回空/非对象：同样是"没做完"，必须让模型看见，不能假装成功
        return failResult(failure('UNEXPECTED', '工具内部没有返回结果对象'))
      }
      return produced
    } catch (error) {
      // 工具层是宿主与业务之间的边界：异常一律折叠，绝不把堆栈抛给宿主
      return failResult(classifyError(error))
    }
  }

  return {
    name: spec.name,
    description: spec.description,
    parameters,
    ...(spec.deferLoading ? { deferLoading: true as const } : {}),
    output: {
      schema: { type: 'object' },
      render: renderToolValue,
    },
    execute,
  }
}

/* ───────────────────────────── 三、身份判定 ───────────────────────────── */

export interface ToolIdentity {
  agent: Agent | undefined
  sessionId: string | undefined
  parentSessionId: string | null
  /** 主代理（真人会话）：有会话头、无父会话、来源不是子代理 */
  isRoot: boolean
}

/** 去掉首尾空白的非空字符串，否则视为"没有" */
function trimmed(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  return text ? text : null
}

function headerOf(agent: Agent | undefined): SessionHeader | null {
  const session: unknown = agent?.session
  if (!isPlainObject(session)) return null
  const header: unknown = session.header
  return isPlainObject(header) ? (header as SessionHeader) : null
}

function parentOf(header: SessionHeader | null): string | null {
  return header ? trimmed(header.parentSession) : null
}

/** 子任务会话的父会话 id：来源是子代理、或会话头登记了父会话时才有 */
export function parentSessionOf(agent: Agent | undefined): string | null {
  return parentOf(headerOf(agent))
}

/** 主代理：有会话头、不是子代理、也没有父会话 */
export function isRootSession(agent: Agent | undefined): boolean {
  const header = headerOf(agent)
  if (!header) return false
  if (header.origin === 'subagent') return false
  return parentOf(header) === null
}

export function identityOf(exec: ToolRunContext): ToolIdentity {
  const agent = exec.agent
  const rawId: unknown = agent?.session?.id
  const sessionId = trimmed(rawId) ?? undefined
  const parentSessionId = parentSessionOf(agent)
  return {
    agent,
    sessionId,
    parentSessionId,
    // 三件事同时成立才算主代理：会话头是真人会话、有会话 id、没有父会话
    isRoot: isRootSession(agent) && sessionId !== undefined && parentSessionId === null,
  }
}
