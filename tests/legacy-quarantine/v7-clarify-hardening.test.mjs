import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { OpenRouterCatalog } from '../src/catalog.js'
import { PLUGIN_VERSION, PROMPT_SECTION } from '../src/host.js'
import {
  buildDeterministicPlan,
  isClarificationCancelText,
  isClarificationControlText,
  isSubstantiveClarificationAnswer,
  needsClarificationFirst,
  parseEvidence,
} from '../src/plan.js'
import { createWorkplanRuntime } from '../src/runtime.js'
import { SessionStore, trimPlansPayload, verifyArtifacts } from '../src/store.js'
import { UsageLedger, budgetFor, emptyUsage } from '../src/usage.js'
import { capability, makeAgent, makeCtx, makeSession, populatedCatalog } from './v7-helper.mjs'

const CLARIFY_TASK = '全面重构插件的多个模块并补充回归测试，有不清楚的地方必须先询问用户再开始'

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

function bareSession(id) {
  const events = []
  return {
    id,
    header: { createdAt: Date.now() },
    events,
    get seq() { return events.length },
    eventAt(index) { return events[index] },
    append(type, data, options) {
      const event = { type, data, options, seq: events.length, time: Date.now() }
      events.push(event)
      return event
    },
  }
}

async function waitFor(predicate, maxTicks = 200) {
  for (let index = 0; index < maxTicks; index += 1) {
    if (predicate()) return true
    await new Promise((resolve) => setImmediate(resolve))
  }
  return Boolean(predicate())
}

const allowStep = async () => ({ kind: 'allow' })

test('澄清判定：控制词不算答复，只有实质答复才算', () => {
  assert.equal(needsClarificationFirst(CLARIFY_TASK), true)
  const answered = `${CLARIFY_TASK}\n\n用户确认答复：\n重试`
  assert.equal(needsClarificationFirst(answered), false)
  assert.equal(needsClarificationFirst(answered, { ignoreAnsweredMarker: true }), true)
  for (const word of ['重试', '继续。', 'ok', '好的', '重试！']) {
    assert.equal(isClarificationControlText(word), true, `${word} 应判为控制词`)
    assert.equal(isSubstantiveClarificationAnswer(word), false, `${word} 不得当成答复`)
  }
  for (const word of ['偏稳健，重点看12月支撑位和分红节奏', '12月31日', 'T1']) {
    assert.equal(isSubstantiveClarificationAnswer(word), true, `${word} 应判为实质答复`)
  }
  assert.equal(isSubstantiveClarificationAnswer(''), false)
  assert.equal(isClarificationCancelText('取消'), true)
  assert.equal(isClarificationCancelText('重试'), false)
})

test('parseEvidence 用真实失败文本兜底，不再一律报「没有返回可见结果」', () => {
  const parsed = parseEvidence(
    { stopReason: 'error', diagnostic: '', output: [] },
    { failureText: '工作计划执行阶段 Token 份额不足：已预留 307755' },
  )
  assert.match(parsed.summary, /Token 份额不足/)
  assert.doesNotMatch(parsed.summary, /子代理没有返回可见结果/)
  const fallback = parseEvidence({ stopReason: 'error', diagnostic: '', output: [] })
  assert.equal(fallback.summary, '子代理没有返回可见结果')
})

test('未取得用户答复前，直接入口与工具入口都拒绝建计划', async () => {
  const { session, agent, ctx, runtime } = setup()
  const direct = await runtime.engine.createPlan(session, agent, CLARIFY_TASK, 0, { autoDispatch: false })
  assert.equal(direct.ok, false)
  assert.equal(direct.code, 'CLARIFICATION_REQUIRED')
  assert.equal(ctx.activations.length, 0)
  assert.equal(runtime.engine.record(session), undefined)

  const viaTool = await runtime.dispatch(session, agent, { task: CLARIFY_TASK, mode: 'async' })
  assert.equal(viaTool.ok, false)
  assert.equal(viaTool.code, 'CLARIFICATION_REQUIRED')
  assert.equal(ctx.activations.length, 0)
  assert.equal(runtime.engine.record(session), undefined)
})

test('真实 ask_user_question 答复后才建计划并派发；控制词与取消词都不会放行', async () => {
  const { session, agent, ctx, runtime } = setup({ autoDispatch: true })
  await runtime.onPreStep({ agent, step: 1, turn: 1, messages: [{ role: 'user', content: CLARIFY_TASK }] }, allowStep)
  const pending = runtime.engine.clarificationFor(session)
  assert.ok(pending, '应登记待澄清项')
  assert.equal(pending.answered, false)
  assert.equal(ctx.activations.length, 0)

  await runtime.onPreStep({ agent, step: 1, turn: 2, messages: [{ role: 'user', content: '重试' }] }, allowStep)
  assert.equal(runtime.engine.clarificationFor(session)?.answered, false, '控制词不得被当成答复')
  assert.equal(runtime.engine.record(session), undefined)
  assert.equal(ctx.activations.length, 0)

  runtime.onToolResult(
    { name: 'ask_user_question', arguments: { questions: [{ id: 'q1', question: '重点看什么？' }] }, agent: { session } },
    { isError: false, content: [{ type: 'text', text: '偏稳健，重点看12月支撑位和分红节奏' }] },
  )
  assert.equal(runtime.engine.clarificationFor(session)?.answered, true)

  await runtime.onPreStep({ agent, step: 1, turn: 3, messages: [{ role: 'user', content: '（继续执行）' }] }, allowStep)
  const record = runtime.engine.record(session)
  assert.ok(record, '真实答复后应建计划')
  assert.equal(record.clarified, true)
  assert.match(record.plan.originalRequest, /用户确认答复/)
  assert.equal(runtime.engine.clarificationFor(session), null)
  assert.equal(await waitFor(() => ctx.activations.length > 0), true, '应真正派发子代理')

  const second = makeSession('cancel-probe')
  const secondAgent = makeAgent(second)
  const secondRuntime = createWorkplanRuntime(makeCtx({ sessions: [second] }), {
    cwd: '/tmp', autoDispatch: true,
    catalog: populatedCatalog(OpenRouterCatalog, [capability('vendor/a:free')]),
    minRequestIntervalMs: 1,
  })
  await secondRuntime.onPreStep({ agent: secondAgent, step: 1, turn: 1, messages: [{ role: 'user', content: CLARIFY_TASK }] }, allowStep)
  assert.ok(secondRuntime.engine.clarificationFor(second))
  await secondRuntime.onPreStep({ agent: secondAgent, step: 1, turn: 2, messages: [{ role: 'user', content: '取消' }] }, allowStep)
  assert.equal(secondRuntime.engine.clarificationFor(second), null, '取消词应删除待澄清项')
  assert.equal(secondRuntime.engine.record(second), undefined)
})

function exhaustedExecutorRecord() {
  const record = { plan: { complexity: 'complex' }, budget: budgetFor('complex'), usage: emptyUsage() }
  record.usage.requests = 1
  record.usage.billedTokens = 350000
  record.usage.totalTokens = 350000
  record.usage.roleTokens = { executor: 350000 }
  record.usage.roleBilledTokens = { executor: 350000 }
  return record
}

test('执行份额用完但总上限仍够时，最终答复最多放行两次', () => {
  const ledger = new UsageLedger()
  const record = exhaustedExecutorRecord()
  ledger.attach('child-final', record, 'executor')
  const ticket = ledger.begin({ sessionId: 'child-final', messages: [], maxTokens: 100000 })
  assert.ok(ticket, '应放行最后一次交付')
  assert.equal(ticket.finalAnswer, true)
  assert.equal(record.usage.finalAnswerGranted, true)
  ledger.observe(ticket, { inputTokens: 90000, outputTokens: 4000, totalTokens: 94000 })
  ledger.finish(ticket)
  const second = ledger.begin({ sessionId: 'child-final', messages: [], maxTokens: 1000 })
  assert.ok(second, '第一次交付没写出正文时，必须允许再交付一次')
  assert.equal(second.finalAnswer, true)
  ledger.observe(second, { inputTokens: 100, outputTokens: 100, totalTokens: 200 })
  ledger.finish(second)
  assert.throws(
    () => ledger.begin({ sessionId: 'child-final', messages: [], maxTokens: 1000 }),
    /最终答复机会已用完/,
  )
})

test('总硬上限永不放松：逼近上限时仍按硬上限拒绝', () => {
  const ledger = new UsageLedger()
  const record = exhaustedExecutorRecord()
  record.usage.requests = 5
  record.usage.billedTokens = 460000
  record.usage.totalTokens = 460000
  record.usage.roleTokens = { executor: 460000 }
  record.usage.roleBilledTokens = { executor: 460000 }
  ledger.attach('child-cap', record, 'executor')
  assert.throws(
    () => ledger.begin({ sessionId: 'child-cap', messages: [], maxTokens: 100000 }),
    /硬上限/,
  )
})

test('没有既往工作时仍按原规则拒绝，不白送一次机会', () => {
  const ledger = new UsageLedger()
  const record = exhaustedExecutorRecord()
  record.usage.requests = 0
  ledger.attach('child-fresh', record, 'executor')
  assert.throws(
    () => ledger.begin({ sessionId: 'child-fresh', messages: [], maxTokens: 100000 }),
    /执行阶段 Token 份额不足/,
  )
  assert.equal(record.usage.finalAnswerGranted, false)
})

test('被放行的最终答复若完全没产生用量，会归还这次机会', () => {
  const ledger = new UsageLedger()
  const record = exhaustedExecutorRecord()
  ledger.attach('child-refund', record, 'executor')
  const ticket = ledger.begin({ sessionId: 'child-refund', messages: [], maxTokens: 100000 })
  assert.equal(ticket.finalAnswer, true)
  ledger.finish(ticket, { refund: true })
  assert.equal(record.usage.finalAnswerGranted, false)
})

test('子代理被预算闸拦下时保留真实原因与已抢救成果，依赖行带上游原因', async () => {
  const { session, agent, ctx, runtime } = setup()
  let settle
  const pending = new Promise((resolve) => { settle = resolve })
  ctx.subagents.startActivation = async (spec) => {
    ctx.activations.push(spec)
    return { childId: spec.childId, result: pending, dispose: async () => {} }
  }
  await runtime.dispatch(session, agent, { task: '全方位重构插件并验证真实根因', mode: 'async' })
  const record = runtime.engine.record(session)
  assert.ok(record)
  assert.equal(await waitFor(() => Boolean(record.statuses[0]?.childId)), true, '子代理应已启动')
  const childId = record.statuses[0].childId

  runtime.onToolResult(
    { callId: 'real-1', name: 'bash', arguments: { command: 'curl https://example.com/quote' }, agent: { session: { id: childId } } },
    { isError: false, meta: { exitCode: 0 }, content: [{ type: 'text', text: '智飞生物 12-01 收盘 18.20 元' }] },
  )

  const budgetError = new Error('工作计划执行阶段 Token 份额不足：已预留 307755，本次需要 94347，执行上限 400000（总上限 500000）；最终答复机会已用完；未发送新请求')
  budgetError.code = 'WORKPLAN_BUDGET_EXCEEDED'
  budgetError.publicMessage = budgetError.message
  await assert.rejects(
    async () => {
      for await (const _ of runtime.onStream(
        { sessionId: childId, provider: 'openrouter', model: 'vendor/a:free', maxTokens: 4096, messages: [] },
        async function* () {
          yield { type: 'text-delta', text: '已核实：智飞生物本周前三个交易日收盘价分别为 18.20、18.05、17.98 元。' }
          throw budgetError
        },
      )) { /* drain */ }
    },
    /Token 份额不足/,
  )

  settle({ stopReason: 'error', diagnostic: '', output: [] })
  await record.dispatchPromise

  const row = record.statuses[0]
  assert.equal(row.status, 'blocked')
  assert.match(String(row.error), /Token 份额不足/)
  assert.ok(row.partial && Number(row.partial.evidenceCount) >= 1, '应保留工具证据')
  assert.match(String(row.report), /已抢救的部分成果/)
  assert.doesNotMatch(String(row.summary), /子代理没有返回可见结果/)
  assert.doesNotMatch(String(row.report), /子代理没有返回可见结果/)

  const dependent = record.statuses.find((item) => item.subtaskId !== row.subtaskId && item.status === 'blocked')
  if (dependent) {
    assert.match(String(dependent.error), /依赖未完成/)
    assert.match(String(dependent.error), /Token 份额不足/)
    assert.equal(dependent.startedAt, null)
    assert.equal(dependent.finishedAt, null)
  }
})

test('预算耗尽时绝不把 maxTokens: 0 的请求发给上游', async () => {
  const { session, agent, runtime } = setup()
  await runtime.engine.createPlan(session, agent, '修改多个模块并补充测试', 0, { autoDispatch: false })
  const record = runtime.engine.record(session)
  record.usage = { ...emptyUsage(), billedTokens: record.budget.maxTotalTokens }
  const child = makeSession('child-zero')
  child.header.parentSession = session.id
  runtime.scheduler.attach(child.id, record, 'executor')
  let upstreamCalled = false
  await assert.rejects(
    async () => {
      for await (const _ of runtime.onStream(
        { sessionId: child.id, provider: 'openrouter', model: 'vendor/a:free', maxTokens: 0, messages: [] },
        async function* () {
          upstreamCalled = true
          yield { type: 'text-delta', text: 'x' }
        },
      )) { /* drain */ }
    },
    /预算已耗尽/,
  )
  assert.equal(upstreamCalled, false)
})

test('产物核验：必须是本次子任务期间写出或更新的文件，目录外产物只打标记', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp-artifacts-'))
  const outsideDir = mkdtempSync(join(tmpdir(), 'wp-outside-'))
  const fresh = join(dir, 'fresh.md')
  const stale = join(dir, 'stale.md')
  const outside = join(outsideDir, 'out.md')
  writeFileSync(fresh, 'x')
  writeFileSync(stale, 'y')
  writeFileSync(outside, 'z')
  const now = Date.now()
  utimesSync(stale, new Date(now - 60_000), new Date(now - 60_000))
  const notBefore = now - 10_000

  const rows = verifyArtifacts([{ ref: 'fresh.md' }, { ref: 'stale.md' }, { ref: 'missing.md' }], dir, { notBefore })
  assert.equal(rows[0].valid, true)
  assert.equal(rows[1].valid, false)
  assert.match(String(rows[1].reason), /早于子任务开始时间/)
  assert.equal(rows[2].valid, false)

  const outsideRows = verifyArtifacts([{ ref: outside }], dir, { notBefore })
  assert.equal(outsideRows[0].valid, true)
  assert.equal(outsideRows[0].outsideCwd, true)

  const legacy = verifyArtifacts([{ ref: 'stale.md' }], dir)
  assert.equal(legacy[0].valid, true, '不传 notBefore 时保持旧行为')

  const many = verifyArtifacts(Array.from({ length: 25 }, (_, index) => ({ ref: `f${index}.md` })), dir)
  assert.equal(many.length, 20)
  assert.equal(many.truncated, true)
  assert.equal(many.omitted, 5)
})

test('看板裁剪永不丢弃用户正在查看的会话', () => {
  const payload = {
    ok: true,
    now: 1,
    sessions: [
      { sessionId: 'a', phase: 'pending', statuses: [] },
      { sessionId: 'b', phase: 'pending', statuses: [] },
      { sessionId: 'c', phase: 'pending', statuses: [] },
    ],
  }
  const trimmed = trimPlansPayload(payload, 60, { keepSessionId: 'c' })
  assert.equal(trimmed.sessions.length, 1)
  assert.equal(trimmed.sessions[0].sessionId, 'c')
  assert.equal(trimmed.truncated, true)
  assert.equal(trimmed.omittedSessions, 2)
  assert.deepEqual([...trimmed.omittedPlanIds].sort(), ['a', 'b'])
  assert.equal(trimPlansPayload(payload, 2_000_000, { keepSessionId: 'c' }), payload)
})

test('待发队列超限时先按子任务合并状态事件，并累计丢弃计数', () => {
  const store = new SessionStore()
  const session = bareSession('queue-merge')
  for (let index = 0; index < 80; index += 1) {
    store.append(session, 'workplan-update', `T1 → ${index}`, {
      kind: 'workplan-status-v2',
      version: 2,
      planId: 'p1',
      subtaskId: 'T1',
      status: { subtaskId: 'T1', status: 'in_progress', progress: index },
    })
  }
  const queue = store.pending.get(session.id)
  assert.ok(queue.length <= 60, '队列不得超过上限')
  assert.equal(store.droppedEvents, 60, '被合并掉的旧状态应计数')
  assert.equal(queue.at(-1).source.durable.status.progress, 79, '最新一条必须保留')
})

test('超长会话里计划锚点落在扫描窗口之外时仍能回放出来', () => {
  const store = new SessionStore()
  const plan = buildDeterministicPlan({
    sessionId: 'long-session',
    taskText: '全面重构插件并补充回归测试',
    cwd: '/tmp',
    complexity: 'complex',
  })
  const events = [{
    type: 'user/message',
    data: { source: { durable: { kind: 'workplan-plan-v2', version: 2, planId: plan.planId, plan, budget: null, requestPolicy: null } } },
  }]
  for (let index = 0; index < 25_000; index += 1) events.push({ type: 'assistant/message', data: {} })
  events.push({
    type: 'user/message',
    data: {
      source: {
        durable: {
          kind: 'workplan-status-v2',
          version: 2,
          planId: plan.planId,
          subtaskId: 'T1',
          status: { subtaskId: 'T1', status: 'done', closure: 'verified', progress: 100 },
          at: Date.now(),
        },
      },
    },
  })
  const session = {
    id: 'long-session',
    header: { createdAt: Date.now() },
    events,
    get seq() { return events.length },
    eventAt(index) { return events[index] },
    append() { throw new Error('read-only session') },
  }
  const record = store.reconstruct(session)
  assert.ok(record, '窗口外的计划锚点必须被回溯找回')
  assert.equal(record.plan.planId, plan.planId)
  assert.equal(record.statuses.find((row) => row.subtaskId === 'T1').status, 'done')
})

test('update 工具拒绝非法状态与未授权的重开', async () => {
  const { session, agent, runtime } = setup()
  await runtime.engine.createPlan(session, agent, '修改多个模块并补充测试', 0, { autoDispatch: false })
  const bad = runtime.update(session, agent, { subtaskId: 'T1', status: 'finished' })
  assert.equal(bad.ok, false)
  assert.equal(bad.code, 'INVALID_STATUS')
  const done = runtime.update(session, agent, { subtaskId: 'T1', status: 'done', note: '人工确认' })
  assert.equal(done.ok, true)
  const reopen = runtime.update(session, agent, { subtaskId: 'T1', status: 'in_progress' })
  assert.equal(reopen.ok, false)
  assert.equal(reopen.code, 'REOPEN_REQUIRED')
  const forced = runtime.update(session, agent, { subtaskId: 'T1', status: 'in_progress', reopen: true })
  assert.equal(forced.ok, true)
})

test('计划结构损坏时 replan 拒绝而不是抛异常', async () => {
  const { session, agent, runtime } = setup()
  await runtime.engine.createPlan(session, agent, '修改多个模块并补充测试', 0, { autoDispatch: false })
  const record = runtime.engine.record(session)
  record.plan.stages = []
  const result = runtime.replan(session, agent, { action: 'add', subtask: { id: 'T9', title: '补充' } })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'INVALID_PLAN')
})

test('工具传入的预算被硬上限钳制', async () => {
  const { session, agent, runtime } = setup()
  await runtime.dispatch(session, agent, {
    task: '修改多个模块并补充测试',
    maxRequests: 500,
    maxTotalTokens: 99_000_000,
    mode: 'async',
  })
  const record = runtime.engine.record(session)
  assert.ok(record)
  assert.equal(record.budget.maxRequests, 96)
  assert.equal(record.budget.maxTotalTokens, budgetFor('complex', { subtaskCount: 6 }).maxTotalTokens)
})

test('看板与系统提示如实声明本轮新增行为', () => {
  const clientSrc = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
  for (const label of ['在途预留', '预算已耗尽', '已保留', '未核验（超出单次核验上限）', '工作目录之外', 'droppedEvents', 'artifactsTruncated']) {
    assert.ok(clientSrc.includes(label), `client.js 必须包含 ${label}`)
  }
  assert.equal(PLUGIN_VERSION, '8.0.0')
  assert.match(PROMPT_SECTION, /澄清闸门/)
  assert.match(PROMPT_SECTION, /ask_user_question/)
})
