// 10.0 P7 单测：9.1.0 旧档 → 10.0 迁移；旧档导入不覆盖新档。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { migrateLegacyPlan } from '../lib10/v10/migration.js'
import { Store10 } from '../lib10/v10/store.js'

const legacyPlan = {
  schemaVersion: 10,
  plan: {
    planId: 'wp-legacy-1',
    sessionId: 's-legacy',
    sourceMessageId: 'm1',
    fingerprint: 'fp',
    cwd: '/tmp',
    task: '旧任务',
    intent: '旧目标',
    taskSummary: '旧任务',
    createdAt: 100,
    updatedAt: 200,
    state: 'done',
    subtasks: [
      {
        id: 'T1', title: '取证', goal: '收集', inputs: ['a'], deliverable: '清单', acceptance: [{ id: 'A1', text: '覆盖' }],
        quality: ['可追溯'], dependsOn: [], kind: 'data', readOnly: true, nonce: 'NONCE1', workload: 'medium',
        effortTier: 'heavy', effortSource: 'rule',
      },
      {
        id: 'T2', title: '成稿', goal: '写', inputs: ['清单'], deliverable: 'report.md', acceptance: [{ id: 'A1', text: '存在' }],
        quality: [], dependsOn: ['T1'], kind: 'doc', readOnly: false, nonce: 'NONCE2', workload: 'small',
      },
    ],
    records: {
      T1: {
        subtaskId: 'T1', state: 'done', attempts: 1, repairs: 0, childId: 'c1', startedAt: 110, finishedAt: 120,
        report: { status: 'done', summary: '完成', acceptance: [{ id: 'A1', criterion: '覆盖', result: 'pass', evidence: '证据' }], artifacts: [], commands: [] },
        verify: { passed: true, checks: [], gaps: [] }, judge: null, failure: null,
      },
      T2: {
        subtaskId: 'T2', state: 'done', attempts: 1, repairs: 0, childId: 'c2', startedAt: 130, finishedAt: 140,
        report: { status: 'done', summary: '完成', acceptance: [], artifacts: [{ kind: 'file', ref: 'report.md', bytes: 3, sha256: null }], commands: [] },
      },
    },
    budget: { maxSubtasks: 12, maxRequests: 40, maxTokens: 120000, reserveTokens: 18000 },
    usage: { requests: 2, inputTokens: 10, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, estimatedTokens: 30 },
    triage: { kind: 'complex', confidence: 0.8, reason: 'x', source: 'model' },
    notes: ['旧备注'], pendingQuestions: [], degradation: null, effortMode: 'adaptive', qualityMode: 'balanced', economyMode: false,
  },
}

test('迁移：旧档 → v11，节点/状态/预算/证据都保留，默认 legacy 不展开', () => {
  const plan = migrateLegacyPlan(legacyPlan)
  assert.equal(plan.schemaVersion, 11)
  assert.equal(plan.planId, 'wp-legacy-1')
  assert.equal(plan.state, 'done')
  assert.equal(plan.legacy, true)
  assert.equal(plan.nodes.length, 2)
  assert.equal(plan.nodes[0].id, 'T1')
  assert.equal(plan.nodes[0].kind, 'package')
  assert.equal(plan.nodes[0].state, 'done')
  assert.equal(plan.nodes[0].axis, 'none')
  assert.equal(plan.nodes[0].expandPolicy, 'never')
  assert.equal(plan.nodes[0].report.status, 'done')
  assert.equal(plan.nodes[0].report.checks[0].evidence, '证据')
  assert.equal(plan.nodes[1].report.artifacts[0].path, 'report.md')
  assert.equal(plan.budget.maxNodes >= 24, true)
  assert.equal(plan.usage.requests, 2)
  assert.equal(plan.triage.kind, 'complex')
  assert.deepEqual(plan.notes, ['旧备注'])
})

test('迁移：坏档/空档返回 null，不抛', () => {
  assert.equal(migrateLegacyPlan(null), null)
  assert.equal(migrateLegacyPlan({}), null)
  assert.equal(migrateLegacyPlan({ plan: { planId: 'x', subtasks: [] } }), null)
  assert.equal(migrateLegacyPlan({ plan: { planId: '', subtasks: [{}] } }), null)
})

test('Store：importLegacy 导入旧档，已存在不覆盖，返回导入数量', () => {
  const source = mkdtempSync(join(tmpdir(), 'wp10-legacy-src-'))
  const target = mkdtempSync(join(tmpdir(), 'wp10-legacy-dst-'))
  writeFileSync(join(source, 'wp-legacy-1.json'), JSON.stringify(legacyPlan))
  writeFileSync(join(source, 'broken.json'), '{oops')
  const store = new Store10(target)
  assert.equal(store.importLegacy(source), 1)
  const loaded = store.load('wp-legacy-1')
  assert.equal(loaded.planId, 'wp-legacy-1')
  assert.equal(loaded.legacy, true)
  // 再导入一次：已存在，不重复导入
  assert.equal(store.importLegacy(source), 0)
  // 新档不被旧档覆盖
  loaded.task = '新任务'
  store.save(loaded)
  store.importLegacy(source)
  assert.equal(store.load('wp-legacy-1').task, '新任务')
})

test('Store：importLegacy 目录不存在时返回 0，不创建源目录', () => {
  const target = mkdtempSync(join(tmpdir(), 'wp10-legacy-none-'))
  const store = new Store10(target)
  assert.equal(store.importLegacy(join(target, 'missing')), 0)
  assert.equal(store.list().length, 0)
})
