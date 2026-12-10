import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { childAgentOptions, truncateStringIdempotent } from '../src/budget.js'
import { OpenRouterCatalog } from '../src/catalog.js'
import { buildChildPrompt, buildDeterministicPlan, detectTaskDomain, parseEvidence } from '../src/plan.js'
import { createWorkplanRuntime } from '../src/runtime.js'
import { RequestScheduler } from '../src/scheduler.js'
import { trimPlansPayload } from '../src/store.js'
import { budgetFor, emptyUsage } from '../src/usage.js'
import { capability, makeAgent, makeCtx, makeSession, populatedCatalog } from './v7-helper.mjs'

function setup(input = {}) {
  const session = makeSession(input.sessionId ?? 'fidelity-session')
  const agent = makeAgent(session, input.provider ?? 'openrouter', input.model ?? 'qwen/qwen4-max', input.effort ?? 'xhigh')
  const ctx = makeCtx({ ...input, sessions: input.sessions ?? [session] })
  const catalog = populatedCatalog(OpenRouterCatalog, input.capabilities ?? [
    capability('qwen/qwen4-max', {
      isFree: false,
      contextWindow: 1_000_000,
      maxOutputTokens: 131_072,
      reasoningEfforts: ['xhigh', 'high', 'low', 'none'],
    }),
    capability('vendor/a:free'),
  ])
  const runtime = createWorkplanRuntime(ctx, {
    cwd: input.cwd ?? '/tmp',
    autoDispatch: input.autoDispatch ?? false,
    catalog,
    minRequestIntervalMs: 1,
    dispatchWaitCapMs: input.dispatchWaitCapMs,
  })
  ctx.toolResultObserver = (exec, result) => runtime.onToolResult(exec, result)
  return { session, agent, ctx, runtime, catalog }
}

test('P1: root complex session preserves DSH native maxTokens (never clobbered to 3072) and heals 7.2.0 3072 headers', async () => {
  const { session, agent, ctx, runtime } = setup()
  ctx.llm.resolveModelInfo = async () => ({
    context: { contextWindow: 1_000_000 },
    defaultMaxTokens: 65536,
    reasoning: { efforts: [{ id: 'low' }, { id: 'high' }, { id: 'xhigh' }] },
  })
  await runtime.engine.createPlan(session, agent, '中国股票工商银行本周走势分析，用大白话讲明白', 0, { autoDispatch: false })

  // Simulate DSH requestProposal() after adapterDefaults.maxTokens === true: maxTokens omitted (undefined)
  const cfgOmitted = await runtime.onRequest({ agent }, async () => ({
    provider: 'openrouter',
    model: 'qwen/qwen4-max',
    reasoningEffort: 'xhigh',
  }))
  assert.equal('maxTokens' in cfgOmitted, false)

  // Simulate legacy 7.2.0 3072 header on resume -> self-heals to runtimeDefault (65536)
  runtime.engine.record(session).requestPolicy.outputPolicy = 'explicit-preference-v2'
  const healed = await runtime.onRequest({ agent }, async () => ({
    provider: 'openrouter',
    model: 'qwen/qwen4-max',
    reasoningEffort: 'xhigh',
    maxTokens: 3072,
  }))
  assert.equal(healed.maxTokens, 65536)
})

test('P2: high-cap reasoning model gives generous effort-tiered output ceilings (16384/12288/4096)', () => {
  const qwenMax = capability('qwen/qwen4-max', {
    isFree: false,
    contextWindow: 1_000_000,
    maxOutputTokens: 131_072,
    reasoningEfforts: ['xhigh', 'high', 'low', 'none'],
  })
  const runtimeInfo = { defaultMaxTokens: 65536, reasoning: { efforts: [{ id: 'low' }, { id: 'high' }, { id: 'xhigh' }] } }
  const profile = budgetFor('complex')

  const execMax = childAgentOptions({ provider: 'openrouter', model: qwenMax.id, role: 'execute', profile }, qwenMax, runtimeInfo, 'max')
  const reviewHigh = childAgentOptions({ provider: 'openrouter', model: qwenMax.id, role: 'review', profile }, qwenMax, runtimeInfo, 'high')
  const collectLow = childAgentOptions({ provider: 'openrouter', model: qwenMax.id, role: 'collect', profile }, qwenMax, runtimeInfo, 'low')

  assert.equal(execMax.reasoningEffort, 'xhigh')
  assert.equal(execMax.maxTokens, 16384)
  assert.equal(reviewHigh.reasoningEffort, 'high')
  assert.equal(reviewHigh.maxTokens, 12288)
  assert.equal(collectLow.reasoningEffort, 'low')
  assert.equal(collectLow.maxTokens, 4096)
})

test('P3: read-only and mutating tool calls both allow one safe continuation retry', async () => {
  const { session, agent, ctx, runtime } = setup()
  let call = 0
  ctx.subagents.startActivation = async (spec) => {
    ctx.activations.push(spec)
    call += 1
    if (call === 1) {
      runtime.onToolResult(
        { callId: 'ro-1', name: 'read', arguments: { path: 'data.json' }, agent: { session: { id: spec.childId } } },
        { isError: false, content: [{ type: 'text', text: '{"price":9.16}' }] },
      )
      return { childId: spec.childId, result: Promise.resolve({ stopReason: 'max-tokens', output: [{ type: 'reasoning', text: 'thinking' }] }), dispose: async () => {} }
    }
    return {
      childId: spec.childId,
      result: Promise.resolve({
        stopReason: 'completed',
        output: [{ type: 'text', text: '重试成功\n<!-- WORKPLAN_EVIDENCE:START -->\n{"status":"done","summary":"完成分析","artifacts":[],"acceptance":[{"criterion":"核实数据","result":"pass","evidence":"data.json 9.16"}]}\n<!-- WORKPLAN_EVIDENCE:END -->' }],
      }),
      dispose: async () => {},
    }
  }
  const ok = await runtime.dispatch(session, agent, { task: '只读梳理最近股票行情数据，不要修改任何文件', mode: 'wait' })
  assert.equal(ok.ok, true)
  assert.equal(ctx.activations.length, 2)
  assert.equal(ctx.activations[1].agentOptions.maxTokens, ctx.activations[0].agentOptions.maxTokens * 2)

  // Mutating tool call must NOT retry on max-tokens
  const mutSetup = setup({ sessionId: 'mut-no-retry' })
  mutSetup.ctx.subagents.startActivation = async (spec) => {
    mutSetup.ctx.activations.push(spec)
    mutSetup.runtime.onToolResult(
      { callId: 'w-1', name: 'write_file', arguments: { path: 'a.txt' }, agent: { session: { id: spec.childId } } },
      { isError: false, content: [{ type: 'text', text: 'written' }] },
    )
    return { childId: spec.childId, result: Promise.resolve({ stopReason: 'max-tokens', output: [{ type: 'reasoning', text: 'thinking' }] }), dispose: async () => {} }
  }
  const blocked = await mutSetup.runtime.dispatch(mutSetup.session, mutSetup.agent, { task: '编写一份使用说明文档', mode: 'wait' })
  assert.equal(blocked.ok, false)
  assert.equal(mutSetup.ctx.activations.length, 3, '改过文件也必须给续写机会（最多两次）')
  const continuationPrompt = JSON.stringify(mutSetup.ctx.activations[1].prompt)
  assert.match(continuationPrompt, /续写模式/)
  assert.match(continuationPrompt, /上一轮已经执行过的真实工具/)
  assert.equal(mutSetup.ctx.activations[1].agentOptions.reasoningEffort, 'low', '续写必须用低思考档把额度留给正文')
})

test('P4+P5+P6: full 3500-char subtask report survives parseEvidence, buildChildPrompt handoff, and dispatch output', async () => {
  const longReport = '工商银行(601398)近两周详细走势与双源核对分析：收盘价9.16元，分红节奏稳健，以下为逐日看点说明。' + '核心分析细节。'.repeat(500)
  const rawOutput = `${longReport}\n<!-- WORKPLAN_EVIDENCE:START -->\n{"status":"done","summary":"工商银行分析完成","artifacts":[],"acceptance":[{"criterion":"核实真实行情与通俗解释","result":"pass","evidence":"腾讯与新浪双源收盘 9.16 元一致"}]}\n<!-- WORKPLAN_EVIDENCE:END -->`
  const parsed = parseEvidence({ stopReason: 'completed', output: [{ type: 'text', text: rawOutput }] })
  assert.equal(parsed.summary, '工商银行分析完成')
  assert.ok(parsed.report.length > 3000)

  // Truncated trailing WORKPLAN_EVIDENCE marker preserves partial body and reports exact truncation reason
  const partialParsed = parseEvidence({
    stopReason: 'max-tokens',
    output: [{ type: 'text', text: `${longReport.slice(0, 600)}\n<!-- WORKPLAN_EVIDENCE:START -->\n{"status":"done"` }],
  })
  assert.equal(partialParsed.blocked, true)
  assert.equal(partialParsed.truncatedEvidence, true)
  assert.match(partialParsed.errorReason, /截断/)
  assert.ok(partialParsed.report.length >= 500)

  // Full dispatch end-to-end check: T2 receives T1's full report (>2000 chars) + intact evidenceBlock, and dispatch output includes full findings
  const { session, agent, ctx, runtime } = setup({
    results: [
      { stopReason: 'completed', output: [{ type: 'text', text: rawOutput }] },
      { stopReason: 'completed', output: [{ type: 'text', text: '独立复核全部一致\n<!-- WORKPLAN_EVIDENCE:START -->\n{"status":"done","summary":"独立复核全部通过","artifacts":[],"acceptance":[{"criterion":"独立核对T1","result":"pass","evidence":"双源行情与计算一致"}]}\n<!-- WORKPLAN_EVIDENCE:END -->' }] },
    ],
  })
  const dispatchTool = {
    render: runtime.engine.ctx ? undefined : undefined,
  }
  const res = await runtime.dispatch(session, agent, {
    task: '全面分析工商银行（601398）最近走势并通俗解释每一句话，不要修改任何文件',
    mode: 'wait',
  })
  assert.equal(res.ok, true)
  const t2Prompt = ctx.activations[1].prompt[0].text
  assert.ok(t2Prompt.length > 3000)
  assert.ok(t2Prompt.includes('核心分析细节'), 'T2 prompt must preserve full T1 report beyond 700 chars')
  assert.ok(t2Prompt.includes('真实执行证据：'), 'T2 prompt must never slice off trailing tool evidence')

  const toolDef = await import('../src/runtime.js')
  const rendered = toolDef.createDispatchTool(runtime).output.render({}, res)[0].text
  assert.match(rendered, /有效 Token/)
  assert.match(rendered, /\[T1\]/)
  assert.match(rendered, /核心分析细节/)
})

test('P7+P8: billedTokens reflects cache discount in UI & runtime; failed streams refund reserved budget', async () => {
  const { session, agent, runtime } = setup()
  await runtime.engine.createPlan(session, agent, '全面分析工商银行近期走势并验证数据', 0, { autoDispatch: false })
  const record = runtime.engine.record(session)
  record.usage = {
    ...emptyUsage(),
    requests: 19,
    actualUsageRequests: 19,
    inputTokens: 116_202,
    outputTokens: 41_188,
    cacheReadTokens: 935_936,
    totalTokens: 1_093_326,
    billedTokens: 297_781,
    source: 'actual',
  }
  const { createStatusTool } = await import('../src/runtime.js')
  const statusText = createStatusTool(runtime).output.render({}, runtime.status(session))[0].text
  assert.match(statusText, /有效 Token 297781\/500000/)
  assert.match(statusText, /缓存命中 935936/)
  assert.doesNotMatch(statusText, /1093326\/500000/)

  // Verify client.js displays billedTokens + cacheHit instead of totalTokens
  const clientSrc = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
  assert.ok(clientSrc.includes('effective') || clientSrc.includes('有效 Token'))
  assert.ok(clientSrc.includes('cacheHit'))
  assert.ok(clientSrc.includes('fullReport'))

  // P8: failed stream refunds pre-reserved usage & request count
  const scheduler = new RequestScheduler({ minIntervalMs: 1 })
  const refundRecord = { plan: { complexity: 'simple' }, budget: budgetFor('simple', { maxRequests: 2 }), usage: emptyUsage() }
  scheduler.attach('refund-child', refundRecord, 'executor')
  await assert.rejects(async () => {
    for await (const _ of scheduler.stream(
      { provider: 'openrouter', model: 'vendor/a:free', sessionId: 'refund-child', messages: [{ role: 'user', content: 'hi' }], maxTokens: 500 },
      async function* () {
        yield { type: 'finish', reason: { kind: 'error', failure: { status: 429, message: 'rate limit' } } }
        throw new Error('rate limit')
      },
      { serialized: false },
    )) { /* drain */ }
  })
  assert.equal(refundRecord.usage.requests, 0)
  assert.equal(refundRecord.usage.totalTokens, 0)
  assert.equal(refundRecord.usage.billedTokens, 0)
})

test('P9+P10: ask_user_question pairs question context, html报告 detects deliverable, and schedule handoff boundary is clear', async () => {
  const { session, agent, ctx, runtime } = setup({ autoDispatch: true })
  const icbcTask = '中国股票工商银行本周一直到12月31日每天收盘后自动汇报，有任何不清楚先询问我再开始！'
  await runtime.onPreStep({ agent, step: 1, turn: 1, messages: [{ role: 'user', content: [{ type: 'text', text: icbcTask }], source: { kind: 'user' } }] }, async () => ({ kind: 'enter' }))

  runtime.onToolResult(
    {
      callId: 'ask-paired',
      name: 'ask_user_question',
      arguments: {
        questions: [
          {
            id: 'goal',
            header: '您想要哪种结果',
            question: '希望先分析还是每日追踪？',
            options: [
              { label: '两个都要', description: '先做当前深度分析，再每天收盘后推送真实行情' },
            ],
          },
          {
            id: 'format',
            header: '输出格式',
            question: '希望怎么阅读？',
            options: [],
          },
        ],
      },
      agent,
    },
    {
      isError: false,
      value: {
        answers: [
          { id: 'goal', selected: ['两个都要'] },
          { id: 'format', selected: [], custom: '非常非常方便用户阅读的html报告' },
        ],
      },
      content: [],
    },
  )

  await runtime.onPreStep({ agent, step: 2, turn: 1, messages: [{ role: 'user', content: [{ type: 'text', text: icbcTask }], source: { kind: 'user' } }] }, async () => ({ kind: 'enter' }))
  const record = runtime.engine.record(session)
  assert.ok(record?.plan)
  assert.equal(record.plan.domain, 'deliverable')
  assert.match(record.plan.originalRequest, /先做当前深度分析/)
  await record.dispatchPromise
  assert.match(ctx.activations[0].prompt[0].text, /schedule_create/)
  assert.match(ctx.activations[0].prompt[0].text, /先做当前深度分析/)

  assert.deepEqual(detectTaskDomain('输出一份非常方便用户阅读的html报告'), { domain: 'deliverable', readOnly: false })
  const planWithSchedule = buildDeterministicPlan({
    sessionId: 'sched-p',
    taskText: '分析工商银行并每天交易日收盘后自动报告，任何不清楚先问再开始',
    complexity: 'complex',
  })
  assert.match(planWithSchedule.stages[0].subtasks[0].objective, /schedule_create/)
})

test('P11+P12+P13: pre-exec denies send_message & child readOnly writes; head+tail truncation & monotonic progress; trimPlansPayload strips reports first', async () => {
  const { session, agent, ctx, runtime } = setup()
  let settle
  const pending = new Promise((resolve) => { settle = resolve })
  let capturedChildId = ''
  ctx.subagents.startActivation = async (spec) => {
    capturedChildId = spec.childId
    return { childId: spec.childId, result: pending, dispose: async () => {} }
  }
  await runtime.dispatch(session, agent, { task: '只读检查最近走势数据并复核，不要修改任何文件', mode: 'async' })
  for (let i = 0; i < 20 && !capturedChildId; i += 1) await new Promise((r) => setImmediate(r))
  const childAgent = { session: { id: capturedChildId, header: { parentSession: session.id, origin: 'subagent' } } }

  const denySend = await runtime.onToolPreExecute({ name: 'send_message', agent: childAgent }, async () => ({ kind: 'allow' }))
  assert.equal(denySend.kind, 'deny')
  const denyWrite = await runtime.onToolPreExecute({ name: 'write_file', agent: childAgent }, async () => ({ kind: 'allow' }))
  assert.equal(denyWrite.kind, 'deny')
  const allowRead = await runtime.onToolPreExecute({ name: 'read', agent: childAgent }, async () => ({ kind: 'allow' }))
  assert.equal(allowRead.kind, 'allow')

  // P12: monotonic progress on updateRow
  const rec = runtime.engine.record(session)
  runtime.engine.updateRow(rec, session, rec.statuses[0], { status: 'in_progress', progress: 35 }, false)
  runtime.engine.updateRow(rec, session, rec.statuses[0], { status: 'in_progress', progress: 5 }, false)
  assert.equal(rec.statuses[0].progress, 35)

  settle({ stopReason: 'aborted', output: [] })
  await rec.dispatchPromise

  // P13: head + tail preservation
  const originalLong = `HEAD_ANCHOR:${'A'.repeat(400)}:TAIL_CLARIFICATION_ANSWER`
  const cut = truncateStringIdempotent(originalLong, 180)
  assert.ok(cut.startsWith('HEAD_ANCHOR:'))
  assert.ok(cut.endsWith('TAIL_CLARIFICATION_ANSWER'))

  // trimPlansPayload strips long reports from non-executing sessions before dropping sessions
  const trimmed = trimPlansPayload({
    ok: true,
    sessions: [
      { sessionId: 's1', phase: 'done', statuses: [{ subtaskId: 'T1', report: 'R'.repeat(3000) }] },
      { sessionId: 's2', phase: 'done', statuses: [{ subtaskId: 'T1', report: 'S'.repeat(3000) }] },
    ],
  }, 600)
  assert.equal(trimmed.sessions.length, 2)
  assert.equal(trimmed.omittedDetail, true)
})
