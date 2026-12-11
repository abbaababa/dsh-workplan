// 10.0 P6 端到端 mock：服务建计划 → JIT 展开 → 并行车道 → 归并 → 完成；工具/宿主接线。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { WorkplanService10 } from '../lib10/v10/service.js'
import { apply } from '../lib10/v10/host.js'
import { createWorkplanTools10 } from '../lib10/v10/tools.js'

const planJson = JSON.stringify({
  intent: '做一份调研报告',
  packages: [
    { title: '取证', goal: '收集资料', inputs: [], deliverable: '取证结果（会话内）', acceptance: ['覆盖来源A', '覆盖来源B'], quality: [], dependsOn: [], readOnly: true, workload: 'medium', taskKind: 'data', axis: 'source', expandPolicy: 'auto', laneHints: ['来源A', '来源B'], effort: 'heavy' },
    { title: '分析', goal: '分析资料', inputs: [], deliverable: '分析结论（会话内）', acceptance: ['结论有出处'], quality: [], dependsOn: [1], readOnly: true, workload: 'small', taskKind: 'analysis', axis: 'none', expandPolicy: 'never', laneHints: [], effort: 'heavy' },
    { title: '成稿', goal: '写报告', inputs: [], deliverable: '报告（会话内）', acceptance: ['包含结论'], quality: [], dependsOn: [2], readOnly: true, workload: 'small', taskKind: 'doc', axis: 'none', expandPolicy: 'never', laneHints: [], effort: 'light' },
  ],
})

const lanesJson = JSON.stringify({
  lanes: [
    { title: '来源A', goal: '抓来源A', inputs: [], deliverable: 'A结果（会话内）', acceptance: ['完成A'], quality: [], dependsOnLanes: [], covers: ['A1'], readOnly: true, workload: 'small', taskKind: 'data', effort: 'light' },
    { title: '来源B', goal: '抓来源B', inputs: [], deliverable: 'B结果（会话内）', acceptance: ['完成B'], quality: [], dependsOnLanes: [], covers: ['A2'], readOnly: true, workload: 'small', taskKind: 'data', effort: 'light' },
  ],
  merge: { title: '归并', goal: '合并', deliverable: '归并结果（会话内）', acceptance: ['覆盖矩阵无缺口'], quality: [] },
})

function fakeCtx(cwd) {
  const prompts = []
  const tools = []
  const routes = []
  const sections = []
  const contexts = []
  let preStep = null
  const llm = {
    async *stream(request) {
      const prompt = request.messages?.[0]?.content?.[0]?.text ?? ''
      prompts.push(prompt)
      let text = '{}'
      if (prompt.includes('任务规划器')) text = planJson
      else if (prompt.includes('车道规划器')) text = lanesJson
      else if (prompt.includes('独立评审')) text = '{"passed":true,"gaps":[],"reason":"ok"}'
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'usage', usage: { inputTokens: 20, outputTokens: 10 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const subagents = {
    async startActivation(request) {
      const brief = request.prompt?.[0]?.text ?? ''
      const nonce = /"nonce":"([A-F0-9]+)"/.exec(brief)?.[1] ?? /【暗号】([A-F0-9]+)/.exec(brief)?.[1] ?? ''
      const checks = ['A1', 'A2', 'A3', 'A4'].map((id) => ({ id, result: 'pass', evidence: 'mock 证据' }))
      return {
        childId: 'child-mock',
        result: Promise.resolve({
          output: [{ type: 'text', text: JSON.stringify({ status: 'done', summary: 'mock 完成', checks, artifacts: [], commands: [], facts: { date: '2026-12-10' }, openQuestions: [], nonce }) }],
          stopReason: 'completed',
        }),
        dispose: async () => {},
      }
    },
    capacityOf: () => ({ running: 0, limit: 8 }),
  }
  const ctx = {
    prompts, tools, routes, sections, contexts,
    effects: [],
    get preStep() { return preStep },
    get(key) {
      if (key === 'subagents') return subagents
      if (key === 'workingDirectory') return { get: () => cwd }
      if (key === 'userQuestions') return { ask: async () => ({ answers: [] }) }
      return undefined
    },
    effect(fn) {
      const disposer = fn()
      if (typeof disposer === 'function') ctx.effects.push(disposer)
    },
    inject(_deps, callback) { callback(ctx) },
    on(event, handler) {
      if (event === 'agent/pre-step') preStep = handler
      return () => {}
    },
    systemPrompt: {
      section: (value) => { sections.push(value); return () => {} },
      context: (value) => { contexts.push(value); return () => {} },
    },
    registeredTools: tools,
    tools: { register: (tool) => { tools.push(tool); return () => {} } },
    llm,
    webServer: { register: (route) => { routes.push(route); return () => {} } },
    logger: { warn: () => {} },
  }
  return ctx
}

function makeAgent(cwd) {
  return {
    id: 'agent-root',
    session: { id: 'session-root', header: { cwd } },
    model: { current: () => ({ provider: 'deepseek', model: 'mock-model', reasoningEffort: 'high' }) },
  }
}

function makeService(cwd) {
  const ctx = fakeCtx(cwd)
  const dir = mkdtempSync(join(tmpdir(), 'wp10-e2e-'))
  const service = new WorkplanService10(ctx, {}, dir)
  return { ctx, service, dir, agent: makeAgent(cwd) }
}

const complexTask = '请生成一份完整的分析报告：先收集多个来源的数据，再分析趋势，最后写成通俗报告。'

test('服务：模型拆出 3 个 package，计划 ready，用量入账', async () => {
  const { service, agent } = makeService(process.cwd())
  const decision = await service.planTask({ sessionId: 'session-root', agent, task: complexTask, mode: 'force' })
  assert.equal(decision.decision, 'plan')
  assert.equal(decision.strategy, 'model')
  assert.equal(decision.plan.nodes.length, 3)
  assert.equal(decision.plan.state, 'ready')
  assert.equal(decision.plan.usage.requests, 1)
  assert.ok(decision.plan.usage.inputTokens > 0)
  assert.ok(decision.plan.nodes.some((node) => node.axis === 'source'))
})

test('端到端：JIT 展开 + 车道 + 归并 + 顺序包，全部 done', async () => {
  const { service, agent, ctx } = makeService(process.cwd())
  const decision = await service.planTask({ sessionId: 'session-root', agent, task: complexTask, mode: 'force' })
  const run = await service.runPlanFor({ sessionId: 'session-root', planId: decision.plan.planId, agent, mode: 'wait' })
  assert.equal(run.state, 'done')
  assert.equal(run.done, run.total)
  const loaded = service.store.load(decision.plan.planId)
  assert.ok(loaded.nodes.some((node) => node.kind === 'lane'))
  assert.ok(loaded.nodes.some((node) => node.kind === 'merge'))
  assert.ok(loaded.decisions.some((entry) => entry.action === 'expand'))
  assert.ok(ctx.prompts.some((prompt) => prompt.includes('车道规划器')))
  assert.ok(ctx.prompts.some((prompt) => prompt.includes('独立评审')))
})

test('工具：6 个工具注册；plan 工具能建计划并返回 package', async () => {
  const { service, agent } = makeService(process.cwd())
  const tools = createWorkplanTools10(service)
  assert.equal(tools.length, 6)
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [
    'dsh_workplan_control', 'dsh_workplan_learn', 'dsh_workplan_plan',
    'dsh_workplan_run', 'dsh_workplan_status', 'dsh_workplan_subtask',
  ])
  const planTool = tools.find((tool) => tool.name === 'dsh_workplan_plan')
  const result = await planTool.execute({ task: complexTask }, { agent })
  assert.equal(result.ok, true)
  assert.equal(result.packages.length, 3)
  assert.match(result.planId, /^wp-/)
})

test('工具：子任务工具只有子会话能用；主代理调用被拒', async () => {
  const { service, agent } = makeService(process.cwd())
  await service.planTask({ sessionId: 'session-root', agent, task: complexTask, mode: 'force' })
  const subtask = createWorkplanTools10(service).find((tool) => tool.name === 'dsh_workplan_subtask')
  const denied = await subtask.execute({ action: 'progress', note: 'x' }, { agent: makeAgent(process.cwd()) })
  assert.equal(denied.ok, false)
  assert.equal(denied.error.code, 'NOT_AUTHORIZED')

  const childAgent = { id: 'child', session: { id: 'child-s', header: { parentSession: 'session-root' } } }
  const allowed = await subtask.execute({ action: 'progress', note: 'x' }, { agent: childAgent })
  assert.equal(allowed.ok, true)
})

test('宿主接线：prompt/tools/routes/pre-step/动态上下文都注册', () => {
  const ctx = fakeCtx(process.cwd())
  apply(ctx, {})
  assert.equal(ctx.registeredTools.length, 6)
  assert.equal(ctx.routes.length, 5)
  assert.equal(ctx.sections.length, 1)
  assert.equal(ctx.contexts.length, 1)
  assert.equal(typeof ctx.preStep, 'function')
  assert.ok(ctx.sections[0].text.includes('dsh-workplan 10.1.0'))
})

test('自动触发：审批/寒暄不建计划；复杂任务建计划', async () => {
  const { service, ctx, agent } = makeService(process.cwd())
  const next = async () => ({ kind: 'enter', messages: [] })
  const before = ctx.prompts.length
  await service.onPreStep({ agent, messages: [{ role: 'user', content: [{ type: 'text', text: '批准执行' }] }] }, next)
  assert.equal(ctx.prompts.length, before)
  assert.equal(service.currentPlanId('session-root'), null)

  await service.onPreStep({ agent, messages: [{ role: 'user', content: [{ type: 'text', text: complexTask }] }] }, next)
  assert.ok(service.currentPlanId('session-root'))
})


test('自动触发：存在 DSH 活跃目标时，不再对每条追问自动建计划', async () => {
  const { service, ctx, agent } = makeService(process.cwd())
  const original = ctx.get
  ctx.get = (key) => key === 'goals' ? { get: () => ({ phase: 'active' }) } : original(key)
  const next = async () => ({ kind: 'enter', messages: [] })
  await service.onPreStep({ agent, messages: [{ role: 'user', content: [{ type: 'text', text: '你为什么又把这条追问建成了计划？请解释这个逻辑。' }], source: { kind: 'user' } }] }, next)
  assert.equal(service.currentPlanId('session-root'), null)
})
