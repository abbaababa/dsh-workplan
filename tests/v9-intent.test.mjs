// v9 意图判定单测：语义判断交给模型，规则只做兜底。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { classifyIntent, parseIntentPayload, INTENT_INSTRUCTION } from '../lib/triage/intent.js'
import { failure } from '../lib/core/errors.js'

test('意图解析：ask / meta / clear 三种都能识别', () => {
  const ask = parseIntentPayload('{"kind":"ask","questions":["用什么数据？","交付成什么？"],"reason":"缺口径"}')
  assert.equal(ask.kind, 'ask')
  assert.deepEqual(ask.questions, ['用什么数据？', '交付成什么？'])

  const meta = parseIntentPayload('{"kind":"meta","reason":"在讨论插件"}')
  assert.equal(meta.kind, 'meta')
  assert.deepEqual(meta.questions, [])

  const clear = parseIntentPayload('{"kind":"clear","reason":"信息足够"}')
  assert.equal(clear.kind, 'clear')

  assert.equal(parseIntentPayload('完全不是 JSON'), null)
  assert.equal(parseIntentPayload('{"kind":"whatever"}'), null)
})

test('意图判定：模型可用时以模型为准（换说法也认）', async () => {
  const prompts = []
  const result = await classifyIntent('麻烦你先跟我对齐一下再动手，我怕你理解偏了', {
    callModel: async (prompt) => {
      prompts.push(prompt)
      return { ok: true, text: '{"kind":"ask","questions":["你希望最终交付成什么？"],"reason":"用户要求先对齐"}' }
    },
  })
  assert.equal(result.kind, 'ask')
  assert.equal(result.source, 'model')
  assert.deepEqual(result.questions, ['你希望最终交付成什么？'])
  assert.match(prompts[0], /ask\|meta\|clear/)
  assert.match(INTENT_INSTRUCTION, /questions 只在 ask 时填写/)
})

test('意图判定：模型说 meta 就是 meta（不靠关键词）', async () => {
  const result = await classifyIntent('你这个东西怎么老是自作主张', {
    callModel: async () => ({ ok: true, text: '{"kind":"meta","reason":"抱怨产品行为"}' }),
  })
  assert.equal(result.kind, 'meta')
})

test('意图判定：缓存命中不重复调用模型', async () => {
  let calls = 0
  const cache = new Map()
  const deps = {
    cache,
    cacheKey: 'k1',
    callModel: async () => {
      calls += 1
      return { ok: true, text: '{"kind":"clear","reason":"足够"}' }
    },
  }
  await classifyIntent('任务一', deps)
  await classifyIntent('任务一', deps)
  assert.equal(calls, 1)
})

test('意图判定：模型不可用时退回规则兜底，并标注来源', async () => {
  const result = await classifyIntent('随便看看这个', {
    callModel: async () => ({ ok: false, error: failure('MODEL_TIMEOUT', 'x') }),
    fallback: () => ({ kind: 'clear', questions: [], reason: '规则兜底', source: 'fallback' }),
  })
  assert.equal(result.kind, 'clear')
  assert.equal(result.source, 'fallback')
})

test('意图判定：模型输出不可解析时也走兜底', async () => {
  const result = await classifyIntent('随便看看这个', {
    callModel: async () => ({ ok: true, text: '我猜你想让我先问一下' }),
    fallback: () => ({ kind: 'ask', questions: ['要做什么？'], reason: '规则兜底', source: 'fallback' }),
  })
  assert.equal(result.kind, 'ask')
  assert.equal(result.source, 'fallback')
})
