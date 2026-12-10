// 9.1.0 第四次全量重写新增：期望值记账（effort-stats）与质量目标（qualityMode）。
//
// 只锁五件事，都是"数据不丢、坏档不崩、旧档能读"的底线：
//   1. 默认空账：没有文件时返回可直接使用的空统计，不抛错、不写盘；
//   2. 坏文件容错：坏 JSON / 非对象 / 坏条目一律 normalizeEffortStats 兜底；
//   3. 读写往返：合法统计落盘后原样读回（schemaVersion / buckets / updatedAt 一处不丢）；
//   4. 原子写：写完不留 .tmp-* 临时文件，失败也清理干净；
//   5. qualityMode 默认 balanced，旧 v10 档缺字段与 v9 旧档都能读，子任务可选档位字段可往返。
//
// 为什么必须测：统计文件坏掉若抛异常会阻断整个计划执行；qualityMode 若读丢，
// 期望值选档会悄悄回到默认目标，用户看到的"省钱/高质量"选择凭空消失且不报任何错。

import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createPlan, planFromFile, planToFile } from '../lib/plan/plan.js'
import { PlanStore, loadEffortStats as loadStatsAt, saveEffortStats as saveStatsAt } from '../lib/persist/store.js'

function freshRoot() {
  const base = mkdtempSync(join(tmpdir(), 'wp91-stats-'))
  const root = join(base, 'v10')
  return {
    base,
    root,
    statsFile: join(root, 'effort-stats.json'),
    cleanup() {
      rmSync(base, { recursive: true, force: true })
    },
  }
}

function subtask(overrides = {}) {
  return {
    id: 'T1',
    title: '整理清单',
    goal: '把文件清单整理成表格。',
    inputs: [],
    deliverable: '清单.md',
    acceptance: [{ id: 'A1', text: '列出全部文件' }],
    quality: ['只读'],
    dependsOn: [],
    kind: 'analysis',
    readOnly: true,
    workload: 'small',
    ...overrides,
  }
}

function makePlan(overrides = {}) {
  return createPlan({
    task: '把目录里的文件整理成清单',
    intent: '整理清单',
    subtasks: [subtask()],
    triage: { kind: 'complex', confidence: 1, reason: '测试', source: 'rule' },
    now: 1_700_000_000_000,
    ...overrides,
  })
}

function legacyFile(overrides = {}) {
  return {
    schemaVersion: 9,
    plan: {
      planId: 'wp-legacy-stats-01',
      sessionId: 'session-old',
      task: '旧计划：整理文档',
      intent: '整理文档',
      createdAt: 1_600_000_000_000,
      updatedAt: 1_600_000_100_000,
      state: 'running',
      subtasks: [{ id: 'T1', title: '列清单', goal: '把文件列出来。', acceptance: [{ id: 'A1', text: '列出至少 3 条' }], dependsOn: [] }],
      records: { T1: { state: 'done', attempts: 1 } },
      budget: { maxSubtasks: 12, maxRequests: 40, maxTokens: 120_000, reserveTokens: 18_000 },
      usage: { requests: 2, inputTokens: 100, outputTokens: 50 },
      triage: { kind: 'complex', confidence: 0.8, reason: '旧计划', source: 'rule' },
      ...overrides,
    },
  }
}

// ————————————————————————— ① 默认空账 —————————————————————————

test('默认空账：文件不存在时返回可直接使用的空统计，不抛错也不写盘', () => {
  const tmp = freshRoot()
  try {
    const store = new PlanStore({ dir: tmp.root })
    let stats
    assert.doesNotThrow(() => {
      stats = store.loadEffortStats()
    })
    assert.equal(stats.schemaVersion, 1)
    assert.deepEqual(stats.buckets, {})
    assert.ok(typeof stats.updatedAt === 'number' && Number.isFinite(stats.updatedAt) && stats.updatedAt > 0)
    assert.equal(existsSync(tmp.statsFile), false, '只读默认空账不能凭空建文件')
    assert.deepEqual(store.errors(), [], '文件不存在不是错误')

    // 模块级入口同样可用，且与实例方法同源
    const direct = loadStatsAt(tmp.root)
    assert.equal(direct.schemaVersion, 1)
    assert.deepEqual(direct.buckets, {})
  } finally {
    tmp.cleanup()
  }
})

// ————————————————————————— ② 坏文件容错 —————————————————————————

test('坏文件容错：坏 JSON / 非对象 / 是目录都返回空账，绝不抛异常', () => {
  const tmp = freshRoot()
  try {
    mkdirSync(tmp.root, { recursive: true })
    const store = new PlanStore({ dir: tmp.root })

    writeFileSync(tmp.statsFile, '{ 这不是 JSON', 'utf8')
    assert.doesNotThrow(() => store.loadEffortStats())
    assert.deepEqual(store.loadEffortStats().buckets, {})
    assert.ok(
      store.errors().some((entry) => entry.scope === 'effort-stats'),
      '坏文件必须留下可读错误记录',
    )

    writeFileSync(tmp.statsFile, JSON.stringify([1, 2, 3]), 'utf8')
    assert.deepEqual(store.loadEffortStats().buckets, {}, '数组不是统计对象，按空账处理')

    rmSync(tmp.statsFile, { force: true })
    mkdirSync(tmp.statsFile)
    assert.doesNotThrow(() => store.loadEffortStats())
    assert.deepEqual(store.loadEffortStats().buckets, {}, '读目录失败也只能降级为空账')
  } finally {
    tmp.cleanup()
  }
})

test('坏条目兜底：只丢非法桶，合法桶与 updatedAt 原样保留', () => {
  const tmp = freshRoot()
  try {
    mkdirSync(tmp.root, { recursive: true })
    writeFileSync(
      tmp.statsFile,
      JSON.stringify({
        schemaVersion: 1,
        updatedAt: 123,
        buckets: {
          'code|0': { success: 3, fail: 1 },
          'doc|-1': { success: '不是数字', fail: 2 },
          bad: { success: -1, fail: 2 },
          'data|2': { success: 1.9, fail: 0.2 },
          'mixed|1': null,
        },
      }),
      'utf8',
    )

    const stats = new PlanStore({ dir: tmp.root }).loadEffortStats()
    assert.equal(stats.schemaVersion, 1)
    assert.equal(stats.updatedAt, 123, '合法 updatedAt 必须保留')
    assert.deepEqual(stats.buckets, {
      'code|0': { success: 3, fail: 1 },
      'data|2': { success: 1, fail: 0 },
    })
  } finally {
    tmp.cleanup()
  }
})

// ————————————————————————— ③ 读写往返 —————————————————————————

test('读写往返：统计落盘后原样读回，文件就在 v10 根目录（与 plans/ 同级）', () => {
  const tmp = freshRoot()
  try {
    const stats = {
      schemaVersion: 1,
      updatedAt: 1_700_000_500_000,
      buckets: {
        'code|0': { success: 2, fail: 1 },
        'doc|-1': { success: 0, fail: 4 },
      },
    }
    const store = new PlanStore({ dir: tmp.root })
    const saved = store.saveEffortStats(stats)
    assert.equal(saved.ok, true, saved.ok ? '' : saved.error.message)
    assert.equal(existsSync(tmp.statsFile), true)
    assert.equal(existsSync(join(tmp.root, 'plans')), false, '统计文件不依赖 plans/ 目录')

    assert.deepEqual(JSON.parse(readFileSync(tmp.statsFile, 'utf8')), stats)
    assert.deepEqual(store.loadEffortStats(), stats)

    // 模块级入口读写同一路径
    assert.deepEqual(loadStatsAt(tmp.root), stats)
    const again = saveStatsAt({ ...stats, updatedAt: 1_700_000_600_000 }, tmp.root)
    assert.equal(again.ok, true)
    assert.equal(new PlanStore({ dir: tmp.root }).loadEffortStats().updatedAt, 1_700_000_600_000)
  } finally {
    tmp.cleanup()
  }
})

test('保存前再规范化：脏条目丢弃、桶上限 5000，且自动建目录', () => {
  const tmp = freshRoot()
  try {
    const buckets = {}
    for (let index = 0; index < 5_001; index += 1) buckets[`kind${index}|0`] = { success: 1, fail: 0 }
    buckets['bad|0'] = { success: 'x', fail: 1 }

    const store = new PlanStore({ dir: tmp.root })
    const saved = store.saveEffortStats({ schemaVersion: 1, updatedAt: 9, buckets })
    assert.equal(saved.ok, true, saved.ok ? '' : saved.error.message)
    assert.equal(existsSync(tmp.root), true, '父目录必须自动创建')

    const loaded = store.loadEffortStats()
    assert.equal(loaded.updatedAt, 9)
    assert.equal(Object.keys(loaded.buckets).length, 5_000, '最多只保留 5000 个桶')
    assert.equal(loaded.buckets['bad|0'], undefined, '坏条目不许落盘')
  } finally {
    tmp.cleanup()
  }
})

// ————————————————————————— ④ 原子写不留临时文件 —————————————————————————

test('原子写：成功与失败都不留 .tmp-* 临时文件', () => {
  const tmp = freshRoot()
  try {
    // 成功路径：连续保存，目录里只应有正式文件
    const store = new PlanStore({ dir: tmp.root })
    for (let index = 0; index < 3; index += 1) {
      assert.equal(store.saveEffortStats({ schemaVersion: 1, updatedAt: index + 1, buckets: {} }).ok, true)
    }
    assert.deepEqual(
      readdirSync(tmp.root).filter((name) => name.includes('.tmp-')),
      [],
      '成功保存不许留下临时文件',
    )

    // 失败路径：把目标路径变成目录，rename 必然失败；失败后也必须清理临时文件
    const blocked = freshRoot()
    try {
      mkdirSync(blocked.root, { recursive: true })
      mkdirSync(blocked.statsFile)
      const failed = new PlanStore({ dir: blocked.root }).saveEffortStats({
        schemaVersion: 1,
        updatedAt: 1,
        buckets: { 'code|0': { success: 1, fail: 0 } },
      })
      assert.equal(failed.ok, false)
      assert.equal(failed.error.code, 'STORE_IO')
      assert.deepEqual(
        readdirSync(blocked.root).filter((name) => name.includes('.tmp-')),
        [],
        '失败后临时文件必须被清理',
      )
    } finally {
      blocked.cleanup()
    }
  } finally {
    tmp.cleanup()
  }
})

// ————————————————————————— ⑤ qualityMode 与旧档升级 —————————————————————————

test('qualityMode：默认 balanced，显式 quality/economy 原样写入，脏值回落默认', () => {
  assert.equal(makePlan().qualityMode, 'balanced', '默认按均衡目标')
  assert.equal(makePlan({ qualityMode: 'quality' }).qualityMode, 'quality')
  assert.equal(makePlan({ qualityMode: 'economy' }).qualityMode, 'economy')
  assert.equal(makePlan({ qualityMode: 'turbo' }).qualityMode, 'balanced', '不认识的模式回落默认')

  const plan = makePlan({ qualityMode: 'economy' })
  const revived = planFromFile(JSON.parse(JSON.stringify(planToFile(plan))))
  assert.equal(revived.ok, true, revived.ok ? '' : revived.error.message)
  assert.equal(revived.value.qualityMode, 'economy', '落档再读回不能丢质量目标')
})

test('旧 v10 档缺 qualityMode 与子任务可选档位字段：补默认、不拒载', () => {
  const plan = makePlan()
  const body = JSON.parse(JSON.stringify(planToFile(plan)))
  delete body.plan.qualityMode
  const loaded = planFromFile(body)
  assert.equal(loaded.ok, true, loaded.ok ? '' : loaded.error.message)
  assert.equal(loaded.value.qualityMode, 'balanced', '旧档缺字段补均衡默认')

  const dirty = JSON.parse(JSON.stringify(planToFile(plan)))
  dirty.plan.qualityMode = 'turbo'
  const fixed = planFromFile(dirty)
  assert.equal(fixed.ok, true)
  assert.equal(fixed.value.qualityMode, 'balanced')
})

test('v9 旧档升级：qualityMode 补 balanced，子任务可选档位字段可缺省', () => {
  const loaded = planFromFile(legacyFile())
  assert.equal(loaded.ok, true, loaded.ok ? '' : loaded.error.message)
  assert.equal(loaded.value.qualityMode, 'balanced')
  const only = loaded.value.subtasks[0]
  assert.equal(only.effortConsensus, undefined)
  assert.equal(only.effortConfidence, undefined)
  assert.equal(only.effortCost, undefined)
  assert.equal(only.effortHint, undefined)
})

test('子任务可选档位字段：合法值 JSON 往返一致，非法值被丢弃', () => {
  const plan = makePlan({
    subtasks: [
      subtask({
        effortConsensus: 'heavy',
        effortConfidence: 0.87,
        effortCost: 4_200,
        effortHint: { tier: 'heavy', confidence: 0.6 },
      }),
    ],
  })
  const revived = planFromFile(JSON.parse(JSON.stringify(planToFile(plan))))
  assert.equal(revived.ok, true, revived.ok ? '' : revived.error.message)
  assert.deepEqual(revived.value.subtasks[0], plan.subtasks[0])
  assert.deepEqual(revived.value.subtasks[0].effortHint, { tier: 'heavy', confidence: 0.6 })

  const dirty = JSON.parse(JSON.stringify(planToFile(plan)))
  dirty.plan.subtasks[0].effortConsensus = 'ultra'
  dirty.plan.subtasks[0].effortConfidence = '很高'
  dirty.plan.subtasks[0].effortCost = -1
  dirty.plan.subtasks[0].effortHint = { tier: 'nope', confidence: 1 }
  const cleaned = planFromFile(dirty)
  assert.equal(cleaned.ok, true)
  assert.equal(cleaned.value.subtasks[0].effortConsensus, undefined)
  assert.equal(cleaned.value.subtasks[0].effortConfidence, undefined)
  assert.equal(cleaned.value.subtasks[0].effortCost, undefined)
  assert.equal(cleaned.value.subtasks[0].effortHint, undefined)
})
