// v9 执行层单测：账本限额、机器核验、独立评审、返修决策、调度器、计划存储。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Ledger } from '../lib/economy/usage.js'
import { verifyReport } from '../lib/exec/verify.js'
import { buildJudgePrompt, parseVerdict, judgeReport } from '../lib/exec/judge.js'
import { decideRepair, buildRepairBrief } from '../lib/exec/repair.js'
import { runPlan } from '../lib/exec/scheduler.js'
import { PlanStore } from '../lib/persist/store.js'
import { createPlan } from '../lib/plan/plan.js'
import { decomposeLocal } from '../lib/plan/decompose.js'

const report = (overrides = {}) => ({
  status: 'done',
  summary: '做完了',
  acceptance: [{ id: 'A1', result: 'pass', evidence: 'tests 3/3 通过' }],
  artifacts: [],
  commands: [],
  question: null,
  options: [],
  ...overrides,
})

function subtask(overrides = {}) {
  return {
    id: 'T1',
    title: '写说明',
    goal: '写一份说明。',
    inputs: [],
    deliverable: '说明文件',
    acceptance: [{ id: 'A1', text: '内容完整' }],
    quality: [],
    dependsOn: [],
    kind: 'doc',
    readOnly: false,
    ...overrides,
  }
}

function makePlan(text = '帮我把这个复杂项目整体梳理一遍，给出结论') {
  const { subtasks } = decomposeLocal(text)
  return createPlan({
    task: text,
    intent: '梳理项目',
    subtasks,
    triage: { kind: 'complex', confidence: 0.9, reason: '多步', source: 'rule' },
    now: 1,
  })
}

test('账本：记账、可用额度、两道闸门', () => {
  const plan = makePlan()
  const ledger = new Ledger(plan)
  ledger.add({ requests: 2, inputTokens: 1000, outputTokens: 500 })
  assert.equal(ledger.usedTokens, 1500)
  assert.equal(ledger.report().percent, 1)
  assert.equal(ledger.guard(1000, 'x'), null)
  plan.budget.maxTokens = 1600
  plan.budget.reserveTokens = 0
  const blocked = ledger.guard(500, 'x')
  assert.equal(blocked.code, 'PLAN_BUDGET_EXCEEDED')
  assert.match(blocked.message, /预算不足/)
  plan.budget.maxRequests = 2
  assert.equal(ledger.guard(0, 'x').code, 'PLAN_BUDGET_EXCEEDED')
  assert.match(ledger.summary(), /用量/)
})

test('机器核验：文件、命令、验收三件套', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp-verify-'))
  try {
    writeFileSync(join(dir, 'out.md'), '内容')
    writeFileSync(join(dir, 'empty.md'), '')
    const ctx = { cwd: dir }

    const good = verifyReport(subtask(), report({ artifacts: [{ kind: 'file', ref: 'out.md', sha256: null, bytes: null }] }), ctx)
    assert.equal(good.passed, true)
    assert.deepEqual(good.gaps, [])

    const missing = verifyReport(subtask(), report({ artifacts: [{ kind: 'file', ref: 'nope.md', sha256: null, bytes: null }] }), ctx)
    assert.equal(missing.passed, false)
    assert.match(missing.gaps.join('；'), /不存在/)

    const goodHash = 'a'.repeat(64)
    const digest = (path) => (path.endsWith('out.md') ? goodHash : null)
    const okHash = verifyReport(subtask(), report({ artifacts: [{ kind: 'file', ref: 'out.md', sha256: goodHash, bytes: null }] }), { ...ctx, digest })
    assert.equal(okHash.passed, true)

    const badHash = verifyReport(subtask(), report({ artifacts: [{ kind: 'file', ref: 'out.md', sha256: 'b'.repeat(64), bytes: null }] }), { ...ctx, digest })
    assert.match(badHash.gaps.join('；'), /指纹不一致/)

    const empty = verifyReport(subtask(), report({ artifacts: [{ kind: 'file', ref: 'empty.md', sha256: null, bytes: null }] }), ctx)
    assert.match(empty.gaps.join('；'), /空的/)

    const codeNoCmd = verifyReport(subtask({ kind: 'code' }), report(), ctx)
    assert.match(codeNoCmd.gaps.join('；'), /命令证据/)

    const codeFailed = verifyReport(subtask({ kind: 'code' }), report({ commands: [{ cmd: 'npm test', exit: 1 }] }), ctx)
    assert.match(codeFailed.gaps.join('；'), /退出码非 0/)

    const codeOk = verifyReport(subtask({ kind: 'code' }), report({ commands: [{ cmd: 'npm test', exit: 0 }] }), ctx)
    assert.equal(codeOk.passed, true)

    const unaddressed = verifyReport(subtask({ acceptance: [{ id: 'A1', text: 'x' }, { id: 'A2', text: 'y' }] }), report(), ctx)
    assert.match(unaddressed.gaps.join('；'), /A2 没有回应/)

    const blocked = verifyReport(subtask(), report({ status: 'blocked', question: '缺权限' }), ctx)
    assert.match(blocked.gaps[0], /缺权限/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('评审：提示词有界、判定解析、机器核验不过就不花钱', async () => {
  const prompt = buildJudgePrompt({ task: '很长的任务'.repeat(200), subtask: subtask(), report: report(), verify: { passed: true, checks: [], gaps: [] } })
  assert.ok(prompt.length < 4000)
  assert.match(prompt, /JSON/)

  assert.equal(parseVerdict('{"passed":true,"score":88,"gaps":[],"reason":"可以"}').value.passed, true)
  const failed = parseVerdict('{"passed":false,"gaps":[],"reason":"不行"}')
  assert.equal(failed.value.passed, false)
  assert.ok(failed.value.gaps.length >= 1)

  let called = false
  const skipped = await judgeReport(async () => { called = true; return { ok: true, value: '{}' } }, {
    task: 't', subtask: subtask(), report: report(), verify: { passed: false, checks: [], gaps: ['缺文件'] },
  })
  assert.equal(called, false)
  assert.equal(skipped.value.passed, false)
  assert.deepEqual(skipped.value.gaps, ['缺文件'])

  const judged = await judgeReport(async () => ({ ok: true, value: '{"passed":true,"score":90,"reason":"通过"}' }), {
    task: 't', subtask: subtask(), report: report(), verify: { passed: true, checks: [], gaps: [] },
  })
  assert.equal(judged.value.passed, true)
})

test('返修：有缺口才返修，上限与预算都要守', () => {
  const verifyFail = { passed: false, checks: [], gaps: ['缺 A2'] }
  const yes = decideRepair({ repairs: 0, maxRepairs: 1, budgetOk: true, verify: verifyFail, judge: null })
  assert.equal(yes.repair, true)
  assert.equal(decideRepair({ repairs: 1, maxRepairs: 1, budgetOk: true, verify: verifyFail, judge: null }).repair, false)
  assert.equal(decideRepair({ repairs: 0, maxRepairs: 1, budgetOk: false, verify: verifyFail, judge: null }).repair, false)
  assert.equal(decideRepair({ repairs: 0, maxRepairs: 1, budgetOk: true, verify: { passed: true, checks: [], gaps: [] }, judge: null }).repair, false)
  const brief = buildRepairBrief('原始任务书', ['缺 A2', '产物为空'])
  assert.match(brief, /缺 A2/)
  assert.match(brief, /只补正/)
})

test('调度器：全部通过 → done，用量入账，持久化被调用', async () => {
  const plan = makePlan()
  const calls = []
  let saved = 0
  const executor = {
    async run(item) {
      calls.push(item.id)
      return { ok: true, value: { report: report({ acceptance: item.acceptance.map((a) => ({ id: a.id, result: 'pass', evidence: 'ok' })) }), requests: 1, inputTokens: 100, outputTokens: 50 } }
    },
  }
  const judge = async () => ({ ok: true, value: { passed: true, score: 90, gaps: [], reason: '好' } })
  const result = await runPlan(plan, {
    executor,
    judge,
    verifyContext: { cwd: '/tmp', exists: () => true, size: () => 10 },
    persist: () => { saved += 1 },
  })
  assert.equal(result.ok, true)
  assert.equal(result.value.state, 'done')
  assert.equal(result.value.done, 3)
  assert.deepEqual(calls, ['T1', 'T2', 'T3'])
  assert.equal(plan.usage.requests, 3)
  assert.ok(saved > 0)
  assert.equal(plan.state, 'done')
})

test('调度器：执行失败 → blocked，且不会拖累其它分支', async () => {
  const plan = makePlan()
  const executor = {
    async run(item) {
      if (item.id === 'T1') return { ok: false, error: { code: 'SUBTASK_TIMEOUT', message: 'x', publicMessage: '超时', retryable: true } }
      return { ok: true, value: { report: report({ acceptance: item.acceptance.map((a) => ({ id: a.id, result: 'pass', evidence: 'ok' })) }), requests: 1, inputTokens: 10, outputTokens: 5 } }
    },
  }
  const judge = async () => ({ ok: true, value: { passed: true, score: 90, gaps: [], reason: '好' } })
  const result = await runPlan(plan, { executor, judge, verifyContext: { cwd: '/tmp', exists: () => true, size: () => 10 } })
  assert.equal(result.value.state, 'blocked')
  assert.deepEqual(result.value.blocked, ['T1'])
  assert.equal(plan.records.T1.state, 'blocked')
})

test('调度器：核验不过 → 自动返修一次并最终通过', async () => {
  const text = '帮我把这个复杂项目整体梳理一遍，给出结论'
  const plan = makePlan(text)
  let attempts = 0
  const executor = {
    async run(item) {
      if (item.id !== 'T1') {
        return { ok: true, value: { report: report({ acceptance: item.acceptance.map((a) => ({ id: a.id, result: 'pass', evidence: 'ok' })) }), requests: 1, inputTokens: 10, outputTokens: 5 } }
      }
      attempts += 1
      const good = attempts >= 2
      const checks = item.acceptance.map((criterion) => ({
        id: criterion.id,
        result: good ? 'pass' : 'unverified',
        evidence: good ? 'tests 1/1 通过' : '',
      }))
      return {
        ok: true,
        value: {
          report: report({
            acceptance: checks,
            summary: good ? '已修好' : '还没做完',
          }),
          requests: 1,
          inputTokens: 10,
          outputTokens: 5,
        },
      }
    },
  }
  const judge = async () => ({ ok: true, value: { passed: true, score: 90, gaps: [], reason: '好' } })
  const result = await runPlan(plan, { executor, judge, verifyContext: { cwd: '/tmp', exists: () => true, size: () => 10 } })
  assert.equal(plan.records.T1.repairs, 1)
  assert.equal(plan.records.T1.state, 'done')
  assert.equal(result.value.state, 'done')
})

test('调度器：子代理一启动就记录 childId（不必等跑完）', async () => {
  const plan = makePlan()
  let release = () => {}
  const gate = new Promise((resolve) => { release = resolve })
  const executor = {
    async run(item, ctx) {
      ctx.onChildStart?.('child-live')
      await gate
      return { ok: true, value: { report: report({ acceptance: item.acceptance.map((a) => ({ id: a.id, result: 'pass', evidence: 'ok' })) }), requests: 1, inputTokens: 1, outputTokens: 1 } }
    },
  }
  const judge = async () => ({ ok: true, value: { passed: true, score: 90, gaps: [], reason: '好' } })
  const running = runPlan(plan, { executor, judge, verifyContext: { cwd: '/tmp', exists: () => true, size: () => 10 } })
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(plan.records.T1.childId, 'child-live', '运行中就必须有 childId')
  assert.equal(plan.records.T1.state, 'running')
  release()
  await running
})

test('调度器：成功的子任务会记录 childId（取消时才能精确打断）', async () => {
  const plan = makePlan()
  const executor = {
    async run(item) {
      return {
        ok: true,
        value: {
          report: report({ acceptance: item.acceptance.map((a) => ({ id: a.id, result: 'pass', evidence: 'ok' })) }),
          requests: 1,
          inputTokens: 1,
          outputTokens: 1,
          childId: 'child-9',
        },
      }
    },
  }
  const judge = async () => ({ ok: true, value: { passed: true, score: 90, gaps: [], reason: '好' } })
  await runPlan(plan, { executor, judge, verifyContext: { cwd: '/tmp', exists: () => true, size: () => 10 } })
  assert.equal(plan.records.T1.childId, 'child-9')
  assert.equal(plan.records.T2.childId, 'child-9')
})

test('调度器：取消信号真的中断执行，在途子任务标为跳过', async () => {
  const plan = makePlan()
  const controller = new AbortController()
  let release = () => {}
  const gate = new Promise((resolve) => { release = resolve })
  const executor = {
    async run() {
      await gate
      return { ok: true, value: { report: report(), requests: 1, inputTokens: 1, outputTokens: 1 } }
    },
  }
  const judge = async () => ({ ok: true, value: { passed: true, score: 90, gaps: [], reason: '好' } })
  const running = runPlan(plan, { executor, judge, verifyContext: { cwd: '/tmp', exists: () => true, size: () => 10 } }, { signal: controller.signal })
  await new Promise((resolve) => setTimeout(resolve, 10))
  controller.abort(new Error('CANCELLED_BY_USER'))
  release()
  const result = await running
  assert.equal(result.value.state, 'paused')
  assert.equal(plan.records.T1.state, 'skipped', '在途子任务必须标为跳过，不能留在"正在做"')
})

test('调度器：执行中途被用户取消，迟到的结果不能把状态改回 blocked/done', async () => {
  const plan = makePlan()
  const executor = {
    async run(item) {
      plan.state = 'cancelled' // 模拟"执行期间用户点了取消"
      return { ok: true, value: { report: report({ acceptance: item.acceptance.map((a) => ({ id: a.id, result: 'pass', evidence: 'ok' })) }), requests: 1, inputTokens: 1, outputTokens: 1 } }
    },
  }
  const judge = async () => ({ ok: true, value: { passed: true, score: 90, gaps: [], reason: '好' } })
  const result = await runPlan(plan, { executor, judge, verifyContext: { cwd: '/tmp', exists: () => true, size: () => 10 } })
  assert.equal(result.value.state, 'cancelled')
  assert.equal(plan.state, 'cancelled')
})

test('调度器：预算不足 → 立刻暂停且不执行', async () => {
  const plan = makePlan()
  plan.budget.maxTokens = 100
  plan.budget.reserveTokens = 0
  let ran = 0
  const executor = { async run() { ran += 1; return { ok: true, value: { report: report(), requests: 1, inputTokens: 1, outputTokens: 1 } } } }
  const judge = async () => ({ ok: true, value: { passed: true, score: 90, gaps: [], reason: '好' } })
  const result = await runPlan(plan, { executor, judge, verifyContext: { cwd: '/tmp', exists: () => true, size: () => 10 } })
  assert.equal(ran, 0)
  assert.equal(result.value.state, 'blocked')
  assert.equal(plan.records.T1.failure.code, 'PLAN_BUDGET_EXCEEDED')
})

test('存储：保存/读取/索引/按会话查找/删除/坏文件隔离', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp-store-'))
  try {
    const store = new PlanStore({ dir, now: () => 5 })
    const plan = makePlan()
    plan.sessionId = 'session-abc'
    assert.equal(store.save(plan).ok, true)
    const loaded = store.load(plan.planId)
    assert.equal(loaded.ok, true)
    assert.equal(loaded.value.subtasks.length, plan.subtasks.length)
    assert.equal(loaded.value.sessionId, 'session-abc')
    assert.equal(store.list().length, 1)
    assert.equal(store.latestForSession('session-abc').planId, plan.planId)
    assert.equal(store.latestForSession('nope'), null)

    writeFileSync(join(dir, 'broken.json'), '{不是 JSON')
    const rebuilt = new PlanStore({ dir, now: () => 6 }).list()
    assert.equal(rebuilt.length, 1)

    assert.equal(store.load('bad id/../x').ok, false)
    assert.equal(store.remove(plan.planId).ok, true)
    assert.equal(store.load(plan.planId).ok, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
