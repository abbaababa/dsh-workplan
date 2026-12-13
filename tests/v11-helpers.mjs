// 11.1 测试用宿主替身：只实现插件真正调用的那几个接口。
import { mkdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** 造一个合法的新版规划 JSON；默认 1 个包 + 0 条车道 */
export function planPayload(overrides = {}) {
  const requirements = overrides.requirements ?? [{ id: 'R1', text: '最终报告存在' }]
  const packages = overrides.packages ?? [
    {
      title: '写报告',
      goal: '写一份报告',
      deliverable: 'out/final.md',
      readOnly: false,
      taskKind: 'doc',
      workload: 'medium',
      difficulty: 3,
      effort: 'high',
      effortWhy: '需要综合',
      covers: requirements.map((item) => item.id),
      mergeCovers: [],
      inputs: [],
      acceptance: [
        { text: '报告存在且非空', check: { kind: 'file', path: 'out/final.md', minBytes: 10 } },
      ],
      quality: [],
      steps: ['写报告'],
      dependsOn: [],
      lanes: [],
    },
  ]
  return JSON.stringify({
    intent: '完成用户任务',
    requirements,
    assumptions: [],
    questions: [],
    ...overrides,
    packages,
  })
}

function nonceOf(brief) {
  return /"nonce":"([A-F0-9]+)"/.exec(brief)?.[1] ?? /【暗号】([A-F0-9]+)/.exec(brief)?.[1] ?? ''
}

function deliverableOf(brief) {
  return /【主产物】\n([^\n]+)/.exec(brief)?.[1]?.trim() ?? ''
}

/** 按任务书写出真实产物，并交回真实字节数：模拟一个诚实、能干的子代理 */
function runMockChild(cwd, brief) {
  const nonce = nonceOf(brief)
  const deliverable = deliverableOf(brief)
  let bytes = null
  if (deliverable && !deliverable.includes('会话内')) {
    const path = join(cwd, deliverable)
    mkdirSync(dirname(path), { recursive: true })
    const body = deliverable.endsWith('.json')
      ? JSON.stringify({ ok: true, city: '北京 上海', note: 'mock' })
      : `# ${deliverable}\n北京 上海 的内容，长度足够通过非空验收。\n`
    writeFileSync(path, body)
    bytes = statSync(path).size
  }
  const checks = ['A1', 'A2', 'A3', 'A4', 'A5', 'A6'].map((id) => ({
    id,
    result: 'pass',
    evidence: 'mock 证据',
  }))
  return {
    output: [
      {
        type: 'text',
        text: JSON.stringify({
          status: 'done',
          summary: 'mock 完成',
          checks,
          artifacts: deliverable && bytes !== null ? [{ path: deliverable, bytes, sha256: null }] : [],
          commands: [],
          facts: {},
          openQuestions: [],
          nonce,
        }),
      },
    ],
    stopReason: 'completed',
  }
}

export function fakeCtx(cwd, options = {}) {
  const prompts = []
  const tools = []
  const routes = []
  const sections = []
  const contexts = []
  const subagentRequests = []
  let preStep = null
  const llm = {
    async *stream(request) {
      const prompt = request.messages?.[0]?.content?.[0]?.text ?? ''
      prompts.push(prompt)
      let text = '{}'
      if (prompt.includes('任务规划器')) text = options.planJson ?? planPayload()
      else if (prompt.includes('任务理解与需求澄清专家')) {
        text =
          options.understandJson ??
          JSON.stringify({
            intent: '完成任务',
            understanding: '已完成深度理解，需求清晰无分歧。',
            assumptions: [],
            questions: [],
          })
      } else if (prompt.includes('是否引入了')) {
        text = options.followupJson ?? '{"questions":[]}'
      } else if (prompt.includes('独立评审')) text = '{"passed":true,"gaps":[],"reason":"ok"}'
      else if (prompt.includes('会诊器')) text = '{"complex":true,"reason":"mock"}'
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'usage', usage: { inputTokens: 20, outputTokens: 10 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const subagents = {
    async startActivation(request) {
      subagentRequests.push(request)
      const brief = request.prompt?.[0]?.text ?? ''
      const result = options.subagent
        ? await options.subagent(brief, request)
        : runMockChild(cwd, brief)
      return {
        childId: 'child-mock',
        result: Promise.resolve(result),
        dispose: async () => {},
      }
    },
    capacityOf: () => ({ running: 0, limit: options.capacity ?? 8 }),
  }
  const ctx = {
    prompts,
    tools,
    routes,
    sections,
    contexts,
    effects: [],
    registeredTools: tools,
    subagentRequests,
    get preStep() {
      return preStep
    },
    get(key) {
      if (key === 'subagents') return subagents
      if (key === 'workingDirectory') return { get: () => cwd }
      if (key === 'userQuestions') return { ask: options.ask ?? (async () => ({ answers: [] })) }
      if (key === 'goals') return options.goals
      return undefined
    },
    effect(fn) {
      const disposer = fn()
      if (typeof disposer === 'function') ctx.effects.push(disposer)
    },
    inject(_deps, callback) {
      callback(ctx)
    },
    on(event, handler) {
      if (event === 'agent/pre-step') preStep = handler
      return () => {}
    },
    systemPrompt: {
      section: (value) => {
        sections.push(value)
        return () => {}
      },
      context: (value) => {
        contexts.push(value)
        return () => {}
      },
    },
    tools: {
      register: (tool) => {
        tools.push(tool)
        return () => {}
      },
    },
    llm,
    webServer: {
      register: (route) => {
        routes.push(route)
        return () => {}
      },
    },
    logger: { warn: () => {} },
  }
  return ctx
}

export function makeAgent(cwd, overrides = {}) {
  return {
    id: 'agent-root',
    session: { id: 'session-root', header: { cwd } },
    model: {
      current: () => ({
        provider: overrides.provider ?? 'deepseek',
        model: overrides.model ?? 'mock-model',
        ...(overrides.reasoningEffort ? { reasoningEffort: overrides.reasoningEffort } : {}),
      }),
    },
  }
}
