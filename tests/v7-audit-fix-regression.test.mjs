import test from 'node:test'
import assert from 'node:assert/strict'

import { OpenRouterCatalog } from '../src/catalog.js'
import { createWorkplanRuntime } from '../src/runtime.js'
import { activeReviewReserve, budgetFor, emptyUsage, remainingFor, UsageLedger } from '../src/usage.js'
import { capability, makeAgent, makeCtx, makeSession, populatedCatalog } from './v7-helper.mjs'

// 本文件覆盖 7.3.1 全面排查后的修复项，每条用例对应报告里的一个问题编号。
// 目标：把「为什么会出现事故」钉死在用例里，避免以后改回旧口径。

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

// P1：估算与实耗口径不一致，导致子代理在远未超限时被闸门掐死。
// 这里原样复刻事故数据：input 90267 / output 29612 / cacheRead 1430784，
// 旧口径按全价估算下一次输入（83,004 token），434,160 > 400,000 直接误杀；
// 修正后按缓存命中折算，只需 367,521，不再误杀。
test('P1 记账口径统一：按缓存命中折算后，同样的真实用量不会再被闸门误杀', () => {
  const ledger = new UsageLedger()
  const record = { plan: { complexity: 'complex' }, budget: budgetFor('complex'), usage: emptyUsage() }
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
  assert.equal(record.usage.roleBilledTokens.executor, usedBefore + ticket.reserved)
})

// P2：被放行的「最后一次交付」原本只多给一次额度，不告诉子代理要收尾，
// 它会把票当普通干活机会用掉，最后交不出正文。现在请求末尾会追加收尾指令，
// 且如果这次什么都没写出来，机会会被归还。
test('P2 最后一次交付会追加收尾指令，没产出正文时归还机会', async () => {
  const { runtime } = setup()
  const record = { plan: { complexity: 'complex' }, budget: budgetFor('complex'), usage: emptyUsage() }
  record.usage.requests = 1
  record.usage.billedTokens = 380000
  record.usage.totalTokens = 380000
  record.usage.roleTokens = { executor: 380000 }
  record.usage.roleBilledTokens = { executor: 380000 }

  const childId = 'child-final-directive'
  runtime.scheduler.attach(childId, record, 'executor')

  // 宿主把同一个 options 对象交给上游读取，插件在原对象上改写 messages。
  const options = {
    sessionId: childId,
    provider: 'openrouter',
    model: 'vendor/a:free',
    maxTokens: 16384,
    messages: [{ role: 'user', content: 'x'.repeat(80000) }],
  }
  const originalFirst = options.messages[0]
  let upstreamMessages = null
  for await (const _chunk of runtime.onStream(options, async function* () {
    upstreamMessages = options.messages
    yield { type: 'finish', reason: { kind: 'stop' } }
  })) { /* drain */ }

  assert.ok(Array.isArray(upstreamMessages), '上游应读到被改写后的 messages')
  assert.match(JSON.stringify(upstreamMessages), /最终答复/, '末尾应追加收尾指令')
  assert.equal(upstreamMessages[0], originalFirst, '前缀消息必须原封不动')
  assert.match(String(upstreamMessages[upstreamMessages.length - 1]?.content?.[0]?.text ?? ''), /最后一次可用额度/)
  // 指令追加在末尾：前缀原封不动，宿主的提示缓存不会因此失效。
  assert.equal(upstreamMessages.length, 2)

  // 放行的请求没写出任何可见正文 → 这次机会归还，子代理还能再交一次卷。
  assert.equal(record.usage.finalAnswerGranted, false, '没有正文时必须归还最终答复机会')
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
  const record = { plan: { complexity: 'complex' }, budget: budgetFor('complex'), usage: emptyUsage() }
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
  const reviewRecord = { plan: { complexity: 'complex' }, budget: budgetFor('complex'), usage: emptyUsage() }
  reviewRecord.usage.requests = 1
  reviewRecord.usage.billedTokens = 100000
  reviewRecord.usage.totalTokens = 100000
  reviewRecord.usage.roleTokens = { review: 20000 }
  reviewRecord.usage.roleBilledTokens = { review: 20000 }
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

// P4：子代理对话从不压缩，上下文越滚越大。全面压缩会破坏宿主提示缓存，
// 因此只做安全子集——裁剪超大的工具输出；估算与实际发送用同一份内容。
test('P4 超大工具输出被裁剪，普通长消息与调用配对保持不变', async () => {
  const { runtime } = setup()
  const record = { plan: { complexity: 'complex' }, budget: budgetFor('complex'), usage: emptyUsage() }
  record.usage.requests = 1
  record.usage.billedTokens = 1000
  record.usage.totalTokens = 1000
  record.usage.roleTokens = { executor: 1000 }
  record.usage.roleBilledTokens = { executor: 1000 }

  const childId = 'child-long-tool'
  runtime.scheduler.attach(childId, record, 'executor')

  const huge = 'HEAD-MARKER' + 'y'.repeat(40000) + 'TAIL-MARKER'
  const longUser = 'z'.repeat(40000)
  const messages = [
    { role: 'user', content: longUser },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'call-1', name: 'bash' }] },
    { role: 'tool', toolCallId: 'call-1', content: [{ type: 'text', text: huge }] },
  ]
  const originalMessages = messages
  const options = {
    sessionId: childId,
    provider: 'openrouter',
    model: 'vendor/a:free',
    maxTokens: 4096,
    messages,
  }
  let upstreamMessages = null
  for await (const _chunk of runtime.onStream(options, async function* () {
    upstreamMessages = options.messages
    yield { type: 'finish', reason: { kind: 'stop' } }
  })) { /* drain */ }

  const toolText = String(upstreamMessages[2].content[0].text)
  assert.ok(toolText.length < huge.length, '超大工具输出应被裁剪')
  assert.ok(toolText.length <= 12000 + 40, `裁剪后的长度应受控，实际 ${toolText.length}`)
  assert.match(toolText, /^HEAD-MARKER/)
  assert.match(toolText, /TAIL-MARKER$/)
  assert.equal(upstreamMessages[0].content, longUser, '普通长消息不受影响')
  assert.equal(upstreamMessages[1].content[0].type, 'tool-call', '工具调用块保持不变')
  assert.equal(upstreamMessages[2].toolCallId, 'call-1', '工具结果与调用的配对不得被破坏')
  assert.equal(originalMessages[2].content[0].text.length, huge.length, '不得就地改写宿主传入的消息')
})
