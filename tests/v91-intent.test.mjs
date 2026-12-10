// 语义意图判定（9.1.0）：关键词闸门之外，由会话模型判断"任务 vs 讨论/确认"。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { assessTask } from '../lib/triage/classify.js'
import { WorkplanService } from '../lib/service.js'

function model(json) {
  return {
    modelKey: 'p/m',
    callModel: async () => ({ ok: true, text: JSON.stringify(json) }),
  }
}

test('语义判定：模型说 discussion → 不建计划', async () => {
  const a = await assessTask('我想听听你对这套机制的深层看法，顺便评估一下值不值得做', model({ intentKind: 'discussion', intentConfidence: 0.92, complex: true, ask: false, reason: '讨论' }))
  assert.equal(a.triage.kind, 'simple')
  assert.equal(a.intent.kind, 'meta')
  assert.equal(a.intentKind, 'discussion')
})

test('语义判定：模型说 confirmation → 不建计划', async () => {
  const a = await assessTask('这个方案就按刚才说的办，开始吧', model({ intentKind: 'confirmation', intentConfidence: 0.9, complex: false, ask: false, reason: '确认' }))
  assert.equal(a.triage.kind, 'simple')
  assert.equal(a.intent.kind, 'meta')
  assert.equal(a.intentKind, 'confirmation')
})

test('语义判定：把握不足（<0.55）→ 保守不建计划', async () => {
  const a = await assessTask('把方案整理成一页说明', model({ intentKind: 'task', intentConfidence: 0.4, complex: true, ask: false, reason: '拿不准' }))
  assert.equal(a.triage.kind, 'simple')
  assert.equal(a.intent.kind, 'meta')
})

test('语义判定：task + 高把握 → 照常建计划', async () => {
  const a = await assessTask('把方案整理成一页说明', model({
    intentKind: 'task',
    intentConfidence: 0.9,
    complex: true,
    ask: true,
    questions: [{ question: '交付成什么形式？', options: ['文档', '网页', '表格'], recommended: 0 }],
    reason: '明确要做',
  }))
  assert.equal(a.triage.kind, 'complex')
  assert.equal(a.intent.kind, 'ask')
})

test('语义判定：用户写了"先问再做"时，硬闸门优先于模型讨论判定', async () => {
  const a = await assessTask('这套机制怎么运转，先问我再开始', model({ intentKind: 'discussion', intentConfidence: 0.9, complex: false, ask: false, reason: '讨论' }))
  assert.equal(a.triage.kind, 'complex')
  assert.equal(a.intent.kind, 'ask')
})

function fakeCtx(calls) {
  const cwd = mkdtempSync(join(tmpdir(), 'wp-intent-'))
  return {
    cwd,
    ctx: {
      llm: {
        stream: async function* (request) {
          calls.push(request)
          const prompt = request.messages?.[0]?.content?.[0]?.text ?? ''
          const discussion = prompt.includes('看法')
          const text = discussion
            ? JSON.stringify({ intentKind: 'discussion', intentConfidence: 0.95, complex: true, ask: false, reason: '讨论' })
            : JSON.stringify({ intentKind: 'task', intentConfidence: 0.95, complex: true, ask: true, questions: [], reason: '任务' })
          yield { type: 'text-delta', index: 0, text }
          yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      },
      systemPrompt: { section: () => () => {}, context: () => () => {} },
      tools: { register: () => () => {} },
      effect: (fn) => fn(),
      inject: () => {},
      on: () => () => {},
      get: (key) => {
        if (key === 'workingDirectory') return { get: () => cwd }
        if (key === 'userQuestions') return { ask: async (req) => ({ answers: (req.questions ?? []).map((q) => ({ id: q.id, selected: [q.options?.[0]?.label ?? '默认'] })) }) }
        if (key === 'subagents') return { startActivation: async () => ({ childId: 'c', result: Promise.resolve({ output: [], stopReason: 'completed' }), dispose: async () => {} }), interrupt: () => {} }
        return undefined
      },
      logger: { warn: () => {} },
    },
  }
}

test('服务层：语义讨论消息不建计划', async () => {
  const calls = []
  const { ctx } = fakeCtx(calls)
  const service = new WorkplanService(ctx, { storeDir: mkdtempSync(join(tmpdir(), 'wp-intent-s-')), autoRun: false, cacheFile: null })
  const agent = { id: 'a1', session: { id: 's1', header: {} }, model: { current: () => ({ provider: 'p', model: 'm' }) } }
  await service.onPreStep(
    { agent, messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: '我想听听你对这套机制的深层看法，顺便评估一下值不值得做' }], source: { kind: 'user' } }] },
    async () => ({ kind: 'enter', messages: [] }),
  )
  assert.equal(service.payload().plans.length, 0)
  assert.ok(calls.length >= 1, '语义判定允许花一次低档调用')
})

test('二次研判：首次把握 0.6，第二次高档确认任务 → 建计划', async () => {
  const a = await assessTask('把方案整理成一页说明', {
    modelKey: 'p/m',
    callModel: async () => ({ ok: true, text: JSON.stringify({ intentKind: 'task', intentConfidence: 0.6, complex: true, ask: false }) }),
    callModelHigh: async () => ({
      ok: true,
      text: JSON.stringify({ intentKind: 'task', intentConfidence: 0.9, complex: true, ask: true, questions: [{ question: '交付成什么形式？', options: ['文档', '网页'], recommended: 0 }] }),
    }),
  })
  assert.equal(a.triage.kind, 'complex')
  assert.equal(a.intent.kind, 'ask')
})

test('二次研判：第二次说是讨论 → 不建计划', async () => {
  const a = await assessTask('把方案整理成一页说明', {
    modelKey: 'p/m',
    callModel: async () => ({ ok: true, text: JSON.stringify({ intentKind: 'task', intentConfidence: 0.6, complex: true, ask: false }) }),
    callModelHigh: async () => ({ ok: true, text: JSON.stringify({ intentKind: 'discussion', intentConfidence: 0.9, complex: false, ask: false }) }),
  })
  assert.equal(a.triage.kind, 'simple')
  assert.equal(a.intent.kind, 'meta')
})

test('二次研判：第二次仍不确定 → 保守不建计划', async () => {
  const a = await assessTask('把方案整理成一页说明', {
    modelKey: 'p/m',
    callModel: async () => ({ ok: true, text: JSON.stringify({ intentKind: 'task', intentConfidence: 0.6, complex: true, ask: false }) }),
    callModelHigh: async () => ({ ok: true, text: JSON.stringify({ intentKind: 'task', intentConfidence: 0.6, complex: true, ask: false }) }),
  })
  assert.equal(a.triage.kind, 'simple')
  assert.equal(a.intent.kind, 'meta')
})

test('语境参考：最近用户消息会进入会诊提示词', async () => {
  let captured = ''
  await assessTask('把方案整理成一页说明', {
    modelKey: 'p/m',
    context: '之前问过：这套机制怎么运转的',
    callModel: async (prompt) => {
      captured = prompt
      return { ok: true, text: JSON.stringify({ intentKind: 'task', intentConfidence: 0.9, complex: true, ask: false }) }
    },
  })
  assert.match(captured, /语境参考/)
  assert.match(captured, /这套机制怎么运转/)
})
