// 9.1.0 存储层测试：原子写、索引对账、坏档隔离、会话状态、v9 只读兼容。
// 只看对外行为：所有断言都落到"计划文件 / 索引文件 / 返回值 / 错误列表"上。

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createPlan } from '../lib/plan/plan.js'
import { PlanStore } from '../lib/persist/store.js'

function freshRoot() {
  const base = mkdtempSync(join(tmpdir(), 'wp91-store-'))
  return {
    base,
    root: join(base, 'v10'),
    plans: join(base, 'v10', 'plans'),
    index: join(base, 'v10', 'plans', 'index.json'),
    sessionState: join(base, 'v10', 'session-state.json'),
    legacyIndex: join(base, 'v9', 'plans', 'index.json'),
    cleanup() {
      rmSync(base, { recursive: true, force: true })
    },
  }
}

function makePlan(overrides = {}) {
  return createPlan({
    task: overrides.task ?? '把计划存储重写成 9.1.0 的原子实现',
    intent: overrides.intent ?? '重写计划存储',
    subtasks: [
      {
        id: 'T1',
        title: '读契约',
        goal: '读契约。',
        inputs: [],
        deliverable: '笔记',
        acceptance: [{ id: 'A1', text: '读完' }],
        quality: [],
        dependsOn: [],
        kind: 'analysis',
        readOnly: true,
      },
      {
        id: 'T2',
        title: '写实现',
        goal: '写实现。',
        inputs: [],
        deliverable: 'store.ts',
        acceptance: [{ id: 'A1', text: '通过类型检查' }],
        quality: [],
        dependsOn: ['T1'],
        kind: 'code',
        readOnly: false,
      },
    ],
    triage: { kind: 'complex', confidence: 1, reason: '架构重写', source: 'rule' },
    planId: overrides.planId,
    sessionId: overrides.sessionId ?? 'session-a',
  })
}

function readIndex(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

function writeIndex(path, plans) {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, `${JSON.stringify({ version: 10, savedAt: Date.now(), plans }, null, 1)}\n`, 'utf8')
}

function indexRow(plan, overrides = {}) {
  return {
    planId: plan.planId,
    sessionId: plan.sessionId,
    task: plan.intent,
    state: plan.state,
    done: 0,
    total: plan.subtasks.length,
    updatedAt: plan.updatedAt,
    ...overrides,
  }
}

test('保存 / 读取 / 列表：索引行与计划文件一致，且不留临时文件', () => {
  const tmp = freshRoot()
  try {
    const store = new PlanStore({ dir: tmp.root })
    const plan = makePlan({ planId: 'wp-save-0001' })
    plan.records.T1.state = 'done'
    plan.records.T2.state = 'blocked'
    plan.state = 'blocked'
    plan.updatedAt = 1796884000000

    const saved = store.save(plan)
    assert.equal(saved.ok, true, '保存必须成功')

    const loaded = store.load(plan.planId)
    assert.equal(loaded.ok, true)
    assert.equal(loaded.value.planId, plan.planId)
    assert.equal(loaded.value.sessionId, 'session-a')
    assert.deepEqual(
      loaded.value.subtasks.map((item) => item.id),
      ['T1', 'T2'],
    )
    assert.equal(loaded.value.records.T1.state, 'done')

    const rows = store.list()
    assert.equal(rows.length, 1)
    assert.deepEqual(rows[0], {
      planId: 'wp-save-0001',
      sessionId: 'session-a',
      task: plan.intent,
      state: 'blocked',
      done: 1,
      total: 2,
      updatedAt: 1796884000000,
    })
    assert.equal(rows[0].legacy, undefined, 'v10 行不带 legacy 标记')

    const onDisk = readIndex(tmp.index)
    assert.equal(onDisk.version, 10)
    assert.equal(onDisk.plans.length, 1)
    assert.deepEqual(onDisk.plans[0], rows[0], '索引必须写的是计划文件真相')

    const planFile = JSON.parse(readFileSync(join(tmp.plans, 'wp-save-0001.json'), 'utf8'))
    assert.equal(planFile.schemaVersion, 10)
    assert.equal(planFile.plan.state, 'blocked')

    assert.deepEqual(
      readdirSync(tmp.plans).filter((name) => name.includes('.tmp-')),
      [],
      '不许留下临时文件',
    )

    assert.equal(store.latestForSession('session-a').planId, plan.planId)
    assert.equal(store.latestForSession('session-other'), null)
  } finally {
    tmp.cleanup()
  }
})

test('索引行与计划文件不一致时：list() 以文件为准修正并写回索引', () => {
  const tmp = freshRoot()
  try {
    const store = new PlanStore({ dir: tmp.root })
    const plan = makePlan({ planId: 'wp-reconcile-0001' })
    plan.updatedAt = 1796884111111
    assert.equal(store.save(plan).ok, true)

    // 模拟现场病根：索引里的 state / done / total / updatedAt / task / sessionId 全都跟文件不一致
    writeIndex(tmp.index, [
      {
        planId: plan.planId,
        sessionId: null,
        task: '伪造的任务',
        state: 'done',
        done: 9,
        total: 9,
        updatedAt: 1234,
      },
    ])

    const rows = store.list()
    assert.equal(rows.length, 1)
    assert.equal(rows[0].state, 'draft', 'state 必须来自计划文件')
    assert.equal(rows[0].done, 0)
    assert.equal(rows[0].total, 2)
    assert.equal(rows[0].updatedAt, 1796884111111)
    assert.equal(rows[0].sessionId, 'session-a')
    assert.equal(rows[0].task, plan.intent)

    const writtenBack = readIndex(tmp.index)
    assert.deepEqual(writtenBack.plans[0], rows[0], '对账结果必须写回索引')
  } finally {
    tmp.cleanup()
  }
})

test('索引行缺字段（只校验过 planId 的旧病根）→ list() 按计划文件重建', () => {
  const tmp = freshRoot()
  try {
    const store = new PlanStore({ dir: tmp.root })
    const plan = makePlan({ planId: 'wp-thin-0001' })
    plan.updatedAt = 1796884222222
    assert.equal(store.save(plan).ok, true)

    // 只有 planId/sessionId/task/updatedAt：state/done/total 全缺失，不能信任
    writeIndex(tmp.index, [
      { planId: plan.planId, sessionId: 'session-a', task: plan.intent, updatedAt: plan.updatedAt },
    ])

    const rows = store.list()
    assert.equal(rows.length, 1)
    assert.equal(rows[0].state, 'draft')
    assert.equal(rows[0].total, 2)
    assert.equal(readIndex(tmp.index).plans[0].total, 2)
  } finally {
    tmp.cleanup()
  }
})

test('索引文件损坏（非 JSON）→ list() 从计划文件重建，不崩也不丢计划', () => {
  const tmp = freshRoot()
  try {
    const store = new PlanStore({ dir: tmp.root })
    const first = makePlan({ planId: 'wp-a-0001', task: '任务一' })
    const second = makePlan({ planId: 'wp-b-0002', task: '任务二' })
    assert.equal(store.save(first).ok, true)
    assert.equal(store.save(second).ok, true)

    writeFileSync(tmp.index, '{ 这不是 JSON', 'utf8')

    const rows = store.list()
    assert.equal(rows.length, 2)
    assert.deepEqual(rows.map((row) => row.planId).sort(), ['wp-a-0001', 'wp-b-0002'])
    assert.equal(readIndex(tmp.index).plans.length, 2, '重建后的索引必须可用')
  } finally {
    tmp.cleanup()
  }
})

test('索引里凭空多出的行（文件已不存在）会被 list() 清理', () => {
  const tmp = freshRoot()
  try {
    const store = new PlanStore({ dir: tmp.root })
    const plan = makePlan({ planId: 'wp-real-0001' })
    assert.equal(store.save(plan).ok, true)

    writeIndex(tmp.index, [indexRow(plan), { ...indexRow(plan), planId: 'wp-ghost-0001' }])

    const rows = store.list()
    assert.deepEqual(rows.map((row) => row.planId), ['wp-real-0001'])
    assert.deepEqual(
      readIndex(tmp.index).plans.map((row) => row.planId),
      ['wp-real-0001'],
    )
  } finally {
    tmp.cleanup()
  }
})

test('坏计划文件：load 报 STORE_CORRUPT，list() 跳过它但不连累好计划', () => {
  const tmp = freshRoot()
  try {
    const store = new PlanStore({ dir: tmp.root })
    const good = makePlan({ planId: 'wp-good-0001' })
    assert.equal(store.save(good).ok, true)
    mkdirSync(tmp.plans, { recursive: true })
    writeFileSync(join(tmp.plans, 'wp-broken-0001.json'), '{ 不是 JSON', 'utf8')
    // 结构损坏（v10 但没有子任务）
    writeFileSync(
      join(tmp.plans, 'wp-shape-0002.json'),
      JSON.stringify({ schemaVersion: 10, plan: { planId: 'wp-shape-0002' } }),
      'utf8',
    )

    const broken = store.load('wp-broken-0001')
    assert.equal(broken.ok, false)
    assert.equal(broken.error.code, 'STORE_CORRUPT')
    const shape = store.load('wp-shape-0002')
    assert.equal(shape.ok, false)
    assert.equal(shape.error.code, 'STORE_CORRUPT')

    const rows = store.list()
    assert.deepEqual(rows.map((row) => row.planId), ['wp-good-0001'])

    const missing = store.load('wp-nope-0009')
    assert.equal(missing.ok, false)
    assert.equal(missing.error.code, 'PLAN_NOT_FOUND')
    assert.equal(store.load('../etc/passwd').error.code, 'PLAN_NOT_FOUND')
  } finally {
    tmp.cleanup()
  }
})

test('remove：只删自己，绝不把别的计划一起丢（缓存为空也不写空索引）', () => {
  const tmp = freshRoot()
  try {
    const store = new PlanStore({ dir: tmp.root })
    const a = makePlan({ planId: 'wp-keep-a-0001', task: '保留 A' })
    const b = makePlan({ planId: 'wp-drop-b-0002', task: '删除 B' })
    const c = makePlan({ planId: 'wp-keep-c-0003', task: '保留 C' })
    for (const plan of [a, b, c]) assert.equal(store.save(plan).ok, true)
    store.appendEvent(b.planId, { kind: 'before-remove' })

    const removed = store.remove(b.planId)
    assert.equal(removed.ok, true)
    assert.deepEqual(
      store.list().map((row) => row.planId).sort(),
      ['wp-keep-a-0001', 'wp-keep-c-0003'],
    )
    assert.deepEqual(
      readIndex(tmp.index).plans.map((row) => row.planId).sort(),
      ['wp-keep-a-0001', 'wp-keep-c-0003'],
    )
    assert.equal(store.load(b.planId).ok, false)
    assert.equal(existsSync(join(tmp.plans, 'wp-drop-b-0002.events.jsonl')), false, '事件日志一并删除')

    // 删不存在的计划：幂等，且不能影响别人
    assert.equal(store.remove('wp-ghost-0009').ok, true)
    assert.equal(store.list().length, 2)
  } finally {
    tmp.cleanup()
  }
})

test('save 拒绝非 10 版计划，且不落盘、不动索引', () => {
  const tmp = freshRoot()
  try {
    const store = new PlanStore({ dir: tmp.root })
    const legacy = { ...makePlan({ planId: 'wp-v9-0001' }), schemaVersion: 9 }
    const saved = store.save(legacy)
    assert.equal(saved.ok, false)
    assert.equal(saved.error.code, 'STORE_IO')
    assert.equal(existsSync(join(tmp.plans, 'wp-v9-0001.json')), false)
    assert.deepEqual(store.list(), [])
  } finally {
    tmp.cleanup()
  }
})

test('索引写入失败不被吞：save 明确返回 STORE_IO，并记录到错误列表', () => {
  const tmp = freshRoot()
  try {
    const store = new PlanStore({ dir: tmp.root })
    const plan = makePlan({ planId: 'wp-indexfail-0001' })
    mkdirSync(tmp.plans, { recursive: true })
    // 把索引路径变成目录：rename 永远失败，重试一次仍失败
    mkdirSync(tmp.index)

    const saved = store.save(plan)
    assert.equal(saved.ok, false, '索引写失败绝不允许报成功')
    assert.equal(saved.error.code, 'STORE_IO')
    assert.match(saved.error.message, /索引/)
    assert.equal(existsSync(join(tmp.plans, 'wp-indexfail-0001.json')), true, '计划文件本身已写好')
    assert.equal(
      store.errors().some((entry) => entry.scope === 'index'),
      true,
      '失败必须进内存错误列表',
    )
  } finally {
    tmp.cleanup()
  }
})

test('计划文件写失败返回 STORE_IO（改名落不下去就不算保存）', () => {
  const tmp = freshRoot()
  try {
    const store = new PlanStore({ dir: tmp.root })
    mkdirSync(tmp.plans, { recursive: true })
    mkdirSync(join(tmp.plans, 'wp-block-0001.json'))

    const saved = store.save(makePlan({ planId: 'wp-block-0001' }))
    assert.equal(saved.ok, false)
    assert.equal(saved.error.code, 'STORE_IO')
    assert.match(saved.error.message, /写计划文件/)
    assert.equal(
      store.errors().some((entry) => entry.scope === 'plan' && entry.planId === 'wp-block-0001'),
      true,
      '写计划失败必须进内存错误列表（不静默丢）',
    )
    assert.equal(existsSync(tmp.index), false, '计划文件都没写成功，不应该产生索引')
  } finally {
    tmp.cleanup()
  }
})

test('索引不可写时 list() 仍返回计划文件真相，不抛异常（失败只记录）', () => {
  const tmp = freshRoot()
  try {
    const store = new PlanStore({ dir: tmp.root })
    const plan = makePlan({ planId: 'wp-ro-0001' })
    assert.equal(store.save(plan).ok, true)

    // 把索引换成一个目录：之后每次写索引都会失败
    rmSync(tmp.index, { force: true })
    mkdirSync(tmp.index)

    const rows = store.list()
    assert.equal(rows.length, 1)
    assert.equal(rows[0].planId, plan.planId)
    assert.equal(rows[0].state, 'draft')
    assert.equal(rows[0].total, 2)
    assert.equal(
      store.errors().some((entry) => entry.scope === 'index'),
      true,
      '索引写不进去必须记录，不能假装没事',
    )
  } finally {
    tmp.cleanup()
  }
})

test('appendEvent：追加 JSONL 成功；失败不抛但记录到内存错误列表', () => {
  const tmp = freshRoot()
  try {
    const store = new PlanStore({ dir: tmp.root })
    const plan = makePlan({ planId: 'wp-event-0001' })
    assert.equal(store.save(plan).ok, true)

    store.appendEvent(plan.planId, { kind: 'one' })
    store.appendEvent(plan.planId, { kind: 'two', detail: { ok: true } })
    const lines = readFileSync(join(tmp.plans, 'wp-event-0001.events.jsonl'), 'utf8')
      .trim()
      .split('\n')
    assert.equal(lines.length, 2, '两次追加必须变成两行，不能覆盖')
    assert.equal(JSON.parse(lines[0]).kind, 'one')
    assert.equal(typeof JSON.parse(lines[1]).at, 'number')

    // 失败路径：把事件文件变成目录
    mkdirSync(join(tmp.plans, 'wp-event-0002.events.jsonl'))
    assert.doesNotThrow(() => store.appendEvent('wp-event-0002', { kind: 'boom' }))
    const eventErrors = store.errors().filter((entry) => entry.scope === 'event')
    assert.equal(eventErrors.length, 1)
    assert.equal(eventErrors[0].planId, 'wp-event-0002')
    assert.equal(store.errors().length, 1, '成功的事件不产生错误记录')
  } finally {
    tmp.cleanup()
  }
})

test('sessionState：往返保存/读取，损坏时返回空结构并记录', () => {
  const tmp = freshRoot()
  try {
    const store = new PlanStore({ dir: tmp.root })
    const state = {
      schemaVersion: 10,
      sessions: {
        'session-a': {
          handledMessageIds: ['m1', 'm2', 'm2'],
          currentPlanId: 'wp-save-0001',
          fingerprinedAt: { fp1: 111 },
          updatedAt: 222,
        },
        'session-b': {
          handledMessageIds: [],
          currentPlanId: null,
          fingerprinedAt: {},
          updatedAt: 333,
        },
      },
    }
    assert.equal(store.saveSessionState(state).ok, true)

    const reread = new PlanStore({ dir: tmp.root }).sessionState()
    assert.deepEqual(reread, {
      schemaVersion: 10,
      sessions: {
        'session-a': {
          handledMessageIds: ['m1', 'm2'],
          currentPlanId: 'wp-save-0001',
          fingerprinedAt: { fp1: 111 },
          updatedAt: 222,
        },
        'session-b': {
          handledMessageIds: [],
          currentPlanId: null,
          fingerprinedAt: {},
          updatedAt: 333,
        },
      },
    })

    writeFileSync(tmp.sessionState, '{ 坏掉的会话状态', 'utf8')
    const corruptStore = new PlanStore({ dir: tmp.root })
    assert.deepEqual(corruptStore.sessionState(), { schemaVersion: 10, sessions: {} }, '损坏 → 空结构，不抛错')
    assert.equal(
      corruptStore.errors().some((entry) => entry.scope === 'session-state'),
      true,
    )

    // 损坏后仍能继续保存（不被坏文件卡死）
    assert.equal(corruptStore.saveSessionState(state).ok, true)
    assert.equal(corruptStore.sessionState().sessions['session-a'].handledMessageIds.length, 2)
    assert.deepEqual(corruptStore.sessionState().sessions['session-a'].currentPlanId, 'wp-save-0001')
  } finally {
    tmp.cleanup()
  }
})

test('会话状态缺文件时返回空结构（新装机器不是错误）', () => {
  const tmp = freshRoot()
  try {
    const store = new PlanStore({ dir: tmp.root })
    assert.deepEqual(store.sessionState(), { schemaVersion: 10, sessions: {} })
    assert.deepEqual(store.errors(), [])
  } finally {
    tmp.cleanup()
  }
})

test('legacy：v9 旧档只读展示，不参与执行/当前计划，也不写进 v10 索引', () => {
  const tmp = freshRoot()
  try {
    mkdirSync(join(tmp.base, 'v9', 'plans'), { recursive: true })
    writeIndex(tmp.legacyIndex, [
      {
        planId: 'wp-legacy-0001',
        sessionId: 'session-old',
        task: '9.0.0 的旧计划',
        state: 'blocked',
        done: 0,
        total: 3,
        updatedAt: 1700000000000,
      },
      {
        planId: 'wp-legacy-0002',
        sessionId: 'session-old',
        task: '另一个旧计划',
        state: 'done',
        done: 2,
        total: 2,
        updatedAt: 1700000001000,
      },
    ])

    const store = new PlanStore({ dir: tmp.root })
    const legacy = store.listLegacy()
    assert.equal(legacy.length, 2)
    assert.equal(legacy.every((row) => row.legacy === true), true)
    assert.deepEqual(legacy.map((row) => row.planId), ['wp-legacy-0002', 'wp-legacy-0001'])

    // 主列表合并展示，但"当前计划/活计划"不认旧档
    assert.equal(store.list().filter((row) => row.legacy === true).length, 2)
    assert.equal(store.latestForSession('session-old'), null, '旧档不能当当前计划')
    assert.deepEqual(store.liveForSession('session-old'), [])
    // load() 只读 v10 目录：旧档只能看，不能被执行或改
    assert.equal(store.load('wp-legacy-0001').error.code, 'PLAN_NOT_FOUND')

    // 写一份 v10 计划：索引里只能有 v10 行，旧档不被持久化
    const current = makePlan({ planId: 'wp-current-0001', sessionId: 'session-new' })
    assert.equal(store.save(current).ok, true)
    const indexPlans = readIndex(tmp.index).plans
    assert.deepEqual(indexPlans.map((row) => row.planId), ['wp-current-0001'])
    assert.equal(store.list().filter((row) => row.legacy === true).length, 2)

    // 活计划只认 v10
    current.state = 'running'
    current.updatedAt = 1796884333333
    assert.equal(store.save(current).ok, true)
    assert.deepEqual(
      store.liveForSession('session-new').map((row) => row.planId),
      ['wp-current-0001'],
    )
    assert.equal(store.latestForSession('session-new').planId, 'wp-current-0001')
  } finally {
    tmp.cleanup()
  }
})

test('legacy 索引损坏：安静跳过并只写一次日志，不影响主列表', () => {
  const tmp = freshRoot()
  try {
    mkdirSync(join(tmp.base, 'v9', 'plans'), { recursive: true })
    writeFileSync(tmp.legacyIndex, '{ 坏掉的旧索引', 'utf8')

    const store = new PlanStore({ dir: tmp.root })
    const current = makePlan({ planId: 'wp-main-0001' })
    assert.equal(store.save(current).ok, true)

    assert.deepEqual(store.listLegacy(), [])
    assert.deepEqual(store.listLegacy(), [])
    assert.deepEqual(
      store.list().map((row) => row.planId),
      ['wp-main-0001'],
      '旧索引坏了也不能影响新计划列表',
    )
    const legacyErrors = store.errors().filter((entry) => entry.scope === 'legacy')
    assert.equal(legacyErrors.length, 1, '日志只写一次，不刷屏')
  } finally {
    tmp.cleanup()
  }
})

test('两个 store 实例共享目录：后写的一方不会把前一个计划从索引里弄丢', () => {
  const tmp = freshRoot()
  try {
    const first = new PlanStore({ dir: tmp.root })
    const second = new PlanStore({ dir: tmp.root })
    assert.equal(first.save(makePlan({ planId: 'wp-shared-0001', sessionId: 's1' })).ok, true)
    assert.equal(second.save(makePlan({ planId: 'wp-shared-0002', sessionId: 's2' })).ok, true)

    assert.deepEqual(
      first.list().map((row) => row.planId).sort(),
      ['wp-shared-0001', 'wp-shared-0002'],
    )
    assert.deepEqual(
      readIndex(tmp.index).plans.map((row) => row.planId).sort(),
      ['wp-shared-0001', 'wp-shared-0002'],
    )
  } finally {
    tmp.cleanup()
  }
})

test('索引与文件一致时 list() 不重写索引（不做无意义写盘）', () => {
  const tmp = freshRoot()
  try {
    const store = new PlanStore({ dir: tmp.root })
    assert.equal(store.save(makePlan({ planId: 'wp-stable-0001' })).ok, true)
    const before = readFileSync(tmp.index, 'utf8')
    store.list()
    store.list()
    assert.equal(readFileSync(tmp.index, 'utf8'), before)
  } finally {
    tmp.cleanup()
  }
})

test('rebuildIndex()：从计划文件重建，坏档跳过，索引恢复可用', () => {
  const tmp = freshRoot()
  try {
    const store = new PlanStore({ dir: tmp.root })
    const good = makePlan({ planId: 'wp-rebuild-0001' })
    assert.equal(store.save(good).ok, true)
    writeFileSync(tmp.index, '{}', 'utf8')
    writeFileSync(join(tmp.plans, 'wp-badfile-0002.json'), '{ 坏', 'utf8')

    store.rebuildIndex()
    const rows = store.list()
    assert.deepEqual(rows.map((row) => row.planId), ['wp-rebuild-0001'])
    assert.equal(readIndex(tmp.index).plans.length, 1)
    assert.equal(
      store.errors().some((entry) => entry.scope === 'plan' && entry.planId === 'wp-badfile-0002'),
      true,
    )
  } finally {
    tmp.cleanup()
  }
})
