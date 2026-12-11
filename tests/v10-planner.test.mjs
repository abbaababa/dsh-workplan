// 10.0 P2 单测：规划 JSON 解析、JIT 车道展开、计划/车道失败回退。
import test from 'node:test'
import assert from 'node:assert/strict'

import { extractJson, parsePlanPayload, parseLanePayload, planWithModel, expandWithModel, plannerPrompt, preflightQuestions } from '../lib10/v10/planner.js'
import { createPlan10 } from '../lib10/v10/plan.js'

function triage() {
  return { kind: 'complex', confidence: 0.8, reason: 'test', source: 'rule' }
}

function basePlan() {
  return createPlan10({
    task: '为某产品做一份调研报告',
    sessionId: 's',
    cwd: '/tmp',
    packages: [{
      title: '取证',
      goal: '收集资料',
      inputs: [],
      deliverable: 'evidence/',
      acceptance: ['覆盖来源A', '覆盖来源B'],
      quality: [],
      dependsOn: [],
      readOnly: true,
      workload: 'medium',
      taskKind: 'data',
      axis: 'source',
      expandPolicy: 'auto',
      laneHints: ['来源A', '来源B'],
      effort: 'heavy',
      effortSource: 'rule',
    }],
    triage: triage(),
  })
}

const validPlan = JSON.stringify({
  intent: '做调研报告',
  packages: [
    {
      title: '取证', goal: '收集资料', inputs: [], deliverable: 'evidence/', acceptance: ['来源A内容存在'],
      quality: [], dependsOn: [], readOnly: false, workload: 'medium', taskKind: 'data',
      axis: 'source', expandPolicy: 'auto', laneHints: ['来源A', '来源B'],
      effort: 'heavy', effortHint: { tier: 'heavy', confidence: 0.8 },
    },
    {
      title: '分析', goal: '分析资料', inputs: ['evidence/'], deliverable: 'analysis.md', acceptance: ['文件存在且非空'],
      quality: [], dependsOn: [1], readOnly: false, workload: 'medium', taskKind: 'analysis',
      axis: 'none', expandPolicy: 'never', laneHints: [], effort: 'heavy',
    },
    {
      title: '成稿', goal: '写报告', inputs: ['analysis.md'], deliverable: 'report.md', acceptance: ['包含结论'],
      quality: [], dependsOn: [2], readOnly: false, workload: 'small', taskKind: 'doc',
      axis: 'none', expandPolicy: 'never', laneHints: [], effort: 'light',
    },
  ],
})

const validLanes = JSON.stringify({
  lanes: [
    {
      title: '来源A', goal: '抓来源A', inputs: ['ctx.md'], deliverable: 'evidence/a.json',
      acceptance: ['文件存在且非空'], quality: [], dependsOnLanes: [], covers: ['A1'],
      readOnly: false, workload: 'small', taskKind: 'data', effort: 'light',
    },
    {
      title: '来源B', goal: '抓来源B', inputs: ['ctx.md'], deliverable: 'evidence/b.json',
      acceptance: ['文件存在且非空'], quality: [], dependsOnLanes: [], covers: ['A2'],
      readOnly: false, workload: 'small', taskKind: 'data', effort: 'light',
    },
  ],
  merge: {
    title: '归并', goal: '合并', deliverable: 'evidence/index.md',
    acceptance: ['覆盖矩阵无缺口'], quality: [],
  },
})

test('JSON 提取：围栏/前后说明/嵌套字符串都能取到最后一个完整对象', () => {
  assert.equal(extractJson('说明\n```json\n{"a":1}\n```\n结束'), '{"a":1}')
  assert.equal(extractJson('引用 [1] 之后 {"a":"含 } 括号","b":{"c":[1,2]}}'), '{"a":"含 } 括号","b":{"c":[1,2]}}')
  assert.equal(extractJson('没有 JSON'), null)
})

test('计划解析：合法 3 包，字段/依赖/轴正确', () => {
  const parsed = parsePlanPayload(validPlan)
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return
  assert.equal(parsed.value.packages.length, 3)
  assert.equal(parsed.value.packages[0].axis, 'source')
  assert.equal(parsed.value.packages[0].expandPolicy, 'auto')
  assert.deepEqual(parsed.value.packages[1].dependsOn, [1])
  assert.equal(parsed.value.packages[0].effortHint.tier, 'heavy')
})

test('计划解析：模型可以在同一次规划里产出假设和最多 5 个阻塞问题', () => {
  const raw = JSON.parse(validPlan)
  raw.assumptions = ['日期按交易日计算']
  raw.questions = [
    { id: 'date_range', question: '日期范围？', options: ['12月14日—31日', '其它'], default: '12月14日—31日' },
    { id: 'format', question: '输出格式？', options: ['HTML', 'Markdown'], default: 'HTML' },
    { id: 'scope', question: '范围？', options: ['全部', '只核心'], default: '全部' },
    { id: 'extra', question: '第四个保留', options: ['a'], default: 'a' },
    { id: 'fifth', question: '第五个保留', options: ['a'], default: 'a' },
    { id: 'overflow', question: '第六个应被截掉', options: ['a'], default: 'a' },
    { id: 'overflow2', question: '第七个也应被截掉', options: ['a'], default: 'a' },
  ]
  const parsed = parsePlanPayload(JSON.stringify(raw))
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return
  assert.deepEqual(parsed.value.assumptions, ['日期按交易日计算'])
  assert.equal(parsed.value.questions.length, 5)
  assert.equal(parsed.value.questions[0].default, '12月14日—31日')
  assert.equal(parsed.value.questions[4].question, '第五个保留')
})

test('执行前预检：未来日期必须在第一批问题里问处理方式，不能等 P1 才发现', () => {
  const now = Date.UTC(2026, 11, 11, 12, 0, 0)
  const questions = preflightQuestions('请做 2026年12月14日到12月31日的每日走势分析报告', now)
  assert.equal(questions.length, 2)
  assert.ok(questions[0].question.includes('尚未发生'))
  assert.ok(questions[0].options.includes('按“预测”做'))
  assert.equal(questions[1].id, 'preflight_forecast_depth')
  const past = preflightQuestions('请分析 2026年11月14日到11月30日的走势', now)
  assert.deepEqual(past, [])
  const forecast = preflightQuestions('请预测 2026年12月14日到12月31日的走势', now)
  assert.equal(forecast.length, 1)
  assert.equal(forecast[0].id, 'preflight_forecast_depth')
})

test('计划解析：数量/缺字段/前向依赖/只读文件产物都被拒绝', () => {
  assert.equal(parsePlanPayload('{"intent":"x","packages":[]}').ok, false)
  const two = JSON.parse(validPlan); two.packages = two.packages.slice(0, 2)
  assert.equal(parsePlanPayload(JSON.stringify(two)).ok, false)
  const noGoal = JSON.parse(validPlan); delete noGoal.packages[0].goal
  assert.equal(parsePlanPayload(JSON.stringify(noGoal)).ok, false)
  const forward = JSON.parse(validPlan); forward.packages[0].dependsOn = [2]
  assert.equal(parsePlanPayload(JSON.stringify(forward)).ok, false)
  const readonlyFile = JSON.parse(validPlan)
  readonlyFile.packages[0].deliverable = 'a.md'
  readonlyFile.packages[0].readOnly = true
  assert.equal(parsePlanPayload(JSON.stringify(readonlyFile)).ok, false)
})

test('计划解析：非法 axis 回退 none，expandPolicy 跟着回退 never；非法 effortHint 丢弃', () => {
  const raw = JSON.parse(validPlan)
  raw.packages[0].axis = '乱写'
  raw.packages[0].expandPolicy = 'always'
  raw.packages[0].effortHint = { tier: '乱写', confidence: 0.9 }
  const parsed = parsePlanPayload(JSON.stringify(raw))
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return
  assert.equal(parsed.value.packages[0].axis, 'none')
  assert.equal(parsed.value.packages[0].expandPolicy, 'never')
  assert.equal(parsed.value.packages[0].effortHint, undefined)
})

test('planWithModel：第一次非法、第二次合法 → 成功；都非法 → 失败', async () => {
  let calls = 0
  const call = async () => {
    calls += 1
    if (calls === 1) return { ok: true, text: '{"bad":1}' }
    return { ok: true, text: validPlan }
  }
  const good = await planWithModel('任务', call)
  assert.equal(good.ok, true)
  assert.equal(calls, 2)

  let badCalls = 0
  const bad = await planWithModel('任务', async () => {
    badCalls += 1
    return { ok: true, text: '{"bad":1}' }
  })
  assert.equal(bad.ok, false)
  assert.equal(badCalls, 2)
  assert.ok(plannerPrompt('任务').includes('工作包'))
})

test('车道解析：2 条合法车道 + merge；重复产物被拒绝', () => {
  const plan = basePlan()
  const parsed = parseLanePayload(validLanes, plan.nodes[0])
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return
  assert.equal(parsed.value.lanes.length, 2)
  assert.deepEqual(parsed.value.lanes[0].covers, ['A1'])
  assert.equal(parsed.value.merge.deliverable, 'evidence/index.md')

  const duplicate = JSON.parse(validLanes)
  duplicate.lanes[1].deliverable = duplicate.lanes[0].deliverable
  assert.equal(parseLanePayload(JSON.stringify(duplicate), plan.nodes[0]).ok, false)
})

test('expandWithModel：合法返回；两次非法返回失败', async () => {
  const plan = basePlan()
  const good = await expandWithModel(plan.nodes[0], 'ctx.md', async () => ({ ok: true, text: validLanes }))
  assert.equal(good.ok, true)
  assert.equal(good.payload.lanes.length, 2)

  const bad = await expandWithModel(plan.nodes[0], 'ctx.md', async () => ({ ok: true, text: '{"lanes":[]}' }))
  assert.equal(bad.ok, false)
})
