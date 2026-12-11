// 工具层底座（9.x 旧服务层的全量重写版）。
//
// 宿主只把工具名与参数表交给模型，**不会替我们校验参数**；因此本文件是"模型输入"
// 与"业务代码"之间唯一的闸门。整体只做五件事，彼此独立、顺序固定：
//
//   1) 收口：把入参收成一个普通对象（允许模型把参数写成 JSON 字符串）；
//   2) 校验：必填 → 类型 → 数组元素 → 枚举 → 数字范围；任何一关不过就拒收；
//   3) 归一：去掉字符串首尾空白、丢掉未声明的多余字段、null 视为"没给"；
//   4) 渲染：结果压成紧凑 JSON（模型只看 render 的文本，一个 token 都不浪费）；
//   5) 兜底：execute 永不抛异常，业务异常一律折叠成 {ok:false,error:{code,message}}。
//
// 设计上刻意把"值 → 一句人话"的检查拆成独立小函数：
// 类型、数组元素、枚举、范围各管一段，错误文案只有一处来源，测试也好逐关覆盖。
//
// 身份判定单独成节：宿主无法按"主代理/子代理"过滤工具注册，越权只能在 execute 内挡；
// 这里统一给出 isRoot / parentSessionId，六个工具的门禁才有同一份事实依据。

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

/* ── 一、对外类型 ───────────────────────────────────────────────────── */

/** 工具层内部的普通对象：可 JSON 序列化，键值都由本层校验过 */
export type ToolValue = Record<string, unknown>

/** 业务实现签名：只会收到"已校验 + 已去空白"的参数 */
export type ToolRun = (args: ToolValue, exec: ToolRunContext) => Promise<ToolValue> | ToolValue

export interface ToolSpec {
  /** 全局唯一的工具名 */
  name: string
  /** 给模型看的一行说明：说清"什么时候调"比堆功能更重要 */
  description: string
  /** 参数表：既生成 JSON Schema，也作为运行时校验的唯一依据 */
  properties: Record<string, JsonSchema>
  required?: readonly string[]
  /** 仅在被调用时才展开完整说明（history/复盘类工具用） */
  deferLoading?: boolean
  /** 真正的业务实现 */
  run: ToolRun
}

/* ── 二、值 → 人话：错误信息只在这里生成 ────────────────────────────── */

/** 错误里回显的原值最多这么长：省 token，也避免把用户正文写进日志 */
const PREVIEW_CHARS = 20

/** 无法序列化时的固定兜底文本（形状必须是失败结果） */
const SERIALIZE_FALLBACK = '{"ok":false,"error":{"code":"UNEXPECTED","message":"工具结果无法序列化"}}'

/** 入参不是对象时的统一说法 */
const NOT_OBJECT = '参数必须是 JSON 对象'

/** 只认"真正的普通对象"：数组、null、类实例都不算 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 具体值 → 短类型说明；绝不整段回显用户参数 */
function describeValue(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value === 'string') return `字符串「${value.slice(0, PREVIEW_CHARS)}」`
  if (typeof value === 'number') return `数字 ${value}`
  if (typeof value === 'boolean') return `布尔值 ${value}`
  if (Array.isArray(value)) return '数组'
  return typeof value
}

/** schema 声明的类型；没声明就不做类型检查（只查枚举/范围） */
function declaredType(schema: JsonSchema): string | null {
  return typeof schema.type === 'string' ? schema.type : null
}

/** 类型关：通过返回 null，不通过返回一句中文原因 */
function checkType(key: string, declared: string, value: unknown): string | null {
  switch (declared) {
    case 'string':
      return typeof value === 'string' ? null : `参数 ${key} 必须是字符串，收到 ${describeValue(value)}`
    case 'number':
    case 'integer': {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        return `参数 ${key} 必须是数字，收到 ${describeValue(value)}`
      }
      if (declared === 'integer' && !Number.isInteger(value)) {
        return `参数 ${key} 必须是整数，收到 ${describeValue(value)}`
      }
      return null
    }
    case 'boolean':
      return typeof value === 'boolean' ? null : `参数 ${key} 必须是 true/false，收到 ${describeValue(value)}`
    case 'array':
      return Array.isArray(value) ? null : `参数 ${key} 必须是数组，收到 ${describeValue(value)}`
    case 'object':
      return isPlainObject(value) ? null : `参数 ${key} 必须是对象，收到 ${describeValue(value)}`
    default:
      // 本层不认识的关键字：放行，交给业务自己判断
      return null
  }
}

/** 数组元素关：报错带下标，模型一眼看出坏在第几项 */
function checkItems(key: string, schema: JsonSchema, value: readonly unknown[]): string | null {
  const itemSchema = schema.items
  if (!itemSchema) return null
  for (let index = 0; index < value.length; index += 1) {
    const issue = validateValue(`${key}[${index}]`, itemSchema, value[index])
    if (issue) return issue
  }
  return null
}

/** 枚举关：必须原样等于声明中的某一项，不做类型转换 */
function checkEnum(key: string, schema: JsonSchema, value: unknown): string | null {
  if (!Array.isArray(schema.enum) || schema.enum.includes(value)) return null
  const allowed = schema.enum.map((item) => String(item)).join(' / ')
  return `参数 ${key} 只能是：${allowed}；收到 ${describeValue(value)}`
}

/** 数字范围关：只对数字生效（非数字已被类型关拦下或本就不该检查） */
function checkRange(key: string, schema: JsonSchema, value: unknown): string | null {
  if (typeof value !== 'number') return null
  const minimum = typeof schema.minimum === 'number' ? schema.minimum : null
  const maximum = typeof schema.maximum === 'number' ? schema.maximum : null
  if (minimum !== null && value < minimum) return `参数 ${key} 不能小于 ${minimum}，收到 ${value}`
  if (maximum !== null && value > maximum) return `参数 ${key} 不能大于 ${maximum}，收到 ${value}`
  return null
}

/** 单值校验：类型 → 数组元素 → 枚举 → 范围；顺序就是规则，不可调换 */
function validateValue(key: string, schema: JsonSchema, value: unknown): string | null {
  const declared = declaredType(schema)
  if (declared !== null) {
    const typeIssue = checkType(key, declared, value)
    if (typeIssue) return typeIssue
  }
  // 只有"确认是数组"之后才逐项检查，避免对非数组做无意义遍历
  if (declared === 'array' && Array.isArray(value)) {
    const itemIssue = checkItems(key, schema, value)
    if (itemIssue) return itemIssue
  }
  return checkEnum(key, schema, value) ?? checkRange(key, schema, value)
}

/* ── 三、入参收口与归化 ────────────────────────────────────────────── */

type RawObject = { ok: true; value: Record<string, unknown> } | { ok: false; message: string }

/** 原始入参 → 普通对象：允许 JSON 字符串；坏 JSON 如实拒收，绝不猜内容 */
function asObject(raw: unknown): RawObject {
  let input = raw
  if (typeof input === 'string') {
    const text = input.trim()
    if (!text.startsWith('{')) return { ok: false, message: NOT_OBJECT }
    try {
      input = JSON.parse(text)
    } catch {
      return { ok: false, message: '参数不是合法 JSON，请传 JSON 对象' }
    }
  }
  if (!isPlainObject(input)) return { ok: false, message: NOT_OBJECT }
  return { ok: true, value: input }
}

/**
 * 必填检查先做：缺参时错误最短，模型也不必再猜其它字段。
 * undefined / null / 纯空白字符串都算"没给"。
 */
function checkRequired(spec: ToolSpec, record: Record<string, unknown>): string | null {
  for (const key of spec.required ?? []) {
    const schema = spec.properties[key]
    if (!schema) continue
    const current = record[key]
    const absent =
      current === undefined || current === null || (typeof current === 'string' && current.trim() === '')
    if (!absent) continue
    const hint = typeof schema.description === 'string' ? `（${schema.description}）` : ''
    return `缺少必填参数：${key}${hint}`
  }
  return null
}

type Normalized = { ok: true; value: ToolValue } | { ok: false; message: string }

/**
 * 参数归一化：
 *   - 必填先拦；
 *   - 只保留 schema 声明过的字段（多余字段直接丢，不报错，省一轮往返）；
 *   - null/undefined 视为"没给"；
 *   - 字符串去首尾空白后再交给业务。
 */
function normalizeArgs(spec: ToolSpec, raw: unknown): Normalized {
  const parsed = asObject(raw)
  if (!parsed.ok) return parsed
  const record = parsed.value

  const missing = checkRequired(spec, record)
  if (missing) return { ok: false, message: missing }

  const clean: ToolValue = {}
  for (const [key, schema] of Object.entries(spec.properties)) {
    const current = record[key]
    if (current === undefined || current === null) continue
    const issue = validateValue(key, schema, current)
    if (issue) return { ok: false, message: issue }
    clean[key] = typeof current === 'string' ? current.trim() : current
  }
  return { ok: true, value: clean }
}

/* ── 四、结果、渲染与失败形状 ──────────────────────────────────────── */

/** 紧凑 JSON：不带缩进与空格；undefined 渲染成 {}，循环引用走固定兜底 */
export function compactJson(value: unknown): string {
  if (value === undefined) return '{}'
  try {
    const text = JSON.stringify(value)
    if (typeof text === 'string') return text
  } catch {
    // 渲染层绝不把异常抛回宿主
  }
  return SERIALIZE_FALLBACK
}

/** 所有失败的唯一形状：{ok:false,error:{code,message}} */
export function failResult(error: Failure): ToolValue {
  const message = typeof error.message === 'string' ? error.message.trim() : ''
  const code = typeof error.code === 'string' && error.code ? error.code : 'UNEXPECTED'
  return { ok: false, error: { code, message: message || error.publicMessage } }
}

/** 宿主调用 output.render 时统一走这里；args 不参与渲染 */
export function renderToolValue(_args: Record<string, unknown>, value: unknown): ContentBlock[] {
  return [{ type: 'text', text: compactJson(value) }]
}

/**
 * 把 spec 变成宿主认识的 ToolDefinition。
 * 这里同时完成四件接线：生成参数 schema、挂渲染器、参数自校验、异常兜底。
 */
export function defineTool(spec: ToolSpec): ToolDefinition {
  // required 里写错、写了未声明字段：一律不进 schema，否则模型会照着错的填
  const required = (spec.required ?? []).filter((key) =>
    Object.prototype.hasOwnProperty.call(spec.properties, key),
  )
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
      // 业务返回空/非对象等同于"没做完"：必须让模型看见，不能伪装成功
      if (!isPlainObject(produced)) return failResult(failure('UNEXPECTED', '工具内部没有返回结果对象'))
      return produced
    } catch (error) {
      // 工具层是边界：分类后折叠，绝不把堆栈抛给宿主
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

/* ── 五、身份：谁在调这个工具 ──────────────────────────────────────── */

export interface ToolIdentity {
  agent: Agent | undefined
  sessionId: string | undefined
  parentSessionId: string | null
  /** 真人主代理：会话头存在、带会话 id、没有父会话、来源不是子代理 */
  isRoot: boolean
}

/** 非空字符串去空白后返回，否则视为"没有" */
function trimmed(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  return text ? text : null
}

/** 会话头：只有普通对象才算；缺头会话一律按"无从判定"处理 */
function headerOf(agent: Agent | undefined): SessionHeader | null {
  const session: unknown = agent?.session
  if (!isPlainObject(session)) return null
  const header: unknown = session.header
  return isPlainObject(header) ? (header as SessionHeader) : null
}

/** 会话头里登记的父会话 id（子代理会话才有） */
export function parentSessionOf(agent: Agent | undefined): string | null {
  const header = headerOf(agent)
  return header ? trimmed(header.parentSession) : null
}

/** 主代理判定：有会话头、不是 subagent 来源、且没有父会话 */
export function isRootSession(agent: Agent | undefined): boolean {
  const header = headerOf(agent)
  if (!header) return false
  if (header.origin === 'subagent') return false
  return trimmed(header.parentSession) === null
}

export function identityOf(exec: ToolRunContext): ToolIdentity {
  const agent = exec.agent
  const sessionId = trimmed(agent?.session?.id) ?? undefined
  const parentSessionId = parentSessionOf(agent)
  return {
    agent,
    sessionId,
    parentSessionId,
    // 三个条件同时成立：真人会话头、有会话 id、没有父会话
    isRoot: isRootSession(agent) && sessionId !== undefined && parentSessionId === null,
  }
}
