import test from 'node:test'
import assert from 'node:assert/strict'

import { OpenRouterCatalog } from '../src/catalog.js'
import { buildContinuationPrompt, durableMessage } from '../src/plan.js'
import { createWorkplanRuntime } from '../src/runtime.js'
import { SessionStore } from '../src/store.js'
import {
  budgetFor,
  DELIVERY_OUTPUT_MAX,
  DELIVERY_OUTPUT_MIN,
  emptyUsage,
  MAX_DELIVERY_ATTEMPTS,
  UsageLedger,
} from '../src/usage.js'
import { capability, makeAgent, makeCtx, makeSession, populatedCatalog } from './v7-helper.mjs'

// 7.4.0：会话损坏、交付不落地、截断丢工作三类回归的固定用例。

function setup(input = {}) {
  const session = makeSession('root-740')
  const agent = makeAgent(session)
  const ctx = makeCtx({ ...input, sessions: [session] })
  const catalog = populatedCatalog(OpenRouterCatalog, [capability('vendor/a:free')])
  const runtime = createWorkplanRuntime(ctx, {
    cwd: '/tmp',
    autoDispatch: false,
    catalog,
    minRequestIntervalMs: 1,
  })
  ctx.toolResultObserver = (exec, result) => runtime.onToolResult(exec, result)
  return { session, agent, ctx, runtime }
}

function exhaustedRecord(used = 400000, subtasks = [{ id: 'T1', kind: 'execute' }]) {
  const record = {
    plan: { complexity: 'complex', stages: [{ id: 'S1', subtasks }] },
    budget: budgetFor('complex'),
    usage: emptyUsage(),
  }
  record.usage.requests = 1
  record.usage.billedTokens = used
  record.usage.totalTokens = used
  record.usage.roleTokens = { executor: used }
  record.usage.roleBilledTokens = { executor: used }
  record.usage.subtaskUsage = Object.fromEntries(
    subtasks.map((item) => [item.id, { requests: 1, reservedTokens: used, billedTokens: used }]),
  )
  return record
}

// 与 DSH 0.2.3-alpha.4 的 assertMessageEventShape 对齐的最小校验。
function assertDshUserMessage(message) {
  assert.equal(typeof message, 'object')
  assert.ok(message !== null)
  assert.equal(typeof message.id, 'string')
  assert.notEqual(message.id, '')
  assert.equal(message.role, 'user')
  assert.equal(typeof message.source, 'object')
  assert.equal(typeof message.source.kind, 'string')
  assert.notEqual(message.source.kind, '')
  assert.ok(Array.isArray(message.content))
}

test('7.4.0 通知必须携带唯一合法消息编号', () => {
  const first = durableMessage('workplan', '第一条', { kind: 'workplan-plan-v2', version: 2, at: 1 })
  const second = durableMessage('workplan', '第二条', { kind: 'workplan-update-v2', version: 2, at: 2 })
  assertDshUserMessage(first)
  assertDshUserMessage(second)
  assert.notEqual(first.id, second.id, '每条通知必须有独立编号')
})

test('7.4.0 直接写会话与排队后写会话都必须带编号', () => {
  const store = new SessionStore()
  const session = makeSession('store-740')
  const first = store.append(session, 'workplan', '直接写入', { kind: 'workplan-plan-v2', version: 2 })
  assert.equal(first.ok, true)

  const release = store.defer(session)
  const queued = store.append(session, 'workplan', '排队写入', { kind: 'workplan-update-v2', version: 2 })
  assert.equal(queued.queued, true)
  assert.equal(session.events.filter((event) => event.type === 'user/message').length, 1)
  release()

  const messages = session.events.filter((event) => event.type === 'user/message')
  assert.equal(messages.length, 2)
  for (const event of messages) assertDshUserMessage(event.data)
})

test('7.4.0 交付最多两次，第三次必须拒绝', () => {
  assert.equal(MAX_DELIVERY_ATTEMPTS, 2)
  const ledger = new UsageLedger()
  const record = exhaustedRecord()
  ledger.attach('child-two-deliveries', record, 'executor')

  const first = ledger.begin({ sessionId: 'child-two-deliveries', messages: [], maxTokens: 4096, subtaskId: 'T1' })
  assert.equal(first.finalAnswer, true)
  ledger.observe(first, { inputTokens: 1000, outputTokens: 500, totalTokens: 1500 })
  ledger.finish(first)

  const second = ledger.begin({ sessionId: 'child-two-deliveries', messages: [], maxTokens: 4096, subtaskId: 'T1' })
  assert.equal(second.finalAnswer, true, '第一次没写出正文时必须允许再交付一次')
  ledger.observe(second, { inputTokens: 800, outputTokens: 400, totalTokens: 1200 })
  ledger.finish(second)

  assert.equal(record.usage.deliveryAttempts, 2)
  assert.equal(record.usage.subtaskFinalAnswer.T1.deliveries, 2)
  assert.throws(
    () => ledger.begin({ sessionId: 'child-two-deliveries', messages: [], maxTokens: 4096, subtaskId: 'T1' }),
    /最终答复机会已用完/,
  )
})

test('7.4.0 补写机会受交付次数与补写次数双重约束', () => {
  const ledger = new UsageLedger()
  const record = exhaustedRecord()

  const first = ledger.rearmFinalAnswer(record, 'T1')
  assert.equal(first.ok, true)
  assert.equal(record.usage.finalAnswerRearms, 1)
  const again = ledger.rearmFinalAnswer(record, 'T1')
  assert.equal(again.ok, false, '补写本身仍封顶一次')
  assert.equal(again.reason, 'REARM_LIMIT')

  record.usage.deliveryAttempts = MAX_DELIVERY_ATTEMPTS
  const limited = ledger.rearmFinalAnswer(record)
  assert.equal(limited.ok, false)
  assert.equal(limited.reason, 'DELIVERY_LIMIT')
})

test('7.4.0 补写必须通过官方子代理通道送到子任务，绝不写父会话', async () => {
  const { runtime, ctx } = setup()
  const record = exhaustedRecord(400000)
  const parentSession = makeSession('parent-740')
  const childSession = makeSession('child-740')
  runtime.scheduler.attach('child-740', record, 'executor')
  runtime.engine.children.set('child-740', {
    childId: 'child-740',
    record,
    session: parentSession,
    childSession,
    agent: { id: 'parent-740' },
    row: { subtaskId: 'T1', status: 'in_progress', progress: 10 },
    subtask: { id: 'T1', kind: 'execute' },
    steps: 2,
    controller: new AbortController(),
  })

  for await (const _chunk of runtime.onStream(
    { sessionId: 'child-740', provider: 'openrouter', model: 'vendor/a:free', maxTokens: 4096, messages: [] },
    async function* () {
      yield { type: 'block-end', block: { type: 'tool-call', name: 'read', input: { path: 'a.md' } } }
      yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  )) { /* drain */ }

  assert.equal(ctx.sentMessages.length, 1)
  assert.equal(ctx.sentMessages[0].targetId, 'child-740', '补写必须发给子任务本人')
  assert.match(String(ctx.sentMessages[0].content?.[0]?.text ?? ''), /补写交付/)
  assert.equal(
    parentSession.events.filter((event) => event.type === 'user/message').length,
    0,
    '父会话不得出现补写指令',
  )
  assert.equal(record.usage.finalAnswerRearms, 1)
  assert.equal(runtime.engine.children.get('child-740').deliveryRearmed, true, '补写后不得再叠一次续写子任务')
})

test('7.4.0 每步结束预判交付时提前把思考档降到最低可用档', () => {
  const { runtime, ctx } = setup()
  const record = exhaustedRecord()
  const childSession = makeSession('child-eff')
  const selected = []
  const agent = {
    id: 'child-eff',
    model: {
      current: () => ({ provider: 'openrouter', model: 'vendor/a:free', reasoningEffort: 'high' }),
      select: (next) => selected.push(next),
    },
  }
  ctx.agents = { get: (id) => (id === 'child-eff' ? agent : null) }
  runtime.scheduler.attach('child-eff', record, 'executor')
  runtime.engine.children.set('child-eff', {
    childId: 'child-eff',
    record,
    session: childSession,
    agent,
    row: { subtaskId: 'T1', status: 'in_progress' },
    subtask: { id: 'T1', kind: 'execute' },
    steps: 5,
    selection: {
      capability: capability('vendor/a:free'),
      runtimeInfo: { reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } },
    },
    deliveryEffortLowered: false,
  })

  runtime.onSessionEvent(childSession, { type: 'step/end', data: { turn: 1, step: 5 } })
  assert.equal(selected.length, 1)
  assert.equal(selected[0].reasoningEffort, 'low')

  const relaxed = setup()
  const relaxedRecord = { plan: { complexity: 'complex', stages: [{ id: 'S1', subtasks: [{ id: 'T1', kind: 'execute' }] }] }, budget: budgetFor('complex'), usage: emptyUsage() }
  const relaxedSession = makeSession('child-relaxed')
  const relaxedAgent = {
    id: 'child-relaxed',
    model: { current: () => ({ provider: 'openrouter', model: 'vendor/a:free', reasoningEffort: 'high' }), select: () => { throw new Error('不应降档') } },
  }
  relaxed.ctx.agents = { get: () => relaxedAgent }
  relaxed.runtime.scheduler.attach('child-relaxed', relaxedRecord, 'executor')
  relaxed.runtime.engine.children.set('child-relaxed', {
    childId: 'child-relaxed',
    record: relaxedRecord,
    session: relaxedSession,
    agent: relaxedAgent,
    row: { subtaskId: 'T1', status: 'in_progress' },
    subtask: { id: 'T1', kind: 'execute' },
    step: 1,
    steps: 1,
    selection: { capability: capability('vendor/a:free'), runtimeInfo: { reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } } },
    deliveryEffortLowered: false,
  })
  relaxed.runtime.onSessionEvent(relaxedSession, { type: 'step/end', data: { turn: 1, step: 1 } })
})

test('7.4.0 交付额度区间与续写摘要契约', () => {
  assert.equal(DELIVERY_OUTPUT_MIN, 2048)
  assert.equal(DELIVERY_OUTPUT_MAX, 16384)
  const record = {
    plan: { complexity: 'complex', originalRequest: '分析股票', cwd: '/tmp' },
    budget: budgetFor('complex'),
    usage: emptyUsage(),
    statuses: [],
  }
  const subtask = { id: 'T1', title: '核实数据', objective: '核实', acceptance: ['有真实证据'] }
  const prompt = buildContinuationPrompt(record, subtask, '已经执行过：bash 读取行情')
  assert.match(prompt, /续写模式/)
  assert.match(prompt, /上一轮已经完成的工作/)
  assert.match(prompt, /已经执行过：bash 读取行情/)
})

test('7.4.0 复现事故数字：已用 334506 且下一次要 99654 时，不再误杀第二次交付', () => {
  const ledger = new UsageLedger()
  const record = exhaustedRecord(334506)
  record.usage.finalAnswerGranted = true
  record.usage.deliveryAttempts = 1
  record.usage.subtaskFinalAnswer = { T1: { granted: true, deliveries: 1, refunds: 0, rearms: 0 } }
  ledger.attach('child-incident-ledger', record, 'executor')

  const ticket = ledger.begin({
    sessionId: 'child-incident-ledger',
    messages: [],
    maxTokens: 99654,
    subtaskId: 'T1',
  })
  assert.ok(ticket, '不能直接抛「最终答复机会已用完」')
  assert.equal(ticket.finalAnswer, true, '应放行第二次交付')
})

test('7.4.0 复现事故输入规模：子任务进入交付而不是发出 99k 的普通请求', async () => {
  const { runtime } = setup()
  const record = exhaustedRecord(334506)
  const childSession = makeSession('child-incident-live')
  runtime.scheduler.attach('child-incident-live', record, 'executor')
  runtime.scheduler.usage.sessionInputs.set('child-incident-live', {
    inputTokens: 83000,
    provider: 'openrouter',
    model: 'vendor/a:free',
    at: Date.now(),
  })
  const child = {
    childId: 'child-incident-live',
    record,
    session: childSession,
    agent: { id: 'parent-incident' },
    row: { subtaskId: 'T1', status: 'in_progress' },
    subtask: { id: 'T1', kind: 'execute' },
    steps: 20,
    controller: new AbortController(),
    selection: {
      capability: capability('vendor/a:free'),
      runtimeInfo: { reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } },
    },
    deliveryEffortLowered: false,
  }
  runtime.engine.children.set('child-incident-live', child)

  const config = await runtime.onRequest(
    { agent: { session: childSession } },
    async () => ({ provider: 'openrouter', model: 'vendor/a:free', reasoningEffort: 'high', maxTokens: 16384 }),
  )
  assert.equal(child.deliveryRequest, true, '必须切到交付模式')
  assert.ok(config.maxTokens >= 2048 && config.maxTokens <= 16384, `交付输出必须在 2048–16384，实际 ${config.maxTokens}`)
})
