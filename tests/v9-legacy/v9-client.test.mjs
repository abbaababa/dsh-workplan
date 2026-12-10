// v9 界面产物单测：检查编译产物是否符合 DSH 客户端模块契约。
// 说明：没有浏览器控制能力，无法做视觉验证；这里只做"结构与契约"校验，视觉部分如实标注为待人工确认。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'

const text = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

test('界面产物：注册到 DSH 模块加载器，id 与包名一致', () => {
  assert.match(text, /__ModuleLoader__/)
  assert.match(text, /id:\s*'dsh-workplan'/)
  assert.ok(statSync(new URL('../client.js', import.meta.url)).size < 200_000, '客户端产物不应超过 200KB')
})

test('界面产物：不依赖 ESM import/export（必须是经典脚本）', () => {
  assert.equal(/^\s*import\s+/m.test(text), false, '不允许出现 ESM import')
  assert.equal(/^\s*export\s+/m.test(text), false, '不允许出现 ESM export')
})

test('界面产物：注册主面板与侧边栏入口', () => {
  assert.match(text, /slots\.inject\('main'/)
  assert.match(text, /slots\.register\(\{[^}]*name:\s*'main'/)
  assert.match(text, /slots\.inject\('sidebar\.panellist'/)
  assert.match(text, /locale\??\.register\??\./)
})

test('界面产物：只读接口与控制接口路径正确', () => {
  assert.match(text, /\/dsh-workplan\/v9\/plans/)
  assert.match(text, /\/dsh-workplan\/v9\/control/)
})

test('界面产物：样式只用主题变量，不写死颜色为主色', () => {
  assert.match(text, /--dsw-alias-label-primary/)
  assert.match(text, /--dsw-alias-border-l1/)
  assert.match(text, /--dsw-alias-state-business-primary/)
  // 兜底色允许存在，但主色必须优先取主题变量
  const themeAt = text.indexOf('--dsw-alias-label-primary')
  const fallbackAt = text.indexOf('#101828')
  assert.ok(themeAt >= 0, '必须使用主题变量')
  assert.ok(fallbackAt < 0 || themeAt < fallbackAt, '主题变量必须写在兜底色之前')
})

test('界面产物：错误边界与刷新机制存在', () => {
  assert.match(text, /Guarded/)
  assert.match(text, /setInterval/)
  assert.match(text, /wp9-root/)
})
