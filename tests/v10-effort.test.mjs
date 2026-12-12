// 10.1 智能选档：复杂度评分 / 风险下限 / 共识档（模型票 + 规则票 + 风险下限）。
import test from 'node:test'
import assert from 'node:assert/strict'

import { complexityScore, riskFloorOf, consensusTier, applyConsensusEffort, tierFromScore } from '../lib/v10/effort.js'
import { createPlan10 } from '../lib/v10/plan.js'

function triage() {
  return { kind: 'complex', confidence: 0.8, reason: 'test', source: 'rule' }
}

function pkg(overrides = {}) {
  const plan = createPlan10({
    task: '任务', sessionId: 's', cwd: '/tmp',
    packages: [{
      title: '分析', goal: '做多步分析', inputs: [], deliverable: '结论（会话内）',
      acceptance: ['结论有出处'], quality: [], dependsOn: [], readOnly: true,
      workload: 'medium', taskKind: 'analysis', axis: 'none', expandPolicy: 'never',
      laneHints: [], effort: 'light', effortSource: 'rule',
      ...overrides,
    }],
    triage: triage(),
  })
  return plan.nodes[0]
}

test('风险下限：会写文件的节点不能是 light（即使模型票说 light）', () => {
  const node = pkg({ readOnly: false, deliverable: 'out.md', taskKind: 'doc' })
  assert.equal(node.effort, 'heavy')
  assert.equal(riskFloorOf(node), 'heavy')
})

test('风险下限：资金/对外交付直接 critical', () => {
  const node = pkg({ readOnly: false, title: '卖出', goal: '给出买卖建议', deliverable: '报告（会话内）' })
  assert.equal(riskFloorOf(node), 'critical')
})

test('共识档：模型票、规则票、风险下限三票取最高', () => {
  // 规则票 light（analysis 15 + medium 10 = 25 < 30），模型票 light，风险下限 heavy（写文件）→ 最终 heavy
  const node = pkg({ readOnly: false, deliverable: 'out.md', taskKind: 'doc', effort: 'light' })
  const consensus = consensusTier(node, 'light')
  assert.equal(consensus.tier, 'heavy')
  assert.match(consensus.votes, /风险下限 heavy/)
})

test('共识档：模型票高于规则票时，最终取模型票并如实标注来源 model', () => {
  const node = pkg({ readOnly: true, deliverable: '结论（会话内）', taskKind: 'analysis', effort: 'critical' })
  const consensus = consensusTier(node, 'critical')
  assert.equal(consensus.tier, 'critical')
  assert.equal(consensus.source, 'model')
})

test('复杂度评分：外部资料、硬指标、多验收都加分', () => {
  const node = pkg({
    title: '抓取', goal: '抓取行情数据', inputs: ['行情接口'], acceptance: ['A', 'B', 'C', 'D', 'E'],
    taskKind: 'data', workload: 'large', readOnly: false, deliverable: 'data.json',
  })
  const { score, signals } = complexityScore(node)
  assert.ok(score >= 60)
  assert.ok(signals.some((s) => s.includes('工作量大')))
})

test('分数到档位：30/60 阈值', () => {
  assert.equal(tierFromScore(10), 'light')
  assert.equal(tierFromScore(40), 'heavy')
  assert.equal(tierFromScore(70), 'critical')
})

test('applyConsensusEffort 覆盖模型票并写入来源', () => {
  const node = pkg({ readOnly: false, deliverable: 'out.md', taskKind: 'doc', effort: 'light' })
  const consensus = applyConsensusEffort(node, 'light')
  assert.equal(node.effort, 'heavy')
  assert.equal(node.effortSource, 'rule')
  assert.equal(consensus.tier, 'heavy')
})
