// 9.1.0 计划层测试：拆解、原子性、依赖图、证据协议、任务书、计划模型
import test from 'node:test'
import assert from 'node:assert/strict'

import { detectTaskKind, decomposeLocal, splitExplicitList, splitOutline, templateDrafts, draftToSubtask, normalizeModelPayload, needsModelPlanning, shortenPaths, coverageGaps } from '../lib/plan/decompose.js'
import { checkAtomic, atomicityScore, suggestSplits } from '../lib/plan/atomicity.js'
import { topologicalOrder, validateDependencies, readySubtasks, downstreamOf, blockDownstream } from '../lib/plan/graph.js'
import { parseEvidence, toEvidenceBlock, coverAcceptance, extractEvidenceBlock } from '../lib/plan/evidence.js'
import { buildSubtaskBrief, buildEvidenceInstruction, EVIDENCE_TEMPLATE, EVIDENCE_START, EVIDENCE_END } from '../lib/plan/brief.js'
import { createPlan, planProgress, isFinished, isSuccessful, planToFile, planFromFile, setSubtaskState, refreshReady, nextReadyIds, summarizePlan } from '../lib/plan/plan.js'
import { estimateTokens } from '../lib/core/text.js'

const complexTask = `1. 读 src/engine.js 找出重复逻辑
2. 把重复逻辑提取成一个函数
3. 补上单元测试并跑通`

function subtask(overrides = {}) {
  return {
    id: 'T1',
    title: '定位重复逻辑',
    goal: '读代码找出重复的状态判断。',
    inputs: [],
    deliverable: '重复点清单',
    acceptance: [{ id: 'A1', text: '列出至少 3 处并给出文件:行号' }],
    quality: ['只读'],
    dependsOn: [],
    kind: 'analysis',
    readOnly: true,
    nonce: 'NONCE1',
    workload: 'small',
    ...overrides,
  }
}

test('领域识别与路径压缩', () => {
  assert.equal(detectTaskKind('修复这个 bug 并跑单元测试'), 'code')
  assert.equal(detectTaskKind('把 csv 数据清洗后算指标'), 'data')
  assert.equal(detectTaskKind('写一份周报文档'), 'doc')
  assert.equal(detectTaskKind('分析一下这个方案的风险'), 'analysis')
  assert.equal(detectTaskKind('帮我看看'), 'mixed')
  assert.equal(shortenPaths('在 /Users/open/Documents/Stocks/workplan9-smoke/README.md 写入说明'), '在 README.md 写入说明')
})

test('显式清单：只把动作行当步骤，标题里不留绝对路径', () => {
  const list = splitExplicitList(complexTask)
  assert.equal(list.length, 3)
  assert.match(list[0], /读 src\/engine\.js/)
  const local = decomposeLocal('按两步完成：\n1. 在 /Users/open/Documents/Stocks/workplan9-smoke/README.md 写入说明\n2. 读取该文件确认存在')
  assert.equal(local.strategy, 'explicit')
  assert.equal(local.subtasks.length, 2)
  assert.ok(local.subtasks.every((item) => !item.title.includes('/Users/')))
  assert.deepEqual(local.subtasks[1].dependsOn, ['T1'])
  assert.ok(topologicalOrder(local.subtasks).ok)
})

test('显式清单：约束条目不会被当成步骤', () => {
  const text = '要求：\n1) 不超过 500 字\n2) 必须包含 3 个例子\n请写一份说明书'
  assert.equal(splitExplicitList(text).length, 0)
})

test('大纲拆解：标题成节', () => {
  const outline = splitOutline('一、现状\n先看事实。\n二、方案\n给出做法。\n三、验收\n怎么算过。')
  assert.equal(outline.length, 3)
  assert.equal(outline[0].title, '现状')
  const local = decomposeLocal('一、现状\n看事实\n二、方案\n给做法')
  assert.equal(local.strategy, 'outline')
  assert.equal(local.subtasks.length, 2)
})

test('模板兜底：四个领域都必须是原子任务', () => {
  for (const kind of ['code', 'data', 'doc', 'analysis']) {
    const drafts = templateDrafts('把这件事做好', kind)
    const ids = drafts.map((_, index) => `T${index + 1}`)
    drafts.forEach((draft, index) => {
      const item = draftToSubtask(draft, index + 1, ids)
      const issues = checkAtomic(item, ids)
      assert.deepEqual(issues.filter((issue) => issue.severity === 'error'), [], `${kind} 模板 ${item.id} 不原子`)
    })
  }
})

test('什么时候值得花一次模型调用', () => {
  assert.equal(needsModelPlanning('短任务', decomposeLocal('短任务')), false)
  assert.equal(needsModelPlanning(complexTask, decomposeLocal(complexTask)), false)
  assert.equal(needsModelPlanning('帮我把这个复杂项目整体梳理一遍，给出结论', decomposeLocal('帮我把这个复杂项目整体梳理一遍，给出结论')), true)
})

test('原子性：日常并列词不误杀，真两件事才拦', () => {
  const okOne = checkAtomic(subtask({ title: '统计在线人数', goal: '统计同时在线人数。', deliverable: '统计结果', readOnly: false }))
  assert.deepEqual(okOne.filter((issue) => issue.severity === 'error'), [])

  const twoActions = checkAtomic(subtask({ title: '读代码并且改代码', goal: '先读代码然后再改代码。', deliverable: '', dependsOn: ['T9'] }), ['T1'])
  const codes = new Set(twoActions.map((issue) => issue.code))
  assert.ok(codes.has('MULTI_OBJECTIVE'))
  assert.ok(codes.has('NO_DELIVERABLE'))
  assert.ok(codes.has('UNKNOWN_DEPENDENCY'))
  assert.ok(atomicityScore(subtask({ title: '读代码并且改代码' })) < 100)
  assert.ok(suggestSplits('读代码并且修改代码；跑单元测试').length >= 2)
})

test('原子性：超长标题按原始值判定（旧实现先截断再判，永远不触发）', () => {
  const long = checkAtomic(subtask({ title: '这是一个'.repeat(20) }))
  assert.ok(long.some((issue) => issue.code === 'TITLE_TOO_LONG' && issue.severity === 'error'))
})

test('原子性：交付物是文件却设只读 → 拦截', () => {
  const issues = checkAtomic(subtask({ deliverable: 'out/report.md', readOnly: true }))
  assert.ok(issues.some((issue) => issue.severity === 'error'))
})

test('模型拆解：序号映射、依赖校验、假拆解拦截', () => {
  const good = normalizeModelPayload(
    {
      intent: '改造代码',
      subtasks: [
        { title: '定位问题', goal: '找出重复逻辑。', inputs: ['src/engine.js'], deliverable: '清单', acceptance: ['列出 3 处'], dependsOn: [], kind: 'analysis', readOnly: true },
        { title: '实施改动', goal: '提取公共函数。', inputs: ['上游清单'], deliverable: '代码改动', acceptance: ['测试通过'], dependsOn: [1], kind: 'code', readOnly: false },
      ],
    },
    '改造代码',
  )
  assert.equal(good.ok, true)
  assert.equal(good.value.subtasks.length, 2)
  assert.deepEqual(good.value.subtasks[1].dependsOn, ['T1'])

  const catchAll = normalizeModelPayload({ subtasks: [{ title: '做所有事', goal: '读代码并且改代码同时跑测试。', deliverable: '全部', acceptance: ['做完'], dependsOn: [] }] }, '改造')
  assert.equal(catchAll.ok, false)
  assert.equal(catchAll.error.code, 'DECOMPOSE_EMPTY')

  const nonAtomic = normalizeModelPayload(
    {
      subtasks: [
        { title: '读代码并且改代码', goal: '先读再改。', deliverable: '改动', acceptance: ['能跑'], dependsOn: [] },
        { title: '跑测试', goal: '跑单元测试。', deliverable: '结果', acceptance: ['退出码 0'], dependsOn: [1] },
      ],
    },
    '改造',
  )
  assert.equal(nonAtomic.ok, false)
  assert.equal(nonAtomic.error.code, 'DECOMPOSE_NOT_ATOMIC')

  const outOfRange = normalizeModelPayload({ subtasks: [{ title: '做事', goal: '做事。', deliverable: '结果', acceptance: ['做完'], dependsOn: [9] }] }, '改造')
  assert.equal(outOfRange.ok, false)
  assert.equal(outOfRange.error.code, 'DECOMPOSE_INVALID')
})

test('覆盖对账：原文硬要求没落到子任务上会被发现', () => {
  const gaps = coverageGaps('写一份报告，必须不超过 500 字，并要求包含三个图表。', [subtask({ goal: '写报告', acceptance: [{ id: 'A1', text: '结构完整' }] })])
  assert.ok(gaps.length >= 1)
})

test('依赖图：排序、就绪、环路、下游连坐', () => {
  const a = subtask({ id: 'T1' })
  const b = subtask({ id: 'T2', dependsOn: ['T1'] })
  const c = subtask({ id: 'T3', dependsOn: ['T2'] })
  const order = topologicalOrder([c, b, a])
  assert.equal(order.ok, true)
  assert.deepEqual(order.value, ['T1', 'T2', 'T3'])
  const records = { T1: { state: 'done' }, T2: { state: 'pending' }, T3: { state: 'pending' } }
  assert.deepEqual(readySubtasks([a, b, c], records).map((item) => item.id), ['T2'])
  assert.deepEqual(downstreamOf([a, b, c], 'T1'), ['T2', 'T3'])
  const blocked = blockDownstream([a, b, c], records, 'T1', '上游失败')
  assert.deepEqual(blocked, ['T2', 'T3'])
  assert.equal(records.T2.state, 'blocked')

  const cyc = [subtask({ id: 'T1', dependsOn: ['T2'] }), subtask({ id: 'T2', dependsOn: ['T1'] })]
  assert.ok(validateDependencies(cyc).some((issue) => issue.code === 'CYCLE'))
})

test('证据协议：暗号必须匹配，缺暗号/错暗号都拦', () => {
  const report = {
    status: 'done',
    summary: '写完了',
    acceptance: [{ id: 'A1', criterion: '文件存在', result: 'pass', evidence: 'out.md 共 12 字节' }],
    artifacts: [{ kind: 'file', ref: 'out.md', bytes: 12, sha256: null }],
    commands: [{ cmd: 'wc -l out.md', exit: 0, source: 'self' }],
    question: null,
    options: [],
  }
  const block = toEvidenceBlock(report, 'ABCD1234')
  const parsed = parseEvidence(block, { nonce: 'ABCD1234', subtask: subtask() })
  assert.equal(parsed.ok, true)
  assert.equal(parsed.report.artifacts[0].bytes, 12)
  assert.equal(parsed.report.commands[0].exit, 0)

  const wrong = parseEvidence(block, { nonce: 'ZZZZ9999', subtask: subtask() })
  assert.equal(wrong.ok, false)
  assert.match(wrong.error, /暗号不匹配/)

  const noBlock = parseEvidence('我没有证据', { nonce: 'ABCD1234' })
  assert.equal(noBlock.ok, false)
})

test('证据协议：空话证据与回显模板都拦（9.0.0 可被抄模板骗过）', () => {
  const echo = `${EVIDENCE_START} nonce=NONCE1>>>\nstatus: done\nsummary: 做完了\nacceptance:\nA1: pass | 已核对\n${EVIDENCE_END}`
  const parsed = parseEvidence(echo, { nonce: 'NONCE1', subtask: subtask() })
  assert.equal(parsed.ok, false)
  assert.match(parsed.error, /空话/)

  const template = `${EVIDENCE_START} nonce=NONCE1>>>\nstatus: done\nsummary: x\nacceptance:\nA1: pass | 具体证据（文件路径/关键数字/命令输出摘要）\n${EVIDENCE_END}`
  const parsedTemplate = parseEvidence(template, { nonce: 'NONCE1', subtask: subtask() })
  assert.equal(parsedTemplate.ok, false)
})

test('证据协议：partial 按未完成处理、缺验收项记为未回应', () => {
  const two = subtask({ acceptance: [{ id: 'A1', text: '一' }, { id: 'A2', text: '二' }] })
  const block = `${EVIDENCE_START} nonce=NONCE1>>>\nstatus: partial\nsummary: 做了一半\nacceptance:\nA1: pass | out.md 已写入 12 字节\n${EVIDENCE_END}`
  const parsed = parseEvidence(block, { nonce: 'NONCE1', subtask: two })
  assert.equal(parsed.ok, true)
  assert.equal(parsed.report.status, 'partial')
  const checks = coverAcceptance(two, parsed.report)
  assert.equal(checks[1].result, 'unverified')
  assert.equal(extractEvidenceBlock(block).includes('partial'), true)
})

test('任务书：含验收/暗号/纪律，且不超预算；压缩不砍纪律', () => {
  const brief = buildSubtaskBrief(subtask(), { task: complexTask, taskSummary: '改造代码' })
  assert.match(brief, /A1/)
  assert.match(brief, /NONCE1/)
  assert.match(brief, /只读/)
  assert.match(brief, /WP-EVIDENCE/)
  assert.ok(estimateTokens(brief) <= 900, `任务书超预算：${estimateTokens(brief)}`)
  const huge = buildSubtaskBrief(subtask(), { task: 'x'.repeat(8000), taskSummary: 'y'.repeat(2000) })
  assert.ok(estimateTokens(huge) <= 900)
  assert.match(huge, /只读/, '压缩不能把纪律砍掉')
  assert.match(buildEvidenceInstruction('ABC'), /ABC/)
  assert.match(EVIDENCE_TEMPLATE, /acceptance/)
})

test('计划模型：状态、进度、终态口径、序列化往返', () => {
  const plan = createPlan({
    task: complexTask,
    intent: '改造代码',
    subtasks: decomposeLocal(complexTask).subtasks,
    triage: { kind: 'complex', confidence: 1, reason: 'test', source: 'rule' },
    sessionId: 's1',
    cwd: '/tmp',
    fingerprint: 'fp',
  })
  assert.equal(plan.state, 'draft')
  assert.equal(plan.subtasks.length, 3)
  refreshReady(plan)
  assert.deepEqual(nextReadyIds(plan), ['T1'])
  setSubtaskState(plan, 'T1', 'running')
  setSubtaskState(plan, 'T1', 'judging')
  setSubtaskState(plan, 'T1', 'done')
  assert.equal(planProgress(plan).done, 1)
  assert.match(summarizePlan(plan), /进度 1\/3/)
  assert.equal(isFinished(plan), false)
  assert.equal(isSuccessful(plan), false)

  const file = planToFile(plan)
  const loaded = planFromFile(JSON.parse(JSON.stringify(file)))
  assert.equal(loaded.ok, true)
  assert.equal(loaded.value.planId, plan.planId)
  assert.equal(loaded.value.fingerprint, 'fp')

  const legacy = planFromFile({ schemaVersion: 9, plan: { planId: 'wp-old', task: '旧任务', intent: '旧', state: 'blocked', subtasks: [{ id: 'T1', title: 'x', goal: 'y', deliverable: 'z', acceptance: [{ id: 'A1', text: 'a' }] }] } })
  assert.equal(legacy.ok, true)
  assert.equal(legacy.value.schemaVersion, 10)
  assert.match(String(legacy.value.degradation), /旧计划/)
})