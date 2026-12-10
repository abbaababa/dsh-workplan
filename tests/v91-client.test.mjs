// 9.1.0 界面（第四次全量重写）单测：不依赖浏览器，直接读 src/client.ts、剥掉类型后求值，
// 再用 react-dom/server 渲染成真实 HTML 字符串做断言。
//
// 为什么不用 client.js：client.js 是构建产物，测试不应依赖"先 build 成功"；
// 这里校验的就是本次改动的源码本身。断言全部落在渲染出来的 HTML（或 apply() 真实注入的 CSS）上，
// 不检查"函数是否存在"。
//
// 第四次重写新增的覆盖（既有渲染行为一条都不许退化）：
//   · 子任务档位标签在 effortConfidence / effortCost 存在时追加"把握 90% · 约 4100 tokens"，
//     理由 effortReason 仍然只做 title；
//   · 计划头部在 qualityMode 存在时显示"质量模式：质量优先/平衡/省钱"；
//   · 越界、字符串、负数等脏值一律不显示（不出现 NaN / undefined）；
//   · 旧数据（一个字段都没有）渲染结果与上一版一致。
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
function captureApply(plugin) {
  const styles = []
  const injectedSlots = []
  const registeredSlots = []
  let disposed = 0
  const previousDocument = globalThis.document
  globalThis.document = {
    getElementById: () => null,
    createElement: () => ({ id: '', textContent: '', remove() {} }),
    head: {
      appendChild(node) {
        styles.push(node.textContent)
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
      slots: {
        inject(name, factory) {
          injectedSlots.push(name)
          factory()
        },
        register(options) {
          registeredSlots.push(options)
          return () => {}
        },
      },
      locale: { register() { return () => {} }, bind() { return (key) => key } },
    }
    plugin.apply(ctx)
    for (const dispose of disposers) {
      dispose()
      disposed += 1
    }
  } finally {
    globalThis.document = previousDocument
  }
  return { css: styles.join('\n'), injectedSlots, registeredSlots, disposed }
}

function captureStyles(plugin) {
  return captureApply(plugin).css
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
    degradation: null,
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

test('有数据：完整渲染完整任务标题、进度、用量、请求、子任务与证据按钮', () => {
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
  assert.match(html, /查看证据 · 1/)
  assert.match(html, /全部计划/)
  assert.equal((html.match(/class="wp9-subtask"/g) ?? []).length, 2, '两个子任务卡片都要渲染')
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

  assert.match(html, />受阻</)
  const heroLine = html.match(/卡住原因：([^<]*)</)
  assert.ok(heroLine, '受阻计划必须显示卡住原因')
  assert.match(heroLine[1], /机器核验没通过/)
  assert.match(heroLine[1], /缺少命令退出码/)
  assert.match(heroLine[1], /…$/, '超过两条要省略，不能把全部原因堆在顶部')
  assert.equal(heroLine[1].includes('子任务超时'), false, '第三条原因不应挤进顶部')
  assert.match(html, /问题：机器核验没通过/, '子任务卡片里仍要能看到具体原因')
  assert.match(html, /问题：子任务超时/, '每条原因都不能丢，只是不在顶部刷屏')
  assert.match(html, /问题：证据与验收项对不上/, '评审未通过的原因也要显示')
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

test('待确认但问题字段缺失：仍提示"需要先确认"，不崩、不显示空的问答列表', () => {
  const plugin = loadPlugin()
  const html = renderWith(plugin, { state: 'awaiting-confirm', pendingQuestions: undefined })

  assert.match(html, /需要先确认/)
  assert.match(html, /在对话里回答上面的问题后才会开始执行/)
  assert.equal((html.match(/wp9-question"/g) ?? []).length, 0)
  assert.equal(html.includes('undefined'), false)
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
  assert.equal(skippedCard[0].includes('问题：'), false, 'skipped 不应该被当成失败')
})

test('等待上游（waiting）：显示"等待上游"、不计完成、不显示成失败，且与 blocked 分开', () => {
  const plugin = loadPlugin()
  const html = renderWith(plugin, {
    state: 'running',
    subtasks: [subtask('T1'), subtask('T2'), subtask('T3')],
    records: {
      T1: passedRecord('T1'),
      T2: record('T2', 'waiting', {
        // 上游失败可能把原因带在记录里：等待上游不是自身失败，绝不显示成问题
        failure: { code: 'UPSTREAM_BLOCKED', publicMessage: '上游 T0 失败' },
        verify: { passed: false, checks: [], gaps: ['上游未产出文件'], evidenceOk: false },
      }),
      T3: record('T3', 'blocked', { failure: { code: 'VERIFY_FAILED', publicMessage: '自身核验失败' } }),
    },
  })

  assert.match(html, /1\/3/)
  assert.match(html, /33%/)
  assert.match(html, />等待上游</)
  assert.match(html, /等待上游完成后再继续/)
  assert.match(html, /data-state="waiting"/)

  const waitingCard = html.match(/data-state="waiting"[\s\S]*?<\/article>/)
  assert.ok(waitingCard, '等待上游要渲染成独立卡片')
  assert.equal(waitingCard[0].includes('问题：'), false, '等待上游不能显示成失败')
  assert.equal(waitingCard[0].includes('上游 T0 失败'), false)
  assert.equal(waitingCard[0].includes('上游未产出文件'), false)
  assert.equal(waitingCard[0].includes('data-tone="bad"'), false, '等待上游不能染成失败色')
  assert.match(waitingCard[0], /data-tone="muted"/)

  assert.match(html, /问题：自身核验失败/, 'blocked 仍然要显示原因，两种状态分开')
  assert.equal(html.includes('卡住原因'), false, '计划没受阻时不显示卡住原因')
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

test('核验未通过：只显示真正未通过的缺口；评审通过的 gaps 依旧不算问题', () => {
  const plugin = loadPlugin()
  const html = renderWith(plugin, {
    state: 'blocked',
    subtasks: [subtask('T1')],
    records: {
      T1: record('T1', 'blocked', {
        verify: { passed: false, checks: [], gaps: ['无', '缺少命令退出码'], evidenceOk: false },
        judge: { passed: true, score: 88, gaps: ['建议补充注释'], reason: '基本可用' },
      }),
    },
  })

  assert.match(html, /问题：缺少命令退出码/)
  assert.equal(html.includes('建议补充注释'), false, '评审已通过，它的 gaps 不是问题')
  assert.equal(html.includes('问题：无'), false, '占位词不能当问题')
  assert.match(html, /评审：✓ 88 分/)
})

test('移动端安全：盒模型、禁止横向溢出、纵向可滚动、三列 minmax(0,1fr)、安全区留白', () => {
  const plugin = loadPlugin()
  const applied = captureApply(plugin)
  const html = renderWith(plugin)

  assert.match(applied.css, /\.wp9-scope, \.wp9-scope \* \{ box-sizing: border-box; min-width: 0; \}/)
  assert.match(applied.css, /\.wp9-root \{[^}]*overflow-x: hidden;[^}]*overflow-y: auto;/)
  assert.match(applied.css, /safe-area-inset-bottom/)
  assert.match(applied.css, /grid-template-columns: repeat\(3, minmax\(0, 1fr\)\)/)
  assert.match(applied.css, /\.wp9-plans \{[^}]*overflow-y: auto;/)
  assert.match(html, /class="wp9-root wp9-scope"/)
  assert.equal((html.match(/class="wp9-kpi"/g) ?? []).length, 3, '三个数字必须是三列')
})

test('apply：注入样式、注册 main / sidebar 两个 slot，清理器可执行', () => {
  const plugin = loadPlugin()
  const applied = captureApply(plugin)

  assert.equal(applied.injectedSlots.length, 2, '主面板与侧栏图标都要注入')
  assert.deepEqual(applied.injectedSlots, ['main', 'sidebar.panellist'])
  assert.equal(applied.registeredSlots.length, 2)
  assert.equal(applied.registeredSlots[0].name, 'main')
  assert.equal(applied.registeredSlots[0].key, 'workplan')
  assert.equal(applied.registeredSlots[1].id, 'workplan')
  assert.equal(applied.registeredSlots[1].order, 6)
  assert.ok(applied.disposed >= 2, '样式与 locale 的清理器都要能执行')
})

test('取消隐藏：默认隐藏已取消，可一键展开；全是已取消时也能展开；选中的已取消仍然显示', () => {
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

  const selectedCancelled = renderWith(plugin, { planId: 'wp-91-0', state: 'cancelled' }, {}, { activeId: 'wp-91-0' })
  assert.equal((selectedCancelled.match(/wp9-plan-row/g) ?? []).length, 2, '选中的已取消计划不能被藏掉')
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

  const badPayload = render(plugin, {
    data: { ok: true, version: '9.1.0', updatedAt: Date.now(), plans: 'not-an-array', active: [] },
    detail: null,
    activeId: null,
    t,
    onSelect() {},
    onRefresh() {},
    onHold() {},
    onCancel() {},
    showCancelled: false,
    onToggleCancelled() {},
  })
  assert.match(badPayload, /读取失败，可重试/, '列表结构不对必须提示读取失败')
  assert.match(badPayload, /wp9-empty/)

  const notOk = render(plugin, {
    data: { ok: false, plans: [] },
    detail: null,
    activeId: null,
    t,
    onSelect() {},
    onRefresh() {},
    onHold() {},
    onCancel() {},
    showCancelled: false,
    onToggleCancelled() {},
  })
  assert.match(notOk, /读取失败，可重试/, 'ok:false 不能被当成"没有计划"')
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

  // 详情自身带 legacy:true 时同样只读
  const detailLegacy = renderWith(plugin, { legacy: true })
  assert.match(detailLegacy, /旧版计划（只读）/)
  assert.equal((detailLegacy.match(/disabled=""/g) ?? []).length, 2)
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

  // 子任务条目坏掉一半：只渲染能认出来的，不崩
  const mixed = renderWith(plugin, {
    subtasks: ['bad', {}, subtask('T1'), { id: 'T2' }],
    records: { T1: passedRecord('T1') },
  })
  assert.equal((mixed.match(/class="wp9-subtask"/g) ?? []).length, 2, '非法条目跳过，合法条目保留')
  assert.match(mixed, /子任务 T1/)
  assert.equal(mixed.includes('产物：</div>'), false, '缺产物时不显示空的"产物："行')
  assert.match(mixed, /data-state="pending"/, '缺记录的 T2 按"等待前置"渲染')
})

test('用量/预算字段缺失时按 0 渲染，不崩', () => {
  const plugin = loadPlugin()
  const html = renderWith(plugin, { usage: undefined, budget: undefined })

  assert.match(html, /上限 0/)
  assert.match(html, /wp9-kpi-value">0</)
  assert.match(html, /wp9-root wp9-scope/)
})

test('子任务 9 种状态都有明确中文标签（waiting 是"等待上游"，skipped 不是完成）', () => {
  const plugin = loadPlugin()
  const states = ['pending', 'ready', 'waiting', 'running', 'judging', 'repairing', 'done', 'blocked', 'skipped']
  const labels = ['等待前置', '可开工', '等待上游', '正在做', '核验中', '返修中', '已通过', '未通过', '已跳过']
  const html = renderWith(plugin, {
    state: 'running',
    subtasks: states.map((_, index) => subtask(`S${index}`)),
    records: Object.fromEntries(states.map((state, index) => [`S${index}`, record(`S${index}`, state)])),
  })

  assert.equal(labels.length, 9)
  for (const [index, label] of labels.entries()) {
    assert.ok(html.includes(`>${label}</span>`), `子任务状态 ${states[index]} 应显示"${label}"`)
  }
  assert.equal(plugin.locales.en.st_waiting, 'Waiting on upstream')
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

test('详情信封：{ok, plan} 正常渲染，{ok:false} 按读取失败处理，计划 id 对不上时不串计划', () => {
  const plugin = loadPlugin()

  const envelope = renderWith(plugin, {}, {}, { detail: { ok: true, plan: makeDetail({ state: 'done' }) } })
  assert.match(envelope, /已完成/)
  assert.match(envelope, /按两步完成任务：先写说明，再核对/)

  const failedEnvelope = renderWith(plugin, {}, {}, { detail: { ok: false, error: 'plan not found' } })
  assert.match(failedEnvelope, /读取失败，可重试/, 'ok:false 必须显示读取失败')

  const mismatch = renderWith(plugin, { planId: 'wp-other' })
  assert.equal(mismatch.includes('wp9-hero'), false, '详情与当前计划对不上时不显示状态卡')
  assert.equal(mismatch.includes('读取失败'), false, '切换空窗期不能误报失败')
})

test('控制接口：URL 参数齐全，POST 方法正确，失败不抛出', async () => {
  const plugin = loadPlugin()
  const { controlUrl, submitControl } = plugin.internals

  assert.equal(controlUrl('wp-91-1', 'hold'), '/dsh-workplan/v9/control?planId=wp-91-1&action=hold')
  assert.match(controlUrl('wp 1', 'cancel'), /^\/dsh-workplan\/v9\/control\?planId=wp\+1&action=cancel$/)
  assert.match(controlUrl('wp-91-1', 'budget', 120000.4), /action=budget&value=120000$/)

  const calls = []
  const previousFetch = globalThis.fetch
  globalThis.fetch = (url, init) => {
    calls.push({ url: String(url), init })
    return Promise.resolve({ ok: true, json: async () => ({ ok: true }) })
  }
  try {
    await submitControl('wp-91-1', 'hold')
    await submitControl('wp-91-1', 'cancel')
  } finally {
    globalThis.fetch = previousFetch
  }

  assert.equal(calls.length, 2)
  assert.equal(calls[0].init.method, 'POST')
  assert.equal(calls[0].url, '/dsh-workplan/v9/control?planId=wp-91-1&action=hold')
  assert.equal(calls[1].url, '/dsh-workplan/v9/control?planId=wp-91-1&action=cancel')

  // 网络失败只吞掉自己的异常：界面靠下一轮轮询恢复，调用方不能被 reject 打断
  globalThis.fetch = () => Promise.reject(new Error('offline'))
  try {
    await submitControl('wp-91-1', 'hold')
  } finally {
    globalThis.fetch = previousFetch
  }
})

test('数据层：列表结构校验、计数口径、问题筛选、当前计划选择', () => {
  const plugin = loadPlugin()
  const { normalizeListPayload, normalizePlanDetail, detailFromEnvelope, countsOf, issuesOf, planIssues, pickActiveId } = plugin.internals

  assert.equal(normalizeListPayload(null), null)
  assert.equal(normalizeListPayload({}), null)
  assert.equal(normalizeListPayload({ plans: 'nope' }), null)
  assert.equal(normalizeListPayload({ ok: false, plans: [] }), null)
  assert.equal(normalizeListPayload({ plans: [{ foo: 1 }] }), null, '一行都认不出来按结构错误处理')

  const empty = normalizeListPayload({ plans: [] })
  assert.deepEqual(empty.plans, [])
  assert.deepEqual(empty.active, [])

  const partial = normalizeListPayload({ plans: [{ planId: 'p1' }] })
  assert.equal(partial.plans[0].state, 'unknown')
  assert.equal(partial.plans[0].legacy, false)
  assert.equal(partial.plans[0].done, 0)

  const detail = normalizePlanDetail(
    makeDetail({
      subtasks: [subtask('T1'), subtask('T2'), subtask('T3'), subtask('T4')],
      records: {
        T1: passedRecord('T1'),
        T2: record('T2', 'waiting'),
        T3: record('T3', 'skipped'),
        T4: record('T4', 'blocked'),
      },
    }),
  )
  assert.deepEqual(countsOf(detail), { done: 1, total: 4, skipped: 1, blocked: 1 })

  const waitingRecord = record('T9', 'waiting', {
    failure: { code: 'UPSTREAM', publicMessage: '上游失败' },
    verify: { passed: false, gaps: ['上游缺口'], evidenceOk: false },
  })
  assert.deepEqual(issuesOf('waiting', waitingRecord), [], '等待上游不是自身失败')
  assert.deepEqual(
    issuesOf('blocked', record('T8', 'blocked', { verify: { passed: false, gaps: ['无', '真缺口'], evidenceOk: false } })),
    ['真缺口'],
    '通过时写"无"或占位词不算问题，真实缺口才算',
  )
  assert.deepEqual(issuesOf('done', passedRecord('T1')), [])
  assert.deepEqual(planIssues(detail), [], '没有 blocked 记录时计划级没有问题')

  const now = Date.now()
  const rows = [
    { planId: 'done-1', state: 'done', done: 2, total: 2, legacy: false, task: 'x', sessionId: null, updatedAt: now },
    { planId: 'run-1', state: 'running', done: 0, total: 2, legacy: false, task: 'y', sessionId: null, updatedAt: now },
    { planId: 'cancel-1', state: 'cancelled', done: 0, total: 2, legacy: false, task: 'z', sessionId: null, updatedAt: now },
  ]
  assert.equal(pickActiveId(rows, [], null), 'run-1', '活着的计划优先，终态不霸占当前位')
  assert.equal(pickActiveId(rows, [], 'cancel-1'), 'cancel-1', '用户手动选的优先')
  assert.equal(pickActiveId([rows[0]], [], null), 'done-1')
  assert.equal(pickActiveId([], [], null), null)

  assert.equal(detailFromEnvelope({ ok: true, plan: makeDetail() }).planId, 'wp-91-1')
  assert.equal(detailFromEnvelope({ ok: false, error: 'x' }), null)
})

test('列表请求：2xx 返回解析后的 JSON，非 2xx 与坏 JSON 都必须 reject', async () => {
  const plugin = loadPlugin()
  const { requestJson } = plugin.internals
  const previousFetch = globalThis.fetch
  try {
    globalThis.fetch = () => Promise.resolve({ ok: true, json: async () => ({ plans: [] }) })
    assert.deepEqual(await requestJson('/dsh-workplan/v9/plans'), { plans: [] })

    globalThis.fetch = () => Promise.resolve({ ok: false, status: 500, json: async () => ({}) })
    await assert.rejects(() => requestJson('/dsh-workplan/v9/plans'), /HTTP 500/)

    globalThis.fetch = () =>
      Promise.resolve({ ok: true, json: async () => {
        throw new Error('bad json')
      } })
    await assert.rejects(() => requestJson('/dsh-workplan/v9/plans'), /bad json/)
  } finally {
    globalThis.fetch = previousFetch
  }
})

test('错误边界：渲染异常降级成一块提示，不抛出、不白屏', () => {
  const plugin = loadPlugin()
  const Boundary = plugin.components.ErrorBoundary

  assert.ok(Boundary, '错误边界必须对外暴露给宿主/测试使用')
  assert.deepEqual(Boundary.getDerivedStateFromError(), { failed: true })

  const failed = new Boundary({ label: '读取失败，可重试', children: React.createElement('span', null, '正常内容') })
  failed.state = { failed: true }
  const fallback = renderToStaticMarkup(failed.render())
  assert.match(fallback, /wp9-root wp9-scope/)
  assert.match(fallback, /读取失败，可重试/)
  assert.equal(fallback.includes('正常内容'), false, '出错时只展示降级提示')

  const healthy = new Boundary({ label: '读取失败，可重试', children: React.createElement('span', null, '正常内容') })
  healthy.state = { failed: false }
  assert.match(renderToStaticMarkup(healthy.render()), /正常内容/)
})

// ───────────────────── 第四次重写新增：期望值字段（把握 / 花费）与质量模式 ─────────────────────

test('档位标签追加：有 effortConfidence / effortCost 时显示"把握 90% · 约 4100 tokens"，理由仍是 title', () => {
  const plugin = loadPlugin()
  const html = renderWith(plugin, {
    subtasks: [
      subtask('T1', { effortTier: 'heavy', effortReason: '多步分析', effortConfidence: 0.9, effortCost: 4100 }),
      subtask('T2', { effortTier: 'light', effortReason: '只读整理' }),
    ],
    records: { T1: record('T1', 'running'), T2: record('T2', 'running') },
  })

  assert.match(
    html,
    /class="wp9-effort" data-tier="heavy" title="多步分析">重 · high · 把握 90% · 约 4100 tokens<\/span>/,
    '档位、等级、把握、花费要按顺序拼在同一个中性标签里',
  )
  // 没有新字段时，标签文字与上一版逐字节一致
  assert.match(html, /class="wp9-effort" data-tier="light" title="只读整理">轻 · low<\/span>/)
  assert.equal(html.includes('undefined'), false)
  assert.equal(html.includes('NaN'), false)
  // 标签仍在子任务头行内，既有结构不变
  const head = html.match(/class="wp9-subtask-head"[\s\S]*?<\/div>/)
  assert.ok(head, '子任务头行仍然存在')
  assert.match(head[0], /wp9-effort/)
  assert.match(head[0], />正在做</)
  assert.equal((html.match(/class="wp9-subtask"/g) ?? []).length, 2, '子任务卡一个不少')
})

test('档位标签追加：只有把握 / 只有花费都能显示，0 也是合法值', () => {
  const plugin = loadPlugin()
  const html = renderWith(plugin, {
    subtasks: [
      subtask('T1', { effortTier: 'light', effortConfidence: 0.72 }),
      subtask('T2', { effortTier: 'critical', effortCost: 9100 }),
      subtask('T3', { effortTier: 'light', effortReason: '零值也是数据', effortConfidence: 0, effortCost: 0 }),
    ],
    records: { T1: record('T1', 'running'), T2: record('T2', 'running'), T3: record('T3', 'running') },
  })

  assert.match(html, /class="wp9-effort" data-tier="light">轻 · low · 把握 72%<\/span>/, '只有把握时只追加把握')
  assert.match(html, /class="wp9-effort" data-tier="critical">关键 · max · 约 9100 tokens<\/span>/, '只有花费时只追加花费')
  assert.match(
    html,
    /class="wp9-effort" data-tier="light" title="零值也是数据">轻 · low · 把握 0% · 约 0 tokens<\/span>/,
    '0 是合法值，不能被当成"没给"',
  )
  assert.equal(html.includes('title=""'), false, '没有理由不能渲染空 title')
})

test('档位标签追加：越界与脏值一律丢弃，绝不出 NaN / undefined / 半截标签', () => {
  const plugin = loadPlugin()
  const html = renderWith(plugin, {
    subtasks: [
      subtask('T1', { effortTier: 'heavy', effortConfidence: 1.5, effortCost: -5 }),
      subtask('T2', { effortTier: 'heavy', effortConfidence: '0.9', effortCost: '3999.6' }),
      subtask('T3', { effortTier: 'heavy', effortConfidence: 0.876, effortCost: 3999.6 }),
      subtask('T4', { effortTier: 'heavy', effortConfidence: true, effortCost: null }),
    ],
    records: {
      T1: record('T1', 'running'),
      T2: record('T2', 'running'),
      T3: record('T3', 'running'),
      T4: record('T4', 'running'),
    },
  })

  assert.equal((html.match(/class="wp9-effort"/g) ?? []).length, 4, '档位合法时标签本身还在')
  assert.equal((html.match(/把握 /g) ?? []).length, 1, '只有合法把握度会被显示')
  assert.equal((html.match(/约 /g) ?? []).length, 1, '只有合法花费会被显示')
  assert.match(html, /重 · high · 把握 88% · 约 4000 tokens/, '0.876 取整成 88%，3999.6 取整成 4000')
  assert.equal(html.includes('NaN'), false)
  assert.equal(html.includes('undefined'), false)
  assert.equal(html.includes('Infinity'), false)

  // 档位不合法时，额外的把握 / 花费也不能单独冒出来（不产生无档位的半截标签）
  const noTier = renderWith(plugin, {
    subtasks: [subtask('T1', { effortConfidence: 0.9, effortCost: 4100 })],
    records: { T1: record('T1', 'running') },
  })
  assert.equal(noTier.includes('wp9-effort'), false, '没有档位就不出现档位标签')
  assert.equal(noTier.includes('把握'), false)
  assert.equal(noTier.includes('tokens'), false)
})

test('计划头：qualityMode 显示"质量模式：质量优先 / 平衡 / 省钱"，旧数据与脏值不显示', () => {
  const plugin = loadPlugin()
  const modes = [
    ['quality', '质量优先'],
    ['balanced', '平衡'],
    ['economy', '省钱'],
  ]

  for (const [mode, label] of modes) {
    const html = renderWith(plugin, { qualityMode: mode })
    assert.match(html, new RegExp(`<div class="wp9-note">质量模式：${label}</div>`), `质量模式 ${mode} 应显示"${label}"`)
    assert.match(html, /class="wp9-hero"/, '质量模式是计划头的一部分，不新增独立卡片')
  }

  // 旧数据（没有 qualityMode）：整行都不出现在 DOM 里，界面与上一版一致
  const legacy = renderWith(plugin, {})
  assert.equal(legacy.includes('质量模式'), false, '旧数据不显示质量模式')
  assert.equal(legacy.includes('undefined'), false)

  // 非法值同样不显示，也不报错
  const dirty = renderWith(plugin, { qualityMode: 'fast' })
  assert.equal(dirty.includes('质量模式'), false, '脏值当作没给')
  assert.match(dirty, /按两步完成任务：先写说明，再核对/)
})

test('旧数据（全部新字段缺失）：渲染结果与上一版一致，不出现档位标签、质量模式或空值', () => {
  const plugin = loadPlugin()
  const html = renderWith(plugin)

  assert.equal(html.includes('wp9-effort'), false, '旧数据没有档位标签')
  assert.equal(html.includes('质量模式'), false, '旧数据没有质量模式')
  assert.equal(html.includes('难度分布'), false, '旧数据没有难度分布')
  assert.equal(html.includes('把握'), false)
  assert.equal(html.includes('undefined'), false)
  assert.equal(html.includes('NaN'), false)
  // 既有渲染行为照旧
  assert.match(html, /class="wp9-root wp9-scope"/)
  assert.match(html, /1\/2/)
  assert.match(html, /50%/)
  assert.match(html, /产物：out\/T1.md/)
  assert.match(html, /查看证据 · 1/)
  assert.match(html, />已通过</)
  assert.match(html, />正在做</)
  assert.equal((html.match(/class="wp9-subtask"/g) ?? []).length, 2)
})

test('数据层：新字段被规范化（合法保留、越界丢弃、无档位不造字段、旧档不带字段）', () => {
  const plugin = loadPlugin()
  const { normalizePlanDetail } = plugin.internals

  const detail = normalizePlanDetail(
    makeDetail({
      qualityMode: 'balanced',
      subtasks: [
        subtask('T1', { effortTier: 'heavy', effortReason: '  多步分析  ', effortConfidence: 0.9, effortCost: 4100.4 }),
        subtask('T2', { effortTier: 'light', effortConfidence: 0, effortCost: 0 }),
        subtask('T3', { effortTier: 'critical', effortConfidence: 1.4, effortCost: -2 }),
        subtask('T4', { effortTier: 'bogus', effortConfidence: 0.9, effortCost: 4100 }),
        subtask('T5', { effortConfidence: 0.9, effortCost: 4100 }),
      ],
    }),
  )

  assert.equal(detail.qualityMode, 'balanced')
  assert.equal(detail.subtasks[0].effortReason, '多步分析', '理由首尾空白去掉')
  assert.equal(detail.subtasks[0].effortConfidence, 0.9)
  assert.equal(detail.subtasks[0].effortCost, 4100, '花费按 tokens 取整')
  assert.equal(detail.subtasks[1].effortConfidence, 0, '0 是合法成功率，不能被当成没给')
  assert.equal(detail.subtasks[1].effortCost, 0, '0 是合法花费，不能被当成没给')
  assert.equal('effortConfidence' in detail.subtasks[2], false, '越界把握丢弃')
  assert.equal('effortCost' in detail.subtasks[2], false, '负数花费丢弃')
  assert.equal('effortTier' in detail.subtasks[3], false, '非法档位当作没给')
  assert.equal('effortConfidence' in detail.subtasks[3], false, '档位不合法时附加字段一并丢弃')
  assert.equal('effortCost' in detail.subtasks[3], false)
  assert.equal('effortConfidence' in detail.subtasks[4], false, '没有档位就没有档位标签')
  assert.equal('effortCost' in detail.subtasks[4], false)

  const dirtyMode = normalizePlanDetail(makeDetail({ qualityMode: 'fast' }))
  assert.equal('qualityMode' in dirtyMode, false, '非法质量模式当作没给')
  const oldDetail = normalizePlanDetail(makeDetail())
  assert.equal('qualityMode' in oldDetail, false, '旧数据不凭空造字段')
  assert.equal('effortConfidence' in oldDetail.subtasks[0], false)
  assert.equal('effortCost' in oldDetail.subtasks[0], false)
})

test('数据层：把握 / 花费的收窄口径与工具层一致（0 合法、字符串丢弃、花费取整）', () => {
  const plugin = loadPlugin()
  const { confidenceOf, costOf, normalizeQualityMode, qualityLabelKey, effortMetaOf, effortBadgeText } = plugin.internals
  const t = makeT(plugin)

  assert.equal(confidenceOf(0), 0)
  assert.equal(confidenceOf(1), 1)
  assert.equal(confidenceOf(0.9), 0.9)
  assert.equal(confidenceOf(1.01), null)
  assert.equal(confidenceOf(-0.1), null)
  assert.equal(confidenceOf('0.9'), null, '字符串不是数字')
  assert.equal(confidenceOf(NaN), null)
  assert.equal(confidenceOf(null), null)

  assert.equal(costOf(0), 0)
  assert.equal(costOf(3999.6), 4000, '花费取整')
  assert.equal(costOf(-1), null)
  assert.equal(costOf('4100'), null)
  assert.equal(costOf(Infinity), null)

  assert.equal(normalizeQualityMode('quality'), 'quality')
  assert.equal(normalizeQualityMode('economy'), 'economy')
  assert.equal(normalizeQualityMode(' fast '), '')
  assert.equal(normalizeQualityMode(undefined), '')
  assert.equal(qualityLabelKey('balanced'), 'quality_balanced')
  assert.equal(qualityLabelKey('bogus'), '')

  const badge = (extra) => {
    const meta = effortMetaOf({
      id: 'T',
      title: '子任务 T',
      goal: '',
      deliverable: '',
      dependsOn: [],
      acceptance: [],
      kind: 'doc',
      readOnly: false,
      ...extra,
    })
    return meta === null ? null : effortBadgeText(meta, t)
  }
  assert.equal(badge({ effortTier: 'light' }), '轻 · low')
  assert.equal(badge({ effortTier: 'heavy', effortConfidence: 0.9, effortCost: 4100 }), '重 · high · 把握 90% · 约 4100 tokens')
  assert.equal(badge({ effortTier: 'critical', effortConfidence: 1 }), '关键 · max · 把握 100%')
  assert.equal(badge({ effortConfidence: 0.9 }), null, '没有档位就没有档位标签')
})
