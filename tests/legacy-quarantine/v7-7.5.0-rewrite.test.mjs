import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createWorkplanRuntime, createDispatchTool } from '../src/runtime.js'
import {
  buildDeterministicPlan,
  createStatuses,
  durableMessage,
  isSameTask,
  isSubstantiveClarificationAnswer,
  parseEvidence,
  planSnapshot,
} from '../src/plan.js'
import { budgetFor, emptyUsage, remainingFor, subtaskShareFor, UsageLedger } from '../src/usage.js'
import { isMutatingShellCommand, workRole } from '../src/policy.js'
import { evaluateQuality, recordToolEvidence } from '../src/quality.js'
import { estimateMessagesTokens } from '../src/budget.js'
import { OpenRouterCatalog } from '../src/catalog.js'
import { makeAgent, makeCtx, makeSession } from './v7-helper.mjs'

function setup(input = {}) {
  const session = makeSession(input.sessionId)
  const agent = makeAgent(session)
  const ctx = makeCtx({ ...input, sessions: [session] })
  const runtime = createWorkplanRuntime(ctx, {
    cwd: '/tmp',
    autoDispatch: input.autoDispatch ?? false,
    minRequestIntervalMs: 1,
  })
  return { session, agent, ctx, runtime }
}

test('R1 同一段 assistant 文本只记一次账、只保存一份', async () => {
  const { runtime } = setup()
  const child = {
    childId: 'child-dup', record: { plan: {} }, session: { id: 's' },
    row: { subtaskId: 'T1' }, subtask: { id: 'T1' }, controller: new AbortController(),
  }
  runtime.engine.children.set('child-dup', child)
  async function* stream() {
    yield { type: 'text-delta', index: 0, text: 'hello world' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'hello world' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  for await (const _chunk of runtime.onStream({
    sessionId: 'child-dup', provider: 'openrouter', model: 'vendor/a:free', maxTokens: 100,
  }, stream)) { /* drain */ }

  assert.equal(runtime.scheduler.usage.estimateNextInputGrowth('child-dup'), 3)
  assert.equal(runtime.engine.childStreams.get('child-dup')?.text, 'hello world')
  assert.equal(child.lastRequestStats.visibleChars, 11)
})

test('R2 状态事件携带账本：中途重启不会把已花额度归零', () => {
  const { runtime, session } = setup()
  const plan = buildDeterministicPlan({ sessionId: session.id, taskText: '修改多个模块并补充测试', cwd: '/tmp', complexity: 'standard' })
  const budget = budgetFor('standard')
  session.append('user/message', durableMessage('workplan', 'plan', {
    kind: 'workplan-plan-v2', version: 2, planId: plan.planId, plan, budget,
  }))
  const record = {
    sessionId: session.id, plan, statuses: createStatuses(plan), budget,
    usage: emptyUsage(), running: false, errors: [], history: [], revision: 0,
  }
  record.usage.billedTokens = 12_345
  record.usage.totalTokens = 12_345
  record.usage.requests = 7
  runtime.engine.state.records.set(session.id, record)
  runtime.engine.updateRow(record, session, record.statuses[0], {
    status: 'done', closure: 'verified', progress: 100,
  })

  const replayed = runtime.store.reconstruct(session)
  assert.equal(replayed?.usage?.billedTokens, 12_345)
  assert.equal(replayed?.usage?.requests, 7)
  assert.equal(remainingFor(replayed, 'executor'), 240_000 - 12_345)
})

test('R3 只读任务禁止命令行；shell 写操作被记为 mutating', () => {
  const { runtime } = setup()
  const plan = buildDeterministicPlan({ sessionId: 'ro', taskText: '只读核对数据', cwd: '/tmp', complexity: 'standard' })
  plan.readOnly = true
  const record = {
    sessionId: 'ro', plan, statuses: createStatuses(plan), budget: budgetFor('standard'),
    usage: emptyUsage(), running: false,
  }
  const childSession = { id: 'child-ro', header: { parentSession: 'ro' }, append() {} }
  runtime.engine.children.set('child-ro', {
    childId: 'child-ro', record, session: childSession, childSession,
    row: record.statuses[0], subtask: plan.stages[0].subtasks[0], controller: new AbortController(),
  })
  const allow = async () => ({ kind: 'allow' })
  const exec = (name, args) => ({ name, arguments: args, agent: { session: childSession } })

  return Promise.all([
    runtime.engine.onToolPreExecute(exec('bash', { command: 'cat a.txt' }), allow),
    runtime.engine.onToolPreExecute(exec('read', { path: 'a.txt' }), allow),
    runtime.engine.onToolPreExecute(exec('write', { path: 'a.txt', content: 'x' }), allow),
  ]).then(([bash, read, write]) => {
    assert.equal(bash.kind, 'deny')
    assert.equal(read.kind, 'allow')
    assert.equal(write.kind, 'deny')

    assert.equal(isMutatingShellCommand('echo hacked > secret.txt'), true)
    assert.equal(isMutatingShellCommand('cat a.txt'), false)
    assert.equal(isMutatingShellCommand('sed -i s/a/b/ a.txt'), true)

    const readOnlyRecord = { plan: { readOnly: true, domain: 'research' }, toolEvidence: [] }
    const row = { subtaskId: 'T1' }
    recordToolEvidence(readOnlyRecord, row, { callId: 'call-read', name: 'read', arguments: { path: 'a.txt' } }, {
      isError: false, content: [{ type: 'text', text: 'ok' }],
    })
    recordToolEvidence(readOnlyRecord, row, { callId: 'call-bash', name: 'bash', arguments: { command: 'echo hacked > secret.txt' } }, {
      isError: false, meta: { exitCode: 0 }, content: [{ type: 'text', text: '' }],
    })
    const quality = evaluateQuality({
      record: readOnlyRecord,
      row,
      subtask: { kind: 'execute', readOnly: true, acceptance: ['只读核对'] },
      parsed: { acceptance: [{ criterion: '只读核对', result: 'pass', evidence: '读取 a.txt 完成核对', evidenceCallId: 'call-read' }] },
      artifacts: [],
    })
    assert.equal(quality.ok, false)
    assert.ok(quality.reasons.some((reason) => /只读任务违规修改了文件/.test(reason)))
  })
})

test('R4 repair 与 executor 使用同一套账本口径', () => {
  assert.equal(workRole('repair'), 'executor')
  assert.equal(workRole('recheck'), 'review')
  const record = {
    plan: { stages: [{ subtasks: [{ id: 'T1', kind: 'execute' }, { id: 'T3', kind: 'repair' }] }] },
    budget: budgetFor('complex', { subtaskCount: 2 }),
    usage: emptyUsage(),
  }
  record.usage.billedTokens = 10_000
  record.usage.totalTokens = 10_000
  record.usage.roleBilledTokens = { executor: 10_000 }
  assert.equal(remainingFor(record, 'repair'), remainingFor(record, 'executor'))
})

test('R5 已完成的执行类子任务未用完的份额可以借给后续任务', () => {
  const record = {
    plan: { stages: [{ subtasks: [{ id: 'T1', kind: 'execute' }, { id: 'T2', kind: 'execute' }] }] },
    budget: budgetFor('complex', { subtaskCount: 2 }),
    usage: emptyUsage(),
    statuses: [{ subtaskId: 'T1', status: 'done' }, { subtaskId: 'T2', status: 'pending' }],
  }
  record.usage.subtaskUsage = { T1: { requests: 1, reservedTokens: 10_000, billedTokens: 10_000 } }
  const share = subtaskShareFor(record, 'T2')
  assert.equal(share.limit, 200_000)
  assert.equal(share.borrowed, 190_000)
  assert.equal(share.remaining, 390_000)

  record.statuses[0].status = 'in_progress'
  assert.equal(subtaskShareFor(record, 'T2').borrowed, 0, '进行中的份额仍可能用到，不能借')
})

test('R6 暂停行可以被显式派发，不再误报续跑额度用完', async () => {
  const { runtime, session, agent } = setup({ sessionId: 'paused' })
  const plan = buildDeterministicPlan({ sessionId: 'paused', taskText: '修改多个模块并补充测试', cwd: '/tmp', complexity: 'standard' })
  const record = {
    sessionId: 'paused', plan, statuses: createStatuses(plan), budget: budgetFor('standard'),
    usage: emptyUsage(), running: false, cancelled: false, hold: null, resumeCount: 0, revision: 0,
    errors: [], history: [],
  }
  record.statuses[0].status = 'paused'
  runtime.engine.state.records.set('paused', record)
  const result = await runtime.engine.dispatch(session, agent, { mode: 'async', approved: true })
  assert.equal(result.ok, true)
  assert.notEqual(result.code, 'RESUME_EXHAUSTED')
})

test('R7 规模提醒的闸门在工具边界生效：未获选择必须返回 AWAITING_CHOICE', async () => {
  const { runtime, session } = setup({ sessionId: 'choice' })
  const plan = buildDeterministicPlan({ sessionId: 'choice', taskText: '修改多个模块并补充测试', cwd: '/tmp', complexity: 'standard' })
  const record = {
    sessionId: 'choice', plan, statuses: createStatuses(plan), budget: budgetFor('standard'),
    usage: emptyUsage(), running: false, awaitingChoice: true, cancelled: false, hold: null,
    resumeCount: 0, revision: 0, errors: [], history: [],
  }
  runtime.engine.state.records.set('choice', record)
  const result = await createDispatchTool(runtime).execute({ mode: 'wait' }, { agent: { session } })
  assert.equal(result.code, 'AWAITING_CHOICE')
  assert.equal(record.running, false)
})

test('R7b 失败的 dispatch 不得悄悄清掉「等用户选择」状态', async () => {
  const { runtime, session, agent } = setup({ sessionId: 'choice-fail' })
  const plan = buildDeterministicPlan({ sessionId: 'choice-fail', taskText: '修改多个模块并补充测试', cwd: '/tmp', complexity: 'standard' })
  const record = {
    sessionId: 'choice-fail', plan, statuses: createStatuses(plan), budget: budgetFor('standard'),
    usage: emptyUsage(), running: false, awaitingChoice: true, cancelled: false, hold: null,
    resumeCount: 99, revision: 0, errors: [], history: [],
  }
  record.statuses[0].status = 'blocked'
  record.statuses[0].blockedKind = 'stall'
  record.statuses[0].startedAt = Date.now() - 1000
  record.statuses[0].finishedAt = Date.now()
  runtime.engine.state.records.set('choice-fail', record)
  const result = await runtime.engine.dispatch(session, agent, { mode: 'async', approved: true })
  assert.equal(result.ok, false)
  assert.equal(record.awaitingChoice, true, '只有真正启动成功才能解除等待状态')
})

test('R8 止损只认连续失败：中间成功一次就重新计数', () => {
  const { runtime } = setup()
  const child = {
    childId: 'child-stall', record: { plan: { readOnly: false }, toolEvidence: [] },
    session: { id: 's', header: {}, append() {} }, row: { subtaskId: 'T1' },
    subtask: { kind: 'execute' }, controller: new AbortController(),
    steps: 1, consecutiveErrors: 0, totalSuccesses: 0, failingSignatures: new Map(),
    lastSignature: '', repeatFailCount: 0, abortError: null,
  }
  runtime.engine.children.set('child-stall', child)
  const childSession = { id: 'child-stall', header: {}, append() {} }
  const fail = () => runtime.engine.onToolResult(
    { callId: 'x', name: 'bash', arguments: { command: 'same' }, agent: { session: childSession } },
    { isError: true, content: [] },
  )
  const ok = () => runtime.engine.onToolResult(
    { callId: 'y', name: 'read', arguments: { path: 'ok' }, agent: { session: childSession } },
    { isError: false, content: [] },
  )
  fail(); ok(); fail(); ok(); fail()
  assert.equal(child.controller.signal.aborted, false, '三次失败中间隔了成功，不是连续')
  fail(); fail()
  assert.equal(child.controller.signal.aborted, true, '连续三次同样的失败必须止损')
})

test('R9 进度只有一套公式，受阻行保留已完成的部分进度', () => {
  const blocked = planSnapshot({ statuses: [{ subtaskId: 'T1', status: 'blocked', progress: 85 }] })
  assert.equal(blocked.stats.progress, 85)
  const mixed = planSnapshot({
    statuses: [
      { subtaskId: 'T1', status: 'done', progress: 100 },
      { subtaskId: 'T2', status: 'blocked', progress: 85 },
    ],
  })
  assert.equal(mixed.stats.progress, 93)
})

test('R10 结算后不再挂幽灵在途预留', () => {
  const record = { plan: { complexity: 'complex' }, budget: budgetFor('complex'), usage: emptyUsage() }
  const ledger = new UsageLedger()
  ledger.attach('session-est', record, 'executor')
  const ticket = ledger.begin({ sessionId: 'session-est', inputTokens: 100, maxTokens: 500, provider: 'p', model: 'm' })
  ledger.finish(ticket, { refund: false })
  assert.equal(record.usage.pendingReservations, 0)
  assert.equal(record.usage.estimatedTokens, 0)
})

test('R10b 退款后的更小用量按时间覆盖，不被旧的较大快照锁死', () => {
  const { runtime, session } = setup({ sessionId: 'refund' })
  const plan = buildDeterministicPlan({ sessionId: 'refund', taskText: '修改多个模块并补充测试', cwd: '/tmp', complexity: 'standard' })
  const budget = budgetFor('standard')
  session.append('user/message', durableMessage('workplan', 'plan', {
    kind: 'workplan-plan-v2', version: 2, planId: plan.planId, plan, budget,
  }))
  const record = {
    sessionId: 'refund', plan, statuses: createStatuses(plan), budget,
    usage: emptyUsage(), running: false, errors: [], history: [], revision: 0,
  }
  runtime.engine.state.records.set('refund', record)
  record.usage.billedTokens = 10_000
  record.usage.totalTokens = 10_000
  runtime.engine.updateRow(record, session, record.statuses[0], { status: 'in_progress', progress: 5 })
  record.usage.billedTokens = 9_000
  record.usage.totalTokens = 9_000
  runtime.engine.updateRow(record, session, record.statuses[0], { status: 'blocked', error: '模型不可用' })
  const replayed = runtime.store.reconstruct(session)
  assert.equal(replayed?.usage?.billedTokens, 9_000)
})

test('R3b 强制收尾关闭 shell 取数，但保留测试命令与写产物', async () => {
  const { runtime } = setup()
  const plan = buildDeterministicPlan({ sessionId: 'wrap', taskText: '修改多个模块并补充测试', cwd: '/tmp', complexity: 'standard' })
  const record = {
    sessionId: 'wrap', plan, statuses: createStatuses(plan), budget: budgetFor('standard'),
    usage: emptyUsage(), running: false,
  }
  const childSession = { id: 'child-wrap', header: { parentSession: 'wrap' }, append() {} }
  runtime.engine.children.set('child-wrap', {
    childId: 'child-wrap', record, session: childSession, childSession,
    row: record.statuses[0], subtask: plan.stages[0].subtasks[0], controller: new AbortController(),
    hardWrapUp: true, deliveryRequest: false,
  })
  const allow = async () => ({ kind: 'allow' })
  const exec = (name, args) => ({ name, arguments: args, agent: { session: childSession } })
  assert.equal((await runtime.engine.onToolPreExecute(exec('bash', { command: 'cat a.txt' }), allow)).kind, 'deny')
  assert.equal((await runtime.engine.onToolPreExecute(exec('bash', { command: 'curl https://example.com' }), allow)).kind, 'deny')
  assert.equal((await runtime.engine.onToolPreExecute(exec('bash', { command: 'npm test' }), allow)).kind, 'allow')
  assert.equal((await runtime.engine.onToolPreExecute(exec('bash', { command: 'echo done > out.txt' }), allow)).kind, 'allow')
  assert.equal((await runtime.engine.onToolPreExecute(exec('write', { path: 'out.txt', content: 'x' }), allow)).kind, 'allow')
})

test('R11 澄清答复看内容，不看字数', () => {
  assert.equal(isSubstantiveClarificationAnswer('继续'), false)
  assert.equal(isSubstantiveClarificationAnswer('你看着办'), false)
  assert.equal(isSubstantiveClarificationAnswer('用A'), true)
  assert.equal(isSubstantiveClarificationAnswer('300122'), true)
  assert.equal(isSubstantiveClarificationAnswer('用第二个方案'), true)
})

test('R12 同一任务按“归一化文本”判断，空格与大小写不算新任务', () => {
  assert.equal(isSameTask({ plan: { originalRequest: '修复 Bug' } }, ' 修复  bug '), true)
  assert.equal(isSameTask({ plan: { originalRequest: '修复 Bug' } }, '修复另一个问题'), false)
})

test('R13 错误结束即使带证据块也不能伪装成完成', () => {
  const parsed = parseEvidence({
    stopReason: 'error',
    output: [{ type: 'text', text: '正文\n<!-- WORKPLAN_EVIDENCE:START -->\n{"status":"done","summary":"x","acceptance":[{"criterion":"x","result":"pass","evidence":"y"}]}\n<!-- WORKPLAN_EVIDENCE:END -->' }],
  })
  assert.equal(parsed.blocked, true)
})

test('R14 工具调用只在一处计数，content 与 tool_calls 同时出现不重复', () => {
  const content = [{ type: 'tool-call', name: 'bash', arguments: 'x'.repeat(400) }]
  const contentOnly = estimateMessagesTokens([{ role: 'assistant', content }])
  const both = estimateMessagesTokens([{
    role: 'assistant',
    content,
    tool_calls: [{ function: { name: 'bash', arguments: 'x'.repeat(400) } }],
  }])
  assert.equal(both, contentOnly)
})

test('R15 目录网络失败后 60 秒内不再重复等待超时', async () => {
  let calls = 0
  const catalog = new OpenRouterCatalog({
    cacheFile: null,
    fetchImpl: async () => {
      calls += 1
      throw new Error('offline')
    },
  })
  await catalog.load()
  const afterFirst = calls
  await catalog.load()
  assert.equal(afterFirst, 1)
  assert.equal(calls, 1)
  assert.equal(catalog.error, 'offline')
})

test('R16 单一事实来源：角色/只读/进度不再各写一套', () => {
  const read = (name) => readFileSync(new URL(`../src/${name}`, import.meta.url), 'utf8')
  const quality = read('quality.js')
  const client = read('client.js')
  const engine = read('engine.js')
  const usage = read('usage.js')
  const plan = read('plan.js')

  assert.equal(/MUTATING_TOOL\s*=/.test(quality), false, '只读工具名单不得在 quality.js 里再复制一份')
  assert.match(quality, /isMutatingToolName/)
  assert.match(client, /stats\.progress/, '客户端必须显示服务端算好的进度')
  assert.match(engine, /workRole\(subtask\.kind\)/, '调度角色必须走统一角色函数')
  assert.match(engine, /workRole\(binding\.role\)/, '请求角色必须走统一角色函数')
  assert.match(usage, /from '\.\/policy\.js'/)
  assert.match(plan, /progressFromStatuses/)
})
