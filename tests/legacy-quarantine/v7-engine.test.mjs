import test from 'node:test'
import assert from 'node:assert/strict'
import { OpenRouterCatalog } from '../src/catalog.js'
import { createWorkplanRuntime } from '../src/runtime.js'
import { SessionStore } from '../src/store.js'
import { buildDeterministicPlan, durableMessage, validatePlan } from '../src/plan.js'
import { capability, makeAgent, makeCtx, makeSession, populatedCatalog } from './v7-helper.mjs'

function setup(input = {}) {
  const session = makeSession()
  const agent = makeAgent(session, 'openrouter', input.model ?? 'vendor/a:free')
  const ctx = makeCtx({ ...input, sessions: [session] })
  const catalog = populatedCatalog(OpenRouterCatalog, input.capabilities ?? [
    capability('vendor/a:free'), capability('vendor/b:free'),
  ])
  const runtime = createWorkplanRuntime(ctx, { cwd: '/tmp', autoDispatch: input.autoDispatch ?? false, catalog, minRequestIntervalMs: 1 })
  ctx.toolResultObserver = (exec, result) => runtime.onToolResult(exec, result)
  return { session, agent, ctx, runtime, catalog }
}

function installPlanMode(ctx, agent, initial) {
  let state = initial
  ctx.get = (name) => name === 'planMode' ? { get: () => state } : undefined
  agent.ctx = ctx
  return (next) => { state = next }
}

function userMessage(text) {
  return { role: 'user', content: [{ type: 'text', text }] }
}

function approvedExit(agent, plan, callId = 'plan-approval') {
  return {
    exec: { callId, name: 'exit_plan_mode', arguments: { plan }, agent },
    result: { isError: false, value: { approved: true }, content: [] },
  }
}

test('deterministic planner creates a valid dependency graph with zero model calls', () => {
  const plan = buildDeterministicPlan({ sessionId: 's', taskText: '彻底重写插件并验证真实根因', cwd: '/tmp' })
  assert.equal(validatePlan(plan).ok, true)
  assert.equal(plan.stages[0].subtasks.length, 2)
  assert.deepEqual(plan.stages[0].subtasks[1].dependsOn, ['T1'])
})

test('plan validation rejects missing dependencies and cycles', () => {
  const plan = buildDeterministicPlan({ sessionId: 's', taskText: '彻底重写插件并验证真实根因' })
  plan.stages[0].subtasks[0].dependsOn = ['T2']
  plan.stages[0].subtasks[1].dependsOn = ['T1']
  assert.equal(validatePlan(plan).ok, false)
})

test('single-layer dispatch completes with one child and no planner request', async () => {
  const { session, agent, ctx, runtime } = setup()
  const result = await runtime.dispatch(session, agent, { task: '修复单文件函数并运行测试', mode: 'wait' })
  assert.equal(result.ok, true)
  assert.equal(result.stats.done, 1)
  assert.equal(ctx.activations.length, 1)
  assert.equal(ctx.streams.length, 0)
  assert.equal(ctx.activations[0].maxDepth, 1)
  assert.equal(ctx.activations[0].agentOptions.reasoningEffort, 'low')
  assert.ok(ctx.activations[0].agentOptions.maxTokens <= 4096)
  assert.ok(!ctx.activations[0].prompt[0].text.includes('phase-0'))
  assert.equal(runtime.status(session).engineRevision, '8.0.0-intelligent-kernel')
})

test('a text-only current model routes tool work to a configured tools-capable free model', async () => {
  const { session, agent, ctx, runtime } = setup({
    model: 'vendor/text:free',
    capabilities: [
      capability('vendor/text:free', { supportedParameters: ['max_tokens'] }),
      capability('vendor/tools:free'),
    ],
    models: { openrouter: ['vendor/text:free', 'vendor/tools:free'] },
  })
  const result = await runtime.dispatch(session, agent, { task: '修复单文件函数并运行测试', mode: 'wait' })
  assert.equal(result.ok, true)
  assert.equal(ctx.activations[0].agentOptions.model, 'vendor/tools:free')
})

test('a per-plan model override selects a free model without changing the root default', async () => {
  const { session, agent, ctx, runtime } = setup()
  const result = await runtime.dispatch(session, agent, {
    task: '编写一份新的使用说明文档', mode: 'wait', provider: 'openrouter', model: 'vendor/b:free',
  })
  assert.equal(result.ok, true)
  assert.equal(ctx.activations[0].agentOptions.model, 'vendor/b:free')
  assert.equal(agent.model.current().model, 'vendor/a:free')
})

test('empty failure never blindly starts a duplicate child or switches models', async () => {
  const { session, agent, ctx, runtime } = setup({
    results: [{ stopReason: 'error', diagnostic: '429 rate limit', output: [] }],
  })
  const result = await runtime.dispatch(session, agent, { task: '修复单文件函数并运行测试', mode: 'wait' })
  assert.equal(result.ok, false)
  assert.equal(ctx.activations.length, 1)
  assert.equal(result.statuses[0].status, 'blocked')
  assert.match(result.statuses[0].error, /限流/)
  assert.doesNotMatch(result.statuses[0].error, /429 rate limit/)
})

test('a real blocked result does not blindly retry or fabricate success', async () => {
  const { session, agent, ctx, runtime } = setup({
    results: [{ stopReason: 'error', diagnostic: 'real failure', output: [{ type: 'text', text: 'BLOCKED: real failure' }] }],
  })
  const result = await runtime.dispatch(session, agent, { task: '修复单文件函数并运行测试', mode: 'wait' })
  assert.equal(result.ok, false)
  assert.equal(ctx.activations.length, 1)
  assert.equal(result.statuses[0].status, 'blocked')
  assert.match(result.statuses[0].error, /real failure/)
})

test('plan and status updates reconstruct from the durable session log', async () => {
  const { session, agent, runtime } = setup()
  await runtime.dispatch(session, agent, { task: '修复单文件函数并运行测试', mode: 'wait' })
  await new Promise((resolve) => setImmediate(resolve))
  const replayed = new SessionStore().reconstruct(session)
  assert.equal(replayed.plan.planId, runtime.engine.record(session).plan.planId)
  assert.equal(replayed.statuses[0].status, 'done')
})

test('pre-step auto planning is deterministic and skips social and simple tasks', async () => {
  const { session, agent, ctx, runtime } = setup({ autoDispatch: true })
  const next = async () => ({ kind: 'enter', messages: [] })
  await runtime.onPreStep({ agent, messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }], step: 1, turn: 1 }, next)
  assert.equal(runtime.engine.record(session), undefined)
  const task = '修复单文件函数并运行测试'
  await runtime.onPreStep({ agent, messages: [{ role: 'user', content: [{ type: 'text', text: task }] }], step: 1, turn: 1 }, next)
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(ctx.activations.length, 0)
  const complexTask = '全面重构插件并验证真实根因'
  await runtime.onPreStep({ agent, messages: [{ role: 'user', content: [{ type: 'text', text: complexTask }] }], step: 1, turn: 2 }, next)
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.ok(runtime.engine.record(session)?.plan)
  // 7.6.0 起：复杂任务允许一次「模型拆解」请求（失败即退回模板），其余仍是零模型开销。
  assert.ok(ctx.streams.length <= 1, '复杂任务最多一次规划调用')
  assert.equal(ctx.activations.length, 2)
})

test('task sanitization preserves hyphens, slashes and line ranges in real paths', () => {
  const task = '只读核对 /Users/open/Documents/Stocks/dsh-workplan/src/engine.js 第408-449行与 src/usage.js 第73-108行'
  const plan = buildDeterministicPlan({ sessionId: 'path-test', taskText: task, cwd: '/tmp' })
  assert.equal(plan.originalRequest, task)
  assert.ok(plan.originalRequest.includes('dsh-workplan'))
  assert.ok(plan.originalRequest.includes('408-449'))
  assert.ok(plan.originalRequest.includes('73-108'))
})

test('emotional feedback never creates a paid workplan', async () => {
  const { session, agent, ctx, runtime } = setup({ autoDispatch: true })
  const next = async () => ({ kind: 'enter', messages: [] })
  const feedback = '你怎么这么笨 根本没有修复 用户刚才试了 你太笨了'
  await runtime.onPreStep({ agent, messages: [userMessage(feedback)], step: 1, turn: 1 }, next)
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(runtime.engine.record(session), undefined)
  assert.equal(ctx.activations.length, 0)
  assert.equal(ctx.streams.length, 0)
  const second = '你实在太笨了 你的脑子逻辑混乱！'
  await runtime.onPreStep({ agent, messages: [userMessage(second)], step: 1, turn: 2 }, next)
  assert.equal(runtime.engine.record(session), undefined)
  assert.equal(ctx.activations.length, 0)
})

test('plan mode waits for real approval and starts the approved plan exactly once', async () => {
  const { session, agent, ctx, runtime } = setup({ autoDispatch: true })
  const setPlanMode = installPlanMode(ctx, agent, { active: false, pending: true })
  const next = async () => ({ kind: 'enter', messages: [] })
  const original = '全面重构插件并验证真实根因'
  await runtime.onPreStep({ agent, messages: [userMessage(original)], step: 1, turn: 1 }, next)
  assert.equal(runtime.engine.record(session), undefined)
  assert.equal(ctx.activations.length, 0)
  assert.equal(ctx.streams.length, 0)

  setPlanMode({ active: true })
  const approvedPlan = '# 已批准的插件修复方案\n\n1. 修改底层触发逻辑\n2. 运行完整测试并复核证据'
  const approval = approvedExit(agent, approvedPlan, 'approval-once')
  runtime.onToolResult(approval.exec, approval.result)
  const starting = runtime.engine.approvalStarts.get(session.id)
  assert.ok(starting)
  assert.equal((await starting).ok, true)
  const record = runtime.engine.record(session)
  assert.equal(record.plan.complexity, 'complex')
  assert.match(record.plan.originalRequest, /已批准的插件修复方案/)
  assert.match(record.plan.originalRequest, /全面重构插件并验证真实根因/)
  await record.dispatchPromise
  assert.equal(ctx.activations.length, 2)
  assert.equal(ctx.streams.length, 0)

  const planId = record.plan.planId
  runtime.onToolResult(approval.exec, approval.result)
  setPlanMode({ active: false })
  await runtime.onPreStep({ agent, messages: [], step: 2, turn: 1 }, next)
  assert.equal(runtime.engine.record(session).plan.planId, planId)
  assert.equal(ctx.activations.length, 2)
})

test('rejected reviews and manual plan-mode exit never start work', async () => {
  const { session, agent, ctx, runtime } = setup({ autoDispatch: true })
  const setPlanMode = installPlanMode(ctx, agent, { active: true })
  const next = async () => ({ kind: 'enter', messages: [] })
  await runtime.onPreStep({ agent, messages: [userMessage('全面重构插件并验证真实根因')], step: 1, turn: 1 }, next)
  const dismissed = approvedExit(agent, '# 尚未批准的方案', 'dismissed')
  runtime.onToolResult(dismissed.exec, { ...dismissed.result, value: { approved: false } })
  const failed = approvedExit(agent, '# 继续规划的方案', 'revision')
  runtime.onToolResult(failed.exec, { ...failed.result, isError: true, value: undefined })
  assert.equal(runtime.engine.record(session), undefined)
  assert.equal(runtime.engine.approvalStarts.size, 0)

  setPlanMode({ active: false })
  await runtime.onPreStep({ agent, messages: [], step: 1, turn: 2 }, next)
  assert.equal(runtime.engine.record(session), undefined)
  assert.equal(ctx.activations.length, 0)
  assert.equal(ctx.streams.length, 0)
})

test('manual dispatch and existing-plan resume cannot bypass plan mode', async () => {
  const { session, agent, ctx, runtime } = setup({ autoDispatch: false })
  const setPlanMode = installPlanMode(ctx, agent, { active: true })
  const task = '全面重构插件并验证真实根因'
  const direct = await runtime.dispatch(session, agent, { task, mode: 'wait' })
  assert.equal(direct.code, 'PLAN_MODE_ACTIVE')
  assert.equal(runtime.engine.record(session), undefined)

  setPlanMode({ active: false })
  await runtime.engine.createPlan(session, agent, task, 0, { autoDispatch: false })
  setPlanMode({ active: true })
  const resumed = await runtime.dispatch(session, agent, { mode: 'wait' })
  assert.equal(resumed.code, 'PLAN_MODE_ACTIVE')
  assert.equal(ctx.activations.length, 0)
  assert.ok(ctx.streams.length <= 1, '复杂任务最多一次规划调用')
})

test('approved startup recovers the original task from the session log and accepts JSON arguments', async () => {
  const { session, agent, ctx, runtime } = setup({ autoDispatch: true })
  installPlanMode(ctx, agent, { active: true })
  const original = '全面重构插件并验证真实根因'
  session.append('user/message', { ...userMessage(original), source: { kind: 'user' } }, { surfaceOp: 'append' })
  const approval = approvedExit(agent, '# 已批准的恢复方案\n\n修改代码并完成测试', 'json-approval')
  approval.exec.arguments = JSON.stringify({ plan: approval.exec.arguments.plan })
  runtime.onToolResult(approval.exec, approval.result)
  await runtime.engine.approvalStarts.get(session.id)
  const record = runtime.engine.record(session)
  assert.match(record.plan.originalRequest, /已批准的恢复方案/)
  assert.match(record.plan.originalRequest, /全面重构插件并验证真实根因/)
  await record.dispatchPromise
  assert.equal(ctx.activations.length, 2)
})

test('projection and durable log fallbacks gate automatic planning without a plan service', async () => {
  const { session, agent, ctx, runtime } = setup({ autoDispatch: true })
  let projection = { active: true, pending: false }
  ctx.get = (name) => name === 'sessionProjections'
    ? { snapshot: () => ({ values: projection ? { plan: projection } : {} }) }
    : undefined
  agent.ctx = ctx
  const next = async () => ({ kind: 'enter', messages: [] })
  const task = '全面重构插件并验证真实根因'
  await runtime.onPreStep({ agent, messages: [userMessage(task)], step: 1, turn: 1 }, next)
  assert.equal(runtime.engine.record(session), undefined)

  projection = null
  session.append('plan/mode', { active: true })
  await runtime.onPreStep({ agent, messages: [userMessage(task)], step: 1, turn: 1 }, next)
  assert.equal(runtime.engine.record(session), undefined)
  session.append('plan/mode', { active: false })
  await runtime.onPreStep({ agent, messages: [userMessage(task)], step: 1, turn: 1 }, next)
  const record = runtime.engine.record(session)
  assert.ok(record?.plan)
  await record.dispatchPromise
  assert.equal(ctx.activations.length, 2)
})

test('subagent approvals and disabled auto dispatch stay inert', async () => {
  const childSetup = setup({ autoDispatch: true })
  childSetup.session.header.parentSession = 'root-session'
  const childApproval = approvedExit(childSetup.agent, '# 子代理方案\n\n修改并测试', 'child-approval')
  childSetup.runtime.onToolResult(childApproval.exec, childApproval.result)
  assert.equal(childSetup.runtime.engine.record(childSetup.session), undefined)
  assert.equal(childSetup.runtime.engine.approvalStarts.size, 0)
  assert.equal(childSetup.ctx.activations.length, 0)

  const disabled = setup({ autoDispatch: false })
  const approval = approvedExit(disabled.agent, '# 禁止自动派发时的方案\n\n修改并测试', 'disabled-approval')
  disabled.runtime.onToolResult(approval.exec, approval.result)
  assert.equal(disabled.runtime.engine.record(disabled.session), undefined)
  assert.equal(disabled.runtime.engine.approvalStarts.size, 0)
  assert.equal(disabled.ctx.activations.length, 0)
})

test('automatic goal rounds and later tool steps never create plans or model requests', async () => {
  const { session, agent, ctx, runtime } = setup({ autoDispatch: true })
  const next = async () => ({ kind: 'enter', messages: [] })
  const envelope = '<goal_round>\nObjective: "全面修复插件"\nRound: 4/256\n\nContinue working toward the objective.\n</goal_round>'
  await runtime.onPreStep({ agent, messages: [{ role: 'user', content: [{ type: 'text', text: envelope }] }], step: 1, turn: 1 }, next)
  await runtime.onPreStep({ agent, messages: [{ role: 'user', content: [{ type: 'text', text: '全面重构插件并验证真实根因' }] }], step: 2, turn: 1 }, next)
  const manual = await runtime.dispatch(session, agent, { task: envelope, mode: 'wait' })
  assert.equal(manual.code, 'IGNORED_INTERNAL_TASK')
  assert.equal(runtime.engine.record(session), undefined)
  assert.equal(ctx.activations.length, 0)
  assert.equal(ctx.streams.length, 0)
})

test('legacy synthetic goal plans are retired during replay and cannot dispatch', async () => {
  const { session, agent, ctx, runtime } = setup({ autoDispatch: true })
  const plan = buildDeterministicPlan({ sessionId: session.id, taskText: '<goal_round>Objective: "全面修复插件"</goal_round>', cwd: '/tmp' })
  session.append('user/message', durableMessage('workplan', '旧误派发计划', {
    kind: 'workplan-plan-v2', version: 2, planId: plan.planId, plan,
  }))
  const status = runtime.status(session)
  assert.equal(status.phase, 'cancelled')
  const dispatched = await runtime.dispatch(session, agent, { mode: 'wait' })
  assert.equal(dispatched.code, 'CANCELLED')
  assert.equal(ctx.activations.length, 0)
  assert.equal(ctx.streams.length, 0)
})

test('wait mode awaits an automatically started new plan instead of returning early', async () => {
  const { session, agent, runtime } = setup({ autoDispatch: true })
  const result = await runtime.dispatch(session, agent, { task: '修复单文件函数并运行测试', mode: 'wait' })
  assert.equal(result.ok, true)
  assert.equal(result.stats.done, 1)
  assert.notEqual(result.code, 'ALREADY_RUNNING')
})

test('default tool dispatch is async and starts exactly one execution chain', async () => {
  const { session, agent, ctx, runtime } = setup({ autoDispatch: true })
  const started = await runtime.dispatch(session, agent, { task: '修复单文件函数并运行测试' })
  assert.equal(started.started, true)
  assert.equal(started.mode, 'async')
  const done = await runtime.engine.record(session).dispatchPromise
  assert.equal(done.stats.done, 1)
  assert.equal(ctx.activations.length, 1)
})

test('async dispatch returns before a slow catalog request settles', async () => {
  const { session, agent, runtime } = setup()
  let releaseCatalog
  const pending = new Promise((resolve) => { releaseCatalog = resolve })
  runtime.catalog.load = () => pending
  const started = await runtime.dispatch(session, agent, { task: '修复单文件函数并运行测试' })
  assert.equal(started.mode, 'async')
  assert.equal(started.started, true)
  releaseCatalog()
  const done = await runtime.engine.record(session).dispatchPromise
  assert.equal(done.stats.done, 1)
})

test('first dispatch defers chat notices until after the tool result', async () => {
  const { session, agent, runtime } = setup()
  const before = session.events.length
  const started = await runtime.dispatch(session, agent, { task: '修复单文件函数并运行测试' })
  assert.equal(started.started, true)
  assert.equal(session.events.length, before)
  await new Promise((resolve) => setImmediate(resolve))
  assert.ok(session.events.length > before)
  await runtime.engine.record(session).dispatchPromise
})

test('a new task passed to dispatch does not reuse an already completed plan', async () => {
  const { session, agent, runtime } = setup()
  const first = await runtime.dispatch(session, agent, { task: '修复单文件函数并运行测试', mode: 'wait' })
  const second = await runtime.dispatch(session, agent, { task: '编写一份新的使用说明文档', mode: 'wait' })
  assert.equal(second.ok, true)
  assert.notEqual(second.planId, first.planId)
})

test('long wait returns a truthful running snapshot without cancelling background work', async () => {
  const { session, agent, ctx, runtime } = setup()
  let settle
  const pending = new Promise((resolve) => { settle = resolve })
  ctx.subagents.startActivation = async (spec) => ({
    childId: 'child-slow', name: 'slow', result: pending, dispose: async () => {},
  })
  const slowRuntime = (await import('../src/runtime.js')).createWorkplanRuntime(ctx, {
    cwd: '/tmp', autoDispatch: false, catalog: runtime.catalog, dispatchWaitCapMs: 5,
  })
  const waiting = await slowRuntime.dispatch(session, agent, { task: '修复单文件函数并运行测试', mode: 'wait' })
  assert.equal(waiting.code, 'STILL_RUNNING')
  slowRuntime.onToolResult({
    callId: 'slow-test', name: 'bash', arguments: { command: 'npm test' },
    agent: { session: { id: 'child-slow' } },
  }, { isError: false, meta: { exitCode: 0 }, content: [{ type: 'text', text: 'passed' }] })
  settle({
    stopReason: 'completed',
      output: [{ type: 'text', text: '完成\n<!-- WORKPLAN_EVIDENCE:START -->\n{"status":"done","summary":"后台完成","acceptance":[{"criterion":"后台任务","result":"pass","evidence":"真实工具证据"}]}\n<!-- WORKPLAN_EVIDENCE:END -->' }],
  })
  const done = await slowRuntime.engine.record(session).dispatchPromise
  assert.equal(done.stats.done, 1)
})

test('agent/request leaves an unbound session unchanged', async () => {
  const { runtime } = setup()
  const config = await runtime.onRequest({}, async () => ({ provider: 'openrouter', model: 'vendor/a:free', reasoningEffort: 'high', maxTokens: 9999 }))
  assert.equal(config.maxTokens, 9999)
  assert.equal(config.provider, 'openrouter')
  assert.equal(config.model, 'vendor/a:free')
  assert.equal(config.reasoningEffort, 'high')
  const withoutCap = await runtime.onRequest({}, async () => ({ provider: 'openrouter', model: 'vendor/a:free' }))
  assert.equal('maxTokens' in withoutCap, false)
})
