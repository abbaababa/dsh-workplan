import test from 'node:test'
import assert from 'node:assert/strict'
import { adaptHandBuiltOptions, compactMessages, contentText, estimateTextTokens, resolveBudget } from '../src/budget.js'
import { classifyFailure, retryDecision } from '../src/errors.js'
import { RequestScheduler } from '../src/scheduler.js'
import { capability } from './v7-helper.mjs'

test('mixed-language token estimate and model output ceilings are bounded', () => {
  assert.ok(estimateTextTokens('中文abcd') >= 3)
  const budget = resolveBudget({
    capability: capability('vendor/a:free', { contextWindow: 4096, maxOutputTokens: 1000 }),
    runtimeInfo: { context: { contextWindow: 4096 }, defaultMaxTokens: 2000 },
    requestedMaxTokens: 9999, role: 'executor',
  })
  assert.equal(budget.maxTokens, 1000)
  assert.equal(budget.contextWindow, 4096)
  assert.ok(budget.maxInputTokens <= 4096 - 1000 - 512)
})

test('message compaction keeps text blocks and the latest task', () => {
  const messages = [
    { role: 'user', content: [{ type: 'text', text: '原始任务'.repeat(100) }] },
    { role: 'user', content: [{ type: 'text', text: '中间消息'.repeat(100) }] },
    { role: 'user', content: [{ type: 'text', text: '最新任务'.repeat(100) }] },
  ]
  const compact = compactMessages(messages, 500)
  assert.ok(contentText(compact.at(-1).content).includes('最新任务'))
  assert.ok(Array.isArray(compact[0].content))
  const size = (rows) => rows.reduce((sum, row) => sum + contentText(row.content).length, 0)
  assert.ok(size(compact) < size(messages))
})

test('hand-built adaptation removes unsupported tools and reasoning without mutating input', () => {
  const original = {
    provider: 'openrouter', model: 'vendor/a:free', reasoningEffort: 'max',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'task' }] }],
    tools: [{ name: 'read' }], maxTokens: 4096,
  }
  const adapted = adaptHandBuiltOptions(original, {
    capability: capability('vendor/a:free', { supportedParameters: ['max_tokens'], maxOutputTokens: 512 }),
    runtimeInfo: { reasoning: { efforts: [{ id: 'low' }] } }, role: 'executor',
  })
  assert.equal(adapted.options.tools, undefined)
  assert.equal(adapted.options.reasoningEffort, undefined)
  assert.equal(adapted.options.maxTokens, 512)
  assert.equal(original.reasoningEffort, 'max')
  assert.ok(Array.isArray(adapted.options.messages[0].content))
})

test('failure classification distinguishes external limits from fixable requests', () => {
  assert.equal(classifyFailure({ status: 429, message: 'rate limit' }), 'rate-limit')
  assert.equal(classifyFailure({ status: 403, message: 'This model is not available in your region.' }), 'region')
  assert.equal(classifyFailure({ status: 400, message: 'The toolcall model requires a non-empty tools array' }), 'tools')
  assert.equal(classifyFailure({ message: 'context window exceeded' }), 'context')
  assert.equal(retryDecision({ status: 429 }, 0).retry, true)
  assert.equal(retryDecision({ status: 429 }, 1).retry, false)
  assert.equal(retryDecision({ status: 400 }, 0).retry, false)
})

test('scheduler serializes each model stream and records failures', async () => {
  const scheduler = new RequestScheduler({ minIntervalMs: 1 })
  let active = 0
  let maxActive = 0
  async function* unit() {
    active += 1
    maxActive = Math.max(maxActive, active)
    await new Promise((resolve) => setTimeout(resolve, 5))
    active -= 1
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const options = { provider: 'openrouter', model: 'vendor/a:free' }
  for (const _ of [1, 2]) {
    // Consume sequentially below; each stream itself is independent input.
  }
  const consume = async () => { for await (const _chunk of scheduler.stream(options, unit)) { /* drain */ } }
  await Promise.all([consume(), consume(), consume()])
  assert.equal(maxActive, 1)
  scheduler.recordFailure('openrouter', 'vendor/a:free', { status: 429, message: 'rate limit' })
  assert.equal(scheduler.healthy('openrouter', 'vendor/a:free'), false)
  await assert.rejects(() => scheduler.acquire('openrouter', 'vendor/a:free'), /MODEL_CIRCUIT_OPEN|Model circuit open/)
  assert.equal(scheduler.snapshot().activeModels, 0)
})

test('queued acquisition honors abort and never leaks queue entries', async () => {
  const scheduler = new RequestScheduler({ minIntervalMs: 1 })
  const release = await scheduler.acquire('openrouter', 'vendor/a:free')
  const controller = new AbortController()
  const waiting = scheduler.acquire('openrouter', 'vendor/a:free', controller.signal)
  controller.abort(new Error('stop waiting'))
  await assert.rejects(waiting, /stop waiting/)
  release()
  assert.equal(scheduler.snapshot().activeModels, 0)
})
