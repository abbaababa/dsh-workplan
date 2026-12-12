// 11.0 外观单测：默认「暖色可爱」⇄「素雅」、一键切换、记忆、深色/浅色 CSS 适配、右上角位置。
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
  globalThis.window = { __ModuleLoader__: { load(value) { module = value } } }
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
  return module.factory((id) => {
    if (id === 'react') return React
    throw new Error(`unexpected module: ${id}`)
  })
}

const plugin = loadPlugin()
const t = (key) => plugin.locales.zh[key] ?? key
const internals = plugin.internals

function withMemoryStorage(fn) {
  const previousWindow = globalThis.window
  const values = new Map()
  globalThis.window = {
    localStorage: {
      getItem: (key) => (values.has(key) ? values.get(key) : null),
      setItem: (key, value) => { values.set(key, String(value)) },
      removeItem: (key) => { values.delete(key) },
    },
  }
  try {
    return fn(values)
  } finally {
    globalThis.window = previousWindow
  }
}

test('外观接口：默认暖可爱，键名固定，切换与订阅都可用', () => {
  assert.equal(internals.APPEARANCE_KEY, 'dsh-workplan:appearance:v1')
  assert.equal(internals.APPEARANCE_PLAIN, 'plain')
  assert.equal(internals.APPEARANCE_CUTE, 'cute')
  assert.equal(internals.APPEARANCE_DEFAULT, 'cute')
  assert.equal(internals.currentAppearance(), 'cute')
  assert.equal(internals.readAppearance(), 'cute')
  for (const name of ['applyAppearance', 'toggleAppearance', 'subscribeAppearance']) {
    assert.equal(typeof internals[name], 'function', `缺少 internals.${name}`)
  }
})

test('一键切换：暖可爱 → 素雅 → 暖可爱；写入记忆并通知订阅者', () => {
  withMemoryStorage((values) => {
    const seen = []
    const unsubscribe = internals.subscribeAppearance((value) => seen.push(value))
    assert.equal(internals.toggleAppearance(), 'plain')
    assert.equal(internals.currentAppearance(), 'plain')
    assert.equal(values.get('dsh-workplan:appearance:v1'), 'plain')
    assert.equal(internals.toggleAppearance(), 'cute')
    assert.equal(values.get('dsh-workplan:appearance:v1'), 'cute')
    assert.deepEqual(seen, ['plain', 'cute'])
    unsubscribe()
    internals.applyAppearance('plain', false)
    assert.deepEqual(seen, ['plain', 'cute'], '退订后不能再收到通知')
    internals.applyAppearance('cute', false)
  })
})

test('读取记忆：记住 plain/cute；坏值/抛错都回退默认暖可爱', () => {
  withMemoryStorage((values) => {
    values.set('dsh-workplan:appearance:v1', 'plain')
    assert.equal(internals.readAppearance(), 'plain')
    values.set('dsh-workplan:appearance:v1', 'cute')
    assert.equal(internals.readAppearance(), 'cute')
    values.set('dsh-workplan:appearance:v1', 'rainbow')
    assert.equal(internals.readAppearance(), 'cute')
  })
  const previousWindow = globalThis.window
  globalThis.window = { get localStorage() { throw new Error('blocked') } }
  try {
    assert.equal(internals.readAppearance(), 'cute')
  } finally {
    globalThis.window = previousWindow
  }
})

test('位置：开关在粘性顶栏右侧，夹在自动刷新和“怎么读”之间；桌面双选、手机双图标', () => {
  const html = renderToStaticMarkup(React.createElement(plugin.components.Dashboard, { t }))
  assert.ok(html.includes('wp-topbar-actions'))
  assert.ok(html.includes('data-wp-appearance-toggle="cute"'))
  assert.ok(html.indexOf('wp-topbar-actions') < html.indexOf('wp-appearance'))
  assert.ok(html.indexOf('wp-appearance') < html.indexOf('怎么读'), '开关应在帮助按钮前，处于顶栏右侧操作区')
  assert.ok(html.includes('role="switch"'), '开关必须可被读屏识别')
  assert.ok(html.includes('aria-checked="true"'), '默认必须是暖可爱')
  assert.ok(html.includes('素雅') && html.includes('暖可爱'))
  const css = internals.STYLE_TEXT
  assert.ok(css.includes('.wp-topbar { position: sticky'), '顶栏必须粘性，滚动时也能一键切换')
  assert.ok(css.includes('.wp-appearance-track'))
  assert.match(css, /@media \(max-width: 540px\) \{[\s\S]*?\.wp-appearance-track \{ width: 68px;/, '手机端要保留双图标切换，不缩成看不懂的单图标')
  assert.match(css, /\.wp-appearance-text \{ display: none; \}/)
  assert.match(css, /\.wp-topbar-actions \.wp-btn-label \{ display: none; \}/, '手机端帮助/刷新改为图标，给切换开关让位')
  assert.match(css, /\.wp-topbar-actions \.wp-help-btn \.wp-help-icon \{ display: inline-flex; \}/, '手机端帮助按钮必须有可见的问号图标')
  assert.match(css, /\.wp-brand-title \{ white-space: nowrap; overflow: hidden; text-overflow: ellipsis; \}/, '手机端标题不能竖排换行')
  assert.ok(html.includes('wp-help-icon') && html.includes('wp-btn-label'), '顶栏帮助/刷新按钮要带可隐藏的文字层')
})

test('渲染：默认 data-wp-theme=cute；切到素雅后是 plain 且 aria-checked 同步', () => {
  const cute = renderToStaticMarkup(React.createElement(plugin.components.Dashboard, { t }))
  assert.ok(cute.includes('data-wp-theme="cute"'))
  assert.ok(cute.includes('data-wp-appearance-toggle="cute"'))
  internals.applyAppearance('plain', false)
  try {
    const plain = renderToStaticMarkup(React.createElement(plugin.components.Dashboard, { t }))
    assert.ok(plain.includes('data-wp-theme="plain"'))
    assert.ok(plain.includes('data-wp-appearance-toggle="plain"'))
    assert.ok(plain.includes('aria-checked="false"'))
  } finally {
    internals.applyAppearance('cute', false)
  }
})

test('CSS：暖可爱默认浅色/深色完整变量；素雅另有一套', () => {
  const css = internals.STYLE_TEXT
  assert.ok(!css.includes('@media (prefers-color-scheme: dark)'), '宿主主题以 body[data-ds-dark-theme] 为准，裸媒体查询会在用户手选浅色时误染深色')
  const warmLight = css.slice(css.indexOf('.wp-root {'), css.indexOf('.wp-root[data-wp-theme="plain"] {'))
  const warmDark = css.slice(css.indexOf('body[data-ds-dark-theme] .wp-root {'), css.indexOf('body[data-ds-dark-theme] .wp-root[data-wp-theme="plain"] {'))
  assert.ok(warmLight.includes('--wp-bg: #fff6ec'), '默认浅色必须是暖色奶油底')
  assert.ok(warmLight.includes('--wp-primary: linear-gradient'))
  assert.ok(warmDark.includes('--wp-bg: #1d1410'), '深色也要走暖色调')
  assert.ok(warmDark.includes('--wp-primary: linear-gradient'))
  for (const token of ['--wp-text', '--wp-text-2', '--wp-text-3', '--wp-border', '--wp-accent', '--wp-ok', '--wp-warn', '--wp-bad', '--wp-idle', '--wp-skip', '--wp-sheen', '--wp-shadow', '--wp-highlight']) {
    assert.ok(warmDark.includes(`${token}:`), `深色暖可爱缺少 ${token}`)
    assert.ok(warmLight.includes(`${token}:`), `浅色暖可爱缺少 ${token}`)
  }
  assert.ok(css.includes('.wp-root[data-wp-theme="plain"] {'), '素雅必须有自己的变量块')
  assert.ok(css.includes('body[data-ds-dark-theme] .wp-root[data-wp-theme="plain"] {'), '素雅深色也要有变量块')
  assert.ok(css.includes('background: var(--wp-icon-grad)'), '侧栏图标必须走主题变量，深色才不会发白')
  assert.ok(warmDark.includes('--wp-icon-grad:'), '深色暖可爱要定义自己的侧栏图标渐变')
  assert.ok(css.includes('.wp-sidebar-icon.is-plain {'), '侧栏图标切素雅时要有中性配色')
})

test('暖可爱皮肤：糖果按钮、圆角、吉祥物、星点、动效与降级都在，且不改变信息结构', () => {
  const css = internals.STYLE_TEXT
  for (const needle of [
    '.wp-primary-big',
    '.wp-hero',
    '.wp-hero::before',
    '.wp-empty-icon',
    '.wp-progress-part.is-doing',
    '@keyframes wp-float',
    '@keyframes wp-twinkle',
    '@keyframes wp-stripes',
    '@media (prefers-reduced-motion: reduce)',
  ]) {
    assert.ok(css.includes(needle), `缺少 ${needle}`)
  }
  assert.ok(!css.includes('.wp-hero-title-wrap { display: none'), '不能为了可爱删掉信息')
  assert.ok(css.includes('--wp-radius: 22px'), '暖可爱要更圆润')
})

test('完美适配浅色/深色：两套主题都定义全部颜色变量，且没有写死的浅色', () => {
  const css = internals.STYLE_TEXT
  const cut = (start, end) => {
    const from = css.indexOf(start)
    if (from < 0) return ''
    const to = css.indexOf(end, from)
    return css.slice(from, to < 0 ? undefined : to)
  }
  const baseLight = cut('.wp-root {', '.wp-root[data-wp-theme="plain"] {')
  const baseDark = cut('body[data-ds-dark-theme] .wp-root {', 'body[data-ds-dark-theme] .wp-root[data-wp-theme="plain"] {')
  const plainLight = cut('.wp-root[data-wp-theme="plain"] {', 'body[data-ds-dark-theme] .wp-root {')
  const plainDark = cut('body[data-ds-dark-theme] .wp-root[data-wp-theme="plain"] {')

  const critical = [
    '--wp-bg', '--wp-surface', '--wp-surface-2', '--wp-text', '--wp-text-2', '--wp-text-3',
    '--wp-border', '--wp-border-strong', '--wp-accent', '--wp-accent-weak', '--wp-primary', '--wp-on-primary',
    '--wp-ok', '--wp-ok-weak', '--wp-warn', '--wp-warn-weak', '--wp-bad', '--wp-bad-weak',
    '--wp-idle', '--wp-idle-weak', '--wp-skip', '--wp-skip-weak', '--wp-busy', '--wp-on-bad',
    '--wp-backdrop',
  ]
  for (const token of critical) {
    assert.ok(baseLight.includes(`${token}:`), `浅色暖可爱缺少 ${token}`)
    assert.ok(baseDark.includes(`${token}:`), `深色暖可爱缺少 ${token}`)
  }
  // 素雅也要有浅色与深色
  assert.ok(plainLight.includes('--wp-bg: #f6f7f9'))
  assert.ok(plainDark.includes('--wp-bg: #0f141b'))
  // 原生控件与滚动条跟随主题
  assert.ok(baseLight.includes('color-scheme: light;'))
  assert.ok(baseDark.includes('color-scheme: dark;'))
  // 危险操作文字色随主题（深色下不能白字压浅粉底）
  assert.ok(css.includes('.wp-btn-danger { background: var(--wp-bad); color: var(--wp-on-bad); }'))
  assert.ok(css.includes('.wp-toast.is-err { background: var(--wp-bad); color: var(--wp-on-bad); }'))
  // 进度条三种状态与“正在进行”的琥珀色都走变量，深色下不会刺眼
  assert.ok(css.includes('linear-gradient(90deg, var(--wp-done-1), var(--wp-ok))'))
  assert.ok(css.includes('repeating-linear-gradient(135deg, var(--wp-stripe-1) 0 7px, var(--wp-stripe-2) 7px 14px)'))
  assert.ok(css.includes('linear-gradient(90deg, var(--wp-blocked-1), var(--wp-bad))'))
  assert.ok(css.includes('border-left-color: var(--wp-busy)'))
  // 侧栏图标使用变量，深色下有暖色渐变
  assert.ok(css.includes('background: var(--wp-icon-grad)'))
  assert.ok(baseDark.includes('--wp-icon-grad:'))
})

test('深色模式不会出现浅色残留：组件表面都引用主题变量', () => {
  const css = internals.STYLE_TEXT
  for (const rule of [
    '.wp-hero {',
    '.wp-empty {',
    '.wp-plan-row {',
    '.wp-stage {',
    '.wp-step {',
    '.wp-modal {',
    '.wp-fold {',
    '.wp-more {',
    '.wp-callout {',
    '.wp-result-item {',
    '.wp-input',
  ]) {
    const from = css.indexOf(rule)
    if (from < 0) continue
    const block = css.slice(from, css.indexOf('}', from) + 1)
    assert.ok(!/#(fff|ffffff|f5f5f5|fafafa)\b/i.test(block), `${rule} 里有写死的浅色，深色模式会发白`)
  }
})
