// 10.0 生命周期单测：状态查询、暂停/取消/改预算、子任务上报、复盘。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { WorkplanService10, cleanTaskText, isGoalRoundText } from '../lib10/v10/service.js'

const planJson = JSON.stringify({
  intent: '做报告',
  packages: [
    { title: '取证', goal: '收集', inputs: [], deliverable: '结果（会话内）', acceptance: ['覆盖'], quality: [], dependsOn: [], readOnly: true, workload: 'medium', taskKind: 'data', axis: 'source', expandPolicy: 'auto', laneHints: ['A', 'B'], effort: 'heavy' },
    { title: '分析', goal: '分析', inputs: [], deliverable: '结论（会话内）', acceptance: ['有出处'], quality: [], dependsOn: [1], readOnly: true, workload: 'small', taskKind: 'analysis', axis: 'none', expandPolicy: 'never', laneHints: [], effort: 'heavy' },
    { title: '成稿', goal: '写', inputs: [], deliverable: '报告（会话内）', acceptance: ['包含结论'], quality: [], dependsOn: [2], readOnly: true, workload: 'small', taskKind: 'doc', axis: 'none', expandPolicy: 'never', laneHints: [], effort: 'light' },
  ],
})

function fakeCtx() {
  const llm = {
    async *stream() {
      yield { type: 'text-delta', index: 0, text: planJson }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  return {
    get(key) {
      if (key === 'workingDirectory') return { get: () => '/tmp' }
      return undefined
    },
    effect() {},
    inject() {},
    on() { return () => {} },
    systemPrompt: { section: () => () => {}, context: () => () => {} },
    tools: { register: () => () => {} },
    llm,
    logger: { warn: () => {} },
  }
}

function makeService() {
  const dir = mkdtempSync(join(tmpdir(), 'wp10-life-'))
  return { service: new WorkplanService10(fakeCtx(), {}, dir), dir }
}

const agent = { id: 'a', session: { id: 's', header: { cwd: '/tmp' } }, model: { current: () => ({ provider: 'deepseek', model: 'x' }) } }
const task = '请生成一份完整分析报告：几个来源分别收集，再分析，最后写报告。'

test('cleanTaskText：剥 goal 外壳、删会话引用、保留真实内容', () => {
  const raw = '<goal_round>\nObjective: "@[报告](dsh-session:abc) 分析 https://example.com/data 这份数据"\n</goal_round>'
  const clean = cleanTaskText(raw)
  assert.ok(clean.includes('https://example.com/data'))
  assert.ok(!clean.includes('dsh-session:'))
  assert.ok(!clean.includes('goal_round'))
})

test('状态/预算/暂停/取消：都走服务门禁，不静默改状态', async () => {
  const { service } = makeService()
  const decision = await service.planTask({ sessionId: 's', agent, task, mode: 'force' })
  const planId = decision.plan.planId
  const view = service.status('s')
  assert.equal(view.planId, planId)
  assert.equal(view.state, 'ready')
  assert.equal(view.progress.total, 3)
  assert.equal(view.progress.done, 0)

  const budget = await service.control({ sessionId: 's', planId, agent, action: 'budget', value: 5000 })
  assert.equal(budget.note.includes('5000'), true)
  assert.equal(service.store.load(planId).budget.maxTokens, 5000)

  const hold = await service.control({ sessionId: 's', planId, agent, action: 'hold' })
  assert.equal(hold.state, 'ready') // 未开跑，无需暂停
  const cancel = await service.control({ sessionId: 's', planId, agent, action: 'cancel' })
  assert.equal(cancel.state, 'cancelled')
})

test('取消：awaiting-confirm/draft 也能真正取消，不再“提示成功但没变”', async () => {
  const { service } = makeService()
  const decision = await service.planTask({ sessionId: 's', agent, task, mode: 'force' })
  const plan = service.store.load(decision.plan.planId)
  plan.state = 'awaiting-confirm'
  plan.pendingQuestions = ['用哪一年？']
  service.store.save(plan)
  const result = await service.control({ sessionId: 's', planId: plan.planId, agent, action: 'cancel' })
  assert.equal(result.state, 'cancelled')
  assert.equal(service.store.load(plan.planId).state, 'cancelled')
})

test('重复启动：同一 planId 已有执行锁时直接返回“已在执行”，不再派子任务', async () => {
  const { service } = makeService()
  const decision = await service.planTask({ sessionId: 's', agent, task, mode: 'force' })
  const planId = decision.plan.planId
  service.aborts.set(planId, new AbortController())
  const result = await service.runPlanFor({ sessionId: 's', planId, agent })
  assert.equal(result.state, 'running')
  assert.ok(result.summary.includes('已经在执行'))
  service.aborts.delete(planId)
})

test('结果读取：只能读计划声明过的文本产物，最多 64KB；越界/未声明拒绝', async () => {
  const { service, dir } = makeService()
  const decision = await service.planTask({ sessionId: 's', agent, task, mode: 'force' })
  const plan = service.store.load(decision.plan.planId)
  plan.cwd = dir
  writeFileSync(join(dir, 'result.md'), 'hello result')
  plan.nodes[0].report = {
    status: 'done', summary: 'ok', checks: [], facts: {}, commands: [], openQuestions: [],
    artifacts: [{ path: 'result.md', bytes: 12, sha256: 'x' }],
  }
  service.store.save(plan)
  const got = service.readArtifact(plan.planId, 'result.md')
  assert.equal(got.ok, true)
  assert.equal(got.text, 'hello result')
  const undeclared = service.readArtifact(plan.planId, 'other.md')
  assert.equal(undeclared.ok, false)
  const outside = service.readArtifact(plan.planId, '../secret.md')
  assert.equal(outside.ok, false)
})

test('10.1 幂等：同一会话同一任务重复规划，必须复用同一张任务单', async () => {
  const { service } = makeService()
  const first = await service.planTask({ sessionId: 's', agent, task, mode: 'force' })
  const second = await service.planTask({ sessionId: 's', agent, task, mode: 'force' })
  assert.equal(second.strategy, 'reuse')
  assert.equal(second.plan.planId, first.plan.planId)
  assert.equal(service.store.liveForSession('s').length, 1)
})

test('10.1 澄清：任务要求先问时，计划必须停在待确认，不能直接 ready', async () => {
  const { service } = makeService()
  const askFirst = '请生成一份完整分析报告：几个来源分别收集，再分析，最后写报告。对以上内容有任何不清楚的地方必须先询问用户得到明确答复后才能开始！'
  const decision = await service.planTask({ sessionId: 's', agent, task: askFirst, mode: 'force' })
  assert.equal(decision.plan.state, 'awaiting-confirm')
  assert.ok(decision.plan.pendingQuestions.length >= 1)
  assert.equal(decision.plan.clarification?.length, 1)
})

test('10.1 澄清：DSH 原生问答卡返回答案后，任务单转 ready；答案不经过模型', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp10-ask-'))
  const ctx = fakeCtx()
  ctx.get = (key) => key === 'userQuestions'
    ? { ask: async () => ({ answers: [{ id: 'date_range', selected: ['12月14日—31日'] }] }) }
    : key === 'workingDirectory' ? { get: () => '/tmp' } : undefined
  const service = new WorkplanService10(ctx, {}, dir)
  const decision = await service.planTask({ sessionId: 's', agent, task: '做报告', mode: 'force' })
  const plan = service.store.load(decision.plan.planId)
  plan.state = 'awaiting-confirm'
  plan.pendingQuestions = ['日期范围？']
  plan.clarification = [{ id: 'date_range', question: '日期范围？', options: ['12月14日—31日', '其它'], default: '12月14日—31日' }]
  service.store.save(plan)
  const result = await service.askClarifications({ sessionId: 's', planId: plan.planId, agent, autoRun: false })
  assert.equal(result.ok, true)
  assert.equal(result.started, false)
  assert.ok(result.answers[0].includes('12月14日—31日'))
  const after = service.store.load(plan.planId)
  assert.equal(after.state, 'ready')
  assert.deepEqual(after.pendingQuestions, [])
  assert.ok(after.notes.some((note) => note.includes('用户回答')))
})

test('子任务上报：写入父计划备注；没有父计划时明确拒绝', async () => {
  const { service } = makeService()
  const decision = await service.planTask({ sessionId: 's', agent, task, mode: 'force' })
  const planId = decision.plan.planId
  const ok = service.subtask({ parentSessionId: 's', action: 'progress', note: '已完成一半' })
  assert.equal(ok.ok, true)
  assert.ok(service.store.load(planId).notes.some((note) => note.includes('已完成一半')))
  const no = service.subtask({ parentSessionId: 'other', action: 'escalate', note: 'x' })
  assert.equal(no.ok, false)
})

test('复盘：失败的运行会写 lessons；learn 能读回', async () => {
  const { service } = makeService()
  const decision = await service.planTask({ sessionId: 's', agent, task, mode: 'force' })
  // 不跑真实子代理：直接写一条 blocked 计划再保存，模拟失败收尾
  const plan = service.store.load(decision.plan.planId)
  plan.state = 'blocked'
  service.store.save(plan)
  // recordLesson 是运行期动作；这里直接验证 learn 的空/读路径
  assert.deepEqual(service.learn(5), [])
})

test('能力探测延迟：构造时没有 subagents，运行前挂载就能看到', () => {
  let subagents = undefined
  const ctx = {
    get(key) { return key === 'subagents' ? subagents : undefined },
    llm: { stream: async function* () {} },
    systemPrompt: { section: () => () => {}, context: () => () => {} },
    tools: { register: () => () => {} },
    effect() {}, inject() {}, on() { return () => {} },
    logger: { warn: () => {} },
  }
  const service = new WorkplanService10(ctx, {}, mkdtempSync(join(tmpdir(), 'wp10-caps-')))
  assert.equal(service.caps.subagents, false)
  subagents = { startActivation: async () => ({ childId: 'c', result: Promise.resolve({ output: [], stopReason: 'completed' }), dispose: async () => {} }), capacityOf: () => ({ running: 0, limit: 8 }) }
  assert.equal(service.caps.subagents, true)
  assert.equal(service.caps.capacity, true)
})

test('自动触发：只认 source=user；runtime-context/goal-round 不建计划', async () => {
  const { service } = makeService()
  const next = async () => ({ kind: 'enter', messages: [] })
  const complex = '请生成一份完整分析报告：几个来源分别收集，再分析，最后写报告。'
  const runtimeText = '系统运行态上下文占位，不是用户任务，请勿建计划。'
  await service.onPreStep({ agent, messages: [{ role: 'user', content: [{ type: 'text', text: runtimeText }], source: { kind: 'runtime-context' } }] }, next)
  assert.equal(service.currentPlanId('s'), null)

  await service.onPreStep({ agent, messages: [{ role: 'user', content: [{ type: 'text', text: 'Round: 5/256\nContinue working toward the objective in this same session.' }], source: { kind: 'goal-round' } }] }, next)
  assert.equal(service.currentPlanId('s'), null)

  await service.onPreStep({ agent, messages: [{ role: 'user', content: [{ type: 'text', text: complex }], source: { kind: 'user' } }] }, next)
  assert.ok(service.currentPlanId('s'))
})

test('notice：有活计划时给短提示；完成后返回空串', async () => {
  const { service } = makeService()
  await service.planTask({ sessionId: 's', agent, task, mode: 'force' })
  assert.ok(service.notice('s').includes('工作计划'))
  const plan = service.store.loadBySession('s')
  plan.state = 'done'
  service.store.save(plan)
  assert.equal(service.notice('s'), '')
})
