import { readFileSync } from 'node:fs'
import { createAdaptiveProbeTool } from './adaptive-probe.js'
import {
  applyHardeningHeaders,
  createCancelTool,
  createDelegateTool,
  createDispatchTool,
  createEscalateTool,
  createFollowupTool,
  createHandoffTool,
  createHoldTool,
  createInstructTool,
  createLessonsTool,
  createReleaseTool,
  createReplanTool,
  createStatusTool,
  createUpdateTool,
  createVerifyTool,
  createWorkplanRuntime,
} from './runtime.js'

export const name = 'dsh-workplan'
export const inject = ['tools', 'systemPrompt', 'llm', 'subagents', 'sessions']
export const PLUGIN_VERSION = '7.3.1'
export const PROMPT_ORDER = 40
export const PROMPT_SECTION = [
  `dsh-workplan ${PLUGIN_VERSION}：复杂与多步任务采用单层证据核验工作计划。`,
  '规划优先由本地确定性或已批准方案结构零模型开销拆解；若用户明确要求「有不清楚的地方先询问用户再开始」，先调用 ask_user_question 确认，答复后自动建计划执行。',
  '澄清闸门：在真正调用 ask_user_question 取得用户答复前，插件不会自动建计划或派发子代理；「重试」「继续」「ok」这类控制词不算答复。',
  '工作计划运行期间，主代理严禁与子代理重复改文件或跑命令；请直接调用 dsh_workplan_dispatch(mode:"wait") 等待结果（不要高频轮询 status）。子代理共享统一请求与 Token 账本，主代理最终总结独立不占子代理剩余额度。',
  '只有逐项验收与真实工具证据通过才可宣称完成；代码改动须有真实测试退出码 0，只读分析严禁改动任何文件。',
].join('\n')

const ROOT_TOOLS = new Set([
  'dsh_workplan_dispatch', 'dsh_workplan_status', 'dsh_workplan_update', 'dsh_workplan_cancel',
  'dsh_workplan_replan', 'dsh_workplan_hold', 'dsh_workplan_release', 'dsh_workplan_followup',
  'dsh_workplan_handoff', 'dsh_workplan_lessons', 'dsh_workplan_adaptive_probe', 'dsh_workplan_instruct',
])

const CHILD_TOOLS = new Set([
  'dsh_workplan_delegate', 'dsh_workplan_escalate', 'dsh_workplan_verify',
])

const EAGER_TOOLS = new Set([
  'dsh_workplan_dispatch',
  'dsh_workplan_status',
  'dsh_workplan_cancel',
  'dsh_workplan_verify',
  'dsh_workplan_escalate',
  'dsh_workplan_delegate',
])

export function workplanToolAdmitted(toolName, session) {
  if (!session?.header) return true
  const root = !session.header.parentSession && session.header.origin !== 'subagent'
  return root ? ROOT_TOOLS.has(toolName) : CHILD_TOOLS.has(toolName)
}

const toolWhen = (toolName) => (activation) => workplanToolAdmitted(toolName, activation?.agent?.session)

function numberSetting(value, fallback, min = 0) {
  const number = Number(value)
  return Number.isFinite(number) && number >= min ? Math.floor(number) : fallback
}

export function apply(ctx, config = {}) {
  const runtime = createWorkplanRuntime(ctx, {
    cwd: typeof config.cwd === 'string' ? config.cwd : undefined,
    autoDispatch: config.autoDispatch !== false,
    minRequestIntervalMs: numberSetting(config.minRequestIntervalMs, 5_000, 1_000),
    dispatchWaitCapMs: numberSetting(config.dispatchWaitCapMs, 240_000, 1_000),
    budgetOverrides: {
      maxRequests: numberSetting(config.maxRequests, 0, 0) || undefined,
      maxTotalTokens: numberSetting(config.maxTotalTokens, 0, 0) || undefined,
    },
    // 独立再复核（返修后由另一个模型再核一遍）：默认关闭，开启前行为完全不变。
    recheckWithModel: config.recheckWithModel === true,
    catalogOptions: config.catalogCacheFile ? { cacheFile: config.catalogCacheFile } : undefined,
  })

  ctx.effect(() => ctx.systemPrompt.section({
    name: 'dsh-workplan',
    order: PROMPT_ORDER,
    text: PROMPT_SECTION,
    interpolate: false,
  }))

  const tools = [
    createDispatchTool(runtime),
    createStatusTool(runtime),
    createUpdateTool(runtime),
    createCancelTool(runtime),
    createReplanTool(runtime),
    createHoldTool(runtime),
    createReleaseTool(runtime),
    createFollowupTool(runtime),
    createInstructTool(runtime),
    createEscalateTool(runtime),
    createDelegateTool(runtime),
    createVerifyTool(runtime),
    createLessonsTool(runtime),
    createHandoffTool(runtime),
    createAdaptiveProbeTool(runtime),
  ]

  for (const tool of tools) {
    const eager = EAGER_TOOLS.has(tool.name)
    ctx.effect(() => ctx.tools.register(
      { ...tool, ...(eager ? {} : { deferLoading: true }) },
      { when: toolWhen(tool.name) },
    ))
  }

  ctx.effect(() => ctx.on('agent/pre-step', runtime.onPreStep))
  ctx.effect(() => ctx.on('agent/request', runtime.onRequest))
  ctx.effect(() => ctx.on('llm/stream', runtime.onStream))
  ctx.effect(() => ctx.on('tools/pre-execute', runtime.onToolPreExecute))
  ctx.effect(() => ctx.on('tools/result', runtime.onToolResult))

  ctx.inject(['webServer', 'connection'], (scope) => {
    scope.effect(() => scope.webServer.register({
      kind: 'exact',
      path: '/dsh-workplan/plans',
      auth: 'required',
      handler: (req, res) => runtime.route(req, res),
    }))
    scope.effect(() => scope.webServer.register({
      kind: 'exact',
      path: '/dsh-workplan/vendor/chart.umd.js',
      auth: 'anonymous',
      handler: (req, res) => {
        applyHardeningHeaders(res)
        if (req?.method !== 'GET' && req?.method !== 'HEAD') {
          res.statusCode = 405
          res.setHeader('allow', 'GET, HEAD')
          res.end()
          return
        }
        try {
          const body = readFileSync(new URL('../vendor/chart.umd.js', import.meta.url))
          res.statusCode = 200
          res.setHeader('content-type', 'text/javascript; charset=utf-8')
          res.setHeader('content-length', body.length)
          res.end(req?.method === 'HEAD' ? undefined : body)
        } catch {
          res.statusCode = 404
          res.end()
        }
      },
    }))
  })

  ctx.effect(() => () => runtime.dispose())
  return runtime
}

export const meta = {
  name,
  version: PLUGIN_VERSION,
  promptOrder: PROMPT_ORDER,
  routes: ['/dsh-workplan/plans', '/dsh-workplan/vendor/chart.umd.js'],
}

export const plannerOutputSchema = { type: 'object', additionalProperties: true }

export {
  applyHardeningHeaders,
  createCancelTool,
  createDelegateTool,
  createDispatchTool,
  createEscalateTool,
  createFollowupTool,
  createHandoffTool,
  createHoldTool,
  createInstructTool,
  createLessonsTool,
  createReleaseTool,
  createReplanTool,
  createStatusTool,
  createUpdateTool,
  createVerifyTool,
}
