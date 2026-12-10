import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'
import { compactMessages, estimateMessagesTokens, extractImageBlocks, resolveBudget } from '../src/budget.js'
import { OpenRouterCatalog } from '../src/catalog.js'
import { cooldownForFailure, publicFailure } from '../src/errors.js'
import {
  assignSubtaskEffort,
  buildChildPrompt,
  buildDeterministicPlan,
  detectTaskDomain,
  extractApprovedPlanSubtasks,
  needsClarificationFirst,
  shouldPlanTask,
} from '../src/plan.js'
import { evaluateQuality, recordToolEvidence } from '../src/quality.js'
import { createWorkplanRuntime } from '../src/runtime.js'
import { RequestScheduler } from '../src/scheduler.js'
import { buildPlansPayload, SessionStore } from '../src/store.js'
import { capability, makeAgent, makeCtx, makeSession, populatedCatalog } from './v7-helper.mjs'

function setup(input = {}) {
  const session = makeSession(input.sessionId ?? 'audit-session')
  const agent = makeAgent(session, input.provider ?? 'openrouter', input.model ?? 'vendor/a:free', input.effort ?? 'high')
  const ctx = makeCtx({ ...input, sessions: input.sessions ?? [session] })
  const catalog = populatedCatalog(OpenRouterCatalog, input.capabilities ?? [
    capability('vendor/a:free'),
    capability('vendor/b:free', { contextWindow: 131_072, maxOutputTokens: 16_384, inputModalities: ['text', 'image'], reasoningEfforts: ['low', 'medium', 'high'] }),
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

function userMsg(text, extraBlocks = []) {
  return { role: 'user', content: [{ type: 'text', text }, ...extraBlocks], source: { kind: 'user' } }
}

test('1. onPreStep ignores trailing <system-reminder> and [model changed] synthetic notes', async () => {
  const { session, agent, ctx, runtime } = setup({ autoDispatch: true })
  const next = async () => ({ kind: 'enter', messages: [] })

  await runtime.onPreStep({
    agent,
    step: 1,
    turn: 1,
    messages: [
      userMsg('<system-reminder>system note only</system-reminder>'),
      userMsg('[model changed: openrouter/qwen]'),
    ],
  }, next)
  assert.equal(runtime.engine.record(session), undefined)
  assert.equal(ctx.activations.length, 0)

  await runtime.onPreStep({
    agent,
    step: 1,
    turn: 2,
    messages: [
      userMsg('全面重构插件并验证真实根因'),
      userMsg('<system-reminder>trailing reminder</system-reminder>'),
      userMsg('[model changed: openrouter/vendor/b:free]'),
    ],
  }, next)
  const record = runtime.engine.record(session)
  assert.ok(record?.plan)
  assert.match(record.plan.originalRequest, /全面重构插件并验证真实根因/)
  await record.dispatchPromise
  assert.equal(ctx.activations.length, 2)
})

test('2. clarify-first flow holds on step 1, captures ask_user_question answer, and auto-starts on step 2', async () => {
  const { session, agent, ctx, runtime } = setup({ autoDispatch: true })
  const next = async () => ({ kind: 'enter', messages: [] })
  const icbcTask = '中国股票工商银行下周一直到12月31日，每个交易日具体走势如何？\n请将最终成果中的每一句话必须通俗易懂地向用户解释明白，因为用户是相关领域白痴！\n\n对以上内容有任何不清楚的地方必须先询问用户得到用户明确答复后才能开始！'

  assert.equal(shouldPlanTask(icbcTask), true)
  assert.equal(needsClarificationFirst(icbcTask), true)

  await runtime.onPreStep({
    agent,
    step: 1,
    turn: 1,
    messages: [userMsg(icbcTask)],
  }, next)
  assert.equal(runtime.engine.record(session), undefined)
  assert.equal(runtime.engine.pendingClarifications.has(session.id), true)
  assert.equal(ctx.activations.length, 0)

  runtime.onToolResult(
    { callId: 'ask-1', name: 'ask_user_question', arguments: {}, agent },
    { isError: false, value: { answers: { '关注重点': '偏稳健，重点看12月支撑位和分红节奏' } }, content: [] },
  )

  await runtime.onPreStep({
    agent,
    step: 2,
    turn: 1,
    messages: [userMsg(icbcTask)],
  }, next)
  const record = runtime.engine.record(session)
  assert.ok(record?.plan)
  assert.equal(record.plan.domain, 'research')
  assert.match(record.plan.originalRequest, /中国股票工商银行/)
  assert.match(record.plan.originalRequest, /偏稳健，重点看12月支撑位和分红节奏/)
  await record.dispatchPromise
  assert.equal(ctx.activations.length, 2)
})

test('3. domain-aware planning & quality gate: stock codes use research without npm test; readOnly blocks mutations', () => {
  assert.deepEqual(detectTaskDomain('分析股票代码 601398 下周走势与分红情况'), { domain: 'research', readOnly: false })
  assert.deepEqual(detectTaskDomain('研究代码300122三季报与估值，不要修改任何文件'), { domain: 'research', readOnly: true })

  const researchPlan = buildDeterministicPlan({
    sessionId: 's-stock',
    taskText: '全面分析股票代码 601398 和代码300122 近期走势，通俗易懂地解释每一句话',
    cwd: '/tmp',
  })
  assert.equal(researchPlan.domain, 'research')
  assert.equal(researchPlan.readOnly, false)
  const researchRecord = { plan: researchPlan, toolEvidence: [] }
  const researchQuality = evaluateQuality({
    record: researchRecord,
    row: { subtaskId: 'T1' },
    subtask: researchPlan.stages[0].subtasks[0],
    parsed: {
      malformed: false,
      acceptance: [{ criterion: '核实走势数据', result: 'pass', evidence: '已核对交易所公开行情与财报摘要' }],
    },
    artifacts: [],
  })
  assert.equal(researchQuality.ok, true)

  const readOnlyPlan = buildDeterministicPlan({
    sessionId: 's-ro',
    taskText: '全面对比代码300122预测文件结构差异，不要修改任何文件',
    cwd: '/tmp',
  })
  assert.equal(readOnlyPlan.readOnly, true)
  const roRecord = { plan: readOnlyPlan, toolEvidence: [] }
  const roRow = { subtaskId: 'T1' }
  recordToolEvidence(roRecord, roRow, { callId: 'w1', name: 'write', arguments: { path: 'a.txt' } }, { isError: false, content: [] })
  const roQuality = evaluateQuality({
    record: roRecord,
    row: roRow,
    subtask: readOnlyPlan.stages[0].subtasks[0],
    parsed: {
      malformed: false,
      acceptance: [{ criterion: '只读分析', result: 'pass', evidence: '已完成结构对比' }],
    },
    artifacts: [],
  })
  assert.equal(roQuality.ok, false)
  assert.match(roQuality.reasons.join('；'), /只读任务违规修改了文件/)
})

test('4. approved /plan multi-step markdown extracts subtasks at 0 LLM calls with per-subtask effort tiering', async () => {
  const { session, agent, ctx, runtime } = setup({ autoDispatch: false })
  const md = [
    '# 工商银行走势分析计划',
    '',
    '1. 采集工商银行近期行情与公告数据',
    '2. 深度分析并撰写大白话解读报告',
    '3. 独立复核数据来源与通俗度',
  ].join('\n')

  const extracted = extractApprovedPlanSubtasks(md, '分析工商银行年底走势', 'complex')
  assert.equal(extracted.length, 3)
  assert.equal(extracted[0].kind, 'collect')
  assert.equal(extracted[0].reasoningEffort, 'low')
  assert.equal(extracted[1].kind, 'execute')
  assert.equal(extracted[1].reasoningEffort, 'max')
  assert.equal(extracted[2].kind, 'review')
  assert.equal(extracted[2].reasoningEffort, 'high')
  assert.equal(assignSubtaskEffort('repair', 'complex'), 'max')
  assert.equal(assignSubtaskEffort('recheck', 'complex'), 'low')

  const created = await runtime.engine.createPlan(session, agent, '分析工商银行年底走势', 1, {
    approved: true,
    approvedPlan: md,
    originalAnchor: '分析工商银行年底走势',
  })
  assert.equal(created.ok, true)
  assert.equal(created.plan.stages[0].subtasks.length, 3)
  assert.equal(ctx.streams.length, 0)
})

test('5. legal agent.model.select in pre-step avoids dsh-agent-loop throw; root never gagged while worker caps at 0', async () => {
  const session = makeSession('select-session')
  let currentSelection = { provider: 'openrouter', model: 'vendor/a:free', reasoningEffort: 'max' }
  const selectedLog = []
  const agent = {
    id: session.id,
    session,
    options: { ...currentSelection },
    model: {
      current: () => currentSelection,
      select: (next) => {
        selectedLog.push(next)
        currentSelection = { ...next }
      },
    },
  }
  const ctx = makeCtx({ sessions: [session] })
  const catalog = populatedCatalog(OpenRouterCatalog, [capability('vendor/a:free', { maxOutputTokens: 16_384 })])
  const runtime = createWorkplanRuntime(ctx, { cwd: '/tmp', autoDispatch: true, catalog, minRequestIntervalMs: 1 })

  await runtime.onPreStep({
    agent,
    step: 1,
    turn: 1,
    messages: [userMsg('修复单文件函数并运行测试')],
  }, async () => ({ kind: 'enter', messages: [] }))
  assert.equal(selectedLog.length >= 1, true)
  assert.equal(currentSelection.reasoningEffort, 'low')

  const dshStrictConfig = await runtime.onRequest({ agent }, async () => ({
    provider: currentSelection.provider,
    model: currentSelection.model,
    reasoningEffort: currentSelection.reasoningEffort,
    maxTokens: 16_384,
  }))
  if (dshStrictConfig.reasoningEffort !== currentSelection.reasoningEffort) {
    throw new Error('dsh-agent-loop would reject reasoningEffort mutation in agent/request')
  }

  await runtime.engine.createPlan(session, agent, '全面重构插件并验证真实根因', 2, {
    autoDispatch: false,
    complexity: 'complex',
    maxTotalTokens: 10_000,
  })
  const record = runtime.engine.record(session)
  record.usage.totalTokens = 9_920
  record.usage.billedTokens = 9_920

  const rootWith80Left = await runtime.onRequest({ agent }, async () => ({
    provider: 'openrouter', model: 'vendor/a:free', reasoningEffort: 'low', maxTokens: 16_384,
  }))
  assert.equal(rootWith80Left.maxTokens, 16_384)

  record.usage.totalTokens = 10_000
  record.usage.billedTokens = 10_000
  const rootWith0Left = await runtime.onRequest({ agent }, async () => ({
    provider: 'openrouter', model: 'vendor/a:free', reasoningEffort: 'low', maxTokens: 16_384,
  }))
  assert.equal(rootWith0Left.maxTokens, 16_384)

  const child = makeSession('worker-zero')
  child.header.parentSession = session.id
  runtime.scheduler.attach(child.id, record, 'executor')
  const workerConfig = await runtime.onRequest({ agent: makeAgent(child) }, async () => ({
    provider: 'openrouter', model: 'vendor/a:free', reasoningEffort: 'high', maxTokens: 16_384,
  }))
  assert.equal(workerConfig.maxTokens, 0)
  assert.equal(resolveBudget({ capability: capability('vendor/a:free'), role: 'executor', remainingTokens: 0 }).maxTokens, 0)
})

test('6. stall guard aborts 3 identical errors while healthy 15-step child completes; blocked never reaches 100%', async () => {
  const stallSetup = setup({ dispatchWaitCapMs: 5000 })
  let stallSettle
  const stallPending = new Promise((resolve) => { stallSettle = resolve })
  stallSetup.ctx.subagents.startActivation = async (spec) => {
    stallSetup.ctx.activations.push(spec)
    return {
      childId: spec.childId,
      result: stallPending,
      dispose: async () => {},
    }
  }
  const dispatchPromise = stallSetup.runtime.dispatch(stallSetup.session, stallSetup.agent, { task: '修复单文件函数并运行测试', mode: 'wait' })
  for (let i = 0; i < 20 && !stallSetup.runtime.engine.record(stallSetup.session)?.statuses[0]?.childId; i += 1) {
    await new Promise((resolve) => setImmediate(resolve))
  }
  const childId = stallSetup.runtime.engine.record(stallSetup.session).statuses[0].childId
  const childSession = { id: childId, header: { parentSession: stallSetup.session.id } }
  for (let i = 0; i < 3; i += 1) {
    stallSetup.runtime.onToolResult(
      { callId: `err-${i}`, name: 'bash', arguments: { command: 'cat missing.txt' }, agent: { session: childSession } },
      { isError: true, meta: { exitCode: 1 }, content: [{ type: 'text', text: 'ENOENT' }] },
    )
  }
  // Resolve activation once abort fires
  setImmediate(() => stallSettle({ stopReason: 'error', output: [] }))
  const stallResult = await dispatchPromise
  assert.equal(stallResult.ok, false)
  assert.equal(stallResult.statuses[0].status, 'blocked')
  assert.match(stallResult.statuses[0].error, /子助手连续 3 步重复报错无进展，已自动止损停机/)
  assert.ok(stallResult.statuses[0].progress < 100)

  // Verify updateRow clamps blocked progress below 100
  const rec = stallSetup.runtime.engine.record(stallSetup.session)
  stallSetup.runtime.engine.updateRow(rec, stallSetup.session, rec.statuses[0], { status: 'blocked', progress: 100 }, false)
  assert.ok(rec.statuses[0].progress < 100)

  // Healthy 15-step child is NOT strangled at step 12
  const healthySetup = setup()
  healthySetup.ctx.subagents.startActivation = async (spec) => {
    healthySetup.ctx.activations.push(spec)
    const childSess = makeSession(spec.childId)
    childSess.header.parentSession = healthySetup.session.id
    const childAgent = makeAgent(childSess)
    for (let step = 1; step <= 15; step += 1) {
      const dec = await healthySetup.runtime.onPreStep({ agent: childAgent, step, turn: 1, messages: [] }, async () => ({ kind: 'enter' }))
      assert.equal(dec.kind, 'enter')
    }
    healthySetup.runtime.onToolResult(
      { callId: 'ok-test', name: 'bash', arguments: { command: 'npm test' }, agent: childAgent },
      { isError: false, meta: { exitCode: 0 }, content: [{ type: 'text', text: 'ok' }] },
    )
    return {
      childId: spec.childId,
      result: Promise.resolve({
        stopReason: 'completed',
        output: [{ type: 'text', text: '15步正常完成\n<!-- WORKPLAN_EVIDENCE:START -->\n{"status":"done","summary":"15步完成","artifacts":[],"acceptance":[{"criterion":"完成任务","result":"pass","evidence":"ok-test exit 0"}]}\n<!-- WORKPLAN_EVIDENCE:END -->' }],
      }),
      dispose: async () => {},
    }
  }
  const healthyResult = await healthySetup.runtime.dispatch(healthySetup.session, healthySetup.agent, { task: '修复单文件函数并运行测试', mode: 'wait' })
  assert.equal(healthyResult.ok, true)
})

test('7. free-model ranking, provider isolation, non-blacklisting on aborted/max-tokens, and real failover', async () => {
  const tiny = capability('liquid/lfm-3-1.7b:free', { contextWindow: 8192, maxOutputTokens: 1024, reasoningEfforts: [] })
  const autoRouter = capability('openrouter/free', { contextWindow: 200_000, maxOutputTokens: 16_384, reasoningEfforts: [] })
  const strong = capability('qwen/qwen3-235b:free', {
    contextWindow: 131_072, maxOutputTokens: 16_384, inputModalities: ['text', 'image'],
    supportedParameters: ['tools', 'max_tokens', 'reasoning', 'reasoning_effort', 'structured_outputs'],
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
  })
  const catalog = populatedCatalog(OpenRouterCatalog, [tiny, autoRouter, strong])
  const isoCtx = makeCtx({
    models: {
      freemodels: ['liquid/lfm-3-1.7b:free', 'qwen/qwen3-235b:free'],
      'openrouter-custom': ['openrouter/free'],
    },
  })
  const freePool = await catalog.discoverFreePool(isoCtx, 'freemodels')
  assert.deepEqual(freePool.map((x) => x.provider), ['freemodels', 'freemodels'])

  const best = await catalog.chooseCandidate(isoCtx, { pool: freePool, requiresTools: true })
  assert.equal(best.model, 'qwen/qwen3-235b:free')

  // Non-blacklisting on aborted / max-tokens
  assert.equal(cooldownForFailure({ stopReason: 'aborted' }).until, 0)
  assert.equal(cooldownForFailure({ stopReason: 'max-tokens' }).until, 0)
  const scheduler = new RequestScheduler({ minIntervalMs: 1 })
  for await (const _ of scheduler.stream({ provider: 'openrouter', model: 'qwen/qwen3-235b:free' }, async function* () {
    yield { type: 'finish', reason: { kind: 'aborted' } }
  }, { serialized: false })) { /* drain */ }
  for await (const _ of scheduler.stream({ provider: 'openrouter', model: 'qwen/qwen3-235b:free' }, async function* () {
    yield { type: 'finish', reason: { kind: 'max-tokens' } }
  }, { serialized: false })) { /* drain */ }
  assert.equal(scheduler.healthy('openrouter', 'qwen/qwen3-235b:free'), true)

  // Real failover on openrouter/free before any mutating work
  const failoverCtx = makeCtx({
    models: { openrouter: ['openrouter/free', 'qwen/qwen3-235b:free', 'vendor/b:free'] },
    results: [
      { stopReason: 'error', diagnostic: '429 rate limit', output: [] },
      {
        stopReason: 'completed',
        output: [{ type: 'text', text: '备用成功\n<!-- WORKPLAN_EVIDENCE:START -->\n{"status":"done","summary":"备用免费模型成功","artifacts":[],"acceptance":[{"criterion":"完成","result":"pass","evidence":"call-2 exit 0"}]}\n<!-- WORKPLAN_EVIDENCE:END -->' }],
      },
    ],
  })
  const failoverCatalog = populatedCatalog(OpenRouterCatalog, [autoRouter, strong, capability('vendor/b:free')])
  const failoverSession = makeSession('failover-sess')
  const failoverRuntime = createWorkplanRuntime(failoverCtx, { cwd: '/tmp', autoDispatch: false, catalog: failoverCatalog, minRequestIntervalMs: 1 })
  failoverCtx.toolResultObserver = (exec, result) => failoverRuntime.onToolResult(exec, result)
  const res = await failoverRuntime.dispatch(failoverSession, makeAgent(failoverSession, 'openrouter', 'openrouter/free'), {
    task: '修复单文件函数并运行测试',
    mode: 'wait',
  })
  assert.equal(res.ok, true)
  assert.equal(failoverCtx.activations.length, 2)
  assert.notEqual(failoverCtx.activations[1].agentOptions.model, failoverCtx.activations[0].agentOptions.model)
})

test('8. vision image passthrough, 1200-token image estimation, and role-safe compactMessages', async () => {
  const imgBlock = { type: 'image', mediaType: 'image/png', data: 'aGVsbG8=' }
  const estimated = estimateMessagesTokens([{ role: 'user', content: [{ type: 'text', text: '看图' }, imgBlock] }])
  assert.ok(estimated >= 1200)

  const extracted = extractImageBlocks([imgBlock, { type: 'text', text: 'ignore' }])
  assert.equal(extracted.length, 1)

  const conv = [
    { role: 'user', content: [{ type: 'text', text: '初始问题' }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: { path: 'a.js' } }] },
    { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'A'.repeat(2000) }] },
    { role: 'assistant', content: [{ type: 'text', text: '分析完成'.repeat(400) }] },
    { role: 'user', content: [{ type: 'text', text: '最终追问' }] },
  ]
  const compacted = compactMessages(conv, 400)
  for (let i = 0; i < compacted.length; i += 1) {
    if (compacted[i].role === 'tool') {
      assert.equal(compacted[i - 1]?.role, 'assistant')
    }
    if (i > 0 && compacted[i].role === 'user') {
      assert.notEqual(compacted[i - 1].role, 'user')
    }
  }

  // Image passthrough in onPreStep -> startActivation
  const { session, agent, ctx, runtime } = setup({ autoDispatch: true })
  await runtime.onPreStep({
    agent,
    step: 1,
    turn: 1,
    messages: [userMsg('全面分析截图中的股票走势并核对数据', [imgBlock])],
  }, async () => ({ kind: 'enter', messages: [] }))
  const record = runtime.engine.record(session)
  await record.dispatchPromise
  assert.ok(ctx.activations[0].prompt.some((b) => b.type === 'image'))
  assert.equal(ctx.activations[1].prompt.some((b) => b.type === 'image'), true)
})

test('9. backward >20k scan, pinned test evidence, repair gets T1+T2, replan preserves done, cancel awaits child', async () => {
  // Backward >20,000 event scan
  const hugeSession = makeSession('huge-session')
  for (let i = 0; i < 20_005; i += 1) {
    hugeSession.append('user/message', { role: 'user', content: [{ type: 'text', text: `msg ${i}` }] })
  }
  const { agent, runtime, ctx } = setup({ sessionId: 'huge-session', sessions: [hugeSession] })
  await runtime.engine.createPlan(hugeSession, agent, '修改多个模块并补充测试', 0, { autoDispatch: false })
  const replayed = new SessionStore().reconstruct(hugeSession)
  assert.ok(replayed?.plan?.planId)

  // Pinned test evidence across >110 reads
  const pinRecord = { plan: buildDeterministicPlan({ sessionId: 'pin', taskText: '重构插件', cwd: '/tmp' }), toolEvidence: [] }
  const pinRow = { subtaskId: 'T1' }
  recordToolEvidence(pinRecord, pinRow, { callId: 't-pass', name: 'bash', arguments: { command: 'npm test' } }, { isError: false, meta: { exitCode: 0 }, content: [] })
  for (let i = 0; i < 110; i += 1) {
    recordToolEvidence(pinRecord, pinRow, { callId: `r-${i}`, name: 'read', arguments: { path: `f${i}.js` } }, { isError: false, content: [] })
  }
  assert.equal(pinRecord.toolEvidence.some((item) => item.callId === 't-pass' && item.test), true)

  // Repair prompt receives BOTH T1 tool evidence and T2 review findings
  pinRecord.statuses = [
    { subtaskId: 'T1', status: 'done', summary: '已改代码' },
    { subtaskId: 'T2', status: 'blocked', summary: '复盘发现遗漏边界检查', error: '缺少空输入保护' },
  ]
  const repair = runtime.engine.addRepair(pinRecord, hugeSession, '复盘发现遗漏边界检查')
  const repairPrompt = buildChildPrompt(pinRecord, repair.task)
  assert.match(repairPrompt, /npm test/)
  assert.match(repairPrompt, /复盘发现遗漏边界检查/)

  // replan preserves completed subtasks
  const replanSession = makeSession('replan-keep')
  const replanSetup = setup({ sessionId: 'replan-keep', sessions: [replanSession] })
  await replanSetup.runtime.engine.createPlan(replanSession, replanSetup.agent, '全面重构插件并验证真实根因', 0, { autoDispatch: false })
  const rRec = replanSetup.runtime.engine.record(replanSession)
  replanSetup.runtime.engine.updateRow(rRec, replanSession, rRec.statuses[0], { status: 'done', closure: 'verified', progress: 100 })
  const replanRes = replanSetup.runtime.replan(replanSession, replanSetup.agent, {
    action: 'replace',
    subtaskId: 'T2',
    subtask: { ...rRec.plan.stages[0].subtasks[1], title: '更新后的复核' },
  })
  assert.equal(replanRes.ok, true)
  assert.equal(rRec.statuses[0].status, 'done')
  assert.equal(rRec.statuses[1].status, 'pending')

  // cancel awaits active child before resolving
  const cancelSession = makeSession('cancel-await')
  const cancelSetup = setup({ sessionId: 'cancel-await', sessions: [cancelSession] })
  let finishChild
  const pendingChild = new Promise((resolve) => { finishChild = resolve })
  cancelSetup.ctx.subagents.startActivation = async (spec) => ({
    childId: spec.childId,
    result: pendingChild,
    dispose: async () => {},
  })
  await cancelSetup.runtime.dispatch(cancelSession, cancelSetup.agent, { task: '修复单文件函数并运行测试', mode: 'async' })
  for (let i = 0; i < 20 && !cancelSetup.runtime.engine.record(cancelSession)?.running; i += 1) {
    await new Promise((resolve) => setImmediate(resolve))
  }
  let cancelResolved = false
  const cancelPromise = cancelSetup.runtime.cancel(cancelSession, cancelSetup.agent).then((r) => {
    cancelResolved = true
    return r
  })
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(cancelResolved, false)
  finishChild({ stopReason: 'aborted', output: [] })
  const cancelled = await cancelPromise
  assert.equal(cancelled.ok, true)
  assert.equal(cancelSetup.runtime.engine.record(cancelSession).running, false)
})

test('10. buildPlansPayload includes active session beyond 30 older sessions & client.js Chinese labels / TurnCard visibility', () => {
  const sessions = []
  for (let i = 0; i < 35; i += 1) {
    const s = makeSession(`old-${i}`)
    s.updatedAt = 1000 + i
    sessions.push(s)
  }
  const activeSession = makeSession('active-5363')
  activeSession.updatedAt = 1
  sessions.push(activeSession)

  const state = {
    records: new Map([
      [activeSession.id, {
        sessionId: activeSession.id,
        plan: buildDeterministicPlan({ sessionId: activeSession.id, taskText: '分析工商银行', cwd: '/tmp' }),
        statuses: [{ subtaskId: 'T1', status: 'in_progress', closure: 'assigned', progress: 40 }],
        running: true,
        updatedAt: Date.now(),
      }],
    ]),
  }
  const payload = buildPlansPayload({ sessions: { list: () => sessions } }, state, new SessionStore())
  assert.ok(payload.sessions.some((s) => s.sessionId === 'active-5363'))

  // Load src/client.js in VM to verify refcounted styles, Chinese labels, and TurnCard visibility
  const clientSrc = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
  for (const label of ['✓ 工具实测已核验', '✓ 逐项证据已核验', '✓ 返修已提交（自证）', '尚未核验', '数据调研', '网页与报告', '软件工程', '只读保护', '低档快手', '最高档深思']) {
    assert.ok(clientSrc.includes(label), `client.js must contain ${label}`)
  }

  let factoryModule = null
  const registeredSlots = []
  const elements = new Map()
  const sandbox = {
    window: {
      __ModuleLoader__: { load: (entry) => { factoryModule = entry } },
    },
    document: {
      visibilityState: 'visible',
      head: { appendChild: (el) => elements.set(el.id, el) },
      getElementById: (id) => elements.get(id) ?? null,
      createElement: () => ({
        id: '',
        textContent: '',
        dataset: {},
        attrs: {},
        setAttribute(k, v) { this.attrs[k] = v },
        getAttribute(k) { return this.attrs[k] },
        remove() { elements.delete(this.id) },
      }),
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    fetch: async () => ({ ok: true, json: async () => ({ ok: true, sessions: [] }) }),
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
    Math,
    Date,
    JSON,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Promise,
    Error,
    RegExp,
    encodeURIComponent,
  }
  const fakeReact = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    Component: class {},
  }
  vm.runInNewContext(clientSrc, sandbox)
  const plugin = factoryModule.factory((id) => (id === 'react' ? fakeReact : {}))
  const cleanups = []
  const fakeCtx = {
    effect: (fn) => { const d = fn(); if (typeof d === 'function') cleanups.push(d) },
    locale: {
      register: () => () => {},
      bind: () => (k) => k,
    },
    slots: {
      inject: (_slot, fn) => fn(),
      register: (meta, Comp) => registeredSlots.push({ meta, Comp }),
    },
  }
  plugin.apply(fakeCtx)
  // Second apply simulates another mount sharing #dsh-workplan-runtime-styles
  plugin.apply(fakeCtx)
  assert.ok(elements.get('dsh-workplan-runtime-styles'))
  assert.equal(elements.get('dsh-workplan-runtime-styles').dataset.refs, '2')
  cleanups[0]()
  assert.ok(elements.get('dsh-workplan-runtime-styles'), 'style tag must survive first unmount when refcount > 0')
  assert.equal(elements.get('dsh-workplan-runtime-styles').dataset.refs, '1')

  // Verify TurnCard stays visible when phase === 'done'
  const turnCardComp = registeredSlots.find((s) => s.meta.name === 'conversation.chat.turnTail')?.Comp
  assert.ok(turnCardComp)
  const donePollReact = {
    ...fakeReact,
    useState: (init) => {
      const val = typeof init === 'function' ? init() : init
      if (val && typeof val === 'object' && 'sessions' in val) {
        return [{ loading: false, sessions: [{ sessionId: 's1', planId: 'p1', phase: 'done', deliveryReady: true, stats: { total: 1, done: 1 }, statuses: [{ subtaskId: 'T1', status: 'done', verification: 'tool-observed' }] }], error: null }, () => {}]
      }
      return [val, () => {}]
    },
  }
  const plugin2 = factoryModule.factory((id) => (id === 'react' ? donePollReact : {}))
  const slots2 = []
  plugin2.apply({
    ...fakeCtx,
    slots: { inject: (_s, fn) => fn(), register: (meta, Comp) => slots2.push({ meta, Comp }) },
  })
  const DoneTurnCard = slots2.find((s) => s.meta.name === 'conversation.chat.turnTail').Comp
  const rendered = DoneTurnCard({ sessionId: 's1' })
  assert.ok(rendered !== null, 'TurnCard must remain visible when phase === done')
})
