/**
 * [3.5.1] 预算治理与质量档位策略回归钉（src/plan-policy.ts）。
 *
 * 这些用例把 2026-11-30 会话 `session-274e5dab` 复盘出的四组规则钉住：
 *  - 续跑短词（重试/继续/照旧）不得单独成锚：能接就合并，接不上就拦；
 *  - 计划用量 80% / 100% / 120% 三段判定与一次性 +10% 补证宽限不可循环；
 *  - 质量档位 L1/L2/L3 与四条底线的「缺失项」判定（底线缺失判 L0）；
 *  - 预算档位换算、锚点去重、成本开关默认值。
 *
 * 断言要求：任何开关关闭时行为回到 3.5.0（向后兼容），所以下面同时钉默认值
 * 与「显式关闭」两条路径。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  BUDGET_TIERS,
  DEFAULT_CALL_COST,
  SHORT_CONTINUATION_WORDS,
  classifyPlanUsage,
  continuationGuardEnabled,
  estimateCalls,
  evaluateContinuationAnchor,
  evaluateQualityTier,
  isContinuationOnly,
  requestEvidenceExtension,
  resolveBudgetTier,
  resolveCostControls,
  shouldSuppressDuplicateAnchor,
  tierForQuality,
} from '../src/plan-policy.js'

const OFF = { DSH_WORKPLAN_CONTINUATION_GUARD: '0' }
const ON = {}

test('续跑短词识别：命中短词表，不误伤普通任务句', () => {
  for (const word of ['重试', '继续', '照旧', ' retry ', '再来']) {
    assert.equal(isContinuationOnly(word), true, `${word} 应识别为续跑短词`)
  }
  for (const text of [
    '重试那个 159667 的报告',
    '继续分析沪深300 的资金流',
    '请把 3.5.1 版本发出来',
    '',
    '这个方案可以',
  ]) {
    assert.equal(isContinuationOnly(text), false, `${text} 不应被当成纯续跑短词`)
  }
  assert.ok(SHORT_CONTINUATION_WORDS.length >= 10)
})

test('续跑短词守卫：有上一份任务原文时合并，而不是把短词当任务', () => {
  const previous = '分析 159667 工业母机 ETF，输出事件因素与 HTML 报告'
  const r = evaluateContinuationAnchor('重试', previous, ON)
  assert.equal(r.blocked, false)
  assert.ok(r.merged && r.merged.includes('分析 159667'), '必须接续原任务原文')
  assert.ok(r.merged!.includes('重试'), '续跑指令本身要留痕')
})

test('续跑短词守卫：拿不到上一份任务原文时拦下本轮自动分解', () => {
  const r = evaluateContinuationAnchor('重试', '', ON)
  assert.equal(r.blocked, true)
  assert.match(r.message, /补一句/)
})

test('续跑短词守卫：开关关闭后回到 3.5.0 行为（放行不合并）', () => {
  assert.equal(continuationGuardEnabled(OFF), false)
  const r = evaluateContinuationAnchor('重试', '', OFF)
  assert.equal(r.blocked, false)
  assert.equal(r.merged, null)
})

test('非短词文本永不被守卫拦截', () => {
  const r = evaluateContinuationAnchor('分析 159667 的走势并给出 HTML 报告', '', ON)
  assert.equal(r.blocked, false)
  assert.equal(r.merged, null)
})

test('计划用量四段判定：normal / shrink(80%) / evidence-only(100%) / hard-stop(120%)', () => {
  const cap = 1_000_000
  assert.equal(classifyPlanUsage(500_000, cap).stage, 'normal')
  assert.equal(classifyPlanUsage(800_000, cap).stage, 'shrink')
  assert.equal(classifyPlanUsage(999_999, cap).stage, 'shrink')
  assert.equal(classifyPlanUsage(1_000_000, cap).stage, 'evidence-only')
  assert.equal(classifyPlanUsage(1_199_999, cap).stage, 'evidence-only')
  assert.equal(classifyPlanUsage(1_200_000, cap).stage, 'hard-stop')
  // 关闭预算（cap 为空）时永远是 normal
  assert.equal(classifyPlanUsage(9_999_999, null).stage, 'normal')
})

test('一次性补证宽限：只在 ≥100% 时授予一次，且不可循环', () => {
  const cap = 1_000_000
  const below = requestEvidenceExtension(undefined, 900_000, cap, 1)
  assert.equal(below.allowed, false, '未到 100% 不应授予')

  const first = requestEvidenceExtension(undefined, 1_000_000, cap, 2)
  assert.equal(first.allowed, true)
  assert.equal(first.effectiveCap, 1_100_000)
  assert.equal(first.state.granted, true)
  assert.equal(first.state.baseCap, cap)

  const second = requestEvidenceExtension(first.state, 1_050_000, cap, 3)
  assert.equal(second.allowed, false, '补证宽限只能用一次，禁止循环申请')
  assert.match(second.message, /用过一次/)
})

test('质量档位：底线缺失判 L0，四条底线齐全才进 L1', () => {
  const l0 = evaluateQualityTier({})
  assert.equal(l0.tier, 'L0')
  assert.equal(l0.missing.length, 4, '四条底线应逐条列为缺失项')

  const l1 = evaluateQualityTier({
    targetMatches: true,
    coverageConsistent: true,
    evidencePresent: true,
    failureStated: true,
    requirementsCovered: 2,
    requirementsTotal: 5,
    independentReview: false,
  })
  assert.equal(l1.tier, 'L1')
  assert.ok(l1.missing.some((m) => m.includes('需求要点')))
  assert.ok(l1.missing.some((m) => m.includes('独立复核')))
})

test('质量档位：L2 需全覆盖 + 独立复核，L3 需交叉验证', () => {
  const base = {
    targetMatches: true,
    coverageConsistent: true,
    evidencePresent: true,
    failureStated: true,
    requirementsCovered: 5,
    requirementsTotal: 5,
    independentReview: true,
  }
  assert.equal(evaluateQualityTier(base).tier, 'L2')
  assert.equal(evaluateQualityTier({ ...base, crossValidation: true }).tier, 'L3')
  assert.equal(evaluateQualityTier({ ...base, targetMatches: false }).tier, 'L0')
})

test('预算档位：四档换算与上限反推', () => {
  assert.equal(BUDGET_TIERS.S.cap, 1_200_000)
  assert.equal(BUDGET_TIERS.M.cap, 1_600_000)
  assert.equal(BUDGET_TIERS.L.cap, 2_100_000)
  assert.equal(BUDGET_TIERS.XL.cap, 2_700_000)
  assert.equal(tierForQuality('L3'), 'XL')
  assert.equal(tierForQuality('L2'), 'L')
  assert.equal(tierForQuality('L1'), 'M')
  assert.equal(resolveBudgetTier(2_100_000), 'L')
  assert.equal(resolveBudgetTier(3_642_910), 'XL', '超支样本应落到最大档')
  assert.equal(resolveBudgetTier(null), null)
  assert.equal(estimateCalls(2_454_000), Math.floor(2_454_000 / DEFAULT_CALL_COST))
})

test('锚点去重：相同哈希抑制，不同哈希放行，开关可关', () => {
  assert.equal(shouldSuppressDuplicateAnchor('abc', 'abc', {}), true)
  assert.equal(shouldSuppressDuplicateAnchor('abc', 'abd', {}), false)
  assert.equal(shouldSuppressDuplicateAnchor('abc', 'abc', { DSH_WORKPLAN_ANCHOR_DEDUP: '0' }), false)
  assert.equal(shouldSuppressDuplicateAnchor('', '', {}), false)
})

test('成本控制开关：缺省全开，显式 0/false/off/no 关闭', () => {
  const defaults = resolveCostControls({})
  assert.deepEqual(Object.values(defaults), [true, true, true, true, true])
  const off = resolveCostControls({
    DSH_WORKPLAN_CONTINUATION_GUARD: '0',
    DSH_WORKPLAN_ANCHOR_DEDUP: 'false',
    DSH_WORKPLAN_PLAN_USAGE_STAGES: 'off',
    DSH_WORKPLAN_EVIDENCE_EXTENSION: 'no',
    DSH_WORKPLAN_QUALITY_TIERS: '0',
  })
  assert.deepEqual(Object.values(off), [false, false, false, false, false])
})
