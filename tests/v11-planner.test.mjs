// 11.1 规划解析：自适应包数、需求覆盖、只读校正、结构化验收、mergeCovers。
import test from 'node:test'
import assert from 'node:assert/strict'

import { parsePlanPayload, preflightQuestions } from '../lib/engine/planner.js'

function packageOf(overrides = {}) {
  return {
    title: '包',
    goal: '目标',
    deliverable: 'out/a.md',
    readOnly: false,
    taskKind: 'doc',
    workload: 'medium',
    difficulty: 3,
    effort: 'high',
    effortWhy: '理由',
    covers: ['R1'],
    mergeCovers: [],
    inputs: [],
    acceptance: [{ text: '文件存在', check: { kind: 'file', path: 'out/a.md', minBytes: 1 } }],
    quality: [],
    steps: ['一步'],
    dependsOn: [],
    lanes: [],
    ...overrides,
  }
}

function payload(overrides = {}) {
  return JSON.stringify({
    intent: '目标',
    requirements: [{ id: 'R1', text: '最终报告存在' }],
    assumptions: [],
    questions: [],
    packages: [packageOf()],
    ...overrides,
  })
}

test('解析：1 个包也合法（不再强制 3-6 个）', () => {
  const result = parsePlanPayload(payload())
  assert.equal(result.ok, true)
  assert.equal(result.value.packages.length, 1)
  assert.equal(result.value.requirements.length, 1)
  assert.equal(result.value.missingRequirements.length, 0)
})

test('解析：8 个包也合法（上限是护栏，不是固定数量）', () => {
  const packages = Array.from({ length: 8 }, (_, index) =>
    packageOf({ title: `包${index + 1}`, deliverable: `out/${index + 1}.md` }),
  )
  const result = parsePlanPayload(payload({ packages }))
  assert.equal(result.ok, true)
  assert.equal(result.value.packages.length, 8)
})

test('解析：只读包声明文件产物会自动改为可写并记 warning', () => {
  const result = parsePlanPayload(payload({ packages: [packageOf({ readOnly: true })] }))
  assert.equal(result.ok, true)
  assert.equal(result.value.packages[0].readOnly, false)
  assert.ok(result.value.warnings.some((item) => item.includes('只读')))
})

test('解析：需求没被任何包覆盖时报告 missingRequirements', () => {
  const result = parsePlanPayload(
    payload({
      requirements: [
        { id: 'R1', text: '报告存在' },
        { id: 'R2', text: '必须包含风险提示' },
      ],
    }),
  )
  assert.equal(result.ok, true)
  assert.deepEqual(result.value.missingRequirements, ['R2'])
})

test('解析：非法路径检查降级为人读验收，不整份失败', () => {
  const result = parsePlanPayload(
    payload({
      packages: [
        packageOf({
          acceptance: [{ text: '不许越界', check: { kind: 'file', path: '../secret.txt' } }],
        }),
      ],
    }),
  )
  assert.equal(result.ok, true)
  assert.equal(result.value.packages[0].acceptance[0].check, undefined)
  assert.ok(result.value.warnings.some((item) => item.includes('越界')))
})

test('解析：mergeCovers 保留且只认已知需求', () => {
  const result = parsePlanPayload(
    payload({
      requirements: [
        { id: 'R1', text: '数据' },
        { id: 'R2', text: '最终报告存在' },
      ],
      packages: [packageOf({ covers: ['R1'], mergeCovers: ['R2', 'R404'] })],
    }),
  )
  assert.equal(result.ok, true)
  assert.deepEqual(result.value.packages[0].mergeCovers, ['R2'])
})

test('解析：difficulty=5 却选 low 属于自相矛盾，自动抬到 xhigh', () => {
  const result = parsePlanPayload(
    payload({ packages: [packageOf({ difficulty: 5, effort: 'low' })] }),
  )
  assert.equal(result.ok, true)
  assert.equal(result.value.packages[0].effort, 'xhigh')
  assert.ok(result.value.warnings.some((item) => item.includes('difficulty=5')))
})

test('预检：未来日期 + 预测语义才追问预测细度；普通未来任务不硬加题', () => {
  const now = Date.UTC(2026, 11, 12)
  const forecast = preflightQuestions('预测 2026-12-20 的走势', now)
  assert.ok(forecast.some((item) => item.id === 'preflight_forecast_depth'))
  const trip = preflightQuestions('安排 2026-12-20 的行程', now)
  assert.ok(!trip.some((item) => item.id === 'preflight_forecast_depth'))
  assert.ok(trip.some((item) => item.id === 'preflight_future_route'))
})
