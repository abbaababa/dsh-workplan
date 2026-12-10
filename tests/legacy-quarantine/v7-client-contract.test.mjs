import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const client = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')

test('client preserves DSH slots, shared polling and friendly failure rendering', () => {
  for (const slot of ['main', 'sidebar.panellist', 'conversation.chat.turnTail', 'tool.call.toolview']) assert.match(client, new RegExp(slot.replaceAll('.', '\\.')))
  assert.match(client, /const planPolls = new Map\(\)/)
  assert.match(client, /setInterval\(entry\.run, 4000\)/)
  assert.match(client, /dsh-wp-session-\$\{plan\.sessionId\}/)
  assert.match(client, /components: \{ Collapse \}/)
  assert.doesNotMatch(client, /useRef|loadChartLib|console\.warn|HTTP \$\{/)
})

test('all thirteen generated host modules exactly match rewritten sources', () => {
  const names = ['adaptive-probe', 'budget', 'catalog', 'client', 'engine', 'errors', 'host', 'plan', 'quality', 'runtime', 'scheduler', 'store', 'usage']
  assert.equal(names.length, 13)
  for (const name of names) {
    const source = readFileSync(new URL(`../src/${name}.js`, import.meta.url), 'utf8')
    const built = readFileSync(new URL(`../lib/${name}.js`, import.meta.url), 'utf8')
    assert.equal(built, source, `${name} generated output is stale`)
  }
})
