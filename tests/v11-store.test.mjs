// 11.2 旧计划兼容：不因为少字段/旧档位/旧只读矛盾而打不开。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Store10 } from '../lib/engine/store.js'

function oldPlan(overrides = {}) {
  return {
    schemaVersion: 11,
    planId: 'wp-old-0001',
    sessionId: 's-old',
    sourceMessageId: null,
    fingerprint: 'fp',
    cwd: '/tmp',
    task: '旧任务',
    intent: '旧任务',
    taskSummary: '旧任务',
    createdAt: 1,
    updatedAt: 1,
    state: 'blocked',
    nodes: [
      {
        id: 'P1',
        kind: 'package',
        parentId: null,
        title: '取数',
        goal: '取数',
        inputs: [],
        deliverable: '基线数据表（CSV 格式）',
        acceptance: [{ id: 'A1', text: '基线数据表文件存在' }],
        quality: [],
        dependsOn: [],
        readOnly: true,
        workload: 'medium',
        taskKind: 'data',
        axis: 'dataset',
        expandPolicy: 'never',
        laneHints: [],
        effort: 'heavy',
        effortSource: 'rule',
        budget: { maxTokens: 1000, reserveTokens: 0, reserved: 0, used: 0, estimated: 0, requests: 0, cacheRead: 0, cacheWrite: 0 },
        state: 'blocked',
        attempts: 2,
        repairs: 2,
        startedAt: null,
        finishedAt: null,
        report: null,
        verify: null,
        failure: null,
        nonce: 'N',
      },
    ],
    budget: { maxNodes: 24, maxRequests: 40, maxTokens: 120000, reserveTokens: 18000 },
    usage: { requests: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, estimatedTokens: 0 },
    triage: { kind: 'complex', confidence: 0.8, reason: 'old', source: 'rule' },
    notes: [],
    pendingQuestions: [],
    degradation: null,
    decisions: [],
    effortMode: 'adaptive',
    qualityMode: 'balanced',
    economyMode: false,
    legacy: true,
    ...overrides,
  }
}

test('旧计划：补齐 engineVersion/requirements/steps，旧三档映射到新五档', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp11-store-'))
  mkdirSync(join(dir, 'plans'), { recursive: true })
  writeFileSync(join(dir, 'plans/wp-old-0001.json'), JSON.stringify(oldPlan()))
  const store = new Store10(dir)
  const plan = store.load('wp-old-0001')
  assert.ok(plan)
  assert.equal(plan.engineVersion, '11.5.0')
  assert.deepEqual(plan.requirements, [])
  assert.deepEqual(plan.nodes[0].steps, [])
  assert.equal(plan.nodes[0].effort, 'high')
})

test('旧计划：只读与“文件存在”验收矛盾时，加载后自动改为可写', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp11-store2-'))
  mkdirSync(join(dir, 'plans'), { recursive: true })
  writeFileSync(join(dir, 'plans/wp-old-0001.json'), JSON.stringify(oldPlan()))
  const store = new Store10(dir)
  const plan = store.load('wp-old-0001')
  assert.equal(plan.nodes[0].readOnly, false)
})
