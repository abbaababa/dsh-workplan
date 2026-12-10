import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { OpenRouterCatalog } from '../src/catalog.js'
import { buildChildPrompt, parseEvidence, shouldPlanTask } from '../src/plan.js'
import { evaluateQuality, isTestCommand } from '../src/quality.js'
import { createWorkplanRuntime } from '../src/runtime.js'
import { SessionStore, verifyArtifacts } from '../src/store.js'
import {
  budgetFor,
  deliveryReserveTokens,
  emptyUsage,
  remainingFor,
  UsageLedger,
} from '../src/usage.js'
import { capability, makeAgent, makeCtx, makeSession, populatedCatalog } from './v7-helper.mjs'

// 7.4.4：把「钱在交付前烧光」这条事故链钉死成回归。
// 真实事故（2026-12-08 海航 T1，wp-b5730c7d）：
//   第 20 步 maxTokens=10250 → 第 21 步交付 16384 → 第 22 步又交付 16384 →
//   第 23 次请求 maxTokens=0 被拒（WORKPLAN_BUDGET_EXCEEDED），486204/500000 收场。
// 三条根因：①交付预留不是硬预留，普通请求可以吃光；②输入估算只按「上次估算+增量」，
// 不以上一次真实输入为下界，实际成本远高于预留；③软收尾只是建议，模型照样多跑 5 步。

function setup(input = {}) {
  const session = makeSession(input.sessionId ?? 'r744-root')
  const agent = makeAgent(session)
  const ctx = makeCtx({ ...input, sessions: [session] })
  const catalog = populatedCatalog(OpenRouterCatalog, [capability('vendor/a:free')])
  const runtime = createWorkplanRuntime(ctx, {
    cwd: '/tmp',
    autoDispatch: input.autoDispatch === true,
    catalog,
    minRequestIntervalMs: 1,
  })
  return { session, agent, ctx, runtime, catalog }
}

function recordFor(domain = 'deliverable', billed = 0, complexity = 'complex') {
  const record = {
    plan: {
      domain,
      complexity,
      planId: 'wp-744',
      stages: [{ id: 'S1', subtasks: [{ id: 'T1', kind: 'execute' }] }],
    },
    budget: budgetFor(complexity),
    usage: emptyUsage(),
    statuses: [{ subtaskId: 'T1', kind: 'execute', status: 'in_progress' }],
  }
  if (billed > 0) {
    Object.assign(record.usage, {
      requests: 10,
      billedTokens: billed,
      totalTokens: billed,
      roleTokens: { executor: billed },
      roleBilledTokens: { executor: billed },
      subtaskUsage: { T1: { requests: 10, reservedTokens: 0, billedTokens: billed } },
    })
  }
  return record
}

function registerChild(runtime, childId, record) {
  const session = makeSession(childId)
  session.header.origin = 'subagent'
  const child = {
    childId,
    record,
    session,
    agent: { id: 'parent' },
    row: record.statuses[0],
    subtask: { id: 'T1', kind: 'execute' },
    steps: 5,
    controller: new AbortController(),
  }
  runtime.scheduler.attach(childId, record, 'executor')
  runtime.engine.children.set(childId, child)
  return child
}

test('R10 事故复现：普通请求永远吃不掉交付预留，被拦下时仍付得起一次完整交付', () => {
  const ledger = new UsageLedger()
  const record = recordFor('deliverable')
  ledger.attach('child-accident', record, 'executor')

  const request = { sessionId: 'child-accident', inputTokens: 60_000, maxTokens: 16_384, subtaskId: 'T1', provider: 'openrouter', model: 'vendor/a:free' }
  let denial = null
  let granted = 0
  for (let i = 0; i < 20; i += 1) {
    let ticket
    try {
      ticket = ledger.begin(request)
    } catch (error) {
      denial = error
      break
    }
    granted += 1
    ledger.observe(ticket, { inputTokens: 60_000, cacheReadTokens: 40_000, outputTokens: 4_000, totalTokens: 104_000 })
    ledger.finish(ticket)
  }

  assert.ok(denial, '普通请求最终必须被拦下，不能无限放行')
  assert.match(denial.message, /保留/, '拦下原因必须是「为交付保留」，而不是「硬上限已经烧穿」')
  assert.ok(granted < 7, `普通请求不该被放到第 7 次（实际 ${granted} 次）`)

  const remaining = remainingFor(record, 'root')
  assert.ok(
    remaining >= 60_000 + 16_384,
    `被拦下时剩余 ${remaining} 必须仍然够一次完整交付（输入 60000 + 输出 16384）`,
  )

  const delivery = ledger.begin({ ...request, delivery: true })
  assert.ok(delivery, '预留必须让最后一次交付真的发得出去')
  assert.ok(
    delivery.reserved <= remaining,
    '交付预留不得超过剩余额度（绝不超发）',
  )
})

test('R11 输入估算以上一次真实输入为下界，只许偏高', () => {
  const ledger = new UsageLedger()
  const record = recordFor('engineering')
  ledger.attach('child-estimate', record, 'executor')
  const ticket = ledger.begin({ sessionId: 'child-estimate', inputTokens: 50_000, maxTokens: 8_000, provider: 'openrouter', model: 'vendor/a:free' })
  ledger.observe(ticket, { inputTokens: 50_000, outputTokens: 1_000, totalTokens: 51_000 })
  ledger.finish(ticket)

  const estimate = ledger.estimateNextInputTokens('child-estimate')
  assert.ok(estimate >= 55_000, `估算 ${estimate} 必须以真实输入 50000 为下界（×1.1）`)
})

test('R12 软收尾后只再给 2 步，之后取数通道强制关闭', async () => {
  const { runtime } = setup()
  const child = registerChild(runtime, 'child-wrapup', recordFor('engineering', 100_000))
  child.steps = 17
  child.softWrapUp = true
  const agent = { session: child.session }

  await runtime.onPreStep({ agent, step: 18, turn: 1, messages: [] }, async () => ({ kind: 'enter' }))

  assert.equal(child.hardWrapUp, true, '复杂任务软上限 16 步 + 2 步宽限 = 第 18 步必须强制收尾')
  const directives = child.session.events.filter((event) => event.type === 'user/message'
    && JSON.stringify(event.data ?? {}).includes('workplan-hard-wrapup-v1'))
  assert.equal(directives.length, 1, '强制收尾指令必须真的写进子代理会话')

  const call = (name, args = {}) => runtime.onToolPreExecute(
    { name, arguments: args, agent },
    async () => ({ kind: 'allow' }),
  )
  assert.equal((await call('read', { path: 'raw.json' })).kind, 'deny', '强制收尾后不得继续读文件取数')
  assert.equal((await call('web_fetch', { url: 'https://example.com' })).kind, 'deny', '强制收尾后不得继续联网取数')
  assert.equal((await call('grep', { pattern: 'x', path: '/tmp' })).kind, 'deny', '强制收尾后不得继续搜索')
  assert.equal((await call('write', { path: '/tmp/report.html', content: '<html></html>' })).kind, 'allow', '写产物必须放行')
  assert.equal((await call('bash', { command: 'npm test' })).kind, 'allow', '最后一次真实验证必须放行')
})

test('R13 单次写入超过上限直接拒绝并给出分块写法', async () => {
  const { runtime } = setup()
  const child = registerChild(runtime, 'child-chunk', recordFor('engineering'))
  const call = (name, args = {}) => runtime.onToolPreExecute(
    { name, arguments: args, agent: { session: child.session } },
    async () => ({ kind: 'allow' }),
  )

  assert.equal((await call('write', { path: '/tmp/a.md', content: 'x'.repeat(4000) })).kind, 'allow')
  const denied = await call('write', { path: '/tmp/a.md', content: 'x'.repeat(4001) })
  assert.equal(denied.kind, 'deny')
  assert.match(denied.reason, /分块/)
  assert.match(denied.reason, /4000/)

  assert.equal((await call('apply_patch', { input: 'x'.repeat(6000) })).kind, 'allow')
  const patchDenied = await call('apply_patch', { input: 'x'.repeat(6001) })
  assert.equal(patchDenied.kind, 'deny')
  assert.match(patchDenied.reason, /6000/)
})

test('R14 计划已存在时调高预算真的生效、可重放、且只允许上调', async () => {
  const { session, agent, runtime } = setup()
  await runtime.dispatch(session, agent, { task: '修改多个模块并补充测试', maxTotalTokens: 500_000 })
  assert.equal(runtime.engine.record(session).budget.maxTotalTokens, 500_000)

  const raised = await runtime.dispatch(session, agent, { maxTotalTokens: 900_000 })
  assert.equal(runtime.engine.record(session).budget.maxTotalTokens, 900_000, '计划已存在时上调必须真的落到账本')
  assert.equal(raised?.budgetRaised?.ok, true)

  await new Promise((resolve) => setImmediate(resolve))
  const replayed = new SessionStore().reconstruct(session)
  assert.equal(replayed.budget.maxTotalTokens, 900_000, '重放后预算必须仍是 900000')

  await runtime.dispatch(session, agent, { maxTotalTokens: 100_000 })
  assert.equal(runtime.engine.record(session).budget.maxTotalTokens, 900_000, '只允许上调，绝不下调')
})

test('R17 真实输入远大于估算时，引擎必须提前切到交付而不是继续发普通请求', async () => {
  const { runtime } = setup()
  const record = recordFor('deliverable', 300_000)
  const child = registerChild(runtime, 'child-estimate-decision', record)
  // 上一次真实输入 100k：估算必须至少 110k。旧代码没有这条下界，会按 0 估算，
  // 于是算出「还付得起普通请求」，实际一发就吃掉 110k（事故就是这样烧穿预留的）。
  runtime.scheduler.usage.sessionInputs.set('child-estimate-decision', {
    inputTokens: 0,
    actualInputTokens: 100_000,
    at: Date.now(),
  })

  const config = await runtime.onRequest(
    { agent: { session: child.session } },
    async () => ({ provider: 'openrouter', model: 'vendor/a:free', reasoningEffort: 'high', maxTokens: 16_384 }),
  )

  assert.equal(child.deliveryRequest, true, '必须提前进入交付模式')
  assert.equal(config.maxTokens, 16_384, '交付必须拿到完整输出额度')
  assert.equal(deliveryReserveTokens(record, 110_000) > 0, true)
})

test('R19 预算判死的行：没加钱不能重跑，加钱之后必须能真的救回来', async () => {
  const { session, agent, ctx, runtime } = setup()
  const created = await runtime.engine.createPlan(session, agent, '修改多个模块并补充测试', 0, {
    autoDispatch: false,
    maxTotalTokens: 500_000,
  })
  assert.equal(created.ok, true)
  const record = runtime.engine.record(session)
  Object.assign(record.statuses[0], {
    status: 'blocked',
    closure: 'blocked',
    blockedKind: 'budget',
    startedAt: Date.now() - 60_000,
    finishedAt: Date.now() - 30_000,
    error: '工作计划 Token 预算不足（Token 硬上限）：已预留 480000，本次需要 24000 > 总上限 500000；未发送新请求',
  })

  const rejected = await runtime.dispatch(session, agent, {})
  assert.equal(rejected?.code, 'BUDGET_EXHAUSTED', '没加钱之前不能重跑，否则只会再撞一次墙')
  assert.equal(ctx.activations.length, 0)

  const raised = await runtime.dispatch(session, agent, { maxTotalTokens: 900_000 })
  assert.equal(raised?.budgetRaised?.ok, true)

  const revived = await runtime.dispatch(session, agent, { mode: 'wait' })
  assert.ok(ctx.activations.length > 0, '加钱之后必须真的重新派发子代理，而不是继续拒绝')
  assert.notEqual(revived?.code, 'BUDGET_EXHAUSTED')
})

test('R20 建计划时就提醒「拆任务还是加预算」，小任务不打扰', async () => {
  const { runtime } = setup()

  const smallSession = makeSession('r20-small')
  const small = await runtime.engine.createPlan(smallSession, makeAgent(smallSession), '修改单个文件的函数并跑测试', 0, { autoDispatch: false })
  assert.equal(small.ok, true)
  assert.ok(small.estimatedSteps <= 18, `小任务预估 ${small.estimatedSteps} 步，不该触发提醒`)
  assert.equal(small.sizeAdvice, null, '小任务不该打扰用户')

  const bigSession = makeSession('r20-big')
  const hugeTask = '将仓库内所有 40 个模块逐一重构，并补充测试、文档与迁移脚本，同时更新全部 README，最后运行全部测试并输出审计报告'
  const big = await runtime.engine.createPlan(bigSession, makeAgent(bigSession), hugeTask, 0, { autoDispatch: false })
  assert.equal(big.ok, true)
  assert.ok(big.estimatedSteps > 18, `超大任务预估 ${big.estimatedSteps} 步，必须触发提醒`)
  assert.ok(big.sizeAdvice, '必须给出二选一建议')
  assert.match(big.sizeAdvice.message, /拆成 2 个计划/)
  assert.match(big.sizeAdvice.message, /900000|1000000/)
  const notice = bigSession.events.find((event) => event.type === 'user/message'
    && JSON.stringify(event.data ?? {}).includes('TASK_TOO_LARGE'))
  assert.ok(notice, '规模提醒必须真的写进会话，用户才看得到')
})

test('R21 拆成两个计划时，第二段自动带上第一段的交接摘要（不从头再查一遍）', async () => {
  const { session, agent, runtime } = setup()
  const first = await runtime.engine.createPlan(session, agent, '收集并核对 2026 年三季度全部财务数据', 0, { autoDispatch: false })
  assert.equal(first.ok, true)
  const record = runtime.engine.record(session)
  Object.assign(record.statuses[0], {
    status: 'done',
    closure: 'verified',
    summary: '已核对 45 项数据，全部来自交易所原始公告',
    report: '关键结论：营收同比增长 12.3%，毛利率 28.1%。',
    artifacts: [{ ref: '/tmp/fin-data.csv', valid: true }],
  })

  const second = await runtime.engine.createPlan(session, agent, '基于已有数据撰写最终分析报告', 0, { autoDispatch: false })
  assert.equal(second.ok, true)
  const next = runtime.engine.record(session)
  assert.ok(next.handoffDigest, '第二个计划必须带交接摘要')
  assert.match(next.handoffDigest, /45 项数据/)
  assert.match(next.handoffDigest, /fin-data\.csv/)

  const prompt = buildChildPrompt(next, next.plan.stages[0].subtasks[0])
  assert.match(prompt, /交接摘要/)
  assert.match(prompt, /fin-data\.csv/)

  const replayed = new SessionStore().reconstruct(session)
  assert.match(replayed.handoffDigest ?? '', /fin-data\.csv/, '重放后交接摘要必须还在')
})

test('R22 证据块写成 ```json 围栏（没写 HTML 标记）时也必须被采纳，不能把做完的活判死', () => {
  const body = {
    status: 'done',
    summary: '统计完成：顶层 20 个文件共 186 次 test(。',
    artifacts: ['/tmp/test-inventory.md'],
    acceptance: [
      { criterion: '统计文件数量', result: 'pass', evidence: 'find ... | wc -l 输出 20，退出码 0' },
      { criterion: '写入报告', result: 'pass', evidence: 'realpath 输出 /tmp/test-inventory.md，退出码 0' },
    ],
  }
  // 真实事故形态：模型把证据块写成 ```json 围栏，漏掉了 HTML 注释标记。
  const fenced = `统计完成。\n\n\`\`\`json\n${JSON.stringify(body)}\n\`\`\``
  const parsed = parseEvidence({ stopReason: 'completed', output: [{ type: 'text', text: fenced }] })
  assert.equal(parsed.malformed, false)
  assert.equal(parsed.blocked, false)
  assert.equal(parsed.acceptance.length, 2, '围栏里的逐项证据必须被采纳')
  assert.deepEqual(parsed.artifacts, ['/tmp/test-inventory.md'])

  // 标记有开头、结尾被截断，但 JSON 本身完整：同样要能解析，不能整行作废。
  const cutEnd = `正文\n<!-- WORKPLAN_EVIDENCE:START -->\n${JSON.stringify(body)}`
  const truncated = parseEvidence({ stopReason: 'completed', output: [{ type: 'text', text: cutEnd }] })
  assert.equal(truncated.malformed, false)
  assert.equal(truncated.acceptance.length, 2)

  // 正文里随便一段 JSON 不能被误当成证据。
  const randomJson = '说明：配置是 {"name":"demo","version":1} 这样的对象。'
  const none = parseEvidence({ stopReason: 'completed', output: [{ type: 'text', text: randomJson }] })
  assert.equal(none.acceptance.length, 0, '不像证据的 JSON 不得被误采纳')
  assert.equal(none.blocked, false)
})

test('R23 证据与产物的常见写法差异，不得把做完的活判死', () => {
  // ① 标记变体：小写、冒号两边没空格，也要认。
  const variant = `正文\n<!--workplan_evidence:start-->\n{"status":"done","summary":"ok","artifacts":[],"acceptance":[{"criterion":"x","result":"PASS","evidence":"真实命令退出码 0"}]}\n<!--workplan_evidence:end-->`
  const parsed = parseEvidence({ stopReason: 'completed', output: [{ type: 'text', text: variant }] })
  assert.equal(parsed.malformed, false)
  assert.equal(parsed.acceptance.length, 1, '标记变体必须被识别')

  // ② 弯引号 + 尾逗号：只做不改语义的修复。
  const messy = `正文\n\`\`\`json\n{“status”: “done”, “summary”: “ok”, “artifacts”: [], “acceptance”: [{“criterion”: “x”, “result”: “通过”, “evidence”: “真实命令退出码 0”},],}\n\`\`\``
  const parsed2 = parseEvidence({ stopReason: 'completed', output: [{ type: 'text', text: messy }] })
  assert.equal(parsed2.malformed, false, '弯引号/尾逗号不应被判格式损坏')
  assert.equal(parsed2.acceptance.length, 1)

  // ③ 「通过」的写法归一化：PASS / 通过 / true 都算 pass。
  for (const result of ['PASS', '通过', true]) {
    const quality = evaluateQuality({
      record: { plan: {}, toolEvidence: [] },
      row: { subtaskId: 'T1' },
      subtask: { acceptance: ['x'] },
      parsed: { acceptance: [{ criterion: 'x', result, evidence: '真实命令退出码 0' }] },
      artifacts: [],
    })
    assert.equal(quality.ok, true, `result=${String(result)} 必须算通过`)
  }

  // ④ 产物写法：引号包裹、file:// 前缀，仍指向同一个真实文件。
  const dir = mkdtempSync(join(tmpdir(), 'wp-artifact-'))
  const file = join(dir, 'out.md')
  writeFileSync(file, 'content')
  const rows = verifyArtifacts([`"${file}"`, `file://${file}`], dir, {})
  assert.equal(rows.every((row) => row.valid), true, '带引号或 file:// 的路径必须能识别到同一个文件')
})

test('R24 写完正文才被截断、数组写成单值、测试脚本命令，都不得误判', () => {
  // ① 证据块完整出现在正文末尾，即使 stopReason=max-tokens 也不算「没写完」。
  const complete = `正文\n<!-- WORKPLAN_EVIDENCE:START -->\n{"status":"done","summary":"完成","artifacts":[],"acceptance":[{"criterion":"x","result":"pass","evidence":"退出码 0"}]}\n<!-- WORKPLAN_EVIDENCE:END -->`
  const parsed = parseEvidence({ stopReason: 'max-tokens', output: [{ type: 'text', text: complete }] })
  assert.equal(parsed.blocked, false, '证据完整交完就不该判受阻')
  assert.equal(parsed.acceptance.length, 1)
  // 没有证据块时，截断仍然必须判受阻（不能借此放松）。
  const noEvidence = parseEvidence({ stopReason: 'max-tokens', output: [{ type: 'text', text: '正文写到一半' }] })
  assert.equal(noEvidence.blocked, true)

  // ② artifacts / acceptance 写成单值也要认。
  const single = `正文\n\`\`\`json\n{"status":"done","summary":"ok","artifacts":"a.md","acceptance":{"criterion":"x","result":"pass","evidence":"真实命令退出码 0"}}\n\`\`\``
  const parsed2 = parseEvidence({ stopReason: 'completed', output: [{ type: 'text', text: single }] })
  assert.deepEqual(parsed2.artifacts, ['a.md'])
  assert.equal(parsed2.acceptance.length, 1)

  // ③ 常见的测试脚本命令必须算「真实测试」。
  for (const command of ['npm test', 'bash scripts/test.sh', './run-tests.sh', 'python3 -m pytest -q', 'go test ./...']) {
    assert.equal(isTestCommand('bash', command), true, command)
  }
  assert.equal(isTestCommand('bash', 'echo 全部通过'), false, '假测试仍然不认')
  assert.equal(isTestCommand('bash', 'npm test || true'), false, '假测试仍然不认')
})

test('R25 超大任务建计划后必须停住等用户选择：不回复就一直不花钱', async () => {
  const { session, agent, ctx, runtime } = setup()
  const hugeTask = '将仓库内所有 40 个模块逐一重构，并补充测试、文档与迁移脚本，同时更新全部 README，最后运行全部测试并输出审计报告'
  const created = await runtime.engine.createPlan(session, agent, hugeTask, 0, { autoDispatch: true })
  assert.equal(created.ok, true)
  assert.equal(created.awaitingChoice, true, '偏大任务必须进入「等用户选择」状态')
  assert.equal(created.autoDispatch, false, '等选择时不得自动开跑')
  assert.equal(ctx.activations.length, 0, '用户没选之前一个子代理都不许派')
  assert.equal(runtime.engine.record(session).running, false)

  // 用户一直不回复：等一会儿也不会自己开跑（零消耗）。
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(ctx.activations.length, 0)

  // 用户明确说「先按现有预算跑」后，调用 dispatch 才启动。
  await runtime.dispatch(session, agent, { mode: 'wait' })
  assert.ok(ctx.activations.length > 0, '用户明确答复后才允许开跑')
})

test('R26 会话引用标记不得被当成任务指令（避免问一句话就自动建计划烧钱）', () => {
  const refOnly = '@[中航光电每日走势预测](dsh-session:abc-123) 面对非常复杂任务会怎么样？'
  assert.equal(shouldPlanTask(refOnly), false, '引用标题里的「预测」不算任务指令')
  const realTask = '@[旧会话](dsh-session:abc-123) 帮我重构插件并补充测试'
  assert.equal(shouldPlanTask(realTask), true, '真实任务意图仍要识别')
})

test('R27 等用户选择时，一句「继续」不能替你开烧；预算够了才放行', async () => {
  const { session, agent, ctx, runtime } = setup({ autoDispatch: true })
  const huge = '将仓库内所有 40 个模块逐一重构，并补充测试、文档与迁移脚本，同时更新全部 README，最后运行全部测试并输出审计报告'
  await runtime.engine.createPlan(session, agent, huge, 0, { autoDispatch: true })
  const record = runtime.engine.record(session)
  assert.equal(record.awaitingChoice, true)
  assert.equal(ctx.activations.length, 0)

  const next = async () => ({ kind: 'enter' })
  const userMsg = (text) => ({ role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
  await runtime.onPreStep({ agent, step: 1, turn: 2, messages: [userMsg('继续')] }, next)
  assert.equal(ctx.activations.length, 0, '「继续」不是对规模提醒的答复')
  const nudges = session.events.filter((event) => JSON.stringify(event.data ?? {}).includes('AWAITING_SIZE_CHOICE'))
  assert.ok(nudges.length >= 2, '必须再提醒一次，而不是闷头开跑')

  // 用户选择了「加预算」：预算够跑之后，再说「继续」才真正开始。
  runtime.engine.raiseBudget(session, record, { maxTotalTokens: 1_000_000 })
  await runtime.onPreStep({ agent, step: 1, turn: 3, messages: [userMsg('继续')] }, next)
  if (record.dispatchPromise) await record.dispatchPromise
  assert.ok(ctx.activations.length > 0, '预算够跑后，「继续」应当放行')
})

test('R28 「等用户选择」状态必须能重放，插件重载后不能让一句「继续」偷偷开烧', async () => {
  const { session, agent, runtime } = setup({ autoDispatch: true })
  const huge = '将仓库内所有 40 个模块逐一重构，并补充测试、文档与迁移脚本，同时更新全部 README，最后运行全部测试并输出审计报告'
  await runtime.engine.createPlan(session, agent, huge, 0, { autoDispatch: true })
  const replayed = new SessionStore().reconstruct(session)
  assert.equal(replayed.awaitingChoice, true, '重放后必须仍然是「等选择」状态')
  assert.ok(replayed.plan.estimatedSteps > 18, '重放后仍能算出任务规模')
})

test('R18 端到端：真实账本 + 真实请求规划跑满预算，仍不会出现 maxTokens=0，且交付能把产物写盘', async () => {
  const { runtime } = setup()
  const record = recordFor('deliverable')
  const child = registerChild(runtime, 'child-e2e', record)
  const stepUsage = { inputTokens: 60_000, cacheReadTokens: 40_000, outputTokens: 4_000, totalTokens: 104_000 }

  const runStep = async (config) => {
    const stream = runtime.onStream(
      { sessionId: child.session.id, provider: config.provider, model: config.model, maxTokens: config.maxTokens, messages: [] },
      async function* () {
        yield { type: 'text-delta', index: 0, text: '本轮取数与分析已完成。' }
        yield { type: 'usage', usage: stepUsage }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    )
    for await (const _chunk of stream) { /* 真实结算走 scheduler + UsageLedger */ }
  }

  let deliveryConfig = null
  let steps = 0
  for (; steps < 12; steps += 1) {
    const config = await runtime.onRequest(
      { agent: { session: child.session } },
      async () => ({ provider: 'openrouter', model: 'vendor/a:free', reasoningEffort: 'high', maxTokens: 16_384 }),
    )
    assert.notEqual(config.maxTokens, 0, `第 ${steps + 1} 步不得出现 maxTokens=0（这正是事故的死法）`)
    await runStep(config)
    runtime.onToolResult(
      { name: 'bash', arguments: { command: 'python3 fetch.py' }, agent: { session: child.session } },
      { isError: false, meta: { exitCode: 0 }, content: [{ type: 'text', text: '真实抓取输出'.repeat(400) }] },
    )
    if (child.deliveryRequest === true) {
      deliveryConfig = config
      break
    }
  }

  assert.ok(deliveryConfig, '预算走到边界前必须进入交付，而不是硬撞上限')
  assert.equal(deliveryConfig.maxTokens, 16_384, '交付必须拿到完整输出额度')
  assert.ok(remainingFor(record, 'root') > 0, '交付之后账本必须还有余额，不能烧到 0')

  const write = await runtime.onToolPreExecute(
    { name: 'write', arguments: { path: '/tmp/e2e-report.md', content: '真实产物' }, agent: { session: child.session } },
    async () => ({ kind: 'allow' }),
  )
  assert.equal(write.kind, 'allow', '交付模式必须能把产物真的写盘')
})
