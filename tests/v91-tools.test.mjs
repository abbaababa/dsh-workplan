// 9.1.0 工具层测试（tools/define.ts + tools/workplan.ts）：
//   1. 6 个工具的形状、schema 预算、延迟加载；
//   2. 参数自校验：必填 / 类型 / 枚举 / 数组元素 / 数字范围 / JSON 字符串参数；
//   3. 身份门禁：主代理 5 个、子任务只有 subtask；
//   4. 错误形状统一 + execute 永不抛异常；
//   5. output.render 只输出紧凑 JSON；返回值只带下一步需要的字段。

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  createWorkplanControlTool,
  createWorkplanLearnTool,
  createWorkplanPlanTool,
  createWorkplanRunTool,
  createWorkplanStatusTool,
  createWorkplanSubtaskTool,
} from '../lib/tools/workplan.js'
import { compactJson, failResult, identityOf, isRootSession, parentSessionOf, renderToolValue } from '../lib/tools/define.js'

const SCHEMA_BUDGET = 1920

const FAILURE_CODES = new Set([
  'MODEL_RATE_LIMITED', 'MODEL_QUOTA_EXCEEDED', 'MODEL_TIMEOUT', 'MODEL_CONTEXT_OVERFLOW',
  'MODEL_UNSUPPORTED_PARAM', 'MODEL_UNAVAILABLE', 'MODEL_BAD_OUTPUT', 'MODEL_EMPTY_OUTPUT',
  'CANCELLED', 'NETWORK_ERROR', 'TRIAGE_FAILED', 'DECOMPOSE_EMPTY', 'DECOMPOSE_TOO_MANY',
  'DECOMPOSE_NOT_ATOMIC', 'DECOMPOSE_INVALID', 'PLAN_NOT_FOUND', 'PLAN_STATE_INVALID',
  'PLAN_BUDGET_EXCEEDED', 'PLAN_SUBTASK_EXCEEDED', 'PLAN_NOT_READY', 'SUBTASK_FAILED',
  'SUBTASK_BLOCKED', 'SUBTASK_TIMEOUT', 'SUBTASK_PARTIAL', 'VERIFY_FAILED', 'JUDGE_FAILED',
  'EVIDENCE_MISSING', 'EVIDENCE_INVALID', 'STORE_IO', 'STORE_CORRUPT', 'CONFIG_INVALID',
  'NOT_AUTHORIZED', 'UNEXPECTED',
])

const ROOT = { id: 'agent-root', session: { id: 's-root', header: { cwd: '/tmp' } } }
const CHILD = { id: 'agent-child', session: { id: 's-child', header: { parentSession: 's-root', origin: 'subagent' } } }
const ORPHAN = { id: 'agent-orphan', session: { id: 's-orphan', header: { parentSession: 's-root' } } }
const NO_HEADER = { id: 'agent-bare', session: { id: 's-bare' } }

function failValue(code, message, publicMessage) {
  return { ok: false, value: { ok: false, error: { code, message } }, publicMessage }
}

function fakePlan(overrides = {}) {
  return {
    planId: 'P1',
    state: 'ready',
    subtasks: [
      { id: 'S1', title: '取数', deliverable: 'data.csv', dependsOn: [] },
      { id: 'S2', title: '出报告', deliverable: 'report.md', dependsOn: ['S1'] },
    ],
    pendingQuestions: [],
    ...overrides,
  }
}

function fakeService(overrides = {}) {
  const calls = []
  const plan = fakePlan()
  const service = {
    calls,
    async planTask(input) {
      calls.push(['planTask', input])
      return {
        ok: true,
        value: {
          decision: 'plan',
          triage: { kind: 'complex', confidence: 0.9, reason: '多目标且需要产物', source: 'model' },
          plan,
          strategy: 'model',
          note: '已建计划 P1',
        },
      }
    },
    async runPlanFor(input) {
      calls.push(['runPlanFor', input])
      return { ok: true, value: { state: 'done', done: 2, total: 2, blocked: [], summary: '全部完成', usage: {} } }
    },
    status(sessionId, planId) {
      calls.push(['status', sessionId, planId])
      return {
        ok: true,
        value: {
          planId: 'P1',
          state: 'running',
          progress: { done: 1, total: 2, percent: 50, ready: 1, blocked: 0, skipped: 0 },
          usage: { requests: 3 },
          budget: { maxTokens: 50000, reserveTokens: 7500 },
          summary: '取数已完成，出报告待做',
          next: ['S2'],
          pendingQuestions: [],
          degradation: null,
        },
      }
    },
    async control(input) {
      calls.push(['control', input])
      return { ok: true, value: { planId: input.planId ?? 'P1', action: input.action, state: 'paused', note: '已暂停', newPlanId: null } }
    },
    lessons(limit) {
      calls.push(['lessons', limit])
      return ['P1/S2 出报告：缺少命令退出码']
    },
    noteForSession(sessionId, note) {
      calls.push(['noteForSession', sessionId, note])
    },
  }
  return Object.assign(service, overrides)
}

function toolsOf(service) {
  const list = [
    createWorkplanPlanTool(service),
    createWorkplanRunTool(service),
    createWorkplanStatusTool(service),
    createWorkplanControlTool(service),
    createWorkplanSubtaskTool(service),
    createWorkplanLearnTool(service),
  ]
  return { list, byName: new Map(list.map((tool) => [tool.name, tool])) }
}

function call(tool, args, agent) {
  return tool.execute(args, agent === undefined ? {} : { agent })
}

function assertErrorShape(value, expectedCode) {
  assert.equal(value.ok, false, `期望失败，实际：${JSON.stringify(value)}`)
  assert.deepEqual(Object.keys(value).sort(), ['error', 'ok'])
  assert.deepEqual(Object.keys(value.error).sort(), ['code', 'message'])
  assert.equal(typeof value.error.code, 'string')
  assert.ok(FAILURE_CODES.has(value.error.code), `未知错误码：${value.error.code}`)
  assert.equal(typeof value.error.message, 'string')
  assert.ok(value.error.message.trim().length > 0, '错误信息不能为空')
  if (expectedCode) assert.equal(value.error.code, expectedCode)
}

test('6 个工具：名字、output、execute、schema 预算（≤1920 字符）', () => {
  const { list, byName } = toolsOf(fakeService())
  assert.equal(list.length, 6)
  assert.deepEqual(
    [...byName.keys()].sort(),
    ['dsh_workplan_control', 'dsh_workplan_learn', 'dsh_workplan_plan', 'dsh_workplan_run', 'dsh_workplan_status', 'dsh_workplan_subtask'],
  )
  let total = 0
  for (const tool of list) {
    assert.equal(typeof tool.description, 'string')
    assert.ok(tool.description.length > 0)
    assert.equal(tool.parameters.type, 'object')
    assert.equal(tool.parameters.additionalProperties, false)
    assert.equal(typeof tool.parameters.properties, 'object')
    assert.equal(typeof tool.output, 'object')
    assert.equal(typeof tool.output.render, 'function')
    assert.equal(tool.output.schema.type, 'object')
    assert.equal(typeof tool.execute, 'function')
    total += JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters }).length
  }
  assert.ok(total <= SCHEMA_BUDGET, `6 个工具 schema 合计 ${total} 字符，超过 ${SCHEMA_BUDGET}`)
  for (const name of ['dsh_workplan_plan', 'dsh_workplan_run', 'dsh_workplan_status', 'dsh_workplan_control', 'dsh_workplan_subtask']) {
    assert.equal(byName.get(name).deferLoading, undefined, `${name} 不该延迟加载`)
  }
  assert.equal(byName.get('dsh_workplan_learn').deferLoading, true)
})

test('参数自校验：缺参、类型、枚举、数组元素、数字范围一律拒收且不碰业务', async () => {
  const service = fakeService()
  const { byName } = toolsOf(service)
  const plan = byName.get('dsh_workplan_plan')
  const status = byName.get('dsh_workplan_status')
  const control = byName.get('dsh_workplan_control')
  const subtask = byName.get('dsh_workplan_subtask')
  const learn = byName.get('dsh_workplan_learn')

  // 前三列：工具 / 调用身份 / 参数 / 期望的错误信息片段
  const cases = [
    [plan, ROOT, {}, '缺少必填参数：task'],
    [plan, ROOT, { task: '   ' }, '缺少必填参数：task'],
    [plan, ROOT, { task: 123 }, 'task 必须是字符串'],
    [plan, ROOT, { task: '做点事', mode: 'bogus' }, 'mode 只能是：auto / force'],
    [status, ROOT, { planId: 5 }, 'planId 必须是字符串'],
    [control, ROOT, {}, '缺少必填参数：action'],
    [control, ROOT, { action: 'boom' }, 'action 只能是'],
    [control, ROOT, { action: 'budget', value: '5000' }, 'value 必须是数字'],
    [control, ROOT, { action: 'budget', value: 100 }, 'value 不能小于 2000'],
    [subtask, CHILD, { action: 'progress' }, 'progress 必须写清 note'],
    [subtask, CHILD, { action: 'escalate', note: '卡住了' }, 'escalate 必须写清 question'],
    [subtask, CHILD, { action: 'escalate', question: '选哪个？', options: ['a', 3] }, 'options[1] 必须是字符串'],
    [subtask, CHILD, { action: 'progress', note: 'ok', options: 'a' }, 'options 必须是数组'],
    [learn, ROOT, { limit: 999 }, 'limit 不能大于 20'],
  ]
  for (const [tool, agent, args, hint] of cases) {
    const value = await call(tool, args, agent)
    assertErrorShape(value, 'CONFIG_INVALID')
    assert.ok(value.error.message.includes(hint), `期望包含「${hint}」，实际：${value.error.message}`)
  }
  for (const args of [null, undefined, 42, [], 'not-json']) {
    const value = await call(plan, args, ROOT)
    assertErrorShape(value, 'CONFIG_INVALID')
  }
  assert.equal(service.calls.length, 0, '参数不合格时不允许调用业务层')
})

test('参数宽容：JSON 字符串参数、首尾空白、多余字段与 null 可选参数都能接受', async () => {
  const service = fakeService()
  const { byName } = toolsOf(service)
  const plan = byName.get('dsh_workplan_plan')
  const value = await call(plan, '{"task":"  复杂任务  ","extra":1,"mode":null}', ROOT)
  assert.equal(value.ok, true)
  const planCall = service.calls.find((item) => item[0] === 'planTask')
  assert.equal(planCall[1].task, '复杂任务')
  assert.equal(planCall[1].mode, 'auto')
  assert.equal(planCall[1].extra, undefined)
})

test('身份门禁：主代理可用 5 个、子任务只有 subtask，越权不碰业务', async () => {
  const service = fakeService()
  const { byName } = toolsOf(service)
  const rootTools = ['dsh_workplan_plan', 'dsh_workplan_run', 'dsh_workplan_status', 'dsh_workplan_control', 'dsh_workplan_learn']
  const argsFor = {
    dsh_workplan_plan: { task: '复杂任务' },
    dsh_workplan_run: {},
    dsh_workplan_status: {},
    dsh_workplan_control: { action: 'hold' },
    dsh_workplan_learn: {},
    dsh_workplan_subtask: { action: 'progress', note: '做到一半' },
  }

  // 主代理：5 个可用、subtask 拒收
  for (const name of rootTools) {
    const value = await call(byName.get(name), argsFor[name], ROOT)
    assert.equal(value.ok, true, `${name} 主代理应可用：${JSON.stringify(value)}`)
  }
  const rootSubtask = await call(byName.get('dsh_workplan_subtask'), argsFor.dsh_workplan_subtask, ROOT)
  assertErrorShape(rootSubtask, 'NOT_AUTHORIZED')

  // 子任务会话：5 个全部拒收，且不调用业务层
  const serviceChild = fakeService()
  const childTools = toolsOf(serviceChild).byName
  for (const name of rootTools) {
    const value = await call(childTools.get(name), argsFor[name], CHILD)
    assertErrorShape(value, 'NOT_AUTHORIZED')
  }
  assert.equal(serviceChild.calls.length, 0, '子任务越权时不允许调用业务层')

  // 子任务会话：subtask 可用，备注写到父会话
  const childNote = await call(childTools.get('dsh_workplan_subtask'), { action: 'progress', note: '做到一半' }, CHILD)
  assert.equal(childNote.ok, true)
  const note = serviceChild.calls.find((item) => item[0] === 'noteForSession')
  assert.equal(note[1], 's-root')
  assert.ok(note[2].includes('做到一半'))

  // 只有父会话、没有 origin 的会话也算子会话
  const orphan = await call(childTools.get('dsh_workplan_status'), {}, ORPHAN)
  assertErrorShape(orphan, 'NOT_AUTHORIZED')

  // 没有会话头 / 没有 agent：主代理工具一律拒收
  for (const agent of [NO_HEADER, undefined]) {
    for (const name of rootTools) {
      const value = await call(childTools.get(name), argsFor[name], agent)
      assertErrorShape(value, 'NOT_AUTHORIZED')
    }
  }
  assert.equal(identityOf({}).isRoot, false)
  assert.equal(isRootSession(ROOT), true)
  assert.equal(isRootSession(CHILD), false)
  assert.equal(parentSessionOf(CHILD), 's-root')
  assert.equal(parentSessionOf(ROOT), null)
  assert.equal(parentSessionOf(NO_HEADER), null)
})

test('execute 永不抛异常：业务异常折叠成统一错误形状', async () => {
  const { byName } = toolsOf(fakeService())

  const throwing = new Error('boom')
  const planThrows = toolsOf(fakeService({ planTask: async () => { throw throwing } })).byName
  const value1 = await call(planThrows.get('dsh_workplan_plan'), { task: '复杂任务' }, ROOT)
  assertErrorShape(value1, 'UNEXPECTED')
  assert.equal(value1.error.message, 'boom')

  const aborted = Object.assign(new Error('aborted by user'), { name: 'AbortError' })
  const runThrows = toolsOf(fakeService({ runPlanFor: async () => { throw aborted } })).byName
  const value2 = await call(runThrows.get('dsh_workplan_run'), {}, ROOT)
  assertErrorShape(value2, 'CANCELLED')

  const statusThrows = toolsOf(fakeService({ status: () => { throw new SyntaxError('bad json') } })).byName
  const value3 = await call(statusThrows.get('dsh_workplan_status'), {}, ROOT)
  assertErrorShape(value3, 'MODEL_BAD_OUTPUT')

  const emptyRun = toolsOf(fakeService({ runPlanFor: async () => undefined })).byName
  const value4 = await call(emptyRun.get('dsh_workplan_run'), {}, ROOT)
  assertErrorShape(value4, 'UNEXPECTED')

  const reassign = toolsOf(fakeService({
    control: async () => {
      throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })
    },
  })).byName
  const value5 = await call(reassign.get('dsh_workplan_control'), { action: 'hold' }, ROOT)
  assertErrorShape(value5, 'NETWORK_ERROR')

  // 业务层返回的 Result 失败：原样折叠，保留具体原因
  const resultFail = toolsOf(fakeService({
    status: () => ({ ok: false, error: { code: 'PLAN_NOT_FOUND', message: '找不到计划 P9', publicMessage: '找不到这个计划', retryable: false } }),
  })).byName
  const value6 = await call(resultFail.get('dsh_workplan_status'), { planId: 'P9' }, ROOT)
  assertErrorShape(value6, 'PLAN_NOT_FOUND')
  assert.equal(value6.error.message, '找不到计划 P9')

  // failResult 兜底：空 message 时用 publicMessage
  const fallback = failResult({ code: 'CONFIG_INVALID', message: '  ', publicMessage: '插件配置不合法' })
  assert.deepEqual(fallback, { ok: false, error: { code: 'CONFIG_INVALID', message: '插件配置不合法' } })
  // 所有失败工具调用都返回同一个形状
  assert.equal(byName.size, 6)
})

test('output.render 只输出紧凑 JSON，且渲染本身不抛异常', async () => {
  const service = fakeService()
  const { byName } = toolsOf(service)
  const value = await call(byName.get('dsh_workplan_status'), {}, ROOT)
  const rendered = byName.get('dsh_workplan_status').output.render({}, value)
  assert.equal(rendered.length, 1)
  assert.equal(rendered[0].type, 'text')
  assert.equal(rendered[0].text, JSON.stringify(value))
  assert.ok(!rendered[0].text.includes('\n'))
  assert.ok(!rendered[0].text.includes(': '))
  assert.ok(!rendered[0].text.includes(', '))

  const failed = await call(byName.get('dsh_workplan_plan'), {}, ROOT)
  const failedText = byName.get('dsh_workplan_plan').output.render({}, failed)
  assert.equal(failedText[0].text, JSON.stringify(failed))
  assert.ok(failedText[0].text.startsWith('{"ok":false,"error":{"code":"CONFIG_INVALID"'))

  assert.equal(compactJson(undefined), '{}')
  assert.equal(compactJson({ a: [1, 2] }), '{"a":[1,2]}')
  const circular = { ok: true }
  circular.self = circular
  assert.doesNotThrow(() => renderToolValue({}, circular))
  assert.deepEqual(JSON.parse(renderToolValue({}, circular)[0].text).ok, false)
})

test('返回值只给下一步需要的字段：空字段不出现、列表有上限', async () => {
  const plan = fakePlan({ pendingQuestions: ['要 CSV 还是 Excel？', '放哪个目录？', '要不要图表？', '第四问？'] })

  const { byName: built } = toolsOf(fakeService())
  const planOk = await call(built.get('dsh_workplan_plan'), { task: '复杂任务' }, ROOT)
  assert.equal(planOk.ok, true)
  assert.equal(planOk.planId, 'P1')
  assert.equal(planOk.state, 'ready')
  assert.equal(planOk.strategy, 'model')
  assert.deepEqual(planOk.subtasks[0], { id: 'S1', title: '取数', deliverable: 'data.csv', dependsOn: [] })
  assert.equal(planOk.pendingQuestions, undefined, '没有待确认问题时不返回该字段')

  const { byName: withQuestions } = toolsOf(fakeService({
    planTask: async () => ({ ok: true, value: { decision: 'plan', triage: { kind: 'complex', confidence: 0.8, reason: '目标不明确', source: 'model' }, plan, strategy: 'model', note: '已建计划' } }),
  }))
  const asked = await call(withQuestions.get('dsh_workplan_plan'), { task: '复杂任务' }, ROOT)
  assert.equal(asked.pendingQuestions.length, 3, '待确认问题最多回 3 条')

  const { byName: skip } = toolsOf(fakeService({
    planTask: async () => ({ ok: true, value: { decision: 'skip', triage: { kind: 'simple', confidence: 1, reason: '一句话能答', source: 'rule' }, plan: null, strategy: 'none', note: '简单任务：插件不参与执行' } }),
  }))
  const skipped = await call(skip.get('dsh_workplan_plan'), { task: '今天几号' }, ROOT)
  assert.equal(skipped.ok, true)
  assert.equal(skipped.decision, 'skip')
  assert.deepEqual(Object.keys(skipped).sort(), ['decision', 'note', 'ok', 'triage'])

  const runOk = await call(built.get('dsh_workplan_run'), {}, ROOT)
  assert.equal(runOk.ok, true)
  assert.equal(runOk.blocked, undefined)
  assert.equal(runOk.planId, undefined, '没传 planId 时不回显')
  assert.equal(runOk.state, 'done')

  const { byName: runBlocked } = toolsOf(fakeService({
    runPlanFor: async () => ({ ok: true, value: { state: 'blocked', done: 1, total: 2, blocked: ['S2'], summary: 'S2 卡住：缺数据源' } }),
  }))
  const blocked = await call(runBlocked.get('dsh_workplan_run'), { planId: 'P1' }, ROOT)
  assert.deepEqual(blocked.blocked, ['S2'])
  assert.equal(blocked.planId, 'P1')

  const statusOk = await call(built.get('dsh_workplan_status'), {}, ROOT)
  assert.deepEqual(statusOk.progress, { done: 1, total: 2, percent: 50, ready: 1, blocked: 0, skipped: 0 })
  assert.equal(statusOk.degradation, undefined)
  assert.equal(statusOk.pendingQuestions, undefined)
  assert.deepEqual(statusOk.next, ['S2'])

  const { byName: longNext } = toolsOf(fakeService({
    status: () => ({
      ok: true,
      value: {
        planId: 'P1', state: 'blocked',
        progress: { done: 0, total: 12, percent: 0, ready: 12, blocked: 0, skipped: 0 },
        usage: {}, budget: { maxTokens: 1, reserveTokens: 1 }, summary: 's',
        next: Array.from({ length: 12 }, (_, index) => `S${index + 1}`),
        pendingQuestions: ['确认吗？'],
        degradation: '模型拆解不可用，已退回本地规则',
      },
    }),
  }))
  const longStatus = await call(longNext.get('dsh_workplan_status'), {}, ROOT)
  assert.equal(longStatus.next.length, 10)
  assert.deepEqual(longStatus.pendingQuestions, ['确认吗？'])
  assert.ok(longStatus.degradation.includes('本地规则'))

  const held = await call(built.get('dsh_workplan_control'), { action: 'hold' }, ROOT)
  assert.equal(held.ok, true)
  assert.equal(held.newPlanId, undefined)
  assert.equal(held.state, 'paused')

  const { byName: replanned } = toolsOf(fakeService({
    control: async (input) => ({ ok: true, value: { planId: 'P2', action: input.action, state: 'draft', note: '已重拆', newPlanId: 'P2' } }),
  }))
  const replan = await call(replanned.get('dsh_workplan_control'), { action: 'replan' }, ROOT)
  assert.equal(replan.newPlanId, 'P2')

  const learned = await call(built.get('dsh_workplan_learn'), {}, ROOT)
  assert.equal(learned.count, 1)
  assert.equal(learned.note, undefined)

  const emptyService = fakeService()
  emptyService.lessons = (limit) => {
    emptyService.calls.push(['lessons', limit])
    return []
  }
  const empty = await call(toolsOf(emptyService).byName.get('dsh_workplan_learn'), { limit: 3 }, ROOT)
  assert.equal(empty.count, 0)
  assert.ok(empty.note.includes('还没有'))
  const limitCall = emptyService.calls.find((item) => item[0] === 'lessons')
  assert.equal(limitCall[1], 3, 'limit 原样传给业务层')

  // limit 越界/小数/缺省都会被夹到 1..20 的整数（缺省 8）
  const clampService = fakeService()
  const learnTool = toolsOf(clampService).byName.get('dsh_workplan_learn')
  await call(learnTool, { limit: 20 }, ROOT)
  await call(learnTool, { limit: 1 }, ROOT)
  await call(learnTool, {}, ROOT)
  const limits = clampService.calls.filter((item) => item[0] === 'lessons').map((item) => item[1])
  assert.deepEqual(limits, [20, 1, 8])
})

test('subtask：进度与受阻的文案、可选项上限、父会话写入口径', async () => {
  const service = fakeService()
  const { byName } = toolsOf(service)
  const subtask = byName.get('dsh_workplan_subtask')

  const progress = await call(subtask, { action: 'progress', note: '已完成取数，正在校验' }, CHILD)
  assert.equal(progress.ok, true)
  assert.equal(progress.action, 'progress')
  assert.ok(progress.note.includes('证据块'))

  const escalate = await call(
    subtask,
    { action: 'escalate', question: '数据源用哪个？', options: ['A：本地', 'B：接口', 'C：手工', 'D：超出的第四个'] },
    CHILD,
  )
  assert.equal(escalate.ok, true)
  assert.equal(escalate.action, 'escalate')
  assert.ok(escalate.note.includes('停止推进'))

  const notes = service.calls.filter((item) => item[0] === 'noteForSession')
  assert.equal(notes.length, 2)
  for (const note of notes) assert.equal(note[1], 's-root')
  assert.ok(notes[0][2].startsWith('子任务进度：'))
  assert.ok(notes[1][2].startsWith('子任务受阻：'))
  const options = notes[1][2].match(/可选项：(.*)）/)[1].split(' / ')
  assert.deepEqual(options, ['A：本地', 'B：接口', 'C：手工'], '可选项最多 3 个')
})
