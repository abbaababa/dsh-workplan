import test from 'node:test'
import assert from 'node:assert/strict'
import { apply, inject, workplanToolAdmitted } from '../src/host.js'
import { createAdaptiveProbeTool } from '../src/adaptive-probe.js'
import { OpenRouterCatalog } from '../src/catalog.js'
import { createWorkplanRuntime } from '../src/runtime.js'
import { capability, makeAgent, makeCtx, makeSession, populatedCatalog } from './v7-helper.mjs'

function liveApply(ctx) {
  const registrations = { tools: [], events: [], routes: [], sections: [] }
  ctx.effect = (fn) => fn?.()
  ctx.systemPrompt = { section: (value) => registrations.sections.push(value) }
  ctx.tools = { register: (tool, options) => registrations.tools.push({ tool, options }) }
  ctx.on = (name) => { registrations.events.push(name); return () => {} }
  ctx.inject = (_deps, fn) => fn({
    effect: (dispose) => dispose?.(),
    webServer: { register: (route) => registrations.routes.push(route) },
  })
  const runtime = apply(ctx, { minRequestIntervalMs: 1000 })
  return { runtime, registrations }
}

test('host registers 15 scoped tools and all budget and evidence lifecycle events', () => {
  const session = makeSession()
  const ctx = makeCtx({ sessions: [session] })
  const { registrations } = liveApply(ctx)
  assert.equal(registrations.tools.length, 15)
  assert.deepEqual(registrations.events.sort(), ['agent/pre-step', 'agent/request', 'llm/stream', 'session/event', 'tools/pre-execute', 'tools/result'].sort())
  assert.equal(registrations.routes.length, 2)
  assert.equal(registrations.routes[0].auth, 'required')
  for (const { tool } of registrations.tools) {
    assert.equal(tool.parameters.type, 'object')
    assert.equal(tool.output.schema.type, 'object')
    assert.equal(typeof tool.execute, 'function')
    assert.equal(typeof tool.output.render, 'function')
  }
  assert.equal(registrations.tools.find((x) => x.tool.name === 'dsh_workplan_dispatch').tool.deferLoading, undefined)
  assert.equal(registrations.tools.find((x) => x.tool.name === 'dsh_workplan_followup').tool.deferLoading, true)
})

test('host declares every directly accessed service before activation', () => {
  assert.deepEqual(inject, ['tools', 'systemPrompt', 'llm', 'subagents', 'sessions'])
})

test('tool descriptions are scoped to root or child to reduce context', () => {
  const root = makeSession('root')
  const child = makeSession('child')
  child.header.parentSession = 'root'
  assert.equal(workplanToolAdmitted('dsh_workplan_dispatch', root), true)
  assert.equal(workplanToolAdmitted('dsh_workplan_delegate', root), false)
  assert.equal(workplanToolAdmitted('dsh_workplan_delegate', child), true)
  assert.equal(workplanToolAdmitted('dsh_workplan_dispatch', child), false)
})

test('probe rejects an unconfigured model with zero inference requests', async () => {
  const session = makeSession()
  const agent = makeAgent(session)
  const ctx = makeCtx({ models: { openrouter: [] } })
  const catalog = populatedCatalog(OpenRouterCatalog, [capability('vendor/a:free')])
  const runtime = createWorkplanRuntime(ctx, { catalog, autoDispatch: false })
  const result = await createAdaptiveProbeTool(runtime).execute({ model: 'vendor/a:free' }, { agent })
  assert.equal(result.ok, false)
  assert.equal(result.finishKind, 'not-configured')
  assert.equal(ctx.streams.length, 0)
})

test('probe sends exactly one small request and preserves visible text', async () => {
  const session = makeSession()
  const agent = makeAgent(session)
  const ctx = makeCtx()
  const catalog = populatedCatalog(OpenRouterCatalog, [capability('vendor/a:free'), capability('vendor/b:free')])
  const runtime = createWorkplanRuntime(ctx, { catalog, autoDispatch: false })
  const result = await createAdaptiveProbeTool(runtime).execute({ model: 'vendor/a:free', reasoningEffort: 'max' }, { agent })
  assert.equal(result.ok, true)
  assert.equal(result.text, 'OK')
  assert.equal(ctx.streams.length, 1)
  assert.equal(ctx.streams[0].maxTokens, 64)
  assert.equal(ctx.streams[0].reasoningEffort, undefined)
  assert.ok(Array.isArray(ctx.streams[0].messages[0].content))
})

test('probe never retries a real 429 response', async () => {
  const session = makeSession()
  const agent = makeAgent(session)
  const ctx = makeCtx({
    stream: async () => [{ type: 'finish', reason: { kind: 'error', failure: { status: 429, message: 'rate limit' } } }],
  })
  const catalog = populatedCatalog(OpenRouterCatalog, [capability('vendor/a:free')])
  const runtime = createWorkplanRuntime(ctx, { catalog, autoDispatch: false })
  const result = await createAdaptiveProbeTool(runtime).execute({ model: 'vendor/a:free' }, { agent })
  assert.equal(result.ok, false)
  assert.equal(result.failureClass, 'rate-limit')
  assert.equal(ctx.streams.length, 1)
  const rendered = createAdaptiveProbeTool(runtime).output.render({}, result)
  assert.match(rendered[0].text, /rate-limit/)
  assert.match(rendered[0].text, /\d+ms/)
})

test('dashboard route returns bounded JSON and rejects writes', () => {
  const session = makeSession()
  const ctx = makeCtx({ sessions: [session] })
  const { runtime, registrations } = liveApply(ctx)
  const response = {
    statusCode: 0, headers: {}, body: '',
    setHeader(name, value) { this.headers[name] = value },
    end(body) { this.body = body ?? '' },
  }
  registrations.routes[0].handler({ method: 'GET', url: '/dsh-workplan/plans' }, response)
  assert.equal(response.statusCode, 200)
  assert.equal(JSON.parse(response.body).ok, true)
  assert.equal(response.headers['x-content-type-options'], 'nosniff')
  registrations.routes[0].handler({ method: 'POST', url: '/dsh-workplan/plans' }, response)
  assert.equal(response.statusCode, 405)
  assert.equal(runtime.state.records.size, 0)
})
