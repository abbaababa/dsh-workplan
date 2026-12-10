// 9.1.0 核心层测试：错误分类、文本工具、ID、任务清洗、状态机
import test from 'node:test'
import assert from 'node:assert/strict'

import { classifyError, failure, isRetryable, isAbortLike } from '../lib/core/errors.js'
import { stableId, newPlanId, subtaskId, nextSubtaskId, acceptanceId, newNonce } from '../lib/core/ids.js'
import { estimateTokens, clampText, extractJson, safeJsonParse, oneLine, sentences } from '../lib/core/text.js'
import { cleanTaskText, taskFingerprint, isEnvelopeText } from '../lib/core/task-text.js'
import { createPlan } from '../lib/plan/plan.js'
import { canTransitionPlan, canTransitionSubtask, setPlanState, setSubtaskState, resetSkippedSubtasks, canFinalizePlan, countsAsComplete } from '../lib/plan/state.js'

test('错误分类：取消≠超时（9.0.0 的病根）', () => {
  const abort = Object.assign(new Error('aborted'), { name: 'AbortError' })
  const classified = classifyError(abort)
  assert.equal(classified.code, 'CANCELLED')
  assert.equal(classified.retryable, false)
  assert.equal(isAbortLike(abort), true)
  assert.equal(classifyError(Object.assign(new Error('timeout'), {})).code, 'MODEL_TIMEOUT')
})

test('错误分类：网络错误可重试、文件错误不可重试、429 读取 Retry-After', () => {
  assert.equal(classifyError(Object.assign(new Error('reset'), { code: 'ECONNRESET' })).code, 'NETWORK_ERROR')
  assert.equal(classifyError(Object.assign(new Error('reset'), { code: 'ECONNRESET' })).retryable, true)
  assert.equal(classifyError(Object.assign(new Error('missing'), { code: 'ENOENT' })).code, 'STORE_IO')
  assert.equal(classifyError(Object.assign(new Error('missing'), { code: 'ENOENT' })).retryable, false)
  const rate = classifyError(Object.assign(new Error('rate'), { status: 429, headers: { 'retry-after': '3' } }))
  assert.equal(rate.code, 'MODEL_RATE_LIMITED')
  assert.equal(rate.retryAfterMs, 3000)
  assert.equal(classifyError(Object.assign(new Error('ctx'), { status: 400, message: 'context length exceeded' })).code, 'MODEL_CONTEXT_OVERFLOW')
})

test('错误分类：每个失败码都有给用户看的中文说明', () => {
  const codes = ['MODEL_EMPTY_OUTPUT', 'CANCELLED', 'NETWORK_ERROR', 'EVIDENCE_MISSING', 'EVIDENCE_INVALID', 'PLAN_NOT_READY', 'SUBTASK_PARTIAL', 'DECOMPOSE_INVALID']
  for (const code of codes) {
    const value = failure(code, 'detail')
    assert.equal(value.code, code)
    assert.ok(value.publicMessage.length >= 6, `${code} 缺少说明`)
  }
  assert.equal(isRetryable(failure('MODEL_RATE_LIMITED', 'x')), true)
  assert.equal(isRetryable(failure('NOT_AUTHORIZED', 'x')), false)
})

test('文本工具：取最后一个合法 JSON（旧实现取第一个）', () => {
  assert.equal(extractJson('引用 [1] 之后真正的答案 {"ok":true}'), '{"ok":true}')
  assert.equal(extractJson('[1,2,3]'), '[1,2,3]')
  assert.equal(extractJson('没有任何 JSON'), null)
  assert.deepEqual(safeJsonParse('前缀 {"ok":true} 后缀'), { ok: true })
  assert.equal(safeJsonParse('{oops}'), null)
  const messy = '说明\n```json\n{"a":"含 } 括号","b":{"c":[1,2,{"d":"\\""}]}}\n```\n结束'
  assert.equal(JSON.parse(extractJson(messy)).a, '含 } 括号')
})

test('文本工具：截断显式标注、估算稳定', () => {
  const clamped = clampText('x'.repeat(500), 60)
  assert.ok(clamped.length <= 60)
  assert.match(clamped, /已截断/)
  assert.equal(clampText('short', 40), 'short')
  assert.equal(clampText('any', 0), '')
  assert.equal(estimateTokens('中文'), 2)
  assert.ok(estimateTokens('abcd') >= 1)
  assert.equal(oneLine('a\n\n b   c'), 'a b c')
  assert.deepEqual(sentences(['x', 'x', ' ', 'y']), ['x', 'y'])
})

test('ID：稳定指纹、计划号不撞车、暗号随机', () => {
  assert.equal(stableId('a'), stableId('a'))
  assert.notEqual(stableId('a'), stableId('b'))
  assert.match(newPlanId(0), /^wp-0-[0-9a-f]{4}$/)
  const ids = new Set(Array.from({ length: 50 }, () => newPlanId(1)))
  assert.ok(ids.size > 45, '同毫秒计划号不应大量撞车')
  assert.equal(subtaskId(3), 'T3')
  assert.equal(nextSubtaskId(['T1', 'T7']), 'T8')
  assert.equal(acceptanceId(2), 'A2')
  assert.match(newNonce(), /^[A-F0-9]{10}$/)
  assert.notEqual(newNonce(), newNonce())
})

test('任务清洗：剥 goal 外壳、只删 dsh-session 链接、保留真实资料链接', () => {
  const raw = '<goal_round>\nObjective: "@[三七互娱报告](dsh-session:abc) 分析 https://example.com/data.csv 这份数据</goal_round>'
  const cleaned = cleanTaskText(raw)
  assert.doesNotMatch(cleaned, /goal_round|dsh-session|Objective/)
  assert.match(cleaned, /这份数据/)
  assert.match(cleaned, /https:\/\/example\.com\/data\.csv/, '用户给的资料链接不能被删')
  assert.equal(taskFingerprint(raw), taskFingerprint(cleaned))
  assert.equal(isEnvelopeText('<goal_round>x</goal_round>'), true)
  assert.equal(isEnvelopeText('普通任务'), false)
})

test('状态机：非法迁移被拒绝且不改字段', () => {
  assert.equal(canTransitionPlan('draft', 'done'), false)
  assert.equal(canTransitionPlan('ready', 'running'), true)
  assert.equal(canTransitionSubtask('ready', 'done'), false)
  assert.equal(canTransitionSubtask('judging', 'done'), true)

  const plan = makePlan()
  const before = plan.state
  const moved = setPlanState(plan, 'done')
  assert.equal(moved.ok, false)
  assert.equal(moved.error.code, 'PLAN_STATE_INVALID')
  assert.equal(plan.state, before)

  const recordBefore = plan.records.T1.state
  const bad = setSubtaskState(plan, 'T1', 'done')
  assert.equal(bad.ok, false)
  assert.equal(plan.records.T1.state, recordBefore)
})

test('状态机：skipped 不算完成，恢复时复位，终检不放行', () => {
  assert.equal(countsAsComplete('skipped'), false)
  assert.equal(countsAsComplete('done'), true)
  const plan = makePlan()
  setPlanState(plan, 'ready')
  setPlanState(plan, 'running')
  setSubtaskState(plan, 'T1', 'running')
  setSubtaskState(plan, 'T1', 'skipped')
  assert.equal(canFinalizePlan(plan), false)
  const reset = resetSkippedSubtasks(plan)
  assert.equal(reset, 1)
  assert.equal(plan.records.T1.state, 'pending')
})

function makePlan() {
  return createPlan({
    task: '任务',
    intent: '任务',
    subtasks: [
      {
        id: 'T1',
        title: '子任务',
        goal: '做事',
        inputs: [],
        deliverable: '结果',
        acceptance: [{ id: 'A1', text: '做对' }],
        quality: [],
        dependsOn: [],
        kind: 'doc',
        readOnly: false,
        nonce: 'N1',
        workload: 'small',
      },
    ],
    triage: { kind: 'complex', confidence: 1, reason: 'test', source: 'rule' },
    sessionId: 's1',
    cwd: '/tmp',
  })
}