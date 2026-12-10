import test from 'node:test'
import assert from 'node:assert/strict'

import { createWorkplanRuntime } from '../src/runtime.js'
import { verifyArtifacts } from '../src/store.js'
import {
  buildDeterministicPlan,
  buildTaskSizeAdvice,
  createStatuses,
  detectTaskDomain,
  serializeRecord,
} from '../src/plan.js'
import {
  assignSubtaskBudgets,
  budgetFor,
  emptyUsage,
  normalizeUsageBudget,
  subtaskShareFor,
} from '../src/usage.js'
import { makeAgent, makeCtx, makeSession } from './v7-helper.mjs'

// 7.6.0 回归：隆平高科报告事故的根因不是「某一句话没写对」，而是三笔账没有分开：
// ① 返修的钱在开跑时没锁住；② 交付的「写盘」和「交卷」共用一笔钱；
// ③ 历史超支仍以 280272/240000 显示。这里把三条不变量钉死。

function setup(sessionId = 'wp-760') {
  const session = makeSession(sessionId)
  const agent = makeAgent(session)
  const ctx = makeCtx({ sessions: [session] })
  const runtime = createWorkplanRuntime(ctx, {
    cwd: '/tmp',
    autoDispatch: false,
    minRequestIntervalMs: 1,
  })
  return { session, agent, ctx, runtime }
}

function incidentRecord(session, budgetTotal = 750_000) {
  const plan = buildDeterministicPlan({
    sessionId: session.id,
    taskText: '中国股票000998隆平高科今天直到12月31日，每个交易日具体走势如何？请生成iPhone报告并通俗解释',
    cwd: '/tmp',
    complexity: 'complex',
  })
  plan.estimatedSteps = 28
  const budget = budgetFor('complex', { maxTotalTokens: budgetTotal })
  assignSubtaskBudgets(plan, budget)
  const record = {
    sessionId: session.id,
    plan,
    statuses: createStatuses(plan),
    budget,
    usage: emptyUsage(),
    running: false,
    cancelled: false,
    hold: null,
    resumeCount: 0,
    revision: 0,
    errors: [],
    history: [],
  }
  record.usage.requests = 43
  record.usage.billedTokens = 543_048
  record.usage.totalTokens = 750_000
  record.usage.roleBilledTokens = { executor: 411_345, review: 131_703 }
  record.usage.subtaskUsage = {
    T1: { requests: 35, reservedTokens: 0, billedTokens: 411_345 },
    T2: { requests: 8, reservedTokens: 0, billedTokens: 131_703 },
  }
  record.statuses[0].status = 'done'
  record.statuses[0].closure = 'verified'
  record.statuses[1].status = 'blocked'
  record.statuses[1].closure = 'blocked'
  record.statuses[1].kind = 'review'
  record.statuses[1].error = '复盘发现 5 处需修：①半日数据未标注；②漏了 11-27 分时；③两处 0.01 元差异未说明；④图注与折线不符；⑤12-21 只剩 7 个交易日应为 9 个'
  return { plan, budget, record }
}

test('Q1 返修前先算钱：只剩 206952 时零消耗暂停，绝不派一个注定失败的返修', () => {
  const { session, runtime } = setup('wp-760-q1')
  const { plan, record } = incidentRecord(session)
  runtime.engine.state.records.set(session.id, record)

  const created = runtime.engine.addRepair(record, session, record.statuses[1].error)
  assert.equal(created, null, '预算不够时不得追加返修任务')
  assert.equal(plan.stages[0].subtasks.length, 2, '不得偷偷加第 3 项')
  assert.equal(record.pendingRepair?.estimate?.required, 360_000)
  assert.equal(record.pendingRepair?.estimate?.remaining, 206_952)
  assert.equal(record.hold?.reason, 'repair-budget')
  assert.equal(record.awaitingChoice, true)
  assert.equal(record.statuses[1].repairRequested, true, '复盘行必须记住「已交给返修」，重跑只会再烧一次复盘钱')
  assert.equal(serializeRecord(record).pendingRepair?.estimate?.required, 360_000, '看板/状态工具必须能看到返修预算缺口')
  const notice = session.events.find((event) => JSON.stringify(event.data ?? {}).includes('REPAIR_BUDGET_PAUSED'))
  assert.ok(notice, '暂停必须写进会话，用户才看得到')
  assert.equal(runtime.engine.children.size, 0, '暂停时不得派发任何子代理')
})

test('Q2 加钱到 950000 后自动补上返修 + 独立复检，并给它们各自的硬预算', () => {
  const { session, runtime } = setup('wp-760-q2')
  const { plan, record } = incidentRecord(session)
  runtime.engine.state.records.set(session.id, record)
  runtime.engine.addRepair(record, session, record.statuses[1].error)

  const raised = runtime.engine.raiseBudget(session, record, { maxTotalTokens: 950_000 })
  assert.equal(raised.ok, true)
  assert.equal(record.pendingRepair, null)
  assert.equal(record.hold, null)
  const repair = plan.stages[0].subtasks.find((item) => item.kind === 'repair')
  const recheck = plan.stages[0].subtasks.find((item) => item.kind === 'recheck')
  assert.ok(repair, '预算够了必须追加返修')
  assert.ok(recheck, '返修默认必须跟一次独立复检')
  assert.equal(repair.tokenBudget, 300_000)
  assert.equal(recheck.tokenBudget, 60_000)
  assert.equal(plan.stages[0].subtasks[0].tokenBudget, 522_500, '加钱后已经建好的执行任务份额也必须同步放大')
  assert.equal(subtaskShareFor(record, repair.id).borrowed, 0, '返修不得借走复检的保底额度')
  assert.ok(repair.tokenBudget + recheck.tokenBudget <= 950_000 - 543_048)
})

test('Q3 建计划时就把返修/复检的钱锁住，执行任务不能提前花掉', () => {
  const budget = budgetFor('complex', { maxTotalTokens: 1_000_000 })
  const plan = buildDeterministicPlan({
    sessionId: 'wp-760-q3',
    taskText: '中国股票000998隆平高科今天直到12月31日，每个交易日具体走势如何？请生成iPhone报告并通俗解释',
    cwd: '/tmp',
    complexity: 'complex',
  })
  assignSubtaskBudgets(plan, budget)
  const execute = plan.stages[0].subtasks.find((item) => item.kind === 'execute')
  const review = plan.stages[0].subtasks.find((item) => item.kind === 'review')
  assert.equal(budget.reviewReserveTokens, 200_000)
  assert.equal(budget.repairReserveTokens, 180_000)
  assert.equal(budget.recheckReserveTokens, 70_000)
  assert.equal(execute.tokenBudget, 550_000)
  assert.equal(review.tokenBudget, 200_000)
  assert.ok(execute.tokenBudget + budget.qualityReserveTokens <= 1_000_000)
})

test('Q4 规模提醒把复盘/返修/复检算进去：28 步报告在 750000 下必须建议 1000000', () => {
  const at750 = buildTaskSizeAdvice(28, budgetFor('complex', { maxTotalTokens: 750_000 }), 'deliverable')
  assert.ok(at750, '28 步报告 + 质量闭环在 750000 下明显不够')
  assert.equal(at750.suggestedTokens, 1_000_000)
  assert.ok(at750.expectedTokens > 750_000)
  assert.match(at750.message, /返修|复检/)
  const at1m = buildTaskSizeAdvice(28, budgetFor('complex', { maxTotalTokens: 1_000_000 }), 'deliverable')
  assert.equal(at1m, null, '加到建议值后不再反复打扰')
})

test('Q5 交付分两轮：写盘轮允许写产物，交卷轮禁止任何工具且仍有真实输出额度', async () => {
  const { session, runtime } = setup('wp-760-q5')
  const childSession = makeSession('wp-760-q5-child')
  const plan = buildDeterministicPlan({
    sessionId: session.id,
    taskText: '生成一份 iPhone 报告',
    cwd: '/tmp',
    complexity: 'complex',
  })
  plan.stages[0].subtasks[0].tokenBudget = 100_000
  const record = {
    plan,
    budget: budgetFor('complex', { maxTotalTokens: 500_000 }),
    usage: emptyUsage(),
    statuses: createStatuses(plan),
  }
  record.usage.billedTokens = 75_000
  record.usage.totalTokens = 75_000
  record.usage.roleBilledTokens = { executor: 75_000 }
  record.usage.subtaskUsage = { T1: { requests: 4, reservedTokens: 0, billedTokens: 75_000 } }
  const child = {
    childId: childSession.id,
    record,
    session,
    childSession,
    agent: { id: session.id },
    row: record.statuses[0],
    subtask: plan.stages[0].subtasks[0],
    controller: new AbortController(),
    steps: 3,
    deliveryWrote: false,
    deliveryPhase: null,
  }
  runtime.scheduler.attach(childSession.id, record, 'executor')
  runtime.engine.children.set(childSession.id, child)

  const writeConfig = await runtime.onRequest(
    { agent: { session: childSession } },
    async () => ({ provider: 'openrouter', model: 'vendor/a:free', maxTokens: 16_384 }),
  )
  assert.equal(child.deliveryPhase, 'write', '钱快用完时先进入写盘轮')
  assert.equal(writeConfig.maxTokens, 8192)
  assert.ok(writeConfig.maxTokens >= 2048, '写盘轮必须拿到真实输出额度，绝不能是 0')

  // 模拟写盘成功：下一轮必须切成纯文本交卷。
  runtime.onToolResult(
    {
      callId: 'write-1',
      name: 'write',
      arguments: { file_path: '/tmp/report.html', content: '<html>ok</html>' },
      agent: { session: childSession },
    },
    { isError: false, content: [{ type: 'text', text: 'Success' }] },
  )
  assert.equal(child.deliveryWrote, true)

  const answerConfig = await runtime.onRequest(
    { agent: { session: childSession } },
    async () => ({ provider: 'openrouter', model: 'vendor/a:free', maxTokens: 16_384 }),
  )
  assert.equal(child.deliveryPhase, 'answer', '写盘成功后必须进入纯文本交卷轮')
  assert.equal(answerConfig.maxTokens, 16_384)
  assert.ok(answerConfig.maxTokens >= 4096)

  const denied = await runtime.onToolPreExecute(
    { agent: { session: childSession }, name: 'write', arguments: { file_path: '/tmp/report.html', content: 'x' } },
    async () => ({ kind: 'allow' }),
  )
  assert.equal(denied.kind, 'deny', '交卷轮不得再调用任何工具')
  assert.match(denied.reason, /最终答复|禁止任何工具/)
})

test('Q6 历史超支归一化：280272/240000 变成 240000/240000，超出部分单独记账', () => {
  const record = {
    budget: budgetFor('standard', { maxTotalTokens: 240_000 }),
    usage: { ...emptyUsage(), billedTokens: 280_272, totalTokens: 280_272 },
  }
  normalizeUsageBudget(record)
  assert.equal(record.usage.billedTokens, 240_000)
  assert.equal(record.usage.overageTokens, 40_272)
  assert.equal(record.usage.budgetExhausted, true)
})

test('Q7 预算已顶到单计划上限时，不再建议「继续加钱」，而是明确要求拆计划', () => {
  const { session, runtime } = setup('wp-760-q7')
  const { plan, record } = incidentRecord(session, 1_000_000)
  record.usage.billedTokens = 950_000
  record.usage.totalTokens = 950_000
  runtime.engine.state.records.set(session.id, record)

  const created = runtime.engine.addRepair(record, session, record.statuses[1].error)
  assert.equal(created, null)
  assert.equal(plan.stages[0].subtasks.length, 2)
  assert.equal(record.pendingRepair?.estimate?.atCeiling, true)
  const notice = session.events.find((event) => JSON.stringify(event.data ?? {}).includes('REPAIR_BUDGET_PAUSED'))
  assert.match(String(notice?.data?.content?.[0]?.text ?? ''), /拆成更小的计划|拆小/)
})

test('Q8 「只读核对」必须被判为只读，核对目标文件不能因为“没改过”被判成无效产物', () => {
  const task = '只读核对 /Users/open/Documents/Stocks/dsh-workplan/README.md 的前 3 行，并给出逐项证据。'
  assert.deepEqual(detectTaskDomain(task), { domain: 'research', readOnly: true })
  const plan = buildDeterministicPlan({ sessionId: 'wp-760-q8', taskText: task, cwd: '/tmp', complexity: 'standard' })
  assert.equal(plan.readOnly, true)
  assert.equal(plan.stages[0].subtasks[0].readOnly, true)
  const verified = verifyArtifacts(
    ['/Users/open/Documents/Stocks/dsh-workplan/README.md'],
    '/Users/open/Documents/Stocks/dsh-workplan',
    {},
  )
  assert.equal(verified[0].valid, true, '只读核对的目标文件只要真实存在就必须算有效，不要求本次改过')
})
