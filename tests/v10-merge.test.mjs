// 10.0 P2 单测：确定性归并（覆盖矩阵/产物/一致性/假完成）。
import test from 'node:test'
import assert from 'node:assert/strict'

import { createPlan10, expandPackage } from '../lib/v10/plan.js'
import { mergeLanes, renderCoverage } from '../lib/v10/merge.js'
import { lanesOf, mergeOf } from '../lib/v10/graph.js'

function triage() {
  return { kind: 'complex', confidence: 0.8, reason: 'test', source: 'rule' }
}

function setup() {
  const plan = createPlan10({
    task: '调研',
    sessionId: 's',
    cwd: '/tmp',
    packages: [{
      title: '取证', goal: '收集', inputs: [], deliverable: 'evidence/',
      acceptance: ['覆盖行情', '覆盖公告'], quality: [], dependsOn: [],
      readOnly: false, workload: 'medium', taskKind: 'data',
      axis: 'source', expandPolicy: 'auto', laneHints: ['行情', '公告'],
      effort: 'heavy', effortSource: 'rule',
    }],
    triage: triage(),
  })
  expandPackage(plan, 'P1', [
    {
      title: '行情', goal: '抓行情', inputs: [], deliverable: 'evidence/market.json',
      acceptance: ['文件存在'], quality: [], dependsOnLanes: [], covers: ['A1'],
      readOnly: false, workload: 'small', taskKind: 'data', effort: 'light',
    },
    {
      title: '公告', goal: '抓公告', inputs: [], deliverable: 'evidence/ann.json',
      acceptance: ['文件存在'], quality: [], dependsOnLanes: [], covers: ['A2'],
      readOnly: false, workload: 'small', taskKind: 'data', effort: 'light',
    },
  ], {
    title: '归并', goal: '合并', deliverable: 'evidence/index.md',
    acceptance: ['覆盖矩阵无缺口'], quality: [],
  })
  return plan
}

function report(lane, overrides = {}) {
  return {
    status: 'done',
    summary: 'ok',
    checks: [{ id: 'A1', criterion: '文件存在', result: 'pass', evidence: '存在' }],
    artifacts: [{ path: lane.deliverable, bytes: 10, sha256: null }],
    commands: [],
    openQuestions: [],
    question: null,
    options: [],
    facts: { date: '2026-12-10' },
    ...overrides,
  }
}

test('归并：全覆盖 + 产物 + 事实一致 → done', () => {
  const plan = setup()
  const lanes = lanesOf(plan.nodes, 'P1')
  for (const lane of lanes) lane.state = 'done'
  const result = mergeLanes(plan.nodes[0], lanes, [report(lanes[0]), report(lanes[1])])
  assert.equal(result.ok, true)
  assert.equal(result.report.status, 'done')
  assert.deepEqual(result.coverage.map((row) => row.ok), [true, true])
  assert.equal(result.gaps.length, 0)
  assert.ok(result.report.summary.includes('归并完成'))
})

test('归并：验收覆盖缺口 → blocked', () => {
  const plan = setup()
  const lanes = lanesOf(plan.nodes, 'P1')
  for (const lane of lanes) lane.state = 'done'
  lanes[0].covers = ['A1']
  lanes[1].covers = []
  const result = mergeLanes(plan.nodes[0], lanes, [report(lanes[0]), report(lanes[1])])
  assert.equal(result.ok, false)
  assert.equal(result.report.status, 'blocked')
  assert.ok(result.gaps.some((gap) => gap.includes('验收未覆盖')))
  assert.ok(result.report.checks.some((check) => check.id === 'M2' && check.result === 'fail'))
})

test('归并：车道未完成 / 交卷数量不对 → blocked', () => {
  const plan = setup()
  const lanes = lanesOf(plan.nodes, 'P1')
  lanes[0].state = 'running'
  lanes[1].state = 'done'
  const result = mergeLanes(plan.nodes[0], lanes, [report(lanes[1])])
  assert.equal(result.ok, false)
  assert.ok(result.gaps.some((gap) => gap.includes('未完成')))
  assert.ok(result.gaps.some((gap) => gap.includes('交卷数量')))
})

test('归并：同一事实冲突 / 与共享常量不一致 → 冲突', () => {
  const plan = setup()
  const lanes = lanesOf(plan.nodes, 'P1')
  for (const lane of lanes) lane.state = 'done'
  const first = report(lanes[0], { facts: { date: '2026-12-10' } })
  const second = report(lanes[1], { facts: { date: '2026-12-11' } })
  const result = mergeLanes(plan.nodes[0], lanes, [first, second], { constants: { date: '2026-12-10' } })
  assert.equal(result.ok, false)
  assert.ok(result.conflicts.some((item) => item.includes('事实冲突')))
  assert.ok(result.conflicts.some((item) => item.includes('共享常量')))
})

test('归并：显式 covers 是权威，不再用相同验收文字互相冒充覆盖', () => {
  const plan = setup()
  const lanes = lanesOf(plan.nodes, 'P1')
  for (const lane of lanes) {
    lane.state = 'done'
    lane.acceptance = [{ id: 'A1', text: '文件存在且非空' }]
  }
  lanes[0].covers = ['A1']
  lanes[1].covers = ['A2']
  const result = mergeLanes(plan.nodes[0], lanes, [report(lanes[0]), report(lanes[1])])
  assert.equal(result.ok, true)
  assert.deepEqual(result.coverage.map((row) => row.coveredBy), [['L1.1'], ['L1.2']])
})

test('归并：数值型本地事实（如 output_bytes）不误判为冲突；声明为共享常量时仍然比', () => {
  const plan = setup()
  const lanes = lanesOf(plan.nodes, 'P1')
  for (const lane of lanes) lane.state = 'done'
  const first = report(lanes[0], { facts: { date: '2026-12-10', output_bytes: '377' } })
  const second = report(lanes[1], { facts: { date: '2026-12-10', output_bytes: '418' } })
  const ok = mergeLanes(plan.nodes[0], lanes, [first, second])
  assert.equal(ok.ok, true)
  assert.deepEqual(ok.conflicts, [])

  const fail = mergeLanes(plan.nodes[0], lanes, [first, second], { constants: { output_bytes: '377' } })
  assert.equal(fail.ok, false)
  assert.ok(fail.conflicts.some((item) => item.includes('共享常量')))
})

test('归并：空产物 / 自定义产物检查失败 → blocked', () => {
  const plan = setup()
  const lanes = lanesOf(plan.nodes, 'P1')
  for (const lane of lanes) lane.state = 'done'
  const first = report(lanes[0], { artifacts: [{ path: 'empty.json', bytes: 0, sha256: null }] })
  const second = report(lanes[1], { artifacts: [{ path: 'missing.json', bytes: 10, sha256: null }] })
  const result = mergeLanes(plan.nodes[0], lanes, [first, second], {
    checkArtifact: (artifact) => (artifact.path === 'missing.json' ? '产物不存在：missing.json' : null),
  })
  assert.equal(result.ok, false)
  assert.ok(result.gaps.some((gap) => gap.includes('产物为空')))
  assert.ok(result.gaps.some((gap) => gap.includes('产物不存在')))
})

test('覆盖矩阵文本：可读、无覆盖显示“无”', () => {
  const plan = setup()
  const lanes = lanesOf(plan.nodes, 'P1')
  lanes[1].covers = []
  lanes[1].title = 'zzz'
  lanes[1].goal = 'zzz'
  lanes[1].deliverable = 'zzz.json'
  lanes[1].acceptance = [{ id: 'A1', text: 'zzz' }]
  const result = mergeLanes(plan.nodes[0], lanes, [report(lanes[0]), report(lanes[1])])
  const text = renderCoverage(result.coverage)
  assert.ok(text.includes('A1'))
  assert.ok(text.includes('√') || text.includes('×'))
})

test('归并：父包里检查最终合并文件的验收，由归并自身覆盖，不再算缺口', () => {
  const plan = createPlan10({
    task: '调研',
    sessionId: 's',
    cwd: '/tmp',
    packages: [{
      title: '取证', goal: '收集', inputs: [], deliverable: 'data/final.json',
      acceptance: [
        'A1 覆盖行情',
        'A2 覆盖公告',
        'A3 test -s data/final.json',
        'A4 jq -e .symbol data/final.json',
      ],
      quality: [], dependsOn: [], readOnly: false, workload: 'medium', taskKind: 'data',
      axis: 'source', expandPolicy: 'auto', laneHints: ['行情', '公告'],
      effort: 'heavy', effortSource: 'rule',
    }],
    triage: triage(),
  })
  expandPackage(plan, 'P1', [
    { title: '行情', goal: '抓行情', inputs: [], deliverable: 'data/market.json', acceptance: ['文件存在'], quality: [], dependsOnLanes: [], covers: ['A1'], readOnly: false, workload: 'small', taskKind: 'data', effort: 'light' },
    { title: '公告', goal: '抓公告', inputs: [], deliverable: 'data/ann.json', acceptance: ['文件存在'], quality: [], dependsOnLanes: [], covers: ['A2'], readOnly: false, workload: 'small', taskKind: 'data', effort: 'light' },
  ], { title: '归并', goal: '合并', deliverable: 'data/final.json', acceptance: ['覆盖矩阵无缺口'], quality: [] })
  const lanes = lanesOf(plan.nodes, 'P1')
  for (const lane of lanes) lane.state = 'done'
  const result = mergeLanes(plan.nodes[0], lanes, [report(lanes[0]), report(lanes[1])], { mergeDeliverable: 'data/final.json' })
  assert.equal(result.ok, true)
  const covered = Object.fromEntries(result.coverage.map((row) => [row.text.slice(0, 2), row.coveredBy]))
  assert.deepEqual(covered['A3'], ['归并'])
  assert.deepEqual(covered['A4'], ['归并'])
})
