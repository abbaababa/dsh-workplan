// 10.0 外观切换单测：素雅/可爱、一键切换、记忆、深色/浅色 CSS 适配、右上角位置。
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

test('外观接口：默认素雅，键名固定，切换与订阅都可用', () => {
  assert.equal(internals.APPEARANCE_KEY, 'dsh-workplan:appearance:v1')
  assert.equal(internals.APPEARANCE_PLAIN, 'plain')
  assert.equal(internals.APPEARANCE_CUTE, 'cute')
  assert.equal(internals.currentAppearance(), 'plain')
  assert.equal(internals.readAppearance(), 'plain')
  for (const name of ['applyAppearance', 'toggleAppearance', 'subscribeAppearance']) {
    assert.equal(typeof internals[name], 'function', `缺少 internals.${name}`)
  }
})

test('一键切换：素雅 → 可爱 → 素雅；写入记忆并通知订阅者', () => {
  withMemoryStorage((values) => {
    const seen = []
    const unsubscribe = internals.subscribeAppearance((value) => seen.push(value))
    assert.equal(internals.toggleAppearance(), 'cute')
    assert.equal(internals.currentAppearance(), 'cute')
    assert.equal(values.get('dsh-workplan:appearance:v1'), 'cute')
    assert.equal(internals.toggleAppearance(), 'plain')
    assert.equal(values.get('dsh-workplan:appearance:v1'), 'plain')
    assert.deepEqual(seen, ['cute', 'plain'])
    unsubscribe()
    internals.applyAppearance('cute', false)
    assert.deepEqual(seen, ['cute', 'plain'], '退订后不能再收到通知')
    internals.applyAppearance('plain', false)
  })
})

test('读取记忆：只有 cute 才进入可爱，坏值/抛错都回退素雅', () => {
  withMemoryStorage((values) => {
    values.set('dsh-workplan:appearance:v1', 'cute')
    assert.equal(internals.readAppearance(), 'cute')
    values.set('dsh-workplan:appearance:v1', 'rainbow')
    assert.equal(internals.readAppearance(), 'plain')
  })
  const previousWindow = globalThis.window
  globalThis.window = { get localStorage() { throw new Error('blocked') } }
  try {
    assert.equal(internals.readAppearance(), 'plain')
  } finally {
    globalThis.window = previousWindow
  }
})

test('位置：开关在粘性顶栏右侧，夹在自动刷新和“怎么读”之间；桌面双选、手机双图标', () => {
  const html = renderToStaticMarkup(React.createElement(plugin.components.Dashboard, { t }))
  assert.ok(html.includes('wp-topbar-actions'))
  assert.ok(html.includes('data-wp-appearance-toggle="plain"'))
  assert.ok(html.indexOf('wp-topbar-actions') < html.indexOf('wp-appearance'))
  assert.ok(html.indexOf('wp-appearance') < html.indexOf('怎么读'), '开关应在帮助按钮前，处于顶栏右侧操作区')
  assert.ok(html.includes('role="switch"'), '开关必须可被读屏识别')
  assert.ok(html.includes('aria-checked="false"'), '默认必须是素雅')
  assert.ok(html.includes('素雅') && html.includes('可爱'))
  const css = internals.STYLE_TEXT
  assert.ok(css.includes('.wp-topbar { position: sticky'), '顶栏必须粘性，滚动时也能一键切换')
  assert.ok(css.includes('.wp-appearance-track'))
  assert.match(css, /@media \(max-width: 540px\) \{[\s\S]*?\.wp-appearance-track \{ width: 64px;/, '手机端要保留双图标切换，不缩成看不懂的单图标')
  assert.match(css, /\.wp-appearance-text \{ display: none; \}/)
  assert.match(css, /\.wp-topbar-actions \.wp-btn-label \{ display: none; \}/, '手机端帮助/刷新改为图标，给切换开关让位')
  assert.match(css, /\.wp-topbar-actions \.wp-help-btn \.wp-help-icon \{ display: inline-flex; \}/, '手机端帮助按钮必须有可见的问号图标')
  assert.match(css, /\.wp-brand-title \{ white-space: nowrap; overflow: hidden; text-overflow: ellipsis; \}/, '手机端标题不能竖排换行')
  assert.ok(html.includes('wp-help-icon') && html.includes('wp-btn-label'), '顶栏帮助/刷新按钮要带可隐藏的文字层')
})

test('渲染：默认 data-wp-theme=plain；切到可爱后是 cute 且 aria-checked 同步', () => {
  const plain = renderToStaticMarkup(React.createElement(plugin.components.Dashboard, { t }))
  assert.ok(plain.includes('data-wp-theme="plain"'))
  assert.ok(plain.includes('data-wp-appearance-toggle="plain"'))
  internals.applyAppearance('cute', false)
  try {
    const cute = renderToStaticMarkup(React.createElement(plugin.components.Dashboard, { t }))
    assert.ok(cute.includes('data-wp-theme="cute"'))
    assert.ok(cute.includes('data-wp-appearance-toggle="cute"'))
    assert.ok(cute.includes('aria-checked="true"'))
  } finally {
    internals.applyAppearance('plain', false)
  }
})

test('CSS：素雅和可爱各自都有浅色与深色（body[data-ds-dark-theme]）完整变量', () => {
  const css = internals.STYLE_TEXT
  assert.ok(!css.includes('@media (prefers-color-scheme: dark)'), '宿主主题以 body[data-ds-dark-theme] 为准，裸媒体查询会在用户手选浅色时误染深色')
  const lightCute = css.slice(css.indexOf('.wp-root[data-wp-theme="cute"] {'), css.indexOf('body[data-ds-dark-theme] .wp-root[data-wp-theme="cute"] {'))
  const darkCute = css.slice(css.indexOf('body[data-ds-dark-theme] .wp-root[data-wp-theme="cute"] {'), css.indexOf('/* ───────────────────────── 外观切换'))
  assert.ok(lightCute.includes('--wp-bg: #fff5fb'))
  assert.ok(lightCute.includes('--wp-primary: linear-gradient'))
  assert.ok(darkCute.includes('--wp-bg: #17111e'))
  assert.ok(darkCute.includes('--wp-primary: linear-gradient'))
  for (const token of ['--wp-text', '--wp-text-2', '--wp-text-3', '--wp-border', '--wp-accent', '--wp-ok', '--wp-warn', '--wp-doing', '--wp-bad', '--wp-idle', '--wp-skip', '--wp-cute-sheen', '--wp-cute-shadow', '--wp-cute-highlight']) {
    assert.ok(darkCute.includes(`${token}:`), `深色可爱缺少 ${token}`)
    assert.ok(lightCute.includes(`${token}:`), `浅色可爱缺少 ${token}`)
  }
  assert.ok(css.includes('body[data-ds-dark-theme] .wp-root { --wp-bg:'), '素雅深色仍走宿主 token')
  assert.ok(css.includes('body[data-ds-dark-theme] .wp-sidebar-icon {'), '侧栏图标在深色下不能发白')
  assert.ok(css.includes('body[data-ds-dark-theme] .wp-sidebar-icon.is-cute {'), '侧栏图标在深色可爱下要有自己的糖果底')
})

test('可爱皮肤：糖果按钮、圆角、吉祥物、星点、动效与降级都在，且不改变信息结构', () => {
  const css = internals.STYLE_TEXT
  for (const needle of [
    '.wp-root[data-wp-theme="cute"] .wp-btn-primary',
    '.wp-root[data-wp-theme="cute"] .wp-hero',
    '.wp-root[data-wp-theme="cute"] .wp-empty-icon::before',
    '.wp-root[data-wp-theme="cute"] .wp-progress-part.is-doing',
    '@keyframes wp-cute-bob',
    '@keyframes wp-cute-stripes',
    '@media (prefers-reduced-motion: reduce)',
  ]) {
    assert.ok(css.includes(needle), `缺少 ${needle}`)
  }
  assert.ok(!css.includes('.wp-root[data-wp-theme="cute"] .wp-hero-title-wrap { display: none'), '不能为了可爱删掉信息')
})
