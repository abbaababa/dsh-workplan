// 11.1 真实缺陷回归：旧版股票/拥堵计划里出现过的坑，逐条钉死。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'

import { WorkplanService10 } from '../lib/engine/service.js'
import { parsePlanPayload } from '../lib/engine/planner.js'
import { verifyNode } from '../lib/engine/verify.js'
import { fakeCtx, makeAgent } from './v11-helpers.mjs'

function serviceWith(planJson, options = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'wp11-reg-'))
  const ctx = fakeCtx(cwd, { planJson, ...options })
  const service = new WorkplanService10(ctx, options.config ?? {}, join(cwd, '.store'))
  return { cwd, ctx, service, agent: makeAgent(cwd) }
}

test('回归：只读包 + 结构化文件验收 → 解析时自动改为可写，不再“验收永远过不了”', () => {
  const json = JSON.stringify({
    intent: '取数',
    requirements: [{ id: 'R1', text: '基线数据表文件存在' }],
    packages: [
      {
        title: '取数',
        goal: '取历史数据',
        deliverable: 'data/base.csv',
        readOnly: true,
        taskKind: 'data',
        workload: 'medium',
        difficulty: 3,
        effort: 'high',
        effortWhy: '要取数',
        covers: ['R1'],
        inputs: [],
        acceptance: [{ text: '文件存在', check: { kind: 'file', path: 'data/base.csv', minBytes: 1 } }],
        quality: [],
        steps: [],
        dependsOn: [],
        lanes: [],
      },
    ],
  })
  const parsed = parsePlanPayload(json)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.value.packages[0].readOnly, false)
  assert.ok(parsed.value.warnings.some((item) => item.includes('只读')))
})

test('回归：子代理 max-tokens 但交卷 JSON 完整 → 照常接收，不整段重跑', async () => {
  const planJson = JSON.stringify({
    intent: '写报告',
    requirements: [{ id: 'R1', text: '最终报告存在' }],
    packages: [
      {
        title: '写报告',
        goal: '写报告',
        deliverable: 'out/final.md',
        readOnly: false,
        taskKind: 'doc',
        workload: 'small',
        difficulty: 2,
        effort: 'medium',
        effortWhy: '简单写作',
        covers: ['R1'],
        inputs: [],
        acceptance: [{ text: '报告存在', check: { kind: 'file', path: 'out/final.md', minBytes: 1 } }],
        quality: [],
        steps: [],
        dependsOn: [],
        lanes: [],
      },
    ],
  })
  const { cwd, service, agent } = serviceWith(planJson, {
    subagent: async (brief) => {
      const deliverable = /【主产物】\n([^\n]+)/.exec(brief)?.[1]?.trim() ?? ''
      const nonce = /"nonce":"([A-F0-9]+)"/.exec(brief)?.[1] ?? ''
      const path = join(cwd, deliverable)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, '报告正文，足够长。')
      return {
        output: [
          {
            type: 'text',
            text: JSON.stringify({
              status: 'done',
              summary: '完成',
              checks: [{ id: 'A1', result: 'pass', evidence: '已写' }],
              artifacts: [{ path: deliverable, bytes: statSync(path).size, sha256: null }],
              commands: [],
              facts: {},
              openQuestions: [],
              nonce,
            }),
          },
        ],
        stopReason: 'max-tokens',
      }
    },
  })
  const decision = await service.planTask({ sessionId: 'session-root', agent, task: '写一份报告', mode: 'force' })
  const run = await service.runPlanFor({ sessionId: 'session-root', planId: decision.plan.planId, agent, mode: 'wait' })
  assert.equal(run.state, 'done')
  const loaded = service.store.load(decision.plan.planId)
  assert.equal(loaded.nodes[0].attempts, 1)
  assert.equal(loaded.nodes[0].state, 'done')
})

test('回归：用户回答自动变成需求并补进覆盖，不会只写进备注', async () => {
  const planJson = JSON.stringify({
    intent: '写报告',
    requirements: [{ id: 'R1', text: '最终报告存在' }],
    assumptions: [],
    questions: [{ id: 'q1', question: '报告用哪种口径？', options: ['最新口径'], default: '最新口径' }],
    packages: [
      {
        title: '写报告',
        goal: '写报告',
        deliverable: 'out/final.md',
        readOnly: false,
        taskKind: 'doc',
        workload: 'small',
        difficulty: 2,
        effort: 'medium',
        effortWhy: '简单写作',
        covers: ['R1'],
        inputs: [],
        acceptance: [{ text: '报告存在', check: { kind: 'file', path: 'out/final.md', minBytes: 1 } }],
        quality: [],
        steps: [],
        dependsOn: [],
        lanes: [],
      },
    ],
  })
  const { service, agent } = serviceWith(planJson, {
    config: { autoRun: false },
    ask: async () => ({ answers: [{ id: 'q1', selected: ['最新口径'] }] }),
  })
  const decision = await service.planTask({ sessionId: 'session-root', agent, task: '写一份报告', mode: 'force' })
  assert.equal(decision.plan.state, 'awaiting-confirm')
  const asked = await service.askClarifications({
    sessionId: 'session-root',
    planId: decision.plan.planId,
    agent,
    autoRun: false,
  })
  assert.equal(asked.ok, true)
  const loaded = service.store.load(decision.plan.planId)
  assert.ok(loaded.requirements.some((item) => item.source === 'answer'))
  const covered = new Set(loaded.nodes.flatMap((node) => node.covers ?? []))
  for (const requirement of loaded.requirements.filter((item) => item.source === 'answer')) {
    assert.ok(covered.has(requirement.id), `回答需求 ${requirement.id} 没有被任何节点覆盖`)
  }
})

test('回归：8 个包也能一次拆完并全部执行（自适应规模）', async () => {
  const packages = Array.from({ length: 8 }, (_, index) => ({
    title: `包${index + 1}`,
    goal: `完成第 ${index + 1} 部分`,
    deliverable: `out/p${index + 1}.md`,
    readOnly: false,
    taskKind: 'doc',
    workload: 'small',
    difficulty: 2,
    effort: 'low',
    effortWhy: '独立小段',
    covers: [`R${index + 1}`],
    inputs: [],
    acceptance: [
      { text: '文件存在', check: { kind: 'file', path: `out/p${index + 1}.md`, minBytes: 1 } },
    ],
    quality: [],
    steps: [],
    dependsOn: [],
    lanes: [],
  }))
  const planJson = JSON.stringify({
    intent: '写 8 段',
    requirements: packages.map((item, index) => ({ id: `R${index + 1}`, text: item.goal })),
    packages,
  })
  const { service, ctx, agent } = serviceWith(planJson)
  const decision = await service.planTask({ sessionId: 'session-root', agent, task: '写 8 段内容', mode: 'force' })
  assert.equal(decision.plan.nodes.length, 8)
  const run = await service.runPlanFor({ sessionId: 'session-root', planId: decision.plan.planId, agent, mode: 'wait' })
  assert.equal(run.state, 'done')
  assert.equal(run.done, 8)
  assert.equal(ctx.prompts.filter((prompt) => prompt.includes('任务规划器')).length, 1)
})

test('回归：结构化验收通过但子代理没写 checks，也算通过（插件自己查文件）', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'wp11-reg-v-'))
  mkdirSync(join(cwd, 'out'), { recursive: true })
  writeFileSync(join(cwd, 'out/final.md'), '足够长的正文')
  const node = {
    id: 'P1',
    kind: 'package',
    parentId: null,
    title: '写',
    goal: '写',
    inputs: [],
    deliverable: 'out/final.md',
    acceptance: [{ id: 'A1', text: '存在', check: { kind: 'file', path: 'out/final.md', minBytes: 1 } }],
    quality: [],
    dependsOn: [],
    readOnly: false,
    workload: 'small',
    taskKind: 'doc',
    steps: [],
    effort: 'low',
    effortReason: '',
    effortSource: 'model',
    budget: { maxTokens: 1000, reserveTokens: 0, reserved: 0, used: 0, estimated: 0, requests: 0, cacheRead: 0, cacheWrite: 0 },
    state: 'judging',
    attempts: 1,
    repairs: 0,
    startedAt: null,
    finishedAt: null,
    report: null,
    verify: null,
    failure: null,
    nonce: 'N',
  }
  const outcome = verifyNode(
    node,
    {
      status: 'done',
      summary: '完成',
      checks: [],
      artifacts: [],
      commands: [],
      openQuestions: [],
      question: null,
      options: [],
    },
    { cwd },
  )
  assert.equal(outcome.passed, true)
  assert.equal(outcome.checks[0].result, 'pass')
})
