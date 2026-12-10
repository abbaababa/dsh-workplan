// v9 自动触发单测：用户消息进来时，插件要自己判断难易并自动建计划。
// 背景：真实会话里插件提示"复杂任务先调 dsh_workplan_plan"，但主代理没调用，
// 结果整个复杂任务完全没有走计划引擎——这是设计缺口，靠这个测试锁住。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../lib/host.js'
import { latestUserText } from '../lib/service.js'

function fakeCtx(modelText, askImpl, responder) {
  const handlers = {}
  const tools = new Map()
  const streamCalls = []
  const ctx = {
    get: (key) => (key === 'userQuestions' && askImpl ? { ask: askImpl } : undefined),
    effect(fn) {
      fn()
      return () => {}
    },
    inject(deps, callback) {
      if (deps.includes('webServer')) callback(ctx)
    },
    on(event, handler) {
      handlers[event] = handler
      return () => {}
    },
    systemPrompt: { section: () => () => {}, context: () => () => {} },
    tools: { register: (definition) => { tools.set(definition.name, definition); return () => {} } },
    llm: {
      stream(options) {
        streamCalls.push(options)
        return (async function* generate() {
          const text = responder ? responder(options) : (modelText ?? '{"kind":"complex","confidence":0.8,"reason":"需要多步"}')
          yield { type: 'text-delta', text }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
      resolveModelInfo: async () => null,
    },
    subagents: { startActivation: async () => { throw new Error('不应派发子代理') } },
    webServer: { register: () => () => {} },
  }
  return { ctx, handlers, tools, streamCalls }
}

const rootAgent = {
  id: 'session-1',
  session: { id: 'session-1', header: {} },
  model: { current: () => ({ provider: 'test', model: 'mock', reasoningEffort: 'high' }) },
}
const childAgent = {
  id: 'child-1',
  session: { id: 'child-1', header: { parentSession: 'session-1', origin: 'subagent' } },
  model: { current: () => ({ provider: 'test', model: 'mock' }) },
}

const userMessage = (text) => ({ role: 'user', content: [{ type: 'text', text }] })

const complexText = `请完成这次整理：
1. 读 /Users/open/Documents/Stocks/README.md 并总结三条要点
2. 把要点写成 /Users/open/Documents/Stocks/summary.md
3. 读回 summary.md 确认字数`

function boot(modelText, askImpl, responder) {
  const dir = mkdtempSync(join(tmpdir(), 'wp-auto-'))
  const fake = fakeCtx(modelText, askImpl, responder)
  const service = apply(fake.ctx, { storeDir: dir, modelRegistryFile: null, triageCacheFile: null })
  return { ...fake, service, dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

test('latestUserText：取最后一条真实用户消息，跳过合成提示', () => {
  const messages = [
    { role: 'user', content: [{ type: 'text', text: '第一个问题' }] },
    { role: 'assistant', content: [{ type: 'text', text: '回答' }] },
    { role: 'user', content: [{ type: 'text', text: '【工作计划】wp-1 状态 draft' }] },
    { role: 'user', content: [{ type: 'text', text: '真正的新任务内容' }] },
  ]
  assert.equal(latestUserText(messages), '真正的新任务内容')
  assert.equal(latestUserText([]), null)
  assert.equal(latestUserText('not-an-array'), null)
})

test('自动触发：复杂消息会自己建计划，并照常返回下一步决策', async () => {
  const app = boot()
  try {
    const handler = app.handlers['agent/pre-step']
    assert.equal(typeof handler, 'function', '必须注册 agent/pre-step 钩子')
    let nextCalled = false
    const decision = await handler({ agent: rootAgent, messages: [userMessage(complexText)] }, async () => {
      nextCalled = true
      return { kind: 'continue' }
    })
    assert.deepEqual(decision, { kind: 'continue' })
    assert.equal(nextCalled, true)

    const status = app.service.status('session-1')
    assert.equal(status.ok, true)
    assert.ok(status.value.progress.total >= 2, '应自动拆出至少 2 个子任务')
    assert.equal(app.streamCalls.length, 0, '显式清单不应触发模型判定')
  } finally {
    app.cleanup()
  }
})

test('自动触发：简单消息零成本跳过，不建计划也不调模型', async () => {
  const app = boot()
  try {
    const handler = app.handlers['agent/pre-step']
    await handler({ agent: rootAgent, messages: [userMessage('你好')] }, async () => ({ kind: 'continue' }))
    const status = app.service.status('session-1')
    assert.equal(status.ok, false, '不应有计划')
    assert.equal(app.streamCalls.length, 0)
  } finally {
    app.cleanup()
  }
})

test('自动触发：同一段话不会反复建计划', async () => {
  const app = boot()
  try {
    const handler = app.handlers['agent/pre-step']
    const payload = { agent: rootAgent, messages: [userMessage(complexText)] }
    await handler(payload, async () => ({ kind: 'continue' }))
    const first = app.service.status('session-1')
    const firstId = first.value.planId
    await handler(payload, async () => ({ kind: 'continue' }))
    const second = app.service.status('session-1')
    assert.equal(second.value.planId, firstId, '已有活计划时不应新建')
  } finally {
    app.cleanup()
  }
})

test('自动触发：子代理会话与短消息都不处理', async () => {
  const app = boot()
  try {
    const handler = app.handlers['agent/pre-step']
    await handler({ agent: childAgent, messages: [userMessage(complexText)] }, async () => ({ kind: 'continue' }))
    assert.equal(app.service.status('child-1').ok, false)
    await handler({ agent: rootAgent, messages: [userMessage('短')] }, async () => ({ kind: 'continue' }))
    assert.equal(app.service.status('session-1').ok, false)
  } finally {
    app.cleanup()
  }
})

test('自动触发：goal 外壳不同但任务相同，不会重复建计划', async () => {
  const app = boot()
  try {
    const handler = app.handlers['agent/pre-step']
    const first = '<goal_round>Objective: "@[报告](dsh-session:a) 中国股票002555三七互娱今天直到12月31日走势如何？请生成报告。</goal_round>'
    await handler({ agent: rootAgent, messages: [userMessage(first)] }, async () => ({ kind: 'continue' }))
    const id1 = app.service.status('session-1').value.planId
    const second = '<goal_round>Objective: "@[报告](dsh-session:b) 中国股票002555三七互娱今天直到12月31日走势如何？请生成报告。</goal_round>'
    await handler({ agent: rootAgent, messages: [userMessage(second)] }, async () => ({ kind: 'continue' }))
    const id2 = app.service.status('session-1').value.planId
    assert.equal(id2, id1, '同一任务（外壳不同）不得重复建计划')
  } finally {
    app.cleanup()
  }
})

test('先问再做：插件自己弹问题，拿到答复后才建计划并自动执行', async () => {
  let asked = null
  const app = boot(undefined, async (request) => {
    asked = request
    return { answers: [{ id: 'q1', selected: [], custom: '用历史行情技术指标，交付 iPhone 友好 HTML' }] }
  })
  try {
    const handler = app.handlers['agent/pre-step']
    const task = '中国股票002555三七互娱今天直到12月31日，每个交易日具体走势如何？请生成精美报告。对以上内容有任何不清楚的地方必须先询问用户得到用户明确答复后才能开始！'
    await handler({ agent: rootAgent, messages: [userMessage(task)] }, async () => ({ kind: 'continue' }))
    assert.ok(asked, '插件必须自己向用户提问')
    assert.equal(asked.questions.length >= 1, true)
    await new Promise((resolve) => setTimeout(resolve, 40))
    const status = app.service.status('session-1')
    assert.equal(status.ok, true)
    const plan = app.service.planDetail(status.value.planId)
    assert.match(plan.task, /用户补充确认/, '答复必须并进任务锚点')
    assert.match(plan.task, /历史行情技术指标/, '答复内容必须落在任务里')
    assert.ok(plan.records.T1.attempts >= 1, '确认后应自动开始执行')
  } finally {
    app.cleanup()
  }
})

test('先问再做：用户没答复（超时/不可用）时只留待确认计划，绝不执行', async () => {
  const app = boot(undefined, async () => {
    throw new Error('ASK_TIMEOUT')
  })
  try {
    const handler = app.handlers['agent/pre-step']
    const task = '中国股票002555三七互娱今天直到12月31日，每个交易日具体走势如何？请生成精美报告。对以上内容有任何不清楚的地方必须先询问用户得到用户明确答复后才能开始！'
    await handler({ agent: rootAgent, messages: [userMessage(task)] }, async () => ({ kind: 'continue' }))
    await new Promise((resolve) => setTimeout(resolve, 40))
    const status = app.service.status('session-1')
    assert.equal(status.ok, true)
    const plan = app.service.planDetail(status.value.planId)
    assert.ok(plan.pendingQuestions.length >= 1)
    assert.equal(plan.records.T1.attempts, 0, '未确认前不得执行')
  } finally {
    app.cleanup()
  }
})

test('只在该问的时候问：没有明确要求"先问"的模糊任务不弹问题，直接建计划', async () => {
  let asked = 0
  const app = boot(undefined, async () => {
    asked += 1
    return { answers: [] }
  })
  try {
    const handler = app.handlers['agent/pre-step']
    const task = '帮我整理一份关于新能源汽车行业的材料，看看有哪些值得关注的地方，给个初步判断'
    await handler({ agent: rootAgent, messages: [userMessage(task)] }, async () => ({ kind: 'continue' }))
    await new Promise((resolve) => setTimeout(resolve, 40))
    assert.equal(asked, 0, '没有明确要求先问时，绝不能自己弹问题')
    const status = app.service.status('session-1')
    assert.equal(status.ok, true, '应该照常建计划')
  } finally {
    app.cleanup()
  }
})

const intentResponder = (intentJson) => (options) => {
  const text = JSON.stringify(options.messages ?? [])
  if (text.includes('ask|meta|clear')) return intentJson
  return '{"kind":"complex","confidence":0.8,"reason":"需要多步"}'
}

test('语义判定：模型说是"元讨论"就不建计划（不靠关键词）', async () => {
  const app = boot(undefined, undefined, intentResponder('{"kind":"meta","reason":"在抱怨产品行为"}'))
  try {
    const handler = app.handlers['agent/pre-step']
    // 这句话里没有任何"插件/逻辑"关键词，规则兜底会判 clear；只有模型才能判成 meta
    await handler({ agent: rootAgent, messages: [userMessage('你最近怎么老是自作主张，我很不满意')] }, async () => ({ kind: 'continue' }))
    await new Promise((resolve) => setTimeout(resolve, 40))
    assert.equal(app.service.status('session-1').ok, false, '模型判定 meta 时不应建计划')
  } finally {
    app.cleanup()
  }
})

test('语义判定：模型说"要先问"，就用模型给出的问题问用户', async () => {
  const asked = []
  const app = boot(undefined, async (request) => {
    asked.push(...(request.questions ?? []).map((item) => item.question))
    return { answers: [{ id: 'q1', selected: [], custom: '整理 README.md' }] }
  }, intentResponder('{"kind":"ask","questions":["要整理哪个文件？"],"reason":"对象不明确"}'))
  try {
    const handler = app.handlers['agent/pre-step']
    await handler({ agent: rootAgent, messages: [userMessage('把那个东西整理一下，弄得好看点，别太乱')] }, async () => ({ kind: 'continue' }))
    await new Promise((resolve) => setTimeout(resolve, 40))
    assert.deepEqual(asked, ['要整理哪个文件？'])
    assert.equal(app.service.status('session-1').ok, true, '答完应继续建计划')
  } finally {
    app.cleanup()
  }
})

test('讨论插件自身的消息：不建计划、不执行', async () => {
  const app = boot()
  try {
    const handler = app.handlers['agent/pre-step']
    const meta = '此插件被你搞得逻辑混乱，用户自己又没有提出让你明确用户复杂任务不清楚的地方，此插件自说自话问用户一堆问题！'
    await handler({ agent: rootAgent, messages: [userMessage(meta)] }, async () => ({ kind: 'continue' }))
    assert.equal(app.service.status('session-1').ok, false, '元讨论不应建计划')
  } finally {
    app.cleanup()
  }
})

test('自动执行：像"干活"的任务，建完计划会自动开始跑', async () => {
  const app = boot()
  try {
    const handler = app.handlers['agent/pre-step']
    await handler({ agent: rootAgent, messages: [userMessage(complexText)] }, async () => ({ kind: 'continue' }))
    await new Promise((resolve) => setTimeout(resolve, 40))
    const status = app.service.status('session-1')
    assert.equal(status.ok, true)
    const plan = app.service.planDetail(status.value.planId)
    assert.ok(plan.notes.some((note) => note.includes('已自动开始执行')), '应记录自动执行')
    assert.ok(plan.records.T1.attempts >= 1, '应真的派发过子任务（测试里的假子代理会失败）')
  } finally {
    app.cleanup()
  }
})

test('澄清闸门：用户要求"先确认再开始"时，只建计划、绝不自动执行', async () => {
  const app = boot()
  try {
    const handler = app.handlers['agent/pre-step']
    const task = '帮我做一个行业分析：先确认再开始。对以上内容有任何不清楚的地方必须先询问用户得到明确答复后才能开始！'
    await handler({ agent: rootAgent, messages: [userMessage(task)] }, async () => ({ kind: 'continue' }))
    await new Promise((resolve) => setTimeout(resolve, 40))
    const status = app.service.status('session-1')
    assert.equal(status.ok, true)
    const plan = app.service.planDetail(status.value.planId)
    assert.ok(plan.pendingQuestions.length >= 1, '必须记录待确认问题')
    assert.equal(plan.records.T1.attempts, 0, '未确认前不得派发子任务')
    assert.match(app.service.notice('session-1'), /需要先向用户确认/)
  } finally {
    app.cleanup()
  }
})

test('自动执行：纯提问类任务只建计划，不自动派子代理', async () => {
  const app = boot('{"kind":"complex","confidence":0.8,"reason":"需要梳理"}')
  try {
    const handler = app.handlers['agent/pre-step']
    const question = '我想弄清楚新能源汽车行业未来三年的竞争格局，为什么会出现这种变化，背后的原因到底是什么，我一直很好奇这件事情的来龙去脉，希望能听到一个比较完整的说明，而不是一句话带过'
    await handler({ agent: rootAgent, messages: [userMessage(question)] }, async () => ({ kind: 'continue' }))
    await new Promise((resolve) => setTimeout(resolve, 40))
    const status = app.service.status('session-1')
    assert.equal(status.ok, true)
    const plan = app.service.planDetail(status.value.planId)
    assert.ok(
      plan.notes.some((note) => note.includes('未自动执行') || note.includes('需要先向用户确认')),
      '提问类/信息不全的任务应跳过自动执行',
    )
    assert.equal(plan.records.T1.attempts, 0)
  } finally {
    app.cleanup()
  }
})

test('自动触发：拿不准时用会话模型判定，判定为复杂才建计划', async () => {
  const app = boot('{"kind":"complex","confidence":0.7,"reason":"需要多步取数"}')
  try {
    const handler = app.handlers['agent/pre-step']
    const ambiguous = '帮我整理一份关于新能源汽车行业的材料，看看有哪些值得关注的地方，给个初步判断'
    await handler({ agent: rootAgent, messages: [userMessage(ambiguous)] }, async () => ({ kind: 'continue' }))
    assert.ok(app.streamCalls.length >= 1, '规则拿不准时应调用会话模型')
    assert.equal(app.streamCalls[0].reasoningEffort, 'high', '必须沿用会话指定的推理等级')
    const status = app.service.status('session-1')
    assert.equal(status.ok, true)
  } finally {
    app.cleanup()
  }
})
