import test from 'node:test'
import assert from 'node:assert/strict'

import { OpenRouterCatalog } from '../src/catalog.js'
import { createWorkplanRuntime } from '../src/runtime.js'
import { activeReviewReserve, budgetFor, emptyUsage, remainingFor, UsageLedger } from '../src/usage.js'
import { capability, makeAgent, makeCtx, makeSession, populatedCatalog } from './v7-helper.mjs'

// 本文件覆盖 7.3.1 全面排查后的修复项，每条用例对应报告里的一个问题编号。
// 目标：把「为什么会出现事故」钉死在用例里，避免以后改回旧口径。
//
// 重要：请求对象必须照抄宿主的真实形状——dsh-agent-loop 的 buildRequest() 用
// Object.freeze 冻结整个请求，消息逐条 deepFreeze。用可写对象写的用例会掩盖
// 「插件改写请求 → TypeError → 上游调用 0 次」这类致命问题。

function setup(input = {}) {
  const session = makeSession()
  const agent = makeAgent(session)
  const ctx = makeCtx({ ...input, sessions: [session] })
  const catalog = populatedCatalog(
    OpenRouterCatalog,
    input.capabilities ?? [capability('vendor/a:free'), capability('vendor/b:free')],
  )
  const runtime = createWorkplanRuntime(ctx, {
    cwd: '/tmp',
    autoDispatch: input.autoDispatch === true,
    catalog,
    minRequestIntervalMs: 1,
  })
  ctx.toolResultObserver = (exec, result) => runtime.onToolResult(exec, result)
  return { session, agent, ctx, runtime }
}

// 照抄宿主 buildRequest() 的形状：请求与消息全部冻结。
function frozenRequest({ sessionId, messages = [], maxTokens = 16384, provider = 'openrouter', model = 'vendor/a:free' }) {
  const frozenMessages = messages.map((message) => Object.freeze({
    ...message,
    content: Array.isArray(message.content)
      ? Object.freeze(message.content.map((block) => Object.freeze({ ...block })))
      : message.content,
  }))
  return Object.freeze({
    provider,
    model,
    maxTokens,
    messages: Object.freeze(frozenMessages),
    sessionId,
  })
}

function recordWith(usagePatch = {}) {
  const record = { plan: { complexity: 'complex' }, budget: budgetFor('complex'), usage: emptyUsage() }
  Object.assign(record.usage, usagePatch)
  return record
}

// P1：估算与实耗口径不一致，导致子代理在远未超限时被闸门掐死。
// 这里原样复刻事故数据：input 90267 / output 29612 / cacheRead 1430784，
// 旧口径按全价估算下一次输入（83,004 token），434,160 > 400,000 直接误杀；
// 修正后按缓存命中折算，只需 367,521，不再误杀。
test('P1 记账口径统一：按缓存命中折算后，同样的真实用量不会再被闸门误杀', () => {
  const ledger = new UsageLedger()
  const record = recordWith()
  ledger.attach('child-incident', record, 'executor')

  const first = ledger.begin({
    sessionId: 'child-incident',
    messages: [],
    maxTokens: 16384,
    provider: 'deepseek',
    model: 'deepseek-chat',
  })
  ledger.observe(first, {
    inputTokens: 90267,
    outputTokens: 29612,
    cacheReadTokens: 1430784,
    totalTokens: 1550663,
  })
  ledger.finish(first)

  // 实际计费公式不变：input + output + cacheWrite + ceil(cacheRead * 0.15)
  assert.equal(record.usage.billedTokens, 334497)
  assert.equal(record.usage.roleBilledTokens.executor, 334497)

  const usedBefore = record.usage.roleBilledTokens.executor
  const options = {
    sessionId: 'child-incident',
    messages: [{ role: 'user', content: 'x'.repeat(332000) }],
    maxTokens: 16384,
    provider: 'deepseek',
    model: 'deepseek-chat',
  }

  const preview = ledger.preflight(options)
  assert.equal(preview.allowed, true, '折算后应放行')
  assert.equal(preview.inputTokens, 83004, '输入估算应与旧口径一致')
  assert.ok(preview.inputCost < preview.inputTokens, '输入成本应按缓存命中比例折算')

  // 旧口径（全价）会超限并误杀；新口径不会。两句都写死，防止口径回退。
  assert.ok(usedBefore + preview.inputTokens + preview.output > 400000, '全价口径下确实会被误杀')
  assert.ok(usedBefore + preview.inputCost + preview.output <= 400000, '折算口径下应放行')

  const ticket = ledger.begin(options)
  assert.ok(ticket, '不应再被误杀')
  assert.ok(ticket.reserved < 40000, `折算后本次预留应显著变小，实际 ${ticket.reserved}`)
  assert.equal(ticket.finalAnswer, false, '这次必须被当作普通请求放行，而不是被降级成最后一次交付')
})

// P2：被放行的「最后一次交付」原本只多给一次额度，不告诉子代理要收尾。
// 现在额度用尽时，收尾指令会写进子代理的会话，它下一次请求就能看到。
// 注意：宿主冻结了请求对象，指令不能塞进 llm/stream 的请求里。
test('P2 最后一次交付：收尾指令写进子代理会话，冻结请求照常发往上游', async () => {
  const { runtime } = setup()
  // 执行份额已用尽（500,000 − 复盘预留 100,000 − 已用 400,000 = 0），总硬上限还有余量。
  const record = recordWith({ requests: 1, billedTokens: 400000, totalTokens: 400000, roleTokens: { executor: 400000 }, roleBilledTokens: { executor: 400000 } })

  const childId = 'child-final-directive'
  const childSession = makeSession(childId)
  childSession.header.origin = 'subagent'
  runtime.scheduler.attach(childId, record, 'executor')
  runtime.engine.children.set(childId, {
    childId,
    record,
    session: childSession,
    row: { subtaskId: 'T1', status: 'in_progress', progress: 10 },
    subtask: { id: 'T1', kind: 'execute' },
    steps: 1,
  })

  // 额度已用尽 → pre-step 时把收尾指令写进子代理的会话。
  await runtime.onPreStep(
    { agent: { session: childSession }, step: 2, turn: 1, messages: [] },
    async () => ({ kind: 'enter', messages: [] }),
  )
  const appended = childSession.events.filter((event) => event.type === 'user/message')
  assert.equal(appended.length, 1, '应向子代理会话追加一条收尾指令')
  assert.match(String(appended[0].data?.content?.[0]?.text ?? ''), /最终答复/)

  // 冻结的请求不得被插件改写：上游必须真的被调用，且抛不出 TypeError。
  const request = frozenRequest({
    sessionId: childId,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'x'.repeat(80000) }] }],
  })
  let upstream = 0
  for await (const _chunk of runtime.onStream(request, async function* () {
    upstream += 1
    yield { type: 'text-delta', text: '最终结论：已完成核实，证据见下。' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })) { /* drain */ }
  assert.equal(upstream, 1, '冻结请求必须照常发往上游')
  assert.equal(Object.isFrozen(request), true, '插件不得解冻宿主请求对象')
})

// P0-1 的直接守门：宿主冻结请求对象，任何改写都会抛 TypeError 并让请求发不出去。
test('P0-1 冻结的宿主请求对象不得被改写：请求照常发出，不抛 TypeError', async () => {
  const { runtime } = setup()
  const record = recordWith()
  runtime.scheduler.attach('child-frozen', record, 'executor')

  const request = frozenRequest({
    sessionId: 'child-frozen',
    messages: [{ role: 'user', content: [{ type: 'text', text: '正常干活' }] }],
  })
  let upstream = 0
  for await (const _chunk of runtime.onStream(request, async function* () {
    upstream += 1
    yield { type: 'finish', reason: { kind: 'stop' } }
  })) { /* drain */ }
  assert.equal(upstream, 1, '上游必须被调用一次')
  assert.equal(Object.isFrozen(request.messages), true, '消息数组必须保持冻结')
})

// P4：子代理上下文膨胀。宿主自带工具结果裁剪已在处理，插件侧不再改写请求；
// 这里守住「插件不碰请求、超大工具输出原样通过、上游照常被调用」。
test('P4 插件不改写宿主请求：超大工具输出原样通过，上游照常被调用', async () => {
  const { runtime } = setup()
  const record = recordWith()
  runtime.scheduler.attach('child-long-tool', record, 'executor')

  const huge = 'HEAD-MARKER' + 'y'.repeat(40000) + 'TAIL-MARKER'
  const longUser = 'z'.repeat(40000)
  const request = frozenRequest({
    sessionId: 'child-long-tool',
    messages: [
      { role: 'user', content: [{ type: 'text', text: longUser }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'call-1', name: 'bash' }] },
      { role: 'tool', toolCallId: 'call-1', content: [{ type: 'text', text: huge }] },
    ],
  })
  let upstream = 0
  for await (const _chunk of runtime.onStream(request, async function* () {
    upstream += 1
    yield { type: 'finish', reason: { kind: 'stop' } }
  })) { /* drain */ }

  assert.equal(upstream, 1, '上游必须被调用一次')
  assert.equal(request.messages[2].content[0].text.length, huge.length, '工具输出不得被插件裁剪')
  assert.equal(request.messages[0].content[0].text, longUser, '普通长消息不受影响')
  assert.equal(request.messages[1].content[0].type, 'tool-call', '工具调用块保持不变')
  assert.equal(request.messages[2].toolCallId, 'call-1', '工具结果与调用的配对不得被破坏')
})

// P3：复盘预留是给复盘行的额度。复盘行因上游失败从未启动时，
// 这部分额度对谁都没有意义，应当还给执行者，而不是白白占着执行份额。
test('P3 复盘行从未启动时，复盘预留额度归还给执行者', async () => {
  const { session, agent, runtime } = setup({
    results: [
      { stopReason: 'error', diagnostic: '', output: [] },
      { stopReason: 'error', diagnostic: '', output: [] },
    ],
  })
  await runtime.dispatch(session, agent, { task: '全方位重构插件并验证真实根因', mode: 'async' })
  const record = runtime.engine.record(session)
  assert.ok(record)
  await record.dispatchPromise

  assert.equal(record.budget.reviewReserveTokens, 100000, '名义复盘预留应为 20%')
  const review = record.statuses.find((row) => row.kind === 'review')
  assert.ok(review, '复杂计划应带一个独立复盘行')
  assert.equal(review.status, 'blocked')
  assert.equal(review.blockedKind, 'dependency', '依赖受阻应单独标记')
  assert.equal(review.startedAt, null, '从未启动的行不算启动过')

  assert.equal(record.budget.activeReviewReserveTokens, 0, '复盘行跑不起来时预留必须回收')
  assert.equal(activeReviewReserve(record.budget), 0, '回收后执行者可用额度按回收值计算')
})

// P5：引擎算输出上限、账本算闸门、看板算可用额度必须是同一个口径。
test('P5 额度口径单一来源：remainingFor 与账本闸门在同一条边界上判定一致', () => {
  const ledger = new UsageLedger()
  const record = recordWith()
  // 还没有产生过请求 → 没有「最后一次交付」的兜底放行，闸门判定是纯粹的额度判定。
  record.usage.requests = 0
  record.usage.billedTokens = 100000
  record.usage.totalTokens = 100000
  record.usage.roleTokens = { executor: 50000 }
  record.usage.roleBilledTokens = { executor: 50000 }
  ledger.attach('child-quota', record, 'executor')

  const remaining = remainingFor(record, 'executor')
  assert.equal(remaining, 350000, '执行份额 = 总上限 - 复盘预留 - 已用执行额，并与计划剩余取更紧者')
  assert.equal(remainingFor(record, 'root'), 400000, '计划剩余额度应独立于角色份额')

  const ticket = ledger.begin({ sessionId: 'child-quota', messages: [], maxTokens: remaining })
  assert.ok(ticket, '恰好用尽份额应放行')
  ledger.finish(ticket, { refund: true })

  assert.throws(
    () => ledger.begin({ sessionId: 'child-quota', messages: [], maxTokens: remaining + 1 }),
    (error) => {
      assert.match(error.message, /执行阶段 Token 份额不足/)
      assert.match(error.message, /执行上限 400000/)
      assert.match(error.message, /总上限 500000/)
      assert.match(error.message, /未发送新请求/)
      assert.equal(error.code, 'WORKPLAN_BUDGET_EXCEEDED')
      return true
    },
  )

  // 复盘角色走同一套口径：min(计划剩余, 复盘预留份额)。
  const reviewRecord = recordWith({ requests: 1, billedTokens: 100000, totalTokens: 100000, roleTokens: { review: 20000 }, roleBilledTokens: { review: 20000 } })
  ledger.attach('child-review', reviewRecord, 'review')

  const reviewRemaining = remainingFor(reviewRecord, 'review')
  assert.equal(reviewRemaining, 80000)
  const reviewTicket = ledger.begin({ sessionId: 'child-review', messages: [], maxTokens: reviewRemaining })
  assert.ok(reviewTicket, '恰好用尽复盘份额应放行')
  ledger.finish(reviewTicket, { refund: true })
  assert.throws(
    () => ledger.begin({ sessionId: 'child-review', messages: [], maxTokens: reviewRemaining + 1 }),
    /独立复盘的预留 Token 已用完/,
  )
})

// P1-4：引擎给的输出上限与账本闸门必须用同一把尺子：
// 上一次请求的输入估算 + 本轮新增的上下文量（助手输出、工具结果）。
test('P5 引擎输出上限与账本闸门同一把尺子：上下文增长后预留不超剩余份额', async () => {
  const { runtime } = setup()
  const record = recordWith({ requests: 1, billedTokens: 100000, totalTokens: 100000, roleTokens: { executor: 50000 }, roleBilledTokens: { executor: 50000 } })
  runtime.scheduler.attach('child-cap', record, 'executor')
  // 子代理必须在册：工具结果的上下文增量由插件在册状态登记。
  runtime.engine.children.set('child-cap', {
    childId: 'child-cap',
    record,
    session: makeSession('child-cap'),
    row: { subtaskId: 'T1', status: 'in_progress', progress: 10 },
    subtask: { id: 'T1', kind: 'execute' },
    steps: 1,
  })
  const usage = runtime.scheduler.usage

  // 第一次请求建立基线。
  for await (const _chunk of runtime.onStream(
    frozenRequest({ sessionId: 'child-cap', messages: [{ role: 'user', content: [{ type: 'text', text: 'x'.repeat(40000) }] }] }),
    async function* () {
      yield { type: 'usage', usage: { inputTokens: 10000, outputTokens: 100, cacheReadTokens: 0, totalTokens: 10100 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  )) { /* drain */ }

  const baseline = usage.estimateNextInputCost('child-cap', 'openrouter', 'vendor/a:free')
  assert.ok(baseline > 0, '第一次请求后应留下输入估算基线')

  // 工具结果是上下文增长的主要来源。
  runtime.onToolResult(
    { callId: 'c1', name: 'bash', arguments: { command: 'ls' }, agent: { session: { id: 'child-cap' } } },
    { isError: false, meta: { exitCode: 0 }, content: [{ type: 'text', text: 'y'.repeat(40000) }] },
  )

  const afterGrowth = usage.estimateNextInputCost('child-cap', 'openrouter', 'vendor/a:free')
  assert.ok(afterGrowth > baseline, '本轮新增的上下文必须计入估算，否则引擎会高估自己的额度')

  const config = await runtime.onRequest(
    { agent: { session: { id: 'child-cap' } } },
    async () => ({ provider: 'openrouter', model: 'vendor/a:free' }),
  )
  const remaining = remainingFor(record, 'executor')
  assert.ok(
    afterGrowth + config.maxTokens <= remaining,
    `引擎给的输出上限不得让本次预留超过剩余份额：${afterGrowth} + ${config.maxTokens} > ${remaining}`,
  )
})

// P1-3：归还「最后一次交付」的机会必须封顶，否则同一个机会能被反复放行、白烧额度。
test('P1-3 最后一次交付的机会最多归还一次，恢复「总共只放行一次」的语义', () => {
  const ledger = new UsageLedger()
  const record = recordWith({ requests: 1, billedTokens: 400000, totalTokens: 400000, roleTokens: { executor: 400000 }, roleBilledTokens: { executor: 400000 } })
  ledger.attach('child-refund', record, 'executor')

  const options = { sessionId: 'child-refund', messages: [], maxTokens: 16384 }
  const first = ledger.begin(options)
  assert.equal(first.finalAnswer, true, '执行份额用尽时应放行最后一次交付')
  ledger.finish(first, { refund: true })
  assert.equal(record.usage.finalAnswerGranted, false, '完全没有产生用量时应归还机会')
  assert.equal(record.usage.finalAnswerRefunds, 1)

  // 第二次同样没有产生用量：不再归还，机会视为已用完。
  const second = ledger.begin(options)
  assert.equal(second.finalAnswer, true)
  ledger.finish(second, { refund: true })
  assert.equal(record.usage.finalAnswerGranted, true, '归还次数已达上限，机会不得再次归还')
  assert.throws(
    () => ledger.begin(options),
    /最终答复机会已用完/,
  )
})
