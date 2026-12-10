// 工具定义工具（9.1.0 重写）。
//
// 宿主的真实契约（0.2.3-alpha.4）：
//   - ToolDefinition.output 是必填：模型只看 output.render() 的文本，execute 的返回值不进上下文；
//   - 宿主 tools.register(tool) 只有一个参数，没有第二参数 when；
//   - 参数校验由工具自己做（宿主不校验）。
//
// 9.1.0 因此做了三件事：
//   1. 所有参数在 execute 里自校验（类型/枚举/必填），错误统一形状；
//   2. render 输出紧凑 JSON（省 token），失败只输出一句人话 + 错误码；
//   3. 身份判定（主代理 / 子任务）放在 execute 里，而不是依赖不存在的注册参数。

import type { Agent, ContentBlock, JsonSchema, ToolDefinition, ToolRunContext } from '../core/dsh-types.js'
import { failure } from '../core/errors.js'
import type { Failure } from '../core/errors.js'
import { classifyError } from '../core/errors.js'

export type ToolValue = Record<string, unknown>

export interface ToolSpec {
  name: string
  description: string
  properties: Record<string, JsonSchema>
  required?: readonly string[]
  deferLoading?: boolean
  run: (args: ToolValue, exec: ToolRunContext) => Promise<ToolValue> | ToolValue
}

function validate(spec: ToolSpec, raw: unknown): { ok: true; value: ToolValue } | { ok: false; message: string } {
  if (raw === null || raw === undefined) return { ok: false, message: '参数必须是对象' }
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, message: '参数必须是对象' }
  const value = raw as ToolValue
  for (const key of spec.required ?? []) {
    if (value[key] === undefined || value[key] === null || value[key] === '') {
      return { ok: false, message: `缺少必填参数：${key}` }
    }
  }
  for (const [key, schema] of Object.entries(spec.properties)) {
    const current = value[key]
    if (current === undefined) continue
    if (schema.type === 'string' && typeof current !== 'string') return { ok: false, message: `参数 ${key} 必须是字符串` }
    if (schema.type === 'number' && (typeof current !== 'number' || !Number.isFinite(current))) {
      return { ok: false, message: `参数 ${key} 必须是数字` }
    }
    if (schema.type === 'array' && !Array.isArray(current)) return { ok: false, message: `参数 ${key} 必须是数组` }
    if (Array.isArray(schema.enum) && typeof current === 'string' && !schema.enum.includes(current)) {
      return { ok: false, message: `参数 ${key} 只能是：${schema.enum.join(' / ')}` }
    }
  }
  return { ok: true, value }
}

function render(value: unknown): ContentBlock[] {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  return [{ type: 'text', text }]
}

export function failResult(error: Failure): ToolValue {
  return { ok: false, error: { code: error.code, message: error.publicMessage } }
}

export function defineTool(spec: ToolSpec): ToolDefinition {
  const parameters: Record<string, unknown> = {
    type: 'object',
    properties: spec.properties,
    ...(spec.required && spec.required.length > 0 ? { required: [...spec.required] } : {}),
    additionalProperties: false,
  }
  return {
    name: spec.name,
    description: spec.description,
    parameters,
    ...(spec.deferLoading ? { deferLoading: true as const } : {}),
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args: Record<string, unknown>, value: unknown) => render(value),
    },
    execute: async (raw: unknown, exec: ToolRunContext): Promise<ToolValue> => {
      const checked = validate(spec, raw)
      if (!checked.ok) {
        return failResult(failure('CONFIG_INVALID', checked.message))
      }
      try {
        return await spec.run(checked.value, exec)
      } catch (error) {
        // 工具层是宿主与业务之间的边界：任何异常都折叠成统一形状，绝不把堆栈抛给宿主
        return failResult(classifyError(error))
      }
    },
  }
}

export interface ToolIdentity {
  agent: Agent | undefined
  sessionId: string | undefined
}

export function identityOf(exec: ToolRunContext): ToolIdentity {
  const agent = exec.agent
  return { agent, sessionId: agent?.session?.id }
}

/** 主代理：有会话、没有父会话、来源不是子代理 */
export function isRootSession(agent: Agent | undefined): boolean {
  const header = agent?.session?.header
  if (!header) return false
  if (header.parentSession) return false
  if (header.origin === 'subagent') return false
  return true
}

/** 子任务会话：有父会话或来源是子代理 */
export function parentSessionOf(agent: Agent | undefined): string | null {
  const header = agent?.session?.header
  if (!header) return null
  if (header.origin === 'subagent' && typeof header.parentSession === 'string') return header.parentSession
  if (typeof header.parentSession === 'string') return header.parentSession
  return null
}