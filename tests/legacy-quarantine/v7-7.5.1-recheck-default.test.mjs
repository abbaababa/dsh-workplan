import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { WorkplanEngine } from '../src/engine.js'
import { appendRepairTask, buildDeterministicPlan, classifyTask } from '../src/plan.js'
import { RequestScheduler } from '../src/scheduler.js'
import { UsageLedger, budgetFor, emptyUsage } from '../src/usage.js'
import { createWorkplanRuntime } from '../src/runtime.js'
import { OpenRouterCatalog } from '../src/catalog.js'
import { capability, makeAgent, makeCtx, makeSession, populatedCatalog } from './v7-helper.mjs'

function makeRecord(execCount = 1) {
  const subtasks = []
  for (let i = 1; i <= execCount; i += 1) {
    subtasks.push({
      id: `T${i}`, kind: 'execute', department: 'engineering',
      title: `实现${i}`, description: `实现${i}`, dependsOn: [], reasoningEffort: 'high',
    })
  }
  const reviewId = `T${execCount + 1}`
  subtasks.push({
    id: reviewId, kind: 'review', department: 'quality', title: '复盘',
    description: '复盘', dependsOn: subtasks.map((item) => item.id), reasoningEffort: 'high',
  })
  return {
    plan: {
      planId: 'p-test', originalRequest: '修复缺陷并测试', domain: 'engineering',
      readOnly: false, complexity: 'complex', stages: [{ id: 'S1', subtasks }],
    },
    statuses: subtasks.map((item) => ({
      subtaskId: item.id,
      kind: item.kind,
      status: item.kind === 'review' ? 'blocked' : 'done',
      closure: item.kind === 'review' ? 'blocked' : 'verified',
    })),
    budget: {}, usage: {},
  }
}

test('B1 引擎默认开启独立复检，只有显式 false 才关闭', () => {
  assert.equal(new WorkplanEngine({}).recheckWithModel, true)
  assert.equal(new WorkplanEngine({}, { recheckWithModel: true }).recheckWithModel, true)
  assert.equal(new WorkplanEngine({}, { recheckWithModel: false }).recheckWithModel, false)
})

test('B0 截图中的任务必须判为复杂档，并带独立复盘与 50 万预算', () => {
  const task = '返修默认仍是“返修者自证”，\n\n通过修改此插件底层源代码修，且必须确保修改后的此插件完全满足之前用户提出的所有要求！'
  assert.equal(classifyTask(task), 'complex')
  const plan = buildDeterministicPlan({ sessionId: 's', taskText: task, cwd: '/tmp', complexity: 'complex' })
  assert.deepEqual(plan.stages[0].subtasks.map((item) => item.kind), ['execute', 'review'])
  assert.equal(budgetFor('complex', { subtaskCount: 2 }).maxTotalTokens, 500_000)
})

test('B2 5 个任务的计划放不下第 7 项：返修照做，但复检不得越界', () => {
  const record = makeRecord(4) // 4 个执行 + 1 个复盘 = 5 个；返修后 6 个
  const created = appendRepairTask(record, '复盘发现两个问题')
  assert.ok(created, '应当追加返修任务')
  assert.equal(created.task.kind, 'repair')
  assert.equal(created.recheck, null, '6 项上限下不能硬塞第 7 项')
  assert.equal(record.plan.stages[0].subtasks.length, 6)
  assert.match(record.statuses.find((x) => x.subtaskId === 'T5').error, /满 6 个子任务/)
})

test('B2b 4 个任务的计划：返修 + 独立复检恰好落在 6 项内', () => {
  const record = makeRecord(3) // 3 个执行 + 1 个复盘 = 4 个；返修后 6 个
  const created = appendRepairTask(record, '复盘发现两个问题')
  assert.ok(created, '应当追加返修任务')
  assert.ok(created.recheck, '默认必须追加独立复检')
  assert.equal(created.recheck.task.kind, 'recheck')
  assert.equal(created.recheck.task.readOnly, true)
  assert.deepEqual(created.recheck.task.dependsOn, [created.task.id])
  assert.equal(record.plan.stages[0].subtasks.length, 6)
})

test('B3 显式关闭时保留自证行为（可审计，不再是默认）', () => {
  const record = makeRecord(1)
  const created = appendRepairTask(record, '问题', { recheckWithModel: false })
  assert.ok(created)
  assert.equal(created.recheck, null)
})

test('B4 host 默认开启独立复检，界面有独立复检标识', () => {
  const host = readFileSync(new URL('../src/host.js', import.meta.url), 'utf8')
  assert.match(host, /recheckWithModel: config\.recheckWithModel !== false/)
  const client = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
  assert.ok(client.includes('recheck-verified'))
  assert.ok(client.includes('✓ 返修已独立复检'))
})

test('B5 账本按真实 messages 预留，不能只信引擎偏小的输入估算', async () => {
  const scheduler = new RequestScheduler({ minIntervalMs: 1 })
  const record = {
    plan: { complexity: 'standard' },
    budget: budgetFor('standard'),
    usage: emptyUsage(),
    statuses: [],
  }
  record.usage.billedTokens = 200_000
  record.usage.totalTokens = 200_000
  record.usage.roleBilledTokens = { executor: 200_000 }
  record.usage.roleTokens = { executor: 200_000 }
  scheduler.attach('s', record, 'executor')
  let called = false
  await assert.rejects(async () => {
    for await (const _ of scheduler.stream({
      provider: 'other', model: 'x', sessionId: 's', maxTokens: 8000,
      messages: [{ role: 'user', content: 'x'.repeat(80_000) }],
    }, async function* () { called = true }, { serialized: false, inputTokens: 1000 })) { /* must reject */ }
  }, /Token|预算|交付/)
  assert.equal(called, false, '超限请求绝不能真正发给上游')
})

test('B6 结算后不把预算写成超过上限，但如实保留实际超支', () => {
  const record = { plan: { complexity: 'standard' }, budget: budgetFor('standard', { maxTotalTokens: 10_000 }), usage: emptyUsage() }
  const ledger = new UsageLedger()
  ledger.attach('s', record, 'executor')
  const ticket = ledger.begin({ sessionId: 's', inputTokens: 100, maxTokens: 1000, provider: 'p', model: 'm' })
  ledger.observe(ticket, { inputTokens: 15_000, outputTokens: 5_000, totalTokens: 20_000 })
  ledger.finish(ticket)
  assert.equal(record.usage.billedTokens, 10_000)
  assert.equal(record.usage.overageTokens, 10_000)
  assert.equal(record.usage.budgetExhausted, true)
})

test('B7 截图任务在自动开跑前必须按保守成本暂停，零 Token 消耗', async () => {
  const session = makeSession()
  const agent = makeAgent(session)
  const ctx = makeCtx({ sessions: [session] })
  const catalog = populatedCatalog(OpenRouterCatalog, [capability('vendor/a:free')])
  const runtime = createWorkplanRuntime(ctx, { cwd: '/tmp', autoDispatch: true, catalog, minRequestIntervalMs: 1 })
  const result = await runtime.engine.createPlan(session, agent,
    '返修默认仍是“返修者自证”，\n\n通过修改此插件底层源代码修，且必须确保修改后的此插件完全满足之前用户提出的所有要求！',
    0, { autoDispatch: true })
  assert.equal(result.ok, true)
  assert.equal(result.awaitingChoice, true, '必须停在预算选择，而不是先烧 28 万')
  assert.equal(ctx.activations.length, 0, '暂停时不得派发子代理')
  assert.ok(result.sizeAdvice?.suggestedTokens > 500_000)
})
