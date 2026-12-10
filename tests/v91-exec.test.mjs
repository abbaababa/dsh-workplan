// 9.1.0 执行层测试（第二次全量重写）：机器核验、独立评审、返修、子代理适配、调度核心。
//
// 覆盖重点（docs/rewrite2-contract.md §4）：
//   产物缺失/空文件/字节/指纹、目录产物、路径注释、命令白名单与危险命令、多行命令、
//   评审不喂自夸、评审解析失败=不通过、返修上限与预算、调度成功/最终 blocked/取消/预算、
//   旧证据重放不重跑、上游失败下游 waiting 且恢复后继续、skipped 绝不算完成。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { commandAllowed, runCommand, tokenizeCommand, verifyReport } from '../lib/exec/verify.js'
import { cleanPathRef, parseEvidence, toEvidenceBlock } from '../lib/plan/evidence.js'
import { JUDGE_INSTRUCTION, buildJudgePrompt, judgeReport, parseJudgePayload } from '../lib/exec/judge.js'
import { buildRepairBrief, decideRepair } from '../lib/exec/repair.js'
import { finalizePlan, runPlan } from '../lib/exec/scheduler.js'
import { createSubagentExecutor } from '../lib/exec/subagent.js'
import { createPlan, setPlanState, setSubtaskState } from '../lib/plan/plan.js'
import { Ledger } from '../lib/economy/usage.js'
import { failure } from '../lib/core/errors.js'
import { fail, ok } from '../lib/core/result.js'

const cwd = mkdtempSync(join(tmpdir(), 'wp-exec2-'))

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

// ——————————————————————— 命令分词与白名单 ———————————————————————

test('命令分词：引号感知，中文/空格文件名不被拆开，未闭合引号拒绝', () => {
  assert.deepEqual(tokenizeCommand('wc -l "a b.csv"'), { bin: 'wc', args: ['-l', 'a b.csv'] })
  assert.deepEqual(tokenizeCommand("cat '单引号 文件.txt'"), { bin: 'cat', args: ['单引号 文件.txt'] })
  assert.deepEqual(tokenizeCommand('ls -la --color'), { bin: 'ls', args: ['-la', '--color'] })
  assert.equal(tokenizeCommand('wc -l "半截'), null)
  assert.equal(tokenizeCommand("cat '半截"), null)
  assert.equal(tokenizeCommand(''), null)
  assert.equal(tokenizeCommand('   '), null)
})

test('危险命令：shell 元字符与命令拼接一律拒绝', () => {
  const dangerous = [
    'cat a.txt; rm -rf b',
    'cat a.txt | wc -l',
    'cat a.txt && rm b',
    'cat a.txt > out.txt',
    'cat a.txt < in.txt',
    'echo $(whoami)',
    'cat `whoami`',
    'rm -rf {}',
    'ls [a]',
    'cat (x)',
    'cat a.txt\necho hacked',
  ]
  for (const cmd of dangerous) assert.equal(tokenizeCommand(cmd), null, `应拒绝：${cmd}`)
  for (const cmd of dangerous) assert.equal(commandAllowed(cmd), false, `应拒绝：${cmd}`)
})

test('命令白名单：允许测试/构建/只读命令，拒绝发布、任意执行与未知程序', () => {
  const allowed = [
    'npm test',
    'npm run test',
    'npm run check',
    'npm run build',
    'npm run lint',
    'node --test',
    'node --test tests/v91-exec.test.mjs',
    'node --version',
    'npx tsc',
    'npx tsc --noEmit',
    'pytest',
    'pytest -q tests',
    'python3 -m pytest',
    'git status',
    'git diff --stat',
    'git log --oneline -5',
    'ls -la',
    'wc -l a.txt',
    'head -5 a.txt',
    'tail -5 a.txt',
    'cat a.txt',
    'shasum -a 256 a.txt',
    'sha256sum a.txt',
    'find . -name "*.md"',
  ]
  for (const cmd of allowed) assert.equal(commandAllowed(cmd), true, `应允许：${cmd}`)

  const denied = [
    'npm publish',
    'npm install',
    'npm run deploy',
    'node -e "1"',
    'node script.js',
    'npx tsx script.ts',
    'python3 script.py',
    'pytest; rm -rf /',
    'git push',
    'git commit -m x',
    'rm -rf /',
    'curl http://example.com',
    'bash -c ls',
  ]
  for (const cmd of denied) assert.equal(commandAllowed(cmd), false, `应拒绝：${cmd}`)
})

test('真实执行：退出码来自磁盘事实，白名单外不执行，坏工作目录不执行', () => {
  writeFileSync(join(cwd, 'proof.txt'), 'proof\n')
  const good = runCommand('cat proof.txt', cwd, 20_000)
  assert.equal(good?.exit, 0)
  assert.equal(good?.source, 'executed')
  assert.match(String(good?.output), /proof/)

  const missing = runCommand('cat no-such-file.txt', cwd, 20_000)
  assert.equal(missing?.exit, 1, '真实命令失败必须给真实非 0 退出码')

  assert.equal(runCommand('rm -rf /tmp/whatever', cwd, 20_000), null)
  assert.equal(runCommand('cat proof.txt', join(cwd, 'no-such-dir'), 20_000), null)
  assert.equal(runCommand('cat proof.txt', cwd, 20_000, AbortSignal.abort()), null)
})

test('真实执行：超时按 124 收口，不会无限挂住', () => {
  const proof = runCommand('node --test', cwd, 25)
  assert.ok(proof, 'node --test 应在安全允许清单内')
  assert.equal(proof.exit, 124, `超时应记 124，实际 ${proof.exit}`)
})

// ——————————————————————— 机器核验 ———————————————————————

test('机器核验：产物缺失/空文件/字节不符/指纹不符/指纹格式错都要拦', () => {
  const file = join(cwd, 'artifact.md')
  writeFileSync(file, 'hello world\n')
  const digest = createHash('sha256').update('hello world\n').digest('hex')

  const good = verifyReport(
    subtask(),
    { report: report({ artifacts: [{ kind: 'file', ref: file, bytes: 12, sha256: digest }] }), evidenceOk: true },
    { cwd, runCommands: false },
  )
  assert.equal(good.passed, true, good.gaps.join('；'))

  const missing = verifyReport(
    subtask(),
    { report: report({ artifacts: [{ kind: 'file', ref: join(cwd, 'nope.md'), bytes: null, sha256: null }] }), evidenceOk: true },
    { cwd, runCommands: false },
  )
  assert.equal(missing.passed, false)
  assert.match(missing.gaps.join(' '), /不存在/)

  const emptyFile = join(cwd, 'empty.md')
  writeFileSync(emptyFile, '')
  const empty = verifyReport(
    subtask(),
    { report: report({ artifacts: [{ kind: 'file', ref: emptyFile, bytes: null, sha256: null }] }), evidenceOk: true },
    { cwd, runCommands: false },
  )
  assert.match(empty.gaps.join(' '), /空文件/)

  const wrongBytes = verifyReport(
    subtask(),
    { report: report({ artifacts: [{ kind: 'file', ref: file, bytes: 999, sha256: null }] }), evidenceOk: true },
    { cwd, runCommands: false },
  )
  assert.match(wrongBytes.gaps.join(' '), /大小不符/)

  const wrongHash = verifyReport(
    subtask(),
    { report: report({ artifacts: [{ kind: 'file', ref: file, bytes: null, sha256: '0'.repeat(64) }] }), evidenceOk: true },
    { cwd, runCommands: false },
  )
  assert.match(wrongHash.gaps.join(' '), /指纹不一致/)

  const badHashFormat = verifyReport(
    subtask(),
    { report: report({ artifacts: [{ kind: 'file', ref: file, bytes: null, sha256: '待补' }] }), evidenceOk: true },
    { cwd, runCommands: false },
  )
  assert.match(badHashFormat.gaps.join(' '), /指纹格式/)
})

test('机器核验：主产物缺失/空文件要拦，目录产物与路径注释存在即通过', () => {
  const missingDeliverable = verifyReport(
    subtask({ deliverable: 'no-such-out.md' }),
    { report: report(), evidenceOk: true },
    { cwd, runCommands: false },
  )
  assert.equal(missingDeliverable.passed, false)
  assert.match(missingDeliverable.gaps.join(' '), /主产物不存在/)

  writeFileSync(join(cwd, 'empty-out.md'), '')
  const emptyDeliverable = verifyReport(
    subtask({ deliverable: 'empty-out.md' }),
    { report: report(), evidenceOk: true },
    { cwd, runCommands: false },
  )
  assert.match(emptyDeliverable.gaps.join(' '), /主产物是空文件/)

  const dir = join(cwd, 'report-dir')
  mkdirSync(dir, { recursive: true })
  const annotated = `${dir}（工作区根目录的口径说明目录，cmp 一致）`
  assert.equal(cleanPathRef(annotated), dir)
  const dirDeliverable = verifyReport(
    subtask({ deliverable: dir, kind: 'data' }),
    { report: report({ artifacts: [{ kind: 'file', ref: annotated, bytes: null, sha256: null }] }), evidenceOk: true },
    { cwd, runCommands: false },
  )
  assert.equal(dirDeliverable.passed, true, dirDeliverable.gaps.join('；'))
})

test('机器核验：证据不合规、partial、验收未过、pass 无证据都算失败', () => {
  const badEvidence = verifyReport(subtask(), { report: report(), evidenceOk: false }, { cwd, runCommands: false })
  assert.equal(badEvidence.passed, false)
  assert.equal(badEvidence.evidenceOk, false)
  assert.match(badEvidence.gaps.join(' '), /证据块不合规/)

  const partial = verifyReport(subtask(), { report: report({ status: 'partial' }), evidenceOk: true }, { cwd, runCommands: false })
  assert.equal(partial.passed, false)
  assert.match(partial.gaps.join(' '), /partial/)

  const unverified = verifyReport(
    subtask(),
    {
      report: report({ acceptance: [{ id: 'A1', criterion: '文件存在且非空', result: 'unverified', evidence: '未验证' }] }),
      evidenceOk: true,
    },
    { cwd, runCommands: false },
  )
  assert.match(unverified.gaps.join(' '), /A1/)

  const passWithoutEvidence = verifyReport(
    subtask(),
    { report: report({ acceptance: [{ id: 'A1', criterion: '文件存在且非空', result: 'pass', evidence: '   ' }] }), evidenceOk: true },
    { cwd, runCommands: false },
  )
  assert.match(passWithoutEvidence.gaps.join(' '), /没有给出证据/)
})

test('机器核验：代码类必须有命令；命令真实执行覆盖自报退出码', () => {
  const codeTask = subtask({ kind: 'code', deliverable: '代码改动' })
  const noCommand = verifyReport(codeTask, { report: report(), evidenceOk: true }, { cwd, runCommands: false })
  assert.equal(noCommand.passed, false)
  assert.match(noCommand.gaps.join(' '), /没有给出任何命令/)

  writeFileSync(join(cwd, 'run-ok.txt'), 'ok\n')
  const claimed = report({
    commands: [
      { cmd: 'cat run-ok.txt', exit: 9, source: 'self' },
      { cmd: 'cat run-missing.txt', exit: 0, source: 'self' },
      { cmd: 'rm -rf /tmp/wp-danger', exit: 0, source: 'self' },
    ],
  })
  const executed = verifyReport(codeTask, { report: claimed, evidenceOk: true }, { cwd })
  assert.equal(executed.passed, false)
  assert.equal(claimed.commands[0].source, 'executed', '白名单内必须真跑')
  assert.equal(claimed.commands[0].exit, 0, '真实退出码必须覆盖自报的 9')
  assert.equal(claimed.commands[1].exit, 1)
  assert.equal(claimed.commands[2].source, 'self', '危险命令不执行，如实标自报')
  assert.match(executed.gaps.join(' '), /run-missing\.txt/)
  assert.ok(!executed.gaps.join(' ').includes('wp-danger'), '危险命令不应被真跑，也不应据此判失败')
})

test('机器核验：只读任务按 mtime 判断是否被改写（未改写通过，改写拦截）', () => {
  const file = join(cwd, 'readonly-notes.txt')
  writeFileSync(file, 'notes\n')
  const old = new Date(Date.now() - 3_600_000)
  utimesSync(file, old, old)
  const item = subtask({ readOnly: true, kind: 'analysis', deliverable: '结论' })
  const withArtifact = { artifacts: [{ kind: 'file', ref: file, bytes: null, sha256: null }] }

  const untouched = verifyReport(item, { report: report(withArtifact), evidenceOk: true }, { cwd, runCommands: false, startedAt: Date.now() })
  assert.equal(untouched.passed, true, untouched.gaps.join('；'))

  const now = new Date()
  utimesSync(file, now, now)
  const touched = verifyReport(
    item,
    { report: report(withArtifact), evidenceOk: true },
    { cwd, runCommands: false, startedAt: Date.now() - 5_000 },
  )
  assert.equal(touched.passed, false)
  assert.match(touched.gaps.join(' '), /只读任务改写/)
})

// ——————————————————————— 证据容错与防伪 ———————————————————————

test('证据解析容错：路径注释、目录产物、多行命令都能核验通过', () => {
  const dir = join(cwd, 'calendar-dir')
  mkdirSync(dir, { recursive: true })
  const block = [
    '<<<WP-EVIDENCE nonce=NONCE1>>>',
    'status: done',
    'summary: 交易日历已生成',
    'acceptance:',
    'A1: pass | 2026-12-11 至 12-31 共 15 个交易日',
    'artifacts:',
    `- path: ${dir}（口径说明目录，暂不打包） | bytes:  | sha256: `,
    'commands:',
    '- cmd: node --test',
    '  exit: 0',
    '  output: 12 tests pass',
    '<<<END-WP-EVIDENCE>>>',
  ].join('\n')
  const item = subtask({ kind: 'data', deliverable: '交付物' })
  const parsed = parseEvidence(block, { nonce: 'NONCE1', subtask: item })
  assert.equal(parsed.ok, true, parsed.error)
  assert.equal(parsed.report.commands.length, 1)
  assert.equal(parsed.report.commands[0].cmd, 'node --test')
  assert.equal(parsed.report.commands[0].exit, 0)
  assert.match(String(parsed.report.commands[0].output), /tests pass/)

  const outcome = verifyReport(item, { report: parsed.report, evidenceOk: true }, { cwd, runCommands: false })
  assert.equal(outcome.passed, true, outcome.gaps.join('；'))
})

test('证据防伪：暗号不符、空话证据、抄模板一律不合规', () => {
  const item = subtask()
  const wrongNonce = parseEvidence(toEvidenceBlock(report(), item.nonce), { nonce: 'OTHER', subtask: item })
  assert.equal(wrongNonce.ok, false)
  assert.match(wrongNonce.error, /暗号/)

  const emptyTalk = parseEvidence(
    '<<<WP-EVIDENCE nonce=NONCE1>>>\nstatus: done\nsummary: 做完了\nacceptance:\nA1: pass | 已核对\n<<<END-WP-EVIDENCE>>>',
    { nonce: 'NONCE1', subtask: item },
  )
  assert.equal(emptyTalk.ok, false)
  assert.match(emptyTalk.error, /空话/)

  const echo = parseEvidence(
    '<<<WP-EVIDENCE nonce=NONCE1>>>\nstatus: done\nsummary: 做完了\nacceptance:\nA1: pass | 任务书给你的暗号原样带回\n<<<END-WP-EVIDENCE>>>',
    { nonce: 'NONCE1', subtask: item },
  )
  assert.equal(echo.ok, false)
})

// ——————————————————————— 独立评审 ———————————————————————

test('独立评审：只喂机器事实，绝不喂子代理自夸', () => {
  const prompt = buildJudgePrompt({
    task: '把交易日历整理成 CSV',
    subtask: subtask(),
    report: report({ summary: '我做得非常完美，全部通过，无可挑剔' }),
    verify: {
      passed: true,
      checks: [{ id: 'A1', criterion: '文件存在且非空', result: 'pass', evidence: 'out.md 共 12 字节' }],
      gaps: [],
      evidenceOk: true,
    },
  })
  assert.match(prompt, /机器核验事实/)
  assert.match(prompt, /out\.md 共 12 字节/)
  assert.match(prompt, /逐条核验/)
  assert.match(prompt, /真跑|自报/)
  assert.ok(!prompt.includes('我做得非常完美'), '自夸不能进入评审输入')
  assert.ok(!prompt.includes('无可挑剔'))
  assert.match(JUDGE_INSTRUCTION, /JSON/)
})

test('独立评审：解析失败=不通过；机器核验没过不能翻案；调用失败如实返回失败', async () => {
  assert.equal(parseJudgePayload('我不会输出 JSON'), null)
  assert.equal(parseJudgePayload('{"pass":"yes"}'), null)
  assert.equal(parseJudgePayload('{"pass":true,"score":88,"gaps":[],"reason":"证据充分"}')?.passed, true)

  const judgeInput = {
    task: 't',
    subtask: subtask(),
    report: report(),
    verify: { passed: true, checks: [], gaps: [], evidenceOk: true },
  }
  const garbage = await judgeReport(async () => ok('随便说说，没有 JSON'), judgeInput)
  assert.equal(garbage.ok, true)
  assert.equal(garbage.value.passed, false, '解析失败必须按不通过处理')

  const override = await judgeReport(
    async () => ok('{"pass":true,"score":99,"gaps":[],"reason":"我觉得可以"}'),
    {
      ...judgeInput,
      verify: {
        passed: false,
        checks: [{ id: 'A1', criterion: '文件存在且非空', result: 'fail', evidence: '文件不存在' }],
        gaps: ['产物不存在'],
        evidenceOk: true,
      },
    },
  )
  assert.equal(override.ok, true)
  assert.equal(override.value.passed, false, '机器核验没过时评审不能判通过')

  const unavailable = await judgeReport(async () => fail(failure('MODEL_UNAVAILABLE', '评审模型不可用')), judgeInput)
  assert.equal(unavailable.ok, false)
  assert.equal(unavailable.error.code, 'MODEL_UNAVAILABLE')
})

// ——————————————————————— 返修决策 ———————————————————————

test('返修决策：有缺口 + 未超上限 + 付得起才返修，任务书只带缺口', () => {
  const verify = { passed: false, checks: [], gaps: ['A1 没有通过', 'A1 没有通过', '产物指纹不一致'], evidenceOk: true }
  const yes = decideRepair({ repairs: 0, maxRepairs: 1, budgetOk: true, verify, judge: null })
  assert.equal(yes.repair, true)
  assert.deepEqual(yes.gaps, ['A1 没有通过', '产物指纹不一致'], '缺口去重后只带具体缺口')

  assert.equal(decideRepair({ repairs: 1, maxRepairs: 1, budgetOk: true, verify, judge: null }).repair, false, '达到上限不返修')
  assert.equal(decideRepair({ repairs: 0, maxRepairs: 1, budgetOk: false, verify, judge: null }).repair, false, '付不起不返修')
  assert.equal(
    decideRepair({ repairs: 0, maxRepairs: 1, budgetOk: true, verify: { passed: true, checks: [], gaps: [], evidenceOk: true }, judge: null }).repair,
    false,
    '没有缺口不返修',
  )

  const brief = buildRepairBrief('原任务书', ['A1 没有通过'])
  assert.match(brief, /上一轮没通过的原因/)
  assert.match(brief, /A1 没有通过/)
  assert.match(brief, /不要重做已经通过的部分/)
  assert.match(brief, /暗号/)
  assert.equal(buildRepairBrief('原任务书', []), '原任务书')
})

// ——————————————————————— 子代理执行器 ———————————————————————

function fakeSubagentCtx(service) {
  return { get: (key) => (key === 'subagents' ? service : undefined) }
}

test('子代理：只认 completed；aborted 判取消；派活前已取消不派活；契约参数正确', async () => {
  let started = 0
  let disposed = 0
  let seen = null
  const executor = createSubagentExecutor({
    ctx: fakeSubagentCtx({
      startActivation: async (request) => {
        started += 1
        seen = request
        return {
          childId: 'c1',
          result: Promise.resolve({ output: [{ type: 'text', text: '交卷内容' }], stopReason: 'completed' }),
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

  const run = await executor.run({ subtask: subtask(), brief: '任务书正文', attempt: 1 })
  assert.equal(run.ok, true, run.ok ? '' : run.error.message)
  assert.equal(run.value.text, '交卷内容')
  assert.equal(run.value.stopReason, 'completed')
  assert.equal(disposed, 1, '必须 await dispose 再返回')
  assert.equal(seen.provider, 'spawn')
  assert.equal(seen.delivery, 'caller')
  assert.ok(Array.isArray(seen.prompt) && seen.prompt[0].type === 'text' && seen.prompt[0].text === '任务书正文')
  assert.equal(seen.cwd, cwd)
  assert.ok(seen.signal instanceof AbortSignal)

  const abortedChild = createSubagentExecutor({
    ctx: fakeSubagentCtx({
      startActivation: async () => ({
        childId: 'c2',
        result: Promise.resolve({ output: [], stopReason: 'aborted' }),
        dispose: async () => {},
      }),
      interrupt: () => {},
    }),
    parent: { id: 'a1' },
    cwd,
  })
  const abortedRun = await abortedChild.run({ subtask: subtask(), brief: 'b', attempt: 1 })
  assert.equal(abortedRun.ok, false)
  assert.equal(abortedRun.error.code, 'CANCELLED')

  started = 0
  const controller = new AbortController()
  controller.abort(new Error('CANCELLED_BEFORE_START'))
  const preCancelled = await executor.run({ subtask: subtask(), brief: 'b', attempt: 1, signal: controller.signal })
  assert.equal(preCancelled.ok, false)
  assert.equal(preCancelled.error.code, 'CANCELLED')
  assert.equal(started, 0, '已 abort 的 signal 必须在派活前就被拦住')
})

test('子代理：超时必须真的 interrupt 并 await dispose；没有 subagents 服务要明确失败', async () => {
  let interrupted = 0
  let disposed = 0
  const slow = createSubagentExecutor({
    ctx: fakeSubagentCtx({
      startActivation: async () => ({
        childId: 'c9',
        result: new Promise(() => {}),
        dispose: async () => {
          disposed += 1
        },
      }),
      interrupt: () => {
        interrupted += 1
      },
    }),
    parent: { id: 'a1' },
    cwd,
    timeoutMs: 1_200,
  })
  const startedAt = Date.now()
  const run = await slow.run({ subtask: subtask(), brief: 'b', attempt: 1 })
  assert.equal(run.ok, false)
  assert.equal(run.error.code, 'SUBTASK_TIMEOUT')
  assert.equal(interrupted, 1, '超时必须真的中断子代理')
  assert.equal(disposed, 1, '超时后必须等待 dispose 完成')
  assert.ok(Date.now() - startedAt < 6_000)

  const noService = createSubagentExecutor({ ctx: { get: () => undefined }, parent: { id: 'a1' }, cwd })
  const noServiceRun = await noService.run({ subtask: subtask(), brief: 'b', attempt: 1 })
  assert.equal(noServiceRun.ok, false)
  assert.equal(noServiceRun.error.code, 'MODEL_UNAVAILABLE')
})

test('子代理：startActivation 迟迟不返回也会超时收口，不会无限挂住', async () => {
  const hanging = createSubagentExecutor({
    ctx: fakeSubagentCtx({ startActivation: () => new Promise(() => {}), interrupt: () => {} }),
    parent: { id: 'a1' },
    cwd,
    timeoutMs: 1_000,
  })
  const startedAt = Date.now()
  const run = await hanging.run({ subtask: subtask(), brief: 'b', attempt: 1 })
  assert.equal(run.ok, false)
  assert.equal(run.error.code, 'SUBTASK_TIMEOUT')
  assert.ok(Date.now() - startedAt < 5_000)
})

test('子代理：启动超时后迟到的子代理也会被中断并释放（不留在后台烧钱）', async () => {
  let interrupted = 0
  let disposed = 0
  const late = createSubagentExecutor({
    ctx: fakeSubagentCtx({
      startActivation: () =>
        new Promise((resolve) => {
          setTimeout(() => {
            resolve({
              childId: 'late-1',
              result: new Promise(() => {}),
              dispose: async () => {
                disposed += 1
              },
            })
          }, 1_400)
        }),
      interrupt: () => {
        interrupted += 1
      },
    }),
    parent: { id: 'a1' },
    cwd,
    timeoutMs: 1_000,
  })
  const run = await late.run({ subtask: subtask(), brief: 'b', attempt: 1 })
  assert.equal(run.ok, false)
  assert.equal(run.error.code, 'SUBTASK_TIMEOUT')
  await new Promise((resolve) => setTimeout(resolve, 700))
  assert.equal(interrupted, 1, '迟到的子代理必须被中断')
  assert.equal(disposed, 1, '迟到的子代理必须被释放')
})

// ——————————————————————— 调度核心 ———————————————————————

function makePlan(count, overrides = {}) {
  const subtasks = Array.from({ length: count }, (_, index) =>
    subtask({
      id: `T${index + 1}`,
      title: `任务${index + 1}`,
      goal: `完成第 ${index + 1} 步`,
      nonce: `NONCE${index + 1}`,
      dependsOn: index === 0 ? [] : [`T${index}`],
      ...(overrides.subtask?.(index) ?? {}),
    }),
  )
  const plan = createPlan({
    task: '测试任务：把文件写出来并核对',
    intent: '测试任务',
    subtasks,
    triage: { kind: 'complex', confidence: 1, reason: 'test', source: 'rule' },
    sessionId: 's1',
    cwd,
    fingerprint: `fp-${count}-${Math.random()}`,
    budget: overrides.budget ?? {},
  })
  const moved = setPlanState(plan, 'ready')
  assert.equal(moved.ok, true, moved.ok ? '' : moved.error.message)
  return plan
}

function evidenceFor(item, overrides = {}) {
  const value = report({
    acceptance: item.acceptance.map((criterion) => ({
      id: criterion.id,
      criterion: criterion.text,
      result: 'pass',
      evidence: `${item.id} 已完成：out.md 共 12 字节，首行 hello world`,
    })),
    ...overrides,
  })
  return toEvidenceBlock(value, item.nonce)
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
    concurrency: 1,
    maxRepairs: 1,
    buildBrief: (item, gaps) => `brief:${item.id}:gaps=${gaps.length}`,
    ...overrides,
  }
}

test('调度：两个子任务按依赖跑完 → done，终检通过，用量入账', async () => {
  const plan = makePlan(2)
  const outcome = await runPlan(plan, schedulerDeps(plan, { concurrency: 2 }))
  assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.error.message)
  assert.equal(outcome.value.state, 'done')
  assert.equal(outcome.value.done, 2)
  assert.deepEqual(outcome.value.blocked, [])
  assert.deepEqual(outcome.value.waiting, [])
  assert.equal(plan.records.T1.state, 'done')
  assert.equal(plan.records.T2.state, 'done')
  assert.equal(finalizePlan(plan).ok, true)
  assert.ok(plan.usage.estimatedTokens > 0, '子代理估算用量必须入账')
})

test('调度：评审第一次不通过 → 真的返修一次后通过', async () => {
  const plan = makePlan(1)
  let judgeCalls = 0
  let executions = 0
  const outcome = await runPlan(
    plan,
    schedulerDeps(plan, {
      executor: fakeExecutor(async ({ subtask: item }) => {
        executions += 1
        return ok({ text: evidenceFor(item), stopReason: 'completed', childId: 'c1', estimatedTokens: 10 })
      }),
      judge: async () => {
        judgeCalls += 1
        return judgeCalls === 1
          ? ok({ passed: false, score: 40, gaps: ['结论与证据不一致'], reason: '不通过' })
          : ok({ passed: true, score: 90, gaps: [], reason: '通过' })
      },
    }),
  )
  assert.equal(outcome.value.state, 'done')
  assert.equal(executions, 2, '必须真的重跑一次子代理做返修')
  assert.equal(plan.records.T1.repairs, 1)
  assert.equal(judgeCalls, 2)
  assert.equal(plan.records.T1.state, 'done')
})

test('调度：返修后仍不通过 → blocked；下游只 waiting，不连坐成 blocked', async () => {
  const plan = makePlan(2)
  let executions = 0
  const outcome = await runPlan(
    plan,
    schedulerDeps(plan, {
      concurrency: 1,
      executor: fakeExecutor(async ({ subtask: item }) => {
        executions += 1
        const text = item.id === 'T1' ? '我做完了，但没有任何证据块' : evidenceFor(item)
        return ok({ text, stopReason: 'completed', childId: 'c1', estimatedTokens: 10 })
      }),
    }),
  )
  assert.equal(outcome.ok, true)
  assert.equal(outcome.value.state, 'blocked')
  assert.equal(plan.records.T1.state, 'blocked')
  assert.equal(plan.records.T1.repairs, 1, '必须真的返修过一次')
  assert.equal(plan.records.T2.state, 'waiting', '依赖失败上游的下游只能是 waiting')
  assert.deepEqual(outcome.value.waiting, ['T2'])
  assert.deepEqual(outcome.value.blocked, ['T1'])
  assert.equal(plan.records.T2.verify, null, 'T2 没有被派活，不能有核验结论')
  assert.equal(executions, 2, '只执行 T1 的两次尝试（初次 + 返修）')
  assert.equal(finalizePlan(plan).ok, false)
})

test('调度：上游失败后下游 waiting，恢复后上游补齐 → 全计划 done', async () => {
  let failUpstream = true
  const plan = makePlan(2)
  const handler = async ({ subtask: item }) => {
    if (item.id === 'T1' && failUpstream) {
      return fail(failure('SUBTASK_FAILED', '模拟上游失败', { retryable: false }))
    }
    return ok({ text: evidenceFor(item), stopReason: 'completed', childId: 'c1', estimatedTokens: 10 })
  }

  const firstRun = await runPlan(plan, schedulerDeps(plan, { maxRepairs: 0, executor: fakeExecutor(handler) }))
  assert.equal(firstRun.value.state, 'blocked')
  assert.equal(plan.records.T1.state, 'blocked')
  assert.equal(plan.records.T2.state, 'waiting')

  failUpstream = false
  const secondRun = await runPlan(plan, schedulerDeps(plan, { maxRepairs: 0, executor: fakeExecutor(handler) }))
  assert.equal(secondRun.value.state, 'done')
  assert.equal(plan.records.T1.state, 'done')
  assert.equal(plan.records.T2.state, 'done')
  assert.equal(finalizePlan(plan).ok, true)
})

test('调度：取消 → 在途 skipped、计划 paused，skipped 绝不算完成', async () => {
  const plan = makePlan(2)
  const controller = new AbortController()
  const outcome = await runPlan(
    plan,
    schedulerDeps(plan, {
      executor: fakeExecutor(async () => {
        controller.abort(new Error('HELD_BY_USER'))
        return ok({ text: '取消了也不交卷', stopReason: 'completed', childId: 'c1', estimatedTokens: 5 })
      }),
    }),
    { signal: controller.signal },
  )
  assert.equal(outcome.ok, true)
  assert.equal(outcome.value.state, 'paused')
  assert.equal(plan.records.T1.state, 'skipped')
  assert.notEqual(plan.records.T1.state, 'done')
  assert.equal(plan.records.T1.verify, null, '取消后的交卷不得进入核验/完成')
  assert.equal(finalizePlan(plan).ok, false)
  assert.equal(outcome.value.done, 0)
})

test('调度：派活前已取消 → 一个子任务都不派、计划 paused', async () => {
  const plan = makePlan(1)
  const controller = new AbortController()
  controller.abort(new Error('CANCELLED_BEFORE_START'))
  let calls = 0
  const outcome = await runPlan(
    plan,
    schedulerDeps(plan, {
      executor: fakeExecutor(async ({ subtask: item }) => {
        calls += 1
        return ok({ text: evidenceFor(item), stopReason: 'completed', childId: 'c1', estimatedTokens: 5 })
      }),
    }),
    { signal: controller.signal },
  )
  assert.equal(calls, 0)
  assert.equal(outcome.value.state, 'paused')
  assert.equal(plan.records.T1.state, 'ready', '没派活就不该改状态（保持 ready 等用户继续）')
  assert.equal(plan.records.T1.attempts, 0)
  assert.equal(plan.records.T1.verify, null)
})

test('调度：预算不足 → paused 且一个子任务都不派', async () => {
  const plan = makePlan(1, { budget: { maxTokens: 1_000, reserveTokens: 400 } })
  let calls = 0
  const outcome = await runPlan(
    plan,
    schedulerDeps(plan, {
      executor: fakeExecutor(async ({ subtask: item }) => {
        calls += 1
        return ok({ text: evidenceFor(item), stopReason: 'completed', childId: 'c1', estimatedTokens: 5 })
      }),
    }),
  )
  assert.equal(calls, 0)
  assert.equal(outcome.value.state, 'paused')
  assert.match(plan.notes.join(' '), /预算/)
})

test('调度：旧证据重放通过 → 直接 done，不重跑子代理', async () => {
  const plan = makePlan(2)
  const first = plan.subtasks[0]
  const second = plan.subtasks[1]
  setSubtaskState(plan, first.id, 'blocked', {
    finishedAt: Date.now(),
    evidenceText: evidenceFor(first),
    failure: failure('VERIFY_FAILED', '旧解析器误杀'),
  })
  setSubtaskState(plan, second.id, 'blocked', { finishedAt: Date.now() })

  let executions = 0
  const outcome = await runPlan(
    plan,
    schedulerDeps(plan, {
      maxRepairs: 0,
      executor: fakeExecutor(async ({ subtask: item }) => {
        executions += 1
        return ok({ text: evidenceFor(item), stopReason: 'completed', childId: 'c1', estimatedTokens: 5 })
      }),
    }),
  )
  assert.equal(outcome.value.state, 'done')
  assert.equal(plan.records[first.id].state, 'done')
  assert.equal(executions, 1, '有旧证据的那个不许重跑，只跑没有证据的那个')
  assert.match(plan.notes.join(' '), /旧证据重放/)
})

test('调度：skipped 的旧证据不算完成（取消过就必须真的重跑）', async () => {
  const plan = makePlan(1)
  const item = plan.subtasks[0]
  setSubtaskState(plan, item.id, 'skipped', { finishedAt: Date.now(), evidenceText: evidenceFor(item) })
  let executions = 0
  const outcome = await runPlan(
    plan,
    schedulerDeps(plan, {
      executor: fakeExecutor(async ({ subtask: current }) => {
        executions += 1
        return ok({ text: evidenceFor(current), stopReason: 'completed', childId: 'c1', estimatedTokens: 5 })
      }),
    }),
  )
  assert.equal(executions, 1, 'skipped 不能靠旧证据直接算 done')
  assert.equal(outcome.value.state, 'done')
  assert.equal(plan.records[item.id].state, 'done')
})

test('调度：评审调用失败 → blocked（绝不冒充通过）', async () => {
  const plan = makePlan(1)
  const outcome = await runPlan(
    plan,
    schedulerDeps(plan, {
      judge: async () => fail(failure('MODEL_UNAVAILABLE', '评审模型不可用')),
    }),
  )
  assert.equal(outcome.value.state, 'blocked')
  assert.equal(plan.records.T1.state, 'blocked')
  assert.equal(plan.records.T1.judge, null)
  assert.match(String(plan.records.T1.failure?.message ?? ''), /评审/)
})

test('调度：评审不通过且不允许返修 → blocked，返修次数保持 0', async () => {
  const plan = makePlan(1)
  const outcome = await runPlan(
    plan,
    schedulerDeps(plan, {
      maxRepairs: 0,
      judge: async () => ok({ passed: false, score: 20, gaps: ['结论与证据不一致'], reason: '不通过' }),
    }),
  )
  assert.equal(outcome.value.state, 'blocked')
  assert.equal(plan.records.T1.state, 'blocked')
  assert.equal(plan.records.T1.repairs, 0)
  assert.match(String(plan.records.T1.failure?.message ?? ''), /评审/)
})

test('调度：只读任务的 startedAt 真的传进核验（本次改写的文件判违规）', async () => {
  const target = join(cwd, 'readonly-target.txt')
  writeFileSync(target, 'notes\n')
  const plan = makePlan(1, { subtask: () => ({ readOnly: true, kind: 'analysis', deliverable: '结论' }) })
  const outcome = await runPlan(
    plan,
    schedulerDeps(plan, {
      maxRepairs: 0,
      executor: fakeExecutor(async ({ subtask: item }) => {
        // 模拟"只读任务偷偷写文件"：mtime 明显晚于本次尝试的 startedAt
        const future = new Date(Date.now() + 120_000)
        utimesSync(target, future, future)
        return ok({
          text: evidenceFor(item, { artifacts: [{ kind: 'file', ref: target, bytes: null, sha256: null }] }),
          stopReason: 'completed',
          childId: 'c1',
          estimatedTokens: 5,
        })
      }),
    }),
  )
  assert.equal(outcome.value.state, 'blocked')
  assert.match(plan.records.T1.verify.gaps.join(' '), /只读任务改写/)
})

test('调度：草稿/待确认计划不开跑，已取消计划直接拒绝', async () => {
  const draft = makePlan(1)
  draft.state = 'draft'
  const draftRun = await runPlan(draft, schedulerDeps(draft))
  assert.equal(draftRun.ok, false)
  assert.equal(draftRun.error.code, 'PLAN_NOT_READY')

  const awaiting = makePlan(1)
  awaiting.state = 'awaiting-confirm'
  const awaitingRun = await runPlan(awaiting, schedulerDeps(awaiting))
  assert.equal(awaitingRun.ok, false)
  assert.equal(awaitingRun.error.code, 'PLAN_NOT_READY')

  const cancelled = makePlan(1)
  cancelled.state = 'cancelled'
  const cancelledRun = await runPlan(cancelled, schedulerDeps(cancelled))
  assert.equal(cancelledRun.ok, false)
  assert.equal(cancelledRun.error.code, 'PLAN_STATE_INVALID')
})

test('调度：写盘异常/任务书拼装异常都不打崩调度，降级写进备注', async () => {
  const plan = makePlan(1)
  const outcome = await runPlan(
    plan,
    schedulerDeps(plan, {
      persist: () => {
        throw new Error('disk full')
      },
    }),
  )
  assert.equal(outcome.ok, true)
  assert.equal(outcome.value.state, 'done')
  assert.match(plan.notes.join(' '), /保存计划失败/)

  const plan2 = makePlan(1)
  const outcome2 = await runPlan(
    plan2,
    schedulerDeps(plan2, {
      buildBrief: () => {
        throw new Error('brief bug')
      },
    }),
  )
  assert.equal(outcome2.ok, true)
  assert.equal(outcome2.value.state, 'done')
  assert.match(plan2.notes.join(' '), /任务书拼装异常|保存计划失败/)
})

test('终检：skipped 不算完成，done 但缺核验/评审记录也不算完成', () => {
  const skipped = makePlan(1)
  setSubtaskState(skipped, 'T1', 'skipped')
  const skippedFinal = finalizePlan(skipped)
  assert.equal(skippedFinal.ok, false)
  assert.match(skippedFinal.reasons.join(' '), /skipped/)

  const doneWithoutProof = makePlan(1)
  setSubtaskState(doneWithoutProof, 'T1', 'blocked')
  setSubtaskState(doneWithoutProof, 'T1', 'done')
  const doneFinal = finalizePlan(doneWithoutProof)
  assert.equal(doneFinal.ok, false)
  assert.match(doneFinal.reasons.join(' '), /核验记录|评审记录/)
})

test('探测命令非 0 退出是合法证据：非代码任务不再被误判失败（真机缺陷回归）', () => {
  const item = subtask({ kind: 'doc' })
  const outcome = verifyReport(
    item,
    {
      report: report({
        commands: [
          { cmd: 'test -e workplan9-rw2/NO_SUCH_FILE.md', exit: 1, source: 'self' },
          { cmd: 'grep -n NO_SUCH workplan9-rw2/README.md', exit: 1, source: 'self' },
        ],
      }),
      evidenceOk: true,
    },
    { cwd, runCommands: false },
  )
  assert.equal(outcome.passed, true, JSON.stringify(outcome.gaps))
  assert.equal(outcome.gaps.length, 0)
})

test('产物占位词（none/无）不算产物，不再报"产物不存在：none"', () => {
  const parsed = parseEvidence(
    [
      '<<<WP-EVIDENCE nonce=NONCE1>>>',
      'status: done',
      'summary: 没有产物',
      'acceptance:',
      'A1: pass | 读到了目录清单',
      'artifacts:',
      '- path: none',
      '- path: 无',
      '<<<END-WP-EVIDENCE>>>',
    ].join('\n'),
    { nonce: 'NONCE1', subtask: subtask({ kind: 'doc', deliverable: '交付物' }) },
  )
  assert.equal(parsed.ok, true)
  assert.equal(parsed.report.artifacts.length, 0)
})

test('产物段里的说明/note 散文不是产物（真机缺陷回归）', () => {
  const item = subtask({ kind: 'doc', readOnly: true, deliverable: '交付物' })
  const parsed = parseEvidence(
    [
      '<<<WP-EVIDENCE nonce=NONCE1>>>',
      'status: done',
      'summary: 只读扫描完成，未创建任何文件',
      'acceptance:',
      'A1: pass | 读到了目录清单，共 2 个文件',
      'artifacts:',
      '- 说明：本任务受"不许创建/修改/删除任何文件"纪律约束',
      '- note: 只读纪律禁止创建任何文件',
      '<<<END-WP-EVIDENCE>>>',
    ].join('\n'),
    { nonce: 'NONCE1', subtask: item },
  )
  assert.equal(parsed.ok, true, parsed.error ?? '')
  assert.equal(parsed.report.artifacts.length, 0)
  const outcome = verifyReport(item, { report: parsed.report, evidenceOk: true }, { cwd, runCommands: false })
  assert.equal(outcome.passed, true, JSON.stringify(outcome.gaps))
})

test('只读任务：插件自身数据目录的 mtime 变化不算改写（真机缺陷回归）', () => {
  const storeDir = join(cwd, 'store-data')
  mkdirSync(storeDir, { recursive: true })
  const planFile = join(storeDir, 'plan.json')
  writeFileSync(planFile, '{}')
  const item = subtask({ kind: 'doc', readOnly: true, deliverable: '交付物' })
  const startedAt = Date.now() - 5_000
  const planArtifact = { kind: 'file', ref: planFile, bytes: 2, sha256: null }
  const ignored = verifyReport(
    item,
    { report: report({ artifacts: [planArtifact] }), evidenceOk: true },
    { cwd, runCommands: false, startedAt, ignorePaths: [storeDir] },
  )
  assert.equal(ignored.passed, true, JSON.stringify(ignored.gaps))

  const userFile = join(cwd, 'user-file.md')
  writeFileSync(userFile, 'x')
  const flagged = verifyReport(
    item,
    { report: report({ artifacts: [{ kind: 'file', ref: userFile, bytes: 1, sha256: null }] }), evidenceOk: true },
    { cwd, runCommands: false, startedAt, ignorePaths: [storeDir] },
  )
  assert.equal(flagged.passed, false)
  assert.match(flagged.gaps.join(' '), /只读任务改写了文件/)
})
