// 10.0 P1 核心单测：图、状态机、账本、扇出判定、展开。
import test from 'node:test'
import assert from 'node:assert/strict'

import { createPlan10, expandPackage, refreshReady, setNodeState, setPlanState, markWaitingDownstream, canFinalizePlan, resetForRetry } from '../lib10/v10/plan.js'
import { validateGraph, topologicalOrder, readyNodes, criticalPath, validateExpansion, lanesOf, mergeOf } from '../lib10/v10/graph.js'
import { estimateNodeTokens, Ledger10 } from '../lib10/v10/ledger.js'
import { decideFanout } from '../lib10/v10/fanout.js'
import { newPlanId, packageId, laneId, mergeId } from '../lib10/v10/ids.js'
import { deliverableGaps } from '../lib10/v10/verify.js'
import { runPlan10 } from '../lib10/v10/scheduler.js'

function triage() {
  return { kind: 'complex', confidence: 0.8, reason: 'test', source: 'rule' }
}

function pkg(overrides = {}) {
  return {
    title: '取证',
    goal: '取证并锁定口径',
    inputs: [],
    deliverable: 'evidence/',
    acceptance: ['产物存在且非空'],
    quality: ['可追溯'],
    dependsOn: [],
    readOnly: true,
    workload: 'medium',
    taskKind: 'data',
    axis: 'source',
    expandPolicy: 'auto',
    laneHints: ['行情', '公告', '财务'],
    effort: 'heavy',
    effortSource: 'rule',
    ...overrides,
  }
}

function newPlan(packages = [pkg()]) {
  return createPlan10({
    task: '测试任务',
    sessionId: 'session-test',
    cwd: '/tmp',
    packages,
    triage: triage(),
    budget: { maxTokens: 100_000, reserveTokens: 10_000 },
  })
}

function lane(overrides = {}) {
  return {
    title: '行情',
    goal: '抓行情',
    inputs: ['a'],
    deliverable: 'evidence/market.json',
    acceptance: ['文件存在且非空'],
    quality: [],
    dependsOnLanes: [],
    readOnly: false,
    workload: 'small',
    taskKind: 'data',
    effort: 'light',
    ...overrides,
  }
}

function merge(overrides = {}) {
  return {
    title: '归并',
    goal: '合并',
    deliverable: 'evidence/index.md',
    acceptance: ['覆盖矩阵无缺口'],
    quality: [],
    ...overrides,
  }
}

test('ID：计划号可读、节点号稳定', () => {
  assert.match(newPlanId(0), /^wp-0-[0-9a-f]{4}$/)
  assert.equal(packageId(1), 'P1')
  assert.equal(laneId(2, 3), 'L2.3')
  assert.equal(mergeId(2), 'M2')
})

test('图：合法计划拓扑序稳定，依赖顺序正确', () => {
  const plan = newPlan([
    pkg({ title: '一', deliverable: 'a', dependsOn: [] }),
    pkg({ title: '二', deliverable: 'b', dependsOn: [1] }),
    pkg({ title: '三', deliverable: 'c', dependsOn: [2] }),
  ])
  assert.deepEqual(validateGraph(plan.nodes), [])
  const order = topologicalOrder(plan.nodes)
  assert.equal(order[0], 'P1')
  assert.ok(order.indexOf('P2') < order.indexOf('P3'))
})

test('图：环、未知依赖、自依赖都被拦住', () => {
  const plan = newPlan([
    pkg({ title: '一', deliverable: 'a' }),
    pkg({ title: '二', deliverable: 'b' }),
    pkg({ title: '三', deliverable: 'c' }),
  ])
  plan.nodes[0].dependsOn = ['P3']
  plan.nodes[2].dependsOn = ['P1']
  const problems = validateGraph(plan.nodes)
  assert.equal(problems[0].code, 'CYCLE')

  const second = newPlan([pkg({ deliverable: 'a' })])
  second.nodes[0].dependsOn = ['P9']
  assert.equal(validateGraph(second.nodes)[0].code, 'UNKNOWN_DEPENDENCY')

  const third = newPlan([pkg({ deliverable: 'a' })])
  third.nodes[0].dependsOn = ['P1']
  assert.equal(validateGraph(third.nodes)[0].code, 'SELF_DEPENDENCY')
})

test('图：就绪集合只认 done 前置', () => {
  const plan = newPlan([
    pkg({ title: '一', deliverable: 'a' }),
    pkg({ title: '二', deliverable: 'b', dependsOn: [1] }),
  ])
  refreshReady(plan)
  assert.deepEqual(readyNodes(plan.nodes).map((node) => node.id), ['P1'])
  plan.nodes[0].state = 'done'
  refreshReady(plan)
  assert.deepEqual(readyNodes(plan.nodes).map((node) => node.id), ['P2'])
})

test('图：关键路径按估算加权', () => {
  const plan = newPlan([
    pkg({ title: '一', deliverable: 'a' }),
    pkg({ title: '二', deliverable: 'b', dependsOn: [1] }),
    pkg({ title: '三', deliverable: 'c', dependsOn: [1] }),
  ])
  plan.nodes[0].budget.estimated = 100
  plan.nodes[1].budget.estimated = 200
  plan.nodes[2].budget.estimated = 300
  assert.deepEqual(criticalPath(plan.nodes), ['P1', 'P3'])
})

test('状态机：非法迁移不改状态', () => {
  const plan = newPlan()
  assert.equal(setPlanState(plan, 'done'), false)
  assert.equal(plan.state, 'ready')
  assert.equal(setPlanState(plan, 'running'), true)
  assert.equal(setPlanState(plan, 'ready'), false)

  const node = plan.nodes[0]
  assert.equal(setNodeState(node, 'done'), false)
  assert.equal(node.state, 'ready')
  assert.equal(setNodeState(node, 'running'), true)
  assert.equal(setNodeState(node, 'done'), false)
})

test('展开：3 条车道 + 1 个归并，父子关系/依赖/产物正确', () => {
  const plan = newPlan()
  const result = expandPackage(plan, 'P1', [
    lane({ title: '行情', deliverable: 'evidence/market.json' }),
    lane({ title: '公告', deliverable: 'evidence/ann.json' }),
    lane({ title: '财务', deliverable: 'evidence/fin.json' }),
  ], merge())

  assert.equal(result.lanes.length, 3)
  assert.equal(result.merge.id, 'M1')
  assert.equal(plan.nodes.length, 5)
  assert.deepEqual(validateGraph(plan.nodes), [])
  assert.deepEqual(validateExpansion(plan.nodes, 'P1'), [])
  assert.equal(plan.nodes.find((node) => node.id === 'P1').state, 'expanding')
  assert.deepEqual(lanesOf(plan.nodes, 'P1').map((node) => node.id), ['L1.1', 'L1.2', 'L1.3'])
  assert.equal(mergeOf(plan.nodes, 'P1').dependsOn.length, 3)
  assert.deepEqual(plan.nodes.find((node) => node.id === 'M1').acceptance.map((item) => item.id), ['A1'])
})

test('展开：产物冲突/数量不对/重复展开都被拒绝', () => {
  const plan = newPlan()
  assert.throws(() => expandPackage(plan, 'P1', [
    lane({ deliverable: 'same.json' }),
    lane({ deliverable: 'same.json' }),
  ], merge()), /产物冲突/)

  const plan2 = newPlan()
  assert.throws(() => expandPackage(plan2, 'P1', [lane()], merge()), /2-6/)

  const plan3 = newPlan()
  expandPackage(plan3, 'P1', [lane({ deliverable: 'a' }), lane({ deliverable: 'b' })], merge())
  assert.throws(() => expandPackage(plan3, 'P1', [lane({ deliverable: 'c' }), lane({ deliverable: 'd' })], merge()), /已经展开/)
})

test('展开：merge 少依赖一条车道会被校验拦住', () => {
  const plan = newPlan()
  expandPackage(plan, 'P1', [
    lane({ deliverable: 'a' }),
    lane({ deliverable: 'b' }),
    lane({ deliverable: 'c' }),
  ], merge())
  const mergeNode = mergeOf(plan.nodes, 'P1')
  mergeNode.dependsOn = mergeNode.dependsOn.slice(1)
  assert.ok(validateExpansion(plan.nodes, 'P1').some((item) => item.includes('没有依赖')))
})

test('账本：预留/结算/预算不足，账目不乱', () => {
  const plan = newPlan()
  const node = plan.nodes[0]
  node.budget.maxTokens = 5_000
  const ledger = new Ledger10(plan)
  assert.equal(ledger.canAfford(3_000, node), true)
  assert.equal(ledger.reserve(3_000, node), true)
  assert.equal(node.budget.reserved, 3_000)
  // 节点预算软上限：节点快用完但计划池还有额度时允许继续，避免单节点卡死整张计划
  assert.equal(ledger.canAfford(3_000, node), true)
  assert.equal(ledger.canAfford(plan.budget.maxTokens + 1, node), false)
  ledger.settle(3_000, { requests: 1, inputTokens: 1_000, outputTokens: 500, estimatedTokens: 500 }, node)
  assert.equal(node.budget.reserved, 0)
  assert.equal(node.budget.used, 2_000)
  assert.equal(plan.usage.requests, 1)
  assert.equal(plan.usage.inputTokens, 1_000)
  assert.equal(ledger.used(), 2_000)
  assert.equal(ledger.remaining() > 0, true)
})

test('账本：估算有上下限，长任务不再一律 8k', () => {
  const plan = newPlan()
  const node = plan.nodes[0]
  node.acceptance = Array.from({ length: 30 }, (_, index) => ({ id: `A${index + 1}`, text: 'x'.repeat(20) }))
  node.inputs = Array.from({ length: 20 }, () => 'y'.repeat(50))
  const estimate = estimateNodeTokens(node)
  assert.ok(estimate >= 800)
  assert.ok(estimate <= 20_000)
})

test('扇出：长链路 + 高失败率值得拆', () => {
  const decision = decideFanout({
    laneCount: 5,
    serialSteps: 80,
    stepTokens: 1_000,
    fixedOverhead: 2_000,
    mergeCost: 2_000,
    capacity: 8,
    failureProb: 0.1,
    packageBudget: 100_000,
    coverageGain: 0.2,
  })
  assert.equal(decision.expand, true)
  assert.equal(decision.laneCount, 5)
  assert.ok(decision.estimated.speedup > 1.5)
})

test('扇出：单车道/无并发/预算不够/收益太低都不拆', () => {
  const base = {
    laneCount: 5,
    serialSteps: 80,
    stepTokens: 1_000,
    fixedOverhead: 2_000,
    mergeCost: 2_000,
    capacity: 8,
    failureProb: 0.1,
    packageBudget: 100_000,
  }
  assert.equal(decideFanout({ ...base, laneCount: 1 }).expand, false)
  assert.equal(decideFanout({ ...base, capacity: 1 }).expand, false)
  assert.equal(decideFanout({ ...base, packageBudget: 1_000 }).expand, false)
  assert.equal(decideFanout({ ...base, laneCount: 2, serialSteps: 2, stepTokens: 10, failureProb: 0 }).expand, false)
  assert.equal(decideFanout({ ...base, laneCount: 2, serialSteps: 2, stepTokens: 10, failureProb: 0, coverageGain: 0.5 }).expand, true)
})

test('下游等待/恢复：失败上游把下游放 waiting，恢复后回 pending', () => {
  const plan = newPlan([
    pkg({ title: '一', deliverable: 'a' }),
    pkg({ title: '二', deliverable: 'b', dependsOn: [1] }),
  ])
  refreshReady(plan)
  const changed = markWaitingDownstream(plan, 'P1', 'P1 失败')
  assert.deepEqual(changed, ['P2'])
  assert.equal(plan.nodes[1].state, 'waiting')
  plan.nodes[0].state = 'done'
  refreshReady(plan)
  assert.equal(plan.nodes[1].state, 'ready')
})

test('恢复：已展开的 package 失败后回 expanding，等 merge 重跑', () => {
  const plan = newPlan()
  expandPackage(plan, 'P1', [
    lane({ deliverable: 'a' }),
    lane({ deliverable: 'b' }),
  ], merge())
  const pkg = plan.nodes.find((node) => node.id === 'P1')
  const mergeNode = mergeOf(plan.nodes, 'P1')
  pkg.state = 'blocked'
  mergeNode.state = 'blocked'
  const changed = resetForRetry(plan)
  assert.ok(changed.includes('P1'))
  assert.equal(pkg.state, 'expanding')
  assert.equal(mergeNode.state, 'pending')
})

test('核验：声明为文件的主产物不存在时必须报缺口，不能 done', () => {
  const gaps = deliverableGaps({ deliverable: 'evidence/missing.md', readOnly: false }, { cwd: '/tmp' })
  assert.ok(gaps.some((gap) => gap.includes('主产物不存在')))
  const session = deliverableGaps({ deliverable: '结果（会话内）', readOnly: false }, { cwd: '/tmp' })
  assert.deepEqual(session, [])
})

test('展开：归并没有显式产物时继承父包主产物，不伪造 .merged 路径', () => {
  const plan = newPlan()
  const expanded = expandPackage(plan, 'P1', [lane({ deliverable: 'a' }), lane({ deliverable: 'b' })], { title: '归并', goal: '合并', acceptance: [], quality: [] })
  assert.equal(expanded.merge.deliverable, 'evidence/')
})

test('归并：主产物声明了却不存在时，merge 必须 blocked，不能假 done', async () => {
  const plan = newPlan([pkg({ deliverable: '（会话内）' })])
  const expanded = expandPackage(plan, 'P1', [lane({ deliverable: 'a' }), lane({ deliverable: 'b' })], { title: '归并', goal: '合并', deliverable: 'evidence/missing.md', acceptance: [], quality: [] })
  for (const laneNode of expanded.lanes) {
    laneNode.state = 'done'
    laneNode.report = { status: 'done', summary: '车道完成', facts: {}, commands: [], openQuestions: [], checks: [], artifacts: [] }
  }
  const report = { status: 'done', summary: '归并完成', facts: {}, commands: [], openQuestions: [], checks: [] }
  const summary = await runPlan10(plan, {
    executor: { run: async () => ({ report, usage: {} }) },
    verify: { verify: () => ({ passed: true, gaps: [], checks: [], evidenceOk: true }) },
    merge: () => ({ ok: true, report, coverage: [], conflicts: [], gaps: [] }),
    ledger: new Ledger10(plan), capacity: 2,
    deliverableGaps: (node) => node.id === expanded.merge.id ? ['主产物不存在：evidence/missing.md'] : [],
  })
  assert.equal(expanded.merge.state, 'blocked')
  assert.equal(summary.state, 'blocked')
  assert.ok(expanded.merge.report.checks.some((check) => check.id === 'M5' && check.result === 'fail'))
})

test('终检：全部 done 才允许完成', () => {
  const plan = newPlan()
  assert.equal(canFinalizePlan(plan), false)
  plan.nodes[0].state = 'done'
  assert.equal(canFinalizePlan(plan), true)
})

test('计划预算：预留不超过总预算，节点预算被分配', () => {
  const plan = createPlan10({
    task: 't',
    sessionId: 's',
    cwd: '/tmp',
    packages: [pkg(), pkg({ title: '二', deliverable: 'b' })],
    triage: triage(),
    budget: { maxTokens: 30_000, reserveTokens: 50_000 },
  })
  assert.ok(plan.budget.reserveTokens <= plan.budget.maxTokens)
  assert.ok(plan.nodes.every((node) => node.budget.maxTokens >= 800))
})


test('账本：节点预算用超后可从计划池软补额，不能把整个计划卡死', () => {
  const plan = createPlan10({
    task: '预算测试', sessionId: 's', cwd: '/tmp',
    packages: [{ title: '任务', goal: '完成', inputs: [], deliverable: 'out.md', acceptance: ['文件存在且非空'], quality: [], dependsOn: [], readOnly: false, workload: 'small', taskKind: 'doc', axis: 'none', expandPolicy: 'never', laneHints: [], effort: 'light' }],
    triage: { kind: 'complex', confidence: 0.8, reason: 'test', source: 'rule' },
    budget: { maxTokens: 120_000, reserveTokens: 10_000 },
  })
  const node = plan.nodes[0]
  node.budget.maxTokens = 17_000
  node.budget.used = 18_741
  const ledger = new Ledger10(plan)
  assert.equal(ledger.canAfford(1_000, node), true)
  assert.equal(ledger.reserve(1_000, node), true)
  assert.ok(node.budget.maxTokens > 17_000)
  assert.ok(node.budget.maxTokens <= plan.budget.maxTokens)
})


test('规划归一：建立校验脚本的节点不能在脚本还没跑通前就带 --all 验收', () => {
  const plan = createPlan10({
    task: '校验', sessionId: 's', cwd: '/tmp',
    packages: [{ title: '建立摘要验收脚本', goal: '写校验脚本', inputs: [], deliverable: 'validate.py', acceptance: ['test -s validate.py', 'python3 validate.py --all'], quality: [], dependsOn: [], readOnly: false, workload: 'small', taskKind: 'code', axis: 'none', expandPolicy: 'never', laneHints: [], effort: 'light' }],
    triage: { kind: 'complex', confidence: 0.8, reason: 'test', source: 'rule' },
  })
  assert.equal(plan.nodes[0].acceptance.length, 1)
  assert.ok(!plan.nodes[0].acceptance.some((item) => item.text.includes('--all')))
})
