// 误触发修复回归（9.1.0）：讨论/提问/确认不得被当成任务建计划。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { isDiscussionOnly } from '../lib/triage/rules.js'
import { assessTask } from '../lib/triage/classify.js'
import { WorkplanService } from '../lib/service.js'

const META = [
  '五个部件具体如何协作的？',
  '期望值部件具体实现逻辑是什么？',
  '你说的期望值  这个部件  具体实现逻辑是什么？',
  '此插件的现在的智能识别子任务的复杂程度的设计和逻辑，是最好的方式吗？',
  '这个方案有什么问题？',
  '怎么修复这个bug？',
  '已开启',
  '同意 + B',
]

const TASKS = [
  '帮我做个数据分析报告。对以上内容有任何不清楚的地方必须先询问用户得到明确答复后才能开始！',
  '按两步完成这个任务：1. 读取 README.md 2. 写入 out.md',
  '修复这个 bug 并跑测试',
  '帮我写一份报告？',
  '能不能帮我生成一份报告？',
]

test('讨论/提问/确认：规则判定为"不是任务"', () => {
  for (const text of META) assert.equal(isDiscussionOnly(text), true, text)
  for (const text of TASKS) assert.equal(isDiscussionOnly(text), false, text)
})

test('讨论/提问：assessTask 直接返回 simple+meta，一次模型都不调用', async () => {
  let calls = 0
  const deps = {
    modelKey: 'p/m',
    callModel: async () => {
      calls += 1
      return { ok: true, text: '{"complex":true,"ask":false,"questions":[],"reason":"x"}' }
    },
  }
  for (const text of META) {
    const assessment = await assessTask(text, deps)
    assert.equal(assessment.triage.kind, 'simple', text)
    assert.equal(assessment.intent.kind, 'meta', text)
    assert.equal(assessment.source, 'rule', text)
  }
  assert.equal(calls, 0, '讨论类消息不允许花模型调用')
})

test('真任务：仍然会进入会诊（模型被调用）', async () => {
  let calls = 0
  const assessment = await assessTask(TASKS[0], {
    modelKey: 'p/m',
    callModel: async () => {
      calls += 1
      return { ok: true, text: '{"complex":true,"ask":true,"questions":[],"reason":"需要先确认"}' }
    },
  })
  assert.ok(calls >= 1)
  assert.equal(assessment.intent.kind, 'ask')
})

function fakeCtx(calls) {
  const cwd = mkdtempSync(join(tmpdir(), 'wp-disc-'))
  return {
    cwd,
    ctx: {
      llm: {
        stream: async function* (request) {
          calls.push(request)
          const prompt = request.messages?.[0]?.content?.[0]?.text ?? ''
          const text = prompt.includes('任务会诊器')
            ? '{"complex":true,"ask":true,"questions":[],"reason":"需要先确认"}'
            : '{"ok":true}'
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
        if (key === 'userQuestions') return { ask: async () => ({ answers: [] }) }
        if (key === 'subagents') {
          return {
            startActivation: async () => ({
              childId: 'c',
              result: Promise.resolve({ output: [], stopReason: 'completed' }),
              dispose: async () => {},
            }),
            interrupt: () => {},
          }
        }
        return undefined
      },
      logger: { warn: () => {} },
    },
  }
}

test('服务层：讨论消息不建计划、不调用模型', async () => {
  const calls = []
  const { ctx, cwd } = fakeCtx(calls)
  const service = new WorkplanService(ctx, { storeDir: mkdtempSync(join(tmpdir(), 'wp-disc-s-')), autoRun: false, cacheFile: null })
  const agent = { id: 'a1', session: { id: 's1', header: {} }, model: { current: () => ({ provider: 'p', model: 'm' }) } }
  await service.onPreStep(
    { agent, messages: [{ id: 'm-meta', role: 'user', content: [{ type: 'text', text: '期望值部件具体实现逻辑是什么？' }], source: { kind: 'user' } }] },
    async () => ({ kind: 'enter', messages: [] }),
  )
  assert.equal(service.payload().plans.length, 0)
  assert.equal(calls.length, 0)
  assert.equal(cwd.length > 0, true)
})

test('服务层：真任务仍然建计划（闸门没有误杀）', async () => {
  const calls = []
  const { ctx } = fakeCtx(calls)
  const service = new WorkplanService(ctx, { storeDir: mkdtempSync(join(tmpdir(), 'wp-disc-s-')), autoRun: false, cacheFile: null })
  const agent = { id: 'a1', session: { id: 's1', header: {} }, model: { current: () => ({ provider: 'p', model: 'm' }) } }
  await service.onPreStep(
    {
      agent,
      messages: [
        {
          id: 'm-task',
          role: 'user',
          content: [{ type: 'text', text: '帮我做个数据分析报告。对以上内容有任何不清楚的地方必须先询问用户得到明确答复后才能开始！' }],
          source: { kind: 'user' },
        },
      ],
    },
    async () => ({ kind: 'enter', messages: [] }),
  )
  const plans = service.payload().plans
  assert.equal(plans.length, 1)
  assert.ok(calls.length >= 1)
})
test('英文提问不误触发，英文任务不误杀', () => {
  assert.equal(isDiscussionOnly('How does the effort component work?'), true)
  assert.equal(isDiscussionOnly('Why did the plugin create a plan?'), true)
  assert.equal(isDiscussionOnly('Can you fix the false trigger?'), false)
  assert.equal(isDiscussionOnly('Please write a short report about this directory'), false)
  assert.equal(isDiscussionOnly('Fix the bug and run tests'), false)
})

test('待确认计划：极短确认语（同意）也会被吸收，不会卡住', async () => {
  const calls = []
  const { ctx } = fakeCtx(calls)
  const service = new WorkplanService(ctx, { storeDir: mkdtempSync(join(tmpdir(), 'wp-disc-s-')), autoRun: false, cacheFile: null })
  const agent = { id: 'a1', session: { id: 's1', header: {} }, model: { current: () => ({ provider: 'p', model: 'm' }) } }
  const task = '帮我做个数据分析报告。对以上内容有任何不清楚的地方必须先询问用户得到明确答复后才能开始！'
  await service.onPreStep(
    { agent, messages: [{ id: 'm-ask', role: 'user', content: [{ type: 'text', text: task }], source: { kind: 'user' } }] },
    async () => ({ kind: 'enter', messages: [] }),
  )
  const plan = service.planDetail(service.payload().plans[0].planId)
  assert.equal(plan.state, 'awaiting-confirm')
  await service.onPreStep(
    { agent, messages: [{ id: 'm-yes', role: 'user', content: [{ type: 'text', text: '同意' }], source: { kind: 'user' } }] },
    async () => ({ kind: 'enter', messages: [] }),
  )
  const after = service.planDetail(plan.planId)
  assert.equal(after.state, 'ready')
  assert.match(after.task, /【用户补充确认】/)
  assert.match(after.task, /同意/)
})
