// 9.1.0 用量账本测试（第二次全量重写）：并发占额、结算退款、缓存入账、估算与实测分离、脏值清洗、耗尽判定。
//
// 锁住 9.0.0 的四个病根：
//   1. "先查后跑" → 并发任务一起越过预算闸门；
//   2. 估算与实账两张皮 → 假数字；
//   3. 缓存命中的输入不记账 → 少算钱；
//   4. 估算冒充 inputTokens → 假实测。

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { createPlan } from '../lib/plan/plan.js'
import { Ledger, estimateRunTokens } from '../lib/economy/usage.js'

function subtask(overrides = {}) {
  return {
    id: 'T1',
    title: '读取配置',
    goal: '读取配置并列出字段。',
    inputs: ['src/config.ts'],
    deliverable: '字段清单',
    acceptance: [{ id: 'A1', text: '列出每个字段' }],
    quality: ['只读'],
    dependsOn: [],
    kind: 'analysis',
    readOnly: true,
    nonce: 'NONCE1234',
    workload: 'small',
    ...overrides,
  }
}

function makePlan({ maxTokens = 10_000, reserveTokens = 0, subtasks } = {}) {
  return createPlan({
    task: '测试任务：验证用量账本',
    intent: '验证用量账本',
    subtasks: subtasks ?? [subtask()],
    triage: { kind: 'simple', confidence: 0.9, reason: '测试', source: 'rule' },
    budget: { maxTokens, reserveTokens },
    now: 1_700_000_000_000,
  })
}

function usage(overrides = {}) {
  return {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    estimatedTokens: 0,
    ...overrides,
  }
}

// ————————————————————————— 记账口径 —————————————————————————

test('used 把输入、输出、缓存读、缓存写、估算五部分相加（缓存命中也是钱）', () => {
  const plan = makePlan()
  const ledger = new Ledger(plan)

  ledger.add(
    usage({ requests: 1, inputTokens: 100, outputTokens: 25, cacheReadTokens: 1_000, cacheWriteTokens: 200, estimatedTokens: 500 }),
  )

  assert.equal(ledger.used(), 1_825)
  assert.equal(plan.usage.requests, 1)
  assert.equal(plan.usage.inputTokens, 100)
  assert.equal(plan.usage.outputTokens, 25)
  assert.equal(plan.usage.cacheReadTokens, 1_000)
  assert.equal(plan.usage.cacheWriteTokens, 200)
  assert.equal(plan.usage.estimatedTokens, 500)
})

test('估算与实测分开记，估算永远不会混进 inputTokens（不再有假实测）', () => {
  const plan = makePlan()
  const ledger = new Ledger(plan)

  ledger.add(usage({ requests: 1, inputTokens: 100, outputTokens: 20, estimatedTokens: 3_000 }))

  assert.equal(plan.usage.inputTokens, 100, 'inputTokens 只装实测值')
  assert.equal(plan.usage.estimatedTokens, 3_000, '估算单独一项')
  assert.equal(ledger.used(), 3_120)
  assert.equal(ledger.snapshot().usage.estimatedTokens, 3_000)
})

test('每次记账都原地写回 plan.usage 并同步 updatedAt（别处引用不会过期）', () => {
  const plan = makePlan()
  const originalUsage = plan.usage
  plan.updatedAt = 1

  const ledger = new Ledger(plan)
  ledger.add(usage({ inputTokens: 10 }))

  assert.equal(plan.usage, originalUsage, 'plan.usage 必须是同一个对象')
  assert.equal(plan.usage.inputTokens, 10)
  assert.ok(plan.updatedAt > 1, 'add 必须同步 plan.updatedAt')
})

test('snapshot 给出完整视图，且 usage 是副本（改快照不影响计划）', () => {
  const plan = makePlan({ maxTokens: 4_000, reserveTokens: 500 })
  const ledger = new Ledger(plan)
  ledger.add(usage({ requests: 2, inputTokens: 300, outputTokens: 100 }))
  ledger.reserve(700)

  const snapshot = ledger.snapshot()
  assert.equal(snapshot.used, 400)
  assert.equal(snapshot.reserved, 700)
  assert.equal(snapshot.max, 4_000)
  assert.equal(snapshot.reserveTokens, 500)
  assert.equal(snapshot.remaining, 4_000 - 400 - 700 - 500)

  snapshot.usage.inputTokens = 999_999
  assert.equal(plan.usage.inputTokens, 300)
})

// ————————————————————————— 预算闸门 —————————————————————————

test('canAfford 先扣除必须留住的 reserveTokens', () => {
  const ledger = new Ledger(makePlan({ maxTokens: 10_000, reserveTokens: 3_000 }))

  assert.equal(ledger.canAfford(7_000), true)
  assert.equal(ledger.canAfford(7_001), false)
  assert.equal(ledger.remaining(), 7_000)

  ledger.add(usage({ inputTokens: 1 }))
  assert.equal(ledger.canAfford(6_999), true)
  assert.equal(ledger.canAfford(7_000), false)
  assert.equal(ledger.remaining(), 6_999)
})

test('并发 4 个同时占额：超额的那个被闸门拒绝（旧"先查后跑"回归）', async () => {
  const ledger = new Ledger(makePlan({ maxTokens: 10_000, reserveTokens: 2_000 }))

  // 旧实现只查不占：4 个都以为付得起，然后一起去跑 —— 这就是超支病根
  assert.deepEqual(
    [1, 2, 3, 4].map(() => ledger.canAfford(2_500)),
    [true, true, true, true],
  )

  // 新实现：查与占在同一个同步片段里完成，第 4 个看得到前 3 个的在途占额
  const outcomes = await Promise.all(
    [1, 2, 3, 4].map(async () => {
      if (!ledger.canAfford(2_500)) return 'rejected'
      ledger.reserve(2_500)
      return 'reserved'
    }),
  )
  assert.deepEqual(outcomes, ['reserved', 'reserved', 'reserved', 'rejected'])
  assert.equal(ledger.snapshot().reserved, 7_500)
  assert.equal(ledger.used(), 0)
  assert.equal(ledger.canAfford(2_500), false)
  assert.equal(ledger.canAfford(501), false)
  assert.equal(ledger.canAfford(500), true)
})

test('tryReserve 一次完成"查 + 占"，并发下不会同时越过闸门', async () => {
  const ledger = new Ledger(makePlan({ maxTokens: 10_000, reserveTokens: 2_000 }))

  const results = await Promise.all([1, 2, 3, 4].map(async () => ledger.tryReserve(2_500)))

  assert.deepEqual(results, [true, true, true, false])
  assert.equal(ledger.snapshot().reserved, 7_500)
  assert.equal(ledger.canAfford(2_500), false)
  assert.equal(ledger.tryReserve(2_500), false, '被拒绝时不得偷偷占额')
  assert.equal(ledger.snapshot().reserved, 7_500)
})

test('reserveTokens 是硬下限：子任务不能把最后一笔钱花光', () => {
  const ledger = new Ledger(makePlan({ maxTokens: 5_000, reserveTokens: 4_000 }))

  assert.equal(ledger.canAfford(1_000), true)
  assert.equal(ledger.canAfford(1_001), false)

  ledger.add(usage({ inputTokens: 1_001 }))
  assert.equal(ledger.remaining(), 0)
  assert.equal(ledger.exhausted(), true)
  assert.equal(ledger.canAfford(1), false)
})

test('exhausted 在可用额度归零时判定（预留额度不算可用）', () => {
  const ledger = new Ledger(makePlan({ maxTokens: 2_000, reserveTokens: 500 }))

  assert.equal(ledger.exhausted(), false)
  ledger.add(usage({ inputTokens: 1_499 }))
  assert.equal(ledger.exhausted(), false)

  ledger.add(usage({ inputTokens: 1 }))
  assert.equal(ledger.remaining(), 0)
  assert.equal(ledger.exhausted(), true)
  assert.equal(ledger.canAfford(1), false)
})

// ————————————————————————— 结算 —————————————————————————

test('settle 按实际结算，多余的预留自动退回', () => {
  const plan = makePlan({ maxTokens: 10_000, reserveTokens: 0 })
  const ledger = new Ledger(plan)

  ledger.reserve(3_000)
  assert.equal(ledger.snapshot().reserved, 3_000)
  assert.equal(ledger.canAfford(8_000), false)

  plan.updatedAt = 1
  ledger.settle(3_000, usage({ requests: 2, inputTokens: 600, outputTokens: 150, cacheReadTokens: 50 }))

  assert.equal(ledger.snapshot().reserved, 0)
  assert.equal(ledger.used(), 800)
  assert.equal(ledger.remaining(), 9_200)
  assert.equal(ledger.canAfford(9_200), true)
  assert.equal(ledger.canAfford(9_201), false)
  assert.ok(plan.updatedAt > 1, 'settle 必须同步 plan.updatedAt')
})

test('实际超预估也如实入账（账本不粉饰超支）', () => {
  const ledger = new Ledger(makePlan({ maxTokens: 10_000 }))

  ledger.reserve(1_000)
  ledger.settle(1_000, usage({ requests: 1, inputTokens: 1_200, outputTokens: 400 }))

  assert.equal(ledger.snapshot().reserved, 0)
  assert.equal(ledger.used(), 1_600)
  assert.equal(ledger.remaining(), 8_400)
})

test('settle 只会退还在途占额，绝不让 reserved 变成负数', () => {
  const ledger = new Ledger(makePlan({ maxTokens: 10_000 }))

  ledger.reserve(2_000)
  ledger.reserve(3_000)
  assert.equal(ledger.snapshot().reserved, 5_000)

  // 误报结算额度（比实际占额还多）也只退到 0，不会凭空变出负占额
  ledger.settle(4_000, usage())
  assert.equal(ledger.snapshot().reserved, 1_000)

  ledger.settle(5_000, usage())
  assert.equal(ledger.snapshot().reserved, 0)
})

test('settle(0, usage) 等价于纯记账：没有预留也要能入账', () => {
  const ledger = new Ledger(makePlan({ maxTokens: 10_000 }))
  ledger.settle(0, usage({ requests: 1, inputTokens: 40, outputTokens: 6 }))
  assert.equal(ledger.used(), 46)
  assert.equal(ledger.snapshot().reserved, 0)
})

// ————————————————————————— 脏值清洗 —————————————————————————

test('负数、NaN、小数、Infinity 都被清洗，脏值进不了账', () => {
  const plan = makePlan()
  const ledger = new Ledger(plan)

  ledger.add(
    usage({
      requests: 1.9,
      inputTokens: Number.NaN,
      outputTokens: -100,
      cacheReadTokens: Number.POSITIVE_INFINITY,
      cacheWriteTokens: Number.NEGATIVE_INFINITY,
      estimatedTokens: -7,
    }),
  )

  assert.equal(plan.usage.requests, 1)
  assert.equal(plan.usage.inputTokens, 0)
  assert.equal(plan.usage.outputTokens, 0)
  assert.equal(plan.usage.cacheReadTokens, 0)
  assert.equal(plan.usage.cacheWriteTokens, 0)
  assert.equal(plan.usage.estimatedTokens, 0)
  assert.equal(ledger.used(), 0)

  // 非法参数不能把在途占额弄脏
  ledger.reserve(Number.NaN)
  ledger.reserve(-500)
  ledger.reserve(Number.POSITIVE_INFINITY)
  assert.equal(ledger.snapshot().reserved, 0)

  // 非法估算按 0 处理：不装作付不起，也不算负数
  assert.equal(ledger.canAfford(Number.NaN), true)
  assert.equal(ledger.canAfford(-1_000), true)

  // 非法结算额度不会误退别人的占额
  ledger.reserve(1_000)
  ledger.settle(Number.NaN, usage())
  assert.equal(ledger.snapshot().reserved, 1_000)
})

test('加法溢出一律安全截断，绝不出现 Infinity/NaN', () => {
  const plan = makePlan({ maxTokens: Number.MAX_SAFE_INTEGER })
  const ledger = new Ledger(plan)

  const huge = usage({ inputTokens: Number.MAX_SAFE_INTEGER })
  ledger.add(huge)
  ledger.add(huge)

  assert.equal(plan.usage.inputTokens, Number.MAX_SAFE_INTEGER)
  assert.equal(ledger.used(), Number.MAX_SAFE_INTEGER)
  assert.ok(Number.isSafeInteger(ledger.used()))
  assert.equal(ledger.remaining(), 0)
})

// ————————————————————————— 估算 —————————————————————————

test('estimateRunTokens：空任务书保底 800，超大任务封顶 8000，永远是整数', () => {
  const empty = subtask({
    title: '',
    goal: '',
    inputs: [],
    deliverable: '',
    acceptance: [],
    quality: [],
    kind: 'analysis',
    workload: 'small',
  })
  assert.equal(estimateRunTokens(empty), 800)

  const giant = subtask({
    kind: 'code',
    workload: 'large',
    inputs: Array.from({ length: 200 }, () => 'x'.repeat(200)),
    acceptance: Array.from({ length: 20 }, (_item, index) => ({ id: `A${index + 1}`, text: '验收'.repeat(50) })),
  })
  assert.equal(estimateRunTokens(giant), 8_000)

  for (const variant of [empty, giant, subtask(), subtask({ kind: 'doc' }), subtask({ workload: 'medium' })]) {
    const value = estimateRunTokens(variant)
    assert.ok(Number.isInteger(value), `估算必须是整数：${value}`)
    assert.ok(value >= 800 && value <= 8_000, `估算必须在 [800, 8000]：${value}`)
  }
})

test('estimateRunTokens：任务书越长、验收越多、任务越重，估算越高（单调且确定）', () => {
  const base = estimateRunTokens(subtask({ acceptance: [], inputs: [] }))
  const moreAcceptance = estimateRunTokens(
    subtask({
      inputs: [],
      acceptance: Array.from({ length: 6 }, (_item, index) => ({ id: `A${index + 1}`, text: '给出可核验的证据' })),
    }),
  )
  assert.ok(moreAcceptance > base, `验收越多估算越高：${moreAcceptance} > ${base}`)
  assert.ok(
    estimateRunTokens(subtask({ kind: 'code' })) > estimateRunTokens(subtask({ kind: 'analysis' })),
    '代码类应比分析类更贵',
  )
  assert.ok(
    estimateRunTokens(subtask({ workload: 'large' })) > estimateRunTokens(subtask({ workload: 'small' })),
    'large 应比 small 更贵',
  )
  assert.equal(estimateRunTokens(subtask()), estimateRunTokens(subtask()), '同样任务书必须同样估算（不随机）')
})

test('estimateRunTokens：脏 kind/workload 不会算出 NaN，仍落在合法区间', () => {
  const dirty = subtask({ kind: 'bogus-kind', workload: 'bogus-workload', inputs: [] })
  const value = estimateRunTokens(dirty)
  assert.ok(Number.isFinite(value))
  assert.ok(Number.isInteger(value))
  assert.ok(value >= 800 && value <= 8_000)
})
