import test from 'node:test'
import assert from 'node:assert/strict'

import { OpenRouterCatalog } from '../src/catalog.js'
import { buildDeterministicPlan } from '../src/plan.js'
import { createWorkplanRuntime } from '../src/runtime.js'
import { assignSubtaskBudgets, budgetFor, emptyUsage } from '../src/usage.js'
import { capability, makeAgent, makeCtx, makeSession, populatedCatalog } from './v7-helper.mjs'

// 7.6.1：两处「额度花光却什么都交不出来」的真实死锁回归。
// 现场：计划 4 行，1 行完成、3 行受阻；主代理被工具闸门锁死，子代理被赶进禁止工具的交卷轮。
// 死锁 A：剩下的行全是 blocked 时，dispatch 推不动、update 要先有产物、写产物又只能用被拒的工具。
// 死锁 B：余额只够交卷不够写盘时，子代理一次文件都没写就被要求「只写正文、禁止任何工具」。

function setup(sessionId = 'root-761') {
  const session = makeSession(sessionId)
  const agent = makeAgent(session)
  const ctx = makeCtx({ sessions: [session] })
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

function planRecord(sessionId, complexity = 'standard') {
  const plan = buildDeterministicPlan({
    sessionId,
    taskText: '写一份报告',
    cwd: '/tmp',
    complexity,
  })
  const budget = budgetFor(complexity, { subtaskCount: plan.stages[0].subtasks.length })
  assignSubtaskBudgets(plan, budget)
  const subtasks = plan.stages.flatMap((stage) => stage.subtasks)
  const statuses = subtasks.map((subtask) => ({
    subtaskId: subtask.id,
    kind: subtask.kind,
    status: 'pending',
    progress: 0,
  }))
  return {
    sessionId,
    plan,
    statuses,
    budget,
    usage: emptyUsage(),
    running: false,
    cancelled: false,
    dispatchedAt: Date.now(),
    hold: null,
    resumeCount: 0,
    revision: 0,
    errors: [],
    history: [],
  }
}

const ALLOW = async () => ({ kind: 'allow' })

test('7.6.1 剩下的行全部受阻时主代理必须能干活，不能把整个计划锁死', async () => {
  const { runtime, session } = setup('stall-761')
  const record = planRecord('stall-761')
  record.statuses = [
    { subtaskId: 'T1', kind: 'collect', status: 'done', progress: 100 },
    { subtaskId: 'T2', kind: 'execute', status: 'blocked', error: '产物核验失败：文件不存在' },
  ]
  runtime.engine.state.records.set(session.id, record)

  const decision = await runtime.onToolPreExecute(
    { name: 'bash', arguments: { command: 'ls' }, agent: { session } },
    ALLOW,
  )
  assert.equal(decision.kind, 'allow', '所有行都受阻时没有任何子代理能推进，主代理必须获准补位')
})

test('7.6.1 还有可推进的行（pending/in_progress）时主代理仍然不能绕过计划', async () => {
  const { runtime, session } = setup('running-761')
  const record = planRecord('running-761')
  record.statuses = [
    { subtaskId: 'T1', kind: 'collect', status: 'done', progress: 100 },
    { subtaskId: 'T2', kind: 'execute', status: 'pending', progress: 0 },
  ]
  runtime.engine.state.records.set(session.id, record)

  const decision = await runtime.onToolPreExecute(
    { name: 'bash', arguments: { command: 'ls' }, agent: { session } },
    ALLOW,
  )
  assert.equal(decision.kind, 'deny', '还有待跑的行时，主代理替它干完会让后面的行永远不执行')
})

test('7.6.1 用户暂停的行不算停摆：主代理也不许抢着干', async () => {
  const { runtime, session } = setup('paused-761')
  const record = planRecord('paused-761')
  record.statuses = [
    { subtaskId: 'T1', kind: 'collect', status: 'done', progress: 100 },
    { subtaskId: 'T2', kind: 'execute', status: 'paused', progress: 30 },
  ]
  runtime.engine.state.records.set(session.id, record)

  const decision = await runtime.onToolPreExecute(
    { name: 'write', arguments: { file_path: '/tmp/a.txt', content: 'x' }, agent: { session } },
    ALLOW,
  )
  assert.equal(decision.kind, 'deny', '暂停可以被 dispatch 续跑，不属于死锁')
})

test('7.6.1 余额只够交卷不够写盘时，绝不允许进入禁止工具的交卷轮', async () => {
  const { runtime } = setup('delivery-761')
  const record = planRecord('delivery-761')
  const subtask = record.plan.stages[0].subtasks[0]
  record.statuses[0].status = 'in_progress'
  const childSession = makeSession('child-761')
  record.budget = budgetFor('standard', { subtaskCount: 1 })
  record.usage.billedTokens = record.budget.maxTotalTokens - 3_000
  record.usage.totalTokens = record.usage.billedTokens
  record.usage.roleBilledTokens = { executor: record.usage.billedTokens }
  runtime.scheduler.attach(childSession.id, record, 'executor')
  runtime.engine.children.set(childSession.id, {
    childId: childSession.id,
    record,
    session: childSession,
    subtask,
    row: record.statuses[0],
    deliveryRequest: false,
    deliveryPhase: null,
    deliveryWrote: false,
  })

  const config = await runtime.onRequest(
    { agent: { session: childSession } },
    async () => ({ provider: 'local', model: 'local/a', maxTokens: 4096 }),
  )
  const child = runtime.engine.children.get(childSession.id)
  assert.equal(child.deliveryPhase, null, '没写过任何产物就进「只写正文」轮，产物必然为空')
  assert.ok(config.maxTokens >= 2048, `交付轮必须给出真实输出预算，实际 ${config.maxTokens}`)

  const gate = await runtime.onToolPreExecute(
    { name: 'write', arguments: { file_path: '/tmp/report.html', content: '<html></html>' }, agent: { session: childSession } },
    ALLOW,
  )
  assert.equal(gate.kind, 'allow', '单轮交付里写产物必须放行')
})

test('7.6.1 单轮交付写成功后，下一轮必须切到交卷轮，不再允许无限写盘', async () => {
  const { runtime } = setup('delivery-762')
  const record = planRecord('delivery-762')
  const subtask = record.plan.stages[0].subtasks[0]
  record.statuses[0].status = 'in_progress'
  const childSession = makeSession('child-762')
  record.budget = budgetFor('standard', { subtaskCount: 1 })
  record.usage.billedTokens = record.budget.maxTotalTokens - 3_000
  record.usage.totalTokens = record.usage.billedTokens
  runtime.scheduler.attach(childSession.id, record, 'executor')
  runtime.engine.children.set(childSession.id, {
    childId: childSession.id,
    record,
    session: childSession,
    subtask,
    row: record.statuses[0],
    deliveryRequest: false,
    deliveryPhase: null,
    deliveryWrote: false,
  })

  await runtime.onRequest(
    { agent: { session: childSession } },
    async () => ({ provider: 'local', model: 'local/a', maxTokens: 4096 }),
  )
  const child = runtime.engine.children.get(childSession.id)
  runtime.onToolResult(
    {
      name: 'write',
      arguments: { file_path: '/tmp/report.html', content: '<html><body>ok</body></html>' },
      agent: { session: childSession },
    },
    { isError: false, meta: { exitCode: 0 }, content: [{ type: 'text', text: 'written' }] },
  )
  assert.equal(child.deliveryWrote, true, '单轮交付里写成功也必须记成「已写出产物」')

  await runtime.onRequest(
    { agent: { session: childSession } },
    async () => ({ provider: 'local', model: 'local/a', maxTokens: 4096 }),
  )
  assert.equal(child.deliveryPhase, 'answer', '写过产物后必须进入交卷轮')

  const gate = await runtime.onToolPreExecute(
    { name: 'write', arguments: { file_path: '/tmp/report2.html', content: '<html></html>' }, agent: { session: childSession } },
    ALLOW,
  )
  assert.equal(gate.kind, 'deny', '交卷轮是纯文本轮，任何工具都不许调用')
})
