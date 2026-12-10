import test from 'node:test'
import assert from 'node:assert/strict'
import { PLUGIN_VERSION } from '../lib/host.js'
import { createWorkplanRuntime, ENGINE_REVISION } from '../lib/runtime.js'
import { OpenRouterCatalog } from '../lib/catalog.js'
import { capability, makeAgent, makeCtx, makeSession, populatedCatalog } from './v7-helper.mjs'

// The Web/headless profiles load lib/host.js, not src/*.js. These smoke tests
// therefore exercise the exact built artifacts the running DSH imports.
function setup(input = {}) {
  const session = makeSession()
  const agent = makeAgent(session)
  const ctx = makeCtx({ ...input, sessions: [session] })
  const catalog = populatedCatalog(OpenRouterCatalog, [capability('vendor/a:free')])
  const runtime = createWorkplanRuntime(ctx, {
    cwd: '/tmp',
    autoDispatch: false,
    catalog,
    minRequestIntervalMs: 1,
  })
  ctx.toolResultObserver = (exec, result) => runtime.onToolResult(exec, result)
  return { session, agent, ctx, runtime }
}

function evidence(status, summary) {
  return {
    stopReason: status === 'blocked' ? 'completed' : status,
    output: [{
      type: 'text',
      text: `${summary}\n<!-- WORKPLAN_EVIDENCE:START -->\n${JSON.stringify({
        status: status === 'completed' ? 'done' : 'blocked',
        summary,
        artifacts: [],
        acceptance: [{
          criterion: '逐项要求',
          result: status === 'completed' ? 'pass' : 'fail',
          evidence: '真实工具与文件证据',
        }],
      })}\n<!-- WORKPLAN_EVIDENCE:END -->`,
    }],
  }
}

test('L1 构建产物版本与重写标记一致', () => {
  assert.equal(PLUGIN_VERSION, '8.0.0')
  assert.equal(ENGINE_REVISION, '8.0.0-intelligent-kernel')
})

test('L2 构建产物能完成一次真实的只读计划链路', async () => {
  const { session, agent, ctx, runtime } = setup()
  const result = await runtime.dispatch(session, agent, {
    task: '只读核对 README 前 3 行并给出逐项证据',
    mode: 'wait',
  })
  assert.equal(result.ok, true)
  assert.equal(result.deliveryReady, true)
  assert.equal(result.statuses[0].status, 'done')
  assert.equal(result.statuses[0].closure, 'verified')
  assert.ok(Number(result.usage?.billedTokens) >= 0)
  assert.ok(ctx.activations.length >= 1)
  const kinds = session.events
    .map((event) => event?.data?.source?.durable?.kind)
    .filter(Boolean)
  assert.ok(kinds.includes('workplan-plan-v2'), '必须真的写入计划事件')
  assert.ok(kinds.includes('workplan-status-v2'), '必须真的写入状态事件')
  assert.ok(recordHasUsage(session), '状态事件必须携带账本快照')
})

test('L3 构建产物默认走返修 + 独立复检闭环', async () => {
  const { session, agent, ctx, runtime } = setup({
    results: [
      evidence('completed', '实现完成'),
      evidence('blocked', '复盘发现遗漏'),
      evidence('completed', '修复完成'),
      evidence('completed', '独立复检确认返修有效'),
    ],
  })
  const result = await runtime.dispatch(session, agent, {
    task: '全方位重构插件并验证真实根因',
    mode: 'wait',
  })
  assert.equal(ctx.activations.length, 4, '执行 + 复盘 + 返修 + 独立复检')
  assert.equal(result.ok, true)
  assert.equal(result.statuses[1].status, 'done')
  assert.equal(result.statuses[1].verification, 'recheck-verified')
  assert.match(String(result.statuses[1].summary), /独立复检/)
})

function recordHasUsage(session) {
  return session.events.some((event) => {
    const durable = event?.data?.source?.durable
    return durable?.kind === 'workplan-status-v2' && durable.usage && typeof durable.usage === 'object'
  })
}
