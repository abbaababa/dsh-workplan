// 9.1.0 第三次重写·新增执行层测试：按难度分配推理等级（effort）。
//
// 只测本轮新增/必须保真的行为（docs/rewrite3-contract.md §1.4-§1.6、§4）：
//   1. executor 真的把 agentOptions={reasoningEffort} 传给宿主；
//   2. 宿主拒绝该参数/等级（抛错或返回错误）→ 去掉 agentOptions 重试一次，
//      成功则输出 effortFallback=true，绝不因此判失败；
//   3. scheduler 按子任务档位派活（light→low、heavy→high、critical→max）并写 effortUsed；
//   4. 核验/评审连续失败两次 → 升一档、额外重试一次（escalations=1），仍失败才 blocked；
//   5. 预算不足 → 只暂停（备注"预算不足（未降档）"）、不降档、不派活。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createSubagentExecutor } from '../lib/exec/subagent.js'
import { runPlan } from '../lib/exec/scheduler.js'
import { createPlan, setPlanState } from '../lib/plan/plan.js'
import { DEFAULT_EFFORT_POLICY } from '../lib/plan/effort.js'
import { Ledger } from '../lib/economy/usage.js'
import { ok } from '../lib/core/result.js'
import { toEvidenceBlock } from '../lib/plan/evidence.js'

const cwd = mkdtempSync(join(tmpdir(), 'wp-effort-exec-'))

function subtask(overrides = {}) {
  return {
    id: 'T1',
    title: '写文件',
    goal: '写出 out.md',
    inputs: [],
    deliverable: '交付物',
    acceptance: [{ id: 'A1', text: '文件存在且非空' }],
    quality: [],
    dependsOn: [],
    kind: 'doc',
    readOnly: false,
    nonce: 'NONCE1',
    workload: 'small',
    ...overrides,
  }
}

function report(overrides = {}) {
  return {
    status: 'done',
    summary: '写完了',
    acceptance: [{ id: 'A1', criterion: '文件存在且非空', result: 'pass', evidence: 'out.md 共 12 字节，首行 hello world' }],
    artifacts: [],
    commands: [],
    question: null,
    options: [],
    ...overrides,
  }
}

function evidenceFor(item, overrides = {}) {
  return toEvidenceBlock(
    report({
      acceptance: item.acceptance.map((criterion) => ({
        id: criterion.id,
        criterion: criterion.text,
        result: 'pass',
        evidence: `${item.id} 已完成：out.md 共 12 字节，首行 hello world`,
      })),
      ...overrides,
    }),
    item.nonce,
  )
}

// ——————————————————————— 1. executor 传 agentOptions / 拒绝时回退 ———————————————————————

function fakeSubagentCtx(service) {
  return { get: (key) => (key === 'subagents' ? service : undefined) }
}

test('子代理：agentOptions 真的带上推理等级（low/high/max 原样透传）', async () => {
  const seen = []
  const executor = createSubagentExecutor({
    ctx: fakeSubagentCtx({
      startActivation: async (request) => {
        seen.push(request)
        return {
          childId: `c-${seen.length}`,
          result: Promise.resolve({ output: [{ type: 'text', text: '交卷内容' }], stopReason: 'completed' }),
          dispose: async () => {},
        }
      },
      interrupt: () => {},
    }),
    parent: { id: 'a1' },
    cwd,
  })

  for (const effort of ['low', 'high', 'max']) {
    const run = await executor.run({ subtask: subtask(), brief: '任务书正文', attempt: 1, effort })
    assert.equal(run.ok, true, run.ok ? '' : run.error.message)
    assert.equal(run.value.stopReason, 'completed')
    assert.equal(run.value.effortFallback, undefined, '正常传参时不能标回退')
  }

  assert.equal(seen.length, 3)
  assert.deepEqual(seen.map((request) => request.agentOptions), [
    { reasoningEffort: 'low' },
    { reasoningEffort: 'high' },
    { reasoningEffort: 'max' },
  ])
  assert.ok(seen.every((request) => request.provider === 'spawn' && request.delivery === 'caller'))
})

test('子代理：宿主拒绝参数（抛错）→ 去掉 agentOptions 重试一次，成功且标记 effortFallback', async () => {
  const seen = []
  let disposed = 0
  const executor = createSubagentExecutor({
    ctx: fakeSubagentCtx({
      startActivation: async (request) => {
        seen.push(request)
        // 模拟"宿主不支持 reasoningEffort"：带该参数就拒绝
        if (request.agentOptions) throw new Error('unsupported parameter: agentOptions.reasoningEffort')
        return {
          childId: 'c-retry',
          result: Promise.resolve({ output: [{ type: 'text', text: '回退后正常交卷' }], stopReason: 'completed' }),
          dispose: async () => {
            disposed += 1
          },
        }
      },
      interrupt: () => {},
    }),
    parent: { id: 'a1' },
    cwd,
  })

  const run = await executor.run({ subtask: subtask(), brief: '任务书正文', attempt: 1, effort: 'max' })
  assert.equal(run.ok, true, run.ok ? '' : run.error.message)
  assert.equal(run.value.text, '回退后正常交卷')
  assert.equal(run.value.effortFallback, true, '回退必须如实标记')
  assert.equal(seen.length, 2, '必须只重试一次')
  assert.deepEqual(seen[0].agentOptions, { reasoningEffort: 'max' })
  assert.equal(seen[1].agentOptions, undefined, '重试时不能再带 agentOptions')
  assert.equal(disposed, 1, '成功后仍必须 await dispose')
})

test('子代理：宿主返回错误对象（不是有效句柄）→ 同样按拒绝处理并回退重试', async () => {
  const seen = []
  const executor = createSubagentExecutor({
    ctx: fakeSubagentCtx({
      startActivation: async (request) => {
        seen.push(request)
        if (request.agentOptions) return { error: { code: 'UNSUPPORTED_AGENT_OPTIONS' } }
        return {
          childId: 'c-ok',
          result: Promise.resolve({ output: [{ type: 'text', text: 'ok' }], stopReason: 'completed' }),
          dispose: async () => {},
        }
      },
      interrupt: () => {},
    }),
    parent: { id: 'a1' },
    cwd,
  })

  const run = await executor.run({ subtask: subtask(), brief: 'b', attempt: 1, effort: 'low' })
  assert.equal(run.ok, true, run.ok ? '' : run.error.message)
  assert.equal(run.value.effortFallback, true)
  assert.equal(seen.length, 2)
  assert.equal(seen[1].agentOptions, undefined)
})

// ——————————————————————— 2. 调度：按档派活 ———————————————————————

function makePlanOf(subtasks, overrides = {}) {
  const plan = createPlan({
    task: '测试任务：按难度分配推理等级',
    intent: '测试任务',
    subtasks,
    triage: { kind: 'complex', confidence: 1, reason: 'test', source: 'rule' },
    sessionId: 's1',
    cwd,
    fingerprint: `fp-effort-${Math.random()}`,
    budget: overrides.budget ?? {},
  })
  const moved = setPlanState(plan, 'ready')
  assert.equal(moved.ok, true, moved.ok ? '' : moved.error.message)
  return plan
}

function fakeExecutor(handler) {
  return {
    async run(input) {
      return handler(input)
    },
  }
}

function schedulerDeps(plan, overrides = {}) {
  return {
    executor: fakeExecutor(async ({ subtask: item }) =>
      ok({ text: evidenceFor(item), stopReason: 'completed', childId: 'c1', estimatedTokens: 50 }),
    ),
    judge: async () => ok({ passed: true, score: 95, gaps: [], reason: '证据充分' }),
    verifyContext: { cwd, runCommands: false },
    persist: () => {},
    ledger: new Ledger(plan),
    concurrency: 2,
    maxRepairs: 1,
    buildBrief: (item, gaps) => `brief:${item.id}:gaps=${gaps.length}`,
    effortPolicy: DEFAULT_EFFORT_POLICY,
    adaptiveEffort: true,
    ...overrides,
  }
}

test('调度：按档派活（light→low、heavy→high、critical→max），effortUsed 如实记录', async () => {
  const plan = makePlanOf([
    subtask({
      id: 'T1',
      title: '读取并整理清单',
      effortTier: 'light',
      effortSource: 'rule',
      effortReason: '读取/整理，简单改动',
      nonce: 'NONCE1',
    }),
    subtask({
      id: 'T2',
      title: '多步分析并写文档',
      effortTier: 'heavy',
      effortSource: 'rule',
      effortReason: '多步分析',
      nonce: 'NONCE2',
    }),
    subtask({
      id: 'T3',
      title: '高风险权衡',
      effortTier: 'critical',
      effortSource: 'model',
      effortReason: '需要权衡取舍',
      nonce: 'NONCE3',
    }),
  ])

  const seenEffort = new Map()
  const outcome = await runPlan(
    plan,
    schedulerDeps(plan, {
      concurrency: 3,
      executor: fakeExecutor(async ({ subtask: item, effort }) => {
        seenEffort.set(item.id, effort)
        return ok({
          text: evidenceFor(item),
          stopReason: 'completed',
          childId: 'c1',
          estimatedTokens: 10,
          // 其中一个模拟"宿主拒绝等级后回退"：调度器必须如实标记，不当失败
          ...(item.id === 'T2' ? { effortFallback: true } : {}),
        })
      }),
    }),
  )

  assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.error.message)
  assert.equal(outcome.value.state, 'done')
  assert.deepEqual(Object.fromEntries(seenEffort), { T1: 'low', T2: 'high', T3: 'max' })
  assert.equal(plan.records.T1.effortUsed, 'low')
  assert.equal(plan.records.T2.effortUsed, 'high')
  assert.equal(plan.records.T3.effortUsed, 'max')
  assert.equal(plan.records.T2.effortFallback, true, '回退必须在记录里留痕')
  assert.equal(plan.records.T1.effortFallback, false)
  assert.match(plan.notes.join(' '), /回退为继承值/)
})

// ——————————————————————— 3. 调度：失败两次升档一次 ———————————————————————

test('调度：核验连续失败两次 → 升一档（heavy→critical）、额外重试一次；仍失败才 blocked', async () => {
  const plan = makePlanOf([
    subtask({
      id: 'T1',
      title: '多步分析',
      effortTier: 'heavy',
      effortSource: 'rule',
      effortReason: '多步分析',
      nonce: 'NONCE1',
    }),
  ])

  const efforts = []
  const outcome = await runPlan(
    plan,
    schedulerDeps(plan, {
      maxRepairs: 1,
      executor: fakeExecutor(async ({ subtask: item, effort }) => {
        efforts.push(effort)
        // 永远交不出合规证据块 → 机器核验两次都失败
        return ok({ text: '我做完了，但没有证据块', stopReason: 'completed', childId: 'c1', estimatedTokens: 10 })
      }),
    }),
  )

  assert.equal(outcome.ok, true)
  assert.equal(outcome.value.state, 'blocked')
  assert.equal(efforts.length, 3, '初次 + 返修 + 升档后额外重试，各一次')
  assert.deepEqual(efforts, ['high', 'high', 'max'], '升档后必须真的用更高推理等级重试')
  assert.equal(plan.records.T1.state, 'blocked')
  assert.equal(plan.records.T1.escalations, 1, '最多只升一次')
  assert.equal(plan.records.T1.repairs, 1, '返修次数不受升档影响')
  assert.equal(plan.records.T1.effortUsed, 'max', '记录的是最后一次实际用的等级')
  assert.equal(plan.subtasks[0].effortTier, 'critical', '档位必须真的升上去')
  assert.equal(plan.subtasks[0].effortSource, 'escalated')
  assert.match(String(plan.subtasks[0].effortReason ?? ''), /升档/)
  assert.match(String(plan.records.T1.failure?.message ?? ''), /升档重试后仍未通过/)
  assert.match(plan.notes.join(' '), /连续失败 2 次/)
})

test('调度：升档后额外重试通过 → done（升级不判失败，只给一次机会）', async () => {
  const plan = makePlanOf([
    subtask({
      id: 'T1',
      title: '多步分析',
      effortTier: 'heavy',
      effortSource: 'rule',
      effortReason: '多步分析',
      nonce: 'NONCE1',
    }),
  ])

  const efforts = []
  const outcome = await runPlan(
    plan,
    schedulerDeps(plan, {
      maxRepairs: 1,
      executor: fakeExecutor(async ({ subtask: item, effort }) => {
        efforts.push(effort)
        // 前两次交不出证据，升档后的第三次交出合规证据
        const text = efforts.length < 3 ? '没有证据块' : evidenceFor(item)
        return ok({ text, stopReason: 'completed', childId: 'c1', estimatedTokens: 10 })
      }),
    }),
  )

  assert.equal(outcome.value.state, 'done')
  assert.deepEqual(efforts, ['high', 'high', 'max'])
  assert.equal(plan.records.T1.escalations, 1)
  assert.equal(plan.records.T1.state, 'done')
})

// ——————————————————————— 4. 调度：预算不足只暂停、不降档 ———————————————————————

test('调度：预算不足 → paused（备注"未降档"），不派活、不改档位', async () => {
  const plan = makePlanOf(
    [
      subtask({
        id: 'T1',
        title: '多步分析',
        effortTier: 'heavy',
        effortSource: 'rule',
        effortReason: '多步分析',
        nonce: 'NONCE1',
      }),
    ],
    { budget: { maxTokens: 1_000, reserveTokens: 400 } },
  )

  let executions = 0
  const outcome = await runPlan(
    plan,
    schedulerDeps(plan, {
      executor: fakeExecutor(async ({ subtask: item }) => {
        executions += 1
        return ok({ text: evidenceFor(item), stopReason: 'completed', childId: 'c1', estimatedTokens: 5 })
      }),
    }),
  )

  assert.equal(outcome.ok, true)
  assert.equal(outcome.value.state, 'paused')
  assert.equal(executions, 0, '预算不足时一个子任务都不派')
  assert.equal(plan.subtasks[0].effortTier, 'heavy', '预算不足绝不降档')
  assert.equal(plan.subtasks[0].effortSource, 'rule', '档位来源也不能被预算改写')
  assert.equal(plan.records.T1.effortUsed, null, '没派活就不该有 effortUsed')
  assert.equal(plan.records.T1.escalations, 0)
  assert.match(plan.notes.join(' '), /预算不足（未降档）/)
  assert.match(plan.notes.join(' '), /请加预算、跳过或取消/)
})

// ——————————————————————— 5. 兼容：旧档不升档 ———————————————————————

test('兼容：兜底档（source=fallback 的旧档）只返修、不升档（既有行为不变）', async () => {
  const plan = makePlanOf([subtask({ id: 'T1', nonce: 'NONCE1' })])

  let executions = 0
  const outcome = await runPlan(
    plan,
    schedulerDeps(plan, {
      maxRepairs: 1,
      executor: fakeExecutor(async ({ effort }) => {
        executions += 1
        assert.equal(effort, 'high', '旧档按默认 heavy → high 派活')
        return ok({ text: '没有证据块', stopReason: 'completed', childId: 'c1', estimatedTokens: 10 })
      }),
    }),
  )

  assert.equal(outcome.value.state, 'blocked')
  assert.equal(executions, 2, '旧档只做初次 + 一次返修，不额外重试')
  assert.equal(plan.records.T1.escalations, 0)
  assert.equal(plan.records.T1.repairs, 1)
  assert.equal(plan.records.T1.effortUsed, 'high')
  // plan.ts 会给旧档补默认值（heavy / fallback），但调度绝不能把它当"已定档"去升档
  assert.equal(plan.subtasks[0].effortTier, 'heavy')
  assert.equal(plan.subtasks[0].effortSource, 'fallback')
  assert.match(String(plan.subtasks[0].effortReason ?? ''), /未定档/)
})
