// 10.0 看板单测：不依赖浏览器，转译 src/client.ts 后求值，再用 react-dom/server 渲染 HTML。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const requireFromHere = createRequire(import.meta.url)
const ts = requireFromHere('typescript')
const React = requireFromHere('react')
const { renderToStaticMarkup } = requireFromHere('react-dom/server')

const SOURCE = readFileSync(new URL('../src/client.ts', import.meta.url), 'utf8')
const COMPILED = ts.transpileModule(SOURCE, {
  fileName: 'client.ts',
  compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.None },
}).outputText

function loadPlugin() {
  let module = null
  const previousWindow = globalThis.window
  const previousDocument = globalThis.document
  globalThis.window = {
    __ModuleLoader__: {
      load(value) { module = value },
    },
  }
  globalThis.document = {
    getElementById: () => null,
    createElement: () => ({ id: '', textContent: '', remove() {} }),
    head: { appendChild() {} },
  }
  try {
    new Function(COMPILED)()
  } finally {
    globalThis.window = previousWindow
    globalThis.document = previousDocument
  }
  assert.ok(module, 'client.ts 必须注册到 window.__ModuleLoader__')
  assert.equal(module.id, 'dsh-workplan')
  return module.factory((id) => {
    if (id === 'react') return React
    throw new Error(`unexpected module: ${id}`)
  })
}

const plugin = loadPlugin()
const t = (key) => plugin.locales.zh[key] ?? key

test('看板：模块 id、双语字典、纯函数入口齐全', () => {
  assert.equal(plugin.inject.includes('slots'), true)
  assert.equal(plugin.inject.includes('locale'), true)
  assert.equal(typeof plugin.locales.zh.title, 'string')
  assert.equal(typeof plugin.locales.en.title, 'string')
  for (const name of ['normalizeList', 'normalizeDetail', 'controlUrl', 'requestJson', 'nodeTone', 'fmtTokens', 'groupNodes', 'summaryText']) {
    assert.equal(typeof plugin.internals[name], 'function', `缺少 internals.${name}`)
  }
})

test('列表收窄：坏数据丢弃、按更新时间倒序、legacy 保留', () => {
  const rows = plugin.internals.normalizeList({
    ok: true,
    plans: [
      { planId: 'a', state: 'done', task: '旧', updatedAt: 1, legacy: true },
      { planId: '', state: 'running', task: '坏' },
      { planId: 'b', state: 'running', task: '新', updatedAt: 5 },
      null,
    ],
  })
  assert.equal(rows.length, 2)
  assert.equal(rows[0].planId, 'b')
  assert.equal(rows[1].legacy, true)
})

test('详情收窄：节点/进度/决策/预算都能读；坏根返回 null', () => {
  const detail = plugin.internals.normalizeDetail({
    ok: true,
    plan: {
      planId: 'p1', task: '做报告', state: 'running', legacy: false,
      progress: { done: 2, total: 5, percent: 40, ready: 1, blocked: 0, skipped: 0 },
      next: ['P2'], summary: '进行中',
      pendingQuestions: ['口径？'], notes: ['n1'],
      decisions: [{ at: 1, nodeId: 'P1', action: 'expand', reason: '值得拆' }],
      nodes: [
        { id: 'P1', kind: 'package', title: '取证', state: 'done', dependsOn: [], acceptance: [{ id: 'A1', text: '覆盖' }], laneIds: ['L1.1'], mergeId: 'M1', expandPolicy: 'auto', axis: 'source', effort: 'heavy', report: { checks: [{ id: 'A1', result: 'pass', evidence: 'ok' }] } },
        { id: 'L1.1', kind: 'lane', parentId: 'P1', title: '行情', state: 'done', dependsOn: [], acceptance: [], laneIds: [], mergeId: null },
        { id: 'M1', kind: 'merge', parentId: 'P1', title: '归并', state: 'done', dependsOn: ['L1.1'], acceptance: [], laneIds: [], mergeId: null },
      ],
      usage: { inputTokens: 100, outputTokens: 50 },
      budget: { maxTokens: 1000 },
    },
  })
  assert.equal(detail.planId, 'p1')
  assert.equal(detail.progress.percent, 40)
  assert.equal(detail.nodes.length, 3)
  assert.equal(detail.nodes[0].laneIds[0], 'L1.1')
  assert.equal(plugin.internals.normalizeDetail({ ok: false }), null)
})

test('分组与色调：package/lane/merge 分开；done/blocked/busy 有正确颜色类', () => {
  const groups = plugin.internals.groupNodes([
    { id: 'P1', kind: 'package' }, { id: 'L1', kind: 'lane' }, { id: 'M1', kind: 'merge' }, { id: 'X', kind: 'other' },
  ])
  assert.equal(groups.packages.length, 1)
  assert.equal(groups.lanes.length, 1)
  assert.equal(groups.merges.length, 1)
  assert.equal(groups.others.length, 1)
  assert.equal(plugin.internals.nodeTone('done'), 'ok')
  assert.equal(plugin.internals.nodeTone('blocked'), 'bad')
  assert.equal(plugin.internals.nodeTone('running'), 'busy')
  assert.equal(plugin.internals.nodeTone('waiting'), 'idle')
  assert.equal(plugin.internals.fmtTokens(1200), '1.2k')
})

test('控制 URL：planId/action/value 都编码', () => {
  const url = plugin.internals.controlUrl('wp-1', 'hold')
  assert.ok(url.includes('/dsh-workplan/v11/control'))
  assert.ok(url.includes('planId=wp-1'))
  assert.ok(url.includes('action=hold'))
  assert.ok(plugin.internals.controlUrl('wp-1', 'budget', 5000).includes('value=5000'))
})

test('渲染：PackageCard 显示包、车道、归并；NodeCard 显示验收证据', () => {
  const pkg = { id: 'P1', kind: 'package', title: '取证', goal: '收集资料', state: 'done', dependsOn: [], acceptance: [{ id: 'A1', text: '覆盖' }], readOnly: true, workload: 'medium', taskKind: 'data', effort: 'heavy', axis: 'source', expandPolicy: 'auto', laneIds: ['L1.1'], mergeId: 'M1', parentId: null, deliverable: '结果（会话内）', report: null, verify: null, failure: null, budget: null }
  const lane = { id: 'L1.1', kind: 'lane', title: '行情', goal: '抓行情', state: 'done', dependsOn: [], acceptance: [{ id: 'A1', text: '完成' }], readOnly: true, workload: 'small', taskKind: 'data', effort: 'light', axis: 'none', expandPolicy: 'never', laneIds: [], mergeId: null, parentId: 'P1', deliverable: '行情（会话内）', report: { checks: [{ id: 'A1', result: 'pass', evidence: '已抓取' }], summary: '完成' }, verify: { passed: true, gaps: [] }, failure: null, budget: { used: 10 } }
  const merge = { ...lane, id: 'M1', kind: 'merge', title: '归并', parentId: 'P1' }
  const html = renderToStaticMarkup(React.createElement(plugin.components.PackageCard, { pkg, lanes: [lane], merge, t }))
  assert.ok(html.includes('取证'))
  assert.ok(html.includes('行情'))
  assert.ok(html.includes('归并'))
  assert.ok(html.includes('已抓取'))
})

test('主按钮：执行中即使 next 为空也能暂停；八种状态有人话文案', () => {
  const running = { state: 'running', nodes: [{ state: 'running' }, { state: 'waiting' }], next: [] }
  assert.equal(plugin.internals.primaryActionOf(running).label, '暂停')
  assert.equal(plugin.internals.primaryActionOf({ state: 'ready', nodes: [] }).action, 'run')
  assert.equal(plugin.internals.primaryActionOf({ state: 'blocked', nodes: [] }).action, 'resume')
  assert.equal(plugin.internals.primaryActionOf({ state: 'done', nodes: [] }).action, 'results')
  assert.equal(plugin.internals.stateLabel('running'), '正在执行')
  assert.equal(plugin.internals.stateLabel('awaiting-confirm'), '需要你确认')
  assert.equal(plugin.internals.stateLabel('blocked', 'node'), '卡住了')
})

test('列表进度：done/total/legacy 都能从索引读出；相对时间可读', () => {
  const rows = plugin.internals.normalizeList({ plans: [{ planId: 'a', state: 'running', done: 2, total: 5, updatedAt: Date.now() }] })
  assert.equal(rows[0].done, 2)
  assert.equal(rows[0].total, 5)
  assert.equal(plugin.internals.fmtRelative(Date.now()), '刚刚')
})

test('渲染：空 Dashboard 显示标题与空状态', () => {
  const html = renderToStaticMarkup(React.createElement(plugin.components.Dashboard, { t }))
  assert.ok(html.includes('工作计划'))
  assert.ok(html.includes('正在读取计划'))
})

function detailOf(state, extra = {}) {
  return {
    planId: 'p1', task: '做一份三家公司的对比报告', state, legacy: false,
    progress: { done: 0, total: 2, percent: 0, ready: 0, blocked: 0, skipped: 0 },
    next: [], summary: '', pendingQuestions: [], notes: [], decisions: [],
    nodes: [], usage: { inputTokens: 10, outputTokens: 5 }, budget: { maxTokens: 1000 },
    updatedAt: Date.now(),
    ...extra,
  }
}

test('已确认口径：旧宿主详情没有 answers 字段时，也要从备注里读出回答', () => {
  const detail = plugin.internals.normalizeDetail({
    planId: 'p1', state: 'running', task: '做报告',
    progress: { done: 0, total: 1, percent: 0, ready: 1, blocked: 0, skipped: 0 },
    pendingQuestions: [], notes: ['用户回答：年份？ → 2026', '用户回答：复权？ → 前复权'],
    decisions: [], nodes: [], usage: {}, budget: {}, legacy: false,
  })
  assert.ok(detail)
  assert.deepEqual(detail.answers, [{ question: '年份？', answer: '2026' }, { question: '复权？', answer: '前复权' }])
})

test('阶段卡片：并行小任务进度按车道算，不能把归并也算成一个子任务', () => {
  const base = { goal: '', deliverable: '', dependsOn: [], acceptance: [], readOnly: false, workload: '', taskKind: '', effort: '', axis: 'none', expandPolicy: 'never', laneIds: [], mergeId: null, attempts: 1, report: null, verify: null, failure: null }
  const pkg = { ...base, id: 'P1', kind: 'package', parentId: null, title: '生成摘要', state: 'done' }
  const lanes = [
    { ...base, id: 'L1', kind: 'lane', parentId: 'P1', title: 'a', state: 'done' },
    { ...base, id: 'L2', kind: 'lane', parentId: 'P1', title: 'b', state: 'done' },
  ]
  const merge = { ...base, id: 'M1', kind: 'merge', parentId: 'P1', title: '归并', state: 'done' }
  const html = renderToStaticMarkup(React.createElement(plugin.components.PackageCard, { pkg, lanes, merge, t }))
  assert.ok(html.includes('2 个可以同时做的小任务'))
  assert.ok(html.includes('2/2 完成'))
  assert.ok(!html.includes('3/3 完成'))
})

test('进度：只统计真正派子任务的叶子节点，不把父包/归并重复计数', () => {
  const nodes = [
    { id: 'P1', kind: 'package', parentId: null, state: 'done' },
    { id: 'P2', kind: 'package', parentId: null, state: 'expanding' },
    { id: 'L2.1', kind: 'lane', parentId: 'P2', state: 'done' },
    { id: 'L2.2', kind: 'lane', parentId: 'P2', state: 'running' },
    { id: 'M2', kind: 'merge', parentId: 'P2', state: 'pending' },
  ]
  const counts = plugin.internals.countsOf(nodes)
  assert.equal(counts.total, 3)
  assert.equal(counts.done, 2)
  assert.equal(counts.doing, 1)
})

test('已确认口径：首屏必须显示用户全部回答，不能让人猜是否照做', () => {
  const html = renderToStaticMarkup(React.createElement(plugin.components.HeroCard, {
    detail: detailOf('running', { answers: [{ question: '年份？', answer: '2026' }, { question: '复权口径？', answer: '按你建议' }] }),
    t, onAction() {}, busy: false, onCancel() {},
  }))
  assert.ok(html.includes('已确认口径'))
  assert.ok(html.includes('年份？ → 2026'))
  assert.ok(html.includes('复权口径？ → 按你建议'))
})

test('首屏：八种状态都有中文标题与唯一主按钮；执行中不依赖 next', () => {
  const cases = [
    ['running', '暂停', '正在执行'],
    ['paused', '继续执行', '已暂停'],
    ['blocked', '重试没通过的环节', '卡住了'],
    ['ready', '开始执行', '已准备好'],
    ['awaiting-confirm', '复制问题', '需要你确认'],
    ['done', '查看结果', '已完成'],
    ['cancelled', null, '已取消'],
    ['draft', null, '正在准备'],
  ]
  for (const [state, label, stateText] of cases) {
    const html = renderToStaticMarkup(React.createElement(plugin.components.HeroCard, {
      detail: detailOf(state), t, onAction() {}, busy: false, onCancel() {},
    }))
    assert.ok(html.includes(stateText), `${state} 缺少中文状态`)
    const primary = html.match(/data-wp-primary="true"/g) ?? []
    assert.equal(primary.length, label ? 1 : 0, `${state} 主按钮数量不对`)
    if (label) assert.ok(html.includes(label), `${state} 缺少主按钮 ${label}`)
    assert.ok(!html.includes('package') && !html.includes('lane') && !html.includes('axis') && !html.includes('expandPolicy'), `${state} 首屏泄漏技术词`)
  }
})

test('首屏：执行中全部步骤 running 且 next=[] 时仍然能暂停；待确认问题不标红', () => {
  const html = renderToStaticMarkup(React.createElement(plugin.components.HeroCard, {
    detail: detailOf('running', { next: [], nodes: [{ id: 'P1', kind: 'package', title: '核对三家公司财报', state: 'running', dependsOn: [], acceptance: [], laneIds: [], mergeId: null, goal: '', deliverable: '', readOnly: false, workload: '', taskKind: '', effort: '', axis: 'none', expandPolicy: 'never', report: null, verify: null, failure: null, budget: null }] }),
    t, onAction() {}, busy: false, onCancel() {},
  }))
  assert.ok(html.includes('暂停'))
  const waiting = renderToStaticMarkup(React.createElement(plugin.components.HeroCard, {
    detail: detailOf('awaiting-confirm', { pendingQuestions: ['用哪一年的数据？'] }), t, onAction() {}, busy: false, onCancel() {},
  }))
  assert.ok(waiting.includes('用哪一年的数据？'))
  assert.ok(waiting.includes('需要你回答'))
})

test('步骤：人话标签（第 N 步、并行小任务、汇总结果）且检查证据可见', () => {
  const pkg = { id: 'P1', kind: 'package', title: '核对三家公司财报', goal: '收集资料', state: 'done', dependsOn: [], acceptance: [{ id: 'A1', text: '覆盖' }], readOnly: true, workload: 'medium', taskKind: 'data', effort: 'heavy', axis: 'source', expandPolicy: 'auto', laneIds: ['L1.1'], mergeId: 'M1', parentId: null, deliverable: '结果', report: null, verify: null, failure: null, budget: null }
  const lane = { ...pkg, id: 'L1.1', kind: 'lane', title: '行情', parentId: 'P1', report: { checks: [{ id: 'A1', result: 'pass', evidence: '已抓取' }] }, verify: { passed: true, gaps: [] } }
  const merge = { ...lane, id: 'M1', kind: 'merge', title: '归并', parentId: 'P1' }
  const html = renderToStaticMarkup(React.createElement(plugin.components.PackageCard, { pkg, lanes: [lane], merge, t, index: 0, open: true }))
  assert.ok(html.includes('第 1 阶段'))
  assert.ok(html.includes('可以同时做的小任务'))
  assert.ok(html.includes('汇总结果'))
  assert.ok(html.includes('已抓取'))
})

test('结果区：产出文件路径可见、可复制，不再只剩一个数量', () => {
  const nodeBase = { dependsOn: [], acceptance: [], laneIds: [], mergeId: null, goal: '', deliverable: '', readOnly: false, workload: '', taskKind: '', effort: '', axis: 'none', expandPolicy: 'never', verify: null, failure: null, budget: null }
  const detail = detailOf('done', {
    nodes: [
      { ...nodeBase, id: 'P1', kind: 'package', title: '整理报告', state: 'done', report: { status: 'done', summary: '阶段结论', checks: [{ id: 'A1', result: 'pass', evidence: '检查通过' }], facts: { source: 'a.txt' }, commands: [{ cmd: 'wc -c report.md', exit: 0 }], artifacts: [{ path: 'workplan10-smoke/report.md', bytes: 1234 }] } },
      { ...nodeBase, id: 'L1', kind: 'lane', title: '行情', state: 'done', report: { status: 'done', summary: '车道结论' } },
      { ...nodeBase, id: 'M1', kind: 'merge', title: '归并', state: 'done', report: { status: 'done', summary: '汇总结论' } },
    ],
  })
  const html = renderToStaticMarkup(React.createElement(plugin.components.ResultsSection, { detail, t, onCopy() {}, onOpenArtifact() {}, onBack() {} }))
  assert.ok(html.includes('workplan10-smoke/report.md'))
  assert.ok(html.includes('产出文件'))
  assert.ok(html.includes('阶段结论'))
  assert.ok(html.includes('车道结论'))
  assert.ok(html.includes('汇总结论'))
  assert.ok(html.includes('检查凭据'))
  assert.ok(html.includes('以上是全部结果'))
  assert.ok(html.includes('返回详情'))
  assert.ok(html.indexOf('产出文件') < html.indexOf('阶段 ·'))
  assert.ok(html.includes('检查通过'))
  assert.ok(html.includes('source'))
  assert.ok(html.includes('wc -c report.md'))
  // 结果区必须自报“有多少东西”，并给出阅读顺序，避免用户以为只显示了半截
  assert.ok(html.includes('1 个产出文件'))
  assert.ok(html.includes('3 个环节结论'))
  assert.ok(html.includes('先看产出文件'))
  // 文件行：路径与按钮分两层，手机上不会把路径挤成一条缝
  assert.ok(html.includes('wp-result-file-main'))
  assert.ok(html.includes('wp-result-file-actions'))
})

test('结果视图：完成计划的主按钮进入独立结果页，不靠滚动或遮挡', () => {
  assert.equal(plugin.internals.primaryActionOf({ state: 'done', nodes: [] }).action, 'results')
  const source = SOURCE
  assert.ok(source.includes("setMobileView('results')"))
  assert.ok(source.includes('wp-result-screen'))
  assert.ok(source.includes('返回详情'))
})

test('手机查看正文：文件弹层变成近全屏可滚动阅读器，正文不再被 50vh 卡住', () => {
  const css = plugin.internals.STYLE_TEXT
  assert.ok(css.includes('.wp-modal-wide { width: 100%; max-height: 90dvh;'))
  assert.match(css, /\.wp-modal-wide \.wp-artifact-pre \{[^}]*max-height: none[^}]*flex: 1 1 auto/)
  assert.ok(css.includes('.wp-result-file-main { flex: 1 1 100%; }'))
})

test('证据区：没有检查结果时给中性灰字，不能显示绿色对勾', () => {
  const node = {
    id: 'L1', kind: 'lane', title: '行情', state: 'done', dependsOn: [], acceptance: [], laneIds: [], mergeId: null, parentId: 'P1',
    goal: '', deliverable: '', readOnly: false, workload: '', taskKind: '', effort: '', axis: 'none', expandPolicy: 'never',
    report: null, verify: null, failure: null, budget: null,
  }
  const html = renderToStaticMarkup(React.createElement(plugin.components.NodeCard, { node, t }))
  assert.ok(html.includes('还没有检查结果'))
  assert.ok(!html.includes('检查全部通过'))
})

test('入口引导：看板明确告诉用户回对话输入框发任务，不再让人猜', () => {
  const html = renderToStaticMarkup(React.createElement(plugin.components.Dashboard, { t }))
  assert.ok(html.includes('要发新任务？'))
  assert.ok(html.includes('回到对话最下面的输入框发送'))
})

test('空列表：首帧整宽展示，不再出现“选择左边”或两栏空详情', () => {
  const html = renderToStaticMarkup(React.createElement(plugin.components.Dashboard, { t }))
  assert.ok(html.includes('wp-layout is-single'))
  assert.ok(!html.includes('选择一个计划查看详情'))
})

test('主题：主按钮用 primary/on-primary，状态胶囊不再把填充色当文字色', () => {
  const css = plugin.internals.STYLE_TEXT
  assert.ok(css.includes('--wp-primary: var(--dsw-alias-button-primary-fill'))
  assert.ok(css.includes('--wp-on-primary: var(--dsw-alias-label-primary-foreground'))
  assert.match(css, /\.wp-btn-primary \{[^}]*background: var\(--wp-primary\)[^}]*color: var\(--wp-on-primary\)/)
  assert.ok(!css.includes('--wp-bad-weak: var(--dsw-alias-state-error-secondary'))
  assert.ok(css.includes('.wp-evidence-empty'))
  assert.ok(css.includes('scroll-margin-top: 92px'))
  assert.ok(css.includes('.wp-root { height: 100%; max-height: 100%; min-height: 0; overflow-y: auto'))
})

test('请求失败：把服务端的人话错误带到界面，而不是只显示 HTTP 409', async () => {
  const previous = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({ error: '这个计划所在的会话不在线，请回对话窗口里继续。' }), { status: 409, headers: { 'content-type': 'application/json' } })
  try {
    await assert.rejects(() => plugin.internals.requestJson('/x'), /会话不在线/)
  } finally {
    globalThis.fetch = previous
  }
})

test('重复点击防护：操作进行中主按钮 disabled，不能连点两次', () => {
  const html = renderToStaticMarkup(React.createElement(plugin.components.HeroCard, { detail: detailOf('running'), t, onAction() {}, busy: true, onCancel() {} }))
  assert.ok(html.includes('disabled'))
})

test('结果：声明了最终文件但不在产物清单里，要明确警示，不能装作完整', () => {
  const node = {
    id: 'P1', kind: 'package', title: '整理报告', state: 'done', dependsOn: [], acceptance: [], laneIds: [], mergeId: null,
    goal: '', deliverable: 'merged.md', readOnly: false, workload: '', taskKind: '', effort: '', axis: 'none', expandPolicy: 'never',
    report: { status: 'done', summary: '完成', checks: [], facts: {}, commands: [], artifacts: [{ path: 'lanes/a.md', bytes: 10 }] },
    verify: null, failure: null, budget: null,
  }
  const detail = detailOf('done', { nodes: [node] })
  const html = renderToStaticMarkup(React.createElement(plugin.components.ResultsSection, { detail, t, onCopy() {}, onOpenArtifact() {}, onBack() {} }))
  assert.ok(html.includes('可能没有真正生成'))
})

test('产物预览：打开后先显示读取中，路径正确编码', () => {
  const html = renderToStaticMarkup(React.createElement(plugin.components.ArtifactDialog, { planId: 'p1', path: 'workplan10-smoke/report.md', onClose() {} }))
  assert.ok(html.includes('文件内容'))
  assert.ok(html.includes('workplan10-smoke/report.md'))
  assert.ok(html.includes('正在读取文件'))
})

test('防闪烁：已有详情时后台刷新不能再切回骨架屏', () => {
  assert.equal(plugin.internals.shouldShowDetailSkeleton(true, { planId: 'p1' }, null, 3), false)
  assert.equal(plugin.internals.shouldShowDetailSkeleton(true, null, null, 3), true)
  assert.equal(plugin.internals.shouldShowDetailSkeleton(false, null, null, 3), true)
  assert.equal(plugin.internals.shouldShowDetailSkeleton(true, null, 'HTTP 500', 3), false)
})

test('帮助：首屏有“怎么读”，四步说明能打开', () => {
  const html = renderToStaticMarkup(React.createElement(plugin.components.HelpDialog, { t, onClose() {} }))
  assert.ok(html.includes('这个页面怎么读'))
  assert.ok(html.includes('先看最上面的大字'))
  assert.ok(html.includes('只点那个最大的按钮'))
})

test('列表：选中的计划有“当前”标记，旧档有旧档标记', () => {
  const row = { planId: 'p1', sessionId: 's', task: '做报告', state: 'running', updatedAt: Date.now(), done: 1, total: 3, legacy: true }
  const html = renderToStaticMarkup(React.createElement(plugin.components.PlanListItem, { row, active: true, onSelect() {}, t, now: Date.now() }))
  assert.ok(html.includes('当前'))
  assert.ok(html.includes('旧版本记录'))
})

test('首屏：状态图标 + 中文标题 + 唯一主按钮', () => {
  const html = renderToStaticMarkup(React.createElement(plugin.components.HeroCard, { detail: detailOf('running'), t, onAction() {}, busy: false, onCancel() {} }))
  assert.ok(html.includes('wp-state-orb'))
  assert.ok(html.includes('正在执行'))
  assert.equal((html.match(/data-wp-primary="true"/g) ?? []).length, 1)
})

test('apply：注册 slots、locale、样式 effect', () => {
  const slots = []
  const locales = []
  const effects = []
  const ctx = {
    effect(fn) { effects.push(fn()); return () => {} },
    slots: {
      inject(name, factory) { factory() },
      register(options, component) { slots.push({ options, component }); return () => {} },
    },
    locale: {
      register(namespace, lang, messages) { locales.push({ namespace, lang, count: Object.keys(messages).length }); return () => {} },
      bind() { return (key) => key },
    },
  }
  plugin.apply(ctx)
  assert.ok(locales.some((item) => item.lang === 'zh' && item.count > 10))
  assert.ok(locales.some((item) => item.lang === 'en'))
  assert.ok(slots.some((item) => item.options.name === 'main'))
  assert.ok(slots.some((item) => item.options.name === 'sidebar.panellist'))
  assert.ok(effects.length >= 2)
})
