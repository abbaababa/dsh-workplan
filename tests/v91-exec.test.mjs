// 9.1.0 执行层测试：机器核验、独立评审、返修、调度、子代理适配
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { verifyReport, commandAllowed, tokenizeCommand, runCommand } from '../lib/exec/verify.js'
import { cleanPathRef, parseEvidence } from '../lib/plan/evidence.js'
import { setSubtaskState } from '../lib/plan/plan.js'
import { judgeReport, buildJudgePrompt, parseJudgePayload } from '../lib/exec/judge.js'
import { decideRepair, buildRepairBrief } from '../lib/exec/repair.js'
import { runPlan, finalizePlan } from '../lib/exec/scheduler.js'
import { createSubagentExecutor } from '../lib/exec/subagent.js'
import { createPlan } from '../lib/plan/plan.js'
import { toEvidenceBlock } from '../lib/plan/evidence.js'
import { Ledger } from '../lib/economy/usage.js'
import { ok } from '../lib/core/result.js'

const cwd = mkdtempSync(join(tmpdir(), 'wp-exec-'))

function subtask(overrides = {}) {
  return {
    id: 'T1',
    title: '写文件',
    goal: '写出 out.md',
    inputs: [],
    deliverable: 'out.md',
    acceptance: [{ id: 'A1', text: '文件存在' }],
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
    summary: '做完了',
    acceptance: [{ id: 'A1', criterion: '文件存在', result: 'pass', evidence: 'out.md 共 12 字节，内容 hello' }],
    artifacts: [],
    commands: [],
    question: null,
    options: [],
    ...overrides,
  }
}

test('机器核验：产物不存在/为空/大小不符/指纹不符都要拦', () => {
  writeFileSync(join(cwd, 'out.md'), 'hello world\n')
  const good = verifyReport(subtask(), report({ artifacts: [{ kind: 'file', ref: 'out.md', bytes: 12, sha256: null }] }), { cwd, runCommands: false })
  assert.equal(good.passed, true, JSON.stringify(good.gaps))

  const missing = verifyReport(subtask(), report({ artifacts: [{ kind: 'file', ref: 'nope.md', bytes: null, sha256: null }] }), { cwd, runCommands: false })
  assert.equal(missing.passed, false)
  assert.match(missing.gaps.join(' '), /不存在/)

  const wrongSize = verifyReport(subtask(), report({ artifacts: [{ kind: 'file', ref: 'out.md', bytes: 999, sha256: null }] }), { cwd, runCommands: false })
  assert.equal(wrongSize.passed, false)
  assert.match(wrongSize.gaps.join(' '), /大小不符/)

  const wrongHash = verifyReport(subtask(), report({ artifacts: [{ kind: 'file', ref: 'out.md', bytes: null, sha256: '0'.repeat(64) }] }), { cwd, runCommands: false })
  assert.equal(wrongHash.passed, false)
  assert.match(wrongHash.gaps.join(' '), /指纹不一致/)

  const badHashFormat = verifyReport(subtask(), report({ artifacts: [{ kind: 'file', ref: 'out.md', bytes: null, sha256: '待补' }] }), { cwd, runCommands: false })
  assert.equal(badHashFormat.passed, false)
  assert.match(badHashFormat.gaps.join(' '), /指纹格式/)
})

test('机器核验：主产物缺失、partial、证据不合规都拦；只读任务不许写文件', () => {
  const missingDeliverable = verifyReport(subtask({ deliverable: 'missing.md' }), report({}), { cwd, runCommands: false })
  assert.equal(missingDeliverable.passed, false)
  assert.match(missingDeliverable.gaps.join(' '), /主产物不存在/)

  const partial = verifyReport(subtask(), report({ status: 'partial' }), { cwd, runCommands: false })
  assert.equal(partial.passed, false)

  const evidenceBad = verifyReport(subtask(), report({}), { cwd, runCommands: false, })
  assert.equal(evidenceBad.passed, true, 'evidenceOk 默认 true 时只看产物')

  const badEvidence = verifyReport(subtask(), { report: report({}), evidenceOk: false }, { cwd, runCommands: false })
  assert.equal(badEvidence.passed, false)

  const readOnlyWrite = verifyReport(subtask({ readOnly: true, deliverable: '结论' }), report({ artifacts: [{ kind: 'file', ref: 'out.md', bytes: 12, sha256: null }] }), { cwd, runCommands: false, startedAt: Date.now() - 60_000 })
  assert.equal(readOnlyWrite.passed, false)
  assert.match(readOnlyWrite.gaps.join(' '), /只读/)
})

test('机器核验：命令真跑而不是采信自报；不允许的命令标成自报', () => {
  writeFileSync(join(cwd, 'ok.txt'), 'x')
  const real = verifyReport(subtask({ kind: 'code', deliverable: '代码改动' }), report({
    artifacts: [],
    commands: [
      { cmd: 'cat ok.txt', exit: 0, source: 'self' },
      { cmd: 'cat missing.txt', exit: 0, source: 'self' },
      { cmd: 'rm -rf /', exit: 0, source: 'self' },
    ],
  }), { cwd, runCommands: true })
  assert.equal(real.passed, false)
  const text = real.gaps.join(' ')
  assert.match(text, /missing\.txt/, '真实执行应发现文件不存在')
  assert.ok(!text.includes('rm -rf'), '危险命令不应被执行，也不应据此判失败')

  assert.equal(commandAllowed('npm test'), true)
  assert.equal(commandAllowed('npm publish'), false)
  assert.equal(commandAllowed('node -e "x"'), false)
  assert.equal(commandAllowed('cat a.txt; rm b'), false)
})

test('独立评审：只看机器事实，不看被评审者的自夸；解析失败=不通过', async () => {
  const prompt = buildJudgePrompt({
    task: '任务',
    subtask: subtask(),
    report: report({ summary: '我做得非常完美，全部通过' }),
    verify: { passed: true, checks: [{ id: 'A1', criterion: '文件存在', result: 'pass', evidence: 'out.md 12 字节' }], gaps: [], evidenceOk: true },
  })
  assert.match(prompt, /机器核验/)
  assert.match(prompt, /out\.md 12 字节/)
  assert.ok(!prompt.includes('我做得非常完美'), '自述不能作为评审证据')

  const pass = await judgeReport(async () => ok('{"pass":true,"score":90,"gaps":[],"reason":"证据充分"}'), {
    task: 't',
    subtask: subtask(),
    report: report(),
    verify: { passed: true, checks: [], gaps: [], evidenceOk: true },
  })
  assert.equal(pass.ok, true)
  assert.equal(pass.value.passed, true)

  const broken = await judgeReport(async () => ok('我不会输出 JSON'), {
    task: 't',
    subtask: subtask(),
    report: report(),
    verify: { passed: true, checks: [], gaps: [], evidenceOk: true },
  })
  assert.equal(broken.ok, true)
  assert.equal(broken.value.passed, false)
  assert.equal(parseJudgePayload('{"pass":"yes"}'), null)
})

test('返修：有上限、有预算、只带缺口', () => {
  const verify = { passed: false, checks: [], gaps: ['A1 没有通过'], evidenceOk: true }
  assert.equal(decideRepair({ repairs: 0, maxRepairs: 1, budgetOk: true, verify, judge: null }).repair, true)
  assert.equal(decideRepair({ repairs: 1, maxRepairs: 1, budgetOk: true, verify, judge: null }).repair, false)
  assert.equal(decideRepair({ repairs: 0, maxRepairs: 1, budgetOk: false, verify, judge: null }).repair, false)
  const brief = buildRepairBrief('原任务书', ['A1 没有通过'])
  assert.match(brief, /上一轮没通过的原因/)
  assert.match(brief, /A1 没有通过/)
  assert.match(brief, /不要重做已经通过的部分/)
})

function makePlan(subtaskCount = 1, budget = {}) {
  const subtasks = Array.from({ length: subtaskCount }, (_, index) => subtask({
    id: `T${index + 1}`,
    title: `任务${index + 1}`,
    nonce: `NONCE${index + 1}`,
    dependsOn: index === 0 ? [] : [`T${index}`],
  }))
  const plan = createPlan({
    task: '测试任务',
    intent: '测试任务',
    subtasks,
    triage: { kind: 'complex', confidence: 1, reason: 'test', source: 'rule' },
    sessionId: 's1',
    cwd,
    fingerprint: 'fp',
    budget,
  })
  plan.state = 'ready'
  return plan
}

function fakeExecutor(handler) {
  return {
    async run(input) {
      return handler(input)
    },
  }
}

function evidenceFor(subtask, overrides = {}) {
  const reportValue = report({
    acceptance: subtask.acceptance.map((item) => ({ id: item.id, criterion: item.text, result: 'pass', evidence: 'out.md 已写入 12 字节' })),
    artifacts: [],
    ...overrides,
  })
  return toEvidenceBlock(reportValue, subtask.nonce)
}

test('调度：两个子任务依次跑完 → done（不把 skipped 当完成）', async () => {
  const plan = makePlan(2)
  const outcome = await runPlan(plan, {
    executor: fakeExecutor(async ({ subtask }) => ok({ text: evidenceFor(subtask), stopReason: 'completed', childId: 'c1', estimatedTokens: 50 })),
    judge: async () => ok({ passed: true, score: 95, gaps: [], reason: 'ok' }),
    verifyContext: { cwd, runCommands: false },
    persist: () => {},
    ledger: new Ledger(plan),
    concurrency: 2,
    maxRepairs: 1,
    buildBrief: () => 'brief',
  })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.value.state, 'done')
  assert.equal(outcome.value.done, 2)
  assert.equal(finalizePlan(plan).ok, true)
})

test('调度：评审不通过 → 返修一次；返修也失败 → blocked（不谎报完成）', async () => {
  const plan = makePlan(1)
  let judgeCalls = 0
  const outcome = await runPlan(plan, {
    executor: fakeExecutor(async ({ subtask, brief }) => ok({ text: `${evidenceFor(subtask)}\n<!-- ${brief.length} -->`, stopReason: 'completed', childId: 'c1', estimatedTokens: 50 })),
    judge: async () => {
      judgeCalls += 1
      return ok({ passed: false, score: 40, gaps: ['结论与证据不一致'], reason: '不通过' })
    },
    verifyContext: { cwd, runCommands: false },
    persist: () => {},
    ledger: new Ledger(plan),
    concurrency: 1,
    maxRepairs: 1,
    buildBrief: () => 'brief',
  })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.value.state, 'blocked')
  assert.equal(plan.records.T1.state, 'blocked')
  assert.equal(plan.records.T1.repairs, 1, '必须真的返修一次')
  assert.ok(judgeCalls >= 2, `评审应至少两次，实际 ${judgeCalls}`)
})

test('调度：没有证据块 → 直接 blocked，不产生假通过', async () => {
  const plan = makePlan(1)
  const outcome = await runPlan(plan, {
    executor: fakeExecutor(async () => ok({ text: '我做完了，但没有任何证据', stopReason: 'completed', childId: 'c1', estimatedTokens: 10 })),
    judge: async () => ok({ passed: true, score: 100, gaps: [], reason: 'ok' }),
    verifyContext: { cwd, runCommands: false },
    persist: () => {},
    ledger: new Ledger(plan),
    concurrency: 1,
    maxRepairs: 0,
    buildBrief: () => 'brief',
  })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.value.state, 'blocked')
  assert.equal(plan.records.T1.verify?.passed, false)
})

test('调度：取消 → 在途标 skipped、计划 paused，绝不算完成', async () => {
  const plan = makePlan(1)
  const controller = new AbortController()
  const outcome = await runPlan(
    plan,
    {
      executor: fakeExecutor(async () => {
        controller.abort(new Error('HELD_BY_USER'))
        return ok({ text: 'whatever', stopReason: 'completed', childId: 'c1', estimatedTokens: 10 })
      }),
      judge: async () => ok({ passed: true, score: 100, gaps: [], reason: 'ok' }),
      verifyContext: { cwd, runCommands: false },
      persist: () => {},
      ledger: new Ledger(plan),
      concurrency: 1,
      maxRepairs: 1,
      buildBrief: () => 'brief',
    },
    { signal: controller.signal },
  )
  assert.equal(outcome.ok, true)
  assert.notEqual(outcome.value.state, 'done')
  assert.equal(plan.records.T1.state, 'skipped')
})

test('调度：预算不足 → 暂停且不派活', async () => {
  const plan = makePlan(1, { maxTokens: 1_200, reserveTokens: 400 })
  let calls = 0
  const outcome = await runPlan(plan, {
    executor: fakeExecutor(async () => {
      calls += 1
      return ok({ text: 'x', stopReason: 'completed', childId: 'c1', estimatedTokens: 10 })
    }),
    judge: async () => ok({ passed: true, score: 100, gaps: [], reason: 'ok' }),
    verifyContext: { cwd, runCommands: false },
    persist: () => {},
    ledger: new Ledger(plan),
    concurrency: 1,
    maxRepairs: 1,
    buildBrief: () => 'brief',
  })
  assert.equal(outcome.ok, true)
  assert.equal(calls, 0)
  assert.equal(outcome.value.state, 'paused')
})

function fakeCtx(activationFactory) {
  return {
    llm: { stream: async function* () {} },
    systemPrompt: { section: () => () => {}, context: () => () => {} },
    tools: { register: () => () => {} },
    effect: (fn) => fn(),
    inject: () => {},
    on: () => () => {},
    get: (key) => (key === 'subagents' ? activationFactory : undefined),
    subagents: activationFactory,
  }
}

test('子代理执行器：completed 才收；aborted 判 CANCELLED；超时必中断并释放', async () => {
  const parent = { id: 'a1', session: { id: 's1' } }
  const good = createSubagentExecutor({
    ctx: fakeCtx({
      startActivation: async () => ({
        childId: 'c1',
        result: Promise.resolve({ output: [{ type: 'text', text: '交卷内容' }], stopReason: 'completed' }),
        dispose: async () => {},
      }),
      interrupt: () => {},
    }),
    parent,
    cwd,
  })
  const okRun = await good.run({ subtask: subtask(), brief: 'brief', attempt: 1 })
  assert.equal(okRun.ok, true)
  assert.equal(okRun.value.text, '交卷内容')
  assert.equal(okRun.value.stopReason, 'completed')

  const aborted = createSubagentExecutor({
    ctx: fakeCtx({
      startActivation: async () => ({
        childId: 'c2',
        result: Promise.resolve({ output: [], stopReason: 'aborted' }),
        dispose: async () => {},
      }),
      interrupt: () => {},
    }),
    parent,
    cwd,
  })
  const abortedRun = await aborted.run({ subtask: subtask(), brief: 'brief', attempt: 1 })
  assert.equal(abortedRun.ok, false)
  assert.equal(abortedRun.error.code, 'CANCELLED')

  let interrupted = 0
  let disposed = 0
  const slow = createSubagentExecutor({
    ctx: fakeCtx({
      startActivation: async () => ({
        childId: 'c3',
        result: new Promise(() => {}),
        dispose: async () => {
          disposed += 1
        },
      }),
      interrupt: () => {
        interrupted += 1
      },
    }),
    parent,
    cwd,
    timeoutMs: 5_000,
  })
  const started = Date.now()
  const slowRun = await slow.run({ subtask: subtask(), brief: 'brief', attempt: 1 })
  assert.equal(slowRun.ok, false)
  assert.equal(slowRun.error.code, 'SUBTASK_TIMEOUT')
  assert.equal(interrupted, 1)
  assert.equal(disposed, 1)
  assert.ok(Date.now() - started < 7_000)
})

test('子代理执行器：没有 subagents 服务时明确失败，不假装成功', async () => {
  const executor = createSubagentExecutor({ ctx: fakeCtx(undefined), parent: { id: 'a1', session: { id: 's1' } }, cwd })
  const outcome = await executor.run({ subtask: subtask(), brief: 'b', attempt: 1 })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.error.code, 'MODEL_UNAVAILABLE')
})
test('命令解析：带引号的中文文件名不再被误判失败（真机缺陷回归）', () => {
  const name = 'workplan9-smoke-文件清单.csv'
  writeFileSync(join(cwd, name), 'path,type,size\na,md,1\n')
  assert.deepEqual(tokenizeCommand(`wc -l "${name}"`), { bin: 'wc', args: ['-l', name] })
  assert.equal(commandAllowed(`shasum -a 256 "${name}"`), true)
  const proof = runCommand(`wc -l "${name}"`, cwd, 20_000)
  assert.equal(proof?.exit, 0, `引号路径必须能真实执行：${JSON.stringify(proof)}`)
  const quotedHash = runCommand(`shasum -a 256 "${name}"`, cwd, 20_000)
  assert.equal(quotedHash?.exit, 0)
  assert.match(String(quotedHash?.output), /^[a-f0-9]{64}/)
})

test('命令解析：缺引号/带 shell 元字符一律拒绝', () => {
  assert.equal(tokenizeCommand('wc -l "半截'), null)
  assert.equal(commandAllowed('cat a.txt; rm -rf b'), false)
  assert.equal(commandAllowed('cat a.txt | wc -l'), false)
  assert.equal(commandAllowed('echo $(whoami)'), false)
  assert.equal(tokenizeCommand('cat "a b.txt"')?.args[0], 'a b.txt')
})

test('产物路径后面带中文说明：清洗后按真实文件核验（真机缺陷回归）', () => {
  const real = join(cwd, '2026_remaining_trading_days.csv')
  writeFileSync(real, 'date,is_trading\n2026-12-11,1\n')
  const annotated = `${real}（工作区根目录的同字节副本，cmp 比对 IDENTICAL）`
  assert.equal(cleanPathRef(annotated), real)
  assert.equal(cleanPathRef(`${real}（说明`), real)
  assert.equal(cleanPathRef(`${real}，说明`), real)
  const parsed = parseEvidence(
    `<<<WP-EVIDENCE nonce=NONCE1>>>\nstatus: done\nsummary: 做了日历\nacceptance:\nA1: pass | ${real} 共 2 行\nartifacts:\n- path: ${annotated} | sha256: \n<<<END-WP-EVIDENCE>>>`,
    { nonce: 'NONCE1', subtask: subtask({ kind: 'data', deliverable: '交付物' }) },
  )
  assert.equal(parsed.ok, true)
  const outcome = verifyReport(subtask({ kind: 'data', deliverable: '交付物' }), parsed.report, { cwd, runCommands: false })
  assert.equal(outcome.passed, true, JSON.stringify(outcome.gaps))
})

test('目录产物：存在即可，不因"不是文件"被判失败', () => {
  const dir = join(cwd, 'sanqi_T1_calendar_20261211')
  mkdirSync(dir, { recursive: true })
  const parsed = parseEvidence(
    `<<<WP-EVIDENCE nonce=NONCE1>>>\nstatus: done\nsummary: 目录已生成\nacceptance:\nA1: pass | 目录内 3 个文件\nartifacts:\n- path: ${dir}（口径说明目录） | bytes: \n<<<END-WP-EVIDENCE>>>`,
    { nonce: 'NONCE1', subtask: subtask({ kind: 'data', deliverable: '交付物' }) },
  )
  assert.equal(parsed.ok, true)
  const outcome = verifyReport(subtask({ kind: 'data', deliverable: '交付物' }), parsed.report, { cwd, runCommands: false })
  assert.equal(outcome.passed, true, JSON.stringify(outcome.gaps))
})

test('恢复核验：解析器修好后用已交证据通过，不重跑子代理（真机缺陷回归）', async () => {
  const plan = makePlan(2)
  const first = plan.subtasks[0]
  const second = plan.subtasks[1]
  const goodEvidence = toEvidenceBlock(
    {
      status: 'done',
      summary: '日历已完成',
      acceptance: first.acceptance.map((item) => ({ id: item.id, criterion: item.text, result: 'pass', evidence: '2026-12-11 至 12-31 共 15 个交易日' })),
      artifacts: [],
      commands: [],
      question: null,
      options: [],
    },
    first.nonce,
  )
  setSubtaskState(plan, first.id, 'blocked', { finishedAt: Date.now(), evidenceText: goodEvidence, failure: { code: 'VERIFY_FAILED', message: '旧解析器误杀', publicMessage: '旧解析器误杀', retryable: false } })
  setSubtaskState(plan, second.id, 'blocked', { finishedAt: Date.now() })

  let executed = 0
  const outcome = await runPlan(plan, {
    executor: fakeExecutor(async ({ subtask }) => {
      executed += 1
      return ok({ text: evidenceFor(subtask), stopReason: 'completed', childId: 'c1', estimatedTokens: 20 })
    }),
    judge: async () => ok({ passed: true, score: 100, gaps: [], reason: 'ok' }),
    verifyContext: { cwd, runCommands: false },
    persist: () => {},
    ledger: new Ledger(plan),
    concurrency: 1,
    maxRepairs: 0,
    buildBrief: () => 'brief',
  })
  assert.equal(outcome.ok, true)
  assert.equal(plan.records[first.id].state, 'done', '旧证据应被重新核验通过')
  assert.equal(executed, 1, '只应执行被复位的那一个子任务，不重跑已交卷的')
  assert.equal(plan.records[second.id].state, 'done')
})

test('命令证据：多行写法（cmd / exit / output 分行）也能正确解析（真机缺陷回归）', () => {
  const block = [
    '<<<WP-EVIDENCE nonce=NONCE1>>>',
    'status: done',
    'summary: 跑了测试',
    'acceptance:',
    'A1: pass | 测试全绿',
    'commands:',
    '- cmd: node --test',
    '  exit: 0',
    '  output: 12 tests pass',
    '<<<END-WP-EVIDENCE>>>',
  ].join('\n')
  const parsed = parseEvidence(block, { nonce: 'NONCE1', subtask: subtask() })
  assert.equal(parsed.ok, true)
  assert.equal(parsed.report.commands.length, 1)
  assert.equal(parsed.report.commands[0].cmd, 'node --test')
  assert.equal(parsed.report.commands[0].exit, 0)
  assert.match(String(parsed.report.commands[0].output), /tests pass/)
})
