// v9 接线层单测：插件入口注册、工具面、权限门禁、路由、服务主流程。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply, PROMPT_SECTION, PLUGIN_VERSION, toolAdmittedFor } from '../lib/host.js'
import { PlanStore } from '../lib/persist/store.js'
import { createPlan, setPlanState, setSubtaskState } from '../lib/plan/plan.js'

function fakeCtx(modelText) {
  const sections = []
  const contexts = []
  const tools = new Map()
  const routes = []
  const streamCalls = []
  const interrupted = []
  const ctx = {
    get(key) {
      if (key === 'workingDirectory') return { get: () => '/fake/session-dir' }
      return undefined
    },
    effect(fn) {
      fn()
      return () => {}
    },
    inject(deps, callback) {
      if (deps.includes('webServer')) callback(ctx)
    },
    on() {
      return () => {}
    },
    systemPrompt: {
      section(input) {
        sections.push(input)
        return () => {}
      },
      context(input) {
        contexts.push(input)
        return () => {}
      },
    },
    tools: {
      register(definition, options) {
        tools.set(definition.name, { definition, options })
        return () => {}
      },
    },
    llm: {
      stream(options) {
        streamCalls.push(options)
        return (async function* generate() {
          yield { type: 'text-delta', text: modelText ?? '{"kind":"simple","confidence":0.9,"reason":"一句话"}' }
          yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
      resolveModelInfo: async () => null,
    },
    subagents: {
      startActivation: async () => {
        throw new Error('测试里不应真正派发子代理')
      },
      interrupt: async (childId) => {
        interrupted.push(String(childId))
        return true
      },
    },
    webServer: {
      register(route) {
        routes.push(route)
        return () => {}
      },
    },
  }
  return { ctx, sections, contexts, tools, routes, streamCalls, interrupted }
}

const rootAgent = {
  id: 'session-1',
  session: { id: 'session-1', header: {} },
  model: { current: () => ({ provider: 'test', model: 'mock-model', reasoningEffort: 'high' }) },
}
const childAgent = {
  id: 'child-1',
  session: { id: 'child-1', header: { parentSession: 'session-1', origin: 'subagent' } },
  model: { current: () => ({ provider: 'test', model: 'mock-model' }) },
}

function boot(modelText) {
  const dir = mkdtempSync(join(tmpdir(), 'wp-host-'))
  const fake = fakeCtx(modelText)
  const service = apply(fake.ctx, { storeDir: dir, modelRegistryFile: null, triageCacheFile: null, cwd: dir })
  return { ...fake, service, dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

const complexTask = `请完成这次改造：
1. 读 src/engine.js 找出重复逻辑
2. 提取公共函数
3. 补单元测试并跑通`

test('入口：版本、提示段长度、6 个工具、1 条路由', () => {
  const app = boot()
  try {
    assert.equal(PLUGIN_VERSION, '9.0.0')
    assert.ok(PROMPT_SECTION.length <= 400, `提示段 ${PROMPT_SECTION.length} 字符，超过 400`)
    assert.equal(app.sections.length, 1)
    assert.equal(app.sections[0].name, 'dsh-workplan')

    assert.equal(app.tools.size, 6)
    const names = [...app.tools.keys()].sort()
    assert.deepEqual(names, [
      'dsh_workplan_control',
      'dsh_workplan_learn',
      'dsh_workplan_plan',
      'dsh_workplan_run',
      'dsh_workplan_status',
      'dsh_workplan_subtask',
    ])

    // 工具说明总字符数：旧版 14 个工具合计 4,619 字符；新版必须显著更省
    let total = 0
    const descriptions = new Set()
    for (const { definition } of app.tools.values()) {
      total += JSON.stringify({ description: definition.description, parameters: definition.parameters }).length
      assert.ok(definition.description.length > 5)
      assert.equal(descriptions.has(definition.description), false, '工具说明不允许重复')
      descriptions.add(definition.description)
    }
    assert.ok(total < 3_000, `工具说明合计 ${total} 字符，未明显低于旧版 4,619`)

    assert.equal(app.routes.length, 2)
    assert.equal(app.routes[0].path, '/dsh-workplan/v9/plans')
    assert.equal(app.routes[0].auth, 'required')
    assert.equal(app.routes[1].path, '/dsh-workplan/v9/control')
    assert.equal(app.routes[1].auth, 'required')
  } finally {
    app.cleanup()
  }
})

test('权限门禁：主代理与子任务拿到的工具不同', () => {
  assert.equal(toolAdmittedFor('dsh_workplan_plan', rootAgent), true)
  assert.equal(toolAdmittedFor('dsh_workplan_subtask', rootAgent), false)
  assert.equal(toolAdmittedFor('dsh_workplan_subtask', childAgent), true)
  assert.equal(toolAdmittedFor('dsh_workplan_run', childAgent), false)
  assert.equal(toolAdmittedFor('dsh_workplan_plan', undefined), false)
})

test('简单任务：返回 skip，且一次模型调用都没有', async () => {
  const app = boot()
  try {
    const tool = app.tools.get('dsh_workplan_plan').definition
    const result = await tool.execute({ task: '你好' }, { agent: rootAgent })
    assert.equal(result.ok, true)
    assert.equal(result.decision, 'skip')
    assert.equal(app.streamCalls.length, 0)
    assert.equal(app.service.notice('session-1'), '')
  } finally {
    app.cleanup()
  }
})

test('复杂任务：建计划、落盘、动态上下文出现、状态可查', async () => {
  const app = boot()
  try {
    const planTool = app.tools.get('dsh_workplan_plan').definition
    const created = await planTool.execute({ task: complexTask }, { agent: rootAgent })
    assert.equal(created.ok, true)
    assert.equal(created.decision, 'plan')
    assert.equal(created.subtasks.length, 3)
    assert.ok(created.planId)
    assert.equal(app.streamCalls.length, 0, '显式清单不应触发模型规划')

    const detail = app.service.planDetail(created.planId)
    assert.equal(detail.cwd, '/fake/session-dir', '计划必须记录会话真实工作目录')

    const files = readdirSync(app.dir).filter((name) => name.endsWith('.json'))
    assert.ok(files.length >= 1, '计划应已落盘')

    const notice = app.service.notice('session-1')
    assert.match(notice, /工作计划/)
    const contextText = app.contexts[0].text({ session: { id: 'session-1' } })
    assert.match(contextText, /工作计划/)
    assert.equal(app.contexts[0].text({ session: { id: 'other' } }), '')

    const statusTool = app.tools.get('dsh_workplan_status').definition
    const status = await statusTool.execute({}, { agent: rootAgent })
    assert.equal(status.ok, true)
    assert.equal(status.progress.total, 3)
    assert.equal(status.state, 'draft')

    const controlTool = app.tools.get('dsh_workplan_control').definition
    const held = await controlTool.execute({ action: 'hold' }, { agent: rootAgent })
    assert.equal(held.state, 'paused')
    const budget = await controlTool.execute({ action: 'budget', value: 50_000 }, { agent: rootAgent })
    assert.match(budget.note, /50000/)

    const learnTool = app.tools.get('dsh_workplan_learn').definition
    const lessons = await learnTool.execute({ limit: 5 }, { agent: rootAgent })
    assert.equal(lessons.ok, true)
    assert.ok(Array.isArray(lessons.lessons))
  } finally {
    app.cleanup()
  }
})

test('规则拿不准时用会话模型判定；模型说简单就跳过', async () => {
  const app = boot('{"kind":"simple","confidence":0.8,"reason":"一句话能答完"}')
  try {
    const tool = app.tools.get('dsh_workplan_plan').definition
    const result = await tool.execute(
      { task: '帮我整理一份关于新能源汽车行业的材料，看看有哪些值得关注的地方，给个初步判断' },
      { agent: rootAgent },
    )
    assert.equal(result.ok, true)
    assert.equal(result.decision, 'skip')
    assert.equal(app.streamCalls.length, 1)
    // 跟随会话：必须带上会话里指定的推理等级
    assert.equal(app.streamCalls[0].reasoningEffort, 'high')
    assert.equal(app.streamCalls[0].model, 'mock-model')
  } finally {
    app.cleanup()
  }
})

test('路由：GET 返回 JSON，非 GET 返回 405，未知计划返回 404', async () => {
  const app = boot()
  try {
    const route = app.routes[0]
    const responses = []
    const fakeRes = () => {
      const res = {
        statusCode: 0,
        headers: {},
        body: '',
        setHeader(name, value) {
          res.headers[name] = value
        },
        end(body) {
          res.body = body ?? ''
        },
      }
      responses.push(res)
      return res
    }

    const listRes = fakeRes()
    route.handler({ method: 'GET', url: '/dsh-workplan/v9/plans' }, listRes)
    assert.equal(listRes.statusCode, 200)
    const payload = JSON.parse(listRes.body)
    assert.equal(payload.ok, true)
    assert.ok(Array.isArray(payload.plans))

    const postRes = fakeRes()
    route.handler({ method: 'POST', url: '/dsh-workplan/v9/plans' }, postRes)
    assert.equal(postRes.statusCode, 405)

    const missingRes = fakeRes()
    route.handler({ method: 'GET', url: '/dsh-workplan/v9/plans?planId=wp-nope-0000' }, missingRes)
    assert.equal(missingRes.statusCode, 404)
  } finally {
    app.cleanup()
  }
})

test('看板控制路由：GET 拒绝、hold 生效、未知动作拒绝', async () => {
  const app = boot()
  try {
    const planTool = app.tools.get('dsh_workplan_plan').definition
    const created = await planTool.execute({ task: complexTask }, { agent: rootAgent })
    const planId = created.planId
    const route = app.routes[1]

    const fakeRes = () => {
      const res = {
        statusCode: 0,
        headers: {},
        body: '',
        setHeader(name, value) {
          res.headers[name] = value
        },
        end(body) {
          res.body = body ?? ''
        },
      }
      return res
    }

    const getRes = fakeRes()
    await route.handler({ method: 'GET', url: `/dsh-workplan/v9/control?planId=${planId}&action=hold` }, getRes)
    assert.equal(getRes.statusCode, 405)

    const holdRes = fakeRes()
    await route.handler({ method: 'POST', url: `/dsh-workplan/v9/control?planId=${planId}&action=hold` }, holdRes)
    assert.equal(holdRes.statusCode, 200)
    assert.equal(JSON.parse(holdRes.body).state, 'paused')

    const badRes = fakeRes()
    await route.handler({ method: 'POST', url: `/dsh-workplan/v9/control?planId=${planId}&action=resume` }, badRes)
    assert.equal(badRes.statusCode, 400)

    const missingRes = fakeRes()
    await route.handler({ method: 'POST', url: '/dsh-workplan/v9/control?planId=wp-none-0000&action=hold' }, missingRes)
    assert.equal(missingRes.statusCode, 404)
  } finally {
    app.cleanup()
  }
})

test('启动恢复：上次被中断的执行会被标成暂停/跳过，不再显示"正在做"', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp-recover-'))
  try {
    // 先落盘一份"上次正在跑"的计划，再启动服务，验证启动恢复
    const store = new PlanStore({ dir })
    const plan = createPlan({
      task: '旧任务',
      intent: '旧任务',
      subtasks: [
        { id: 'T1', title: '取证', goal: '取证。', inputs: [], deliverable: '清单', acceptance: [{ id: 'A1', text: '有出处' }], quality: [], dependsOn: [], kind: 'analysis', readOnly: true },
        { id: 'T2', title: '撰写', goal: '撰写。', inputs: [], deliverable: '文档', acceptance: [{ id: 'A1', text: '完整' }], quality: [], dependsOn: ['T1'], kind: 'doc', readOnly: false },
      ],
      triage: { kind: 'complex', confidence: 1, reason: 'x', source: 'rule' },
      now: 1,
    })
    setSubtaskState(plan, 'T1', 'running', { attempts: 1 })
    setPlanState(plan, 'running')
    store.save(plan)

    const fake = fakeCtx()
    const service = apply(fake.ctx, { storeDir: dir, modelRegistryFile: null, triageCacheFile: null })
    const loaded = service.planDetail(plan.planId)
    assert.equal(loaded.state, 'paused')
    assert.equal(loaded.records.T1.state, 'skipped')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('取消：会按 childId 精确打断正在跑的子代理', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp-int-'))
  try {
    // 先启动服务（启动恢复会清理"遗留 running"），再写入一份"刚刚开始跑"的计划
    const fake = fakeCtx()
    const service = apply(fake.ctx, { storeDir: dir, modelRegistryFile: null, triageCacheFile: null })
    const store = new PlanStore({ dir })
    const plan = createPlan({
      task: '任务',
      intent: '任务',
      subtasks: [
        { id: 'T1', title: '取证', goal: '取证。', inputs: [], deliverable: '清单', acceptance: [{ id: 'A1', text: '有出处' }], quality: [], dependsOn: [], kind: 'analysis', readOnly: true },
      ],
      triage: { kind: 'complex', confidence: 1, reason: 'x', source: 'rule' },
      now: 1,
    })
    setSubtaskState(plan, 'T1', 'running', { attempts: 1, childId: 'child-live-1' })
    setPlanState(plan, 'running')
    store.save(plan)

    const result = await service.control({ sessionId: 's1', planId: plan.planId, action: 'cancel', agent: { id: 's1' } })
    assert.equal(result.ok, true)
    assert.deepEqual(fake.interrupted, ['child-live-1'])
    const after = service.planDetail(plan.planId)
    assert.equal(after.state, 'cancelled')
    assert.equal(after.records.T1.state, 'skipped', '取消时在途记录必须同步标成跳过')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('待确认问题：开始执行时自动清空，不会永远挂着', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp-pq-'))
  try {
    const fake = fakeCtx()
    const service = apply(fake.ctx, { storeDir: dir, modelRegistryFile: null, triageCacheFile: null })
    const store = new PlanStore({ dir })
    const plan = createPlan({
      task: '任务',
      intent: '任务',
      subtasks: [
        { id: 'T1', title: '取证', goal: '取证。', inputs: [], deliverable: '清单', acceptance: [{ id: 'A1', text: '有出处' }], quality: [], dependsOn: [], kind: 'analysis', readOnly: true },
      ],
      triage: { kind: 'complex', confidence: 1, reason: 'x', source: 'rule' },
      now: 1,
    })
    plan.pendingQuestions = ['用什么数据口径？']
    store.save(plan)

    await service.control({ sessionId: 's1', planId: plan.planId, action: 'resume', agent: { id: 's1' } })
    assert.deepEqual(service.planDetail(plan.planId).pendingQuestions, [], '开始执行后必须清空待确认问题')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('子任务上报：进度记录不崩、escalate 缺问题时拒收', async () => {
  const app = boot()
  try {
    const subtaskTool = app.tools.get('dsh_workplan_subtask').definition
    const progress = await subtaskTool.execute({ action: 'progress', note: '已读一半代码' }, { agent: childAgent })
    assert.equal(progress.ok, true)
    const bad = await subtaskTool.execute({ action: 'escalate' }, { agent: childAgent })
    assert.equal(bad.ok, false)
    const good = await subtaskTool.execute({ action: 'escalate', question: '要改哪个文件？', options: ['A', 'B'] }, { agent: childAgent })
    assert.equal(good.ok, true)
    // 主代理不能调用子任务工具
    const denied = await subtaskTool.execute({ action: 'progress', note: 'x' }, { agent: rootAgent })
    assert.equal(denied.ok, false)
  } finally {
    app.cleanup()
  }
})
