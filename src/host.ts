// 插件入口（9.1.0 第六次全量重写）：只做接线，不放业务。
//
// 本轮与第五次全量重写逐条等价：提示段文本、工具、路由、外观、生命周期顺序一字不动。
// 第六次重写的全部新能力（失败分型 / 阶梯执行 / 省 token）都在 service / exec 内部，
// 宿主这一层不需要多透传任何开关——默认值就是用户要的行为，多一个配置只会多一次踩错的机会。
//
// 接线清单（顺序即生命周期）：
//   1. 常驻提示段（PROMPT_SECTION，≤216 字符，interpolate:false）；
//   2. 动态上下文（没有计划时返回空串，不占 token）；
//   3. 6 个工具（主代理 5 个 + 子任务 1 个，身份门禁在 toolAdmittedFor）；
//   4. 2 条网页路由（GET 列计划 / POST 控制，鉴权一律 required）；
//   5. 自动触发（agent/pre-step，唯一入口在 service.maybeAutoPlan）；
//   6. 释放（service.dispose：中断在跑的调用、落盘缓存）。
//
// 三条纪律：
//   ① 提示段只增不改：它常驻每条消息，改一个字就是给全体用户涨 token；
//   ② 配置解析"宽进严出"：true/false/"true"/1/0 都认，认不出回落默认，绝不因为笔误把计划跑偏；
//   ③ 路由不偷偷改计划：只读列表、只做 hold/cancel/budget 三种控制。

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

/* ── 一、工具身份门禁 ───────────────────────────────────────────────── */

const ROOT_TOOLS = new Set(['dsh_workplan_plan', 'dsh_workplan_run', 'dsh_workplan_status', 'dsh_workplan_control', 'dsh_workplan_learn'])
const CHILD_TOOLS = new Set(['dsh_workplan_subtask'])

/**
 * 谁看得见哪个工具：主代理（根会话）5 个，子任务 1 个。
 * 没有会话头（宿主早期调用/测试桩）按"子任务"处理——宁可少给工具，也不让子任务去建计划。
 */
export function toolAdmittedFor(toolName: string, agent: Agent | undefined): boolean {
  if (!agent?.session?.header) return CHILD_TOOLS.has(toolName)
  const header = agent.session.header
  const root = !header.parentSession && header.origin !== 'subagent'
  return root ? ROOT_TOOLS.has(toolName) : CHILD_TOOLS.has(toolName)
}

/* ── 二、配置解析：宽进严出，认不出就用默认值 ───────────────────────── */

function numberSetting(value: unknown, fallback: number, min: number): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= min ? Math.floor(parsed) : fallback
}

/** 布尔开关：配置文件里常见 true/false、"true"/"false"、1/0，全都认；认不出就用默认值 */
const TRUE_WORDS = new Set(['true', '1', 'yes', 'on'])
const FALSE_WORDS = new Set(['false', '0', 'no', 'off', ''])

function boolSetting(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value !== 0 : fallback
  if (typeof value === 'string') {
    const clean = value.trim().toLowerCase()
    if (TRUE_WORDS.has(clean)) return true
    if (FALSE_WORDS.has(clean)) return false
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

/** 把用户配置收口成 service 认识的一份（未提供的字段保持原样，开关一律显式给值） */
function settingsOf(config: WorkplanConfig): WorkplanConfig {
  return {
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
  }
}

/* ── 三、网页接口：JSON 进出，两条路由各司其职 ──────────────────────── */

function jsonResponse(res: HttpResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('content-length', String(Buffer.byteLength(body)))
  res.end(body)
}

/** GET /dsh-workplan/v9/plans：不带 planId 列全部计划，带 planId 看单份详情 */
function plansHandler(service: WorkplanService): (req: HttpRequest, res: HttpResponse) => void {
  return (req, res) => {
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
  }
}

/** POST /dsh-workplan/v9/control：只允许 hold / cancel / budget 三种动作 */
function controlHandler(service: WorkplanService): (req: HttpRequest, res: HttpResponse) => Promise<void> {
  return async (req, res) => {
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
  }
}

/** 路由注册统一走 effect：插件卸载时宿主能逐条撤销 */
function registerRoute(scope: DshContext, path: string, handler: (req: HttpRequest, res: HttpResponse) => void | Promise<void>): void {
  scope.effect(() =>
    scope.webServer?.register({
      kind: 'exact',
      path,
      auth: 'required',
      handler,
    }),
  )
}

/* ── 四、插件装配 ────────────────────────────────────────────────────── */

export function apply(ctx: DshContext, config: WorkplanConfig = {}): WorkplanService {
  const service = new WorkplanService(ctx, settingsOf(config))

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
    registerRoute(scope, '/dsh-workplan/v9/plans', plansHandler(service))
    registerRoute(scope, '/dsh-workplan/v9/control', controlHandler(service))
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
