import test from 'node:test'
import assert from 'node:assert/strict'

import { OpenRouterCatalog } from '../src/catalog.js'
import { createWorkplanRuntime } from '../src/runtime.js'
import {
  budgetFor,
  DELIVERY_OUTPUT_MAX,
  DELIVERY_OUTPUT_MIN,
  deliveryOutputFloor,
  deliveryReserveTokens,
  emptyUsage,
} from '../src/usage.js'
import { capability, makeAgent, makeCtx, makeSession, populatedCatalog } from './v7-helper.mjs'

// 7.4.2：最后一次答复的「纸」与「步数」怎么分。
// 事故背景：2026-12-08 16:51 中国中免 T1 跑完 21 步、写出正文，最后一次交付只有 8192 的纸 + 最高思考档，
// 正文被截断、整行判死。报告型任务要「先保住纸」，工程型任务要「先保住步数」。

function setup(input = {}) {
  const session = makeSession(input.sessionId ?? 'r742-root')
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

function recordFor(domain, complexity = 'complex', billed = 0) {
  const record = {
    plan: {
      domain,
      complexity,
      planId: 'wp-paper',
      stages: [{ id: 'S1', subtasks: [{ id: 'T1', kind: 'execute' }] }],
    },
    budget: budgetFor(complexity),
    usage: emptyUsage(),
    statuses: [{ subtaskId: 'T1', kind: 'execute', status: 'in_progress' }],
  }
  if (billed > 0) {
    Object.assign(record.usage, {
      requests: 10,
      billedTokens: billed,
      totalTokens: billed,
      roleTokens: { executor: billed },
      roleBilledTokens: { executor: billed },
      subtaskUsage: { T1: { requests: 10, reservedTokens: 0, billedTokens: billed } },
    })
  }
  return record
}

function registerChild(runtime, childId, record) {
  const session = makeSession(childId)
  const child = {
    childId,
    record,
    session,
    agent: { id: `parent-${childId}` },
    row: record.statuses[0],
    subtask: { id: 'T1', kind: 'execute' },
    steps: 5,
    controller: new AbortController(),
  }
  runtime.scheduler.attach(childId, record, 'executor')
  runtime.engine.children.set(childId, child)
  return child
}

test('R7 报告型任务按「本档普通输出」留交付钱，工程型只按最小可用留', () => {
  // 简单档：普通请求输出上限 4096 → 报告型预留 2×4096；工程型仍是 2×2048 与 5% 下限取大。
  const simpleReport = recordFor('research', 'simple')
  const simpleEngineering = recordFor('engineering', 'simple')
  assert.equal(deliveryOutputFloor(simpleReport), 4096)
  assert.equal(deliveryOutputFloor(simpleEngineering), DELIVERY_OUTPUT_MIN)
  assert.equal(deliveryReserveTokens(simpleReport, 0), 8192)
  assert.equal(deliveryReserveTokens(simpleEngineering, 0), Math.max(4096, Math.floor(64_000 * 0.05)))

  // 复杂档：报告型按 16384 留（32,768），工程型仍由 5% 下限兜底（20,000）。
  // 差出的 12,768 ≈ 引擎会提前约一步进入收尾，把额度让给最后那份完整答复。
  const complexReport = recordFor('deliverable', 'complex')
  const complexEngineering = recordFor('engineering', 'complex')
  assert.equal(deliveryOutputFloor(complexReport), DELIVERY_OUTPUT_MAX)
  assert.equal(deliveryReserveTokens(complexReport, 0), 32_768)
  assert.equal(deliveryReserveTokens(complexEngineering, 0), 20_000)
  assert.ok(
    deliveryReserveTokens(complexReport, 10_000) - deliveryReserveTokens(complexEngineering, 10_000) >= 28_000,
    '输入成本越大，报告型多留的钱越多（这才是事故里真正的 1~2 步提前量）',
  )
})

test('R8 交付请求最多可用 16384，但始终被「真正付得起的额度」夹取', async () => {
  const full = setup({ sessionId: 'r8-full' })
  const fullChild = registerChild(full.runtime, 'child-full', recordFor('research', 'complex', 400_000))
  const fullConfig = await full.runtime.onRequest(
    { agent: { session: fullChild.session } },
    async () => ({ provider: 'openrouter', model: 'vendor/a:free', reasoningEffort: 'high', maxTokens: 16_384 }),
  )
  assert.equal(fullConfig.maxTokens, 16_384, '钱够时必须给满一整份答复')

  const tight = setup({ sessionId: 'r8-tight' })
  const tightChild = registerChild(tight.runtime, 'child-tight', recordFor('research', 'complex', 495_000))
  const tightConfig = await tight.runtime.onRequest(
    { agent: { session: tightChild.session } },
    async () => ({ provider: 'openrouter', model: 'vendor/a:free', reasoningEffort: 'high', maxTokens: 16_384 }),
  )
  assert.equal(tightConfig.maxTokens, 5_000, '钱不够时必须按可负担额度夹取，绝不超发')
})

test('R9 预算受阻的报错必须带「可执行的下一步」', async () => {
  const budgetError = Object.assign(
    new Error('工作计划执行阶段 Token 份额不足：已预留 400000，本次需要 20000，执行上限 400000（总上限 500000）；未发送新请求'),
    { code: 'WORKPLAN_BUDGET_EXCEEDED' },
  )
  const { session, agent, runtime } = setup({ activationError: () => budgetError })
  await runtime.dispatch(session, agent, { task: '修改多个模块并补充测试', mode: 'wait' })
  const row = runtime.engine.record(session).statuses[0]
  assert.equal(row.status, 'blocked')
  assert.equal(row.blockedKind, 'budget')
  assert.match(row.error, /拆成多个计划/)
  assert.match(row.error, /1000000/)
})
