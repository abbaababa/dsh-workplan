import test from 'node:test'
import assert from 'node:assert/strict'
import { budgetFor, emptyUsage, remainingFor, reviewBorrowFor, UsageLedger } from '../src/usage.js'
import { serializeRecord } from '../src/plan.js'
import { OpenRouterCatalog } from '../src/catalog.js'
import { createWorkplanRuntime } from '../src/runtime.js'
import { capability, makeAgent, makeCtx, makeSession, populatedCatalog } from './v7-helper.mjs'

function setupRuntime(input = {}) {
  const session = makeSession(input.sessionId ?? 'r-root')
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
  return { session, agent, ctx, runtime, catalog }
}

// 事故记录：2026-12-08 15:13 招商银行计划 T2 中途被掐断时的真实账本数字。
// 计划 500,000；执行 T1 370,968，复盘 T2 80,921；复盘份额 100,000。
function incidentRecord(statuses) {
  const record = {
    plan: { complexity: 'complex', planId: 'wp-incident', title: '招商银行预测', stages: [{ id: 'S1', subtasks: [] }] },
    budget: budgetFor('complex'),
    usage: emptyUsage(),
    statuses,
  }
  Object.assign(record.usage, {
    requests: 40,
    billedTokens: 451_889,
    totalTokens: 1_830_532,
    roleTokens: { executor: 1_543_765, review: 286_767 },
    roleBilledTokens: { executor: 370_968, review: 80_921 },
    subtaskUsage: {
      T1: { requests: 31, reservedTokens: 0, billedTokens: 370_968 },
      T2: { requests: 9, reservedTokens: 0, billedTokens: 80_921 },
    },
  })
  return record
}

test('R1 执行行收尾后，复盘可借用未用完的执行额度（19,079 → 48,111）', () => {
  const statuses = [
    { subtaskId: 'T1', kind: 'execute', status: 'done' },
    { subtaskId: 'T2', kind: 'review', status: 'in_progress' },
  ]
  const record = incidentRecord(statuses)
  // 执行者上限 400,000，已花 370,968 → 可借 29,032。
  assert.equal(reviewBorrowFor(record), 29_032)
  assert.equal(remainingFor(record, 'review'), 48_111)

  const ledger = new UsageLedger()
  ledger.attach('child-review', record, 'review')
  // 事故里被拒的那类请求：12,288 输出 + 9,469 输入成本。
  const ticket = ledger.begin({
    sessionId: 'child-review',
    messages: [],
    maxTokens: 12_288,
    inputTokens: 9_469,
    subtaskId: 'T2',
  })
  assert.ok(ticket, '借到额度后，复盘的下一次请求必须放行')
  ledger.finish(ticket, { refund: true })
})

test('R2 执行行还没收尾时不得借额，原有保护不变', () => {
  const statuses = [
    { subtaskId: 'T1', kind: 'execute', status: 'in_progress' },
    { subtaskId: 'T2', kind: 'review', status: 'pending' },
  ]
  const record = incidentRecord(statuses)
  assert.equal(reviewBorrowFor(record), 0)
  assert.equal(remainingFor(record, 'review'), 19_079)
})

test('R3 预算受阻的复盘不再显示「可续跑」（新标记与旧记录文案都覆盖）', () => {
  const modern = [
    { subtaskId: 'T1', kind: 'execute', status: 'done' },
    { subtaskId: 'T2', kind: 'review', status: 'blocked', blockedKind: 'budget' },
  ]
  const snapshot = serializeRecord(incidentRecord(modern))
  assert.equal(snapshot.stats.budgetBlocked, 1)
  assert.equal(snapshot.resumeAvailable, false)

  // 事故现场落盘的旧记录没有 blockedKind，只能按报错原文回判。
  const legacy = [
    { subtaskId: 'T1', kind: 'execute', status: 'done' },
    {
      subtaskId: 'T2',
      kind: 'review',
      status: 'blocked',
      error: '工作计划独立复盘的预留 Token 已用完；未发送新请求',
    },
  ]
  const legacySnapshot = serializeRecord(incidentRecord(legacy))
  assert.equal(legacySnapshot.stats.budgetBlocked, 1)
  assert.equal(legacySnapshot.resumeAvailable, false)
})

test('R4 复盘份额用尽时，只有引擎显式请求交付才放行一次写结论', () => {
  const statuses = [
    { subtaskId: 'T1', kind: 'execute', status: 'in_progress' },
    { subtaskId: 'T2', kind: 'review', status: 'in_progress' },
  ]
  const record = incidentRecord(statuses)
  // 执行行未收尾 → 不得借额；复盘已经吃满 100,000。
  record.usage.roleBilledTokens.review = 100_000
  record.usage.subtaskUsage.T2.billedTokens = 100_000
  record.usage.billedTokens = 470_000

  const ledger = new UsageLedger()
  ledger.attach('child-review', record, 'review')
  assert.throws(
    () => ledger.begin({ sessionId: 'child-review', messages: [], maxTokens: 4096, inputTokens: 1000, subtaskId: 'T2' }),
    /独立复盘的预留 Token 已用完/,
    '普通请求必须保持原有拒绝',
  )

  const ticket = ledger.begin({
    sessionId: 'child-review',
    messages: [],
    maxTokens: 4096,
    inputTokens: 1000,
    subtaskId: 'T2',
    delivery: true,
  })
  assert.ok(ticket, '引擎显式请求的最后一次交付必须放行')
  assert.equal(ticket.finalAnswer, true)
  ledger.finish(ticket, { refund: true })

  const rearm = ledger.rearmFinalAnswer(record, 'T2', 'review')
  assert.equal(rearm.ok, true)
  assert.equal(record.usage.finalAnswerRearms, 0, '复盘的补发不得占用执行者的计划级补发次数')
})

// 事故记录：2026-12-08 16:51 中国中免 T1 跑完 21 步、写出整篇正文，最后一次请求 stopReason=max-tokens，
// 整行被判受阻；旧代码把整篇正文当「受阻原因」写进 error / summary / 依赖说明 / 质量结论。
test('R5 输出被截断但已写出正文时，受阻原因是短句，正文完整进 report', async () => {
  const body = '已经写出的正文：中国中免今天收盘 51.50 元。'
  const { session, agent, runtime, ctx } = setupRuntime({
    results: [
      { stopReason: 'max-tokens', output: [{ type: 'text', text: body }] },
      { stopReason: 'max-tokens', output: [{ type: 'text', text: body }] },
      { stopReason: 'max-tokens', output: [{ type: 'text', text: body }] },
    ],
  })
  await runtime.dispatch(session, agent, { task: '修改多个模块并补充测试', mode: 'wait' })
  // 截断（哪怕已经写出正文）必须给一次续写机会；续写仍截断才受阻。
  assert.equal(ctx.activations.length, 3, '截断后最多补写两次')
  const row = runtime.engine.record(session).statuses[0]
  assert.equal(row.status, 'blocked')
  assert.equal(row.error, '模型单次输出达到长度上限，内容未能完整生成。')
  assert.doesNotMatch(row.summary, /已经写出的正文/, '摘要里不得再塞整篇正文')
  assert.match(row.report, /已经写出的正文/, '正文必须完整保留在 report 里')
})

// 交付决策在 pre-step 才成立时，model.select 只影响下一步；若那正好是最后一步，交付请求仍跑最高思考档。
// 这里按「再走一步就会进入交付」构造账本，旧代码判不出交付（不会降档），新代码必须降档。
test('R6 再走一步就会进入交付时，本步结束就要提前降档', () => {
  const billed = 331_000
  const record = {
    plan: {
      complexity: 'complex',
      planId: 'wp-lookahead',
      stages: [{ id: 'S1', subtasks: [{ id: 'T1', kind: 'execute' }] }],
    },
    budget: budgetFor('complex'),
    usage: emptyUsage(),
    statuses: [{ subtaskId: 'T1', kind: 'execute', status: 'in_progress' }],
  }
  Object.assign(record.usage, {
    requests: 10,
    billedTokens: billed,
    totalTokens: billed,
    roleTokens: { executor: billed },
    roleBilledTokens: { executor: billed },
    subtaskUsage: { T1: { requests: 10, reservedTokens: 0, billedTokens: billed } },
  })

  const { runtime, ctx } = setupRuntime({ sessionId: 'r6-root' })
  const childSession = makeSession('child-lookahead')
  const selected = []
  const childAgent = {
    id: 'child-lookahead',
    model: {
      current: () => ({ provider: 'openrouter', model: 'vendor/a:free', reasoningEffort: 'high' }),
      select: (next) => selected.push(next),
    },
  }
  ctx.agents = { get: (id) => (id === 'child-lookahead' ? childAgent : null) }
  runtime.scheduler.attach('child-lookahead', record, 'executor')
  runtime.scheduler.usage.sessionInputs.set('child-lookahead', {
    inputTokens: 10_000,
    provider: 'openrouter',
    model: 'vendor/a:free',
    at: Date.now(),
  })
  runtime.scheduler.usage.sessionGrowth.set('child-lookahead', 10_000)
  runtime.engine.children.set('child-lookahead', {
    childId: 'child-lookahead',
    record,
    session: childSession,
    agent: childAgent,
    row: record.statuses[0],
    subtask: { id: 'T1', kind: 'execute' },
    steps: 20,
    selection: {
      capability: capability('vendor/a:free'),
      runtimeInfo: { reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } },
    },
    deliveryEffortLowered: false,
  })

  runtime.onSessionEvent(childSession, { type: 'step/end', data: { turn: 1, step: 20 } })
  assert.equal(selected.length, 1, '再走一步就会进入交付，必须在本步结束就降档')
  assert.equal(selected[0].reasoningEffort, 'low')
})
