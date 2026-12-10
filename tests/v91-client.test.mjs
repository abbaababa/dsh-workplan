// 9.1.0 界面单测：在没有浏览器的环境里，直接读 src/client.ts、剥掉类型后求值，
// 再用 react-dom/server 渲染成真实 HTML 字符串做断言。
//
// 为什么不用 client.js：client.js 是构建产物，测试不应依赖"先 build 成功"；
// 这里校验的就是本次改动的源码本身。断言全部落在渲染出来的 HTML（或 apply() 真实注入的 CSS）上，
// 不检查"函数是否存在"。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const requireFromHere = createRequire(import.meta.url)
const ts = requireFromHere('typescript')
const React = requireFromHere('react')
const { renderToStaticMarkup } = requireFromHere('react-dom/server')

const SOURCE = readFileSync(new URL('../src/client.ts', import.meta.url), 'utf8')

// src/client.ts 是 TypeScript；用仓库自带的 typescript 只做"去类型"，不改变任何逻辑。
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
      load(value) {
        module = value
      },
    },
  }
  globalThis.document = { getElementById: () => null, createElement: () => ({ remove() {} }), head: { appendChild() {} } }
  try {
    // 经典脚本：直接求值即可，不需要模块系统
    new Function(COMPILED)()
  } finally {
    globalThis.window = previousWindow
    globalThis.document = previousDocument
  }
  assert.ok(module, 'src/client.ts 必须注册到 window.__ModuleLoader__')
  assert.equal(module.id, 'dsh-workplan', '模块 id 必须与包名一致')
  return module.factory((id) => {
    if (id === 'react') return React
    throw new Error(`unexpected module: ${id}`)
  })
}

function makeT(plugin) {
  const dictionary = plugin.locales.zh
  return (key) => (typeof dictionary[key] === 'string' ? dictionary[key] : key)
}

/** 真正执行一次 apply()，把注入到 <style> 里的 CSS 抓出来（不是 grep 源码） */
function captureStyles(plugin) {
  const captured = []
  const previousDocument = globalThis.document
  globalThis.document = {
    getElementById: () => null,
    createElement: () => ({ id: '', textContent: '', remove() {} }),
    head: {
      appendChild(node) {
        captured.push(node.textContent)
      },
    },
  }
  try {
    const disposers = []
    const ctx = {
      effect(run) {
        const cleanup = run()
        if (typeof cleanup === 'function') disposers.push(cleanup)
      },
      slots: { inject() {}, register() { return () => {} } },
      locale: { register() { return () => {} }, bind() { return (key) => key } },
    }
    plugin.apply(ctx)
    for (const dispose of disposers) dispose()
  } finally {
    globalThis.document = previousDocument
  }
  return captured.join('\n')
}

function subtask(id, extra = {}) {
  return {
    id,
    title: `子任务 ${id}`,
    goal: `完成 ${id}`,
    deliverable: `out/${id}.md`,
    dependsOn: [],
    acceptance: [{ id: 'A1', text: '文件存在' }],
    kind: 'doc',
    readOnly: false,
    ...extra,
  }
}

function record(id, state, extra = {}) {
  return {
    subtaskId: id,
    state,
    attempts: 1,
    repairs: 0,
    report: null,
    verify: null,
    judge: null,
    failure: null,
    ...extra,
  }
}

function passedRecord(id) {
  return record(id, 'done', {
    report: {
      status: 'done',
      summary: 'README.md 已写入',
      acceptance: [{ id: 'A1', criterion: '文件存在', result: 'pass', evidence: 'ls 显示 474 字节' }],
      artifacts: [{ kind: 'file', ref: 'README.md', bytes: 474, sha256: null }],
    },
    verify: { passed: true, checks: [], gaps: [], evidenceOk: true },
    judge: { passed: true, score: 100, gaps: [], reason: '好' },
  })
}

function makeDetail(overrides = {}) {
  return {
    planId: 'wp-91-1',
    task: '按两步完成任务：先写说明，再核对',
    taskSummary: '按两步完成任务',
    intent: '两步任务',
    state: 'running',
    subtasks: [subtask('T1'), subtask('T2', { dependsOn: ['T1'], readOnly: true })],
    records: {
      T1: passedRecord('T1'),
      T2: record('T2', 'running'),
    },
    pendingQuestions: [],
    budget: { maxSubtasks: 8, maxRequests: 40, maxTokens: 120000, reserveTokens: 18000 },
    usage: { requests: 4, inputTokens: 2383, outputTokens: 3966, cacheReadTokens: 0, cacheWriteTokens: 0, estimatedTokens: 0 },
    ...overrides,
  }
}

function makePayload(overrides = {}) {
  const now = Date.now()
  return {
    ok: true,
    version: '9.1.0',
    updatedAt: now,
    plans: [
      { planId: 'wp-91-1', sessionId: 's1', task: '按两步完成任务：先写说明，再核对', state: 'running', done: 1, total: 2, updatedAt: now, legacy: false },
      { planId: 'wp-91-0', sessionId: 's1', task: '旧计划（已取消）', state: 'cancelled', done: 0, total: 2, updatedAt: now, legacy: false },
    ],
    active: [],
    ...overrides,
  }
}

function render(plugin, props) {
  return renderToStaticMarkup(React.createElement(plugin.components.DashboardView, props))
}

function renderWith(plugin, detailOverrides = {}, payloadOverrides = {}, viewOverrides = {}) {
  return render(plugin, {
    data: makePayload(payloadOverrides),
    detail: makeDetail(detailOverrides),
    activeId: 'wp-91-1',
    t: makeT(plugin),
    onSelect() {},
    onRefresh() {},
    onHold() {},
    onCancel() {},
    showCancelled: false,
    onToggleCancelled() {},
    ...viewOverrides,
  })
}

test('有数据：完整渲染标题（用完整任务而不是 intent）、进度、用量、请求、子任务与证据按钮', () => {
  const plugin = loadPlugin()
  const html = renderWith(plugin)

  assert.match(html, /class="wp9-root wp9-scope"/)
  assert.match(html, /工作计划/)
  // 标题必须是完整任务原文；intent（"两步任务"）不能当标题
  assert.match(html, /按两步完成任务：先写说明，再核对/)
  assert.equal(html.includes('两步任务'), false, '标题不能退化成截断的 intent')
  assert.match(html, /wp-91-1/)
  assert.match(html, /1\/2/)
  assert.match(html, /50%/)
  assert.match(html, /wp9-kpi-value">6\.3k</, '用量 2383+3966 应显示 6.3k')
  assert.match(html, /wp9-kpi-value">4</, '请求次数')
  assert.match(html, /上限 120k/)
  assert.match(html, /子任务 T1/)
  assert.match(html, /已通过/)
  assert.match(html, /正在做/)
  assert.match(html, /查看证据/)
  assert.match(html, /全部计划/)
  assert.equal((html.match(/wp9-subtask"/g) ?? []).length, 2, '两个子任务卡片都要渲染')
  assert.equal((html.match(/wp9-plan-row/g) ?? []).length, 1, '默认隐藏已取消的计划')
})

test('空数据：显示空状态而不是空白页', () => {
  const plugin = loadPlugin()
  const html = render(plugin, {
    data: { ...makePayload(), plans: [] },
    detail: null,
    activeId: null,
    t: makeT(plugin),
    onSelect() {},
    onRefresh() {},
    onHold() {},
    onCancel() {},
    showCancelled: false,
    onToggleCancelled() {},
  })

  assert.match(html, /还没有计划/)
  assert.match(html, /wp9-empty/)
  assert.equal(html.includes('wp9-hero'), false, '没有计划时不应出现状态卡')
  assert.match(html, /0\/0/)
})

test('受阻：显示卡住原因（failure / verify.gaps / judge.gaps），最多两条不刷屏，并给取消按钮', () => {
  const plugin = loadPlugin()
  const html = renderWith(plugin, {
    state: 'blocked',
    subtasks: [subtask('T1'), subtask('T2'), subtask('T3')],
    records: {
      T1: record('T1', 'blocked', {
        failure: { code: 'VERIFY_FAILED', publicMessage: '机器核验没通过' },
        verify: { passed: false, checks: [], gaps: ['缺少命令退出码'], evidenceOk: false },
      }),
      T2: record('T2', 'blocked', { judge: { passed: false, score: 40, gaps: ['证据与验收项对不上'], reason: '证据不足' } }),
      T3: record('T3', 'blocked', { failure: { code: 'SUBTASK_TIMEOUT', publicMessage: '子任务超时' } }),
    },
  })

  assert.match(html, /受阻/)
  const heroLine = html.match(/卡住原因：([^<]*)</)
  assert.ok(heroLine, '受阻计划必须显示卡住原因')
  assert.match(heroLine[1], /机器核验没通过/)
  assert.match(heroLine[1], /缺少命令退出码/)
  assert.match(heroLine[1], /…$/, '超过两条要省略，不能把全部原因堆在顶部')
  assert.equal(heroLine[1].includes('子任务超时'), false, '第三条原因不应挤进顶部')
  assert.match(html, /问题：机器核验没通过/, '子任务卡片里仍要能看到具体原因')
  assert.match(html, /问题：子任务超时/, '每条原因都不能丢，只是不在顶部刷屏')
  assert.match(html, /取消/)
  assert.equal(html.includes('暂停'), false, '受阻计划不给暂停按钮')
  assert.match(html, /要继续执行/)
})

test('待确认：显示"需要先确认"并逐条展示 pendingQuestions', () => {
  const plugin = loadPlugin()
  const html = renderWith(plugin, {
    state: 'awaiting-confirm',
    pendingQuestions: ['这次要改哪个文件？', '是否允许我直接提交？'],
  })

  assert.match(html, />需要确认</, '计划状态标签')
  assert.match(html, /需要先确认/)
  assert.match(html, /Q1\. 这次要改哪个文件？/)
  assert.match(html, /Q2\. 是否允许我直接提交？/)
  assert.match(html, /在对话里回答上面的问题后才会开始执行/)
  assert.match(html, /暂停/)
  assert.match(html, /取消/)
})

test('已完成：skipped 显示"已跳过"且不计入完成数（不能出现 3/3）', () => {
  const plugin = loadPlugin()
  const html = renderWith(plugin, {
    state: 'done',
    subtasks: [subtask('T1'), subtask('T2'), subtask('T3')],
    records: {
      T1: passedRecord('T1'),
      T2: record('T2', 'skipped'),
      T3: passedRecord('T3'),
    },
  })

  assert.match(html, /2\/3/, '只有 done 算完成')
  assert.equal(html.includes('3/3'), false, 'skipped 不能充数')
  assert.equal(html.includes('1/2'), false, '当前计划的数字要以详情为准，不能被列表里的旧数字覆盖')
  assert.match(html, /67%/)
  assert.match(html, /已跳过/)
  const skippedCard = html.match(/data-state="skipped"[\s\S]*?<\/article>/)
  assert.ok(skippedCard, '被跳过的子任务要渲染成 skipped 卡片')
  assert.match(skippedCard[0], /已跳过/)
  assert.equal(skippedCard[0].includes('已通过'), false, 'skipped 不能显示成已通过')
})

test('移动端安全：盒模型、禁止横向溢出、纵向可滚动、三列 minmax(0,1fr)、安全区留白', () => {
  const plugin = loadPlugin()
  const css = captureStyles(plugin)
  const html = renderWith(plugin)

  assert.match(css, /\.wp9-scope, \.wp9-scope \* \{ box-sizing: border-box; min-width: 0; \}/)
  assert.match(css, /\.wp9-root \{[^}]*overflow-x: hidden;[^}]*overflow-y: auto;/)
  assert.match(css, /safe-area-inset-bottom/)
  assert.match(css, /grid-template-columns: repeat\(3, minmax\(0, 1fr\)\)/)
  assert.match(html, /class="wp9-root wp9-scope"/)
  assert.equal((html.match(/class="wp9-kpi"/g) ?? []).length, 3, '三个数字必须是三列')
})

test('取消隐藏：默认隐藏已取消，可一键展开；全是已取消时也能展开', () => {
  const plugin = loadPlugin()
  const hidden = renderWith(plugin)
  assert.equal((hidden.match(/wp9-plan-row/g) ?? []).length, 1)
  assert.match(hidden, /显示已取消/)

  const shown = renderWith(plugin, {}, {}, { showCancelled: true })
  assert.equal((shown.match(/wp9-plan-row/g) ?? []).length, 2, '展开后两条都要显示')
  assert.match(shown, /隐藏已取消/)

  const onlyCancelled = renderWith(plugin, {}, { plans: [makePayload().plans[1]] })
  assert.equal((onlyCancelled.match(/wp9-plan-row/g) ?? []).length, 0)
  assert.match(onlyCancelled, /已取消的计划已隐藏 \(1\)/, '全部被隐藏时仍要能一键展开')
  assert.match(onlyCancelled, /显示已取消 \(1\)/)
})

test('评审通过：即使 gaps 里写着"无"或别的文字，也不能进问题区', () => {
  const plugin = loadPlugin()
  const html = renderWith(plugin, {
    state: 'done',
    subtasks: [subtask('T1')],
    records: {
      T1: record('T1', 'done', {
        report: {
          status: 'done',
          summary: '已写入',
          acceptance: [{ id: 'A1', criterion: '文件存在', result: 'pass', evidence: '474 字节' }],
          artifacts: [],
        },
        verify: { passed: true, gaps: ['无'] },
        judge: { passed: true, score: 100, gaps: ['无'], reason: '好' },
      }),
    },
  })

  assert.equal(html.includes('问题：'), false, '通过时不得把"无"写进问题区')
  assert.equal(html.includes('问题：无'), false)
  assert.equal(html.includes('卡住原因'), false)
  assert.match(html, /评审：✓ 100 分/)

  // 通过但模型仍写了非占位文字：同样不许显示（"通过"就是通过）
  const noisy = renderWith(plugin, {
    state: 'done',
    subtasks: [subtask('T1')],
    records: {
      T1: record('T1', 'done', {
        report: { status: 'done', summary: '已写入', acceptance: [], artifacts: [] },
        verify: { passed: true, gaps: ['缺少命令退出码'] },
        judge: { passed: true, score: 96, gaps: ['建议补充注释'], reason: '可以' },
      }),
    },
  })
  assert.equal(noisy.includes('问题：'), false, '评审通过时 gaps 一律不算问题')
  assert.equal(noisy.includes('建议补充注释'), false)
  assert.equal(noisy.includes('缺少命令退出码'), false)
})

test('加载中：首屏是骨架屏，不是白屏', () => {
  const plugin = loadPlugin()
  const html = renderToStaticMarkup(React.createElement(plugin.components.Dashboard, { t: makeT(plugin) }))

  assert.match(html, /class="wp9-root wp9-scope"/)
  assert.match(html, /工作计划/)
  assert.equal((html.match(/wp9-skeleton/g) ?? []).length, 2, '首屏两张骨架占位')
  assert.equal(html.includes('还没有计划'), false, '还没读到数据时不能误报"没有计划"')
})

test('接口失败：显示"读取失败，可重试"和重试入口，不白屏', () => {
  const plugin = loadPlugin()
  const t = makeT(plugin)

  const failed = renderToStaticMarkup(React.createElement(plugin.components.FailedView, { t, onRetry() {} }))
  assert.match(failed, /读取失败，可重试/)
  assert.match(failed, /wp9-empty/)
  assert.match(failed, /class="wp9-btn"/)
  assert.match(failed, /刷新/)

  const detailFailed = renderWith(plugin, {}, {}, { detail: null, detailError: true, onRetryDetail() {} })
  assert.match(detailFailed, /读取失败，可重试/, '详情读不到也要给出可重试提示')
  assert.match(detailFailed, /刷新/)
  assert.match(detailFailed, /wp9-root wp9-scope/)
})

test('legacy 计划：只读展示，暂停与取消按钮都被禁用', () => {
  const plugin = loadPlugin()
  const payload = makePayload({
    plans: [{ ...makePayload().plans[0], legacy: true }, makePayload().plans[1]],
  })
  const html = renderWith(plugin, {}, payload)

  assert.match(html, /旧版计划（只读）/)
  assert.match(html, /data-legacy="true"/)
  assert.match(html, /暂停/)
  assert.match(html, /取消/)
  assert.equal((html.match(/disabled=""/g) ?? []).length, 2, '两个按钮都要禁用')
})

test('字段缺失：结构不对时显示"读取失败，可重试"，缺字段的行显示"未知状态"而不是白屏', () => {
  const plugin = loadPlugin()
  const t = makeT(plugin)

  // 详情缺 subtasks → 结构不对
  const broken = renderWith(plugin, {}, {}, { detail: { planId: 'wp-91-1', state: 'running' } })
  assert.match(broken, /读取失败，可重试/)
  assert.match(broken, /刷新/)

  // 列表行只有 planId：其余字段缺失也要能渲染
  const partial = render(plugin, {
    data: { ok: true, version: '9.1.0', updatedAt: Date.now(), plans: [{ planId: 'wp-partial' }], active: [] },
    detail: null,
    activeId: 'wp-partial',
    t,
    onSelect() {},
    onRefresh() {},
    onHold() {},
    onCancel() {},
    showCancelled: false,
    onToggleCancelled() {},
  })
  assert.match(partial, /未知状态/)
  assert.match(partial, /0\/0/)
  assert.match(partial, /wp-partial/)
})

test('用量/预算字段缺失时按 0 渲染，不崩', () => {
  const plugin = loadPlugin()
  const html = renderWith(plugin, { usage: undefined, budget: undefined })

  assert.match(html, /上限 0/)
  assert.match(html, /wp9-kpi-value">0</)
  assert.match(html, /wp9-root wp9-scope/)
})

test('子任务 8 种状态都有明确中文标签（skipped 不是完成）', () => {
  const plugin = loadPlugin()
  const states = ['pending', 'ready', 'running', 'judging', 'repairing', 'done', 'blocked', 'skipped']
  const labels = ['等待前置', '可开工', '正在做', '核验中', '返修中', '已通过', '未通过', '已跳过']
  const html = renderWith(plugin, {
    state: 'running',
    subtasks: states.map((_, index) => subtask(`S${index}`)),
    records: Object.fromEntries(states.map((state, index) => [`S${index}`, record(`S${index}`, state)])),
  })

  for (const [index, label] of labels.entries()) {
    assert.ok(html.includes(`>${label}</span>`), `子任务状态 ${states[index]} 应显示"${label}"`)
  }
})

test('计划 8 种状态都有明确中文标签', () => {
  const plugin = loadPlugin()
  const states = ['draft', 'awaiting-confirm', 'ready', 'running', 'paused', 'blocked', 'done', 'cancelled']
  const labels = ['待启动', '需要确认', '待执行', '进行中', '已暂停', '受阻', '已完成', '已取消']

  for (const [index, state] of states.entries()) {
    const html = renderWith(plugin, { state })
    assert.ok(html.includes(`>${labels[index]}</span>`), `计划状态 ${state} 应显示"${labels[index]}"`)
  }
})
