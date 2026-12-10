// 工具定义助手：统一的输出结构、统一的错误格式、统一的渲染方式。
// 工具返回给模型的内容必须短：只给"决策所需"，细节让模型再用 status 查。

import type { Agent, JsonSchema, ToolDefinition, ToolExec } from '../core/dsh-types.js'
import type { Failure } from '../core/errors.js'
import { oneLine } from '../core/text.js'

export interface ToolResult {
  ok: boolean
  [key: string]: unknown
}

export interface ToolSpec {
  name: string
  description: string
  properties: Record<string, JsonSchema>
  required?: readonly string[]
  run: (args: Record<string, unknown>, exec: ToolExec) => Promise<ToolResult> | ToolResult
}

const MAX_RENDER_CHARS = 4_000

export function defineTool(spec: ToolSpec): ToolDefinition {
  return {
    name: spec.name,
    description: spec.description,
    parameters: {
      type: 'object',
      properties: spec.properties,
      required: [...(spec.required ?? [])],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: renderResult(value) }],
    },
    execute: async (args, exec) => {
      try {
        return await spec.run(args ?? {}, exec ?? {})
      } catch (error) {
        return {
          ok: false,
          error: {
            code: 'UNEXPECTED',
            message: oneLine(error instanceof Error ? error.message : String(error), 300),
          },
        }
      }
    },
  }
}

export function renderResult(value: unknown): string {
  let text: string
  try {
    text = JSON.stringify(value)
  } catch {
    text = String(value)
  }
  return text.length <= MAX_RENDER_CHARS ? text : `${text.slice(0, MAX_RENDER_CHARS)}…（已截断）`
}

export function failResult(error: Failure): ToolResult {
  return { ok: false, error: { code: error.code, message: error.publicMessage, detail: oneLine(error.message, 300) } }
}

/** 从执行上下文取会话身份；拿不到就返回空，由工具自己 fail-closed */
export function identityOf(exec: ToolExec): { sessionId: string; agent: Agent | undefined } {
  const agent = exec.agent
  const sessionId = agent?.session?.id ?? ''
  return { sessionId, agent }
}

export function isRootSession(agent: Agent | undefined): boolean {
  if (!agent?.session?.header) return false
  return !agent.session.header.parentSession && agent.session.header.origin !== 'subagent'
}

export function parentSessionOf(agent: Agent | undefined): string | null {
  return agent?.session?.header?.parentSession ?? null
}
