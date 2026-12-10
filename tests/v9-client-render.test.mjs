// v9 界面渲染单测：在没有浏览器的环境里，用服务端渲染校验"有数据时"的真实结构。
// 目的：界面不能只在"加载中"能渲染；数据一到位就崩是最难在手机前发现的问题。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const requireFromHere = createRequire(import.meta.url)
const React = requireFromHere('react')
const { renderToStaticMarkup } = requireFromHere('react-dom/server')

function loadPlugin() {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  let module = null
  const globals = globalThis
  const previousWindow = globals.window
  const previousDocument = globals.document
  globals.window = { __ModuleLoader__: { load(value) { module = value } } }
  globals.document = { getElementById: () => null, createElement: () => ({ remove() {} }), head: { appendChild() {} } }
  try {
    // client.js 是经典脚本：直接求值即可，不需要模块系统
    new Function(source)()
  } finally {
    globals.window = previousWindow
    globals.document = previousDocument
  }
  assert.ok(module, 'client.js 必须注册到 window.__ModuleLoader__')
  const plugin = module.factory((id) => {
    if (id === 'react') return React
    throw new Error(`unexpected module: ${id}`)
  })
  return plugin
}

const DICT = {
  title: '工作计划',
  subtitle: '拆解 · 验收 · 用量',
  refresh: '刷新',
  hold: '暂停',
  cancel: '取消',
  plans: '全部计划',
  subtasks: '子任务',
  progress: '完成',
  usage: '用量',
  requests: '请求',
  limit: '上限',
  allPassed: '全部通过',
  state_done: '已完成',
  state_blocked: '受阻',
  state_cancelled: '已取消',
  showCancelled: '显示已取消',
  hideCancelled: '隐藏已取消',
  noIssue: '无',
  st_done: '已通过',
  st_blocked: '未通过',
  deliverable: '产物',
  depends: '依赖',
  readOnly: '只读',
  judge: '评审',
  score: '分',
  failure: '问题',
  expand: '查看证据',
  collapse: '收起证据',
  resumeHint: '要继续执行，请在对话里让助手恢复',
  empty: '还没有计划',
  emptyHint: '在对话里发起一个复杂任务。',
}
const t = (key) => DICT[key] ?? key

function detail(overrides = {}) {
  return {
    planId: 'wp-test-1',
    task: '按两步完成任务',
    intent: '按两步完成任务',
    state: 'done',
    subtasks: [
      {
        id: 'T1',
        title: '在 README.md 写入说明',
        goal: '写说明。',
        deliverable: 'README.md',
        dependsOn: [],
        acceptance: [{ id: 'A1', text: '文件存在' }],
        kind: 'doc',
        readOnly: false,
      },
      {
        id: 'T2',
        title: '读取并确认',
        goal: '读文件。',
        deliverable: '确认结论',
        dependsOn: ['T1'],
        acceptance: [{ id: 'A1', text: '读回一致' }],
        kind: 'doc',
        readOnly: true,
      },
    ],
    records: {
      T1: {
        subtaskId: 'T1',
        state: 'done',
        attempts: 1,
        repairs: 0,
        report: {
          status: 'done',
          summary: 'README.md 已写入',
          acceptance: [{ id: 'A1', criterion: '文件存在', result: 'pass', evidence: 'ls 显示 474 字节' }],
          artifacts: [{ kind: 'file', ref: 'README.md' }],
        },
        verify: { passed: true, gaps: [] },
        judge: { passed: true, score: 100, gaps: [], reason: '好' },
        failure: null,
      },
      T2: {
        subtaskId: 'T2',
        state: 'blocked',
        attempts: 1,
        repairs: 1,
        report: null,
        verify: { passed: false, gaps: ['缺少命令退出码'] },
        judge: null,
        failure: { code: 'VERIFY_FAILED', publicMessage: '机器核验没通过' },
      },
    },
    budget: { maxTokens: 120000, reserveTokens: 18000 },
    usage: { requests: 4, inputTokens: 2383, outputTokens: 3966 },
    ...overrides,
  }
}

const payload = {
  ok: true,
  version: '9.0.0',
  updatedAt: Date.now(),
  plans: [
    { planId: 'wp-test-1', sessionId: 's1', task: '按两步完成任务', state: 'done', done: 1, total: 2, updatedAt: Date.now() },
    { planId: 'wp-test-0', sessionId: 's1', task: '旧计划', state: 'cancelled', done: 0, total: 2, updatedAt: Date.now() },
  ],
  active: [],
}

test('界面：有数据时能完整渲染（标题、进度、用量、子任务、证据按钮）', () => {
  const plugin = loadPlugin()
  const View = plugin.components.DashboardView
  const html = renderToStaticMarkup(
    React.createElement(View, { data: payload, detail: detail(), activeId: 'wp-test-1', t, onSelect() {}, onRefresh() {}, onHold() {}, onCancel() {}, showCancelled: false, onToggleCancelled() {} }),
  )

  assert.match(html, /工作计划/)
  assert.match(html, /wp-test-1/)
  assert.match(html, /1\/2/)
  assert.match(html, /50%/)
  assert.match(html, /6\.3k/, '用量应显示为 6.3k')
  assert.match(html, /120k/, '上限应显示为 120k')
  assert.match(html, /4/, '请求次数')
  assert.match(html, /T1/)
  assert.match(html, /在 README\.md 写入说明/)
  assert.match(html, /已通过/)
  assert.match(html, /未通过/)
  assert.match(html, /查看证据/)
  assert.match(html, /全部计划/)
  assert.equal((html.match(/wp9-subtask"/g) ?? []).length, 2, '两个子任务卡片都要渲染')
  assert.equal((html.match(/wp9-plan-row/g) ?? []).length, 1, '默认隐藏已取消的计划')
})

test('界面：可以展开显示已取消的计划', () => {
  const plugin = loadPlugin()
  const View = plugin.components.DashboardView
  const html = renderToStaticMarkup(
    React.createElement(View, { data: payload, detail: detail(), activeId: 'wp-test-1', t, onSelect() {}, onRefresh() {}, onHold() {}, onCancel() {}, showCancelled: true, onToggleCancelled() {} }),
  )
  assert.equal((html.match(/wp9-plan-row/g) ?? []).length, 2, '展开后两条都要显示')
  assert.match(html, /隐藏已取消/)
})

test('界面：评审"通过"时即使模型写了 gaps（如"无"）也不显示问题', () => {
  const plugin = loadPlugin()
  const View = plugin.components.DashboardView
  const withPlaceholder = detail()
  withPlaceholder.records.T1.judge = { passed: true, score: 100, gaps: ['无'], reason: '好' }
  const html = renderToStaticMarkup(
    React.createElement(View, { data: payload, detail: withPlaceholder, activeId: 'wp-test-1', t, onSelect() {}, onRefresh() {}, onHold() {}, onCancel() {}, showCancelled: false, onToggleCancelled() {} }),
  )
  assert.equal(html.includes('问题：无'), false, '通过时不应把"无"当成问题')
})

test('界面：已完成计划不显示暂停/取消，也不显示"继续执行"提示', () => {
  const plugin = loadPlugin()
  const View = plugin.components.DashboardView
  const html = renderToStaticMarkup(
    React.createElement(View, { data: payload, detail: detail(), activeId: 'wp-test-1', t, onSelect() {}, onRefresh() {}, onHold() {}, onCancel() {}, showCancelled: false, onToggleCancelled() {} }),
  )
  assert.equal(html.includes('class="wp9-btn"'), false, '已完成计划不应有暂停/取消操作按钮')
  assert.equal(html.includes('暂停'), false)
  assert.equal(html.includes('要继续执行'), false)
})

test('界面：受阻计划显示"继续执行"提示与取消按钮，并显示具体问题', () => {
  const plugin = loadPlugin()
  const View = plugin.components.DashboardView
  const blocked = detail({ state: 'blocked' })
  const html = renderToStaticMarkup(
    React.createElement(View, { data: payload, detail: blocked, activeId: 'wp-test-1', t, onSelect() {}, onRefresh() {}, onHold() {}, onCancel() {}, showCancelled: false, onToggleCancelled() {} }),
  )
  assert.match(html, /要继续执行/)
  assert.match(html, /取消/)
  assert.match(html, /缺少命令退出码/)
})

test('界面：没有任何计划时显示空状态而不是空白页', () => {
  const plugin = loadPlugin()
  const View = plugin.components.DashboardView
  const html = renderToStaticMarkup(
    React.createElement(View, {
      data: { ...payload, plans: [] },
      detail: null,
      activeId: null,
      t,
      onSelect() {},
      onRefresh() {},
      onHold() {},
      onCancel() {},
      showCancelled: false,
      onToggleCancelled() {},
    }),
  )
  assert.match(html, /还没有计划/)
  assert.match(html, /wp9-empty/)
})

test('界面：移动端安全（盒模型、禁止横向溢出、可滚动、安全区）', () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  assert.match(source, /box-sizing: border-box/)
  assert.match(source, /overflow-x: hidden/)
  assert.match(source, /overflow-y: auto/)
  assert.match(source, /safe-area-inset-bottom/)
  assert.match(source, /grid-template-columns: repeat\(3, minmax\(0, 1fr\)\)/)
})
