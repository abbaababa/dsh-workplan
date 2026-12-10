import test from 'node:test'
import assert from 'node:assert/strict'
import { compactMessages, resolveBudget } from '../src/budget.js'
import { OpenRouterCatalog } from '../src/catalog.js'
import { classifyFailure, publicFailure } from '../src/errors.js'
import { createWorkplanRuntime } from '../src/runtime.js'
import { createAdaptiveProbeTool } from '../src/adaptive-probe.js'
import { SessionStore } from '../src/store.js'
import { capability, makeAgent, makeCtx, makeSession, populatedCatalog } from './v7-helper.mjs'

function setup(input = {}) {
  const session = makeSession()
  const agent = makeAgent(session)
  const ctx = makeCtx({ ...input, sessions: [session] })
  const catalog = populatedCatalog(OpenRouterCatalog, input.capabilities ?? [capability('vendor/a:free'), capability('vendor/b:free')])
  const runtime = createWorkplanRuntime(ctx, { cwd: '/tmp', autoDispatch: false, catalog, minRequestIntervalMs: 1 })
  ctx.toolResultObserver = (exec, result) => runtime.onToolResult(exec, result)
  return { session, agent, ctx, runtime }
}

test('unbound request preserves 16384 and does not invent a cap', async () => {
  const { runtime } = setup()
  const original = { provider: 'openrouter', model: 'qwen/qwen4-max', reasoningEffort: 'xhigh', maxTokens: 16384 }
  assert.deepEqual(await runtime.onRequest({}, async () => original), original)
  const uncapped = { provider: 'openrouter', model: 'vendor/a:free' }
  assert.deepEqual(await runtime.onRequest({}, async () => uncapped), uncapped)
})

test('bound root preserves explicit 16384 while an absent cap stays economical', async () => {
  const { session, agent, ctx, runtime } = setup({ capabilities: [capability('vendor/a:free', { maxOutputTokens: 32768 })] })
  ctx.llm.resolveModelInfo = async () => ({ context: { contextWindow: 1000000 }, defaultMaxTokens: 32768, reasoning: { efforts: [{ id: 'low' }, { id: 'high' }, { id: 'xhigh' }] } })
  runtime.engine.prepareRootBudget(session, '修复单文件函数并运行测试')
  const explicit = await runtime.onRequest({ agent }, async () => ({ provider: 'openrouter', model: 'vendor/a:free', reasoningEffort: 'xhigh', maxTokens: 16384 }))
  assert.equal(explicit.maxTokens, 16384)
  assert.equal(explicit.reasoningEffort, 'low')
  const defaulted = await runtime.onRequest({ agent }, async () => ({ provider: 'openrouter', model: 'vendor/a:free' }))
  assert.equal(defaulted.maxTokens, 4096)
})

test('qwen4-max keeps 16384 and xhigh after plan-mode execution begins', async () => {
  const { session, agent, ctx, runtime } = setup()
  ctx.llm.resolveModelInfo = async () => ({ context: { contextWindow: 1000000 }, defaultMaxTokens: 16384, reasoning: { efforts: [{ id: 'low' }, { id: 'xhigh' }] } })
  await runtime.engine.createPlan(session, agent, '修改多个模块并补充测试', 0, { autoDispatch: false })
  const config = await runtime.onRequest({ agent }, async () => ({
    provider: 'openrouter', model: 'qwen/qwen4-max', reasoningEffort: 'xhigh', maxTokens: 16384,
  }))
  assert.equal(config.maxTokens, 16384)
  assert.equal(config.reasoningEffort, 'xhigh')
})

test('a legacy plugin-written 2048 or 3072 root header is repaired once on resume', async () => {
  const { session, agent, ctx, runtime } = setup()
  ctx.llm.resolveModelInfo = async () => ({ context: { contextWindow: 1000000 }, defaultMaxTokens: 16384, reasoning: { efforts: [{ id: 'xhigh' }] } })
  await runtime.engine.createPlan(session, agent, '修改多个模块并补充测试', 0, { autoDispatch: false })
  delete runtime.engine.record(session).requestPolicy.outputPolicy
  const config2048 = await runtime.onRequest({ agent }, async () => ({ provider: 'openrouter', model: 'qwen/qwen4-max', reasoningEffort: 'xhigh', maxTokens: 2048 }))
  assert.equal(config2048.maxTokens, 16384)
  runtime.engine.record(session).requestPolicy.outputPolicy = 'explicit-preference-v2'
  const config3072 = await runtime.onRequest({ agent }, async () => ({ provider: 'openrouter', model: 'qwen/qwen4-max', reasoningEffort: 'xhigh', maxTokens: 3072 }))
  assert.equal(config3072.maxTokens, 16384)
})

test('a deliberate 2048 choice on the new policy is still respected', async () => {
  const { session, agent, ctx, runtime } = setup()
  ctx.llm.resolveModelInfo = async () => ({ context: { contextWindow: 1000000 }, defaultMaxTokens: 16384, reasoning: { efforts: [{ id: 'xhigh' }] } })
  await runtime.engine.createPlan(session, agent, '修改多个模块并补充测试', 0, { autoDispatch: false })
  const config = await runtime.onRequest({ agent }, async () => ({ provider: 'openrouter', model: 'qwen/qwen4-max', reasoningEffort: 'xhigh', maxTokens: 2048 }))
  assert.equal(config.maxTokens, 2048)
})

test('provider and total-task ceilings still bound explicit output', () => {
  const model = capability('vendor/a:free', { contextWindow: 32768, maxOutputTokens: 1000 })
  assert.equal(resolveBudget({ capability: model, requestedMaxTokens: 16384, role: 'root' }).maxTokens, 1000)
  assert.equal(resolveBudget({ capability: capability('vendor/a:free'), requestedMaxTokens: 16384, role: 'root', remainingTokens: 1200 }).maxTokens, 1200)
})

test('child request keeps its parent 80000 budget and never resurrects the 384000 runtime default', async () => {
  const { session, runtime } = setup()
  const created = await runtime.engine.createPlan(session, makeAgent(session), '全面分析插件预算并运行回归测试', 0, {
    autoDispatch: false, complexity: 'complex', maxTotalTokens: 80_000,
  })
  assert.equal(created.ok, true)
  const record = runtime.engine.record(session)
  assert.equal(record.budget.maxTotalTokens, 80_000)
  const child = makeSession('child-budget-binding')
  child.header.parentSession = session.id
  const childAgent = makeAgent(child, 'openrouter', 'vendor/a:free', 'max')
  runtime.scheduler.attach(child.id, record, 'executor')
  runtime.catalog.runtimeInfo = async () => ({
    context: { contextWindow: 1_048_576 }, defaultMaxTokens: 384_000,
    reasoning: { efforts: [{ id: 'max' }] },
  })
  delete record.requestPolicy.outputPolicy
  const config = await runtime.onRequest({ agent: childAgent }, async () => ({
    provider: 'openrouter', model: 'vendor/a:free', reasoningEffort: 'max', maxTokens: 16384,
  }))
  assert.equal(config.maxTokens, 8192)
  assert.equal(runtime.scheduler.contextFor(child.id).record, record)
  assert.equal(runtime.engine.record(child), undefined)
  let providerCalled = false
  for await (const _ of runtime.onStream({
    ...config, sessionId: child.id, messages: [{ role: 'user', content: '执行只读分析' }], tools: [],
  }, async function* () {
    providerCalled = true
    yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })) { /* drain the verified child request */ }
  assert.equal(providerCalled, true)
  assert.equal(record.usage.requests, 1)
  assert.equal(record.usage.totalTokens, 120)
})

test('a reasoning-only truncation retries once with more output and no duplicate side effects', async () => {
  const { session, agent, ctx, runtime } = setup({ results: [{ stopReason: 'max-tokens', output: [{ type: 'reasoning', text: '内部分析' }] }, undefined] })
  const result = await runtime.dispatch(session, agent, { task: '修改多个模块并补充测试', mode: 'wait' })
  assert.equal(result.ok, true)
  assert.equal(ctx.activations.length, 2)
  assert.equal(ctx.activations[1].agentOptions.maxTokens, ctx.activations[0].agentOptions.maxTokens * 2)
  assert.equal(result.statuses[0].outputRetryCount, 1)
})

test('a second truncation or visible partial output never causes another run', async () => {
  const twice = setup({ results: [
    { stopReason: 'max-tokens', output: [{ type: 'reasoning', text: '第一次' }] },
    { stopReason: 'max-tokens', output: [{ type: 'reasoning', text: '第二次' }] },
    { stopReason: 'max-tokens', output: [{ type: 'reasoning', text: '第三次' }] },
  ] })
  const failed = await twice.runtime.dispatch(twice.session, twice.agent, { task: '修改多个模块并补充测试', mode: 'wait' })
  assert.equal(failed.ok, false)
  assert.equal(twice.ctx.activations.length, 3)
  const partial = setup({ results: [
    { stopReason: 'max-tokens', output: [{ type: 'text', text: '已经写出的正文' }] },
    { stopReason: 'max-tokens', output: [{ type: 'text', text: '已经写出的正文' }] },
    { stopReason: 'max-tokens', output: [{ type: 'text', text: '已经写出的正文' }] },
  ] })
  await partial.runtime.dispatch(partial.session, partial.agent, { task: '修改多个模块并补充测试', mode: 'wait' })
  // 截断后最多补写两次：两次仍截断就停，绝不无限重跑。
  assert.equal(partial.ctx.activations.length, 3)
})

test('public failures are friendly and retain detail only in diagnostics', () => {
  const info = publicFailure({ status: 429, message: '429 rate limit\nstack trace' })
  assert.equal(info.kind, 'rate-limit')
  assert.match(info.message, /限流/)
  assert.doesNotMatch(info.message, /429|stack/)
  assert.match(info.detail, /429/)
  assert.equal(classifyFailure({ stopReason: 'max-tokens' }), 'max-tokens')
})

test('message compaction is idempotent and never mutates its input', () => {
  const original = [{ role: 'user', content: [{ type: 'text', text: '长任务'.repeat(1000) }] }]
  const snapshot = structuredClone(original)
  const once = compactMessages(original, 500)
  const twice = compactMessages(once, 500)
  assert.deepEqual(original, snapshot)
  assert.deepEqual(twice, once)
  assert.equal((once[0].content[0].text.match(/已截断/g) ?? []).length, 1)
})

test('explicit output survives a smaller DSH default on every provider', async () => {
  const { session, agent, ctx, runtime } = setup({ capabilities: [capability('vendor/a:free', { maxOutputTokens: 32768 })] })
  ctx.llm.resolveModelInfo = async () => ({ context: { contextWindow: 1000000 }, defaultMaxTokens: 4096, reasoning: { efforts: [{ id: 'low' }] } })
  runtime.engine.prepareRootBudget(session, '修复单文件函数并运行测试')
  const openrouter = await runtime.onRequest({ agent }, async () => ({ provider: 'openrouter', model: 'vendor/a:free', maxTokens: 16384 }))
  assert.equal(openrouter.maxTokens, 16384)
  const deepseek = await runtime.onRequest({ agent }, async () => ({ provider: 'deepseek', model: 'deepseek-chat', maxTokens: 16384 }))
  assert.equal(deepseek.maxTokens, 16384)
})

test('creating a new plan retires stale simple-task remaining budget', async () => {
  const { session, agent, ctx, runtime } = setup({ capabilities: [capability('vendor/a:free', { maxOutputTokens: 32768 })] })
  ctx.llm.resolveModelInfo = async () => ({ context: { contextWindow: 1000000 }, defaultMaxTokens: 32768, reasoning: { efforts: [{ id: 'low' }] } })
  const root = runtime.engine.prepareRootBudget(session, '修复单文件函数并运行测试')
  root.usage.totalTokens = root.budget.maxTotalTokens - 1000
  await runtime.engine.createPlan(session, agent, '全面重构插件并验证真实根因', 0, { autoDispatch: false })
  assert.equal(runtime.engine.rootBudgets.has(session.id), false)
  const config = await runtime.onRequest({ agent }, async () => ({ provider: 'openrouter', model: 'vendor/a:free', maxTokens: 16384 }))
  assert.equal(config.maxTokens, 16384)
})

test('resume allowance survives replay and never executes a third blocked run', async () => {
  const input = { results: [{ stopReason: 'error', diagnostic: 'still blocked', output: [] }, { stopReason: 'error', diagnostic: 'still blocked', output: [] }] }
  const { session, agent, ctx, runtime } = setup(input)
  await runtime.dispatch(session, agent, { task: '修改多个模块并补充测试', mode: 'wait' })
  await runtime.dispatch(session, agent, { mode: 'wait' })
  assert.equal(ctx.activations.length, 2)
  const replayed = createWorkplanRuntime(ctx, { cwd: '/tmp', autoDispatch: false, catalog: runtime.catalog })
  const third = await replayed.dispatch(session, agent, { mode: 'wait' })
  assert.equal(third.code, 'RESUME_EXHAUSTED')
  assert.equal(ctx.activations.length, 2)
})

test('replan and release are durable and invalid replan is atomic', async () => {
  const { session, agent, runtime } = setup()
  await runtime.engine.createPlan(session, agent, '修改多个模块并补充测试', 0, { autoDispatch: false })
  const record = runtime.engine.record(session)
  const before = record.plan.stages[0].subtasks[0].title
  const invalid = runtime.replan(session, agent, { action: 'replace', subtaskId: 'T1', subtask: { id: 'T1', department: 'invalid' } })
  assert.equal(invalid.ok, false)
  assert.equal(record.plan.stages[0].subtasks[0].title, before)
  const subtask = { ...record.plan.stages[0].subtasks[0], title: '替换后的任务' }
  assert.equal(runtime.replan(session, agent, { action: 'replace', subtaskId: 'T1', subtask }).ok, true)
  runtime.hold(session, { reason: 'pause' })
  await runtime.release(session, agent)
  const replayed = new SessionStore().reconstruct(session)
  assert.equal(replayed.plan.stages[0].subtasks[0].title, '替换后的任务')
  assert.equal(replayed.hold, null)
})

test('probe configuration failures never render raw upstream details', async () => {
  const { agent, ctx, runtime } = setup()
  ctx.llm.isModelInCatalog = async () => { const error = new Error('401 secret-api-key raw upstream detail'); error.status = 401; throw error }
  const tool = createAdaptiveProbeTool(runtime)
  const result = await tool.execute({ model: 'vendor/a:free' }, { agent })
  assert.equal(result.ok, false)
  assert.match(result.error, /授权|密钥/)
  assert.doesNotMatch(tool.output.render({}, result)[0].text, /secret-api-key|raw upstream/)
})
