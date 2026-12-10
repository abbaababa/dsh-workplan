// 9.1.0 难度分级在"计划档案"这一层的测试（第三次全量重写新增）。
//
// 只锁三件事，都是"数据不丢、旧档能读"的底线：
//   1. createPlan 的默认值：adaptive / 不省钱 / 未估算；子任务缺档位时补"重档"；
//   2. v9 旧计划升级：档位、记录、计划三处都按契约 §2 补默认，且写明是旧计划；
//   3. JSON 往返：新字段（档位三件套 + 计划三字段 + 记录三字段）落档再读回一字不差。
//
// 为什么必须测：这些字段一旦在读档时被丢掉，界面就会显示"没档位"、调度就会按
// 默认重档去跑，用户看到的省钱效果凭空消失——而且不会报任何错，属于最隐蔽的回归。

import test from 'node:test'
import assert from 'node:assert/strict'

import { createPlan, planToFile, planFromFile, setSubtaskState, createRecord } from '../lib/plan/plan.js'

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

/** 一份 9.0.0 时代的旧计划文件（没有 9.1.0 的任何新字段） */
function legacyFile(overrides = {}) {
  return {
    schemaVersion: 9,
    plan: {
      planId: 'wp-legacy-9001',
      sessionId: 'session-old',
      task: '旧计划：整理文档',
      intent: '整理文档',
      createdAt: 1_600_000_000_000,
      updatedAt: 1_600_000_100_000,
      state: 'running',
      subtasks: [
        {
          id: 'T1',
          title: '列清单',
          goal: '把文件列出来。',
          acceptance: [{ id: 'A1', text: '列出至少 3 条' }],
          dependsOn: [],
        },
      ],
      records: { T1: { state: 'done', attempts: 1 } },
      budget: { maxSubtasks: 12, maxRequests: 40, maxTokens: 120_000, reserveTokens: 18_000 },
      usage: { requests: 2, inputTokens: 100, outputTokens: 50 },
      triage: { kind: 'complex', confidence: 0.8, reason: '旧计划', source: 'rule' },
      ...overrides,
    },
  }
}

// ① 新建计划的默认值 ---------------------------------------------------------

test('createPlan 默认：adaptive / 不省钱 / 未估算；记录三项从零开始', () => {
  const plan = makePlan()
  assert.equal(plan.effortMode, 'adaptive', '默认按难度分配')
  assert.equal(plan.economyMode, false, '默认不开省钱模式')
  assert.equal(plan.estimatedCost, null, '默认不估算')

  const record = plan.records.T1
  assert.equal(record.effortUsed, null, '还没跑过，不能写等级')
  assert.equal(record.effortFallback, false, '没发生回退')
  assert.equal(record.escalations, 0, '没升过档')

  // createRecord 是唯一构造入口：新建记录必须带齐这三项（缺一项就是"档案不完整"）
  const fresh = createRecord('T9')
  assert.equal(fresh.subtaskId, 'T9')
  assert.equal(fresh.state, 'pending')
  assert.equal(fresh.effortUsed, null)
  assert.equal(fresh.effortFallback, false)
  assert.equal(fresh.escalations, 0)
})

test('createPlan 透传：uniform / 省钱 / 估算原样写入，脏估算值不落档', () => {
  const plan = makePlan({ effortMode: 'uniform', economyMode: true, estimatedCost: 12_345.9 })
  assert.equal(plan.effortMode, 'uniform')
  assert.equal(plan.economyMode, true)
  assert.equal(plan.estimatedCost, 12_345, '估算取整，不写小数')

  assert.equal(makePlan({ estimatedCost: -1 }).estimatedCost, null, '负数按未估算处理')
  assert.equal(makePlan({ estimatedCost: Number.NaN }).estimatedCost, null, 'NaN 按未估算处理')
  assert.equal(makePlan({ estimatedCost: Number.POSITIVE_INFINITY }).estimatedCost, null, 'Infinity 按未估算处理')
})

test('createPlan 子任务档位：合法值保留，缺省/脏值补"重档 + 未定档"', () => {
  const kept = makePlan({
    subtasks: [subtask({ effortTier: 'critical', effortSource: 'manual', effortReason: '高风险取舍' })],
  })
  assert.equal(kept.subtasks[0].effortTier, 'critical')
  assert.equal(kept.subtasks[0].effortSource, 'manual')
  assert.equal(kept.subtasks[0].effortReason, '高风险取舍')

  const filled = makePlan()
  assert.equal(filled.subtasks[0].effortTier, 'heavy', '缺档位按重档')
  assert.equal(filled.subtasks[0].effortSource, 'fallback')
  assert.match(String(filled.subtasks[0].effortReason), /默认/)

  const dirty = makePlan({ subtasks: [subtask({ effortTier: 'ultra', effortSource: 'made-up', effortReason: '   ' })] })
  assert.equal(dirty.subtasks[0].effortTier, 'heavy', '不认识的档位回落重档')
  assert.equal(dirty.subtasks[0].effortSource, 'fallback')
  assert.match(String(dirty.subtasks[0].effortReason), /默认/)
})

// ② v9 旧计划升级 -----------------------------------------------------------

test('v9 旧计划升级：档位/记录/计划三处都补契约默认值，并写明是旧计划', () => {
  const loaded = planFromFile(legacyFile())
  assert.equal(loaded.ok, true, loaded.ok ? '' : loaded.error.message)
  const plan = loaded.value

  assert.equal(plan.effortMode, 'adaptive')
  assert.equal(plan.economyMode, false)
  assert.equal(plan.estimatedCost, null)

  const only = plan.subtasks[0]
  assert.equal(only.effortTier, 'heavy', '旧计划默认按重档')
  assert.equal(only.effortReason, '旧计划默认')
  assert.equal(only.effortSource, 'fallback')

  const record = plan.records.T1
  assert.equal(record.effortUsed, null)
  assert.equal(record.effortFallback, false)
  assert.equal(record.escalations, 0)

  assert.match(String(plan.degradation), /9\.0\.0/, '必须写清是旧计划，不冒充 9.1.0 计划')
  assert.equal(plan.state, 'running', '旧状态可识别就保留')
  assert.equal(record.state, 'done', '旧记录状态可识别就保留')
})

test('v9 旧计划：allowLegacy=false 时明确拒绝执行（存储层口径不变）', () => {
  const rejected = planFromFile(legacyFile(), { allowLegacy: false })
  assert.equal(rejected.ok, false)
  assert.equal(rejected.error.code, 'STORE_CORRUPT')
  assert.match(rejected.error.message, /v9|9\.0\.0/)
})

// ③ 旧 v10 档缺新字段也能读 -------------------------------------------------

test('旧 v10 档（无新字段）照常读入并按默认补齐，绝不因此拒载', () => {
  const plan = makePlan()
  const body = JSON.parse(JSON.stringify(planToFile(plan)))
  delete body.plan.effortMode
  delete body.plan.economyMode
  delete body.plan.estimatedCost
  for (const item of body.plan.subtasks) {
    delete item.effortTier
    delete item.effortReason
    delete item.effortSource
  }
  for (const record of Object.values(body.plan.records)) {
    delete record.effortUsed
    delete record.effortFallback
    delete record.escalations
  }

  const loaded = planFromFile(body)
  assert.equal(loaded.ok, true, loaded.ok ? '' : loaded.error.message)
  assert.equal(loaded.value.effortMode, 'adaptive')
  assert.equal(loaded.value.economyMode, false)
  assert.equal(loaded.value.estimatedCost, null)
  assert.equal(loaded.value.subtasks[0].effortTier, 'heavy')
  assert.equal(loaded.value.subtasks[0].effortSource, 'fallback')
  assert.equal(loaded.value.subtasks[0].effortReason, '旧计划默认')
  assert.equal(loaded.value.records.T1.effortUsed, null)
  assert.equal(loaded.value.records.T1.effortFallback, false)
  assert.equal(loaded.value.records.T1.escalations, 0)
})

// ④ JSON 往返 ---------------------------------------------------------------

test('JSON 往返：计划三字段 + 子任务档位三件套 + 记录三字段一字不丢', () => {
  const plan = makePlan({
    subtasks: [
      subtask({ id: 'T1', effortTier: 'light', effortSource: 'model', effortReason: '只读整理' }),
      subtask({
        id: 'T2',
        dependsOn: ['T1'],
        readOnly: false,
        deliverable: '报告.md',
        effortTier: 'critical',
        effortSource: 'manual',
        effortReason: '需要权衡取舍',
      }),
    ],
    effortMode: 'uniform',
    economyMode: true,
    estimatedCost: 9_876,
  })
  plan.records.T1.effortUsed = 'max'
  plan.records.T1.effortFallback = true
  plan.records.T1.escalations = 1

  const revived = planFromFile(JSON.parse(JSON.stringify(planToFile(plan))))
  assert.equal(revived.ok, true, revived.ok ? '' : revived.error.message)
  assert.equal(revived.value.effortMode, 'uniform')
  assert.equal(revived.value.economyMode, true)
  assert.equal(revived.value.estimatedCost, 9_876)

  assert.deepEqual(revived.value.subtasks, plan.subtasks, '子任务档位三件套必须原样回来')
  assert.equal(revived.value.records.T1.effortUsed, 'max')
  assert.equal(revived.value.records.T1.effortFallback, true)
  assert.equal(revived.value.records.T1.escalations, 1)
  assert.equal(revived.value.records.T2.effortUsed, null, '没跑过的子任务不能被别人的值污染')
})

test('读档校验：非法档位/来源回落默认，不认识的档位不会带进运行时', () => {
  const plan = makePlan()
  const body = JSON.parse(JSON.stringify(planToFile(plan)))
  body.plan.subtasks[0].effortTier = 'ultra'
  body.plan.subtasks[0].effortSource = 'guess'
  body.plan.subtasks[0].effortReason = '  '
  body.plan.effortMode = 'turbo'
  body.plan.economyMode = 'yes'

  const loaded = planFromFile(body)
  assert.equal(loaded.ok, true)
  assert.equal(loaded.value.subtasks[0].effortTier, 'heavy')
  assert.equal(loaded.value.subtasks[0].effortSource, 'fallback')
  assert.equal(loaded.value.subtasks[0].effortReason, '旧计划默认')
  assert.equal(loaded.value.effortMode, 'adaptive')
  assert.equal(loaded.value.economyMode, false, '只有真 true 才算开启')
})

// ⑤ 记录补丁（调度器记实际等级的唯一入口） ----------------------------------

test('记录补丁：effortUsed/effortFallback/escalations 可随状态一起写，脏值被清洗', () => {
  const plan = makePlan()
  assert.equal(plan.records.T1.state, 'ready')

  const started = setSubtaskState(plan, 'T1', 'running', { effortUsed: 'high', effortFallback: true, escalations: 1 })
  assert.equal(started.ok, true)
  assert.equal(started.value.effortUsed, 'high')
  assert.equal(started.value.effortFallback, true)
  assert.equal(started.value.escalations, 1)

  const cleaned = setSubtaskState(plan, 'T1', 'judging', { effortUsed: '', escalations: -3 })
  assert.equal(cleaned.ok, true)
  assert.equal(cleaned.value.effortUsed, null, '空串等于没记录')
  assert.equal(cleaned.value.escalations, 0, '负数按 0 处理')
})
