// 11.1 计划工厂：一次性落全包+车道+归并、需求覆盖兜底、预算按成本分配。
import test from 'node:test'
import assert from 'node:assert/strict'

import { createPlan10, executableNodes, refreshReady } from '../lib/engine/plan.js'

const triage = { kind: 'complex', confidence: 0.9, reason: 'test', source: 'rule' }

function base(overrides = {}) {
  return {
    title: '包',
    goal: '目标',
    inputs: [],
    deliverable: 'out/final.md',
    acceptance: [{ id: '', text: '文件存在' }],
    quality: [],
    readOnly: false,
    workload: 'medium',
    taskKind: 'doc',
    difficulty: 3,
    effort: 'high',
    effortReason: '测试',
    covers: ['R1'],
    steps: ['一步'],
    dependsOnLanes: [],
    ...overrides,
  }
}

function lane(overrides = {}) {
  return base({
    title: '切片',
    deliverable: 'out/lane.md',
    covers: ['R1'],
    acceptance: ['切片完成'],
    ...overrides,
  })
}

function pkg(overrides = {}) {
  return {
    ...base(),
    dependsOn: [],
    mergeCovers: [],
    lanes: [],
    ...overrides,
  }
}

function requirements(...texts) {
  return texts.map((text, index) => ({ id: `R${index + 1}`, text, source: 'user' }))
}

function create(packages, reqs = requirements('最终报告存在')) {
  return createPlan10({
    task: '测试任务',
    sessionId: 's',
    cwd: '/tmp',
    packages,
    requirements: reqs,
    triage,
    budget: { maxTokens: 100_000, reserveTokens: 10_000 },
  })
}

test('建计划：1 个包也合法；自动落图不超预算', () => {
  const plan = create([pkg()])
  assert.equal(plan.nodes.length, 1)
  assert.equal(plan.state, 'ready')
  assert.ok(plan.budget.maxNodes >= 1)
})

test('建计划：车道覆盖全部需求时，一次落全 P/L/M 三型节点', () => {
  const plan = create(
    [
      pkg({
        covers: ['R1', 'R2'],
        mergeCovers: ['R2'],
        lanes: [
          lane({ title: 'A', deliverable: 'out/a.md', covers: ['R1'] }),
          lane({ title: 'B', deliverable: 'out/b.md', covers: ['R1'] }),
        ],
      }),
    ],
    requirements('最终报告存在', '数据来源可追溯'),
  )
  assert.deepEqual(
    plan.nodes.map((node) => node.kind),
    ['package', 'lane', 'lane', 'merge'],
  )
  const packageNode = plan.nodes[0]
  assert.equal(packageNode.state, 'expanding')
  assert.equal(packageNode.laneIds.length, 2)
  assert.equal(packageNode.mergeId, 'M1')
  const merge = plan.nodes.find((node) => node.kind === 'merge')
  assert.deepEqual(merge.covers, ['R2'])
  assert.equal(executableNodes(plan).length, 2)
})

test('建计划：车道漏了需求时，确定性补进最后一条车道与最终验收（不重新调模型）', () => {
  const plan = create(
    [
      pkg({
        covers: ['R1', 'R2'],
        lanes: [
          lane({ title: 'A', deliverable: 'out/a.md', covers: ['R1'] }),
          lane({ title: 'B', deliverable: 'out/b.md', covers: ['R1'] }),
        ],
      }),
    ],
    requirements('最终报告存在', '必须包含风险提示'),
  )
  assert.equal(plan.nodes.length, 4)
  const lastLane = plan.nodes.find((node) => node.id === 'L1.2')
  const merge = plan.nodes.find((node) => node.kind === 'merge')
  assert.ok(lastLane.covers.includes('R2'))
  assert.ok(merge.covers.includes('R2'))
  assert.ok(plan.notes.some((note) => note.includes('没有被车道覆盖')))
})

test('建计划：模型漏覆盖的需求补进最后一个包，不额外加包、不额外调模型', () => {
  const plan = create(
    [pkg({ covers: ['R1'] })],
    requirements('最终报告存在', '必须包含“风险提示”'),
  )
  assert.equal(plan.nodes.length, 1)
  const packageNode = plan.nodes[0]
  assert.ok(packageNode.covers.includes('R2'))
  const added = packageNode.acceptance.find((item) => item.text.includes('必须包含'))
  assert.equal(added.check.kind, 'contains')
  assert.equal(added.check.text, '风险提示')
  assert.ok(plan.notes.some((note) => note.includes('漏覆盖')))
})

test('建计划：预算按预估成本分配，不是平均主义', () => {
  const plan = create([
    pkg({ title: '小', deliverable: 'out/a.md', workload: 'small', acceptance: ['完成'] }),
    pkg({ title: '大', deliverable: 'out/b.md', workload: 'large', acceptance: ['完成', '含来源', '含结论'] }),
  ])
  const [small, large] = plan.nodes
  assert.ok(large.budget.maxTokens > small.budget.maxTokens)
})

test('refreshReady：依赖全部完成后才就绪', () => {
  const plan = create([
    pkg({ title: 'A', deliverable: 'out/a.md' }),
    pkg({ title: 'B', deliverable: 'out/b.md', dependsOn: [1] }),
  ])
  assert.equal(plan.nodes[0].state, 'ready')
  assert.notEqual(plan.nodes[1].state, 'ready')
  plan.nodes[0].state = 'done'
  refreshReady(plan)
  assert.equal(plan.nodes[1].state, 'ready')
})
