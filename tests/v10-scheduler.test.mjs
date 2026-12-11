// 10.0 P3 单测：DAG 调度、并发、失败隔离、返修、归并、预算暂停。
import test from 'node:test'
import assert from 'node:assert/strict'

import { createPlan10, expandPackage } from '../lib10/v10/plan.js'
import { runPlan10, nextReady } from '../lib10/v10/scheduler.js'
import { Ledger10 } from '../lib10/v10/ledger.js'
import { mergeLanes } from '../lib10/v10/merge.js'

function triage() {
  return { kind: 'complex', confidence: 0.8, reason: 'test', source: 'rule' }
}

function pkg(overrides = {}) {
  return {
    title: '任务',
    goal: '完成',
    inputs: [],
    deliverable: 'out.md',
    acceptance: ['文件存在且非空'],
    quality: [],
    dependsOn: [],
    readOnly: false,
    workload: 'small',
    taskKind: 'doc',
    axis: 'none',
    expandPolicy: 'never',
    laneHints: [],
    effort: 'light',
    effortSource: 'rule',
    ...overrides,
  }
}

function planOf(packages, budget = {}) {
  return createPlan10({
    task: '调度测试',
    sessionId: 's',
    cwd: '/tmp',
    packages,
    triage: triage(),
    budget: { maxTokens: 50_000, reserveTokens: 5_000, ...budget },
  })
}

function reportFor(node, status = 'done') {
  return {
    status,
    summary: status === 'done' ? '完成' : '失败',
    checks: node.acceptance.map((item) => ({ id: item.id, criterion: item.text, result: status === 'done' ? 'pass' : 'fail', evidence: status === 'done' ? '证据' : '' })),
    artifacts: [],
    commands: [],
    openQuestions: [],
    question: null,
    options: [],
  }
}

function verifier() {
  return {
    verify(node, report) {
      const passed = report.status === 'done'
      return { passed, gaps: passed ? [] : [`${node.id} 未完成`], checks: report.checks, evidenceOk: true }
    },
  }
}

function mergeRunner() {
  return (_mergeNode, pkg, lanes, reports) => mergeLanes(pkg, lanes, reports)
}

test('调度：两个互不依赖的节点并发完成，计划 done', async () => {
  const plan = planOf([pkg({ title: '一', deliverable: 'a.md' }), pkg({ title: '二', deliverable: 'b.md' })])
  let active = 0
  let maxActive = 0
  const executor = {
    async run(node) {
      active += 1
      maxActive = Math.max(maxActive, active)
      await new Promise((resolve) => setTimeout(resolve, 15))
      active -= 1
      return { report: reportFor(node), usage: { requests: 1, inputTokens: 10, outputTokens: 5 } }
    },
  }
  const summary = await runPlan10(plan, {
    executor,
    verify: verifier(),
    merge: mergeRunner(),
    ledger: new Ledger10(plan),
    capacity: 2,
    maxAttempts: 1,
  })
  assert.equal(summary.state, 'done')
  assert.equal(summary.done, 2)
  assert.equal(maxActive, 2)
  assert.ok(plan.usage.inputTokens >= 20)
})

test('调度：一个失败不影响另一个；失败节点 blocked，下游 waiting', async () => {
  const plan = planOf([
    pkg({ title: '一', deliverable: 'a.md' }),
    pkg({ title: '二', deliverable: 'b.md', dependsOn: [1] }),
    pkg({ title: '三', deliverable: 'c.md' }),
  ])
  const executor = {
    async run(node) {
      if (node.id === 'P1') return { report: reportFor(node, 'blocked'), usage: {} }
      return { report: reportFor(node), usage: {} }
    },
  }
  const summary = await runPlan10(plan, {
    executor,
    verify: verifier(),
    merge: mergeRunner(),
    ledger: new Ledger10(plan),
    capacity: 3,
    maxAttempts: 1,
  })
  assert.equal(summary.state, 'blocked')
  assert.equal(plan.nodes.find((node) => node.id === 'P1').state, 'blocked')
  assert.equal(plan.nodes.find((node) => node.id === 'P2').state, 'waiting')
  assert.equal(plan.nodes.find((node) => node.id === 'P3').state, 'done')
})

test('调度：第一次失败、第二次成功 → 返修一次后 done', async () => {
  const plan = planOf([pkg({ title: '一', deliverable: 'a.md' })])
  let calls = 0
  const executor = {
    async run(node) {
      calls += 1
      if (calls === 1) return { report: reportFor(node, 'blocked'), usage: {} }
      return { report: reportFor(node), usage: {} }
    },
  }
  const summary = await runPlan10(plan, {
    executor,
    verify: verifier(),
    merge: mergeRunner(),
    ledger: new Ledger10(plan),
    capacity: 1,
    maxAttempts: 2,
  })
  assert.equal(summary.state, 'done')
  assert.equal(calls, 2)
  assert.equal(plan.nodes[0].attempts, 1)
})

test('调度：预算不够 → paused，不降档不超支', async () => {
  const plan = planOf([pkg({ title: '一', deliverable: 'a.md' })], { maxTokens: 2_500, reserveTokens: 2_000 })
  plan.nodes[0].budget.maxTokens = 1_000
  let calls = 0
  const executor = {
    async run(node) {
      calls += 1
      return { report: reportFor(node), usage: { inputTokens: 10 } }
    },
  }
  const summary = await runPlan10(plan, {
    executor,
    verify: verifier(),
    merge: mergeRunner(),
    ledger: new Ledger10(plan),
    capacity: 1,
    maxAttempts: 1,
  })
  // 预算 500 可用，节点预算 1000，估算 >=800：占额失败 → paused
  assert.equal(summary.state, 'paused')
  assert.equal(calls, 0)
})

test('调度：展开成 3 车道 + 归并，全部通过后计划 done', async () => {
  const plan = planOf([
    pkg({
      title: '取证', deliverable: 'evidence/', readOnly: true, taskKind: 'data',
      axis: 'source', expandPolicy: 'auto', laneHints: ['A', 'B', 'C'],
      acceptance: ['覆盖A', '覆盖B', '覆盖C'],
    }),
  ])
  const expand = async (pkgNode) => {
    const result = expandPackage(plan, pkgNode.id, [
      { title: 'A', goal: 'a', inputs: [], deliverable: 'evidence/a.json', acceptance: ['存在'], quality: [], dependsOnLanes: [], covers: ['A1'], readOnly: false, workload: 'small', taskKind: 'data', effort: 'light' },
      { title: 'B', goal: 'b', inputs: [], deliverable: 'evidence/b.json', acceptance: ['存在'], quality: [], dependsOnLanes: [], covers: ['A2'], readOnly: false, workload: 'small', taskKind: 'data', effort: 'light' },
      { title: 'C', goal: 'c', inputs: [], deliverable: 'evidence/c.json', acceptance: ['存在'], quality: [], dependsOnLanes: [], covers: ['A3'], readOnly: false, workload: 'small', taskKind: 'data', effort: 'light' },
    ], { title: '归并', goal: '合并', deliverable: 'evidence/index.md', acceptance: ['覆盖'], quality: [] })
    return { attempted: true, expanded: true, reason: 'ok', laneIds: result.lanes.map((lane) => lane.id), mergeId: result.merge.id }
  }
  const executor = {
    async run(node) {
      return { report: reportFor(node), usage: { requests: 1, inputTokens: 10 } }
    },
  }
  const summary = await runPlan10(plan, {
    executor,
    verify: verifier(),
    merge: (_mergeNode, pkg, lanes, reports) => mergeLanes(pkg, lanes, reports),
    expand,
    ledger: new Ledger10(plan),
    capacity: 4,
    maxAttempts: 1,
  })
  assert.equal(summary.state, 'done')
  assert.equal(plan.nodes.find((node) => node.id === 'P1').state, 'done')
  assert.equal(plan.nodes.find((node) => node.id === 'M1').state, 'done')
})

test('调度：归并缺口 → 归并 blocked、父包 blocked、计划 blocked', async () => {
  const plan = planOf([
    pkg({
      title: '取证', deliverable: 'evidence/', readOnly: true, taskKind: 'data',
      axis: 'source', expandPolicy: 'auto', laneHints: ['A', 'B'],
      acceptance: ['覆盖A', '覆盖B'],
    }),
  ])
  const expand = async (pkgNode) => {
    const result = expandPackage(plan, pkgNode.id, [
      { title: 'A', goal: 'a', inputs: [], deliverable: 'evidence/a.json', acceptance: ['存在'], quality: [], dependsOnLanes: [], covers: ['A1'], readOnly: false, workload: 'small', taskKind: 'data', effort: 'light' },
      { title: 'B', goal: 'b', inputs: [], deliverable: 'evidence/b.json', acceptance: ['存在'], quality: [], dependsOnLanes: [], covers: [], readOnly: false, workload: 'small', taskKind: 'data', effort: 'light' },
    ], { title: '归并', goal: '合并', deliverable: 'evidence/index.md', acceptance: ['覆盖'], quality: [] })
    return { attempted: true, expanded: true, reason: 'ok', laneIds: result.lanes.map((lane) => lane.id), mergeId: result.merge.id }
  }
  const executor = {
    async run(node) {
      return { report: reportFor(node), usage: {} }
    },
  }
  const summary = await runPlan10(plan, {
    executor,
    verify: verifier(),
    merge: (_mergeNode, pkg, lanes, reports) => mergeLanes(pkg, lanes, reports),
    expand,
    ledger: new Ledger10(plan),
    capacity: 4,
    maxAttempts: 1,
  })
  assert.equal(summary.state, 'blocked')
  assert.equal(plan.nodes.find((node) => node.id === 'M1').state, 'blocked')
  assert.equal(plan.nodes.find((node) => node.id === 'P1').state, 'blocked')
})

test('下一步只读：返回 ready 节点，不改状态', () => {
  const plan = planOf([pkg({ title: '一', deliverable: 'a.md' })])
  assert.deepEqual(nextReady(plan), ['P1'])
  assert.equal(plan.nodes[0].state, 'ready')
})


test('状态实时落盘：子任务开跑前必须先 persist 成 running，网页不能还显示准备执行', async () => {
  const plan = planOf([pkg()])
  const seen = []
  const executor = {
    async run(node) {
      seen.push(node.state)
      await new Promise((resolve) => setTimeout(resolve, 5))
      return { report: reportFor(node), usage: { requests: 1, inputTokens: 10, outputTokens: 5 } }
    },
  }
  await runPlan10(plan, {
    executor,
    verify: verifier(),
    merge: mergeRunner(),
    ledger: new Ledger10(plan),
    capacity: 1,
    persist: () => seen.push(plan.nodes[0].state),
  })
  assert.ok(seen.includes('running'), `persist 必须在执行中看到 running，实际 ${seen.join(',')}`)
  assert.equal(plan.nodes[0].state, 'done')
})
