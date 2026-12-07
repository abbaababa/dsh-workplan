import test from 'node:test'
import assert from 'node:assert/strict'
import { OpenRouterCatalog } from '../src/catalog.js'
import { createWorkplanRuntime } from '../src/runtime.js'
import { detectTaskDomain, hasWorkIntent, isPureEmotionalFeedback, needsClarificationFirst, shouldPlanTask } from '../src/plan.js'
import { capability, makeAgent, makeCtx, makeSession, populatedCatalog } from './v7-helper.mjs'

const REAL_ORIGINAL = '中国股票智飞生物下周一直到12月31日，每个交易日具体走势如何？请最终成果必须通俗易懂地解释明白你们所说的每一句话。用户是相关领域白痴！'
const ICBC_CLARIFY = '中国股票工商银行下周一直到12月31日，每个交易日具体走势如何？\n请将最终成果中的每一句话必须通俗易懂地向用户解释明白，因为用户是相关领域白痴！\n\n对以上内容有任何不清楚的地方必须先询问用户得到用户明确答复后才能开始！'
const REAL_PLAN = '# 智飞生物大白话分析报告\n\n1. 核实行情与公告\n2. 逐日事件日历与情景分析\n3. 逐项验收'
const ANGRY_TASK = '你实在太笨了 用户说了，复杂任务使用/plan模式，用户批准了此复杂任务的执行计划后，应该自动触发dsh-workplan插件，这类问题你修了几次都没修好，你的逻辑很混乱啊！'

test('a real request quoting 白痴 stays plannable; only short pure feedback is skipped', () => {
  assert.equal(shouldPlanTask(`${REAL_ORIGINAL}\n${REAL_PLAN}`), true)
  assert.equal(shouldPlanTask(REAL_ORIGINAL), true)
  assert.equal(shouldPlanTask(ICBC_CLARIFY), true)
  assert.equal(needsClarificationFirst(ICBC_CLARIFY), true)
  assert.deepEqual(detectTaskDomain(ICBC_CLARIFY), { domain: 'research', readOnly: false })
  assert.equal(shouldPlanTask('你怎么这么笨 根本没有修复 用户刚才试了 你太笨了'), false)
  assert.equal(shouldPlanTask('你实在太笨了 你的脑子逻辑混乱！'), false)
  assert.equal(isPureEmotionalFeedback('你实在太笨了 你的脑子逻辑混乱！'), true)
  assert.equal(shouldPlanTask('你实在太笨了，这个插件的批准触发逻辑必须修复并验证，别再静默跳过'), true)
  /* A complaint without any work verb stays conversational, as before. */
  assert.equal(shouldPlanTask(ANGRY_TASK), false)
})

test('approved-plan work intent ignores emotional wording but still rejects non-work text', () => {
  assert.equal(hasWorkIntent(`${REAL_ORIGINAL}\n${REAL_PLAN}`), true)
  assert.equal(hasWorkIntent('今天天气不错，随便聊聊'), false)
  assert.equal(hasWorkIntent('short'), false)
})

function setup() {
  const session = makeSession()
  const agent = makeAgent(session, 'openrouter', 'vendor/a:free')
  const ctx = makeCtx({ sessions: [session] })
  const catalog = populatedCatalog(OpenRouterCatalog, [capability('vendor/a:free'), capability('vendor/b:free')])
  const runtime = createWorkplanRuntime(ctx, { cwd: '/tmp', autoDispatch: true, catalog, minRequestIntervalMs: 1 })
  return { session, agent, ctx, runtime }
}

test('approving a plan whose original request contains 白痴 auto-starts the workplan', async () => {
  const { session, agent, ctx, runtime } = setup()
  session.append('user/message', {
    role: 'user', content: [{ type: 'text', text: REAL_ORIGINAL }], source: { kind: 'user' },
  }, { surfaceOp: 'append' })
  runtime.onToolResult(
    { callId: 'approval-beginner', name: 'exit_plan_mode', arguments: { plan: REAL_PLAN }, agent },
    { isError: false, value: { approved: true }, content: [] },
  )
  const starting = runtime.engine.approvalStarts.get(session.id)
  assert.ok(starting, 'approval must start a workplan instead of being silently vetoed')
  assert.equal((await starting).ok, true)
  const record = runtime.engine.record(session)
  assert.match(record.plan.originalRequest, /白痴/)
  assert.match(record.plan.originalRequest, /智飞生物大白话分析报告/)
  await record.dispatchPromise
  assert.ok(ctx.activations.length >= 1)
})
