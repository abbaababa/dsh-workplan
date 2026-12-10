// 7.8.0 回归：证据链自愈
//
// 真实事故（2026-12-09 实盘一次完整计划跑崩）：
//   T1 用 curl 真实取了 6 份数据产物，全部合格；只因为把上一个计划遗留的
//   .wp-evidence/T1.md（更早的时间戳）列进了 artifacts，整行被判受阻，
//   T2/T3/T4 全部「依赖未完成」跟着卡死。主代理随后两次补位，都被
//   「补位验收未通过：产物文件核验失败」拒绝，且报错不说是哪一份、为什么，
//   而且被拒的那两次仍然改写了内部工具证据（失败操作留了副作用）。
//
// 本文件把这些路径逐一钉死：文件名校验、归档证据不致命、报错可操作、补位能自愈。

import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { OpenRouterCatalog } from '../src/catalog.js'
import { extractFileNames, verifyClaim } from '../src/claim-verify.js'
import { evaluateQuality } from '../src/quality.js'
import { createWorkplanRuntime } from '../src/runtime.js'
import { verifyArtifacts } from '../src/store.js'
import { capability, makeAgent, makeCtx, makeSession, populatedCatalog } from './v7-helper.mjs'

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'wp-7-8-0-'))
}

function staleFile(dir, rel, text = 'old archive') {
  const full = join(dir, rel)
  mkdirSync(join(full, '..'), { recursive: true })
  writeFileSync(full, text, 'utf8')
  const old = new Date(Date.now() - 6 * 60 * 60 * 1000)
  utimesSync(full, old, old)
  return full
}

test('claim-verify 7.8.0：全角括号包住文件名不再被误判成另一个文件', () => {
  // 旧正则把「（」当成匹配起点，解析出的名字变成「（fundamentals.json」，
  // 于是证据里写「（fundamentals.json）」时，明明交了的产物被判「没出现在产物里」。
  assert.deepEqual(extractFileNames('（见 data/fundamentals.json 中 PE 字段）'), ['fundamentals.json'])
  assert.deepEqual(extractFileNames('产物为「报告.html」，另附 kline_daily.csv。'), ['报告.html', 'kline_daily.csv'])
  const artifacts = [{ ref: 'data/fundamentals.json', valid: true }]
  const result = verifyClaim({
    evidence: '结论来自（fundamentals.json）的估值字段',
    tools: [],
    artifacts,
  })
  assert.equal(result.ok, true, result.reason)
})

test('claim-verify 7.8.0：一条证据点名的多个文件必须逐个核对', () => {
  // 旧实现用不带 /g 的 match，只取第一个文件名，后面的文件等于没核：
  // 证据里写「a.json 与 b.csv」，只要 a.json 合格就放行，b.csv 根本没查。
  const artifacts = [
    { ref: 'a.json', valid: true },
    { ref: 'b.csv', valid: false, reason: '文件不存在' },
  ]
  const result = verifyClaim({ evidence: '交付 a.json 与 b.csv 两份文件', tools: [], artifacts })
  assert.equal(result.ok, false, '第二份不合格就必须判失败')
  assert.match(result.reason, /b\.csv/)
  const okOne = verifyClaim({
    evidence: '交付 a.json 一份文件',
    tools: [],
    artifacts: [{ ref: 'a.json', valid: true }],
  })
  assert.equal(okOne.ok, true, okOne.reason)
})

test('store 7.8.0：归档证据（.wp-evidence）陈旧记为非致命，交付产物陈旧仍然致命', () => {
  const dir = tempDir()
  staleFile(dir, '.wp-evidence/T1.md')
  staleFile(dir, 'data/report.md')
  const rows = verifyArtifacts(
    ['.wp-evidence/T1.md', 'data/report.md'],
    dir,
    { notBefore: Date.now() - 60_000 },
  )
  const archive = rows.find((row) => row.ref === '.wp-evidence/T1.md')
  const deliverable = rows.find((row) => row.ref === 'data/report.md')
  assert.equal(archive.valid, false, '陈旧仍然要如实记为无效')
  assert.equal(archive.nonFatal, true, '归档证据陈旧不得把整行判死')
  assert.match(archive.reason, /早于子任务开始时间/)
  assert.equal(deliverable.valid, false)
  assert.equal(deliverable.nonFatal, undefined, '交付产物没有豁免')
})

test('quality 7.8.0：历史留痕里的无效产物不再卡死，当场提交的无效产物照样拦下并点名', () => {
  const dir = tempDir()
  const submitted = verifyArtifacts(['data/kline.csv'], dir, { notBefore: Date.now() - 60_000 })
  assert.equal(submitted[0].valid, false)
  const artifacts = [
    { ref: 'data/kline.csv', ...submitted[0] },
    { ref: '.wp-evidence/T1.md', valid: false, nonFatal: true, reason: '文件早于子任务开始时间，未被本次任务更新' },
  ]
  const base = {
    record: { plan: { cwd: dir, domain: 'deliverable' }, toolEvidence: [] },
    row: { subtaskId: 'T1' },
    subtask: { id: 'T1', acceptance: [{ criterion: '数据落盘' }] },
    parsed: {
      acceptance: [{ criterion: '数据落盘', result: 'pass', evidence: 'data/kline.csv 由取数脚本真实写出，退出码 0' }],
      artifacts: ['data/kline.csv'],
    },
    artifacts,
  }

  // 只判「本次提交」：归档证据非致命；当场提交的那份无效 → 必须点名 ref 与原因。
  const failed = evaluateQuality({ ...base, submittedArtifacts: [artifacts[0]] })
  assert.equal(failed.ok, false)
  const text = failed.reasons.join('；')
  assert.match(text, /data\/kline\.csv/, '报错必须点名是哪一份产物')
  assert.match(text, /早于子任务开始时间|文件不存在|文件为空/, '报错必须带上不通过的原因')
  assert.doesNotMatch(text, /T1\.md/, '归档证据不该出现在致命原因里')

  const passed = evaluateQuality({
    ...base,
    artifacts: [{ ref: 'data/kline.csv', valid: true }, artifacts[1]],
    submittedArtifacts: [{ ref: 'data/kline.csv', valid: true }],
  })
  assert.equal(passed.ok, true, passed.reasons.join('；'))
})

test('runtime 7.8.0：被旧归档证据卡死的行可以补位自愈，且失败补位不留副作用', async () => {
  const dir = tempDir()
  staleFile(dir, '.wp-evidence/T1.md')
  writeFileSync(join(dir, 'report.md'), '# 报告\n\n真实产物，补位时刚写出。\n', 'utf8')

  const session = makeSession()
  const agent = makeAgent(session)
  const ctx = makeCtx({ sessions: [session] })
  const catalog = populatedCatalog(OpenRouterCatalog, [capability('vendor/a:free')])
  const runtime = createWorkplanRuntime(ctx, { cwd: dir, autoDispatch: false, catalog, minRequestIntervalMs: 1 })
  ctx.toolResultObserver = (exec, result) => runtime.onToolResult(exec, result)

  await runtime.engine.createPlan(session, agent, '写一份 HTML 报告并把数据落盘', 0, { autoDispatch: false })
  const record = runtime.engine.record(session)
  record.plan.cwd = dir
  record.plan.domain = 'deliverable'
  record.hold = true
  const row = record.statuses[0]
  row.status = 'blocked'
  row.startedAt = Date.now() - 60_000
  row.artifacts = [{ ref: '.wp-evidence/T1.md', valid: false, reason: '文件早于子任务开始时间，未被本次任务更新' }]
  for (const other of record.statuses.slice(1)) other.status = 'blocked'

  const acceptance = [{ criterion: '报告已写盘', result: 'pass', evidence: 'report.md 已由补位真实写出并复核' }]

  // 第一次：交了一份不存在的文件 → 必须被拒并点名它，且不得改写任何记录（无副作用）。
  const before = JSON.stringify(record.toolEvidence ?? [])
  const rejected = runtime.update(session, agent, {
    subtaskId: row.subtaskId,
    status: 'done',
    acceptance,
    artifacts: [{ path: 'missing-report.md', description: '并不存在的文件' }],
  })
  assert.equal(rejected.ok, false)
  assert.equal(rejected.code, 'QUALITY_BLOCKED')
  assert.match(rejected.error, /产物文件核验失败：missing-report\.md（文件不存在）/, rejected.error)
  assert.match(rejected.hint, /本次失败没有改动任何记录/)
  assert.equal(JSON.stringify(record.toolEvidence ?? []), before, '被拒的补位不得改写工具证据')
  assert.equal(row.status, 'blocked', '被拒的补位不得改动行状态')

  // 第二次：交上真实产物 → 必须通过，并如实告知剔除了旧归档证据。
  const accepted = runtime.update(session, agent, {
    subtaskId: row.subtaskId,
    status: 'done',
    acceptance,
    artifacts: [{ path: 'report.md', description: '补位写出的报告' }],
  })
  assert.equal(accepted.ok, true, accepted.error)
  assert.equal(row.status, 'done')
  assert.deepEqual(accepted.artifactsRejected ?? [], ['.wp-evidence/T1.md'])
  assert.ok(row.artifacts.some((item) => item.ref === 'report.md' && item.valid === true))
  assert.ok(!row.artifacts.some((item) => item.ref === '.wp-evidence/T1.md'), '无效的历史留痕必须被剔除')
})

test('runtime 7.8.0：历史里的无效「交付物」不许被补位悄悄丢掉', async () => {
  const dir = tempDir()
  writeFileSync(join(dir, 'report.md'), '# 报告\n\n这次真写了。\n', 'utf8')

  const session = makeSession()
  const agent = makeAgent(session)
  const ctx = makeCtx({ sessions: [session] })
  const catalog = populatedCatalog(OpenRouterCatalog, [capability('vendor/a:free')])
  const runtime = createWorkplanRuntime(ctx, { cwd: dir, autoDispatch: false, catalog, minRequestIntervalMs: 1 })
  await runtime.engine.createPlan(session, agent, '写一份报告并整理数据', 0, { autoDispatch: false })
  const record = runtime.engine.record(session)
  record.plan.cwd = dir
  record.plan.domain = 'deliverable'
  record.hold = true
  const row = record.statuses[0]
  row.status = 'blocked'
  row.startedAt = Date.now() - 60_000

  // 一份「真正的交付物」历史上被判无效（例如上一轮没写出来），一份归档证据陈旧。
  row.artifacts = [
    { ref: 'data/old.csv', valid: false, reason: '文件不存在' },
    { ref: '.wp-evidence/T1.md', valid: false, nonFatal: true, reason: '文件早于子任务开始时间' },
  ]
  const acceptance = [{ criterion: '报告已写盘', result: 'pass', evidence: 'report.md 已由补位真实写出并复核' }]

  // 只补交新报告、装作旧交付物不存在 → 必须被拒绝，且旧交付物不许消失。
  const rejected = runtime.update(session, agent, {
    subtaskId: row.subtaskId,
    status: 'done',
    acceptance,
    artifacts: [{ path: 'report.md' }],
  })
  assert.equal(rejected.ok, false, '不允许用新文件掩盖一份不合格的旧交付物')
  assert.match(rejected.error, /data\/old\.csv（文件不存在）/, rejected.error)
  assert.equal(row.status, 'blocked')
  assert.ok(row.artifacts.some((item) => item.ref === 'data/old.csv'), '交付物不许被悄悄丢弃')
  assert.ok(row.artifacts.some((item) => item.ref === '.wp-evidence/T1.md'), '被拒的补位不得改动记录')

  // 把那份交付物真的补写出来并重新提交 → 这次才允许通过。
  mkdirSync(join(dir, 'data'), { recursive: true })
  writeFileSync(join(dir, 'data/old.csv'), 'a,b\n1,2\n', 'utf8')
  const accepted = runtime.update(session, agent, {
    subtaskId: row.subtaskId,
    status: 'done',
    acceptance,
    artifacts: [{ path: 'report.md' }, { path: 'data/old.csv' }],
  })
  assert.equal(accepted.ok, true, accepted.error)
  assert.ok(row.artifacts.some((item) => item.ref === 'data/old.csv' && item.valid === true))
})
