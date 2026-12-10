// 工具层基座（9.1.0 第四次全量重写；行为与上一版一致）。
//
// 宿主只负责把工具暴露给模型，参数校验、结果渲染、异常兜底、身份判定都由这一层完成：
//   1. 校验：必填、类型、枚举、数组元素、数字范围，一条不合格就拒收（模型能看懂原因）；
//   2. 归一：JSON 字符串参数、null/缺省、首尾空白、多余字段，统一成干净入参；
//   3. 渲染：压成紧凑 JSON，一个 token 都不浪费；
//   4. 兜底：execute 永不抛异常，异常一律折叠成 {ok:false,error:{code,message}}；
//   5. 身份：主代理与子任务会话在 execute 内分流（宿主不能按身份过滤注册）。
//
// 宿主契约（@deepseek-ai/dsh 0.2.3-alpha.4）：register 只有一个参数；output 必填，
// 模型只看 output.render() 的文本；参数不由宿主校验，必须自己做完。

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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 具体值 → 人能看懂的类型名。
 * 只截取前 20 个字符，错误信息里绝不回显整段参数（省 token，也避免把用户内容写进日志）。
 */
function describeValue(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return '数组'
  if (typeof value === 'string') return `字符串「${value.slice(0, 20)}」`
  if (typeof value === 'number') return `数字 ${value}`
  if (typeof value === 'boolean') return `布尔值 ${value}`
  return typeof value
}

/** JSON Schema 里声明的类型；没写类型就不做类型检查（只查枚举/范围） */
function declaredTypeOf(schema: JsonSchema): string | null {
  return typeof schema.type === 'string' ? schema.type : null
}

/** 校验单个值：通过返回 null，不通过返回一句中文原因 */
function checkValue(key: string, schema: JsonSchema, value: unknown): string | null {
  const declared = declaredTypeOf(schema)

  if (declared === 'string') {
    if (typeof value !== 'string') return `参数 ${key} 必须是字符串，收到 ${describeValue(value)}`
  } else if (declared === 'number' || declared === 'integer') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return `参数 ${key} 必须是数字，收到 ${describeValue(value)}`
    }
    if (declared === 'integer' && !Number.isInteger(value)) {
      return `参数 ${key} 必须是整数，收到 ${describeValue(value)}`
    }
  } else if (declared === 'boolean') {
    if (typeof value !== 'boolean') return `参数 ${key} 必须是 true/false，收到 ${describeValue(value)}`
  } else if (declared === 'array') {
    if (!Array.isArray(value)) return `参数 ${key} 必须是数组，收到 ${describeValue(value)}`
    const itemSchema = schema.items
    if (itemSchema) {
      for (let index = 0; index < value.length; index += 1) {
        const problem = checkValue(`${key}[${index}]`, itemSchema, value[index])
        if (problem) return problem
      }
    }
  } else if (declared === 'object') {
    if (!isPlainObject(value)) return `参数 ${key} 必须是对象，收到 ${describeValue(value)}`
  }

  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    const allowed = schema.enum.map((item) => String(item)).join(' / ')
    return `参数 ${key} 只能是：${allowed}；收到 ${describeValue(value)}`
  }

  if (typeof value === 'number') {
    const minimum = typeof schema.minimum === 'number' ? schema.minimum : null
    const maximum = typeof schema.maximum === 'number' ? schema.maximum : null
    if (minimum !== null && value < minimum) return `参数 ${key} 不能小于 ${minimum}，收到 ${value}`
    if (maximum !== null && value > maximum) return `参数 ${key} 不能大于 ${maximum}，收到 ${value}`
  }

  return null
}

type Normalized = { ok: true; value: ToolValue } | { ok: false; message: string }

/**
 * 参数归一化：
 *   - 允许模型把参数写成 JSON 字符串（真实调用里常见），能解析就当对象；
 *   - null / 缺省一律视为"没给"：可选参数用默认值，必填参数则拒收；
 *   - 字符串去首尾空白，空串的必填参数视为没给；
 *   - 未声明的多余字段直接丢弃（不报错，省一轮往返）。
 */
function normalizeArgs(spec: ToolSpec, raw: unknown): Normalized {
  let input: unknown = raw

  if (typeof input === 'string') {
    const text = input.trim()
    if (!text.startsWith('{')) return { ok: false, message: '参数必须是 JSON 对象' }
    try {
      input = JSON.parse(text)
    } catch {
      // 解析失败说明模型给的"JSON"本身是坏的：如实拒收，绝不猜
      return { ok: false, message: '参数不是合法 JSON，请传 JSON 对象' }
    }
  }
  if (!isPlainObject(input)) return { ok: false, message: '参数必须是 JSON 对象' }

  const record: Record<string, unknown> = input

  // 必填检查先做：缺参时不必再看其它字段，错误也最短
  for (const key of spec.required ?? []) {
    const schema = spec.properties[key]
    if (!schema) continue
    const current = record[key]
    const missing = current === undefined || current === null || (typeof current === 'string' && current.trim() === '')
    if (missing) {
      const hint = typeof schema.description === 'string' ? `（${schema.description}）` : ''
      return { ok: false, message: `缺少必填参数：${key}${hint}` }
    }
  }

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
  return '{"ok":false,"error":{"code":"UNEXPECTED","message":"工具结果无法序列化"}}'
}

/** 失败结果的唯一形状：{ok:false,error:{code,message}} */
export function failResult(error: Failure): ToolValue {
  const raw = typeof error.message === 'string' ? error.message.trim() : ''
  const code = typeof error.code === 'string' && error.code ? error.code : 'UNEXPECTED'
  return { ok: false, error: { code, message: raw || error.publicMessage } }
}

/** 宿主调用 output.render 时用它；args 不参与渲染（结果自带下一步所需字段） */
export function renderToolValue(_args: Record<string, unknown>, value: unknown): ContentBlock[] {
  return [{ type: 'text', text: compactJson(value) }]
}

/** 把 spec 变成宿主认识的 ToolDefinition：注册、校验、渲染、兜底一次装好 */
export function defineTool(spec: ToolSpec): ToolDefinition {
  const declared = spec.required ?? []
  const required = declared.filter((key) => Object.prototype.hasOwnProperty.call(spec.properties, key))
  const parameters: Record<string, unknown> = {
    type: 'object',
    properties: spec.properties,
    ...(required.length > 0 ? { required: [...required] } : {}),
    additionalProperties: false,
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
    execute: async (raw: unknown, exec?: ToolRunContext): Promise<ToolValue> => {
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
    },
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

function headerOf(agent: Agent | undefined): SessionHeader | null {
  const session: unknown = agent?.session
  if (!isPlainObject(session)) return null
  const header: unknown = session.header
  return isPlainObject(header) ? (header as SessionHeader) : null
}

function parentOf(header: SessionHeader | null): string | null {
  if (!header) return null
  const parent = header.parentSession
  return typeof parent === 'string' && parent.trim() ? parent.trim() : null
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
  const sessionId = typeof rawId === 'string' && rawId.trim() ? rawId.trim() : undefined
  const parentSessionId = parentSessionOf(agent)
  return {
    agent,
    sessionId,
    parentSessionId,
    // 三件事同时成立才算主代理：会话头是真人会话、有会话 id、没有父会话
    isRoot: isRootSession(agent) && sessionId !== undefined && parentSessionId === null,
  }
}
