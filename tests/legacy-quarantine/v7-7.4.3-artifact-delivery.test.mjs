import test from 'node:test'
import assert from 'node:assert/strict'

import { OpenRouterCatalog } from '../src/catalog.js'
import { evaluateQuality } from '../src/quality.js'
import { createWorkplanRuntime } from '../src/runtime.js'
import { budgetFor, emptyUsage } from '../src/usage.js'
import { capability, makeAgent, makeCtx, makeSession, populatedCatalog } from './v7-helper.mjs'

// 7.4.3：产物型任务的「最后一次交付」必须真的把文件写出来。
// 事故：子代理查完数据后预算见底 → 进入交付模式 → 工具全禁 → 写不出 HTML →
// 只能把源码贴在回复里 → 硬盘上没有产物，主代理不得不手工兜底。

function setup(input = {}) {
  const session = makeSession(input.sessionId ?? 'r743-root')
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

function recordFor(domain, options = {}) {
  return {
    plan: {
      domain,
      readOnly: options.readOnly === true,
      complexity: 'standard',
      planId: 'wp-artifact',
      stages: [{ id: 'S1', subtasks: [{ id: 'T1', kind: 'execute', readOnly: options.readOnly === true }] }],
    },
    budget: budgetFor('standard'),
    usage: emptyUsage(),
    toolEvidence: [],
    statuses: [{ subtaskId: 'T1', kind: 'execute', status: 'in_progress' }],
  }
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
    steps: 3,
    controller: new AbortController(),
    deliveryRequest: true,
  }
  runtime.scheduler.attach(childId, record, 'executor')
  runtime.engine.children.set(childId, child)
  return child
}

test('A1 交付模式放行「写产物」，但仍然拒绝继续取数', async () => {
  const { runtime } = setup()
  const child = registerChild(runtime, 'child-write', recordFor('deliverable'))
  const call = (name, args = {}) => runtime.onToolPreExecute(
    { name, arguments: args, agent: { session: child.session } },
    async () => ({ kind: 'allow' }),
  )

  assert.equal((await call('write', { path: '/tmp/r.html', content: '<html>' })).kind, 'allow', '交付时必须能把产物写盘')
  assert.equal((await call('apply_patch', { input: '*** Begin Patch' })).kind, 'allow')
  assert.equal((await call('bash', { command: 'ls' })).kind, 'deny', '交付模式不得继续取数')
  assert.equal((await call('read', { path: 'a.md' })).kind, 'deny', '交付模式不得继续取数')
})

test('A2 只读子任务即使进入交付模式也不许写文件（只读保护不放松）', async () => {
  const { runtime } = setup()
  const child = registerChild(runtime, 'child-readonly', recordFor('research', { readOnly: true }))
  const denied = await runtime.onToolPreExecute(
    { name: 'write', arguments: { path: '/tmp/r.html' }, agent: { session: child.session } },
    async () => ({ kind: 'allow' }),
  )
  assert.equal(denied.kind, 'deny')
})

test('A3 产物型任务只把源码贴在正文里，不算交付', () => {
  const record = recordFor('deliverable')
  const row = record.statuses[0]
  const subtask = { id: 'T1', kind: 'execute', department: 'documentation', acceptance: ['产出报告文件'] }
  const parsed = { acceptance: [{ criterion: '产出报告文件', result: 'pass', evidence: '完整 HTML 源码已贴在正文' }] }

  const missing = evaluateQuality({ record, row, subtask, parsed, artifacts: [] })
  assert.equal(missing.ok, false)
  assert.ok(missing.reasons.some((reason) => /真实产物文件/.test(reason)))

  const withFile = evaluateQuality({ record, row, subtask, parsed, artifacts: [{ ref: '/tmp/r.html', valid: true }] })
  assert.equal(withFile.ok, true, '真实产物落盘后必须放行')
})

test('A4 非产物型任务不受产物门禁影响', () => {
  for (const domain of ['engineering', 'research']) {
    const record = recordFor(domain)
    const row = record.statuses[0]
    const subtask = { id: 'T1', kind: 'execute', department: 'documentation', acceptance: ['产出报告文件'] }
    const parsed = { acceptance: [{ criterion: '产出报告文件', result: 'pass', evidence: '真实命令输出与退出码 0' }] }
    assert.equal(evaluateQuality({ record, row, subtask, parsed, artifacts: [] }).ok, true, domain)
  }
})
