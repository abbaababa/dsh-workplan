// 工具层基座（9.1.0 第二次全量重写）。
//
// 宿主的真实契约（@deepseek-ai/dsh 0.2.3-alpha.4）：
//   - `tools.register(tool)` 只有一个参数，没有 `when`/`visible` 之类的第二参数；
//   - `output` 必填：模型只看 `output.render()` 返回的文本，`execute` 的返回值不进上下文；
//   - 宿主不校验参数，校验必须由工具自己做完。
//
// 因此这一层只承担四件事（其余逻辑都在 service 与各层模块里）：
//   1. 参数自校验：必填 / 类型 / 枚举 / 数组元素 / 数字范围，一条不合格就拒绝；
//   2. 渲染：把结果压成紧凑 JSON（一个空格都不多，省 token）；
//   3. 兜底：execute 永不抛异常，任何异常都折叠成 {ok:false,error:{code,message}}；
//   4. 身份判定：主代理还是子任务会话（宿主不能按身份过滤注册，只能在 execute 里拦）。

import type { Agent, ContentBlock, JsonSchema, SessionHeader, ToolDefinition, ToolRunContext } from '../core/dsh-types.js'
import { classifyError, failure } from '../core/errors.js'
import type { Failure } from '../core/errors.js'

export type ToolValue = Record<string, unknown>

export type ToolRun = (args: ToolValue, exec: ToolRunContext) => Promise<ToolValue> | ToolValue

export interface ToolSpec {
  /** 工具名（全局唯一，宿主用它派发） */
  name: string
  /** 给模型看的一行说明；越短越省钱，但必须说清"什么时候调" */
  description: string
  /** 参数表：同时用于生成 JSON Schema 与运行时校验 */
  properties: Record<string, JsonSchema>
  required?: readonly string[]
  /** 只在被调用时才加载完整说明（history 类工具用） */
  deferLoading?: boolean
  /** 真正的业务；只会拿到校验并去空白后的参数 */
  run: ToolRun
}

// ————————————————————————— 参数校验 —————————————————————————

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 具体值 → 人能看懂的类型名（错误信息里用，避免回显整段参数） */
function describeValue(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return '数组'
  if (typeof value === 'string') return `字符串「${value.slice(0, 20)}」`
  if (typeof value === 'number') return `数字 ${value}`
  if (typeof value === 'boolean') return `布尔值 ${value}`
  return typeof value
}

/** 校验单个值；通过返回 null，不通过返回一句中文原因 */
function checkValue(key: string, schema: JsonSchema, value: unknown): string | null {
  const declared = typeof schema.type === 'string' ? schema.type : null
  if (declared === 'string') {
    if (typeof value !== 'string') return `参数 ${key} 必须是字符串，收到 ${describeValue(value)}`
  } else if (declared === 'number' || declared === 'integer') {
    if (typeof value !== 'number' || !Number.isFinite(value)) return `参数 ${key} 必须是数字，收到 ${describeValue(value)}`
    if (declared === 'integer' && !Number.isInteger(value)) return `参数 ${key} 必须是整数，收到 ${describeValue(value)}`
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
 *   - 允许宿主/模型把参数写成 JSON 字符串（真实调用里常见），能解析就当对象用；
 *   - `null` 与缺省一律视为"没给"（可选参数直接用默认值），必填参数则拒收；
 *   - 字符串统一去首尾空白，空串的必填参数视为没给；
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
      // 解析失败说明模型给的"JSON"本身是坏的：如实拒收，而不是猜
      return { ok: false, message: '参数不是合法 JSON，请传 JSON 对象' }
    }
  }
  if (!isPlainObject(input)) return { ok: false, message: '参数必须是 JSON 对象' }

  const record: Record<string, unknown> = input
  for (const key of spec.required ?? []) {
    const schema = spec.properties[key]
    if (!schema) continue
    const current = record[key]
    if (current === undefined || current === null || (typeof current === 'string' && current.trim() === '')) {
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

// ————————————————————————— 结果与渲染 —————————————————————————

/** 紧凑 JSON：不加任何缩进与空格，一个 token 都不浪费 */
export function compactJson(value: unknown): string {
  // undefined 没有 JSON 表示：渲染成空对象，避免宿主收到字符串 "undefined"
  if (value === undefined) return '{}'
  try {
    const text = JSON.stringify(value)
    if (typeof text === 'string') return text
  } catch {
    // 循环引用等无法序列化的值：渲染层绝不能把异常抛回宿主，退化为一句人话
  }
  return '{"ok":false,"error":{"code":"UNEXPECTED","message":"工具结果无法序列化"}}'
}

/** 失败结果的唯一形状：{ok:false,error:{code,message}} */
export function failResult(error: Failure): ToolValue {
  const raw = typeof error.message === 'string' ? error.message.trim() : ''
  const code = typeof error.code === 'string' && error.code ? error.code : 'UNEXPECTED'
  return { ok: false, error: { code, message: raw || error.publicMessage } }
}

/** 宿主调用 output.render 时用它；args 不参与渲染（结果已自带下一步所需字段） */
export function renderToolValue(_args: Record<string, unknown>, value: unknown): ContentBlock[] {
  return [{ type: 'text', text: compactJson(value) }]
}

/** 把 spec 变成宿主认识的 ToolDefinition */
export function defineTool(spec: ToolSpec): ToolDefinition {
  const required = (spec.required ?? []).filter((key) => Object.prototype.hasOwnProperty.call(spec.properties, key))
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
          // 业务返回了空/非对象：同样是"没做完"，必须让模型看见，不能假装成功
          return failResult(failure('UNEXPECTED', '工具内部没有返回结果对象'))
        }
        return produced
      } catch (error) {
        // 工具层是宿主与业务之间的边界：异常一律折叠成统一形状，绝不把堆栈抛给宿主
        return failResult(classifyError(error))
      }
    },
  }
}

// ————————————————————————— 身份判定 —————————————————————————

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

/** 子任务会话的父会话 id：来源是子代理、或会话头里登记了父会话时才有 */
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
    isRoot: isRootSession(agent) && sessionId !== undefined && parentSessionId === null,
  }
}
