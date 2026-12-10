// 9.1.0 第四次重写（期望值选档）界面与工具的单测：
//   1. plan 工具的 effortMode / economyMode / qualityMode 可选参数校验与透传；
//   2. plan 返回的子任务带 effortTier / effortReason（存在时），
//      以及 effortConsensus / effortConfidence / effortCost（存在时），旧字段口径不变；
//   3. 看板渲染档位小标签（轻 · low / 重 · high / 关键 · max，title=理由）与"难度分布"行；
//   4. 旧数据（没有档位字段）正常显示、不报错、不出现空标签。
//
// 工具用构建产物 lib/tools/workplan.js（与 v91-tools 一致）；看板直接读 src/client.ts，
// 剥掉类型后求值，再用 react-dom/server 渲染成真实 HTML 做断言。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

import { createWorkplanPlanTool } from '../lib/tools/workplan.js'

const requireFromHere = createRequire(import.meta.url)
const ts = requireFromHere('typescript')
const React = requireFromHere('react')
const { renderToStaticMarkup } = requireFromHere('react-dom/server')

// ───────────────────────────── 工具层：参数透传 ─────────────────────────────

const ROOT = { id: 'agent-root', session: { id: 's-root', header: { cwd: '/tmp' } } }
const CHILD = { id: 'agent-child', session: { id: 's-child', header: { parentSession: 's-root', origin: 'subagent' } } }

function subtask(id, extra = {}) {
  return { id, title: `子任务 ${id}`, deliverable: `out/${id}.md`, dependsOn: [], ...extra }
}

function fakeService(overrides = {}) {
  const calls = []
  const plan = {
    planId: 'P9',
    state: 'ready',
    subtasks: [
      subtask('S1', { effortTier: 'light', effortReason: '只读整理，规则得分 20' }),
      subtask('S2', { effortTier: 'critical', effortReason: '改代码且强约束' }),
      subtask('S3'),
      subtask('S4', { effortTier: 'bogus', effortReason: '   ' }),
    ],
    pendingQuestions: [],
  }
  const service = {
    calls,
    async planTask(input) {
      calls.push(['planTask', input])
      return {
        ok: true,
        value: {
          decision: 'plan',
          triage: { kind: 'complex', confidence: 0.9, reason: '多步骤', source: 'model' },
          plan,
          strategy: 'model',
          note: '已建计划 P9',
        },
      }
    },
    async runPlanFor() {
      return { ok: true, value: { state: 'done', done: 0, total: 0, blocked: [], summary: '' } }
    },
    status() {
      return { ok: true, value: { planId: 'P9', state: 'ready', progress: { done: 0, total: 0, percent: 0, ready: 0, blocked: 0, skipped: 0 }, next: [], summary: '', pendingQuestions: [], degradation: null } }
    },
    async control() {
      return { ok: true, value: { planId: 'P9', action: 'hold', state: 'paused', note: '', newPlanId: null } }
    },
    lessons() {
      return []
    },
    noteForSession() {},
  }
  return Object.assign(service, overrides)
}

function call(tool, args, agent = ROOT) {
  return tool.execute(args, { agent })
}

test('plan 工具：effortMode / economyMode 透传给 service，缺省不传由 service 取默认', async () => {
  const service = fakeService()
  const planTool = createWorkplanPlanTool(service)

  const value = await call(planTool, { task: '复杂任务', effortMode: 'uniform', economyMode: true })
  assert.equal(value.ok, true)
  const forwarded = service.calls.find((item) => item[0] === 'planTask')[1]
  assert.equal(forwarded.task, '复杂任务')
  assert.equal(forwarded.mode, 'auto')
  assert.equal(forwarded.effortMode, 'uniform', 'uniform 必须原样传给 service')
  assert.equal(forwarded.economyMode, true, '省钱模式必须原样传给 service')

  const adaptive = await call(planTool, { task: '复杂任务', effortMode: 'adaptive', economyMode: false })
  assert.equal(adaptive.ok, true)
  const second = service.calls.filter((item) => item[0] === 'planTask')[1][1]
  assert.equal(second.effortMode, 'adaptive')
  assert.equal(second.economyMode, false, '显式 false 也要透传，不能被吞成缺省')

  const plain = await call(planTool, { task: '复杂任务' })
  assert.equal(plain.ok, true)
  const third = service.calls.filter((item) => item[0] === 'planTask')[2][1]
  assert.equal('effortMode' in third, false, '没给 effortMode 时不要伪造字段')
  assert.equal('economyMode' in third, false, '没给 economyMode 时不要伪造字段')
})

test('plan 工具：effortMode / economyMode 非法值一律拒收，且不调用业务层', async () => {
  const service = fakeService()
  const planTool = createWorkplanPlanTool(service)

  const badMode = await call(planTool, { task: '复杂任务', effortMode: 'bogus' })
  assert.equal(badMode.ok, false)
  assert.equal(badMode.error.code, 'CONFIG_INVALID')
  assert.ok(badMode.error.message.includes('effortMode 只能是'), badMode.error.message)
  assert.ok(badMode.error.message.includes('adaptive'), '错误信息要告诉模型合法值')

  const badEconomy = await call(planTool, { task: '复杂任务', economyMode: 'yes' })
  assert.equal(badEconomy.ok, false)
  assert.equal(badEconomy.error.code, 'CONFIG_INVALID')
  assert.ok(badEconomy.error.message.includes('economyMode 必须是 true/false'), badEconomy.error.message)

  assert.equal(service.calls.length, 0, '参数不合格时不允许调用业务层')
})

test('plan 工具：qualityMode 透传给 service，缺省不传由 service 取默认', async () => {
  const service = fakeService()
  const planTool = createWorkplanPlanTool(service)

  const value = await call(planTool, { task: '复杂任务', qualityMode: 'quality' })
  assert.equal(value.ok, true)
  const forwarded = service.calls.find((item) => item[0] === 'planTask')[1]
  assert.equal(forwarded.qualityMode, 'quality', 'qualityMode 必须原样传给 service')

  const economy = await call(planTool, { task: '复杂任务', qualityMode: 'economy' })
  assert.equal(economy.ok, true)
  const second = service.calls.filter((item) => item[0] === 'planTask')[1][1]
  assert.equal(second.qualityMode, 'economy')

  const plain = await call(planTool, { task: '复杂任务' })
  assert.equal(plain.ok, true)
  const third = service.calls.filter((item) => item[0] === 'planTask')[2][1]
  assert.equal('qualityMode' in third, false, '没给 qualityMode 时不要伪造字段')
})

test('plan 工具：qualityMode 非法值拒收，且不调用业务层', async () => {
  const service = fakeService()
  const planTool = createWorkplanPlanTool(service)

  const bad = await call(planTool, { task: '复杂任务', qualityMode: 'fast' })
  assert.equal(bad.ok, false)
  assert.equal(bad.error.code, 'CONFIG_INVALID')
  assert.ok(bad.error.message.includes('qualityMode 只能是'), bad.error.message)
  assert.ok(bad.error.message.includes('balanced'), '错误信息要告诉模型合法值')
  assert.equal(service.calls.length, 0, '参数不合格时不允许调用业务层')
})

test('plan 工具：返回子任务档位字段（存在时），无字段/脏值不凭空造', async () => {
  const service = fakeService()
  const planTool = createWorkplanPlanTool(service)
  const value = await call(planTool, { task: '复杂任务' })
  assert.equal(value.ok, true)
  assert.equal(value.subtasks.length, 4)

  const [first, second, third, fourth] = value.subtasks
  // 原有四个字段口径不变
  assert.equal(first.id, 'S1')
  assert.equal(first.title, '子任务 S1')
  assert.equal(first.deliverable, 'out/S1.md')
  assert.deepEqual(first.dependsOn, [])
  assert.equal(first.effortTier, 'light')
  assert.equal(first.effortReason, '只读整理，规则得分 20')
  assert.equal(second.effortTier, 'critical')
  assert.equal(second.effortReason, '改代码且强约束')

  assert.deepEqual(third, { id: 'S3', title: '子任务 S3', deliverable: 'out/S3.md', dependsOn: [] }, '旧数据保持四字段')
  assert.equal('effortTier' in fourth, false, '非法档位不能带进模型上下文')
  assert.equal('effortReason' in fourth, false, '空白理由不能带进模型上下文')

  // 只读门禁不受影响
  const denied = await call(createWorkplanPlanTool(fakeService()), { task: '复杂任务' }, CHILD)
  assert.equal(denied.ok, false)
  assert.equal(denied.error.code, 'NOT_AUTHORIZED')
})

test('plan 工具：返回期望值字段（存在时），越界/脏值丢弃，0 是合法值', async () => {
  const service = fakeService({
    async planTask(input) {
      service.calls.push(['planTask', input])
      return {
        ok: true,
        value: {
          decision: 'plan',
          triage: { kind: 'complex', confidence: 0.9, reason: '多步骤', source: 'model' },
          plan: {
            planId: 'P10',
            state: 'ready',
            pendingQuestions: [],
            subtasks: [
              subtask('E1', {
                effortTier: 'heavy',
                effortReason: '多步分析',
                effortConsensus: 'critical',
                effortConfidence: 0.82,
                effortCost: 4600,
              }),
              subtask('E2', { effortConsensus: 'bogus', effortConfidence: 1.5, effortCost: -1 }),
              subtask('E3', { effortConfidence: 0, effortCost: 0 }),
              subtask('E4', { effortConfidence: '0.9', effortCost: 3999.6 }),
              subtask('E5'),
            ],
          },
          strategy: 'model',
          note: '已建计划 P10',
        },
      }
    },
  })
  const planTool = createWorkplanPlanTool(service)
  const value = await call(planTool, { task: '复杂任务' })
  assert.equal(value.ok, true)
  assert.equal(value.subtasks.length, 5)

  const [first, second, third, fourth, fifth] = value.subtasks
  assert.deepEqual(first, {
    id: 'E1',
    title: '子任务 E1',
    deliverable: 'out/E1.md',
    dependsOn: [],
    effortTier: 'heavy',
    effortReason: '多步分析',
    effortConsensus: 'critical',
    effortConfidence: 0.82,
    effortCost: 4600,
  })
  assert.deepEqual(second, { id: 'E2', title: '子任务 E2', deliverable: 'out/E2.md', dependsOn: [] }, '越界/脏值一律丢弃')
  assert.equal(third.effortConfidence, 0, '0 是合法成功率，不能被当成没给')
  assert.equal(third.effortCost, 0, '0 是合法花费，不能被当成没给')
  assert.equal(fourth.effortConfidence, undefined, '字符串不是数字，丢弃')
  assert.equal(fourth.effortCost, 4000, '花费按 tokens 取整')
  assert.deepEqual(fifth, { id: 'E5', title: '子任务 E5', deliverable: 'out/E5.md', dependsOn: [] }, '旧数据保持四字段')
})

// ───────────────────────────── 看板：档位标签与兼容 ─────────────────────────────

const SOURCE = readFileSync(new URL('../src/client.ts', import.meta.url), 'utf8')
const COMPILED = ts.transpileModule(SOURCE, {
  fileName: 'client.ts',
  compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.None },
}).outputText

function loadPlugin() {
  let module = null
  const previousWindow = globalThis.window
  const previousDocument = globalThis.document
  globalThis.window = {
    __ModuleLoader__: {
      load(value) {
        module = value
      },
    },
  }
  globalThis.document = { getElementById: () => null, createElement: () => ({ remove() {} }), head: { appendChild() {} } }
  try {
    new Function(COMPILED)()
  } finally {
    globalThis.window = previousWindow
    globalThis.document = previousDocument
  }
  assert.ok(module, 'src/client.ts 必须注册到 window.__ModuleLoader__')
  return module.factory((id) => {
    if (id === 'react') return React
    throw new Error(`unexpected module: ${id}`)
  })
}

function makeT(plugin) {
  const dictionary = plugin.locales.zh
  return (key) => (typeof dictionary[key] === 'string' ? dictionary[key] : key)
}

function card(id, extra = {}) {
  return {
    id,
    title: `子任务 ${id}`,
    goal: `完成 ${id}`,
    deliverable: `out/${id}.md`,
    dependsOn: [],
    acceptance: [{ id: 'A1', text: '文件存在' }],
    kind: 'doc',
    readOnly: false,
    ...extra,
  }
}

function detailOf(subtasks) {
  return {
    planId: 'wp-effort-1',
    task: '按三步完成任务',
    taskSummary: '三步任务',
    intent: '三步任务',
    state: 'running',
    subtasks,
    records: Object.fromEntries(subtasks.map((item) => [item.id, { subtaskId: item.id, state: 'running', attempts: 1, repairs: 0 }])),
    pendingQuestions: [],
    budget: { maxTokens: 120000, reserveTokens: 18000 },
    usage: { requests: 1, inputTokens: 10, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, estimatedTokens: 0 },
    degradation: null,
  }
}

function renderDashboard(plugin, subtasks) {
  return renderToStaticMarkup(
    React.createElement(plugin.components.DashboardView, {
      data: {
        ok: true,
        version: '9.1.0',
        updatedAt: Date.now(),
        plans: [{ planId: 'wp-effort-1', sessionId: 's1', task: '按三步完成任务', state: 'running', done: 0, total: subtasks.length, updatedAt: Date.now(), legacy: false }],
        active: [],
      },
      detail: detailOf(subtasks),
      activeId: 'wp-effort-1',
      t: makeT(plugin),
      onSelect() {},
      onRefresh() {},
      onHold() {},
      onCancel() {},
      showCancelled: false,
      onToggleCancelled() {},
    }),
  )
}

test('看板：子任务状态旁渲染中性档位标签，title 是定档理由', () => {
  const plugin = loadPlugin()
  const html = renderDashboard(plugin, [
    card('T1', { effortTier: 'light', effortReason: '只读整理，规则得分 20' }),
    card('T2', { effortTier: 'heavy', effortReason: '多步分析，规则得分 35' }),
    card('T3', { effortTier: 'critical', effortReason: '高风险，规则得分 70' }),
  ])

  assert.match(html, /class="wp9-effort" data-tier="light" title="只读整理，规则得分 20">轻 · low<\/span>/)
  assert.match(html, /class="wp9-effort" data-tier="heavy" title="多步分析，规则得分 35">重 · high<\/span>/)
  assert.match(html, /class="wp9-effort" data-tier="critical" title="高风险，规则得分 70">关键 · max<\/span>/)
  // 标签在状态行内，不改动子任务卡结构与既有状态标签
  const head = html.match(/class="wp9-subtask-head"[\s\S]*?<\/div>/)
  assert.ok(head, '子任务头行仍要存在')
  assert.match(head[0], /wp9-effort/)
  assert.match(head[0], />正在做</)
  assert.equal((html.match(/class="wp9-subtask"/g) ?? []).length, 3, '子任务卡片一个不少')
})

test('看板：计划头部显示难度分布；无档位字段的旧数据不显示且不报错', () => {
  const plugin = loadPlugin()

  const withTiers = renderDashboard(plugin, [
    card('T1', { effortTier: 'light', effortReason: '轻量' }),
    card('T2', { effortTier: 'heavy', effortReason: '常规' }),
    card('T3', { effortTier: 'critical', effortReason: '关键' }),
  ])
  assert.match(withTiers, /难度分布：轻 1 \/ 重 1 \/ 关键 1/)

  const legacy = renderDashboard(plugin, [card('T1'), card('T2')])
  assert.equal(legacy.includes('wp9-effort'), false, '旧数据不出现档位标签')
  assert.equal(legacy.includes('难度分布'), false, '旧数据不出现难度分布')
  assert.equal(legacy.includes('undefined'), false, '缺字段不能渲染出 undefined')
  assert.equal((legacy.match(/class="wp9-subtask"/g) ?? []).length, 2, '旧数据照常渲染子任务')
  assert.match(legacy, />正在做</)

  // 混合数据：部分有档位、部分没有 → 只统计有档位的，不炸
  const mixed = renderDashboard(plugin, [card('T1', { effortTier: 'heavy', effortReason: '常规' }), card('T2')])
  assert.match(mixed, /难度分布：轻 0 \/ 重 1 \/ 关键 0/)
  assert.equal((mixed.match(/wp9-effort/g) ?? []).length, 1)

  // 理由缺失时标签仍在，但不带空 title
  const noReason = renderDashboard(plugin, [card('T1', { effortTier: 'light' })])
  assert.match(noReason, /class="wp9-effort" data-tier="light">轻 · low<\/span>/)
  assert.equal(noReason.includes('title=""'), false, '没有理由不能渲染空 title')
})

test('看板数据层：档位字段被规范化，脏值丢弃，旧数据照旧', () => {
  const plugin = loadPlugin()
  const { normalizePlanDetail, effortSummaryOf, effortLevelOf } = plugin.internals

  const detail = normalizePlanDetail(detailOf([
    card('T1', { effortTier: 'light', effortReason: '  规则得分 20  ' }),
    card('T2', { effortTier: 'BOGUS', effortReason: '垃圾' }),
    card('T3', { effortTier: 'critical' }),
  ]))
  assert.equal(detail.subtasks[0].effortTier, 'light')
  assert.equal(detail.subtasks[0].effortReason, '规则得分 20', '首尾空白要去掉')
  assert.equal('effortTier' in detail.subtasks[1], false, '非法档位当作没给')
  assert.equal('effortReason' in detail.subtasks[1], false)
  assert.equal(detail.subtasks[2].effortTier, 'critical')
  assert.equal('effortReason' in detail.subtasks[2], false)

  assert.deepEqual(effortSummaryOf(detail.subtasks), { light: 1, heavy: 0, critical: 1, total: 2 })
  assert.equal(effortSummaryOf([card('T1')]), null, '一条档位都没有时返回 null')
  assert.equal(effortLevelOf('light'), 'low')
  assert.equal(effortLevelOf('heavy'), 'high')
  assert.equal(effortLevelOf('critical'), 'max')
  assert.equal(effortLevelOf('bogus'), '')
})
