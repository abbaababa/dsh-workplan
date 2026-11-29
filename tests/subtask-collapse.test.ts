import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * 集成与交互回归：每一步里的每个具体工作（SubtaskRow）默认折叠，
 * 且同时兼顾手机触屏与 MacBook 键鼠/触控板操作。
 */

const stateFixture = {
  loading: false,
  error: null,
  updatedAt: 1795860000000,
  sessions: [
    {
      sessionId: 's-subtask-collapse',
      title: '三级折叠可用性测试任务',
      phase: 'executing',
      planId: 'wp-subtask-collapse',
      stats: { total: 4, done: 1, blocked: 1, inProgress: 1, pending: 1, progress: 25 },
      departments: [
        { id: 'engineering', done: 1, total: 3, blocked: 1 },
        { id: 'qa', done: 0, total: 1, blocked: 0 },
      ],
      stages: [
        {
          id: 'S1',
          name: '核心实现',
          goal: '完成三项具体工作并排查卡点',
          checkpoint: '类型与单测全绿',
          subtasks: [
            {
              id: 'T1',
              title: '搭建骨架',
              department: 'engineering',
              role: '架构师',
              reasoningEffort: 'low',
              objective: '搭建基础模块',
              method: ['初始化目录'],
              inputs: [],
              outputs: ['src/core.ts'],
              dependsOn: [],
              acceptance: ['模块可编译'],
              risk: '接口变更',
            },
            {
              id: 'T2',
              title: '实现折叠视图',
              department: 'engineering',
              role: '前端工程师',
              reasoningEffort: 'medium',
              objective: '让具体工作默认折叠',
              method: ['接入 Collapse 组件'],
              inputs: ['src/core.ts'],
              outputs: ['src/client.ts'],
              dependsOn: ['T1'],
              acceptance: ['默认折叠且移动端 44px+ 可点'],
              risk: '嵌套冒泡误收起',
            },
            {
              id: 'T3',
              title: '修复窄屏挤压',
              department: 'engineering',
              role: '样式工程师',
              reasoningEffort: 'high',
              objective: '消除 320px 手机溢出',
              method: ['补充 flex-wrap 与最小高度'],
              inputs: [],
              outputs: ['响应式 CSS'],
              dependsOn: ['T2'],
              acceptance: ['无横向滚动'],
              risk: '按钮太窄难按',
            },
          ],
        },
        {
          id: 'S2',
          name: '单工作验证步',
          goal: '确认只有 1 件工作时界面简洁',
          checkpoint: '验收通过',
          subtasks: [
            {
              id: 'T4',
              title: '整页端到端验收',
              department: 'qa',
              role: '质量专家',
              reasoningEffort: 'high',
              objective: '执行完整回归',
              method: ['跑通全量用例'],
              inputs: ['src/client.ts'],
              outputs: ['测试报告'],
              dependsOn: ['T3'],
              acceptance: ['pass 100%'],
              risk: '漏测',
            },
          ],
        },
      ],
      statuses: [
        { subtaskId: 'T1', status: 'done', closure: 'reported', progress: 100, summary: '已完成骨架构建' },
        { subtaskId: 'T2', status: 'in_progress', closure: 'running', progress: 65 },
        { subtaskId: 'T3', status: 'blocked', closure: 'escalated', progress: 30, error: '需确认窄屏断点' },
        { subtaskId: 'T4', status: 'pending', progress: 0 },
      ],
      errors: [],
      risks: [],
      verification: [],
      practiceLoop: null,
    },
  ],
}

function createHarness(fixture: any) {
  let states: any[] = []
  let cursor = 0
  let renderRoot: (() => void) | null = null
  let rendering = false

  const ReactStub: any = {
    Fragment: 'fragment',
    Component: class {
      props: any
      constructor(props: any) { this.props = props }
      render() { return this.props?.children ?? null }
    },
    createElement(type: any, props: any, ...children: any[]) {
      const merged: any = { ...(props || {}) }
      if (children.length === 1) merged.children = children[0]
      else if (children.length > 1) merged.children = children
      return { type, props: merged }
    },
    useState(init: any) {
      const index = cursor++
      if (index >= states.length) {
        states[index] = index === 0 ? fixture : (typeof init === 'function' ? init() : init)
      }
      const setState = (value: any) => {
        const next = typeof value === 'function' ? value(states[index]) : value
        if (Object.is(next, states[index])) return
        states[index] = next
        if (renderRoot && !rendering) renderRoot()
      }
      return [states[index], setState]
    },
    useEffect() {},
    useCallback(fn: any) { return fn },
    useMemo(fn: any) { return fn() },
  }

  function renderNode(node: any): any {
    if (node === null || node === undefined || node === false || node === true) return ''
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(renderNode)
    if (typeof node.type === 'function') {
      const isClass = node.type.prototype && node.type.prototype.render
      return renderNode(isClass ? new node.type(node.props).render() : node.type(node.props))
    }
    if (node.type === 'fragment') return renderNode(node.props?.children)
    return { type: String(node.type), props: node.props || {}, children: renderNode(node.props?.children) }
  }

  function mount(Component: any, props: any) {
    states = []
    cursor = 0
    const instance: any = { props, tree: null }
    const render = () => {
      cursor = 0
      rendering = true
      try {
        instance.tree = renderNode(ReactStub.createElement(Component, instance.props))
      } finally {
        rendering = false
      }
      return instance.tree
    }
    instance.setData = (nextFixture: any) => {
      states[0] = nextFixture
      return render()
    }
    renderRoot = render
    render()
    return instance
  }

  return { React: ReactStub, mount }
}

function childrenOf(node: any): any[] {
  if (!node || typeof node !== 'object') return []
  return Array.isArray(node.children) ? node.children : [node.children]
}

function find(node: any, predicate: (candidate: any) => boolean): any {
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = find(child, predicate)
      if (hit) return hit
    }
    return null
  }
  if (!node || typeof node !== 'object') return null
  if (predicate(node)) return node
  for (const child of childrenOf(node)) {
    const hit = find(child, predicate)
    if (hit) return hit
  }
  return null
}

function findAll(node: any, predicate: (candidate: any) => boolean, out: any[] = []): any[] {
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, predicate, out)
    return out
  }
  if (!node || typeof node !== 'object') return out
  if (predicate(node)) out.push(node)
  for (const child of childrenOf(node)) findAll(child, predicate, out)
  return out
}

function textOf(node: any): string {
  if (typeof node === 'string') return node
  if (typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (!node || typeof node !== 'object') return ''
  return textOf(node.children)
}

function hasClass(node: any, name: string) {
  if (!node || typeof node !== 'object') return false
  return String(node.props?.className || '').split(/\s+/).includes(name)
}

function collapses(tree: any, className: string) {
  return findAll(tree, (node: any) => hasClass(node, className))
}

function toggleOf(root: any) {
  const button = find(root, (node: any) => node.type === 'button' && hasClass(node, 'dsh-wp-collapse-toggle'))
  assert.ok(button, 'collapse must render a native toggle button')
  return button
}

function panelOf(root: any) {
  const panel = find(root, (node: any) => node.type === 'div' && hasClass(node, 'dsh-wp-collapse-panel'))
  assert.ok(panel, 'collapse must render its panel')
  return panel
}

function makeEvent(key?: string) {
  const event: any = {
    stops: 0,
    preventDefaults: 0,
    key,
    stopPropagation() { event.stops += 1 },
    preventDefault() { event.preventDefaults += 1 },
  }
  return event
}

function click(node: any) {
  const ev = makeEvent()
  node.props.onClick(ev)
  return ev
}

let loaded: any = null
;(globalThis as any).window = {
  __ModuleLoader__: { load(spec: any) { loaded = spec } },
}
const styleNodes: any[] = []
;(globalThis as any).document = {
  getElementById: () => null,
  createElement: () => ({ id: '', textContent: '' }),
  head: { appendChild: (node: any) => styleNodes.push(node) },
}
const clientPath = path.resolve(process.cwd(), 'client.js')
await import(`${pathToFileURL(clientPath).href}?subtask-collapse=${Date.now()}`)

function mountDashboard(harness: ReturnType<typeof createHarness>, lang: 'zh' | 'en' = 'zh') {
  assert.ok(loaded, 'client bundle must register itself')
  const mod = loaded.factory(() => harness.React)
  const locales: any = {}
  let mainComponent: any = null
  styleNodes.length = 0
  const ctx: any = {
    effect(fn: any) { return fn() },
    locale: {
      register(_ns: string, code: string, messages: any) {
        locales[code] = messages
        return () => {}
      },
      bind() { return (key: string) => locales[lang]?.[key] ?? key },
    },
    slots: {
      inject(_name: string, fn: any) { fn() },
      register(spec: any, component: any) {
        if (spec.name === 'main') mainComponent = component
        return () => {}
      },
    },
  }
  mod.apply(ctx)
  assert.ok(mainComponent)
  const t = (key: string) => locales[lang]?.[key] ?? key
  return { instance: harness.mount(mainComponent, { t }), t }
}

test('concrete work items inside each step start collapsed by default and expose clean summary info', () => {
  const harness = createHarness(stateFixture)
  const { instance } = mountDashboard(harness)

  const session = collapses(instance.tree, 'dsh-wp-session-collapse')[0]
  assert.equal(session.props['data-open'], 'false')

  // Expand task card & step 1.
  click(toggleOf(session))
  const stages = collapses(instance.tree, 'dsh-wp-stage-collapse')
  assert.equal(stages.length, 2)
  click(toggleOf(stages[0]))

  const subtaskRoots = collapses(collapses(instance.tree, 'dsh-wp-stage-collapse')[0], 'dsh-wp-subtask-collapse')
  assert.equal(subtaskRoots.length, 3, 'step 1 contains 3 collapsible concrete work items')

  for (const root of subtaskRoots) {
    assert.equal(root.props['data-open'], 'false', 'every concrete work item must default to collapsed')
    const btn = toggleOf(root)
    const panel = panelOf(root)
    assert.equal(btn.props.type, 'button')
    assert.equal(btn.props['aria-expanded'], false)
    assert.equal(btn.props['aria-controls'], panel.props.id)
    assert.equal(panel.props.hidden, true, 'collapsed work item details must stay hidden in the panel')
  }

  // Collapsed summaries stay readable without opening: title, team, effort, progress %, status pill.
  const firstSummary = textOf(toggleOf(subtaskRoots[0]))
  assert.ok(firstSummary.includes('具体工作 1：搭建骨架'))
  assert.ok(firstSummary.includes('工程研发 · 架构师'))
  assert.ok(firstSummary.includes('做好了'))

  const activeSummary = textOf(toggleOf(subtaskRoots[1]))
  assert.ok(activeSummary.includes('具体工作 2：实现折叠视图'))
  assert.ok(activeSummary.includes('65%'), 'in-progress percentage is scannable on collapsed row')
  assert.ok(activeSummary.includes('正在做'))

  const blockedSummary = textOf(toggleOf(subtaskRoots[2]))
  assert.ok(blockedSummary.includes('具体工作 3：修复窄屏挤压'))
  assert.ok(blockedSummary.includes('卡住了'))
})

test('expanding/collapsing a concrete work item works independently, stops bubbling, and supports MacBook Enter/Space', () => {
  const harness = createHarness(stateFixture)
  const { instance } = mountDashboard(harness)

  click(toggleOf(collapses(instance.tree, 'dsh-wp-session-collapse')[0]))
  click(toggleOf(collapses(instance.tree, 'dsh-wp-stage-collapse')[0]))

  let stage1 = collapses(instance.tree, 'dsh-wp-stage-collapse')[0]
  let subtasks = collapses(stage1, 'dsh-wp-subtask-collapse')

  // MacBook keyboard: Enter/Space stopPropagation without double-toggling on keydown.
  const enterEv = makeEvent('Enter')
  toggleOf(subtasks[1]).props.onKeyDown(enterEv)
  assert.equal(enterEv.stops, 1, 'Enter on work item toggle must stop bubbling to stage/session cards')
  assert.equal(enterEv.preventDefaults, 0)
  assert.equal(toggleOf(collapses(collapses(instance.tree, 'dsh-wp-stage-collapse')[0], 'dsh-wp-subtask-collapse')[1]).props['aria-expanded'], false)

  // Click / keyboard activation expands ONLY item 2, leaving parent step & task card open and items 1 & 3 collapsed.
  const clickEv = click(toggleOf(subtasks[1]))
  assert.equal(clickEv.stops, 1, 'click on work item must not bubble up to stage or session collapse')

  const sessionAfter = collapses(instance.tree, 'dsh-wp-session-collapse')[0]
  stage1 = collapses(instance.tree, 'dsh-wp-stage-collapse')[0]
  subtasks = collapses(stage1, 'dsh-wp-subtask-collapse')
  assert.equal(sessionAfter.props['data-open'], 'true', 'parent task card stays open')
  assert.equal(stage1.props['data-open'], 'true', 'parent step stays open')
  assert.equal(subtasks[0].props['data-open'], 'false')
  assert.equal(subtasks[1].props['data-open'], 'true')
  assert.equal(toggleOf(subtasks[1]).props['aria-expanded'], true)
  assert.equal(panelOf(subtasks[1]).props.hidden, false)
  assert.equal(subtasks[2].props['data-open'], 'false')

  const expandedBody = textOf(panelOf(subtasks[1]))
  assert.ok(expandedBody.includes('要做出什么：让具体工作默认折叠'))
  assert.ok(expandedBody.includes('怎么做'))

  // Expanding blocked item 3 and done item 1 shows callouts with summary/error classes.
  click(toggleOf(collapses(collapses(instance.tree, 'dsh-wp-stage-collapse')[0], 'dsh-wp-subtask-collapse')[0]))
  click(toggleOf(collapses(collapses(instance.tree, 'dsh-wp-stage-collapse')[0], 'dsh-wp-subtask-collapse')[2]))
  subtasks = collapses(collapses(instance.tree, 'dsh-wp-stage-collapse')[0], 'dsh-wp-subtask-collapse')
  const summaryCallout = find(panelOf(subtasks[0]), (n: any) => hasClass(n, 'dsh-wp-subtask-callout--summary'))
  const errorCallout = find(panelOf(subtasks[2]), (n: any) => hasClass(n, 'dsh-wp-subtask-callout--error'))
  assert.ok(summaryCallout, 'completed work item renders summary callout box')
  assert.ok(errorCallout, 'blocked work item renders error callout box')

  // Re-collapsing item 2 restores hidden=true.
  click(toggleOf(subtasks[1]))
  subtasks = collapses(collapses(instance.tree, 'dsh-wp-stage-collapse')[0], 'dsh-wp-subtask-collapse')
  assert.equal(subtasks[1].props['data-open'], 'false')
  assert.equal(panelOf(subtasks[1]).props.hidden, true)
})

test('step toolbar bulk toggle expands/collapses all concrete work items in 2+-item steps, omits button on 1-item steps, and survives polling', () => {
  const harness = createHarness(stateFixture)
  const { instance } = mountDashboard(harness)

  click(toggleOf(collapses(instance.tree, 'dsh-wp-session-collapse')[0]))
  const stageRoots = collapses(instance.tree, 'dsh-wp-stage-collapse')
  click(toggleOf(stageRoots[0]))
  click(toggleOf(stageRoots[1]))

  const bulkButtonsInStep1 = findAll(collapses(instance.tree, 'dsh-wp-stage-collapse')[0], (n: any) => hasClass(n, 'dsh-wp-subtask-bulk-btn'))
  const bulkButtonsInStep2 = findAll(collapses(instance.tree, 'dsh-wp-stage-collapse')[1], (n: any) => hasClass(n, 'dsh-wp-subtask-bulk-btn'))
  assert.equal(bulkButtonsInStep1.length, 1, 'step with 3 items shows bulk toggle')
  assert.equal(textOf(bulkButtonsInStep1[0]), '展开本步全部工作')
  assert.equal(bulkButtonsInStep2.length, 0, 'step with only 1 item omits redundant bulk toggle')

  // Clicking bulk button expands all 3 items in step 1 without touching step 2.
  const ev = makeEvent()
  bulkButtonsInStep1[0].props.onClick(ev)
  assert.equal(ev.stops, 1)

  let step1Subtasks = collapses(collapses(instance.tree, 'dsh-wp-stage-collapse')[0], 'dsh-wp-subtask-collapse')
  let step2Subtasks = collapses(collapses(instance.tree, 'dsh-wp-stage-collapse')[1], 'dsh-wp-subtask-collapse')
  assert.deepEqual(step1Subtasks.map((s: any) => s.props['data-open']), ['true', 'true', 'true'])
  assert.deepEqual(step2Subtasks.map((s: any) => s.props['data-open']), ['false'])

  const bulkAfterExpand = find(collapses(instance.tree, 'dsh-wp-stage-collapse')[0], (n: any) => hasClass(n, 'dsh-wp-subtask-bulk-btn'))
  assert.equal(textOf(bulkAfterExpand), '收起本步全部工作')

  // Simulate 4-second polling update adding a new replanned concrete work item T5 to step 1:
  // previously opened items stay open; the new item starts collapsed!
  const polled: any = JSON.parse(JSON.stringify(stateFixture))
  polled.sessions[0].stages[0].subtasks.push({
    id: 'T5',
    title: '新增补充核验',
    department: 'qa',
    role: '测试',
    objective: '补充校验',
    method: ['核查'],
    inputs: [],
    outputs: ['记录'],
    dependsOn: [],
    acceptance: ['通过'],
    risk: '无',
  })
  polled.sessions[0].statuses.push({ subtaskId: 'T5', status: 'pending', progress: 0 })
  instance.setData(polled)

  step1Subtasks = collapses(collapses(instance.tree, 'dsh-wp-stage-collapse')[0], 'dsh-wp-subtask-collapse')
  assert.deepEqual(step1Subtasks.map((s: any) => s.props['data-open']), ['true', 'true', 'true', 'false'])

  // Bulk collapse closes all 4 items in step 1.
  const bulkToCollapse = find(collapses(instance.tree, 'dsh-wp-stage-collapse')[0], (n: any) => hasClass(n, 'dsh-wp-subtask-bulk-btn'))
  assert.equal(textOf(bulkToCollapse), '展开本步全部工作', 'when a new unexpanded item arrives, bulk action offers expanding all first')
  click(toggleOf(step1Subtasks[3]))
  const bulkReadyToCollapse = find(collapses(instance.tree, 'dsh-wp-stage-collapse')[0], (n: any) => hasClass(n, 'dsh-wp-subtask-bulk-btn'))
  assert.equal(textOf(bulkReadyToCollapse), '收起本步全部工作')
  bulkReadyToCollapse.props.onClick(makeEvent())

  step1Subtasks = collapses(collapses(instance.tree, 'dsh-wp-stage-collapse')[0], 'dsh-wp-subtask-collapse')
  assert.deepEqual(step1Subtasks.map((s: any) => s.props['data-open']), ['false', 'false', 'false', 'false'])
})

test('CSS includes ergonomic mobile touch targets (46px/48px, 44px bulk button, wrapping) and MacBook hover/focus states', () => {
  const harness = createHarness(stateFixture)
  mountDashboard(harness)
  const css = styleNodes.map((n: any) => String(n.textContent || '')).join('\n')

  assert.match(css, /\.dsh-wp-subtask-collapse\s+\.dsh-wp-collapse-toggle\s*\{[^}]*min-height:\s*46px/)
  assert.match(css, /\.dsh-wp-subtask-collapse\s+\.dsh-wp-collapse-toggle:hover/)
  assert.match(css, /\.dsh-wp-subtask-collapse\s+\.dsh-wp-collapse-toggle:active/)
  assert.match(css, /\.dsh-wp-subtask-collapse\s+\.dsh-wp-collapse-toggle:focus-visible/)
  assert.match(css, /\.dsh-wp-collapse-badge\s*\{[^}]*flex-wrap:\s*wrap/)
  assert.match(css, /\.dsh-wp-subtask-bulk-btn\s*\{[^}]*cursor:\s*pointer[^}]*touch-action:\s*manipulation/)
  assert.match(css, /\.dsh-wp-subtask-bulk-btn:focus-visible/)
  assert.match(css, /@media\s*\(max-width:\s*600px\)[\s\S]*\.dsh-wp-subtask-bulk-btn\s*\{[^}]*min-height:\s*44px/)
  assert.match(css, /@media\s*\(max-width:\s*600px\)[\s\S]*\.dsh-wp-subtask-collapse\s+\.dsh-wp-collapse-toggle\s*\{[^}]*min-height:\s*48px[^}]*flex-wrap:\s*wrap/)

  // Responsive layout & typography upgrades for both MacBook (wide & sidebar) and mobile phones:
  assert.match(css, /container-type:\s*inline-size/)
  assert.match(css, /\.dsh-wp\s*>\s*\*:not\(\.dsh-wp-backtop\)\s*\{[^}]*max-width:\s*1080px/)
  assert.match(css, /\.dsh-wp-sessions\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/)
  assert.match(css, /\.dsh-wp-session-collapse\s+\.dsh-wp-collapse-toggle\s*\{[^}]*display:\s*grid/)
  assert.match(css, /\.dsh-wp-guide-body\s*\{[^}]*auto-fit/)
  assert.match(css, /\.dsh-wp-stage-brief\s*\{/)
  assert.match(css, /@container\s+dsh-wp\s*\(max-width:\s*560px\)/)
  assert.match(css, /@media\s*\(max-width:\s*600px\)[\s\S]*\.dsh-wp-planrow-toggle\s*\{[^}]*grid-template-areas:/)
})
