// 9.1.0 宿主接线测试：提示段、动态上下文、工具、路由、自动触发注册
import test from 'node:test'
import assert from 'node:assert/strict'

import { apply, PROMPT_SECTION, PLUGIN_VERSION, toolAdmittedFor, meta } from '../lib/host.js'

const CWD = '/tmp'

function fakeCtx() {
  const state = { sections: [], contexts: [], tools: [], routes: [], handlers: [], disposers: [] }
  const ctx = {
    systemPrompt: {
      section: (input) => {
        state.sections.push(input)
        return () => {}
      },
      context: (input) => {
        state.contexts.push(input)
        return () => {}
      },
    },
    tools: {
      register: (tool) => {
        state.tools.push(tool)
        return () => {}
      },
    },
    llm: { stream: async function* () {} },
    subagents: { startActivation: async () => ({ childId: 'c', result: Promise.resolve({ output: [], stopReason: 'completed' }), dispose: async () => {} }), interrupt: () => {} },
    effect: (fn) => {
      const disposer = fn()
      state.disposers.push(disposer)
      return () => {}
    },
    inject: (deps, callback) => {
      if (deps.includes('webServer')) {
        callback({
          ...ctx,
          webServer: {
            register: (route) => {
              state.routes.push(route)
              return () => {}
            },
          },
        })
      }
    },
    on: (event, handler) => {
      state.handlers.push({ event, handler })
      return () => {}
    },
    get: (key) => {
      if (key === 'workingDirectory') return { get: () => CWD }
      return undefined
    },
    logger: { warn: () => {} },
  }
  return { ctx, state }
}

test('版本与提示段：9.1.0、≤216 字符、注册时关闭插值', () => {
  assert.equal(PLUGIN_VERSION, '9.1.0')
  assert.equal(meta.version, '9.1.0')
  assert.ok(PROMPT_SECTION.length <= 216, `提示段 ${PROMPT_SECTION.length} 字符，超过 216`)
  assert.ok(PROMPT_SECTION.length >= 60)
  const { ctx, state } = fakeCtx()
  apply(ctx, { storeDir: '/tmp/wp-host-test' })
  const section = state.sections[0]
  assert.equal(section.name, 'dsh-workplan')
  assert.equal(section.interpolate, false)
  const context = state.contexts[0]
  assert.equal(context.name, 'dsh-workplan-state')
  assert.equal(context.interpolate, false)
  assert.equal(typeof context.text, 'function')
  assert.equal(context.text({ session: undefined }), '')
})

test('工具：6 个、都有 output 与 execute、参数可校验', () => {
  const { ctx, state } = fakeCtx()
  apply(ctx, { storeDir: '/tmp/wp-host-test' })
  assert.equal(state.tools.length, 6)
  for (const tool of state.tools) {
    assert.equal(typeof tool.name, 'string')
    assert.equal(typeof tool.execute, 'function')
    assert.equal(typeof tool.output?.render, 'function')
    assert.equal(typeof tool.output?.schema, 'object')
    assert.equal(tool.parameters.type, 'object')
  }
  const names = state.tools.map((tool) => tool.name).sort()
  assert.deepEqual(names, [
    'dsh_workplan_control',
    'dsh_workplan_learn',
    'dsh_workplan_plan',
    'dsh_workplan_run',
    'dsh_workplan_status',
    'dsh_workplan_subtask',
  ])
  const planTool = state.tools.find((tool) => tool.name === 'dsh_workplan_plan')
  return planTool.execute({}, { agent: { id: 'a', session: { id: 's', header: {} } } }).then((value) => {
    assert.equal(value.ok, false)
    assert.equal(value.error.code, 'CONFIG_INVALID')
  })
})

test('身份判定：主代理可见 5 个、子任务只见 subtask', () => {
  const root = { id: 'a', session: { id: 's', header: {} } }
  const child = { id: 'b', session: { id: 'c', header: { parentSession: 's', origin: 'subagent' } } }
  assert.equal(toolAdmittedFor('dsh_workplan_plan', root), true)
  assert.equal(toolAdmittedFor('dsh_workplan_subtask', root), false)
  assert.equal(toolAdmittedFor('dsh_workplan_plan', child), false)
  assert.equal(toolAdmittedFor('dsh_workplan_subtask', child), true)
})

test('路由：只注册两条、路径与鉴权正确；GET 返回列表、POST 校验参数', async () => {
  const { ctx, state } = fakeCtx()
  apply(ctx, { storeDir: '/tmp/wp-host-test' })
  assert.equal(state.routes.length, 2)
  const plans = state.routes.find((route) => route.path === '/dsh-workplan/v9/plans')
  const control = state.routes.find((route) => route.path === '/dsh-workplan/v9/control')
  assert.equal(plans.auth, 'required')
  assert.equal(control.auth, 'required')

  const response = () => {
    const captured = { statusCode: 0, headers: {}, body: '' }
    return {
      captured,
      get statusCode() {
        return captured.statusCode
      },
      set statusCode(value) {
        captured.statusCode = value
      },
      setHeader(name, value) {
        captured.headers[name] = value
      },
      end(body) {
        captured.body = body ?? ''
      },
    }
  }

  const getRes = response()
  await plans.handler({ method: 'GET', url: '/dsh-workplan/v9/plans' }, getRes)
  assert.equal(getRes.captured.statusCode, 200)
  const payload = JSON.parse(getRes.captured.body)
  assert.equal(payload.ok, true)
  assert.equal(payload.version, '9.1.0')
  assert.ok(Array.isArray(payload.plans))

  const badMethod = response()
  await control.handler({ method: 'GET', url: '/dsh-workplan/v9/control' }, badMethod)
  assert.equal(badMethod.captured.statusCode, 405)

  const badAction = response()
  await control.handler({ method: 'POST', url: '/dsh-workplan/v9/control?planId=x&action=publish' }, badAction)
  assert.equal(badAction.captured.statusCode, 400)
})

test('自动触发：注册的是 agent/pre-step 且被 effect 包裹', () => {
  const { ctx, state } = fakeCtx()
  apply(ctx, { storeDir: '/tmp/wp-host-test' })
  assert.ok(state.handlers.some((item) => item.event === 'agent/pre-step'))
  assert.ok(state.disposers.length >= 3)
})