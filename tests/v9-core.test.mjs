// v9 核心层单测：纯函数，不依赖宿主。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { estimateTokens, clampText, extractJson, safeJsonParse, oneLine, sentences } from '../lib/core/text.js'
import { classifyError, failure, isRetryable } from '../lib/core/errors.js'
import { stableId, newPlanId, subtaskId, nextSubtaskId, acceptanceId } from '../lib/core/ids.js'
import { ok, fail, isOk, isFail, unwrapOr, mapResult } from '../lib/core/result.js'

test('estimateTokens：中文按字、英文按 4 字符', () => {
  assert.equal(estimateTokens(''), 0)
  assert.equal(estimateTokens('你好世界'), 4)
  assert.equal(estimateTokens('abcd'), 1)
  assert.equal(estimateTokens('abcdefgh'), 2)
  assert.ok(estimateTokens('你好 world') >= 3)
})

test('clampText：截断必须显式标注，绝不静默丢内容', () => {
  const text = 'a'.repeat(100)
  const clamped = clampText(text, 40)
  assert.ok(clamped.length <= 40)
  assert.match(clamped, /已截断/)
  assert.equal(clampText('short', 40), 'short')
  assert.equal(clampText('anything', 0), '')
})

test('extractJson：从夹叙夹议里抓配平 JSON（含字符串内括号与转义）', () => {
  const messy = '好的，结果如下：\n```json\n{"a": "含 } 括号", "b": {"c": [1, 2, {"d": "\\""}]}}\n```\n希望有帮助'
  const json = extractJson(messy)
  assert.ok(json)
  const parsed = JSON.parse(json)
  assert.equal(parsed.a, '含 } 括号')
  assert.equal(parsed.b.c[2].d, '"')
  assert.equal(extractJson('没有任何 JSON'), null)
  assert.equal(extractJson('[1,2,3]'), '[1,2,3]')
})

test('safeJsonParse：坏输入返回 null，不抛异常', () => {
  assert.equal(safeJsonParse('{oops}'), null)
  assert.deepEqual(safeJsonParse('前缀 {"ok":true} 后缀'), { ok: true })
})

test('oneLine / sentences：去重并压成一行', () => {
  assert.equal(oneLine('a\n\n  b   c'), 'a b c')
  assert.deepEqual(sentences(['同一句', '同一句', '   ', '另一句']), ['同一句', '另一句'])
})

test('classifyError：429 可重试且读取 Retry-After', () => {
  const error = Object.assign(new Error('rate limited'), { status: 429, headers: { 'retry-after': '2' } })
  const classified = classifyError(error)
  assert.equal(classified.code, 'MODEL_RATE_LIMITED')
  assert.equal(classified.retryable, true)
  assert.equal(classified.retryAfterMs, 2000)
})

test('classifyError：402 / 400 上下文 / 500 / 中止 / 语法错误', () => {
  assert.equal(classifyError(Object.assign(new Error('no credit'), { status: 402 })).code, 'MODEL_QUOTA_EXCEEDED')
  assert.equal(classifyError(Object.assign(new Error('context length exceeded'), { status: 400 })).code, 'MODEL_CONTEXT_OVERFLOW')
  assert.equal(classifyError(Object.assign(new Error('unsupported parameter'), { status: 400 })).code, 'MODEL_UNSUPPORTED_PARAM')
  assert.equal(classifyError(Object.assign(new Error('boom'), { status: 503 })).code, 'MODEL_UNAVAILABLE')
  assert.equal(classifyError(Object.assign(new Error('aborted'), { name: 'AbortError' })).code, 'MODEL_TIMEOUT')
  assert.equal(classifyError(new SyntaxError('bad json')).code, 'MODEL_BAD_OUTPUT')
  assert.equal(classifyError(new Error('???')).code, 'UNEXPECTED')
})

test('failure：每个失败码都有给用户看的中文说明', () => {
  const value = failure('PLAN_NOT_FOUND', 'detail')
  assert.equal(value.code, 'PLAN_NOT_FOUND')
  assert.ok(value.publicMessage.length > 4)
  assert.equal(isRetryable(failure('MODEL_RATE_LIMITED', 'x')), true)
  assert.equal(isRetryable(failure('NOT_AUTHORIZED', 'x')), false)
})

test('ids：稳定指纹与可读编号', () => {
  assert.equal(stableId('abc'), stableId('abc'))
  assert.notEqual(stableId('abc'), stableId('abd'))
  assert.match(newPlanId(0), /^wp-0-[0-9a-f]{4}$/)
  assert.equal(subtaskId(3), 'T3')
  assert.equal(nextSubtaskId(['T1', 'T7']), 'T8')
  assert.equal(acceptanceId(2), 'A2')
})

test('result：分支类型收窄与映射', () => {
  const good = ok(2)
  const bad = fail('boom')
  assert.equal(isOk(good), true)
  assert.equal(isFail(bad), true)
  assert.equal(unwrapOr(bad, 9), 9)
  assert.deepEqual(mapResult(good, (value) => value * 2), { ok: true, value: 4 })
})
