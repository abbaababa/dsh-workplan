// 10.1 端到端：自动触发 → 问关键问题 → 用户答完 → 自动开跑，不需要第二次工具调用。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { WorkplanService10 } from '../lib/v10/service.js'
import { createPlanTool, createRunTool } from '../lib/v10/tools.js'

const planJson = JSON.stringify({
  intent: '生成三七互娱走势报告',
  assumptions: ['日期按交易日计算'],
  questions: [
    { id: 'date_range', question: '日期范围按 12月14日—31日可以吗？', options: ['可以', '其它'], default: '可以' },
    { id: 'format', question: '输出格式？', options: ['HTML', 'Markdown'], default: 'HTML' },
  ],
  packages: [
    { title: '取数', goal: '收集行情与公告', inputs: [], deliverable: 'data/raw.json', acceptance: ['文件存在且非空'], quality: [], dependsOn: [], readOnly: false, workload: 'medium', taskKind: 'data', axis: 'source', expandPolicy: 'never', laneHints: [], effort: 'heavy' },
    { title: '分析', goal: '做情景与概率分析', inputs: ['data/'], deliverable: 'analysis.md', acceptance: ['包含三情景'], quality: [], dependsOn: [1], readOnly: false, workload: 'medium', taskKind: 'analysis', axis: 'none', expandPolicy: 'never', laneHints: [], effort: 'heavy' },
    { title: '成稿', goal: '生成 iPhone 报告', inputs: ['analysis.md'], deliverable: 'report.html', acceptance: ['文件存在且非空'], quality: [], dependsOn: [2], readOnly: false, workload: 'small', taskKind: 'doc', axis: 'none', expandPolicy: 'never', laneHints: [], effort: 'light' },
  ],
})

function ctx() {
  const answers = { answers: [
    { id: 'date_range', selected: ['可以'] },
    { id: 'format', selected: ['HTML'] },
  ] }
  return {
    llm: { async *stream() { yield { type: 'text-delta', index: 0, text: planJson }; yield { type: 'finish', reason: { kind: 'stop' } } } },
    get(key) {
      if (key === 'userQuestions') return { ask: async () => answers }
      if (key === 'workingDirectory') return { get: () => '/tmp' }
      return undefined
    },
    effect() {}, inject() {}, on() { return () => {} },
    systemPrompt: { section: () => () => {}, context: () => () => {} },
    tools: { register: () => () => {} },
    logger: { warn() {} },
  }
}

test('10.1 自动触发：问完关键问题、答完立即自动开跑，计划不会停在 awaiting', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp101-auto-'))
  const service = new WorkplanService10(ctx(), {}, dir)
  const agent = { id: 'a', session: { id: 's', header: { cwd: '/tmp' } }, model: { current: () => ({ provider: 'deepseek', model: 'x' }) } }
  const task = '请生成三七互娱完整分析报告：几个来源分别收集，再分析，最后写报告。对以上内容有任何不清楚的地方必须先询问用户得到明确答复后才能开始！'
  const next = async () => ({ kind: 'enter', messages: [] })
  await service.onPreStep({
    agent,
    messages: [{ role: 'user', content: [{ type: 'text', text: task }], source: { kind: 'user' } }],
    modelSelection: { provider: 'deepseek', model: 'x' },
  }, next)
  const before = service.store.loadBySession('s')
  assert.ok(before, '必须建出任务单')
  assert.equal(before.state, 'awaiting-confirm', '有阻塞问题时必须先停下来')
  assert.ok(before.pendingQuestions.length > 0, '必须留下待回答问题')
  // 主 Agent 调 run：工具执行期弹原生问答卡，答案回来才自动开跑
  const run = createRunTool(service)
  const result = await run.execute({}, { agent })
  assert.equal(result.started, true)
  const plan = service.store.loadBySession('s')
  assert.deepEqual(plan.pendingQuestions, [], '答案收齐后不能再停在待确认')
  assert.ok(plan.notes.some((note) => note.startsWith('用户回答：')), '答案必须写进任务单')
  assert.notEqual(plan.state, 'awaiting-confirm', '答完后必须自动推进')
  assert.notEqual(plan.state, 'cancelled', '不能因为回答而取消')
})


test('10.1 工具路径：dsh_workplan_plan 自己问、自己收答案、自己开跑', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp101-tool-'))
  const service = new WorkplanService10(ctx(), {}, dir)
  const agent = { id: 'a', session: { id: 's', header: { cwd: '/tmp' } }, model: { current: () => ({ provider: 'deepseek', model: 'x' }) } }
  const tool = createPlanTool(service)
  const result = await tool.execute({ task: '请生成三七互娱完整分析报告：几个来源分别收集，再分析，最后写报告。对以上内容有任何不清楚的地方必须先询问用户得到明确答复后才能开始！', mode: 'force' }, { agent })
  assert.equal(result.ok, true)
  assert.equal(result.started, true)
  assert.equal(result.state !== 'awaiting-confirm', true)
  const plan = service.store.loadBySession('s')
  assert.ok(plan.notes.some((note) => note.includes('用户回答')))
  assert.deepEqual(plan.pendingQuestions, [])
})


test('10.1 真问答：问答卡返回空答案时，必须继续等，不能用 default 自动开跑', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp101-empty-'))
  const c = ctx(); c.get = (key) => key === 'userQuestions' ? { ask: async () => ({ answers: [] }) } : key === 'workingDirectory' ? { get: () => '/tmp' } : undefined
  const service = new WorkplanService10(c, {}, dir)
  const agent = { id: 'a', session: { id: 's', header: { cwd: '/tmp' } }, model: { current: () => ({ provider: 'deepseek', model: 'x' }) } }
  const decision = await service.planTask({ sessionId: 's', agent, task: '做报告', mode: 'force' })
  const plan = service.store.load(decision.plan.planId)
  plan.state = 'awaiting-confirm'; plan.pendingQuestions = ['日期范围？']; plan.clarification = [{ id: 'd', question: '日期范围？', options: ['A', 'B'], default: 'A' }]; service.store.save(plan)
  const result = await service.askClarifications({ sessionId: 's', planId: plan.planId, agent, autoRun: true })
  assert.equal(result.ok, false)
  assert.equal(result.started, false)
  const after = service.store.load(plan.planId)
  assert.equal(after.state, 'awaiting-confirm')
  assert.deepEqual(after.pendingQuestions, ['日期范围？'])
  assert.ok(!after.notes.some((note) => note.startsWith('用户回答：')))
})


test('10.1 回答落实：用户答 2026 后，必须用答案重建计划，旧 2025 产物被替换', async () => {
  const yearPlan = (year) => JSON.stringify({
    intent: `生成 ${year} 年报告`, assumptions: [`年份 ${year}`],
    questions: year === '2025' ? [{ id: 'year', question: '年份？', options: ['2025', '2026'], default: '2025' }] : [],
    packages: [
      { title: '取数', goal: '取行情', inputs: [], deliverable: 'data/raw.json', acceptance: ['文件存在且非空'], quality: [], dependsOn: [], readOnly: false, workload: 'small', taskKind: 'data', axis: 'source', expandPolicy: 'never', laneHints: [], effort: 'light' },
      { title: '分析', goal: '写分析', inputs: ['data/raw.json'], deliverable: 'analysis.md', acceptance: ['文件存在且非空'], quality: [], dependsOn: [1], readOnly: false, workload: 'small', taskKind: 'analysis', axis: 'none', expandPolicy: 'never', laneHints: [], effort: 'light' },
      { title: '成稿', goal: '写报告', inputs: ['analysis.md'], deliverable: `report/002555_${year}.html`, acceptance: ['文件存在且非空'], quality: [], dependsOn: [2], readOnly: false, workload: 'small', taskKind: 'doc', axis: 'none', expandPolicy: 'never', laneHints: [], effort: 'light' },
    ],
  })
  let calls = 0
  const c = ctx()
  c.llm = { async *stream() { calls += 1; yield { type: 'text-delta', index: 0, text: yearPlan(calls === 1 ? '2025' : '2026') }; yield { type: 'finish', reason: { kind: 'stop' } } } }
  c.get = (key) => key === 'userQuestions'
    ? { ask: async () => ({ answers: [{ id: 'year', selected: ['2026'] }] }) }
    : key === 'workingDirectory' ? { get: () => '/tmp' } : undefined
  const dir = mkdtempSync(join(tmpdir(), 'wp101-year-'))
  const service = new WorkplanService10(c, {}, dir)
  const agent = { id: 'a', session: { id: 's', header: { cwd: '/tmp' } }, model: { current: () => ({ provider: 'deepseek', model: 'x' }) } }
  const decision = await service.planTask({ sessionId: 's', agent, task: '做一份报告，年份不清楚必须先问我，得到答复后再开始！', mode: 'force' })
  const before = service.store.load(decision.plan.planId)
  assert.equal(before.state, 'awaiting-confirm')
  assert.ok(before.nodes.some((node) => node.deliverable.includes('2025')))
  const result = await service.askClarifications({ sessionId: 's', planId: before.planId, agent, autoRun: false })
  assert.equal(result.ok, true)
  const after = service.store.load(before.planId)
  assert.equal(after.state, 'ready')
  assert.ok(after.task.includes('2026'), '回答必须写进任务')
  assert.ok(after.nodes.some((node) => node.deliverable.includes('2026')), '计划必须按 2026 重建')
  assert.ok(!after.nodes.some((node) => node.deliverable.includes('2025')), '旧 2025 产物必须消失')
  assert.ok(after.notes.some((note) => note.includes('已按用户回答重建计划')))
})


test('10.1 执行中决策：卡住后走 control decide，只改卡住节点并从该节点继续', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp101-decide-'))
  const c = ctx()
  let calls = 0
  c.llm = { async *stream() { calls += 1; yield { type: 'text-delta', index: 0, text: planJson }; yield { type: 'finish', reason: { kind: 'stop' } } } }
  c.get = (key) => key === 'userQuestions'
    ? { ask: async (request) => ({ answers: request.questions.map((q) => ({ id: q.id, selected: ['决定A'] })) }) }
    : key === 'workingDirectory' ? { get: () => '/tmp' } : undefined
  const service = new WorkplanService10(c, {}, dir)
  const agent = { id: 'a', session: { id: 's', header: { cwd: '/tmp' } }, model: { current: () => ({ provider: 'deepseek', model: 'x' }) } }
  const decision = await service.planTask({ sessionId: 's', agent, task: '做报告', mode: 'force' })
  const plan = service.store.load(decision.plan.planId)
  plan.state = 'blocked'
  plan.nodes[0].state = 'blocked'
  const beforeDeliverables = plan.nodes.map((node) => node.deliverable)
  service.store.save(plan)
  const result = await service.askDecision({ sessionId: 's', planId: plan.planId, agent, question: '未来日期怎么处理？', options: ['预测', '等真实数据'], autoRun: false })
  assert.equal(result.ok, true)
  const after = service.store.load(plan.planId)
  assert.equal(after.state, 'ready')
  assert.ok(after.answers?.some((item) => item.answer === '决定A'), '决策答案必须写进计划')
  assert.ok(after.nodes[0].goal.includes('【用户决策（必须照做，不要重新问）】'), '决策必须写进卡住节点')
  assert.deepEqual(after.nodes.map((node) => node.deliverable), beforeDeliverables, '只改卡住节点，不能重建整张计划')
})


test('10.1 预检合并：未来日期问题必须和模型问题一起进第一批，不留下二次追问', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp101-preflight-'))
  const service = new WorkplanService10(ctx(), {}, dir)
  const agent = { id: 'a', session: { id: 's', header: { cwd: '/tmp' } }, model: { current: () => ({ provider: 'deepseek', model: 'x' }) } }
  const decision = await service.planTask({
    sessionId: 's', agent, mode: 'force',
    task: '请帮我做一份三七互娱从 2026 年 12 月 14 日到 12 月 31 日的每日走势分析报告，做成 iPhone HTML。',
  })
  const plan = service.store.load(decision.plan.planId)
  assert.equal(plan.state, 'awaiting-confirm')
  assert.ok(plan.pendingQuestions.some((q) => q.includes('还没到')), '未来日期必须在第一批问题里，且用小白听得懂的话')
  assert.ok(plan.pendingQuestions.some((q) => q.includes('每天想看到多细')), '预测细度也必须在第一批问题里')
  assert.ok(plan.pendingQuestions.length <= 5, '一次最多 5 问')
})


test('10.1 重拆复用：同一任务的已完成节点不应在新计划里重跑', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp101-replan-'))
  const service = new WorkplanService10(ctx(), {}, dir)
  const agent = { id: 'a', session: { id: 's', header: { cwd: '/tmp' } }, model: { current: () => ({ provider: 'deepseek', model: 'x' }) } }
  const decision = await service.planTask({ sessionId: 's', agent, task: '做报告', mode: 'force' })
  const old = service.store.load(decision.plan.planId)
  const first = old.nodes[0]
  first.state = 'done'
  first.report = { status: 'done', summary: '已完成，不要重跑', checks: [], artifacts: [], commands: [], openQuestions: [], question: null, options: [] }
  first.verify = { passed: true, checks: [], gaps: [], evidenceOk: true }
  old.state = 'done'
  service.store.save(old)
  const result = await service.control({ sessionId: 's', agent, action: 'replan' })
  assert.ok(result.newPlanId)
  const fresh = service.store.load(result.newPlanId)
  assert.equal(fresh.nodes[0].state, 'done')
  assert.ok(fresh.notes.some((note) => note.includes('复用已完成节点')))
})

test('10.1 卡住恢复：blocked 计划不再永久锁死会话，能再建新计划', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp101-blocked-'))
  const service = new WorkplanService10(ctx(), {}, dir)
  const agent = { id: 'a', session: { id: 's', header: { cwd: '/tmp' } }, model: { current: () => ({ provider: 'deepseek', model: 'x' }) } }
  const next = async () => ({ kind: 'enter', messages: [] })
  // 先造一张卡住的计划
  const decision = await service.planTask({ sessionId: 's', agent, task: '旧任务', mode: 'force' })
  const blocked = service.store.load(decision.plan.planId)
  blocked.state = 'blocked'
  blocked.nodes[0].state = 'blocked'
  service.store.save(blocked)
  // 用户再发一个新任务：不能只被当成“补充”吞掉，必须能建出新计划
  await service.onPreStep({
    agent,
    messages: [{ role: 'user', content: [{ type: 'text', text: '请生成一份全新的分析报告：先收集数据，再分析，最后成稿。' }], source: { kind: 'user' } }],
    modelSelection: { provider: 'deepseek', model: 'x' },
  }, next)
  const live = service.store.liveForSession('s')
  assert.ok(live.length >= 2, '卡住的旧计划不应阻止新计划建立')
  assert.ok(live.some((plan) => plan.task.includes('全新的分析报告')), '新任务必须成为独立计划')
})
