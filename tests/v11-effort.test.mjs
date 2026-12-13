// 11.1 推理选档：五档语义、模型真实档位映射、风险下限、返修升级。
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  applyEffort,
  decideEffort,
  escalate,
  familyLevels,
  mapLevel,
  resolveSupportedLevels,
  riskFloorOf,
} from '../lib/engine/effort.js'

function node(overrides = {}) {
  return {
    title: '写报告',
    goal: '写一份报告',
    deliverable: 'out/report.md',
    inputs: [],
    acceptance: [],
    quality: [],
    dependsOn: [],
    readOnly: false,
    workload: 'medium',
    taskKind: 'doc',
    steps: [],
    effort: 'low',
    effortReason: '',
    effortSource: 'model',
    budget: { maxTokens: 1000, reserveTokens: 0, reserved: 0, used: 0, estimated: 0, requests: 0, cacheRead: 0, cacheWrite: 0 },
    state: 'pending',
    attempts: 0,
    repairs: 0,
    startedAt: null,
    finishedAt: null,
    report: null,
    verify: null,
    failure: null,
    nonce: 'X',
    ...overrides,
  }
}

test('家族回退：DeepSeek 三档、Qwen 三档、通用五档', () => {
  assert.deepEqual(familyLevels({ provider: 'deepseek', model: 'deepseek-v4' }), ['low', 'high', 'max'])
  assert.deepEqual(familyLevels({ provider: 'qwen', model: 'qwen4' }), ['low', 'medium', 'xhigh'])
  assert.deepEqual(familyLevels({ provider: 'openai', model: 'gpt-6' }), ['low', 'medium', 'high', 'xhigh', 'max'])
})

test('模型真实档位优先：宿主说只有 low/max 就用 low/max', async () => {
  const levels = await resolveSupportedLevels(
    { provider: 'custom', model: 'only-two' },
    { resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'low' }, { id: 'max' }] } }) },
  )
  assert.deepEqual(levels, ['low', 'max'])
})

test('宿主明确说没有推理档位时返回空数组，不硬塞档位', async () => {
  const levels = await resolveSupportedLevels(
    { provider: 'custom', model: 'no-reasoning' },
    { resolveModelInfo: async () => ({}) },
  )
  assert.deepEqual(levels, [])
})

test('五档映射：medium 在 DeepSeek 落到 high；同距离优先高档', () => {
  assert.equal(mapLevel('medium', ['low', 'high', 'max']), 'high')
  assert.equal(mapLevel('xhigh', ['low', 'medium', 'xhigh']), 'xhigh')
  assert.equal(mapLevel('max', ['low', 'high', 'max']), 'max')
  assert.equal(mapLevel('low', ['low', 'high', 'max']), 'low')
})

test('风险下限只升不降：删除/资金类强制 max，写代码至少 high', () => {
  assert.equal(riskFloorOf(node({ goal: '删除生产数据库并清空备份' })), 'max')
  assert.equal(riskFloorOf(node({ taskKind: 'code', goal: '重构核心模块' })), 'high')
  assert.equal(riskFloorOf(node({ goal: '整理一段公开资料' })), 'low')
  // “覆盖三座城市”是内容覆盖，不是覆盖写入，不能误判成高风险
  assert.equal(riskFloorOf(node({ goal: '报告覆盖北京、上海、广州三座城市' })), 'low')
  const decision = decideEffort(node({ goal: '删除生产数据库' }), 'low')
  assert.equal(decision.level, 'max')
  assert.equal(decision.source, 'floor')
})

test('模型票被尊重：低风险任务模型选 low 就 low', () => {
  const decision = decideEffort(node({ goal: '读一篇公开文章' }), 'low')
  assert.equal(decision.level, 'low')
  assert.equal(decision.source, 'model')
})

test('返修升级逐级抬档，到 max 封顶', () => {
  assert.equal(escalate('low'), 'medium')
  assert.equal(escalate('high'), 'xhigh')
  assert.equal(escalate('max'), 'max')
})

test('applyEffort 把最终档写回节点并保留理由', () => {
  const target = node({ goal: '删除生产数据', effortReason: '模型认为很简单' })
  applyEffort(target, 'low')
  assert.equal(target.effort, 'max')
  assert.equal(target.effortSource, 'floor')
  assert.match(target.effortReason, /风险下限/)
})
