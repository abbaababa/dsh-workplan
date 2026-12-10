import test from 'node:test'
import assert from 'node:assert/strict'
import { OpenRouterCatalog } from '../src/catalog.js'
import { childAgentOptions, estimateMessagesTokens, estimateTextTokens, selectReasoningEffort } from '../src/budget.js'
import { createWorkplanRuntime } from '../src/runtime.js'
import { classifyTask } from '../src/plan.js'
import { RequestScheduler } from '../src/scheduler.js'
import { budgetFor, emptyUsage } from '../src/usage.js'
import { SessionStore } from '../src/store.js'
import { capability, makeAgent, makeCtx, makeSession, populatedCatalog } from './v7-helper.mjs'
import * as baselinePlan from '../.backups/pre-quality-token-20261205/src/plan.js'
import * as currentPlan from '../src/plan.js'
import * as baselineBudget from '../.backups/pre-quality-token-20261205/src/budget.js'

function setup(input = {}) {
  const session = makeSession()
  const agent = makeAgent(session, 'openrouter', input.model ?? 'vendor/a:free')
  const ctx = makeCtx({ ...input, sessions: [session] })
  const catalog = populatedCatalog(OpenRouterCatalog, input.capabilities ?? [capability('vendor/a:free'), capability('vendor/b:free')])
  const runtime = createWorkplanRuntime(ctx, {
    cwd: '/tmp', autoDispatch: input.autoDispatch ?? false, catalog,
    minRequestIntervalMs: 1, dispatchWaitCapMs: input.dispatchWaitCapMs,
  })
  ctx.toolResultObserver = (exec, result) => runtime.onToolResult(exec, result)
  return { session, agent, ctx, runtime }
}

function evidence(status, summary, criterion = '逐项要求') {
  return {
    stopReason: status === 'blocked' ? 'completed' : status,
    output: [{ type: 'text', text: `${summary}\n<!-- WORKPLAN_EVIDENCE:START -->\n${JSON.stringify({
      status: status === 'completed' ? 'done' : 'blocked', summary, artifacts: [],
      acceptance: [{ criterion, result: status === 'completed' ? 'pass' : 'fail', evidence: '真实工具与文件证据' }],
    })}\n<!-- WORKPLAN_EVIDENCE:END -->` }],
  }
}

test('task tiers keep simple work cheap and escalate uncertain complex work', () => {
  assert.equal(classifyTask('修复单文件函数并运行测试'), 'simple')
  assert.equal(classifyTask('修改多个模块并补充测试'), 'standard')
  assert.equal(classifyTask('全方位深入重构插件'), 'complex')
  assert.equal(classifyTask('短任务', 'complex'), 'complex')
})

test('complex work uses one executor and one independent reviewer with verified delivery', async () => {
  const { session, agent, ctx, runtime } = setup()
  const result = await runtime.dispatch(session, agent, { task: '全方位重构插件并验证真实根因', mode: 'wait' })
  assert.equal(result.ok, true)
  assert.equal(result.deliveryReady, true)
  assert.equal(ctx.activations.length, 2)
  assert.equal(ctx.activations[0].maxDepth, 1)
  assert.equal(ctx.activations[1].agentOptions.maxTokens <= 4096, true)
  assert.match(ctx.activations[1].prompt[0].text, /只读核对/)
  assert.ok(result.statuses.every((x) => x.closure === 'verified'))
})

test('self-reported success without acceptance evidence cannot close a task', async () => {
  const { session, agent, runtime } = setup({
    results: [{ stopReason: 'completed', output: [{ type: 'text', text: '已完成' }] }],
  })
  const result = await runtime.dispatch(session, agent, { task: '修复单文件函数并运行测试', mode: 'wait' })
  assert.equal(result.ok, false)
  assert.match(result.statuses[0].error, /逐项验收证据/)
})

test('code claims without an observed successful test cannot close a task', async () => {
  const { session, agent, runtime } = setup({ autoToolEvidence: false })
  const result = await runtime.dispatch(session, agent, { task: '修复单文件函数并运行测试', mode: 'wait' })
  assert.equal(result.ok, false)
  assert.match(result.statuses[0].error, /真实测试命令/)
})

test('a failed review creates exactly one bounded repair and closes original findings', async () => {
  const { session, agent, ctx, runtime } = setup({
    results: [evidence('completed', '实现完成'), evidence('blocked', '复盘发现遗漏'), evidence('completed', '修复完成')],
  })
  const result = await runtime.dispatch(session, agent, { task: '全方位重构插件并验证真实根因', mode: 'wait' })
  // 返修默认追加独立复检：执行 + 复盘 + 返修 + 复检 = 4 个激活。
  assert.equal(ctx.activations.length, 4)
  assert.equal(runtime.engine.record(session).repairCount, 1)
  assert.equal(result.ok, true)
  assert.match(result.statuses[1].summary, /T4 已完成独立复检/)
  await new Promise((resolve) => setImmediate(resolve))
  const replayed = new SessionStore().reconstruct(session)
  assert.equal(replayed.statuses.length, 4)
  assert.ok(replayed.statuses.every((x) => x.status === 'done'))
})

test('a failed independent recheck cannot close the original review', async () => {
  const { session, agent, ctx, runtime } = setup({
    results: [
      evidence('completed', '实现完成'),
      evidence('blocked', '复盘发现遗漏'),
      evidence('completed', '修复完成'),
      evidence('blocked', '独立复检发现返修仍不完整'),
    ],
  })
  const result = await runtime.dispatch(session, agent, { task: '全方位重构插件并验证真实根因', mode: 'wait' })
  assert.equal(ctx.activations.length, 4)
  assert.equal(result.ok, false)
  assert.equal(result.statuses[1].status, 'blocked', '复检失败时复盘行必须保持受阻')
  assert.equal(result.statuses[3].status, 'blocked')
  assert.doesNotMatch(String(result.statuses[1].summary), /独立复检：返修有效/)
})

test('automatic simple root work preserves explicit output and defaults only when absent', async () => {
  const { session, agent, runtime } = setup()
  runtime.engine.prepareRootBudget(session, '修复单文件函数并运行测试')
  const config = await runtime.onRequest({ agent }, async () => ({
    provider: 'openrouter', model: 'vendor/a:free', reasoningEffort: 'max', maxTokens: 4096,
  }))
  assert.equal(config.reasoningEffort, 'low')
  assert.equal(config.maxTokens, 4096)
  const defaulted = await runtime.onRequest({ agent }, async () => ({
    provider: 'openrouter', model: 'vendor/a:free', reasoningEffort: 'max',
  }))
  assert.equal(defaulted.reasoningEffort, 'low')
  assert.equal(defaulted.maxTokens, 4096)
})

test('input estimates include tool-call arguments instead of hiding their tokens', () => {
  const messages = [{ role: 'assistant', content: [{ type: 'tool-call', name: 'bash', arguments: 'x'.repeat(400) }] }]
  assert.ok(estimateMessagesTokens(messages) >= 100)
})

test('root cannot duplicate writes while a child owns the execution chain', async () => {
  const { session, agent, runtime } = setup()
  await runtime.engine.createPlan(session, agent, '全方位重构插件并验证真实根因', 0, { autoDispatch: false })
  runtime.engine.record(session).running = true
  const next = async () => ({ kind: 'allow' })
  const denied = await runtime.onToolPreExecute({ name: 'bash', agent }, next)
  const allowed = await runtime.onToolPreExecute({ name: 'dsh_workplan_status', agent }, next)
  assert.equal(denied.kind, 'deny')
  assert.equal(allowed.kind, 'allow')
})

test('child verification uses the child session identity and real quality gate', async () => {
  const { session, agent, ctx, runtime } = setup()
  let settle
  const pending = new Promise((resolve) => { settle = resolve })
  ctx.subagents.startActivation = async (spec) => ({ childId: spec.childId, result: pending, dispose: async () => {} })
  await runtime.dispatch(session, agent, { task: '修复单文件函数并运行测试', mode: 'async' })
  for (let i = 0; i < 20 && !runtime.engine.record(session).statuses[0].childId; i += 1) await new Promise((resolve) => setImmediate(resolve))
  const childId = runtime.engine.record(session).statuses[0].childId
  assert.ok(childId)
  runtime.onToolResult({ callId: 'real-test', name: 'bash', arguments: { command: 'npm test' }, agent: { session: { id: childId } } },
    { isError: false, meta: { exitCode: 0 }, content: [{ type: 'text', text: 'passed' }] })
  const verified = await runtime.childAction({ id: childId }, {
    action: 'verify', allPassed: true, acceptance: [{ criterion: '修复并测试', result: 'pass', evidence: 'real-test 退出码 0' }],
  })
  assert.equal(verified.ok, true)
  assert.equal(runtime.engine.record(session).statuses[0].closure, 'verified')
  settle({ stopReason: 'error', diagnostic: '测试收尾', output: [] })
  await runtime.engine.record(session).dispatchPromise
})

test('manual done labels cannot bypass verified delivery', async () => {
  const { session, agent, runtime } = setup()
  await runtime.engine.createPlan(session, agent, '编写一份新的使用说明文档', 0, { autoDispatch: false })
  runtime.update(session, agent, { subtaskId: 'T1', status: 'done', note: '人工标记' })
  const status = runtime.status(session)
  assert.equal(status.deliveryReady, false)
  assert.equal(status.phase, 'blocked')
})

test('wait joins an existing execution chain instead of returning ALREADY_RUNNING', async () => {
  const { session, agent, ctx, runtime } = setup({ dispatchWaitCapMs: 5 })
  let settle
  const pending = new Promise((resolve) => { settle = resolve })
  ctx.subagents.startActivation = async (spec) => ({ childId: spec.childId, result: pending, dispose: async () => {} })
  await runtime.dispatch(session, agent, { task: '修复单文件函数并运行测试', mode: 'async' })
  const waiting = await runtime.dispatch(session, agent, { mode: 'wait' })
  assert.equal(waiting.code, 'STILL_RUNNING')
  settle({ stopReason: 'error', diagnostic: '测试结束', output: [] })
  await runtime.engine.record(session).dispatchPromise
})

test('unified request budget counts retries and blocks the next request before invocation', async () => {
  const scheduler = new RequestScheduler({ minIntervalMs: 1 })
  const record = { plan: { complexity: 'simple' }, budget: budgetFor('simple', { maxRequests: 2 }), usage: emptyUsage() }
  scheduler.attach('s', record, 'executor')
  let calls = 0
  const options = { provider: 'other', model: 'x', sessionId: 's', messages: [{ role: 'user', content: 'hi' }], maxTokens: 20 }
  async function* unit() {
    calls += 1
    yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  for (let i = 0; i < 2; i += 1) for await (const _ of scheduler.stream(options, unit, { serialized: false })) { /* drain */ }
  await assert.rejects(async () => {
    for await (const _ of scheduler.stream(options, unit, { serialized: false })) { /* must not run */ }
  }, /请求上限/)
  assert.equal(calls, 2)
  assert.equal(record.usage.requests, 2)
  assert.equal(record.usage.totalTokens, 24)
  assert.equal(record.usage.source, 'actual')
})

test('cache read and write tokens count when the provider omits totalTokens', async () => {
  const scheduler = new RequestScheduler({ minIntervalMs: 1 })
  const record = { plan: { complexity: 'standard' }, budget: budgetFor('standard'), usage: emptyUsage() }
  scheduler.attach('s', record, 'executor')
  const options = { provider: 'other', model: 'x', sessionId: 's', messages: [], maxTokens: 20 }
  for await (const _ of scheduler.stream(options, async function* () {
    yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 20, cacheReadTokens: 1000, cacheWriteTokens: 500 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }, { serialized: false })) { /* drain */ }
  assert.equal(record.usage.totalTokens, 1530)
  assert.equal(record.usage.cacheWriteTokens, 500)
})

test('token and execution-reserve budgets reject before any model stream starts', async () => {
  const scheduler = new RequestScheduler()
  const record = { plan: { complexity: 'complex' }, budget: budgetFor('complex', { maxTotalTokens: 10_000 }), usage: emptyUsage() }
  scheduler.attach('s', record, 'executor')
  let called = false
  const options = { provider: 'other', model: 'x', sessionId: 's', messages: [{ role: 'user', content: '任务' }], maxTokens: 8000 }
  await assert.rejects(async () => {
    for await (const _ of scheduler.stream(options, async function* () { called = true }, { serialized: false })) { /* no-op */ }
  }, /执行阶段|Token 硬上限|最后一次交付/)
  assert.equal(called, false)
  assert.equal(record.usage.requests, 0)
})

test('default complex budget covers real multi-step child conversations', () => {
  const budget = budgetFor('complex')
  assert.equal(budget.maxTotalTokens, 500_000)
  assert.equal(budget.maxOutputTokens, 16384)
  assert.ok(budget.maxTotalTokens - budget.reviewReserveTokens >= 400_000)
})

test('coordinator responses never consume or reject the worker budget', async () => {
  const scheduler = new RequestScheduler()
  const record = { plan: { complexity: 'complex' }, budget: budgetFor('complex'), usage: emptyUsage() }
  scheduler.attach('root', record, 'coordinator')
  let called = false
  const options = {
    provider: 'other', model: 'x', sessionId: 'root', maxTokens: 384_000,
    messages: [{ role: 'user', content: '主'.repeat(300_000) }],
  }
  for await (const _ of scheduler.stream(options, async function* () {
    called = true
    yield { type: 'usage', usage: { inputTokens: 300_000, outputTokens: 20, totalTokens: 300_020 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }, { serialized: false })) { /* drain */ }
  assert.equal(called, true)
  assert.equal(record.usage.requests, 0)
  assert.equal(record.usage.totalTokens, 0)
})

test('budget rejection exposes actionable reservation arithmetic', async () => {
  const scheduler = new RequestScheduler()
  const record = { plan: { complexity: 'complex' }, budget: budgetFor('complex', { maxTotalTokens: 80_000 }), usage: emptyUsage() }
  scheduler.attach('child', record, 'executor')
  const options = { provider: 'other', model: 'x', sessionId: 'child', messages: [], maxTokens: 384_000 }
  await assert.rejects(async () => {
    for await (const _ of scheduler.stream(options, async function* () {}, { serialized: false })) { /* no-op */ }
  }, (error) => {
    assert.equal(error.code, 'WORKPLAN_BUDGET_EXCEEDED')
    assert.match(error.message, /384000/)
    assert.match(error.message, /80000/)
    assert.match(error.message, /未发送新请求/)
    return true
  })
})

test('reasoning adaptation uses Qwen xhigh and removes unsupported efforts', () => {
  const qwen = capability('qwen/free:free', { reasoningEfforts: ['low', 'medium', 'xhigh'] })
  assert.equal(selectReasoningEffort(qwen.id, 'max', qwen, null), 'xhigh')
  const textOnly = capability('vendor/text:free', { supportedParameters: ['max_tokens'] })
  assert.equal(selectReasoningEffort(textOnly.id, 'high', textOnly, null), undefined)
  const selected = childAgentOptions({ provider: 'openrouter', model: qwen.id, role: 'executor', profile: budgetFor('complex') }, qwen, null, 'max')
  assert.equal(selected.reasoningEffort, 'xhigh')
  assert.equal(selected.maxTokens, 4096)
  const qwenMax = capability('qwen/qwen4-max', { isFree: false, contextWindow: 1_000_000, maxOutputTokens: 131_072, reasoningEfforts: ['xhigh', 'high', 'low', 'none'] })
  const maxExec = childAgentOptions({ provider: 'openrouter', model: qwenMax.id, role: 'execute', profile: budgetFor('complex') }, qwenMax, { defaultMaxTokens: 65536 }, 'max')
  assert.equal(maxExec.reasoningEffort, 'xhigh')
  assert.equal(maxExec.maxTokens, 16384)
})

test('source-bound offline benchmark reduces complex estimated input/prompt overhead by at least 40 percent', () => {
  const taskText = '全方位重构插件并验证真实根因，保持所有验收要求'
  function measure(planModule, extraPlannerOverhead) {
    const plan = planModule.buildDeterministicPlan({ sessionId: 's', taskText, cwd: '/tmp', complexity: 'complex' })
    const record = { plan, statuses: planModule.createStatuses(plan), toolEvidence: [] }
    const tokens = plan.stages[0].subtasks.map((subtask) => estimateTextTokens(planModule.buildChildPrompt(record, subtask)))
    return { tasks: tokens.length, tokens: tokens.reduce((a, b) => a + b, 0) + extraPlannerOverhead }
  }
  const baseline = measure(baselinePlan, 1200)
  const current = measure(currentPlan, 0)
  const reduction = 1 - current.tokens / baseline.tokens
  console.log(`TOKEN_BENCHMARK baseline=${baseline.tokens} candidate=${current.tokens} reduction=${(reduction * 100).toFixed(1)}% tasks=${baseline.tasks}->${current.tasks}`)
  assert.equal(baseline.tasks, 3)
  assert.equal(current.tasks, 2)
  assert.ok(reduction >= 0.4)
})
