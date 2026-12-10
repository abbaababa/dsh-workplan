import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { OpenRouterCatalog } from '../src/catalog.js'
import { createWorkplanRuntime, ENGINE_REVISION } from '../src/runtime.js'
import { PLUGIN_VERSION } from '../src/host.js'
import { classifyFailure } from '../src/errors.js'
import {
  budgetFor,
  deliveryReserveTokens,
  emptyUsage,
  remainingFor,
  subtaskShareFor,
  UsageLedger,
} from '../src/usage.js'
import { capability, makeAgent, makeCtx, makeSession, populatedCatalog } from './v7-helper.mjs'

// 7.3.2：子任务被预算闸门误杀 + 全过程省 token 的回归用例。
// 每条都对应计划里的一个编号；事故场景是「执行份额用尽、计划总额未耗尽」，
// 上一轮的用例恰好只覆盖了「份额恰好耗尽」这一条边界，没覆盖到真实事故。

function setup(input = {}) {
  const session = makeSession()
  const agent = makeAgent(session)
  const ctx = makeCtx({ ...input, sessions: [session] })
  const catalog = populatedCatalog(
    OpenRouterCatalog,
    input.capabilities ?? [capability('vendor/a:free'), capability('vendor/b:free')],
  )
  const runtime = createWorkplanRuntime(ctx, {
    cwd: '/tmp',
    autoDispatch: input.autoDispatch === true,
    catalog,
    minRequestIntervalMs: 1,
  })
  ctx.toolResultObserver = (exec, result) => runtime.onToolResult(exec, result)
  return { session, agent, ctx, runtime }
}

function frozenRequest({ sessionId, messages = [], maxTokens = 16384, provider = 'openrouter', model = 'vendor/a:free' }) {
  const frozenMessages = messages.map((message) => Object.freeze({
    ...message,
    content: Array.isArray(message.content)
      ? Object.freeze(message.content.map((block) => Object.freeze({ ...block })))
      : message.content,
  }))
  return Object.freeze({
    provider,
    model,
    maxTokens,
    messages: Object.freeze(frozenMessages),
    sessionId,
  })
}

// 事故形状：执行份额已用尽、但计划总额还有余量。
function exhaustedRecord(used = 403614, subtasks = [{ id: 'T1', kind: 'execute' }]) {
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

function registerChild(runtime, childId, record, extra = {}) {
  const session = makeSession(childId)
  session.header.origin = 'subagent'
  runtime.scheduler.attach(childId, record, 'executor')
  const child = {
    childId,
    record,
    session,
    agent: { id: `parent-${childId}` },
    row: { subtaskId: 'T1', status: 'in_progress', progress: 10 },
    subtask: { id: 'T1', kind: 'execute' },
    steps: 1,
    ...extra,
  }
  runtime.engine.children.set(childId, child)
  return child
}

test('T-1 交付请求给真实输出预算（≥2048、≤16384），绝不发 0', async () => {
  const { runtime } = setup()
  const record = exhaustedRecord(403614)
  const child = registerChild(runtime, 'child-delivery', record)

  const config = await runtime.onRequest(
    { agent: { session: child.session } },
    async () => ({ provider: 'openrouter', model: 'vendor/a:free', reasoningEffort: 'high', maxTokens: 16384 }),
  )
  assert.ok(config.maxTokens >= 2048, `交付请求必须给真实输出预算，实际 ${config.maxTokens}`)
  assert.ok(config.maxTokens <= 16384, `交付输出上限不得过大，实际 ${config.maxTokens}`)
  assert.equal(child.deliveryRequest, true, '交付请求必须标记为交付模式')
})

test('T-2 交付模式禁止任何工具调用', async () => {
  const { runtime } = setup()
  registerChild(runtime, 'child-tools', exhaustedRecord(), { deliveryRequest: true })

  const denied = await runtime.onToolPreExecute(
    { name: 'bash', arguments: { command: 'ls' }, agent: { session: { id: 'child-tools' } } },
    async () => ({ kind: 'allow' }),
  )
  assert.equal(denied.kind, 'deny')
  assert.match(String(denied.reason), /最终交付模式/)
})

test('T-3 被放行却零可见正文时有界补发一次（封顶 1）', async () => {
  const { runtime, ctx } = setup()
  const record = exhaustedRecord(400000)
  const child = registerChild(runtime, 'child-rearm', record)

  const runEmptyDelivery = async () => {
    for await (const _chunk of runtime.onStream(
      frozenRequest({ sessionId: 'child-rearm', messages: [], maxTokens: 4096 }),
      async function* () {
        yield { type: 'block-end', block: { type: 'tool-call', name: 'read', input: { path: 'a.md' } } }
        yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    )) { /* drain */ }
  }

  await runEmptyDelivery()
  assert.equal(record.usage.finalAnswerRearms, 1, '零可见正文应补发一次')
  assert.equal(ctx.sentMessages.length, 1, '补写必须通过官方子代理消息通道送出')
  assert.equal(ctx.sentMessages[0].targetId, 'child-rearm', '补写必须发给子任务本人')
  assert.match(String(ctx.sentMessages[0].content?.[0]?.text ?? ''), /补写交付/)
  assert.equal(
    child.session.events.filter((event) => event.type === 'user/message').length,
    0,
    '补写指令绝不能写进父会话',
  )

  await runEmptyDelivery()
  assert.equal(record.usage.finalAnswerRearms, 1, '补发次数必须封顶 1')
  assert.equal(ctx.sentMessages.length, 1, '第二次不得再补发')
})

test('T-5 六条预算文案全部分类为 budget', () => {
  const texts = [
    '工作计划 Token 预算不足（Token 硬上限）：已预留 1，本次输入估算 2；未发送新请求',
    '工作计划执行阶段 Token 份额不足：已预留 403614，本次需要 35747，执行上限 400000（总上限 500000）；未发送新请求',
    '工作计划独立复盘的预留 Token 已用完；未发送新请求',
    '工作计划请求上限 96 次已用完（角色 executor），未发送新请求',
    '工作计划 Token 预算已耗尽，未发送新请求',
    '当前会话没有绑定工作计划账本',
  ]
  for (const text of texts) {
    assert.equal(classifyFailure({ message: text }), 'budget', text)
  }
  assert.equal(classifyFailure({ message: '最终答复机会已用完；未发送新请求' }), 'budget')
  assert.equal(classifyFailure({ message: '上一次交付没有写出正文，已补发一次' }), 'budget')
})

test('T-6/T-8 受阻子任务的抢救成果必须推给主代理，并带上写下的文件', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp-rescue-'))
  const { session, agent, ctx, runtime } = setup()
  let settle
  const pending = new Promise((resolve) => { settle = resolve })
  ctx.subagents.startActivation = async (spec) => {
    ctx.activations.push(spec)
    return { childId: spec.childId, result: pending, dispose: async () => {} }
  }
  await runtime.dispatch(session, agent, { task: '全方位重构插件并验证真实根因', mode: 'async' })
  const record = runtime.engine.record(session)
  for (let i = 0; i < 20 && !record.statuses[0]?.childId; i += 1) await new Promise((r) => setImmediate(r))
  const childId = record.statuses[0].childId

  const file = join(dir, 'rescued.md')
  writeFileSync(file, '真实写出的内容')
  runtime.onToolResult(
    { callId: 'write-1', name: 'write_file', arguments: { path: file }, agent: { session: { id: childId } } },
    { isError: false, content: [{ type: 'text', text: 'written' }] },
  )

  settle({ stopReason: 'error', diagnostic: '', output: [] })
  await record.dispatchPromise
  runtime.store.flush(session)
  await new Promise((r) => setImmediate(r))

  const row = record.statuses[0]
  assert.equal(row.status, 'blocked')
  assert.ok(Array.isArray(row.partial?.artifactRefs) && row.partial.artifactRefs.includes(file), '产物线索必须识别 path 字段')
  const rescue = session.events.find((event) => event.data?.source?.durable?.kind === 'workplan-rescue-v2')
  assert.ok(rescue, '必须往父会话推一条抢救通知')
  const rescueText = String(rescue.data?.content?.[0]?.text ?? '')
  assert.match(rescueText, /部分成果/)
  assert.ok(rescueText.includes(file), '抢救通知必须带上子代理写下的文件')
  assert.match(rescueText, /未经核验/)

  const clientSrc = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
  assert.ok(clientSrc.includes('artifactRefs'), '看板必须渲染 partial.artifactRefs')
  assert.ok(clientSrc.includes('salvagedFiles'), '看板必须有成对的文案键')
})

test('T-7 #run() 内部异常仍写结果事件并通知根代理（不静默）', async () => {
  const { session, agent, runtime } = setup()
  await runtime.engine.createPlan(session, agent, '全面重构插件并验证真实根因', 0, { autoDispatch: false })
  const record = runtime.engine.record(session)
  // 让 #run 的循环在取子任务时抛一次异常（#executeRow 之外），之后的访问恢复正常。
  const realStages = record.plan.stages
  let thrown = false
  Object.defineProperty(record.plan, 'stages', {
    configurable: true,
    get() {
      if (!thrown) {
        thrown = true
        throw new Error('模拟执行循环异常')
      }
      return realStages
    },
  })

  const result = await runtime.dispatch(session, agent, { mode: 'wait' })
  assert.ok(result, '异常不得冒泡成未处理拒绝')
  runtime.store.flush(session)
  const resultEvent = session.events.find((event) => event.data?.source?.durable?.kind === 'workplan-dispatch-v2')
  assert.ok(resultEvent, '异常路径也必须写结果事件')
  assert.ok(String(resultEvent.data?.source?.durable?.error ?? '').length > 0, '结果事件必须带上异常原文')
})

test('T-9 settleAll() 归还在途预留并清零', () => {
  const ledger = new UsageLedger()
  const record = exhaustedRecord(0)
  record.usage = emptyUsage()
  ledger.attach('child-settle', record, 'executor')
  const ticket = ledger.begin({ sessionId: 'child-settle', messages: [], maxTokens: 1000 })
  assert.ok(ticket)
  assert.ok(record.usage.pendingReservations > 0, '在途预留必须显式登记')
  const settled = ledger.settleAll({ refund: true })
  assert.equal(settled.settled, 1)
  assert.equal(record.usage.pendingReservations, 0, '结算后不得留下幽灵预留')
  assert.equal(record.usage.requests, 0, '没有任何用量时应归还')
})

test('T-10 悬空票据在 status() 可观测', () => {
  const ledger = new UsageLedger()
  const record = exhaustedRecord(0)
  record.usage = emptyUsage()
  ledger.attach('child-dangling', record, 'executor')
  ledger.begin({ sessionId: 'child-dangling', messages: [], maxTokens: 2048 })
  const summary = ledger.pendingSummary()
  assert.equal(summary.count, 1)
  assert.ok(summary.tokens > 0)
})

test('T-11 重载对账偏紧不超发', () => {
  const record = exhaustedRecord(0)
  record.usage = emptyUsage()
  record.usage.pendingReservations = 5000
  record.usage.billedTokens = 5000
  const ledger = new UsageLedger()
  ledger.attach('child-reload', record, 'executor')
  assert.equal(record.usage.pendingReservations, 0, '遗留预留必须清零')
  assert.equal(record.usage.reconciledReservations, 5000, '清零必须留审计项')
  assert.equal(record.usage.billedTokens, 5000, '按已花掉处理，绝不归还额度')
})

test('T-12 估算校准系数只上浮且封顶 1.6', () => {
  const ledger = new UsageLedger()
  const record = exhaustedRecord(0)
  record.usage = emptyUsage()
  ledger.attach('child-inflation', record, 'executor')
  const ticket = ledger.begin({
    sessionId: 'child-inflation',
    messages: [{ role: 'user', content: 'x'.repeat(4000) }],
    maxTokens: 1000,
    provider: 'openrouter',
    model: 'vendor/a:free',
  })
  ledger.observe(ticket, { inputTokens: 100000, outputTokens: 10, totalTokens: 100010 })
  ledger.finish(ticket)

  const stats = [...ledger.priceStats.values()][0]
  assert.ok(stats.inflation > 1, '实际远大于估算时系数必须上浮')
  assert.ok(stats.inflation <= 1.6, `系数必须封顶 1.6，实际 ${stats.inflation}`)

  const second = ledger.begin({
    sessionId: 'child-inflation',
    messages: [{ role: 'user', content: 'x'.repeat(4000) }],
    maxTokens: 1000,
    provider: 'openrouter',
    model: 'vendor/a:free',
  })
  ledger.observe(second, { inputTokens: 10, outputTokens: 1, totalTokens: 11 })
  ledger.finish(second)
  const after = [...ledger.priceStats.values()][0]
  assert.equal(after.inflation, stats.inflation, '实际变小不得把系数压回去')
})

test('T-13 助手正文增长计入 sessionGrowth', async () => {
  const { runtime } = setup()
  const record = exhaustedRecord(0)
  record.usage = emptyUsage()
  const child = registerChild(runtime, 'child-growth', record)
  const usage = runtime.scheduler.usage

  for await (const _chunk of runtime.onStream(
    frozenRequest({ sessionId: 'child-growth', messages: [{ role: 'user', content: '任务' }] }),
    async function* () {
      yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  )) { /* drain */ }
  const before = usage.estimateNextInputTokens('child-growth')

  for await (const _chunk of runtime.onStream(
    frozenRequest({ sessionId: 'child-growth', messages: [{ role: 'user', content: '任务' }] }),
    async function* () {
      yield { type: 'text-delta', text: 'y'.repeat(8000) }
      yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 2000, totalTokens: 2100 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  )) { /* drain */ }

  const after = usage.estimateNextInputTokens('child-growth')
  assert.ok(after > before, `助手正文必须计入下一次输入估算：${before} → ${after}`)
  assert.ok(child.lastRequestStats.visibleChars > 0)
})

test('T-14 agent/request 拿不到 messages 时仍算出不越界的 maxTokens', async () => {
  const { runtime } = setup()
  const record = exhaustedRecord(50000)
  const child = registerChild(runtime, 'child-cap', record)

  const config = await runtime.onRequest(
    { agent: { session: child.session } },
    async () => ({ provider: 'openrouter', model: 'vendor/a:free', reasoningEffort: 'high', maxTokens: 16384 }),
  )
  const remaining = remainingFor(record, 'executor')
  const inputCost = runtime.scheduler.usage.estimateNextInputCost('child-cap', 'openrouter', 'vendor/a:free')
  assert.ok(inputCost + config.maxTokens <= remaining, `本次预留不得越过剩余份额：${inputCost} + ${config.maxTokens} > ${remaining}`)
})

test('T-15 版本常量同步', () => {
  assert.equal(PLUGIN_VERSION, '8.0.0')
  assert.equal(ENGINE_REVISION, '8.0.0-intelligent-kernel')
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.version, '8.0.0')
})

test('T-16 护栏：既有红线一条都不放松', () => {
  const ledger = new UsageLedger()
  const record = { plan: { complexity: 'complex' }, budget: budgetFor('complex'), usage: emptyUsage() }
  record.usage.requests = 0
  record.usage.billedTokens = 100000
  record.usage.totalTokens = 100000
  record.usage.roleTokens = { executor: 50000 }
  record.usage.roleBilledTokens = { executor: 50000 }
  ledger.attach('child-guard', record, 'executor')

  const remaining = remainingFor(record, 'executor')
  assert.equal(remaining, 350000)
  assert.equal(remainingFor(record, 'root'), 400000)

  const ticket = ledger.begin({ sessionId: 'child-guard', messages: [], maxTokens: remaining })
  assert.ok(ticket, '恰好用尽份额应放行')
  ledger.finish(ticket, { refund: true })

  assert.throws(
    () => ledger.begin({ sessionId: 'child-guard', messages: [], maxTokens: remaining + 1 }),
    (error) => {
      assert.match(error.message, /执行阶段 Token 份额不足/)
      assert.match(error.message, /执行上限 400000/)
      assert.match(error.message, /总上限 500000/)
      assert.match(error.message, /未发送新请求/)
      assert.equal(error.code, 'WORKPLAN_BUDGET_EXCEEDED')
      return true
    },
  )

  // 硬上限永不放松
  const hard = { plan: { complexity: 'complex' }, budget: budgetFor('complex'), usage: emptyUsage() }
  hard.usage.requests = 5
  hard.usage.billedTokens = 460000
  hard.usage.totalTokens = 460000
  hard.usage.roleTokens = { executor: 460000 }
  hard.usage.roleBilledTokens = { executor: 460000 }
  ledger.attach('child-hard', hard, 'executor')
  assert.throws(() => ledger.begin({ sessionId: 'child-hard', messages: [], maxTokens: 100000 }), /硬上限/)

  // 归还上限仍是 1，且「零用量才归还」
  const refund = { plan: { complexity: 'complex' }, budget: budgetFor('complex'), usage: emptyUsage() }
  refund.usage.requests = 1
  refund.usage.billedTokens = 400000
  refund.usage.totalTokens = 400000
  refund.usage.roleTokens = { executor: 400000 }
  refund.usage.roleBilledTokens = { executor: 400000 }
  ledger.attach('child-refund-guard', refund, 'executor')
  const first = ledger.begin({ sessionId: 'child-refund-guard', messages: [], maxTokens: 16384 })
  assert.equal(first.finalAnswer, true)
  ledger.finish(first, { refund: true })
  assert.equal(refund.usage.finalAnswerGranted, false)
  assert.equal(refund.usage.finalAnswerRefunds, 1)
  const second = ledger.begin({ sessionId: 'child-refund-guard', messages: [], maxTokens: 16384 })
  assert.equal(second.finalAnswer, true)
  ledger.finish(second, { refund: true })
  assert.equal(refund.usage.finalAnswerGranted, true)
  assert.throws(() => ledger.begin({ sessionId: 'child-refund-guard', messages: [], maxTokens: 16384 }), /最终答复机会已用完/)
})

test('T-17 普通请求不侵占交付预留', () => {
  const record = exhaustedRecord(0)
  record.usage = emptyUsage()
  const reserve = deliveryReserveTokens(record, 0)
  assert.ok(reserve >= 1024, '必须为交付留出至少一次输出的额度')
  const remaining = remainingFor(record, 'executor')
  assert.ok(remaining - reserve > 0, '预留不得把普通请求的额度吃光')
})

test('T-18 进入收尾模式后仍能完成交付，最多两次', () => {
  const ledger = new UsageLedger()
  const record = exhaustedRecord(400000)
  ledger.attach('child-wrap', record, 'executor')
  const delivery = ledger.begin({ sessionId: 'child-wrap', messages: [], maxTokens: 4096, subtaskId: 'T1' })
  assert.ok(delivery, '收尾阶段必须还能交付')
  assert.equal(delivery.finalAnswer, true)
  ledger.observe(delivery, { inputTokens: 1000, outputTokens: 800, totalTokens: 1800 })
  ledger.finish(delivery)
  const second = ledger.begin({ sessionId: 'child-wrap', messages: [], maxTokens: 4096, subtaskId: 'T1' })
  assert.ok(second, '第一次交付没写出正文时，必须允许再交付一次')
  assert.equal(second.finalAnswer, true)
  ledger.observe(second, { inputTokens: 800, outputTokens: 600, totalTokens: 1400 })
  ledger.finish(second)
  assert.throws(
    () => ledger.begin({ sessionId: 'child-wrap', messages: [], maxTokens: 4096, subtaskId: 'T1' }),
    /最终答复机会已用完/,
    '第三次必须拒绝，杜绝反复放行',
  )
})

test('T-19 子任务份额隔离，且总硬上限仍生效', () => {
  const subtasks = [{ id: 'T1', kind: 'execute' }, { id: 'T2', kind: 'execute' }]
  const ledger = new UsageLedger()
  const record = {
    plan: { complexity: 'complex', stages: [{ id: 'S1', subtasks }] },
    budget: budgetFor('complex'),
    usage: emptyUsage(),
  }
  const share = subtaskShareFor(record, 'T1')
  assert.ok(share.limit > 0, '子任务必须有独立份额')
  assert.equal(share.limit, Math.floor(share.limit), '份额必须是整数')

  // T1 已经把自己的份额用光：它只能拿到一次交付，不能再当普通请求放行。
  record.usage.requests = 2
  record.usage.billedTokens = share.limit
  record.usage.totalTokens = share.limit
  record.usage.roleTokens = { executor: share.limit }
  record.usage.roleBilledTokens = { executor: share.limit }
  record.usage.subtaskUsage = {
    T1: { requests: 1, reservedTokens: share.limit, billedTokens: share.limit },
    T2: { requests: 1, reservedTokens: 0, billedTokens: 0 },
  }
  ledger.attach('child-t1', record, 'executor')
  const delivery = ledger.begin({ sessionId: 'child-t1', messages: [], maxTokens: 4096, subtaskId: 'T1' })
  assert.equal(delivery.finalAnswer, true, '超额子任务只能拿到一次交付')
  ledger.observe(delivery, { inputTokens: 100, outputTokens: 500, totalTokens: 600 })
  ledger.finish(delivery)
  const second = ledger.begin({ sessionId: 'child-t1', messages: [], maxTokens: 4096, subtaskId: 'T1' })
  assert.equal(second.finalAnswer, true, '第一次没写出正文时必须允许第二次交付')
  ledger.observe(second, { inputTokens: 100, outputTokens: 400, totalTokens: 500 })
  ledger.finish(second)
  assert.throws(
    () => ledger.begin({ sessionId: 'child-t1', messages: [], maxTokens: 4096, subtaskId: 'T1' }),
    /最终答复机会已用完/,
    '两次交付用掉后不得再放行',
  )

  // T2 不受影响：仍然是普通请求。
  ledger.attach('child-t2', record, 'executor')
  const t2 = ledger.begin({ sessionId: 'child-t2', messages: [], maxTokens: 4096, subtaskId: 'T2' })
  assert.ok(t2, '一个子任务超额不得影响其他子任务')
  assert.equal(t2.finalAnswer, false, '其他子任务仍按普通请求放行')
  ledger.finish(t2, { refund: true })

  // 总硬上限仍然生效
  record.usage.billedTokens = 499000
  ledger.attach('child-hard-cap', record, 'executor')
  assert.throws(
    () => ledger.begin({ sessionId: 'child-hard-cap', messages: [], maxTokens: 4096, subtaskId: 'T2' }),
    /硬上限/,
  )
})

test('T-20 剩余份额 > 0 但本次请求装不下时，收尾指令必须在放行前进入会话', async () => {
  const { runtime } = setup()
  const record = exhaustedRecord(360000)
  const child = registerChild(runtime, 'child-early', record)

  // 先建立一次输入基线（约 2 万 token 的上下文），让下一次请求「装不进剩余份额」。
  for await (const _chunk of runtime.onStream(
    frozenRequest({ sessionId: 'child-early', messages: [{ role: 'user', content: 'x'.repeat(80000) }] }),
    async function* () {
      yield { type: 'usage', usage: { inputTokens: 20000, outputTokens: 100, totalTokens: 20100 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  )) { /* drain */ }

  assert.ok(remainingFor(record, 'executor') > 0, '前提：执行份额仍有剩余')

  await runtime.onPreStep(
    { agent: { session: child.session }, step: 2, turn: 1, messages: [] },
    async () => ({ kind: 'enter', messages: [] }),
  )

  const appended = child.session.events.filter((event) => event.type === 'user/message')
  assert.equal(appended.length, 1, '指令必须在放行之前进入会话')
  assert.match(String(appended[0].data?.content?.[0]?.text ?? ''), /最终答复/)
})

test('T-21 复盘在额度充足时不注入收尾指令', async () => {
  const { runtime } = setup()
  const record = exhaustedRecord(400000)
  const child = registerChild(runtime, 'child-review', record, { subtask: { id: 'T2', kind: 'review' } })
  child.row.subtaskId = 'T2'

  await runtime.onPreStep(
    { agent: { session: child.session }, step: 2, turn: 1, messages: [] },
    async () => ({ kind: 'enter', messages: [] }),
  )
  const appended = child.session.events.filter((event) => event.type === 'user/message')
  assert.equal(appended.length, 0, '复盘额度充足时不需要收尾指令；份额用尽时的交付见 7.4.1 R4')
})

test('T-22 交付机会按子任务隔离', () => {
  const ledger = new UsageLedger()
  const record = exhaustedRecord(400000, [{ id: 'T1', kind: 'execute' }, { id: 'T2', kind: 'execute' }])
  ledger.attach('child-a', record, 'executor')
  const first = ledger.begin({ sessionId: 'child-a', messages: [], maxTokens: 4096, subtaskId: 'T1' })
  assert.equal(first.finalAnswer, true)
  ledger.observe(first, { inputTokens: 100, outputTokens: 500, totalTokens: 600 })
  ledger.finish(first)

  ledger.attach('child-b', record, 'executor')
  const second = ledger.begin({ sessionId: 'child-b', messages: [], maxTokens: 4096, subtaskId: 'T2' })
  assert.equal(second.finalAnswer, true, '另一个子任务仍应有自己的交付机会')
})

test('T-23 预留确实入账（补回被删掉的那条断言）', () => {
  const ledger = new UsageLedger()
  const record = { plan: { complexity: 'complex' }, budget: budgetFor('complex'), usage: emptyUsage() }
  ledger.attach('child-reserve', record, 'executor')
  const before = record.usage.roleBilledTokens.executor ?? 0
  const ticket = ledger.begin({ sessionId: 'child-reserve', messages: [], maxTokens: 4096 })
  assert.ok(ticket)
  assert.equal(
    record.usage.roleBilledTokens.executor,
    before + ticket.reserved,
    'begin() 必须把预留计入角色账本',
  )
  assert.equal(record.usage.pendingReservations, ticket.reserved, '在途预留必须同步登记')
  ledger.observe(ticket, { inputTokens: 100, outputTokens: 200, totalTokens: 300 })
  ledger.finish(ticket)
  assert.equal(record.usage.roleBilledTokens.executor, before + 300, '结算后按实测纠正')
  assert.equal(record.usage.pendingReservations, 0)
})

test('T-24 空 sessionId 不串键，且会话级估算表会随绑定清理', () => {
  const ledger = new UsageLedger()
  assert.equal(ledger.noteContextGrowth('', 100), 0, '空 sessionId 不得写入共享桶')
  assert.equal(ledger.noteContextGrowth(undefined, 100), 0)
  assert.equal(ledger.sessionGrowth.size, 0)

  const record = { plan: { complexity: 'complex' }, budget: budgetFor('complex'), usage: emptyUsage() }
  for (let index = 0; index < 600; index += 1) {
    ledger.attach(`session-${index}`, record, 'executor')
    ledger.noteContextGrowth(`session-${index}`, 10)
  }
  ledger.prune(200)
  for (const key of ledger.sessionInputs.keys()) {
    assert.ok(ledger.bindings.has(key), `会话级估算表必须随绑定一起清理：残留 ${key}`)
  }
  for (const key of ledger.sessionGrowth.keys()) {
    assert.ok(ledger.bindings.has(key), `会话级增长表必须随绑定一起清理：残留 ${key}`)
  }
})

test('T-25 网页抓取必须放行：宿主 web_fetch 只接受 url，拦它等于把子代理永久卡死', async () => {
  const { runtime } = setup()
  registerChild(runtime, 'child-fetch', exhaustedRecord())
  const allowed = await runtime.onToolPreExecute(
    { name: 'web_fetch', arguments: { url: 'https://example.com' }, agent: { session: { id: 'child-fetch' } } },
    async () => ({ kind: 'allow' }),
  )
  assert.equal(allowed.kind, 'allow', 'web_fetch 没有长度参数可填，必须放行')
})

test('T-26 无界搜索按宿主真实参数拦截，且拒绝理由给出的补救条件是可满足的', async () => {
  const { runtime } = setup()
  registerChild(runtime, 'child-search', exhaustedRecord())
  const next = async () => ({ kind: 'allow' })
  const call = (name, args) => runtime.onToolPreExecute(
    { name, arguments: args, agent: { session: { id: 'child-search' } } },
    next,
  )

  const bareGrep = await call('grep', { pattern: 'TODO' })
  assert.equal(bareGrep.kind, 'deny', '不带 path 的全工作区 grep 必须拦')
  assert.match(String(bareGrep.reason), /path/, '拒绝理由必须点名真实存在的参数 path')
  assert.equal((await call('grep', { pattern: 'TODO', path: 'src' })).kind, 'allow', '带 path 的 grep 必须放行')

  const bareGlob = await call('glob', { pattern: '*.ts' })
  assert.equal(bareGlob.kind, 'deny', '不带 path 且 pattern 不限定深度的 glob 必须拦')
  assert.equal((await call('glob', { pattern: 'src/**/*.ts' })).kind, 'allow', 'pattern 带 / 即为限定深度，必须放行')
  assert.equal((await call('glob', { pattern: '*.ts', path: 'src' })).kind, 'allow', '带 path 的 glob 必须放行')
  assert.equal((await call('read', { file_path: 'a.md' })).kind, 'allow', '普通 read 不在拦截范围')
})

test('T-27 主代理执行期间不能驱动终端（terminal_send 是宿主真名）', async () => {
  const { session, agent, runtime } = setup()
  await runtime.engine.createPlan(session, agent, '全方位重构插件并验证真实根因', 0, { autoDispatch: false })
  runtime.engine.record(session).running = true
  const denied = await runtime.onToolPreExecute({ name: 'terminal_send', agent }, async () => ({ kind: 'allow' }))
  assert.equal(denied.kind, 'deny')
})
