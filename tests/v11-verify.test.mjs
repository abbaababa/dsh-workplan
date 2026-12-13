// 11.1 结构化核验：文件/包含/字数/JSON 键由插件亲自跑，不靠子代理自述。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { runAcceptanceCheck, verifyNode } from '../lib/engine/verify.js'

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'wp11-verify-'))
}

function node(overrides = {}) {
  return {
    id: 'P1',
    kind: 'package',
    parentId: null,
    title: '写报告',
    goal: '写报告',
    inputs: [],
    deliverable: 'out/report.md',
    acceptance: [],
    quality: [],
    dependsOn: [],
    readOnly: false,
    workload: 'medium',
    taskKind: 'doc',
    steps: [],
    effort: 'high',
    effortReason: '',
    effortSource: 'model',
    budget: { maxTokens: 1000, reserveTokens: 0, reserved: 0, used: 0, estimated: 0, requests: 0, cacheRead: 0, cacheWrite: 0 },
    state: 'judging',
    attempts: 1,
    repairs: 0,
    startedAt: null,
    finishedAt: null,
    report: null,
    verify: null,
    failure: null,
    nonce: 'N',
    ...overrides,
  }
}

function report(overrides = {}) {
  return {
    status: 'done',
    summary: '完成',
    checks: [],
    artifacts: [],
    commands: [],
    openQuestions: [],
    question: null,
    options: [],
    ...overrides,
  }
}

test('file 检查：存在/非空/最小字节都按真实文件判', () => {
  const cwd = tempDir()
  mkdirSync(join(cwd, 'out'), { recursive: true })
  writeFileSync(join(cwd, 'out/report.md'), '你好世界')
  assert.equal(runAcceptanceCheck({ kind: 'file', path: 'out/report.md', minBytes: 4 }, cwd).result, 'pass')
  assert.equal(runAcceptanceCheck({ kind: 'file', path: 'out/report.md', minBytes: 999 }, cwd).result, 'fail')
  assert.equal(runAcceptanceCheck({ kind: 'file', path: 'out/none.md' }, cwd).result, 'fail')
})

test('contains/absent：按真实文本判，不认子代理口供', () => {
  const cwd = tempDir()
  mkdirSync(join(cwd, 'out'), { recursive: true })
  writeFileSync(join(cwd, 'out/report.md'), '北京和上海都堵车')
  assert.equal(runAcceptanceCheck({ kind: 'contains', path: 'out/report.md', text: '北京' }, cwd).result, 'pass')
  assert.equal(runAcceptanceCheck({ kind: 'contains', path: 'out/report.md', text: '广州' }, cwd).result, 'fail')
  assert.equal(runAcceptanceCheck({ kind: 'absent', path: 'out/report.md', text: '广州' }, cwd).result, 'pass')
})

test('chars/lines/json_keys：字数、非空行、JSON 顶层键', () => {
  const cwd = tempDir()
  mkdirSync(join(cwd, 'out'), { recursive: true })
  writeFileSync(join(cwd, 'out/report.md'), '一二三四\n\n五六\n')
  assert.equal(runAcceptanceCheck({ kind: 'chars', path: 'out/report.md', min: 6, max: 6 }, cwd).result, 'pass')
  assert.equal(runAcceptanceCheck({ kind: 'lines', path: 'out/report.md', min: 2, max: 2 }, cwd).result, 'pass')
  writeFileSync(join(cwd, 'out/data.json'), '{"a":1,"b":2}')
  assert.equal(runAcceptanceCheck({ kind: 'json_keys', path: 'out/data.json', keys: ['a', 'b'] }, cwd).result, 'pass')
  assert.equal(runAcceptanceCheck({ kind: 'json_keys', path: 'out/data.json', keys: ['c'] }, cwd).result, 'fail')
})

test('words：英文单词数按空白分词', () => {
  const cwd = tempDir()
  mkdirSync(join(cwd, 'out'), { recursive: true })
  writeFileSync(join(cwd, 'out/en.md'), 'hello brave new world')
  assert.equal(runAcceptanceCheck({ kind: 'words', path: 'out/en.md', min: 4, max: 4 }, cwd).result, 'pass')
  assert.equal(runAcceptanceCheck({ kind: 'words', path: 'out/en.md', min: 5, max: 9 }, cwd).result, 'fail')
})

test('路径越界一律失败，不读计划目录外的文件', () => {
  const cwd = tempDir()
  assert.equal(runAcceptanceCheck({ kind: 'file', path: '../secret.txt' }, cwd).result, 'fail')
  assert.equal(runAcceptanceCheck({ kind: 'file', path: '/etc/passwd' }, cwd).result, 'fail')
})

test('符号链接指向目录外时也失败，不能借链接绕过路径约束', () => {
  const cwd = tempDir()
  mkdirSync(join(cwd, 'out'), { recursive: true })
  symlinkSync('/etc/passwd', join(cwd, 'out/link.txt'))
  assert.equal(runAcceptanceCheck({ kind: 'file', path: 'out/link.txt' }, cwd).result, 'fail')
})

test('verifyNode：结构化通过时，子代理没写 checks 也算通过', () => {
  const cwd = tempDir()
  mkdirSync(join(cwd, 'out'), { recursive: true })
  writeFileSync(join(cwd, 'out/report.md'), '一二三四')
  const target = node({
    acceptance: [
      { id: 'A1', text: '报告存在', check: { kind: 'file', path: 'out/report.md', minBytes: 1 } },
      { id: 'A2', text: '四个汉字', check: { kind: 'chars', path: 'out/report.md', min: 4, max: 4 } },
    ],
  })
  const outcome = verifyNode(target, report(), { cwd })
  assert.equal(outcome.passed, true)
  assert.equal(outcome.checks.length, 2)
})

test('verifyNode：人工验收没有 checks 回应就失败', () => {
  const cwd = tempDir()
  const target = node({ acceptance: [{ id: 'A1', text: '内容通俗易懂' }] })
  const outcome = verifyNode(target, report(), { cwd })
  assert.equal(outcome.passed, false)
  assert.match(outcome.gaps.join('；'), /没有回应/)
})

test('verifyNode：交卷状态不是 done 一律失败', () => {
  const cwd = tempDir()
  const outcome = verifyNode(node(), report({ status: 'partial' }), { cwd })
  assert.equal(outcome.passed, false)
})
