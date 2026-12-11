// 10.0 P2 单测：展开判定、JIT 展开、失败回退、决策日志。
import test from 'node:test'
import assert from 'node:assert/strict'

import { createPlan10 } from '../lib10/v10/plan.js'
import { evaluateExpansion, maybeExpand, estimateSerialSteps, estimateStepTokens, estimateFailureProb } from '../lib10/v10/expansion.js'

function triage() {
  return { kind: 'complex', confidence: 0.8, reason: 'test', source: 'rule' }
}

function planWith(overrides = {}) {
  return createPlan10({
    task: '取证任务',
    sessionId: 's',
    cwd: '/tmp',
    packages: [{
      title: '取证并锁定数据口径',
      goal: '只读取证并锁定公开数据来源、日期范围和可用字段',
      inputs: ['https://example.com/a', 'https://example.com/b'],
      deliverable: '只读取证清单（会话内）',
      acceptance: ['标注数据截止日', '列出来源URL、发布日期、抓取日期', '覆盖行情、公告、财务、行业四类'],
      quality: [],
      dependsOn: [],
      readOnly: true,
      workload: 'medium',
      taskKind: 'data',
      axis: 'source',
      expandPolicy: 'auto',
      laneHints: ['行情', '公告', '财务', '行业', '日历'],
      effort: 'heavy',
      effortSource: 'rule',
      ...overrides,
    }],
    triage: triage(),
    budget: { maxTokens: 100_000, reserveTokens: 10_000 },
  })
}

const lanesJson = JSON.stringify({
  lanes: [
    { title: '行情', goal: '抓行情', inputs: ['ctx.md'], deliverable: 'evidence/market.json', acceptance: ['文件存在'], quality: [], dependsOnLanes: [], covers: ['A1'], readOnly: false, workload: 'small', taskKind: 'data', effort: 'light' },
    { title: '公告', goal: '抓公告', inputs: ['ctx.md'], deliverable: 'evidence/ann.json', acceptance: ['文件存在'], quality: [], dependsOnLanes: [], covers: ['A2'], readOnly: false, workload: 'small', taskKind: 'data', effort: 'light' },
    { title: '财务', goal: '抓财务', inputs: ['ctx.md'], deliverable: 'evidence/fin.json', acceptance: ['文件存在'], quality: [], dependsOnLanes: [], covers: ['A3'], readOnly: false, workload: 'small', taskKind: 'data', effort: 'light' },
  ],
  merge: { title: '归并', goal: '合并', deliverable: 'evidence/index.md', acceptance: ['覆盖矩阵无缺口'], quality: [] },
})

test('展开判定：T1 型包值得拆；容量/轴/策略/工作量不对就不拆', () => {
  const plan = planWith()
  const pkg = plan.nodes[0]
  const yes = evaluateExpansion(plan, pkg, 8)
  assert.equal(yes.eligible, true)
  assert.ok(yes.laneCount >= 2)
  assert.ok(yes.decision.estimated.speedup >= 1)

  assert.equal(evaluateExpansion(plan, pkg, 1).eligible, false)

  const noAxis = planWith({ axis: 'none', expandPolicy: 'never' })
  assert.equal(evaluateExpansion(noAxis, noAxis.nodes[0], 8).eligible, false)

  const never = planWith({ expandPolicy: 'never' })
  assert.equal(evaluateExpansion(never, never.nodes[0], 8).eligible, false)

  const small = planWith({ workload: 'small', expandPolicy: 'auto' })
  assert.equal(evaluateExpansion(small, small.nodes[0], 8).eligible, false)
})

test('预估函数：数据/网络型步数与失败率更高，且都有边界', () => {
  const plan = planWith()
  const pkg = plan.nodes[0]
  assert.ok(estimateSerialSteps(pkg) >= 6)
  assert.ok(estimateStepTokens(pkg) > 0)
  assert.ok(estimateFailureProb(pkg) > 0 && estimateFailureProb(pkg) <= 0.6)
  assert.equal(estimateFailureProb(planWith({ taskKind: 'code' }).nodes[0]) < estimateFailureProb(pkg), true)
})

test('JIT 展开：模型合法 → 落图 3 车道 + 归并，决策日志有记录', async () => {
  const plan = planWith()
  const pkg = plan.nodes[0]
  const result = await maybeExpand(plan, pkg, 8, 'ctx.md', async () => ({ ok: true, text: lanesJson }))
  assert.equal(result.expanded, true)
  assert.equal(result.laneIds.length, 3)
  assert.equal(plan.nodes.length, 5)
  assert.equal(pkg.state, 'expanding')
  assert.ok(plan.decisions.some((entry) => entry.action === 'expand'))
})

test('JIT 展开：模型失败 → 按叶子跑，不抛错，决策日志写原因', async () => {
  const plan = planWith()
  const pkg = plan.nodes[0]
  let calls = 0
  const result = await maybeExpand(plan, pkg, 8, 'ctx.md', async () => {
    calls += 1
    return { ok: true, text: '{"lanes":[]}' }
  })
  assert.equal(result.expanded, false)
  assert.equal(calls, 2)
  assert.equal(pkg.state, 'ready')
  assert.ok(plan.decisions.some((entry) => entry.reason.includes('按叶子跑')))
})

test('JIT 展开：判定不划算时不调用模型，省掉这次钱', async () => {
  const plan = planWith({ axis: 'none', expandPolicy: 'never' })
  const pkg = plan.nodes[0]
  let calls = 0
  const result = await maybeExpand(plan, pkg, 8, 'ctx.md', async () => {
    calls += 1
    return { ok: true, text: lanesJson }
  })
  assert.equal(result.expanded, false)
  assert.equal(calls, 0)
  assert.ok(plan.decisions.some((entry) => entry.action === 'skip-expand'))
})

test('JIT 展开：车道依赖成环 → 展开校验失败并回退', async () => {
  const plan = planWith()
  const pkg = plan.nodes[0]
  const cyclic = JSON.stringify({
    lanes: [
      { title: 'A', goal: 'a', inputs: [], deliverable: 'a.json', acceptance: ['存在'], quality: [], dependsOnLanes: [2], readOnly: false, workload: 'small', taskKind: 'data', effort: 'light' },
      { title: 'B', goal: 'b', inputs: [], deliverable: 'b.json', acceptance: ['存在'], quality: [], dependsOnLanes: [1], readOnly: false, workload: 'small', taskKind: 'data', effort: 'light' },
    ],
    merge: { title: 'M', goal: 'm', deliverable: 'm.json', acceptance: ['覆盖'], quality: [] },
  })
  const result = await maybeExpand(plan, pkg, 8, 'ctx.md', async () => ({ ok: true, text: cyclic }))
  assert.equal(result.expanded, false)
  assert.ok(result.reason.includes('展开校验失败') || result.reason.includes('按叶子跑'))
})
