// 9.1.0 模型调用测试：用量、截断重试、取消、限流重试
import test from 'node:test'
import assert from 'node:assert/strict'

import { callModel, modelSelectionOf } from '../lib/adapt/llm.js'
import {
  parseJsonArray,
  parseJsonObject,
  pickArray,
  pickString,
  readBoolean,
  readEnum,
  readNumber,
  readObjectArray,
  readString,
  readStringArray,
} from '../lib/adapt/json.js'

const selection = { provider: 'p', model: 'm', reasoningEffort: 'high' }

function fakeCtx(script) {
  let call = 0
  return {
    ctx: {
      llm: {
        stream: async function* (request) {
          call += 1
          const step = script(call - 1, request)
          const chunks = Array.isArray(step) ? step.flatMap((item) => item.chunks ?? []) : step?.chunks ?? []
          for (const chunk of chunks) yield chunk
        },
      },
    },
    calls: () => call,
  }
}

test('模型调用：正常返回、用量含缓存命中、请求数=1', async () => {
  const fake = fakeCtx(() => [
    {
      chunks: [
        { type: 'text-delta', index: 0, text: '结' },
        { type: 'text-delta', index: 0, text: '果' },
        { type: 'usage', usage: { inputTokens: 10, outputTokens: 4, cacheReadTokens: 6, cacheWriteTokens: 2 } },
        { type: 'finish', reason: { kind: 'stop' } },
      ],
    },
  ])
  const outcome = await callModel({ ctx: fake.ctx, selection, prompt: 'hi', purpose: 'test' })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.value.text, '结果')
  assert.equal(outcome.value.usage.inputTokens, 10)
  assert.equal(outcome.value.usage.cacheReadTokens, 6)
  assert.equal(outcome.value.usage.cacheWriteTokens, 2)
  assert.equal(outcome.value.requests, 1)
})

test('模型调用：多个 usage 块累加而不是覆盖', async () => {
  const fake = fakeCtx(() => [
    {
      chunks: [
        { type: 'text-delta', index: 0, text: 'x' },
        { type: 'usage', usage: { inputTokens: 3, outputTokens: 1 } },
        { type: 'usage', usage: { inputTokens: 4, outputTokens: 2, cacheReadTokens: 5 } },
        { type: 'finish', reason: { kind: 'stop' } },
      ],
    },
  ])
  const outcome = await callModel({ ctx: fake.ctx, selection, prompt: 'hi', purpose: 'test' })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.value.usage.inputTokens, 7)
  assert.equal(outcome.value.usage.outputTokens, 3)
  assert.equal(outcome.value.usage.cacheReadTokens, 5)
})

test('模型调用：输出被截断且要 JSON → 加大额度重试，而不是把半截当答案', async () => {
  const fake = fakeCtx((index) =>
    index === 0
      ? { chunks: [{ type: 'text-delta', index: 0, text: '{"a":' }, { type: 'finish', reason: { kind: 'max-tokens' } }] }
      : { chunks: [{ type: 'text-delta', index: 0, text: '{"a":1}' }, { type: 'finish', reason: { kind: 'stop' } }] },
  )
  const outcome = await callModel({ ctx: fake.ctx, selection, prompt: 'hi', purpose: 'test', expectJson: true, maxTokens: 100 })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.value.text, '{"a":1}')
  assert.equal(fake.calls(), 2)
})

test('模型调用：空正文两次 → MODEL_EMPTY_OUTPUT（可重试但不再无限重试）', async () => {
  const fake = fakeCtx(() => [{ chunks: [{ type: 'finish', reason: { kind: 'stop' } }] }])
  const outcome = await callModel({ ctx: fake.ctx, selection, prompt: 'hi', purpose: 'test', maxTokens: 64 })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.error.code, 'MODEL_EMPTY_OUTPUT')
  assert.equal(fake.calls(), 2)
})

test('模型调用：外部取消 → CANCELLED 且不重试', async () => {
  const controller = new AbortController()
  const fake = fakeCtx(() => {
    controller.abort(new Error('CANCELLED'))
    return { chunks: [{ type: 'finish', reason: { kind: 'aborted', failure: { message: 'aborted' } } }] }
  })
  const outcome = await callModel({ ctx: fake.ctx, selection, prompt: 'hi', purpose: 'test', signal: controller.signal })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.error.code, 'CANCELLED')
  assert.equal(outcome.error.retryable, false)
})

test('模型调用：429 按 Retry-After 重试一次后成功', async () => {
  const fake = fakeCtx((index) =>
    index === 0
      ? { chunks: [{ type: 'finish', reason: { kind: 'error', failure: { message: 'rate limited', code: '429', status: 429 } } }] }
      : { chunks: [{ type: 'text-delta', index: 0, text: 'ok' }, { type: 'finish', reason: { kind: 'stop' } }] },
  )
  const started = Date.now()
  const outcome = await callModel({ ctx: fake.ctx, selection, prompt: 'hi', purpose: 'test' })
  assert.equal(outcome.ok, true)
  assert.equal(fake.calls(), 2)
  assert.ok(Date.now() - started < 3_000)
})

test('模型调用：服务端 503 两次都失败 → MODEL_UNAVAILABLE，不吞错误', async () => {
  const fake = fakeCtx(() => [{ chunks: [{ type: 'finish', reason: { kind: 'error', failure: { message: 'boom', status: 503 } } }] }])
  const outcome = await callModel({ ctx: fake.ctx, selection, prompt: 'hi', purpose: 'test' })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.error.code, 'MODEL_UNAVAILABLE')
  assert.equal(fake.calls(), 2)
})

test('模型选择：只认 provider+model 齐全的会话选择', () => {
  assert.equal(modelSelectionOf({ model: { current: () => ({ provider: 'p', model: 'm' }) } }).model, 'm')
  assert.equal(modelSelectionOf({ model: { current: () => ({ provider: '', model: 'm' }) } }), null)
  assert.equal(modelSelectionOf(undefined), null)
})

test('JSON 解析：对象/数组/字段读取都不胡编', () => {
  assert.deepEqual(parseJsonObject('前言 {"a":1} 后话'), { a: 1 })
  assert.equal(parseJsonObject('[1,2]'), null)
  assert.deepEqual(readStringArray(['a', 1, '', 'b'], 4, 10), ['a', 'b'])
})
test('模型调用：截断重试的用量累加而不是覆盖前一次', async () => {
  const fake = fakeCtx((index) =>
    index === 0
      ? {
          chunks: [
            { type: 'text-delta', index: 0, text: '{"a":' },
            { type: 'usage', usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 4 } },
            { type: 'finish', reason: { kind: 'max-tokens' } },
          ],
        }
      : {
          chunks: [
            { type: 'text-delta', index: 0, text: '{"a":1}' },
            { type: 'usage', usage: { inputTokens: 7, outputTokens: 3, cacheWriteTokens: 5 } },
            { type: 'finish', reason: { kind: 'stop' } },
          ],
        },
  )
  const outcome = await callModel({ ctx: fake.ctx, selection, prompt: 'hi', purpose: 'test', expectJson: true, maxTokens: 100 })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.value.requests, 2)
  assert.equal(outcome.value.usage.inputTokens, 17, '两次请求的输入必须相加')
  assert.equal(outcome.value.usage.outputTokens, 5)
  assert.equal(outcome.value.usage.cacheReadTokens, 4)
  assert.equal(outcome.value.usage.cacheWriteTokens, 5)
})

test('模型调用：额度翻倍最多两次（100 → 200 → 400），第三次成功', async () => {
  const tokensSeen = []
  let call = 0
  const ctx = {
    llm: {
      stream: async function* (request) {
        call += 1
        tokensSeen.push(request.maxTokens)
        if (call >= 3) {
          yield { type: 'text-delta', index: 0, text: '{"a":1}' }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        yield { type: 'text-delta', index: 0, text: '{"a":' }
        yield { type: 'finish', reason: { kind: 'max-tokens' } }
      },
    },
  }
  const outcome = await callModel({ ctx, selection, prompt: 'hi', purpose: 'test', expectJson: true, maxTokens: 100 })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.value.text, '{"a":1}')
  assert.equal(call, 3, '最多两次加额度重试')
  assert.deepEqual(tokensSeen, [100, 200, 400])
})

test('模型调用：额度已到 16384 上限时不再翻倍，直接如实失败', async () => {
  const fake = fakeCtx(() => ({
    chunks: [{ type: 'text-delta', index: 0, text: '{"a":' }, { type: 'finish', reason: { kind: 'max-tokens' } }],
  }))
  const outcome = await callModel({
    ctx: fake.ctx,
    selection,
    prompt: 'hi',
    purpose: 'test',
    expectJson: true,
    maxTokens: 20_000,
  })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.error.code, 'MODEL_BAD_OUTPUT')
  assert.equal(fake.calls(), 1, '到上限后不再浪费请求')
})

test('模型调用：配额用尽（402）不重试，也不当超时', async () => {
  const fake = fakeCtx(() => ({
    chunks: [{ type: 'finish', reason: { kind: 'error', failure: { message: 'quota', status: 402 } } }],
  }))
  const outcome = await callModel({ ctx: fake.ctx, selection, prompt: 'hi', purpose: 'test' })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.error.code, 'MODEL_QUOTA_EXCEEDED')
  assert.equal(outcome.error.retryable, false)
  assert.equal(fake.calls(), 1, '不可重试的错误只发一次')
})

test('模型调用：没有 llm 服务时返回 MODEL_UNAVAILABLE，不抛异常', async () => {
  const outcome = await callModel({ ctx: {}, selection, prompt: 'hi', purpose: 'test' })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.error.code, 'MODEL_UNAVAILABLE')
  assert.equal(outcome.error.retryable, false)
})

test('JSON 解析：只认最后一个合法对象，且不把内层对象当答案', () => {
  assert.deepEqual(parseJsonObject('示例 {"a":1} 答案 {"b":2}'), { b: 2 })
  assert.deepEqual(parseJsonObject('{"outer":{"inner":1}}'), { outer: { inner: 1 } })
  assert.deepEqual(parseJsonObject('```json\n{"x":"}"}\n```'), { x: '}' })
  assert.deepEqual(parseJsonArray('[1] {"a":2} [3,4]'), [3, 4])
  assert.equal(parseJsonObject('[1,2]'), null)
  assert.equal(parseJsonObject('没有 JSON'), null)
  assert.equal(parseJsonObject('{ 坏 JSON'), null)
})

test('JSON 字段读取：类型不对按"没有"处理，绝不乱猜', () => {
  assert.equal(readString('  x  '), 'x')
  assert.equal(readString('   '), null)
  assert.equal(readString(42), null)
  assert.equal(readNumber(3.5), 3.5)
  assert.equal(readNumber('3'), 0, '字符串不转数字')
  assert.equal(readNumber(Number.NaN, 7), 7)
  assert.equal(readBoolean(true), true)
  assert.equal(readBoolean('true'), false)
  assert.equal(readEnum('DONE', ['done', 'blocked']), 'done')
  assert.equal(readEnum('finished', ['done', 'blocked']), null)
  assert.equal(readStringArray(['a', 1, '', 'b', 'a'], 5, 10).join(','), 'a,b')
  assert.deepEqual(readObjectArray([{ a: 1 }, 2, [3], null]), [{ a: 1 }])
  assert.equal(pickString({ a: '', b: '  ', c: 'hit' }, ['a', 'b', 'c']), 'hit')
  assert.deepEqual(pickArray({ a: 'x', b: [1, 2] }, ['a', 'b']), [1, 2])
  assert.deepEqual(pickArray({ a: 'x' }, ['a']), [])
})
