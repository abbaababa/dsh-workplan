// 插件入口（9.1.0 第四次全量重写）：只做接线。
// 注册：常驻提示段、动态上下文、6 个工具、网页接口、自动触发。
//
// 本版（rewrite4）在原有三个难度开关（adaptiveEffort / effortSmart / economyMode）
// 之外，多接一个质量目标 qualityMode（quality|balanced|economy，默认 balanced），
// 原样透传给 service；提示段、工具、路由、外观一律不动（提示段没变 = 不涨 token）。

import type { Agent, DshContext, HttpRequest, HttpResponse, PreStepDecision, PreStepPayload } from './core/dsh-types.js'
import type { QualityMode } from './core/types.js'
import { WorkplanService } from './service.js'
import type { WorkplanConfig } from './service.js'
import {
  createWorkplanControlTool,
  createWorkplanLearnTool,
  createWorkplanPlanTool,
  createWorkplanRunTool,
  createWorkplanStatusTool,
  createWorkplanSubtaskTool,
} from './tools/workplan.js'

export const name = 'dsh-workplan'
export const inject = ['tools', 'systemPrompt', 'llm'] as const
export const PLUGIN_VERSION = '9.1.0'
export const PROMPT_ORDER = 40

/** 常驻提示段：≤216 字符；越短、越稳定，越省 token */
export const PROMPT_SECTION = [
  'dsh-workplan 9.1.0：复杂任务会自动拆解并执行；简单任务插件不参与。',
  '看到【工作计划】时用 dsh_workplan_run 等结果，不要重复做子任务。',
  '计划要求"先确认"时先问用户；计划已确认或已在执行时不要再问。子任务必须交机器可核验的证据。',
].join('\n')

const ROOT_TOOLS = new Set(['dsh_workplan_plan', 'dsh_workplan_run', 'dsh_workplan_status', 'dsh_workplan_control', 'dsh_workplan_learn'])
const CHILD_TOOLS = new Set(['dsh_workplan_subtask'])

export function toolAdmittedFor(toolName: string, agent: Agent | undefined): boolean {
  if (!agent?.session?.header) return CHILD_TOOLS.has(toolName)
  const header = agent.session.header
  const root = !header.parentSession && header.origin !== 'subagent'
  return root ? ROOT_TOOLS.has(toolName) : CHILD_TOOLS.has(toolName)
}

function numberSetting(value: unknown, fallback: number, min: number): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= min ? Math.floor(parsed) : fallback
}

/** 布尔开关：配置文件里常见 true/false、"true"/"false"、1/0，全都认；认不出就用默认值 */
function boolSetting(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value !== 0 : fallback
  if (typeof value === 'string') {
    const clean = value.trim().toLowerCase()
    if (['true', '1', 'yes', 'on'].includes(clean)) return true
    if (['false', '0', 'no', 'off', ''].includes(clean)) return false
  }
  return fallback
}

/**
 * 质量目标开关：只认 quality / balanced / economy（大小写与首尾空格都容忍）。
 * 写错、写空、写成别的类型 → 一律回落默认 balanced，绝不因为配置笔误把计划跑偏。
 */
function qualityModeSetting(value: unknown, fallback: QualityMode = 'balanced'): QualityMode {
  const clean = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return clean === 'quality' || clean === 'balanced' || clean === 'economy' ? clean : fallback
}

function jsonResponse(res: HttpResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('content-length', String(Buffer.byteLength(body)))
  res.end(body)
}

export function apply(ctx: DshContext, config: WorkplanConfig = {}): WorkplanService {
  const service = new WorkplanService(ctx, {
    ...config,
    maxConcurrency: numberSetting(config.maxConcurrency, 2, 1),
    maxRepairs: numberSetting(config.maxRepairs, 1, 0),
    ...(config.maxTokens !== undefined ? { maxTokens: numberSetting(config.maxTokens, 0, 2_000) } : {}),
    ...(config.subtaskTimeoutMs !== undefined ? { subtaskTimeoutMs: numberSetting(config.subtaskTimeoutMs, 600_000, 30_000) } : {}),
    ...(config.plannerTimeoutMs !== undefined ? { plannerTimeoutMs: numberSetting(config.plannerTimeoutMs, 60_000, 5_000) } : {}),
    // 按难度分配推理等级的开关（默认：自适应开、边界问模型开、省钱模式关、质量目标 balanced）
    adaptiveEffort: boolSetting(config.adaptiveEffort, true),
    effortSmart: boolSetting(config.effortSmart, true),
    economyMode: boolSetting(config.economyMode, false),
    qualityMode: qualityModeSetting(config.qualityMode, 'balanced'),
  })

  // interpolate:false —— 文本里出现 {{...}} 时不能把装配搞崩
  ctx.effect(() =>
    ctx.systemPrompt.section({
      name: 'dsh-workplan',
      order: PROMPT_ORDER,
      text: PROMPT_SECTION,
      interpolate: false,
    }),
  )

  // 动态上下文：没有计划时返回空字符串，不占 token
  ctx.effect(() =>
    ctx.systemPrompt.context({
      name: 'dsh-workplan-state',
      order: PROMPT_ORDER + 1,
      text: (assembly) => service.notice(assembly.session?.id),
      interpolate: false,
    }),
  )

  const tools = [
    createWorkplanPlanTool(service),
    createWorkplanRunTool(service),
    createWorkplanStatusTool(service),
    createWorkplanControlTool(service),
    createWorkplanSubtaskTool(service),
    createWorkplanLearnTool(service),
  ]
  for (const tool of tools) {
    ctx.effect(() => ctx.tools.register(tool))
  }

  ctx.inject(['webServer'], (scope) => {
    if (!scope.webServer) return
    scope.effect(() =>
      scope.webServer?.register({
        kind: 'exact',
        path: '/dsh-workplan/v9/plans',
        auth: 'required',
        handler: (req: HttpRequest, res: HttpResponse) => {
          const method = (req.method ?? 'GET').toUpperCase()
          if (method !== 'GET') {
            res.statusCode = 405
            res.setHeader('allow', 'GET')
            res.end()
            return
          }
          const url = new URL(req.url ?? '/', 'http://localhost')
          const planId = url.searchParams.get('planId')
          if (planId) {
            const detail = service.planDetail(planId)
            if (!detail) return jsonResponse(res, 404, { ok: false, error: 'plan not found' })
            return jsonResponse(res, 200, { ok: true, plan: detail })
          }
          return jsonResponse(res, 200, { ok: true, ...service.payload() })
        },
      }),
    )

    scope.effect(() =>
      scope.webServer?.register({
        kind: 'exact',
        path: '/dsh-workplan/v9/control',
        auth: 'required',
        handler: async (req: HttpRequest, res: HttpResponse) => {
          const method = (req.method ?? 'GET').toUpperCase()
          if (method !== 'POST') {
            res.statusCode = 405
            res.setHeader('allow', 'POST')
            res.end()
            return
          }
          const url = new URL(req.url ?? '/', 'http://localhost')
          const planId = url.searchParams.get('planId') ?? ''
          const action = url.searchParams.get('action') ?? ''
          if (!planId || !['hold', 'cancel', 'budget'].includes(action)) {
            return jsonResponse(res, 400, { ok: false, error: '需要 planId 与 action（hold/cancel/budget）' })
          }
          const plan = service.planDetail(planId)
          if (!plan) return jsonResponse(res, 404, { ok: false, error: 'plan not found' })
          const rawValue = url.searchParams.get('value')
          const result = await service.control({
            sessionId: plan.sessionId ?? 'web',
            planId,
            action: action as 'hold' | 'cancel' | 'budget',
            ...(rawValue !== null ? { value: Number(rawValue) } : {}),
          })
          if (!result.ok) return jsonResponse(res, 400, { ok: false, error: result.error.publicMessage })
          return jsonResponse(res, 200, { ok: true, ...result.value })
        },
      }),
    )
  })

  ctx.effect(() =>
    ctx.on('agent/pre-step', (payload: PreStepPayload, next: () => Promise<PreStepDecision>) =>
      service.onPreStep(payload, next) as Promise<PreStepDecision>,
    ),
  )

  ctx.effect(() => () => service.dispose())
  return service
}

export const meta = {
  name,
  version: PLUGIN_VERSION,
  promptOrder: PROMPT_ORDER,
  routes: ['/dsh-workplan/v9/plans', '/dsh-workplan/v9/control'],
}
