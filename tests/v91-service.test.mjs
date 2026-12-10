// 9.1.0 服务层测试：触发来源过滤、同消息去重、先问再做、自动执行、重启恢复
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { WorkplanService, latestUserMessage } from '../lib/service.js'

const CWD = mkdtempSync(join(tmpdir(), 'wp-svc-'))

function userMessage(text, id = `m-${Math.random().toString(16).slice(2)}`, kind = 'user') {
  return { id, role: 'user', content: [{ type: 'text', text }], source: { kind } }
}

function makeCtx(options = {}) {
  const prompts = []
  const questions = []
  const activations = []
  const ctx = {
    llm: {
      stream: async function* (request) {
        const prompt = request.messages?.[0]?.content?.[0]?.text ?? ''
        prompts.push(prompt)
        const text = options.respond ? options.respond(prompt) : defaultRespond(prompt, options)
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'usage', usage: { inputTokens: 12, outputTokens: 8, cacheReadTokens: 2, cacheWriteTokens: 0 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
    systemPrompt: { section: () => () => {}, context: () => () => {} },
    tools: { register: () => () => {} },
    effect: (fn) => fn(),
    inject: () => {},
    on: () => () => {},
    get: (key) => {
      if (key === 'subagents') return ctx.subagents
      if (key === 'workingDirectory') return { get: () => CWD }
      if (key === 'userQuestions') {
        return {
          ask: async (request) => ({
            answers: request.questions.map((item, index) => ({
              id: item.id,
              selected: [questions[index] ?? ''].filter(Boolean),
            })),
          }),
        }
      }
      return undefined
    },
    subagents: {
      startActivation: async (request) => {
        activations.push(request)
        // 模拟子代理真的写出产物（核验会 stat 它）
        writeFileSync(join(CWD, 'out.md'), 'hello world\n')
        const brief = request.prompt?.[0]?.text ?? ''
        const nonce = /暗号：([A-F0-9]+)/.exec(brief)?.[1] ?? 'NONE'
        const ids = [...brief.matchAll(/^(A\d+) /gm)].map((match) => match[1])
        const report = [
          '<<<WP-EVIDENCE nonce=' + nonce + '>>>',
          'status: done',
          'summary: 已完成并核对',
          'acceptance:',
          ...ids.map((id) => `${id}: pass | 已核对产物内容，结果一致（${id} 证据）`),
          'artifacts:',
          `- path: ${join(CWD, 'out.md')} | bytes: 12 | sha256: `,
          '<<<END-WP-EVIDENCE>>>',
        ].join('\n')
        return {
          childId: 'child-1',
          result: Promise.resolve({ output: [{ type: 'text', text: report }], stopReason: 'completed' }),
          dispose: async () => {},
        }
      },
      interrupt: () => {},
    },
    logger: { warn: () => {} },
  }
  return { ctx, prompts, questions, activations }
}

function defaultRespond(prompt) {
  if (prompt.includes('任务会诊器')) return '{"complex":true,"ask":false,"questions":[],"reason":"多步任务"}'
  if (prompt.includes('补问')) return '{"questions":["这次报告要覆盖哪几天的数据？"]}'
  if (prompt.includes('任务拆解器')) {
    return JSON.stringify({
      intent: '写一份报告',
      subtasks: [
        { title: '整理要点', goal: '整理事实要点。', inputs: [], deliverable: '要点清单', acceptance: ['至少 3 条要点'], dependsOn: [], kind: 'analysis', readOnly: true },
        { title: '写成报告', goal: '写出报告文件。', inputs: ['上游要点'], deliverable: 'out.md', acceptance: ['文件存在且非空'], dependsOn: [1], kind: 'doc', readOnly: false },
      ],
    })
  }
  if (prompt.includes('独立评审员')) return '{"pass":true,"score":90,"gaps":[],"reason":"证据充分"}'
  return '{"ok":true}'
}

test('只处理真人消息：goal / agent-message / runtime-context 都不建计划', async () => {
  const { ctx } = makeCtx()
  const service = new WorkplanService(ctx, { storeDir: mkdtempSync(join(tmpdir(), 'wp-s-')), autoRun: false, cacheFile: null })
  const agent = { id: 'a1', session: { id: 's1', header: {} }, model: { current: () => ({ provider: 'p', model: 'm' }) } }
  for (const kind of ['goal', 'tool-goal', 'agent-message', 'runtime-context', 'session-reference']) {
    await service.onPreStep({ agent, messages: [userMessage('请帮我写一份完整的三七互娱走势报告并生成文件', `m-${kind}`, kind)] }, async () => ({ kind: 'enter', messages: [] }))
  }
  assert.equal(service.payload().plans.length, 0)
})

test('最新真人消息的挑选：跳过注入消息，只认 source.kind=user', () => {
  const messages = [
    userMessage('旧任务', 'm1'),
    { id: 'm2', role: 'user', content: [{ type: 'text', text: '系统提醒' }], source: { kind: 'runtime-context' } },
    userMessage('新任务', 'm3'),
  ]
  const picked = latestUserMessage(messages)
  assert.equal(picked.text, '新任务')
  assert.equal(picked.id, 'm3')
})

test('简单任务：0 计划、0 模型调用', async () => {
  const { ctx, prompts } = makeCtx()
  const service = new WorkplanService(ctx, { storeDir: mkdtempSync(join(tmpdir(), 'wp-s-')), autoRun: false, cacheFile: null })
  const agent = { id: 'a1', session: { id: 's1', header: {} }, model: { current: () => ({ provider: 'p', model: 'm' }) } }
  await service.onPreStep({ agent, messages: [userMessage('你好', 'm1')] }, async () => ({ kind: 'enter', messages: [] }))
  await service.onPreStep({ agent, messages: [userMessage('今天几号？', 'm2')] }, async () => ({ kind: 'enter', messages: [] }))
  assert.equal(service.payload().plans.length, 0)
  assert.equal(prompts.length, 0)
})

test('复杂任务：自动建计划 + 一次会诊调用 + 提示可见', async () => {
  const { ctx, prompts } = makeCtx()
  const dir = mkdtempSync(join(tmpdir(), 'wp-s-'))
  const service = new WorkplanService(ctx, { storeDir: dir, autoRun: false, cacheFile: null })
  const agent = { id: 'a1', session: { id: 's1', header: {} }, model: { current: () => ({ provider: 'p', model: 'm' }) } }
  await service.onPreStep(
    { agent, messages: [userMessage('请帮我把三份资料整理成一份完整报告，要求通俗易懂、不超过 500 字，并给出文件。', 'm1')] },
    async () => ({ kind: 'enter', messages: [] }),
  )
  const rows = service.payload().plans
  assert.equal(rows.length, 1)
  assert.equal(rows[0].state, 'ready')
  const plan = service.planDetail(rows[0].planId)
  assert.ok(plan.subtasks.length >= 1)
  assert.ok(prompts.some((prompt) => prompt.includes('任务会诊器')), '应该只调一次会诊')
  assert.ok(!prompts.some((prompt) => prompt.includes('判断下面的请求')), '不应再有第二次难易判定')
  const notice = service.notice('s1')
  assert.match(notice, /工作计划/)
})

test('同一条消息只处理一次；同一任务已有活计划不重复建', async () => {
  const { ctx } = makeCtx()
  const service = new WorkplanService(ctx, { storeDir: mkdtempSync(join(tmpdir(), 'wp-s-')), autoRun: false, cacheFile: null })
  const agent = { id: 'a1', session: { id: 's1', header: {} }, model: { current: () => ({ provider: 'p', model: 'm' }) } }
  const message = userMessage('请把这份季度经营数据整理成报告并生成文件，必须不超过 500 字。', 'm-fixed')
  for (let index = 0; index < 3; index += 1) {
    await service.onPreStep({ agent, messages: [message] }, async () => ({ kind: 'enter', messages: [] }))
  }
  assert.equal(service.payload().plans.length, 1)
})

test('用户写了"先问再做"：问题由模型生成，问完再建计划', async () => {
  const { ctx, prompts, questions } = makeCtx({
    respond: (prompt) => {
      if (prompt.includes('任务会诊器')) return '{"complex":true,"ask":true,"questions":[],"reason":"用户要求先确认"}'
      if (prompt.includes('补问')) return JSON.stringify({ questions: [{ question: '这份报告要覆盖哪几天的数据？', options: ['上周一到上周五', '上个月', '最近三个月'], recommended: 0 }] })
      return defaultRespond(prompt)
    },
  })
  questions.push('上周一到上周五')
  const service = new WorkplanService(ctx, { storeDir: mkdtempSync(join(tmpdir(), 'wp-s-')), autoRun: false, cacheFile: null })
  const agent = { id: 'a1', session: { id: 's1', header: {} }, model: { current: () => ({ provider: 'p', model: 'm' }) } }
  await service.onPreStep(
    { agent, messages: [userMessage('帮我做个数据分析报告。对以上内容有任何不清楚的地方必须先询问用户得到明确答复后才能开始！', 'm-ask')] },
    async () => ({ kind: 'enter', messages: [] }),
  )
  const rows = service.payload().plans
  assert.equal(rows.length, 1)
  const plan = service.planDetail(rows[0].planId)
  assert.match(plan.task, /用户补充确认/, '回答必须拼回任务')
  assert.match(plan.task, /上周一到上周五/)
  assert.match(plan.task, /覆盖哪几天的数据/, '问出去的问题必须是模型生成的那一条')
  assert.ok(prompts.some((prompt) => prompt.includes('补问')))
})

test('用户不回答：计划停在待确认，0 次派活，run 被拒绝', async () => {
  const { ctx, activations } = makeCtx({
    respond: (prompt) => {
      if (prompt.includes('任务会诊器')) return '{"complex":true,"ask":true,"questions":[],"reason":"信息不足"}'
      if (prompt.includes('补问')) return JSON.stringify({ questions: [{ question: '这份报告要覆盖哪几天的数据？', options: ['上周一到上周五', '上个月', '最近三个月'], recommended: 0 }] })
      return defaultRespond(prompt)
    },
  })
  ctx.get = (key) => {
    if (key === 'workingDirectory') return { get: () => CWD }
    if (key === 'userQuestions') return { ask: async () => ({ answers: [] }) }
    return undefined
  }
  const service = new WorkplanService(ctx, { storeDir: mkdtempSync(join(tmpdir(), 'wp-s-')), autoRun: false, cacheFile: null })
  const agent = { id: 'a1', session: { id: 's1', header: {} }, model: { current: () => ({ provider: 'p', model: 'm' }) } }
  await service.onPreStep(
    { agent, messages: [userMessage('帮我做个数据分析报告。对以上内容有任何不清楚的地方必须先询问用户得到明确答复后才能开始！', 'm-noanswer')] },
    async () => ({ kind: 'enter', messages: [] }),
  )
  const rows = service.payload().plans
  assert.equal(rows.length, 1)
  const plan = service.planDetail(rows[0].planId)
  assert.equal(plan.state, 'awaiting-confirm')
  assert.ok(plan.pendingQuestions.length >= 1)
  assert.equal(activations.length, 0)
  const run = await service.runPlanFor({ sessionId: 's1', agent })
  assert.equal(run.ok, false)
  assert.equal(run.error.code, 'PLAN_NOT_READY')
  assert.match(service.notice('s1'), /需要先向你确认/)
})

test('执行：派子代理 → 机器核验 → 评审 → done；用量分实测/估算', async () => {
  const { ctx } = makeCtx()
  const service = new WorkplanService(ctx, { storeDir: mkdtempSync(join(tmpdir(), 'wp-s-')), autoRun: false, cacheFile: null })
  const agent = { id: 'a1', session: { id: 's1', header: {} }, model: { current: () => ({ provider: 'p', model: 'm' }) } }
  const planned = await service.planTask({
    sessionId: 's1',
    agent,
    task: '把资料整理成报告并生成文件',
    mode: 'force',
  })
  assert.equal(planned.ok, true)
  const plan = planned.value.plan
  const outcome = await service.runPlanFor({ sessionId: 's1', agent, planId: plan.planId, mode: 'wait' })
  assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.error.message)
  const loaded = service.planDetail(plan.planId)
  assert.equal(['done', 'blocked'].includes(loaded.state), true)
  assert.ok(loaded.usage.requests >= 1)
})

test('重启恢复：新实例仍能读到当前计划并给出提示', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp-s-'))
  const first = makeCtx()
  const service = new WorkplanService(first.ctx, { storeDir: dir, autoRun: false, cacheFile: null })
  const agent = { id: 'a1', session: { id: 's1', header: {} }, model: { current: () => ({ provider: 'p', model: 'm' }) } }
  const created = await service.planTask({ sessionId: 's1', agent, task: '整理资料并写成报告文件', mode: 'force' })
  assert.equal(created.ok, true)
  service.dispose()

  const second = makeCtx()
  const restarted = new WorkplanService(second.ctx, { storeDir: dir, autoRun: false, cacheFile: null })
  assert.match(restarted.notice('s1'), /工作计划/)
  const status = restarted.status('s1')
  assert.equal(status.ok, true)
})

test('控制：取消后状态不可再被后台改写；预算与重拆都可用', async () => {
  const { ctx } = makeCtx()
  const service = new WorkplanService(ctx, { storeDir: mkdtempSync(join(tmpdir(), 'wp-s-')), autoRun: false, cacheFile: null })
  const agent = { id: 'a1', session: { id: 's1', header: {} }, model: { current: () => ({ provider: 'p', model: 'm' }) } }
  const created = await service.planTask({ sessionId: 's1', agent, task: '整理资料并写成报告文件', mode: 'force' })
  const plan = created.value.plan
  const cancelled = await service.control({ sessionId: 's1', agent, planId: plan.planId, action: 'cancel' })
  assert.equal(cancelled.ok, true)
  assert.equal(service.planDetail(plan.planId).state, 'cancelled')
  const budget = await service.control({ sessionId: 's1', agent, planId: plan.planId, action: 'budget', value: 5000 })
  assert.equal(budget.ok, true)
  assert.equal(service.planDetail(plan.planId).budget.maxTokens, 5000)
  const tooSmall = await service.control({ sessionId: 's1', agent, planId: plan.planId, action: 'budget', value: 100 })
  assert.equal(tooSmall.ok, false)
})
test('用户回答后：答案拼进原任务、问题清空、计划继续（不再二次提问）', async () => {
  const { ctx, questions } = makeCtx({
    respond: (prompt) => {
      if (prompt.includes('任务会诊器')) return '{"complex":true,"ask":true,"questions":[],"reason":"用户要求先确认"}'
      if (prompt.includes('补问')) return JSON.stringify({ questions: [{ header: '时间', question: '这份数据要覆盖哪段时间？', options: ['最近一周', '最近一个月'], recommended: 0 }] })
      return defaultRespond(prompt)
    },
  })
  let askCalls = 0
  ctx.get = (key) => {
    if (key === 'subagents') return ctx.subagents
    if (key === 'workingDirectory') return { get: () => CWD }
    if (key === 'userQuestions') {
      return {
        ask: async () => {
          askCalls += 1
          return { answers: [] }
        },
      }
    }
    return undefined
  }
  const service = new WorkplanService(ctx, { storeDir: mkdtempSync(join(tmpdir(), 'wp-s-')), autoRun: false, cacheFile: null })
  const agent = { id: 'a1', session: { id: 's1', header: {} }, model: { current: () => ({ provider: 'p', model: 'm' }) } }
  const task = '帮我做个数据分析报告。对以上内容有任何不清楚的地方必须先询问用户得到明确答复后才能开始！'

  await service.onPreStep({ agent, messages: [userMessage(task, 'm-ask')] }, async () => ({ kind: 'enter', messages: [] }))
  let plan = service.planDetail(service.payload().plans[0].planId)
  assert.equal(plan.state, 'awaiting-confirm')
  assert.equal(askCalls, 1)

  // 用户在对话里直接回答（没有点卡片）：插件必须把它当作回答吸收，而不是再问一遍或另建计划
  await service.onPreStep({ agent, messages: [userMessage('最近一个月', 'm-answer')] }, async () => ({ kind: 'enter', messages: [] }))
  plan = service.planDetail(plan.planId)
  assert.equal(plan.state, 'ready')
  assert.equal(plan.pendingQuestions.length, 0)
  assert.match(plan.task, /【用户补充确认】/)
  assert.match(plan.task, /A1: 最近一个月/)
  assert.equal(askCalls, 1, '同一任务不得二次提问')
  assert.equal(service.payload().plans.length, 1, '不得另建计划')
  assert.match(service.notice('s1'), /已确认，不要再问用户/)
})

test('已有计划在跑/就绪时，用户补充会被并进任务（供后续子任务使用）', async () => {
  const { ctx } = makeCtx()
  const service = new WorkplanService(ctx, { storeDir: mkdtempSync(join(tmpdir(), 'wp-s-')), autoRun: false, cacheFile: null })
  const agent = { id: 'a1', session: { id: 's1', header: {} }, model: { current: () => ({ provider: 'p', model: 'm' }) } }
  const created = await service.planTask({ sessionId: 's1', agent, task: '把资料整理成报告并生成文件', mode: 'force' })
  const plan = created.value.plan
  await service.onPreStep({ agent, messages: [userMessage('只要提到 9.1.0 与工作计划两个词就行', 'm-extra')] }, async () => ({ kind: 'enter', messages: [] }))
  const loaded = service.planDetail(plan.planId)
  assert.match(loaded.task, /【用户补充确认·追加】/)
  assert.match(loaded.task, /9\.1\.0 与工作计划/)
  assert.equal(loaded.pendingQuestions.length, 0)
})

test('模型给的"概括"出现任务里没有的日期 → 丢弃，改用任务原文', async () => {
  const { ctx } = makeCtx({
    respond: (prompt) => {
      if (prompt.includes('任务会诊器')) return '{"complex":true,"ask":false,"questions":[],"reason":"多步任务"}'
      if (prompt.includes('任务拆解器')) {
        return JSON.stringify({
          intent: '2026年5月8日至12月31日的走势研究',
          subtasks: [
            { title: '整理事实', goal: '整理事实。', inputs: [], deliverable: '事实清单', acceptance: ['至少 3 条'], dependsOn: [], kind: 'analysis', readOnly: true },
            { title: '写成报告', goal: '写出报告文件。', inputs: ['上游清单'], deliverable: 'out.md', acceptance: ['文件存在'], dependsOn: [1], kind: 'doc', readOnly: false },
          ],
        })
      }
      return defaultRespond(prompt)
    },
  })
  const service = new WorkplanService(ctx, { storeDir: mkdtempSync(join(tmpdir(), 'wp-s-')), autoRun: false, cacheFile: null })
  const agent = { id: 'a1', session: { id: 's1', header: {} }, model: { current: () => ({ provider: 'p', model: 'm' }) } }
  const created = await service.planTask({ sessionId: 's1', agent, task: '把 12月11日至12月31日 的走势整理成报告文件', mode: 'auto' })
  assert.equal(created.ok, true, created.ok ? '' : created.error.message)
  const plan = created.value.plan
  assert.ok(plan, '应该建出计划')
  assert.ok(!String(plan.intent).includes('5月8日'), `概括不能带任务里没有的日期：${plan.intent}`)
})

test('已取消的"当前计划"不能让位 → 新任务必须能建新计划（真机缺陷回归）', async () => {
  const { ctx } = makeCtx()
  const service = new WorkplanService(ctx, { storeDir: mkdtempSync(join(tmpdir(), 'wp-s-')), autoRun: false, cacheFile: null })
  const agent = { id: 'a1', session: { id: 's1', header: {} }, model: { current: () => ({ provider: 'p', model: 'm' }) } }
  const first = await service.planTask({ sessionId: 's1', agent, task: '把资料整理成报告文件', mode: 'force' })
  const plan = first.value.plan
  await service.control({ sessionId: 's1', agent, planId: plan.planId, action: 'cancel' })

  await service.onPreStep(
    { agent, messages: [userMessage('请把第二份资料也整理成一份完整报告文件，要求通俗易懂。', 'm-next')] },
    async () => ({ kind: 'enter', messages: [] }),
  )
  const plans = service.payload().plans
  assert.equal(plans.length, 2, `新任务必须新建计划，实际 ${plans.length} 份`)
  const fresh = plans.find((row) => row.planId !== plan.planId)
  assert.ok(fresh && fresh.state !== 'cancelled')
})

test('已完成的计划不能让位 → 新任务仍能建新计划（真机缺陷回归）', async () => {
  const { ctx } = makeCtx()
  const service = new WorkplanService(ctx, { storeDir: mkdtempSync(join(tmpdir(), 'wp-s-')), autoRun: false, cacheFile: null })
  const agent = { id: 'a1', session: { id: 's1', header: {} }, model: { current: () => ({ provider: 'p', model: 'm' }) } }
  const created = await service.planTask({ sessionId: 's1', agent, task: '写一个 hello.txt 文件', mode: 'force' })
  const plan = created.value.plan
  const run = await service.runPlanFor({ sessionId: 's1', agent, planId: plan.planId, mode: 'wait' })
  assert.equal(run.ok, true)
  assert.equal(service.planDetail(plan.planId).state, 'done')

  await service.onPreStep(
    { agent, messages: [userMessage('请再写一份完整的三七互娱分析报告文件，要求通俗易懂、不超过 500 字。', 'm-after-done')] },
    async () => ({ kind: 'enter', messages: [] }),
  )
  const plans = service.payload().plans
  assert.equal(plans.length, 2, `上一份已完成也不能挡住新任务，实际 ${plans.length} 份`)
})
