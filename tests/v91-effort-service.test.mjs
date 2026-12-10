// 9.1.0 第三次重写 · 服务层"按难度分配推理等级"专项测试
// 覆盖：uniform 全关键档、adaptive 出现混合档、估算与预算预警备注、
//       辅助模型调用的推理等级、边界定档只降口碑不降规则档、旧计划（无字段）仍可跑

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { WorkplanService } from '../lib/service.js'
import { DEFAULT_EFFORT_POLICY, estimatePlanTokens, tierOf } from '../lib/plan/effort.js'

const CWD = mkdtempSync(join(tmpdir(), 'wp-effort-cwd-'))
const SCHEMA_VERSION = 10

/** 三件事的显式清单：本地拆解得到 轻/重/轻 的天然混合档，且不触发"边界问模型" */
const LIST_TASK = [
  '请完成下面三件事：',
  '1. 整理现有资料并列出要点清单',
  '2. 写一个采集行情数据的脚本，生成 fetch.py，处理三种异常情况，并保证脚本可以重复运行、运行结果可复核、异常有明确提示、日志写入文件，方便以后排查问题',
  '3. 写一份分析报告并存到 report.md',
].join('\n')

/** 长任务：本地只能出模板 → 会真的走"模型拆解"这一档高的调用 */
const TEMPLATE_TASK = '请帮我把三份资料整理成一份完整报告，要求通俗易懂、不超过 500 字，并给出文件。'

/** 同属模板拆解，但子任务得分落在 25/35 的边界带 → 会触发"边界批量问一次模型" */
const REFINE_TASK = '请把这份季度财报数据整理成一份完整分析报告，要求通俗易懂，并把结论写成文件。'

function userMessage(text, id = `m-${Math.random().toString(16).slice(2)}`, kind = 'user') {
  return { id, role: 'user', content: [{ type: 'text', text }], source: { kind } }
}

function defaultRespond(prompt) {
  if (prompt.includes('任务会诊器')) return '{"complex":true,"ask":false,"questions":[],"reason":"多步任务"}'
  if (prompt.includes('任务拆解器')) return '这不是 JSON：模型没按格式输出'
  if (prompt.includes('任务难度分级器')) return '{"decisions":[]}'
  if (prompt.includes('独立评审员')) return '{"pass":true,"score":88,"gaps":[],"reason":"证据充分"}'
  return '{"ok":true}'
}

function makeCtx(options = {}) {
  const requests = []
  const activations = []
  const ctx = {
    llm: {
      stream: async function* (request) {
        const prompt = request.messages?.[0]?.content?.[0]?.text ?? ''
        requests.push({
          prompt,
          purpose: typeof request.purpose === 'string' ? request.purpose : '',
          reasoningEffort: typeof request.reasoningEffort === 'string' ? request.reasoningEffort : null,
        })
        const text = options.respond ? options.respond(prompt) : defaultRespond(prompt)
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
  return { ctx, requests, activations }
}

function makeAgent(sessionId) {
  return { id: `agent-${sessionId}`, session: { id: sessionId, header: {} }, model: { current: () => ({ provider: 'p', model: 'm' }) } }
}

function makeService(ctx, extra = {}) {
  return new WorkplanService(ctx, { storeDir: mkdtempSync(join(tmpdir(), 'wp-effort-store-')), autoRun: false, cacheFile: null, ...extra })
}

// ————————————————————————— 1. 对照模式：全部关键档 —————————————————————————

test('uniform 模式：每个子任务都是 critical/max、来源 manual、理由是"对照模式"', async () => {
  const { ctx } = makeCtx()
  const service = makeService(ctx)
  const agent = makeAgent('s-uniform')
  const created = await service.planTask({ sessionId: 's-uniform', agent, task: LIST_TASK, mode: 'force', effortMode: 'uniform' })
  assert.equal(created.ok, true, created.ok ? '' : created.error.message)
  const plan = created.value.plan
  assert.ok(plan)
  assert.equal(plan.effortMode, 'uniform')
  assert.equal(plan.economyMode, false)
  assert.ok(plan.subtasks.length >= 2, '至少两个子任务才能谈对照')
  for (const subtask of plan.subtasks) {
    assert.equal(subtask.effortTier, 'critical')
    assert.equal(subtask.effortSource, 'manual')
    assert.match(subtask.effortReason, /对照模式/)
  }
  // 存档也要保留模式：看板与 A/B 比对都靠它
  const reloaded = service.planDetail(plan.planId)
  assert.equal(reloaded.effortMode, 'uniform')
})

test('uniform + 省钱模式：critical 也不降档（契约 §1.4）', async () => {
  const { ctx } = makeCtx()
  const service = makeService(ctx)
  const agent = makeAgent('s-uniform-econ')
  const created = await service.planTask({
    sessionId: 's-uniform-econ',
    agent,
    task: LIST_TASK,
    mode: 'force',
    effortMode: 'uniform',
    economyMode: true,
  })
  assert.equal(created.ok, true, created.ok ? '' : created.error.message)
  const plan = created.value.plan
  for (const subtask of plan.subtasks) {
    assert.equal(subtask.effortTier, 'critical', '关键档永远不降')
  }
})

// ————————————————————————— 2. 自适应：混合档 —————————————————————————

test('adaptive 模式：出现混合档，每个子任务都有理由与来源', async () => {
  const { ctx } = makeCtx()
  const service = makeService(ctx)
  const agent = makeAgent('s-adaptive')
  const created = await service.planTask({ sessionId: 's-adaptive', agent, task: LIST_TASK, mode: 'force' })
  assert.equal(created.ok, true, created.ok ? '' : created.error.message)
  const plan = created.value.plan
  assert.ok(plan)
  assert.equal(plan.effortMode, 'adaptive', '默认是自适应')
  const tiers = plan.subtasks.map((subtask) => subtask.effortTier)
  assert.ok(new Set(tiers).size >= 2, `应出现混合档，实际 ${tiers.join('/')}`)
  assert.ok(tiers.includes('light'), `至少要有一个轻档，实际 ${tiers.join('/')}`)
  assert.ok(
    tiers.includes('heavy') || tiers.includes('critical'),
    `至少要有一个重或关键档，实际 ${tiers.join('/')}`,
  )
  for (const subtask of plan.subtasks) {
    assert.ok(typeof subtask.effortReason === 'string' && subtask.effortReason.length > 0, '定档必须有人话理由')
    assert.ok(['rule', 'model', 'manual', 'economy', 'escalated', 'fallback'].includes(subtask.effortSource))
  }
  // 难度分布备注要对得上真实档位
  const counts = { light: 0, heavy: 0, critical: 0 }
  for (const subtask of plan.subtasks) counts[tierOf(subtask)] += 1
  assert.ok(
    plan.notes.some((note) => note.includes(`难度分布：轻 ${counts.light} / 重 ${counts.heavy} / 关键 ${counts.critical}`)),
    `备注里要有难度分布，实际备注：${plan.notes.join(' | ')}`,
  )
})

test('adaptive + 省钱模式：重档降为轻档并标 economy，理由写清原因', async () => {
  const { ctx } = makeCtx()
  const service = makeService(ctx)
  const agent = makeAgent('s-economy')
  const created = await service.planTask({ sessionId: 's-economy', agent, task: LIST_TASK, mode: 'force', economyMode: true })
  assert.equal(created.ok, true, created.ok ? '' : created.error.message)
  const plan = created.value.plan
  assert.equal(plan.economyMode, true)
  for (const subtask of plan.subtasks) {
    assert.notEqual(subtask.effortTier, 'heavy', '省钱模式下不应再有重档')
  }
  const downgraded = plan.subtasks.filter((subtask) => subtask.effortSource === 'economy')
  assert.ok(downgraded.length >= 1, '至少一个子任务被降档')
  for (const subtask of downgraded) {
    assert.match(subtask.effortReason, /省钱模式降一档/)
    assert.equal(subtask.effortTier, 'light')
  }
})

// ————————————————————————— 3. 估算与预算预警（绝不降档） —————————————————————————

test('估算：estimatedCost 等于按档位求和；超预算 90% 只写预警备注', async () => {
  const { ctx } = makeCtx()
  const service = makeService(ctx, { maxTokens: 2_000 })
  const agent = makeAgent('s-estimate')
  const created = await service.planTask({ sessionId: 's-estimate', agent, task: LIST_TASK, mode: 'force' })
  assert.equal(created.ok, true, created.ok ? '' : created.error.message)
  const plan = created.value.plan
  assert.equal(typeof plan.estimatedCost, 'number')
  assert.equal(plan.estimatedCost, estimatePlanTokens(plan.subtasks), '估算必须与档位一致')
  assert.ok((plan.estimatedCost ?? 0) > 0)
  assert.ok((plan.estimatedCost ?? 0) > plan.budget.maxTokens * 0.9, `任务本身够贵：${plan.estimatedCost} > ${plan.budget.maxTokens}`)
  assert.ok(
    plan.notes.some((note) => new RegExp(`预计花费 ${plan.estimatedCost} 超过预算 90%，可能中途暂停`).test(note)),
    `要有预警备注，实际备注：${plan.notes.join(' | ')}`,
  )
  // 只预警、不降档：预算小的计划档位与预算充足的计划完全一致
  const ample = makeService(makeCtx().ctx, { maxTokens: 1_000_000 })
  const roomy = await ample.planTask({ sessionId: 's-estimate', agent, task: LIST_TASK, mode: 'force' })
  assert.equal(roomy.ok, true)
  assert.deepEqual(
    roomy.value.plan.subtasks.map((subtask) => subtask.effortTier),
    plan.subtasks.map((subtask) => subtask.effortTier),
    '预算多少都不允许改变档位',
  )
  assert.ok(!roomy.value.plan.notes.some((note) => note.includes('超过预算 90%')), '预算充足时不该有预警')
})

// ————————————————————————— 4. 辅助模型调用也分档 —————————————————————————

test('辅助调用分档：会诊=low、拆解=high、评审按子任务档（轻→low、重/关键→high）', async () => {
  const { ctx, requests } = makeCtx()
  const service = makeService(ctx)
  const agent = makeAgent('s-aux')
  await service.onPreStep(
    { agent, messages: [userMessage(TEMPLATE_TASK, 'm-aux')] },
    async () => ({ kind: 'enter', messages: [] }),
  )
  const plan = service.planDetail(service.payload().plans[0].planId)
  assert.ok(plan, '应先建出计划')

  const assess = requests.filter((item) => item.purpose === 'assess')
  assert.ok(assess.length >= 1, '会诊必须真的调用一次')
  for (const item of assess) assert.equal(item.reasoningEffort, 'low', '会诊用低档就够')

  const decompose = requests.filter((item) => item.purpose === 'decompose' || item.purpose === 'decompose-retry')
  assert.ok(decompose.length >= 1, '这一档任务应走模型拆解')
  for (const item of decompose) assert.equal(item.reasoningEffort, 'high', '拆解是重活，用高档')

  const outcome = await service.runPlanFor({ sessionId: 's-aux', agent, mode: 'wait' })
  assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.error.message)

  const judge = requests.filter((item) => item.purpose === 'judge')
  const lightIds = plan.subtasks.filter((subtask) => tierOf(subtask) === 'light').map((subtask) => subtask.id)
  for (const item of judge) {
    assert.ok(['low', 'high'].includes(item.reasoningEffort), `评审等级只能 low/high，实际 ${item.reasoningEffort}`)
  }
  if (judge.length > 0 && lightIds.length > 0) {
    // 评审 prompt 里带子任务 id：轻档子任务的评审必须走 low
    for (const subtaskId of lightIds) {
      for (const item of judge.filter((entry) => entry.prompt.includes(`子任务：${subtaskId}`))) {
        assert.equal(item.reasoningEffort, 'low', `轻档 ${subtaskId} 的评审用 low`)
      }
    }
  }
})

test('边界定档：只问一次模型、用 low 档；成功写 model 来源，失败保持规则档', async () => {
  const okCtx = makeCtx({
    respond: (prompt) => {
      if (prompt.includes('任务拆解器')) return '这不是 JSON：模型没按格式输出'
      if (prompt.includes('任务难度分级器')) {
        return JSON.stringify({
          decisions: [
            { id: 'T1', tier: 'critical', reason: '要权衡' },
            { id: 'T2', tier: 'heavy', reason: '多步' },
          ],
        })
      }
      return defaultRespond(prompt)
    },
  })
  const okService = makeService(okCtx.ctx)
  const agent = makeAgent('s-refine')
  const created = await okService.planTask({ sessionId: 's-refine', agent, task: REFINE_TASK, mode: 'force' })
  assert.equal(created.ok, true, created.ok ? '' : created.error.message)
  const plan = created.value.plan
  const refineCalls = okCtx.requests.filter((item) => item.purpose === 'refine-effort')
  assert.equal(refineCalls.length, 1, '边界任务只批量问一次')
  assert.equal(refineCalls[0].reasoningEffort, 'low', '边界定档用低档')
  const byId = new Map(plan.subtasks.map((subtask) => [subtask.id, subtask]))
  assert.equal(byId.get('T1')?.effortTier, 'critical')
  assert.equal(byId.get('T1')?.effortSource, 'model')
  assert.equal(byId.get('T2')?.effortTier, 'heavy')
  assert.ok(plan.notes.some((note) => note.includes('边界任务由模型定档')), `要有定档备注：${plan.notes.join(' | ')}`)

  // 模型给不出可用结果：不阻断建计划，保持规则档并如实写备注
  const badCtx = makeCtx({
    respond: (prompt) => {
      if (prompt.includes('任务拆解器')) return '这不是 JSON：模型没按格式输出'
      if (prompt.includes('任务难度分级器')) return '我也不知道'
      return defaultRespond(prompt)
    },
  })
  const badService = makeService(badCtx.ctx)
  const fallback = await badService.planTask({ sessionId: 's-refine-bad', agent: makeAgent('s-refine-bad'), task: REFINE_TASK, mode: 'force' })
  assert.equal(fallback.ok, true, '模型定档失败不能拖垮建计划')
  const fallbackPlan = fallback.value.plan
  assert.ok(fallbackPlan.subtasks.every((subtask) => subtask.effortSource !== 'model'), '失败必须保持规则档')
  assert.ok(fallbackPlan.notes.some((note) => note.includes('边界定档未生效')), `失败要写备注：${fallbackPlan.notes.join(' | ')}`)
})

// ————————————————————————— 5. 旧计划（没有档位字段）照样能跑 —————————————————————————

test('旧计划（无 effort 字段）能加载、能执行，档位按"重"兜底', async () => {
  const first = makeCtx()
  const service = makeService(first.ctx)
  const agent = makeAgent('s-legacy')
  const created = await service.planTask({ sessionId: 's-legacy', agent, task: TEMPLATE_TASK, mode: 'force' })
  assert.equal(created.ok, true, created.ok ? '' : created.error.message)
  const original = created.value.plan

  // 手工降级成"旧档"：删掉全部档位字段，写进一个全新的存储目录
  const raw = JSON.parse(JSON.stringify({ schemaVersion: SCHEMA_VERSION, plan: original }))
  delete raw.plan.effortMode
  delete raw.plan.economyMode
  delete raw.plan.estimatedCost
  for (const subtask of raw.plan.subtasks) {
    delete subtask.effortTier
    delete subtask.effortReason
    delete subtask.effortSource
  }
  const dir = mkdtempSync(join(tmpdir(), 'wp-effort-legacy-'))
  mkdirSync(join(dir, 'plans'), { recursive: true })
  writeFileSync(join(dir, 'plans', `${original.planId}.json`), JSON.stringify(raw))

  const restarted = new WorkplanService(makeCtx().ctx, { storeDir: dir, autoRun: false, cacheFile: null })
  const loaded = restarted.planDetail(original.planId)
  assert.ok(loaded, '旧档必须能读出来')
  assert.ok(loaded.effortMode === undefined || loaded.effortMode === 'adaptive', `旧档模式按自适应兜底，实际 ${loaded.effortMode}`)
  for (const subtask of loaded.subtasks) {
    assert.equal(tierOf(subtask), 'heavy', '缺字段时按"重"档兜底')
  }

  const run = await restarted.runPlanFor({ sessionId: 's-legacy', agent, planId: original.planId, mode: 'wait' })
  assert.equal(run.ok, true, run.ok ? '' : run.error.message)
  const after = restarted.planDetail(original.planId)
  assert.ok(['done', 'blocked', 'paused'].includes(after.state), `旧计划要能正常推进，实际 ${after.state}`)
})

// ————————————————————————— 6. 开关：全局关自适应 / 宿主透传 —————————————————————————

test('配置关闭自适应（adaptiveEffort=false）：全部按关键档跑，复现旧行为', async () => {
  const { ctx } = makeCtx()
  const service = makeService(ctx, { adaptiveEffort: false })
  const agent = makeAgent('s-noadapt')
  const created = await service.planTask({ sessionId: 's-noadapt', agent, task: LIST_TASK, mode: 'force' })
  assert.equal(created.ok, true, created.ok ? '' : created.error.message)
  const plan = created.value.plan
  for (const subtask of plan.subtasks) {
    assert.equal(subtask.effortTier, 'critical')
    assert.equal(subtask.effortSource, 'manual')
  }
})

test('宿主机接线：adaptiveEffort/economyMode 传字符串也认，并真的透传到 service', async () => {
  const { apply } = await import('../lib/host.js')
  const state = { sections: [], contexts: [], tools: [], routes: [] }
  const ctx = {
    systemPrompt: { section: (input) => (state.sections.push(input), () => {}), context: (input) => (state.contexts.push(input), () => {}) },
    tools: { register: (tool) => (state.tools.push(tool), () => {}) },
    llm: { stream: async function* () {} },
    effect: (fn) => fn(),
    inject: () => {},
    on: () => () => {},
    get: (key) => (key === 'workingDirectory' ? { get: () => CWD } : undefined),
    logger: { warn: () => {} },
  }
  const service = apply(ctx, { storeDir: mkdtempSync(join(tmpdir(), 'wp-effort-host-')), adaptiveEffort: 'false', economyMode: 'true', cacheFile: null })
  const agent = makeAgent('s-host')
  const created = await service.planTask({ sessionId: 's-host', agent, task: LIST_TASK, mode: 'force' })
  assert.equal(created.ok, true, created.ok ? '' : created.error.message)
  const plan = created.value.plan
  assert.equal(plan.economyMode, true, 'economyMode="true" 必须被识别')
  for (const subtask of plan.subtasks) {
    assert.equal(subtask.effortTier, 'critical', 'adaptiveEffort="false" 必须被识别')
  }
})

// ————————————————————————— 6. 策略与映射不变量 —————————————————————————

test('策略映射：默认三档映射是 light→low / heavy→high / critical→max', () => {
  assert.equal(DEFAULT_EFFORT_POLICY.map.light, 'low')
  assert.equal(DEFAULT_EFFORT_POLICY.map.heavy, 'high')
  assert.equal(DEFAULT_EFFORT_POLICY.map.critical, 'max')
})
