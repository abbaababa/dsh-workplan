// 11.2.0 六大核心创新专项验证测试
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { apply, toolAdmittedFor } from '../lib/host.js'
import { WorkplanService10 } from '../lib/engine/service.js'
import { createWorkplanTools10 } from '../lib/engine/tools.js'
import { readSessionTokenUsage } from '../lib/engine/executor.js'
import { parsePlanPayload, plannerPrompt, PLANNER_PROMPT } from '../lib/engine/planner.js'
import { riskFloorOf } from '../lib/engine/effort.js'
import { billed, Ledger10 } from '../lib/engine/ledger.js'
import { createPlan10 } from '../lib/engine/plan.js'
import { runPlan10 } from '../lib/engine/scheduler.js'
import { fakeCtx, makeAgent, planPayload } from './v11-helpers.mjs'

function makeNode(overrides = {}) {
  return {
    id: 'P1',
    kind: 'package',
    parentId: null,
    title: '任务',
    goal: '目标',
    inputs: [],
    deliverable: 'out/result.md',
    acceptance: [{ id: 'A1', text: '存在', check: { kind: 'file', path: 'out/result.md', minBytes: 5 } }],
    quality: [],
    dependsOn: [],
    readOnly: false,
    workload: 'small',
    taskKind: 'data',
    steps: [],
    effort: 'low',
    effortReason: '',
    effortSource: 'model',
    budget: { maxTokens: 10000, reserveTokens: 0, reserved: 0, used: 0, estimated: 1000, requests: 0, cacheRead: 0, cacheWrite: 0 },
    state: 'pending',
    attempts: 0,
    repairs: 0,
    startedAt: null,
    finishedAt: null,
    report: null,
    verify: null,
    failure: null,
    nonce: 'ABCDEF1234',
    ...overrides,
  }
}

test('创新 1：下属主动调用 dsh_workplan_report 交卷 + 当场机检 + 原地热返修闭环', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'wp112-report-'))
  const planJson = JSON.stringify({
    intent: '写含关键字报告',
    requirements: [{ id: 'R1', text: '包含关键结论' }],
    packages: [
      {
        title: '写报告',
        goal: '写报告并包含关键结论',
        deliverable: 'out/report.md',
        readOnly: false,
        taskKind: 'doc',
        workload: 'small',
        difficulty: 2,
        effort: 'low',
        effortWhy: '简单写作',
        covers: ['R1'],
        inputs: [],
        acceptance: [
          { text: '报告存在', check: { kind: 'file', path: 'out/report.md', minBytes: 5 } },
          { text: '含核心结论', check: { kind: 'contains', path: 'out/report.md', text: '核心结论' } },
        ],
        quality: [],
        steps: ['写入'],
        dependsOn: [],
        lanes: [],
      },
    ],
  })

  let reportTool = null
  let firstCall = null
  let secondCall = null
  const ctx = fakeCtx(cwd, {
    planJson,
    subagent: async (brief, request) => {
      const nonce = /nonce="([A-F0-9]+)"/.exec(brief)?.[1] ?? /"nonce":"([A-F0-9]+)"/.exec(brief)?.[1] ?? ''
      const childAgent = { id: 'child-1', session: { id: 'child-mock', header: { parentSession: request.parent.session.id, origin: 'subagent' } } }
      const targetPath = join(cwd, 'out/report.md')
      mkdirSync(dirname(targetPath), { recursive: true })

      // 第一次交卷：故意漏写“核心结论”，验证工具当场退回缺口（不重启）
      writeFileSync(targetPath, '初稿内容，但漏了关键词。')
      firstCall = await reportTool.execute(
        {
          action: 'done',
          nonce,
          summary: '初稿',
          checks: [{ id: 'A1', result: 'pass', evidence: '已写' }],
          artifacts: [{ path: 'out/report.md', bytes: statSync(targetPath).size }],
        },
        { agent: childAgent },
      )

      // 原地热返修：直接补齐缺口，再次调用 dsh_workplan_report
      writeFileSync(targetPath, '完整内容：包含核心结论。')
      secondCall = await reportTool.execute(
        {
          action: 'done',
          nonce,
          summary: '已补齐核心结论',
          checks: [{ id: 'A1', result: 'pass', evidence: '已写' }],
          artifacts: [{ path: 'out/report.md', bytes: statSync(targetPath).size }],
        },
        { agent: childAgent },
      )

      // 结束语不再需要重复粘贴大 JSON，插件已采信工具正式交卷
      return { output: [{ type: 'text', text: '已正式报到并验收通过。' }], stopReason: 'completed' }
    },
  })
  const service = new WorkplanService10(ctx, {}, join(cwd, '.store'))
  const tools = createWorkplanTools10(service)
  reportTool = tools.find((t) => t.name === 'dsh_workplan_report')
  assert.ok(reportTool)

  const agent = makeAgent(cwd)
  const decision = await service.planTask({ sessionId: 'session-root', agent, task: '写一份报告并含核心结论', mode: 'force' })
  const run = await service.runPlanFor({ sessionId: 'session-root', planId: decision.plan.planId, agent, mode: 'wait' })

  assert.equal(firstCall.ok, true)
  assert.equal(firstCall.accepted, false)
  assert.equal(firstCall.inlineRepair, 1)
  assert.ok(firstCall.gaps.some((g) => g.includes('核心结论')))
  assert.equal(secondCall.ok, true)
  assert.equal(secondCall.accepted, true)
  assert.equal(run.state, 'done')
  const loaded = service.store.load(decision.plan.planId)
  // 全程只派了 1 次子代理（原地热返修成功，零冷启动重跑）
  assert.equal(loaded.nodes[0].attempts, 1)
  assert.equal(loaded.nodes[0].repairs, 0)
  assert.equal(loaded.nodes[0].report.summary, '已补齐核心结论')
})

test('创新 2：动态工具面瘦身（agent/created 立即裁剪主工具与 send_message，只读节点额外剥离写工具）', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'wp112-diet-'))
  const restrictions = []
  let createdHandler = null
  const agentsMap = new Map()
  const baseCtx = fakeCtx(cwd, {
    planJson: JSON.stringify({
      intent: '只读调研',
      requirements: [{ id: 'R1', text: '完成只读调研' }],
      packages: [
        {
          title: '只读查证',
          goal: '只读调研',
          deliverable: '会话内结论',
          readOnly: true,
          taskKind: 'analysis',
          workload: 'small',
          difficulty: 2,
          effort: 'low',
          effortWhy: '简单只读查证',
          covers: ['R1'],
          inputs: [],
          acceptance: [{ text: '有结论' }],
          quality: [],
          steps: ['查证'],
          dependsOn: [],
          lanes: [],
        },
      ],
    }),
  })
  const originalOn = baseCtx.on
  baseCtx.on = (ev, fn) => {
    if (ev === 'agent/created') createdHandler = fn
    return originalOn(ev, fn)
  }
  const origGet = baseCtx.get
  baseCtx.get = (key) => {
    if (key === 'agents') return { get: (id) => agentsMap.get(id) }
    return origGet(key)
  }
  const origSubagents = origGet('subagents')
  const wrappedSubagents = {
    ...origSubagents,
    async startActivation(req) {
      const childId = 'child-diet-1'
      const childAgent = {
        id: childId,
        session: {
          id: childId,
          header: { parentSession: req.parent.session.id, origin: 'subagent' },
          snapshotEvents: () => [{ type: 'subagent/descriptor', seq: 1, data: { label: req.label } }],
        },
        ctx: {
          tools: {
            restrict: (policy) => {
              restrictions.push(policy)
              return () => {}
            },
          },
        },
      }
      agentsMap.set(childId, childAgent)
      await createdHandler?.({ agent: childAgent })
      const res = await origSubagents.startActivation(req)
      return { ...res, childId }
    },
  }
  baseCtx.get = (key) => {
    if (key === 'subagents') return wrappedSubagents
    if (key === 'agents') return { get: (id) => agentsMap.get(id) }
    return origGet(key)
  }

  const service = apply(baseCtx, { storeDir: join(cwd, '.store'), judge: false })
  const agent = makeAgent(cwd)
  const decision = await service.planTask({ sessionId: 'session-root', agent, task: '调研情况', mode: 'force' })
  await service.runPlanFor({ sessionId: 'session-root', planId: decision.plan.planId, agent, mode: 'wait' })

  assert.equal(restrictions.length, 1)
  const denied = new Set(restrictions[0].deny)
  assert.ok(denied.has('send_message'))
  assert.ok(denied.has('dsh_workplan_run'))
  assert.ok(denied.has('dsh_workplan_subtask'))
  assert.ok(denied.has('write'))
  assert.ok(denied.has('edit'))
  assert.ok(denied.has('apply_patch'))

  // toolAdmittedFor 对子代理开放 dsh_workplan_report 与 dsh_workplan_subtask
  assert.equal(toolAdmittedFor('dsh_workplan_report', { session: { header: { parentSession: 'p' } } }), true)
  assert.equal(toolAdmittedFor('dsh_workplan_report', { session: { header: {} } }), false)
})

test('创新 3：dsh_workplan_run 同步零空转（先问答再在同一次调用跑完全部节点并返回 deliverables）', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'wp112-syncrun-'))
  const planJson = JSON.stringify({
    intent: '写报告',
    requirements: [{ id: 'R1', text: '报告存在' }],
    questions: [{ id: 'q1', question: '口径？', options: ['最新'], default: '最新' }],
    packages: [
      {
        title: '写报告',
        goal: '写报告',
        deliverable: 'out/final.md',
        readOnly: false,
        taskKind: 'doc',
        workload: 'small',
        difficulty: 2,
        effort: 'low',
        effortWhy: '简单',
        covers: ['R1'],
        inputs: [],
        acceptance: [{ text: '存在', check: { kind: 'file', path: 'out/final.md', minBytes: 5 } }],
        quality: [],
        steps: ['写'],
        dependsOn: [],
        lanes: [],
      },
    ],
  })
  const ctx = fakeCtx(cwd, {
    planJson,
    ask: async () => ({ answers: [{ id: 'q1', selected: ['最新'] }] }),
  })
  const service = new WorkplanService10(ctx, { autoRun: false }, join(cwd, '.store'))
  const tools = createWorkplanTools10(service)
  const runTool = tools.find((t) => t.name === 'dsh_workplan_run')
  const agent = makeAgent(cwd)

  const planRes = await service.planTask({ sessionId: 'session-root', agent, task: '写一份报告', mode: 'force' })
  assert.equal(planRes.plan.state, 'awaiting-confirm')

  // 一次 dsh_workplan_run 直接完成：弹窗问答 → 重建计划 → 跑完全部节点 → 返回成品总账单
  const runRes = await runTool.execute({}, { agent })
  assert.equal(runRes.ok, true)
  assert.equal(runRes.state, 'done')
  assert.equal(runRes.done, 1)
  assert.equal(runRes.total, 1)
  assert.ok(Array.isArray(runRes.deliverables))
  assert.equal(runRes.deliverables.length, 1)
  assert.equal(runRes.deliverables[0].deliverable, 'out/final.md')
  assert.equal(runRes.deliverables[0].verified, true)
  assert.ok(runRes.answers.length === 1)
})

test('创新 4：并行车道自愈（缺 acceptance/deliverable 不再扔掉，>8 条正确截断，静态规划提示置顶）', () => {
  // 静态提示词置顶，时间放后面，命中 KV Cache
  const prompt = plannerPrompt('分析项目结构')
  assert.ok(prompt.startsWith(PLANNER_PROMPT))

  const json = JSON.stringify({
    intent: '多路分析',
    requirements: [{ id: 'R1', text: '覆盖两段分析' }],
    packages: [
      {
        title: '并行采集',
        goal: '分别采集',
        deliverable: 'out/merged.md',
        readOnly: false,
        taskKind: 'analysis',
        workload: 'medium',
        difficulty: 3,
        effort: 'medium',
        effortWhy: '常规',
        covers: ['R1'],
        mergeCovers: [],
        inputs: [],
        acceptance: [{ text: '总文件存在', check: { kind: 'file', path: 'out/merged.md', minBytes: 5 } }],
        quality: [],
        steps: ['收集'],
        dependsOn: [],
        lanes: [
          { title: '第一路', goal: '采集第一路', effort: 'low' },
          { title: '第二路', goal: '采集第二路', effort: 'low' },
        ],
      },
    ],
  })
  const parsed = parsePlanPayload(json)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.value.packages[0].lanes.length, 2)

  const plan = createPlan10({
    task: '并行任务',
    sessionId: 's',
    cwd: '/tmp',
    packages: parsed.value.packages,
    requirements: parsed.value.requirements,
    triage: { kind: 'complex', confidence: 0.9, reason: 'test', source: 'rule' },
  })
  // P1 + L1.1 + L1.2 + M1 全部落图成功，车道自动拿到片段路径与 file check
  assert.deepEqual(
    plan.nodes.map((n) => n.id),
    ['P1', 'L1.1', 'L1.2', 'M1'],
  )
  const l1 = plan.nodes.find((n) => n.id === 'L1.1')
  assert.equal(l1.deliverable, 'out/merged.L1.1.md')
  assert.equal(l1.acceptance[0].check.kind, 'file')
  assert.equal(l1.acceptance[0].check.path, 'out/merged.L1.1.md')

  // >8 条车道时保留前 8 条而不是丢光
  const tenLanes = Array.from({ length: 10 }, (_, i) => ({ title: `路${i + 1}`, goal: `做第${i + 1}路`, effort: 'low' }))
  const parsedMany = parsePlanPayload(
    JSON.stringify({
      intent: '十路',
      requirements: [{ id: 'R1', text: '全部做完' }],
      packages: [
        {
          title: '十路包',
          goal: '干十路',
          deliverable: 'out/all.md',
          acceptance: ['完成'],
          covers: ['R1'],
          lanes: tenLanes,
        },
      ],
    }),
  )
  assert.equal(parsedMany.ok, true)
  assert.equal(parsedMany.value.packages[0].lanes.length, 8)
})

test('创新 5：语义选档不误杀“交易日” + AIMD 遇 429 只退避降速、绝不误升档或扣质量返修', async () => {
  // 1) 查交易日历和收盘基线绝不误触 max
  const calNode = makeNode({
    title: '核实日历与数据基线',
    goal: '核实12月13日非交易日属性、12月14日至31日交易日和12月11日收盘基线',
    deliverable: 'data/calendar.json',
    taskKind: 'data',
    effort: 'low',
  })
  assert.equal(riskFloorOf(calNode), 'low')

  // 2) AIMD：2 次 429 限流后再成功 → 不升档（保持 low）、repairs === 0、attempts === 1
  const cwd = mkdtempSync(join(tmpdir(), 'wp112-aimd-'))
  const plan = createPlan10({
    task: '核实日历',
    sessionId: 's',
    cwd,
    packages: [
      {
        title: '核实日历',
        goal: '核实交易日历',
        inputs: [],
        deliverable: 'out/cal.json',
        acceptance: [{ id: '', text: '存在', check: { kind: 'file', path: 'out/cal.json', minBytes: 2 } }],
        quality: [],
        readOnly: false,
        workload: 'small',
        taskKind: 'data',
        difficulty: 1,
        effort: 'low',
        effortReason: '简单日历查证',
        covers: ['R1'],
        steps: ['查日历'],
        dependsOn: [],
        mergeCovers: [],
        lanes: [],
        dependsOnLanes: [],
      },
    ],
    requirements: [{ id: 'R1', text: '日历准确', source: 'user' }],
    triage: { kind: 'complex', confidence: 0.9, reason: 'test', source: 'rule' },
  })

  let calls = 0
  const summary = await runPlan10(plan, {
    executor: {
      async run(node) {
        calls += 1
        if (calls <= 2) {
          return {
            report: { status: 'blocked', summary: '429 rate limit', checks: [], artifacts: [], commands: [], openQuestions: [], question: null, options: [] },
            usage: { requests: 1 },
            error: 'Subagent failure (code: RATE_LIMIT; HTTP status: 429)',
            failureKind: 'rate_limit',
          }
        }
        mkdirSync(join(cwd, 'out'), { recursive: true })
        writeFileSync(join(cwd, 'out/cal.json'), '{"ok":true}')
        return {
          report: {
            status: 'done',
            summary: '完成',
            checks: [{ id: 'A1', criterion: '存在', result: 'pass', evidence: 'ok' }],
            artifacts: [{ path: 'out/cal.json', bytes: 11, sha256: null }],
            commands: [],
            openQuestions: [],
            question: null,
            options: [],
          },
          usage: { requests: 1, inputTokens: 100, outputTokens: 50 },
        }
      },
    },
    verify: {
      verify: () => ({ passed: true, checks: [], gaps: [], evidenceOk: true }),
    },
    merge: async () => ({ ok: true, report: { status: 'done', summary: '', checks: [], artifacts: [], commands: [], openQuestions: [], question: null, options: [] }, coverage: [], conflicts: [], gaps: [] }),
    ledger: new Ledger10(plan),
    capacity: 4,
    maxAttempts: 2,
    rateLimitRetries: 3,
    rateLimitBaseWaitMs: 50,
  })

  assert.equal(summary.state, 'done')
  assert.equal(calls, 3)
  assert.equal(plan.nodes[0].effort, 'low') // 绝不因为 429 误升档
  assert.equal(plan.nodes[0].repairs, 0) // 绝不扣质量返修次数
  assert.ok(plan.decisions.some((d) => d.reason.includes('429限流')))
})

test('创新 6：真实子会话 Token 账本采集 + 缓存 0.02x 计费权重', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'wp112-tokens-'))
  const baseCtx = fakeCtx(cwd)
  const origGet = baseCtx.get
  baseCtx.get = (key) => {
    if (key === 'sessions') {
      return {
        get: (id) =>
          id === 'child-mock'
            ? {
                id: 'child-mock',
                snapshotEvents: () => [
                  { type: 'assistant/message', seq: 1, data: { turn: 1, step: 1, usage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0 } } },
                  { type: 'assistant/message', seq: 2, data: { turn: 1, step: 2, usage: { inputTokens: 500, outputTokens: 100, cacheReadTokens: 10000 } } },
                ],
              }
            : undefined,
      }
    }
    return origGet(key)
  }

  const service = new WorkplanService10(baseCtx, {}, join(cwd, '.store'))
  const agent = makeAgent(cwd)
  const decision = await service.planTask({ sessionId: 'session-root', agent, task: '写一份报告', mode: 'force' })
  const run = await service.runPlanFor({ sessionId: 'session-root', planId: decision.plan.planId, agent, mode: 'wait' })

  assert.equal(run.state, 'done')
  // 阶段1理解(20+10) + 阶段2规划(20+10) + 子会话实测(1500+300, cacheRead=10000)
  assert.equal(run.usage.inputTokens, 1540)
  assert.equal(run.usage.outputTokens, 320)
  assert.equal(run.usage.cacheReadTokens, 10000)
  // cacheReadTokens 按 0.02x 计费（200），总计费 1540 + 320 + 200 = 2060，绝不会被 10000 cacheRead 撑爆预算
  assert.equal(billed(run.usage), 2060)
})

test('零空转并发汇聚：并发多次 dsh_workplan_run(mode="wait") 共享同一个运行期 Promise，绝不重跑也不空转', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'wp112-concurrent-wait-'))
  let subagentCalls = 0
  const baseCtx = fakeCtx(cwd, {
    subagent: async (brief) => {
      subagentCalls += 1
      await new Promise((resolve) => setTimeout(resolve, 40))
      const nonce = /"nonce":"([A-F0-9]+)"/.exec(brief)?.[1] ?? /【暗号】([A-F0-9]+)/.exec(brief)?.[1] ?? ''
      const outPath = join(cwd, 'out/final.md')
      mkdirSync(dirname(outPath), { recursive: true })
      writeFileSync(outPath, '# 并发等待合并产物\n内容完整有效，长度足够通过验收。\n', 'utf8')
      const bytes = statSync(outPath).size
      return {
        output: [
          {
            type: 'text',
            text: JSON.stringify({
              status: 'done',
              summary: '已完成输出',
              checks: [{ id: 'A1', result: 'pass', evidence: '已写入 out/final.md' }],
              artifacts: [{ path: 'out/final.md', bytes, sha256: null }],
              commands: [],
              openQuestions: [],
              nonce,
            }),
          },
        ],
        stopReason: 'completed',
      }
    },
  })

  const service = new WorkplanService10(baseCtx, {}, join(cwd, '.store'))
  const tools = createWorkplanTools10(service, baseCtx)
  const runTool = tools.find((t) => t.name === 'dsh_workplan_run')
  assert.ok(runTool)

  const agent = makeAgent(cwd)
  const decision = await service.planTask({ sessionId: 'session-root', agent, task: '生成并发测试产物', mode: 'force' })
  const planId = decision.plan.planId

  const [resA, resB] = await Promise.all([
    runTool.execute({ planId, mode: 'wait' }, { sessionId: 'session-root', agent }),
    runTool.execute({ planId, mode: 'wait' }, { sessionId: 'session-root', agent }),
  ])

  const dataA = typeof resA === 'string' ? JSON.parse(resA) : resA
  const dataB = typeof resB === 'string' ? JSON.parse(resB) : resB

  assert.equal(subagentCalls, 1)
  assert.equal(dataA.state, 'done')
  assert.equal(dataB.state, 'done')
  assert.deepEqual(dataA.deliverables, dataB.deliverables)
  assert.ok(JSON.stringify(dataA.deliverables).includes('out/final.md'))
})

test('双兼容派生：扁平 startActivation 报 request required 时自动切换嵌套 request 格式完成派活', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'wp112-nested-spec-'))
  const seenSpecs = []
  const baseCtx = fakeCtx(cwd)
  const origGet = baseCtx.get
  baseCtx.get = (key) => {
    if (key === 'subagents') {
      return {
        startActivation: async (spec) => {
          seenSpecs.push(spec)
          if (!spec || typeof spec !== 'object' || !('request' in spec) || !spec.request) {
            throw new Error('request is required')
          }
          const prompt = spec.request.prompt
          const brief = typeof prompt === 'string' ? prompt : prompt?.[0]?.text ?? ''
          const nonce = /"nonce":"([A-F0-9]+)"/.exec(brief)?.[1] ?? /【暗号】([A-F0-9]+)/.exec(brief)?.[1] ?? ''
          const outPath = join(cwd, 'out/final.md')
          mkdirSync(dirname(outPath), { recursive: true })
          writeFileSync(outPath, '# 嵌套派活兼容验证\n正文内容足够长，长度足够通过验收。\n', 'utf8')
          const bytes = statSync(outPath).size
          return {
            childId: 'child-nested',
            result: Promise.resolve({
              stopReason: 'completed',
              output: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    status: 'done',
                    summary: '嵌套格式完成',
                    checks: [{ id: 'A1', result: 'pass', evidence: '已写入 out/final.md' }],
                    artifacts: [{ path: 'out/final.md', bytes, sha256: null }],
                    commands: [],
                    openQuestions: [],
                    nonce,
                  }),
                },
              ],
            }),
            dispose: () => {},
          }
        },
      }
    }
    return origGet(key)
  }

  const service = new WorkplanService10(baseCtx, {}, join(cwd, '.store'))
  const agent = makeAgent(cwd)
  const decision = await service.planTask({ sessionId: 'session-root', agent, task: '验证嵌套派活兼容', mode: 'force' })
  const run = await service.runPlanFor({ sessionId: 'session-root', planId: decision.plan.planId, agent, mode: 'wait' })

  assert.equal(run.state, 'done')
  assert.equal(seenSpecs.length, 2)
  assert.equal('request' in seenSpecs[0], false)
  assert.equal('request' in seenSpecs[1], true)
  assert.equal(seenSpecs[1].provider, 'spawn')
  assert.ok(seenSpecs[1].request.prompt.length > 0)
  assert.equal(seenSpecs[1].request.parent, agent)
  assert.ok(seenSpecs[1].request.agentOptions?.reasoningEffort)
})

test('非交互宿主防死锁：userQuestions.ask 报 no user-questions answerer 时自动采用默认值放行并一次跑完', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'wp112-headless-qa-'))
  const baseCtx = fakeCtx(cwd, {
    planJson: planPayload({
      questions: [
        {
          id: 'q1',
          question: '报告输出格式？',
          options: ['Markdown', '纯文本'],
          default: 'Markdown',
        },
      ],
    }),
    ask: async () => {
      throw new Error('no user-questions answerer accepted the request')
    },
  })

  const service = new WorkplanService10(baseCtx, { autoRun: false }, join(cwd, '.store'))
  const tools = createWorkplanTools10(service, baseCtx)
  const runTool = tools.find((t) => t.name === 'dsh_workplan_run')
  assert.ok(runTool)

  const agent = makeAgent(cwd)
  const decision = await service.planTask({ sessionId: 'session-root', agent, task: '验证非交互宿主自动采用默认值', mode: 'force' })
  assert.ok(decision.plan)
  assert.equal(decision.plan.state, 'awaiting-confirm')
  const planCallsAfterPlan = baseCtx.prompts.filter((p) => p.includes('任务规划器')).length

  const rawRun = await runTool.execute({ planId: decision.plan.planId, mode: 'wait' }, { sessionId: 'session-root', agent })
  const runData = typeof rawRun === 'string' ? JSON.parse(rawRun) : rawRun

  assert.equal(runData.ok, true)
  assert.equal(runData.state, 'done')
  assert.ok(Array.isArray(runData.answers) && runData.answers.some((a) => String(a).includes('Markdown')))
  // 采用计划自带默认值直接就绪，不额外重调规划器
  assert.equal(baseCtx.prompts.filter((p) => p.includes('任务规划器')).length, planCallsAfterPlan)

  const saved = service.store.load(decision.plan.planId)
  assert.ok(saved)
  assert.equal(saved.state, 'done')
  assert.equal(saved.pendingQuestions.length, 0)
  assert.ok(saved.notes.some((n) => n.includes('非交互环境（无问答前端）')))
})

test('真实账本兜底：readSessionTokenUsage 兼容 DSH stream usage，且 sessions.get 为空时仍能从子会话快照捕获真实用量', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'wp112-stream-usage-'))
  const childSession = {
    id: 'child-stream-1',
    header: { parentSession: 'session-root', origin: 'subagent', cwd },
    snapshotEvents: () => [
      {
        type: 'assistant/message',
        seq: 1,
        data: {
          turn: 1,
          step: 1,
          stream: [
            { type: 'chunk', chunk: { type: 'text-delta', text: 'step1' } },
            {
              type: 'chunk',
              chunk: {
                type: 'usage',
                usage: { inputTokens: 400, outputTokens: 120, cacheReadTokens: 2000, cacheWriteTokens: 0 },
              },
            },
          ],
        },
      },
      {
        type: 'assistant/message',
        seq: 2,
        data: {
          turn: 1,
          step: 2,
          message: { role: 'assistant', usage: { inputTokens: 150, outputTokens: 80, cacheReadTokens: 3000 } },
        },
      },
    ],
  }

  const direct = readSessionTokenUsage(childSession)
  assert.deepEqual(direct, {
    requests: 2,
    inputTokens: 550,
    outputTokens: 200,
    cacheReadTokens: 5000,
    cacheWriteTokens: 0,
    estimatedTokens: 0,
  })

  // 模拟 DSH 0.2.3-alpha.4 结算前释放 resident session，导致 sessions.get(childId) 返回 undefined
  let reportToolRef = null
  const baseCtx = fakeCtx(cwd, {
    subagent: async (brief) => {
      const nonce = /"nonce":"([A-F0-9]+)"/.exec(brief)?.[1] ?? /【暗号】([A-F0-9]+)/.exec(brief)?.[1] ?? ''
      const outPath = join(cwd, 'out/final.md')
      mkdirSync(dirname(outPath), { recursive: true })
      writeFileSync(outPath, '# DSH stream usage verify\n内容充足通过核验。\n', 'utf8')
      const bytes = statSync(outPath).size
      const childAgent = {
        id: 'child-mock',
        session: childSession,
        model: { current: () => ({ provider: 'deepseek', model: 'deepseek-flash' }) },
      }
      await reportToolRef.execute(
        {
          action: 'done',
          nonce,
          summary: '完成输出',
          checks: [{ id: 'A1', result: 'pass', evidence: '已写入' }],
          artifacts: [{ path: 'out/final.md', bytes }],
        },
        { agent: childAgent },
      )
      return { output: [{ type: 'text', text: '{"status":"done"}' }], stopReason: 'completed' }
    },
  })
  const origGet = baseCtx.get
  baseCtx.get = (key) => (key === 'sessions' ? { get: () => undefined } : origGet(key))

  const service = new WorkplanService10(baseCtx, { autoRun: false }, join(cwd, '.store'))
  const tools = createWorkplanTools10(service, baseCtx)
  reportToolRef = tools.find((t) => t.name === 'dsh_workplan_report')
  assert.ok(reportToolRef)

  const agent = makeAgent(cwd)
  const decision = await service.planTask({ sessionId: 'session-root', agent, task: '验证 stream usage 捕获', mode: 'force' })
  const run = await service.runPlanFor({ sessionId: 'session-root', planId: decision.plan.planId, agent, mode: 'wait' })

  assert.equal(run.state, 'done')
  assert.equal(run.usage.inputTokens, 590) // 阶段1(20) + 阶段2(20) + 子会话550
  assert.equal(run.usage.outputTokens, 220) // 阶段1(10) + 阶段2(10) + 子会话200
  assert.equal(run.usage.cacheReadTokens, 5000)
})

test('归并自愈：确定性拼接缺关键字时自动拉起轻量修补子代理补齐并置为 done', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'wp112-merge-repair-'))
  const plan = createPlan10({
    task: '并行写两节再合成总报告',
    sessionId: 's-merge',
    cwd,
    requirements: [{ id: 'R1', text: '包含两节内容及最终交付结论' }],
    packages: [
      {
        title: '合成总报告',
        goal: '把两节拼成 out/merged.md 并含最终交付结论',
        inputs: [],
        deliverable: 'out/merged.md',
        acceptance: [
          { id: 'A1', text: '文件存在', check: { kind: 'file', path: 'out/merged.md', minBytes: 10 } },
          { id: 'A2', text: '含最终交付结论', check: { kind: 'contains', path: 'out/merged.md', text: '最终交付结论' } },
        ],
        quality: [],
        readOnly: false,
        workload: 'medium',
        taskKind: 'doc',
        difficulty: 2,
        effort: 'low',
        effortReason: '文档',
        covers: ['R1'],
        steps: ['写入两节', '合并'],
        dependsOn: [],
        mergeCovers: [],
        dependsOnLanes: [],
        lanes: [
          {
            title: '第一节',
            goal: '写第一节',
            inputs: [],
            deliverable: 'out/part1.md',
            acceptance: [{ id: 'A1', text: '文件存在', check: { kind: 'file', path: 'out/part1.md', minBytes: 5 } }],
            quality: [],
            readOnly: false,
            workload: 'small',
            taskKind: 'doc',
            difficulty: 1,
            effort: 'low',
            effortReason: '小章节',
            covers: ['R1'],
            steps: ['写 part1'],
            dependsOnLanes: [],
          },
          {
            title: '第二节',
            goal: '写第二节',
            inputs: [],
            deliverable: 'out/part2.md',
            acceptance: [{ id: 'A1', text: '文件存在', check: { kind: 'file', path: 'out/part2.md', minBytes: 5 } }],
            quality: [],
            readOnly: false,
            workload: 'small',
            taskKind: 'doc',
            difficulty: 1,
            effort: 'low',
            effortReason: '小章节',
            covers: [],
            steps: ['写 part2'],
            dependsOnLanes: [],
          },
        ],
      },
    ],
  })

  const calls = []
  const summary = await runPlan10(plan, {
    executor: {
      run: async (node, brief) => {
        calls.push({ id: node.id, effort: node.effort, brief })
        const outPath = join(cwd, node.deliverable)
        mkdirSync(dirname(outPath), { recursive: true })
        if (node.id === 'M1') {
          // 轻量归并修补：保留原拼接内容并补齐缺失关键字
          writeFileSync(outPath, '第一部分\n第二部分\n\n## 最终交付结论\n全部通过。\n', 'utf8')
        } else {
          writeFileSync(outPath, `${node.id} 内容\n`, 'utf8')
        }
        return {
          report: {
            status: 'done',
            summary: `${node.id} ok`,
            checks: [],
            artifacts: [{ path: node.deliverable, bytes: statSync(outPath).size, sha256: null }],
            commands: [],
            openQuestions: [],
            question: null,
            options: [],
          },
          usage: { requests: 1, inputTokens: 100, outputTokens: 50 },
        }
      },
    },
    verify: {
      verify: () => ({ passed: true, checks: [], gaps: [], evidenceOk: true }),
    },
    merge: async (_mergeNode, pkg, lanes, reports) => {
      const target = join(cwd, pkg.deliverable)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, '第一部分\n第二部分\n', 'utf8')
      return {
        ok: true,
        report: {
          status: 'done',
          summary: `合并 ${lanes.length} 条车道`,
          checks: [],
          artifacts: reports.flatMap((r) => r.artifacts),
          commands: [],
          openQuestions: [],
          question: null,
          options: [],
        },
        coverage: [{ acceptanceId: 'R1', text: '覆盖', coveredBy: ['L1.1'], ok: true }],
        conflicts: [],
        gaps: [],
      }
    },
    ledger: new Ledger10(plan),
    capacity: 2,
    maxAttempts: 2,
  })

  assert.equal(summary.state, 'done')
  assert.equal(calls.length, 3) // L1.1, L1.2 + 1 次 M1 轻量修补
  assert.equal(calls[2].id, 'M1')
  assert.equal(calls[2].effort, 'low')
  assert.ok(plan.decisions.some((d) => d.action === 'repair' && d.nodeId === 'M1'))
})

test('精细定档：小体量机械常量配置代码保持 low，不被硬抬到 high', () => {
  const mechanicalCode = makeNode({
    taskKind: 'code',
    workload: 'small',
    title: '生成税率配置',
    goal: '机械生成四档常量配置 config/brackets.mjs',
    deliverable: 'config/brackets.mjs',
    steps: ['写入固定常量'],
  })
  assert.equal(riskFloorOf(mechanicalCode), 'low')

  const coreCode = makeNode({
    taskKind: 'code',
    workload: 'medium',
    title: '实现核心计算模块',
    goal: '实现阶梯计算与校验逻辑',
    deliverable: 'src/calc.mjs',
  })
  assert.equal(riskFloorOf(coreCode), 'high')
})
