// v9 适配层单测：协议改写、解析容错、怪癖学习、重试编排、免费模型挑选。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { defaultCapability, fromCatalog, chooseEffort, suggestMaxTokens } from '../lib/adapt/capability.js'
import { adaptRequest, parseStructured, compactMessages, countOptionsTokens, readBoolean, readNumber, readStringArray } from '../lib/adapt/protocol.js'
import { ModelRegistry } from '../lib/adapt/registry.js'
import { completeText } from '../lib/adapt/complete.js'
import { callAdapted } from '../lib/adapt/runner.js'
import { parseModelEntry, isFreePricing, scoreFreeModel, pickCandidates } from '../lib/adapt/catalog.js'

const msg = (text) => ({ role: 'user', content: [{ type: 'text', text }] })

function capability(overrides = {}) {
  return { ...defaultCapability('test', 'model', 0), contextWindow: 100_000, maxOutputTokens: 4096, supportsTools: true, supportsStructuredOutput: true, supportsReasoning: true, reasoningEfforts: ['low', 'medium', 'high'], ...overrides }
}

function fakeLlm(script) {
  const calls = []
  let index = 0
  const service = {
    calls,
    stream(options) {
      const step = script[Math.min(index, script.length - 1)] ?? { text: 'ok' }
      index += 1
      calls.push(options)
      return (async function* generate() {
        if (step.error) {
          const error = Object.assign(new Error(step.error.message ?? 'boom'), step.error)
          throw error
        }
        if (step.text) yield { type: 'text-delta', text: step.text }
        if (step.usage) yield { type: 'usage', usage: step.usage }
        yield { type: 'finish', reason: { kind: step.kind ?? 'stop' } }
      })()
    },
  }
  return service
}

test('能力画像：目录 → 能力字段，推理等级按阶梯降级', () => {
  const cap = fromCatalog('openrouter', 'x', {
    id: 'x',
    isFree: true,
    contextWindow: 32_000,
    maxOutputTokens: 4096,
    inputModalities: ['text'],
    supportedParameters: ['max_tokens', 'structured_outputs'],
    reasoningEfforts: [],
  }, 0)
  assert.equal(cap.supportsTools, false)
  assert.equal(cap.supportsStructuredOutput, true)
  assert.equal(cap.supportsReasoning, false)
  assert.equal(chooseEffort(cap, 'max'), undefined)
  assert.equal(chooseEffort(capability(), 'max'), 'high')
  assert.equal(suggestMaxTokens(cap, 8000, 1000), 4096)
})

test('协议改写：不认 system → 合并；不支持推理 → 去参数并加提示', () => {
  const adapted = adaptRequest({
    options: { provider: 'p', model: 'm', system: 'SYSTEM RULES', messages: [msg('请判断')] },
    capability: capability({ supportsSystemRole: false, supportsReasoning: false }),
  })
  assert.equal(adapted.options.system, undefined)
  assert.match(adapted.options.messages[0].content[0].text, /SYSTEM RULES/)
  assert.ok(adapted.notes.some((note) => note.includes('system')))
})

test('协议改写：不支持结构化输出 → JSON 文本协议并附指令', () => {
  const adapted = adaptRequest({
    options: { provider: 'p', model: 'm', messages: [msg('判断任务难易')], maxTokens: 999_999 },
    capability: capability({ supportsStructuredOutput: false }),
  })
  assert.equal(adapted.protocol, 'json-text')
  assert.match(adapted.options.messages.at(-1).content[0].text, /JSON/)
  assert.ok(adapted.options.maxTokens <= 4096)
})

test('协议改写：超预算时压缩上下文且显式标注', () => {
  const long = '甲'.repeat(20_000)
  const adapted = adaptRequest({
    options: { provider: 'p', model: 'm', messages: [msg(long), msg('中间'), msg('最后的问题')] },
    capability: capability({ contextWindow: 4000 }),
  })
  assert.ok(countOptionsTokens(adapted.options) < 20_000)
  const all = adapted.options.messages.map((item) => item.content[0].text).join('\n')
  assert.match(all, /上下文超限已截断|历史因上下文长度限制被省略/)
})

test('compactMessages：短输入原样返回，长输入保留首尾', () => {
  const short = [msg('a'), msg('b')]
  assert.equal(compactMessages(short, 1000).length, 2)
  const long = [msg('甲'.repeat(5000)), msg('乙'.repeat(5000)), msg('丙'.repeat(5000))]
  const compacted = compactMessages(long, 3000)
  assert.equal(compacted.length, 3)
  assert.match(compacted[1].content[0].text, /省略/)
})

test('解析：JSON / 代码块 / 尾逗号 / 夹叙夹议 / 逐行键值', () => {
  assert.deepEqual(parseStructured('{"kind":"complex"}', 'native').value, { kind: 'complex' })
  assert.deepEqual(parseStructured('```json\n{"kind":"simple"}\n```', 'json-text').value, { kind: 'simple' })
  assert.deepEqual(parseStructured('结果：{"a":1,"b":[2,3],}', 'json-text').value, { a: 1, b: [2, 3] })
  assert.deepEqual(parseStructured('先说两句。{"ok":true} 完事。', 'json-text').value, { ok: true })
  assert.deepEqual(parseStructured('kind: complex\nconfidence: 0.8\ngaps: 甲 | 乙', 'simple-lines').value, {
    kind: 'complex',
    confidence: '0.8',
    gaps: ['甲', '乙'],
  })
  assert.equal(parseStructured('', 'native').ok, false)
  assert.equal(parseStructured('完全不是结构化内容', 'native').ok, false)
})

test('取值助手：布尔/数字/数组宽进严出', () => {
  assert.equal(readBoolean('通过', false), true)
  assert.equal(readBoolean('不通过', true), false)
  assert.equal(readBoolean('maybe', true), true)
  assert.equal(readNumber('得分 87.5 分', 0), 87.5)
  assert.equal(readNumber('n/a', -1), -1)
  assert.deepEqual(readStringArray('甲；乙|丙', 5, 10), ['甲', '乙', '丙'])
})

test('档案：怪癖学习即时影响有效能力，成功率平滑', () => {
  const registry = new ModelRegistry({ file: null })
  registry.setCapability(capability())
  registry.learnQuirk('test', 'model', { noToolCalling: true, noJsonMode: true })
  const effective = registry.effectiveCapability('test', 'model')
  assert.equal(effective.supportsTools, false)
  assert.equal(effective.supportsStructuredOutput, false)
  registry.recordOutcome('test', 'model', { ok: true, latencyMs: 100 })
  registry.recordOutcome('test', 'model', { ok: false, latencyMs: 0, errorCode: 'MODEL_TIMEOUT' })
  const profile = registry.get('test', 'model')
  assert.equal(profile.stats.attempts, 2)
  assert.ok(registry.successRate(profile) > 0.4 && registry.successRate(profile) < 0.8)
})

test('档案：落盘后能读回', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp-v9-'))
  const file = join(dir, 'models.json')
  try {
    const first = new ModelRegistry({ file })
    first.setCapability(capability())
    first.learnQuirk('test', 'model', { prefersSimpleLines: true })
    assert.equal(first.persist(), true)
    const second = new ModelRegistry({ file })
    assert.equal(second.get('test', 'model').quirks.prefersSimpleLines, true)
    assert.equal(second.get('test', 'model').capability.supportsTools, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('completeText：正常返回文本与用量；空文本判失败', async () => {
  const good = await completeText(fakeLlm([{ text: '你好', usage: { inputTokens: 3, outputTokens: 2 } }]), { provider: 'p', model: 'm', messages: [msg('x')] })
  assert.equal(good.ok, true)
  assert.equal(good.value.text, '你好')
  assert.equal(good.value.usage.inputTokens, 3)
  const empty = await completeText(fakeLlm([{ text: '' }]), { provider: 'p', model: 'm', messages: [msg('x')] })
  assert.equal(empty.ok, false)
  assert.equal(empty.error.code, 'MODEL_BAD_OUTPUT')
})

test('callAdapted：限流后重试成功，并记录尝试次数', async () => {
  const registry = new ModelRegistry({ file: null })
  registry.setCapability(capability())
  const llm = fakeLlm([{ error: { status: 429, headers: { 'retry-after': '0' } } }, { text: '{"ok":true}' }])
  const result = await callAdapted({ llm, registry, sleep: async () => {} }, {
    provider: 'test', model: 'model', messages: [msg('x')],
  })
  assert.equal(result.ok, true)
  assert.equal(result.value.attempts, 2)
})

test('callAdapted：参数不支持 → 学到"不要推理参数"并重试', async () => {
  const registry = new ModelRegistry({ file: null })
  registry.setCapability(capability())
  const llm = fakeLlm([{ error: { status: 400, message: 'unsupported parameter: reasoning_effort' } }, { text: 'ok' }])
  const result = await callAdapted({ llm, registry, sleep: async () => {} }, {
    provider: 'test', model: 'model', messages: [msg('x')], reasoningEffort: 'high',
  })
  assert.equal(result.ok, true)
  assert.equal(registry.get('test', 'model').quirks.noReasoning, true)
  assert.equal(llm.calls[1].reasoningEffort, undefined)
})

test('callAdapted：上下文溢出 → 学到安全输入上限并压缩重试', async () => {
  const registry = new ModelRegistry({ file: null })
  registry.setCapability(capability())
  const llm = fakeLlm([{ error: { status: 400, message: 'context length exceeded' } }, { text: 'ok' }])
  const result = await callAdapted({ llm, registry, sleep: async () => {} }, {
    provider: 'test', model: 'model', messages: [msg('x')],
  })
  assert.equal(result.ok, true)
  assert.ok(registry.get('test', 'model').quirks.maxSafeInputTokens > 0)
})

test('callAdapted：推理模型把输出额度花在思考上 → 自动翻倍重试', async () => {
  const registry = new ModelRegistry({ file: null })
  registry.setCapability(capability())
  const llm = fakeLlm([{ text: '', kind: 'max-tokens' }, { text: '{"ok":true}' }])
  const result = await callAdapted({ llm, registry, sleep: async () => {} }, {
    provider: 'test', model: 'model', messages: [msg('x')], maxTokens: 200,
  })
  assert.equal(result.ok, true)
  assert.equal(result.value.attempts, 2)
  assert.ok(llm.calls[1].maxTokens >= 400, '第二次调用应放大输出额度')
})

test('callAdapted：输出不合规 → 自动切逐行格式重试', async () => {
  const registry = new ModelRegistry({ file: null })
  registry.setCapability(capability())
  const llm = fakeLlm([{ text: '这不是 JSON' }, { text: 'kind: complex\nreason: 多步' }])
  const result = await callAdapted({ llm, registry, sleep: async () => {} }, {
    provider: 'test', model: 'model', messages: [msg('x')],
    validate: (text) => text.trim().startsWith('{') || /kind\s*[:：]/.test(text),
  })
  assert.equal(result.ok, true)
  assert.equal(result.value.attempts, 2)
  assert.match(llm.calls[1].messages.at(-1).content[0].text, /键: 值/)
})

test('目录：免费判定、字段解析、候选打分', () => {
  assert.equal(isFreePricing({ prompt: '0', completion: '0', request: '0' }), true)
  assert.equal(isFreePricing({ prompt: '0.000001', completion: '0' }), false)
  const entry = parseModelEntry({
    id: 'vendor/model-70b:free',
    pricing: { prompt: '0', completion: '0' },
    context_length: 200000,
    supported_parameters: ['tools', 'structured_outputs', 'max_tokens'],
    reasoning: { supported_efforts: ['low', 'high'] },
    top_provider: { max_completion_tokens: 8192 },
  })
  assert.equal(entry.isFree, true)
  assert.equal(entry.contextWindow, 200000)
  assert.ok(scoreFreeModel(entry) > 50)
  const tiny = parseModelEntry({ id: 'vendor/tiny-1b:free', pricing: { prompt: '0', completion: '0' }, context_length: 8000, supported_parameters: [] })
  assert.ok(scoreFreeModel(tiny) < scoreFreeModel(entry))
  const picked = pickCandidates([entry, tiny], { limit: 1 })
  assert.equal(picked.length, 1)
  assert.equal(picked[0].id, 'vendor/model-70b:free')
})
