// 10.0 P4 单测：配置、模型适配、持久化、能力探测。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { resolveConfig, fanoutConfigOf, guessLanguage, qualityPolicy } from '../lib/v10/config.js'
import { selectionOf, effortForTier, callModel10, modelCapabilities } from '../lib/v10/model.js'
import { Store10 } from '../lib/v10/store.js'
import { probeCapabilities, hostCapacity, capabilityNotes } from '../lib/v10/capabilities.js'
import { createPlan10 } from '../lib/v10/plan.js'

function triage() {
  return { kind: 'complex', confidence: 0.8, reason: 'test', source: 'rule' }
}

function plan() {
  return createPlan10({
    task: '任务',
    sessionId: 'session-1',
    cwd: '/tmp',
    packages: [{
      title: '一', goal: '做', inputs: [], deliverable: 'a.md', acceptance: ['存在'],
      quality: [], dependsOn: [], readOnly: false, workload: 'small', taskKind: 'doc',
      axis: 'none', expandPolicy: 'never', laneHints: [], effort: 'light', effortSource: 'rule',
    }],
    triage: triage(),
  })
}

test('配置：默认值、非法值回退、auto 并发', () => {
  const defaults = resolveConfig({})
  assert.equal(defaults.maxConcurrency, 'auto')
  assert.equal(defaults.qualityMode, 'balanced')
  assert.equal(defaults.fanout, 'auto')

  const bad = resolveConfig({ maxConcurrency: -3, qualityMode: '乱写', fanout: '乱写', language: '乱写', maxAttempts: 99 })
  assert.equal(bad.maxConcurrency, 'auto')
  assert.equal(bad.qualityMode, 'balanced')
  assert.equal(bad.fanout, 'auto')
  assert.equal(bad.language, 'auto')
  assert.equal(bad.maxAttempts, 5)

  const fixed = resolveConfig({ maxConcurrency: 3, maxTokens: 50_000, reserveTokens: 99_000 })
  assert.equal(fixed.maxConcurrency, 3)
  assert.ok(fixed.reserveTokens <= fixed.maxTokens)
})

test('配置：fanout off/aggressive 阈值不同；质量策略可区分', () => {
  assert.equal(Number.isFinite(fanoutConfigOf('off').minSpeedup), false)
  assert.ok(fanoutConfigOf('aggressive').minSpeedup < fanoutConfigOf('auto').minSpeedup)
  assert.equal(qualityPolicy('economy').maxAttempts, 1)
  assert.equal(qualityPolicy('quality').maxAttempts, 3)
  assert.equal(guessLanguage('中文任务', 'auto'), 'zh')
  assert.equal(guessLanguage('English task', 'auto'), 'en')
})

test('模型：选择读取、档位映射、能力探测', () => {
  const agent = { id: 'a', model: { current: () => ({ provider: 'deepseek', model: 'deepseek-v4', reasoningEffort: 'high' }) } }
  assert.deepEqual(selectionOf(agent), { provider: 'deepseek', model: 'deepseek-v4', reasoningEffort: 'high' })
  assert.equal(selectionOf(undefined), null)

  assert.equal(effortForTier('light', { provider: 'deepseek', model: 'x' }), 'low')
  assert.equal(effortForTier('heavy', { provider: 'deepseek', model: 'x' }), 'high')
  assert.equal(effortForTier('critical', { provider: 'deepseek', model: 'x' }), 'max')
  assert.equal(effortForTier('heavy', { provider: 'qwen', model: 'qwen3' }), 'medium')
  assert.equal(effortForTier('critical', { provider: 'qwen', model: 'qwen3' }), 'xhigh')
  assert.equal(modelCapabilities({ provider: 'qwen', model: 'qwen3' }).strongTier, 'heavy')
})

test('模型调用：流式成功、用量累加、取消不重试', async () => {
  const llm = {
    async *stream() {
      yield { type: 'text-delta', index: 0, text: '你好' }
      yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const result = await callModel10({
    ctx: { llm }, selection: { provider: 'deepseek', model: 'x' }, prompt: 'p', purpose: 'test',
  })
  assert.equal(result.ok, true)
  assert.equal(result.text, '你好')
  assert.equal(result.usage.inputTokens, 10)
  assert.equal(result.usage.outputTokens, 5)
  assert.equal(result.usage.cacheReadTokens, 2)
  assert.equal(result.requests, 1)

  const controller = new AbortController()
  controller.abort()
  const cancelled = await callModel10({
    ctx: { llm }, selection: { provider: 'deepseek', model: 'x' }, prompt: 'p', purpose: 'test', signal: controller.signal,
  })
  assert.equal(cancelled.ok, false)
  assert.equal(cancelled.stopReason, 'aborted')
})

test('模型调用：超时重试必须去掉推理等级、翻倍额度（真机 60s 超时的根因修复）', async () => {
  const seen = []
  let calls = 0
  const llm = {
    async *stream(request) {
      calls += 1
      seen.push({ reasoningEffort: request.reasoningEffort ?? null, maxTokens: request.maxTokens })
      if (calls === 1) {
        // 第一次：监听中止信号，被超时中断后抛错，不产出正文
        await new Promise((_, reject) => {
          request.signal.addEventListener('abort', () => reject(new Error('MODEL_TIMEOUT')), { once: true })
        })
        return
      }
      yield { type: 'text-delta', index: 0, text: '{"ok":1}' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const result = await callModel10({
    ctx: { llm }, selection: { provider: 'deepseek', model: 'x', reasoningEffort: 'high' },
    prompt: 'p', purpose: 'test', timeoutMs: 5000,
  })
  assert.equal(result.ok, true)
  assert.equal(calls, 2)
  assert.equal(seen[0].reasoningEffort, 'high')
  assert.equal(seen[1].reasoningEffort, null, '重试必须去掉推理等级，让正文优先')
  assert.ok(seen[1].maxTokens > seen[0].maxTokens, '重试必须翻倍额度')
})

test('持久化：保存/读取/索引/会话当前计划/事件/诊断', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp10-store-'))
  const store = new Store10(dir)
  const p = plan()
  store.save(p)
  const loaded = store.load(p.planId)
  assert.equal(loaded.planId, p.planId)
  assert.equal(loaded.nodes.length, 1)
  assert.equal(store.sessionPlan('session-1'), p.planId)
  assert.equal(store.loadBySession('session-1').planId, p.planId)
  assert.equal(store.list().length, 1)
  assert.equal(store.liveForSession('session-1').length, 1)

  store.appendEvent(p.planId, { kind: 'test' })
  store.appendEvent(p.planId, { kind: 'test2' })
  assert.equal(store.events(p.planId).length, 2)

  const diag = store.diagnostics()
  assert.equal(diag.files, 1)
  assert.equal(diag.broken, 0)
  writeFileSync(join(dir, 'plans', 'broken.json'), '{oops')
  const diag2 = store.diagnostics()
  assert.equal(diag2.broken, 1)
})

test('持久化：终态计划不再算 live；损坏档返回 null 不覆盖', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp10-store2-'))
  const store = new Store10(dir)
  const p = plan()
  store.save(p)
  p.state = 'done'
  store.save(p)
  assert.equal(store.liveForSession('session-1').length, 0)
  writeFileSync(join(dir, 'plans', 'bad.json'), 'not json')
  assert.equal(store.load('bad'), null)
})

test('能力探测：全能力/缺能力都给出明确布尔值和提示', () => {
  const full = {
    get: (key) => ({
      subagents: { startActivation() {}, capacityOf() { return { running: 2, limit: 8 } } },
      userQuestions: { ask() {} },
      sandbox: { confine() {} },
      workspaceChanges: { summary() {} },
    }[key]),
    llm: { stream() {} },
    systemPrompt: { section() { return () => {} } },
    tools: { register() { return () => {} } },
    webServer: { register() { return () => {} } },
  }
  const caps = probeCapabilities(full)
  assert.equal(caps.subagents, true)
  assert.equal(caps.capacity, true)
  assert.equal(caps.userQuestions, true)
  assert.equal(caps.sandbox, true)
  assert.equal(caps.workspaceChanges, true)
  assert.equal(caps.llm, true)

  const empty = {
    get: () => undefined,
    llm: {},
    systemPrompt: {},
    tools: {},
    webServer: {},
  }
  const none = probeCapabilities(empty)
  assert.equal(none.subagents, false)
  assert.equal(none.capacity, false)
  assert.ok(capabilityNotes(none).length >= 4)

  const agent = { id: 'a' }
  assert.equal(hostCapacity(full, agent, 'auto', 8), 6)
  assert.equal(hostCapacity(full, agent, 3, 8), 3)
  assert.equal(hostCapacity(empty, agent, 'auto', 8), 2)
})
