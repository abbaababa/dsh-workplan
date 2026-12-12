// 11.0 归并装配：先分析产物事实，再智能决定合并方式；冲突时请模型确认（不靠文件名硬套）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { analyzeAssemble, planAssemble, writeAssembled } from '../lib/v10/assemble.js'
import { runMergeAcceptance } from '../lib/v10/runcheck.js'
import { createPlan10, expandPackage } from '../lib/v10/plan.js'
import { lanesOf, mergeOf } from '../lib/v10/graph.js'
import { mergeLanes } from '../lib/v10/merge.js'

function mergeNode(deliverable = 'reports/final.html', overrides = {}) {
  return {
    id: 'M4', kind: 'merge', parentId: 'P4', title: '归并',
    goal: '拼接片段', inputs: [], deliverable,
    acceptance: [],
    quality: [], dependsOn: [], readOnly: false, workload: 'small', taskKind: 'code',
    axis: 'none', expandPolicy: 'never', laneHints: [], effort: 'light', effortSource: 'rule',
    ...overrides,
  }
}

function lane(id, path) {
  return { id, kind: 'lane', parentId: 'P4', title: id, goal: '', inputs: [], deliverable: path, acceptance: [], quality: [], dependsOn: [], readOnly: false, workload: 'small', taskKind: 'code', axis: 'none', expandPolicy: 'never', laneHints: [], effort: 'light', effortSource: 'rule' }
}

function laneReport(path, text) {
  return { status: 'done', summary: 'ok', checks: [], artifacts: [{ path, bytes: text.length, sha256: null }], commands: [], openQuestions: [], question: null, options: [], facts: {} }
}

function writeFiles(dir, files) {
  for (const [name, body] of Object.entries(files)) {
    const abs = join(dir, name)
    mkdirSync(join(abs, '..'), { recursive: true })
    writeFileSync(abs, typeof body === 'string' ? body : JSON.stringify(body))
  }
}

test('分析产物事实：JSON 对象 / HTML / 缺失都能识别', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'wp-ana-'))
  writeFiles(cwd, { 'a.json': { a: 1 }, 'b.json': { b: 2 }, 'c.html': '<section>hi</section>' })
  const jsonAnalysis = analyzeAssemble(mergeNode('out.json'), [lane('L1', 'a.json'), lane('L2', 'b.json')], [laneReport('a.json', '{}'), laneReport('b.json', '{}')], cwd)
  assert.equal(jsonAnalysis.allJson, true)
  assert.equal(jsonAnalysis.allObjects, true)
  assert.equal(jsonAnalysis.deliverableExt, '.json')

  const htmlAnalysis = analyzeAssemble(mergeNode('out.html'), [lane('L1', 'c.html')], [laneReport('c.html', 'x')], cwd)
  assert.equal(htmlAnalysis.allJson, false)
  assert.equal(htmlAnalysis.anyHtml, true)

  const missing = analyzeAssemble(mergeNode('out.json'), [lane('L1', 'nope.json')], [laneReport('nope.json', 'x')], cwd)
  assert.equal(missing.gaps.length, 1)
})

test('决策：none 不装配；文本按模型意见拼接；JSON 事实自动按 JSON 合并', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'wp-plan-'))
  writeFiles(cwd, { 'a.html': '<section id="a">', 'b.html': '<section id="b">', 'x.json': { x: 1 }, 'y.json': { y: 2 } })
  const html = analyzeAssemble(mergeNode('report.html'), [lane('L1', 'a.html'), lane('L2', 'b.html')], [laneReport('a.html', 'a'), laneReport('b.html', 'b')], cwd)
  assert.equal(planAssemble(html, 'none').mode, 'none')
  assert.equal(planAssemble(html, 'concat').mode, 'concat')
  assert.equal(planAssemble(html, 'auto').mode, 'concat')

  const json = analyzeAssemble(mergeNode('out.json'), [lane('L1', 'x.json'), lane('L2', 'y.json')], [laneReport('x.json', '{}'), laneReport('y.json', '{}')], cwd)
  assert.equal(planAssemble(json, 'auto').mode, 'json')
  assert.equal(planAssemble(json, 'json').mode, 'json')
})

test('决策：模型选 concat 但事实是合法 JSON 且要交 .json → 标记冲突，交给模型确认', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'wp-conflict-'))
  writeFiles(cwd, { 'a.json': { a: 1 }, 'b.json': { b: 2 } })
  const analysis = analyzeAssemble(mergeNode('out.json'), [lane('L1', 'a.json'), lane('L2', 'b.json')], [laneReport('a.json', '{}'), laneReport('b.json', '{}')], cwd)
  const decision = planAssemble(analysis, 'concat')
  assert.equal(decision.conflict, true)
  assert.equal(decision.mode, 'json')
  assert.ok(decision.question.includes('事实'))
  assert.ok(decision.reason.includes('需要确认'))

  // 最终产物不是 JSON 时，尊重模型意见，不算冲突
  const textDeliverable = analyzeAssemble(mergeNode('out.txt'), [lane('L1', 'a.json'), lane('L2', 'b.json')], [laneReport('a.json', '{}'), laneReport('b.json', '{}')], cwd)
  assert.equal(planAssemble(textDeliverable, 'concat').mode, 'concat')
  assert.equal(planAssemble(textDeliverable, 'concat').conflict, false)
})

test('落地：JSON 合并成一个合法 JSON；文本按顺序拼接；缺产物报缺口', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'wp-write-'))
  writeFiles(cwd, { 'a.json': { a: 1, tags: ['x'] }, 'b.json': { b: 2, tags: ['y'] } })
  const node = mergeNode('out.json')
  const analysis = analyzeAssemble(node, [lane('L1', 'a.json'), lane('L2', 'b.json')], [laneReport('a.json', '{}'), laneReport('b.json', '{}')], cwd)
  const written = writeAssembled(analysis, node, cwd, 'json', '测试')
  assert.equal(written.ok, true)
  assert.equal(written.mode, 'json')
  assert.deepEqual(JSON.parse(readFileSync(join(cwd, 'out.json'), 'utf8')), { a: 1, b: 2, tags: ['x', 'y'] })

  const htmlCwd = mkdtempSync(join(tmpdir(), 'wp-write2-'))
  writeFiles(htmlCwd, { 'a.html': '<section id="a">', 'b.html': '<section id="b">' })
  const htmlNode = mergeNode('report.html')
  const htmlAnalysis = analyzeAssemble(htmlNode, [lane('L1', 'a.html'), lane('L2', 'b.html')], [laneReport('a.html', 'a'), laneReport('b.html', 'b')], htmlCwd)
  const concat = writeAssembled(htmlAnalysis, htmlNode, htmlCwd, 'concat', '测试')
  assert.equal(concat.ok, true)
  assert.equal(readFileSync(join(htmlCwd, 'report.html'), 'utf8'), '<section id="a">\n<section id="b">')

  const bad = writeAssembled({ ...htmlAnalysis, gaps: ['车道 L1 没有可拼接的文件产物'] }, htmlNode, htmlCwd, 'concat', '测试')
  assert.equal(bad.ok, false)
  assert.ok(bad.gaps.some((gap) => gap.includes('没有可拼接')))
})

test('归并命令验收：test -s / grep / jq 真执行，不认识的命令标 unverified', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'wp-rc-'))
  mkdirSync(join(cwd, 'reports'), { recursive: true })
  writeFileSync(join(cwd, 'reports/final.html'), 'hello viewport 123')
  writeFileSync(join(cwd, 'data.json'), JSON.stringify({ symbol: '002555', trade_date_count: 14, trade_dates: ['2026-12-14', '2026-12-31'] }))
  const checks = runMergeAcceptance([
    { id: 'A3', text: 'test -s reports/final.html' },
    { id: 'A4', text: 'grep viewport reports/final.html' },
    { id: 'A5', text: 'grep 不存在词 reports/final.html' },
    { id: 'J1', text: `jq -e '.symbol == "002555"' data.json` },
    { id: 'J2', text: `jq -e '.trade_date_count == 14' data.json` },
    { id: 'J3', text: `jq -e '.trade_dates[1] == "2026-12-31"' data.json` },
    { id: 'J4', text: `jq -e '.trade_date_count == 99' data.json` },
    { id: 'A6', text: '覆盖矩阵无缺口' },
  ], cwd)
  const byId = Object.fromEntries(checks.map((check) => [check.id, check]))
  assert.equal(byId.A3.result, 'pass')
  assert.equal(byId.A4.result, 'pass')
  assert.equal(byId.A5.result, 'fail')
  assert.equal(byId.J1.result, 'pass')
  assert.equal(byId.J2.result, 'pass')
  assert.equal(byId.J3.result, 'pass')
  assert.equal(byId.J4.result, 'fail')
  assert.equal(byId.A6, undefined)
  const unknown = runMergeAcceptance([{ id: 'A7', text: 'rm -rf /' }], cwd)
  assert.equal(unknown[0].result, 'unverified')
})

test('端到端复现真机会话：5 个 JSON 片段 → 智能决策 → 合法 JSON + jq + 覆盖不再缺口', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'wp-e2e-merge-'))
  const fragments = [
    { name: '01_daily.json', data: { symbol: '002555', last_history_date: '2026-12-11', daily_history: [{ trade_date: '2026-12-11' }] } },
    { name: '02_calendar.json', data: { trade_date_count: 14, trade_dates: ['2026-12-14', '2026-12-18', '2026-12-31'] } },
    { name: '03_volume.json', data: { volume_turnover: [{ trade_date: '2026-12-11', volume: 335301 }] } },
    { name: '04_indices.json', data: { market_indices: { sh: 3400 } } },
    { name: '05_notices.json', data: { announcements: [], suspensions: [] } },
  ]
  for (const fragment of fragments) writeFiles(cwd, { [`data/fragments/${fragment.name}`]: fragment.data })

  const plan = createPlan10({
    task: '合并 002555 行情快照', sessionId: 's', cwd,
    packages: [{
      title: '行情取证', goal: '收集并合并', inputs: [], deliverable: 'data/002555_market_snapshot.json',
      acceptance: [
        'test -s data/002555_market_snapshot.json',
        `jq -e '.symbol == "002555"' data/002555_market_snapshot.json`,
        `jq -e '.trade_date_count == 14' data/002555_market_snapshot.json`,
        `jq -e '.trade_dates[0] == "2026-12-14"' data/002555_market_snapshot.json`,
      ],
      quality: [], dependsOn: [], readOnly: false, workload: 'medium', taskKind: 'data',
      axis: 'source', expandPolicy: 'auto', laneHints: fragments.map((f) => f.name), effort: 'heavy', effortSource: 'rule',
    }],
    triage: { kind: 'complex', confidence: 0.8, reason: 'test', source: 'rule' },
  })
  expandPackage(plan, 'P1', fragments.map((fragment, index) => ({
    title: fragment.name, goal: '取证', inputs: [], deliverable: `data/fragments/${fragment.name}`,
    acceptance: ['文件存在'], quality: [], dependsOnLanes: [], covers: [index === 0 ? 'A1' : ''].filter(Boolean),
    readOnly: false, workload: 'small', taskKind: 'data', effort: 'light',
  })), { title: '归并', goal: '合并', deliverable: 'data/002555_market_snapshot.json', acceptance: ['覆盖矩阵无缺口'], quality: [], assemble: { mode: 'concat' } })

  const lanes = lanesOf(plan.nodes, 'P1')
  const mergeNode10 = mergeOf(plan.nodes, 'P1')
  const reports = lanes.map((lane10) => ({ status: 'done', summary: 'ok', checks: [], commands: [], openQuestions: [], question: null, options: [], artifacts: [{ path: lane10.deliverable, bytes: 100, sha256: null }], facts: {} }))
  for (const lane10 of lanes) lane10.state = 'done'

  const analysis = analyzeAssemble(mergeNode10, lanes, reports, cwd)
  const decision = planAssemble(analysis, 'concat')
  assert.equal(decision.conflict, true, '模型选了 concat，但事实是合法 JSON 且要交 .json，必须识别为冲突')
  // 模拟模型确认：按事实选 json
  const confirmed = 'json'
  const written = writeAssembled(analysis, mergeNode10, cwd, confirmed, decision.reason)
  assert.equal(written.ok, true)
  const snapshot = JSON.parse(readFileSync(join(cwd, 'data/002555_market_snapshot.json'), 'utf8'))
  assert.equal(snapshot.symbol, '002555')
  assert.equal(snapshot.trade_date_count, 14)

  const merged = mergeLanes(plan.nodes[0], lanes, reports, { mergeDeliverable: mergeNode10.deliverable })
  assert.equal(merged.ok, true, `归并不应再有缺口：${merged.gaps.join('；')}`)
  const checks = runMergeAcceptance(plan.nodes[0].acceptance, cwd)
  for (const check of checks) assert.equal(check.result, 'pass', `${check.id} 应通过：${check.evidence}`)
})
