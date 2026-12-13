// 11.2 端到端：一次规划 → 并行车道 → 确定性归并 → 结构化验收 → 完成。
// 同时验证省 token 的关键点：只有一次规划调用、没有旧的“车道规划器”调用。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { WorkplanService10 } from '../lib/engine/service.js'
import { apply } from '../lib/engine/host.js'
import { createWorkplanTools10 } from '../lib/engine/tools.js'
import { fakeCtx, makeAgent } from './v11-helpers.mjs'

const planJson = JSON.stringify({
  intent: '写一份北京上海对比报告',
  requirements: [
    { id: 'R1', text: '覆盖北京数据' },
    { id: 'R2', text: '覆盖上海数据' },
    { id: 'R3', text: '最终报告存在' },
  ],
  assumptions: ['报告用中文'],
  questions: [],
  packages: [
    {
      title: '数据与报告',
      goal: '收集两市数据并写报告',
      deliverable: 'out/final.md',
      readOnly: false,
      taskKind: 'doc',
      workload: 'medium',
      difficulty: 3,
      effort: 'high',
      effortWhy: '需要综合两份数据',
      covers: ['R1', 'R2', 'R3'],
      mergeCovers: ['R3'],
      inputs: [],
      acceptance: [
        { text: '最终报告存在且非空', check: { kind: 'file', path: 'out/final.md', minBytes: 10 } },
        { text: '包含北京和上海', check: { kind: 'contains', path: 'out/final.md', text: '北京' } },
      ],
      quality: [],
      steps: ['收集', '写作'],
      dependsOn: [],
      lanes: [
        {
          title: '北京数据',
          goal: '收集北京数据',
          deliverable: 'out/beijing.md',
          readOnly: false,
          taskKind: 'data',
          workload: 'small',
          difficulty: 2,
          effort: 'low',
          effortWhy: '单城资料',
          covers: ['R1'],
          inputs: [],
          acceptance: ['北京数据完成'],
          quality: [],
          steps: ['查北京'],
          dependsOnLanes: [],
        },
        {
          title: '上海数据',
          goal: '收集上海数据',
          deliverable: 'out/shanghai.md',
          readOnly: false,
          taskKind: 'data',
          workload: 'small',
          difficulty: 2,
          effort: 'low',
          effortWhy: '单城资料',
          covers: ['R2'],
          inputs: [],
          acceptance: ['上海数据完成'],
          quality: [],
          steps: ['查上海'],
          dependsOnLanes: [],
        },
      ],
    },
  ],
})

function makeService(options = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'wp11-e2e-'))
  const ctx = fakeCtx(cwd, { planJson, ...options })
  const service = new WorkplanService10(ctx, options.config ?? {}, options.dir ?? join(cwd, '.store'))
  return { cwd, ctx, service, agent: makeAgent(cwd) }
}

const complexTask = '请写一份完整的北京上海对比报告，覆盖两市数据并生成最终报告。'

test('端到端：一次规划 → 2 车道 → 归并 → 结构化验收 → done', async () => {
  const { cwd, ctx, service, agent } = makeService()
  const decision = await service.planTask({ sessionId: 'session-root', agent, task: complexTask, mode: 'force' })
  assert.equal(decision.decision, 'plan')
  assert.equal(decision.strategy, 'model')
  assert.deepEqual(
    decision.plan.nodes.map((node) => node.id),
    ['P1', 'L1.1', 'L1.2', 'M1'],
  )
  assert.equal(decision.plan.nodes.filter((node) => node.kind === 'lane').length, 2)

  const run = await service.runPlanFor({ sessionId: 'session-root', planId: decision.plan.planId, agent, mode: 'wait' })
  assert.equal(run.state, 'done')
  assert.equal(run.done, 3)
  assert.equal(run.total, 3)

  const final = readFileSync(join(cwd, 'out/final.md'), 'utf8')
  assert.match(final, /北京/)
  assert.match(final, /上海/)

  const loaded = service.store.load(decision.plan.planId)
  const merge = loaded.nodes.find((node) => node.kind === 'merge')
  assert.equal(merge.verify.passed, true)
  assert.ok(merge.report.checks.some((check) => check.id === 'M2' && check.result === 'pass'))

  // 省 token：只有 1 次规划调用，没有旧版“车道规划器”调用，也没有为车道额外评审
  assert.equal(ctx.prompts.filter((prompt) => prompt.includes('任务规划器')).length, 1)
  assert.equal(ctx.prompts.filter((prompt) => prompt.includes('车道规划器')).length, 0)
  assert.equal(ctx.prompts.filter((prompt) => prompt.includes('你是独立评审')).length, 0)
  // 阶段1(1次) + 阶段2(1次) + 2 次子任务 = 4 次请求；账本如实记
  assert.equal(loaded.usage.requests, 4)

  // 每个子任务都带自己的推理档，绝不继承父代理的 high
  const laneRequests = ctx.subagentRequests.filter((request) => String(request.label).includes('L1.'))
  assert.equal(laneRequests.length, 2)
  for (const request of laneRequests) {
    assert.equal(request.agentOptions.reasoningEffort, 'low')
  }
})

test('工具：7 个工具（含主动报到与兼容别名）；plan 返回车道与逐任务推理档', async () => {
  const { service, agent } = makeService()
  const tools = createWorkplanTools10(service)
  assert.equal(tools.length, 7)
  const planTool = tools.find((tool) => tool.name === 'dsh_workplan_plan')
  const result = await planTool.execute({ task: complexTask }, { agent })
  assert.equal(result.ok, true)
  assert.equal(result.packages.length, 1)
  assert.equal(result.packages[0].effort, 'high')
  assert.equal(result.packages[0].lanes.length, 2)
  assert.equal(result.packages[0].lanes[0].effort, 'low')
  assert.deepEqual(result.requirements, [
    'R1 覆盖北京数据',
    'R2 覆盖上海数据',
    'R3 最终报告存在',
  ])
})

test('宿主接线：3 条新路由、7 个工具、提示段版本 11.5.0', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'wp11-host-'))
  const ctx = fakeCtx(cwd)
  apply(ctx, { storeDir: join(cwd, '.store') })
  assert.equal(ctx.registeredTools.length, 7)
  assert.equal(ctx.routes.length, 3)
  assert.deepEqual(
    ctx.routes.map((route) => route.path),
    ['/dsh-workplan/v11/plans', '/dsh-workplan/v11/control', '/dsh-workplan/v11/artifact'],
  )
  assert.equal(ctx.sections.length, 1)
  assert.equal(ctx.contexts.length, 1)
  assert.ok(ctx.sections[0].text.includes('dsh-workplan 11.5.0'))
  assert.equal(typeof ctx.preStep, 'function')
})

test('自动触发：审批不建计划；复杂任务建计划（autoRun 关掉避免后台跑）', async () => {
  const { service, agent } = makeService({ config: { autoRun: false } })
  const next = async () => ({ kind: 'enter', messages: [] })
  await service.onPreStep(
    { agent, messages: [{ role: 'user', content: [{ type: 'text', text: '批准执行' }], source: { kind: 'user' } }] },
    next,
  )
  assert.equal(service.currentPlanId('session-root'), null)

  await service.onPreStep(
    { agent, messages: [{ role: 'user', content: [{ type: 'text', text: complexTask }], source: { kind: 'user' } }] },
    next,
  )
  assert.ok(service.currentPlanId('session-root'))
})

test('自动触发：已有活跃目标时不抢跑', async () => {
  const { service, agent } = makeService({
    config: { autoRun: false },
    goals: { get: () => ({ phase: 'active' }) },
  })
  const next = async () => ({ kind: 'enter', messages: [] })
  await service.onPreStep(
    {
      agent,
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: '你为什么又把这条追问建成了计划？请解释这个逻辑。' }],
          source: { kind: 'user' },
        },
      ],
    },
    next,
  )
  assert.equal(service.currentPlanId('session-root'), null)
})
