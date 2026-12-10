// 9.1.0 第六次重写·失败分型与补救测试（docs/rewrite6-contract.md §7）。
//
// 覆盖四块，全部按"机器可核验的事实"断言：
//   1. 分类矩阵：预算/取消/超时 → budget；核验缺口带退出码/网络/权限 → tool；
//      核验缺口带证据/暗号/格式 → evidence；评审没过 / 其余核验失败 → reasoning；其它 → unknown；
//   2. preflight：缺输入文件/坏工作目录 → {ok:false,kind:'tool'}；正常 → {ok:true}；
//   3. 调度器：工具类失败 → 同档重试一次、绝不升档、不占返修额度；重试仍失败则如实 blocked；
//   4. 阶梯：startTierFor 的起跑档永远不高于计划档；调度器首次派活真的用起跑档。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { classifyFailure } from '../lib/exec/remedy.js'
import { preflight } from '../lib/exec/canary.js'
import { runPlan } from '../lib/exec/scheduler.js'
import { createPlan, setPlanState } from '../lib/plan/plan.js'
import { DEFAULT_EFFORT_POLICY, emptyEffortStats, startTierFor, tierIndex } from '../lib/plan/effort.js'
import { Ledger } from '../lib/economy/usage.js'
import { failure } from '../lib/core/errors.js'
import { ok } from '../lib/core/result.js'
import { toEvidenceBlock } from '../lib/plan/evidence.js'

const cwd = mkdtempSync(join(tmpdir(), 'wp-remedy6-'))

// ——————————————————————— 测试夹具 ———————————————————————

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

function verifyOf(gaps) {
  return { passed: false, checks: [], gaps, evidenceOk: true }
}

function judgeOf(overrides = {}) {
  return { passed: false, score: 55, gaps: [], reason: '证据不足', ...overrides }
}

function makePlan(items, overrides = {}) {
  const plan = createPlan({
    task: '测试任务：验证失败分型与阶梯执行',
    intent: '测试任务',
    subtasks: items,
    triage: { kind: 'complex', confidence: 1, reason: 'test', source: 'rule' },
    sessionId: 's1',
    cwd,
    fingerprint: `fp-remedy-${Math.random()}`,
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
      ok({ text: evidenceFor(item), stopReason: 'completed', childId: 'c1', estimatedTokens: 10 }),
    ),
    judge: async () => ok({ passed: true, score: 95, gaps: [], reason: '证据充分' }),
    verifyContext: { cwd, runCommands: false },
    persist: () => {},
    ledger: new Ledger(plan),
    concurrency: 1,
    maxRepairs: 1,
    buildBrief: (item, gaps) => `brief:${item.id}:gaps=${gaps.length}`,
    effortPolicy: DEFAULT_EFFORT_POLICY,
    adaptiveEffort: true,
    ...overrides,
  }
}

// ——————————————————————— 1. 分类矩阵 ———————————————————————

test('分类矩阵：预算/取消/超时 → budget + pause（先命中先返回）', () => {
  for (const code of ['CANCELLED', 'PLAN_BUDGET_EXCEEDED', 'SUBTASK_TIMEOUT']) {
    const result = classifyFailure({ failure: failure(code, `${code} 测试`, { retryable: false }) })
    assert.equal(result.kind, 'budget', code)
    assert.equal(result.remedy, 'pause', code)
    assert.match(result.reason, /暂停|预算|取消|超时/)
  }
})

test('分类矩阵：核验缺口带退出码/curl/网络/权限/not found/命令不存在/超时 → tool + retry-tool', () => {
  const toolGaps = [
    '命令退出码非 0：npm test（1）',
    'curl: (7) Failed to connect to 127.0.0.1',
    '网络不可达：ECONNREFUSED',
    '权限不足，无法读取 /etc/x',
    'node: command not found',
    '命令不存在：jq',
    'operation timed out after 60000ms',
  ]
  for (const gap of toolGaps) {
    const result = classifyFailure({ verify: verifyOf([gap]) })
    assert.equal(result.kind, 'tool', gap)
    assert.equal(result.remedy, 'retry-tool', gap)
    assert.match(result.reason, /工具|环境/)
  }
})

test('分类矩阵：核验缺口带证据/暗号/格式/模板 → evidence + replay', () => {
  const evidenceGaps = [
    '证据块不合规（缺暗号/格式错误/疑似抄任务书示例）',
    '证据暗号不匹配（任务书要求 NONCE1，实际 NONCE2）',
    'A1 判了通过但没有给出证据',
    '证据块里出现任务书的示例原文（占位符），判定为抄模板回显',
  ]
  for (const gap of evidenceGaps) {
    const result = classifyFailure({ verify: verifyOf([gap]) })
    assert.equal(result.kind, 'evidence', gap)
    assert.equal(result.remedy, 'replay', gap)
  }
})

test('分类矩阵：评审没过 / 其余核验失败 → reasoning + escalate；无信息 → unknown + stop', () => {
  const judgeFail = classifyFailure({ verify: { passed: true, checks: [], gaps: [], evidenceOk: true }, judge: judgeOf() })
  assert.equal(judgeFail.kind, 'reasoning')
  assert.equal(judgeFail.remedy, 'escalate')

  const verifyFail = classifyFailure({ verify: verifyOf(['主产物不存在：out.md']) })
  assert.equal(verifyFail.kind, 'reasoning')
  assert.equal(verifyFail.remedy, 'escalate')

  const selfReported = classifyFailure({ failure: failure('VERIFY_FAILED', '机器核验未通过', { retryable: false }) })
  assert.equal(selfReported.kind, 'reasoning')
  assert.equal(selfReported.remedy, 'escalate')

  const unknown = classifyFailure({ failure: failure('MODEL_UNAVAILABLE', '模型暂时不可用', { retryable: true }) })
  assert.equal(unknown.kind, 'unknown')
  assert.equal(unknown.remedy, 'stop')

  const nothing = classifyFailure({})
  assert.equal(nothing.kind, 'unknown')
  assert.equal(nothing.remedy, 'stop')
})

test('分类矩阵：工具特征优先于证据特征（同一条缺口两者都像时按工具处理）', () => {
  const result = classifyFailure({ verify: verifyOf(['命令退出码非 0：shasum -a 256 out.md（2），证据格式不对']) })
  assert.equal(result.kind, 'tool')
  assert.equal(result.remedy, 'retry-tool')
})

// ——————————————————————— 2. preflight ———————————————————————

test('preflight：缺输入文件/坏工作目录/产物目录不在 → tool；正常任务 → ok', () => {
  const missingInput = preflight(subtask({ id: 'T-IN', inputs: ['missing/never-exists.csv'] }), cwd)
  assert.equal(missingInput.ok, false)
  assert.equal(missingInput.kind, 'tool')
  assert.match(missingInput.reason, /输入不存在|不存在/)

  const badCwd = preflight(subtask(), join(cwd, 'not-a-directory', 'deeper'))
  assert.equal(badCwd.ok, false)
  assert.equal(badCwd.kind, 'tool')

  const healthy = preflight(subtask(), cwd)
  assert.deepEqual(healthy, { ok: true })

  const file = join(cwd, 'input.txt')
  writeFileSync(file, 'hello\n')
  const withExistingInput = preflight(subtask({ inputs: [file] }), cwd)
  assert.deepEqual(withExistingInput, { ok: true })
})

// ——————————————————————— 3. 调度器：工具失败同档重试、不升档 ———————————————————————

test('调度：工具类失败（退出码）→ 同档重试一次并成功，绝不升档、不占返修额度', async () => {
  const item = subtask({ id: 'T1', kind: 'code', effortTier: 'heavy', effortSource: 'rule', effortReason: '需要写代码' })
  const plan = makePlan([item])
  const efforts = []
  let executions = 0

  const outcome = await runPlan(
    plan,
    schedulerDeps(plan, {
      executor: fakeExecutor(async ({ subtask: current, effort }) => {
        executions += 1
        efforts.push(effort)
        const exit = executions === 1 ? 1 : 0
        return ok({
          text: evidenceFor(current, { commands: [{ cmd: 'node --test', exit, source: 'self' }] }),
          stopReason: 'completed',
          childId: 'c1',
          estimatedTokens: 10,
        })
      }),
    }),
  )

  assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.error.message)
  assert.equal(outcome.value.state, 'done')
  assert.deepEqual(efforts, ['high', 'high'], '工具失败只能同档重试，不许升档')
  assert.equal(executions, 2, '初次 + 同档重试各一次')
  assert.equal(plan.records.T1.escalations, 0, '工具失败绝不升档')
  assert.equal(plan.records.T1.repairs, 0, '同档重试不是返修，不占返修额度')
  assert.equal(plan.records.T1.effortUsed, 'high')
  assert.match(plan.notes.join(' '), /工具\/环境类失败|同档重试/)
  assert.match(plan.notes.join(' '), /换工具|换数据源/)
})

test('调度：工具类失败同档重试仍失败 → 如实 blocked，failureClass=tool，仍不升档', async () => {
  const item = subtask({ id: 'T1', kind: 'code', effortTier: 'heavy', effortSource: 'rule', effortReason: '需要写代码' })
  const plan = makePlan([item])
  const efforts = []

  const outcome = await runPlan(
    plan,
    schedulerDeps(plan, {
      maxRepairs: 0,
      executor: fakeExecutor(async ({ subtask: current, effort }) => {
        efforts.push(effort)
        return ok({
          text: evidenceFor(current, { commands: [{ cmd: 'node --test', exit: 1, source: 'self' }] }),
          stopReason: 'completed',
          childId: 'c1',
          estimatedTokens: 10,
        })
      }),
    }),
  )

  assert.equal(outcome.value.state, 'blocked')
  assert.deepEqual(efforts, ['high', 'high'])
  assert.equal(plan.records.T1.state, 'blocked')
  assert.equal(plan.records.T1.failureClass, 'tool')
  assert.equal(plan.records.T1.remedy, 'retry-tool')
  assert.equal(plan.records.T1.escalations, 0)
  assert.equal(plan.records.T1.repairs, 0)
  assert.match(String(plan.records.T1.failure?.message ?? ''), /机器核验未通过/)
})

test('调度：preflight 缺文件 → 一个模型都不调、直接 blocked + failureClass=tool', async () => {
  const item = subtask({ id: 'T1', inputs: ['missing/never-exists.csv'] })
  const plan = makePlan([item])
  let executions = 0

  const outcome = await runPlan(
    plan,
    schedulerDeps(plan, {
      executor: fakeExecutor(async ({ subtask: current }) => {
        executions += 1
        return ok({ text: evidenceFor(current), stopReason: 'completed', childId: 'c1', estimatedTokens: 10 })
      }),
    }),
  )

  assert.equal(outcome.ok, true)
  assert.equal(outcome.value.state, 'blocked')
  assert.equal(executions, 0, '体检不过绝不能调用模型')
  assert.equal(plan.records.T1.state, 'blocked')
  assert.equal(plan.records.T1.attempts, 0, '没派活就不该有尝试次数')
  assert.equal(plan.records.T1.failureClass, 'tool')
  assert.equal(plan.records.T1.remedy, 'stop')
  assert.match(String(plan.records.T1.failure?.message ?? ''), /体检未通过/)
})

// ——————————————————————— 4. 阶梯：起跑档不高于计划档 ———————————————————————

test('阶梯：startTierFor 永远不高于计划档；无成功记录时直接用计划档', () => {
  const readonlyItem = subtask({
    id: 'T-LADDER',
    title: '读取并整理清单',
    goal: '读取文件并给出摘要',
    kind: 'doc',
    readOnly: true,
    deliverable: '结论',
    workload: 'small',
  })
  const planned = 'critical'
  // 历史账单显示"比计划档低两档也几乎必成" → 从轻档起跑（省钱）
  const stats = emptyEffortStats()
  stats.buckets['doc|-2'] = { success: 100, fail: 0 }
  const start = startTierFor(readonlyItem, DEFAULT_EFFORT_POLICY, stats, planned)
  assert.ok(tierIndex(start) <= tierIndex(planned), `起跑档 ${start} 不得高于计划档 ${planned}`)

  // 没有任何成功记录 → 不赌，直接用计划档
  const cautious = startTierFor(readonlyItem, DEFAULT_EFFORT_POLICY, emptyEffortStats(), planned)
  assert.equal(cautious, planned)
})

test('调度：首次派活真的使用起跑档（light 起跑、critical 计划档）', async () => {
  const item = subtask({
    id: 'T1',
    title: '读取并整理清单',
    goal: '读取文件并给出摘要',
    kind: 'doc',
    readOnly: true,
    deliverable: '结论',
    effortTier: 'critical',
    effortStartTier: 'light',
    effortSource: 'rule',
    effortReason: '关键档计划，轻档起跑',
  })
  const plan = makePlan([item])
  const efforts = []

  const outcome = await runPlan(
    plan,
    schedulerDeps(plan, {
      executor: fakeExecutor(async ({ subtask: current, effort }) => {
        efforts.push(effort)
        return ok({ text: evidenceFor(current), stopReason: 'completed', childId: 'c1', estimatedTokens: 10 })
      }),
    }),
  )

  assert.equal(outcome.value.state, 'done')
  assert.deepEqual(efforts, ['low'], '起跑档 light → 推理等级 low')
  assert.equal(plan.records.T1.effortUsed, 'low')
  assert.ok(tierIndex(plan.subtasks[0].effortStartTier) <= tierIndex(plan.subtasks[0].effortTier))
})
