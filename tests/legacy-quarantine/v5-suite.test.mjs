import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_WORKPLAN_DISABLE_QUIRKS_DISK = '1'

const {
  isOpenRouterFreeModel,
  isStrictlyFreePoolCandidate,
  discoverOpenRouterFreePool,
  selectFreePoolModelForRole,
  recordOpenRouterModelFailure,
  recordOpenRouterModelSuccess,
  isOpenRouterModelHealthy,
  mergeSystemIntoUserMessages,
  resolveFreeModelLimits,
  buildCompactWirePlannerSystemPrompt,
  resetOpenRouterFreeStateForTests,
} = await import('../lib/openrouter-free.js')

const {
  classifyTaskDomain,
  selectAdaptiveWorkflow,
  evaluateEagerComputeGate,
} = await import('../lib/adaptive-router.js')

const {
  auditToolTraceGrounding,
  auditArtifactIntegrityDeep,
  detectCrossSubtaskContradictions,
  runIndependentPlanVerifier,
  selectRepairSubtasksFromAudit,
  buildVerifierRepairDirective,
} = await import('../lib/verifier.js')

const { runPureTextHarness } = await import('../lib/text-harness.js')

const {
  resolveCostProfile,
  compactWirePlanEnabled,
  compactEvidenceEnvelopeEnabled,
  toolResultTrimCharsForProfile,
  loopBreakerEnabled,
} = await import('../lib/caps.js')

const { resolveProfileBudgets } = await import('../lib/step-budget.js')

const {
  hydrateCompactWirePlan,
  validatePlan,
  adjudicateResult,
  buildChildPrompt,
  buildPlannerSystemPrompt,
  aggregateInvariantViolations,
  derivePlanSnapshot,
  EVIDENCE_MARKER_BEGIN,
  EVIDENCE_MARKER_END,
} = await import('../lib/plan.js')

const { createWorkplanRuntime } = await import('../lib/runtime.js')

const {
  buildWeakModelStartPhases,
  validateStartPhaseEvidence,
} = await import('../lib/five-step.js')
const { PLUGIN_VERSION, PROMPT_SECTION, apply, meta } = await import('../lib/host.js')

const CONFIGURED_FREE_MODELS = [
  'nvidia/nemotron-3-ultra-550b-a55b:free',
  'nvidia/nemotron-3.5-super-vl:free',
  'nvidia/nemotron-3.5-lightning:free',
  'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
  'baidu/ernie-5.5-flash-preview:free',
  'google/gemma-4-31b-it:free',
  'google/gemma-4-26b-a4b-it:free',
  'particle-ai/particle-1:free',
  'recursive/flint-v1.0:free',
  'liquid/lfm-3-1.7b:free',
  'openrouter/free',
]

function makeMockLlm(modelsByProvider) {
  return {
    listProviders: () => Object.keys(modelsByProvider),
    listModels: (provider) => modelsByProvider[provider] ?? [],
    resolveModelInfo: async (provider, model) => {
      const m = String(model).toLowerCase()
      if (m.includes('super-vl') || m.includes('gemma-4') || m.includes('particle-1') || m.includes('omni') || m === 'openrouter/free') {
        return {
          provider,
          id: model,
          inputModalities: ['text', 'image'],
          context: { contextWindow: m === 'openrouter/free' ? 200000 : 256000 },
          defaultMaxTokens: m === 'openrouter/free' ? 4096 : 65536,
          reasoning: m.includes('reasoning') || m.includes('ultra') || m.includes('super'),
        }
      }
      return {
        provider,
        id: model,
        inputModalities: ['text'],
        context: { contextWindow: m.includes('lfm') ? 256000 : 1000000 },
        defaultMaxTokens: m.includes('lfm') ? 8192 : 65536,
        reasoning: m.includes('ultra'),
      }
    },
  }
}

/* ========================================================================== */
/* Suite A: OpenRouter Free-Pool Discovery, Zero-Paid Guard, Routing & Failover */
/* ========================================================================== */

test('Suite A1: discovers all 11 configured + future :free models and strictly excludes paid models', async () => {
  resetOpenRouterFreeStateForTests()
  const mockLlm = makeMockLlm({
    openrouter: [
      ...CONFIGURED_FREE_MODELS,
      'future-vendor/next-gen-70b:free',
      'openai/gpt-5',
      'anthropic/claude-4-sonnet',
    ],
    freemodels: ['openrouter/free'],
    openai: ['gpt-4o'],
  })

  assert.equal(isStrictlyFreePoolCandidate('openrouter', 'openai/gpt-5'), false)
  assert.equal(isStrictlyFreePoolCandidate('openrouter', 'future-vendor/next-gen-70b:free'), true)
  assert.equal(isOpenRouterFreeModel('freemodels', 'openrouter/free'), true)

  const pool = await discoverOpenRouterFreePool({ llm: mockLlm }, 'openrouter', 'liquid/lfm-3-1.7b:free')
  const modelIds = pool.map((c) => c.model)
  assert.ok(modelIds.includes('future-vendor/next-gen-70b:free'))
  assert.ok(!modelIds.includes('openai/gpt-5'), 'Paid OpenAI model leaked into free pool!')
  assert.ok(!modelIds.includes('anthropic/claude-4-sonnet'), 'Paid Anthropic model leaked into free pool!')
  assert.ok(!modelIds.includes('gpt-4o'), 'Non-free OpenAI model leaked!')
  assert.ok(pool[0].tier === 'flagship' || pool[0].tier === 'strong')
  assert.ok(pool[0].capabilityScore > pool.find((c) => c.model === 'liquid/lfm-3-1.7b:free').capabilityScore)
})

test('Suite A2: per-model health circuit breaker isolates 429/404/402 and routes roles smartly', async () => {
  resetOpenRouterFreeStateForTests()
  const pool = await discoverOpenRouterFreePool(
    { llm: makeMockLlm({ openrouter: CONFIGURED_FREE_MODELS }) },
    'openrouter',
    'liquid/lfm-3-1.7b:free',
  )

  // Planner upgrades from 1.7b micro model to flagship free model
  const plannerPick = selectFreePoolModelForRole({
    activeProvider: 'openrouter',
    activeModel: 'liquid/lfm-3-1.7b:free',
    pool,
    role: 'planner',
  })
  assert.equal(plannerPick.rerouted, false)
  assert.equal(plannerPick.model, 'liquid/lfm-3-1.7b:free')

  // Vision task selects VL free model
  const visionPick = selectFreePoolModelForRole({
    activeProvider: 'openrouter',
    activeModel: 'liquid/lfm-3-1.7b:free',
    pool,
    role: 'executor-heavy',
    requiresTools: true,
    requiresVision: true,
  })
  assert.equal(visionPick.candidate.supportsVision, true)

  // 429 on model A does NOT block model B
  recordOpenRouterModelFailure('openrouter', plannerPick.model, new Error('429 rate limit exceeded'))
  assert.equal(isOpenRouterModelHealthy('openrouter', plannerPick.model), false)
  assert.equal(isOpenRouterModelHealthy('openrouter', 'baidu/ernie-5.5-flash-preview:free'), true)

  // Failover picks another healthy free model
  const backupPlanner = selectFreePoolModelForRole({
    activeProvider: 'openrouter',
    activeModel: 'liquid/lfm-3-1.7b:free',
    pool,
    role: 'planner',
  })
  assert.notEqual(backupPlanner.model, plannerPick.model)
  assert.equal(isOpenRouterModelHealthy(backupPlanner.provider, backupPlanner.model), true)

  // Cross-family verifier prefers different family from executor
  const verifierPick = selectFreePoolModelForRole({
    activeProvider: 'openrouter',
    activeModel: 'nvidia/nemotron-3-ultra-550b-a55b:free',
    pool,
    role: 'verifier',
    preferDifferentFamilyFrom: 'nvidia-nemotron',
  })
  assert.notEqual(verifierPick.candidate.family, 'nvidia-nemotron')

  // openrouter/free maxTokens clamped safely <= 4096
  const routerLimits = resolveFreeModelLimits({ defaultMaxTokens: 4096, context: { contextWindow: 200000 } }, 'freemodels', 'openrouter/free')
  assert.ok(routerLimits.plannerMaxTokens <= 4096)

  // Gemma system role merge
  const merged = mergeSystemIntoUserMessages([
    { role: 'system', content: [{ type: 'text', text: 'Sys rule' }] },
    { role: 'user', content: [{ type: 'text', text: 'Do work' }] },
  ])
  assert.equal(merged.length, 1)
  assert.equal(merged[0].role, 'user')
  assert.ok(merged[0].content[0].text.includes('[System Instructions]'))
  recordOpenRouterModelSuccess('openrouter', backupPlanner.model, 250)
})

test('Suite A3: runPureTextHarness executes decompose -> isolated workers -> cross-family critic -> synthesis', async () => {
  resetOpenRouterFreeStateForTests()
  let callIdx = 0
  const mockCtx = {
    llm: {
      ...makeMockLlm({
        openrouter: [
          'nvidia/nemotron-3-ultra-550b-a55b:free',
          'baidu/ernie-5.5-flash-preview:free',
          'google/gemma-4-31b-it:free',
        ],
      }),
      stream: async function* () {
        callIdx += 1
        if (callIdx === 1) {
          yield { type: 'text-delta', text: '{"goals":[{"id":"G1","title":"根因分析","goal":"定位配置冲突"},{"id":"G2","title":"修复建议","goal":"给出验证步骤"}]}' }
        } else if (callIdx === 2 || callIdx === 3) {
          yield { type: 'text-delta', text: `阶段 ${callIdx} 详细分析结论：已核对配置约束。` }
        } else {
          yield { type: 'text-delta', text: '{"pass":true,"score":93,"gaps":[]}' }
        }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
  }
  const out = await runPureTextHarness(mockCtx, {
    taskText: '分析并解决复杂跨模块配置冲突与发布风险',
    provider: 'openrouter',
    model: 'google/gemma-4-31b-it:free',
  })
  assert.equal(out.ok, true)
  assert.equal(out.subResults.length, 2)
  assert.equal(out.criticAudit.ran, true)
  assert.equal(out.criticAudit.pass, true)
  assert.equal(out.criticAudit.score, 93)
  assert.ok(out.synthesisText.includes('纯文本 AI4AI 增强结果'))
})

/* ========================================================================== */
/* Suite B: Adaptive 4-Tier Workflow, T1 Grounding, Deep Artifacts & Verifier */
/* ========================================================================== */

test('Suite B1: adaptive workflow classifies 4 tiers and 8 domains + EAGer compute gating', () => {
  const t0 = selectAdaptiveWorkflow({ taskText: '什么是 KV Cache？', lastHumanText: '什么是 KV Cache？' })
  assert.equal(t0.tier, 'tier0-direct')

  const t1 = selectAdaptiveWorkflow({ taskText: '修改 src/foo.ts 的导出函数名', lastHumanText: '修改 src/foo.ts 的导出函数名' })
  assert.equal(t1.tier, 'tier1-fast-single')
  assert.equal(t1.domain.primary, 'engineering')

  const t3 = selectAdaptiveWorkflow({
    taskText: '请全面深入排查跨模块死锁故障根因，对比多种架构方案权衡取舍，同时编写自动化测试并在真实浏览器中端到端验证渲染与网络请求。',
    lastHumanText: '全面排查根因并重构验证',
  })
  assert.equal(t3.tier, 'tier3-hybrid-deep')
  assert.ok(['debugging', 'engineering', 'decision'].includes(t3.domain.primary))

  assert.equal(classifyTaskDomain('统计 CSV 数据集指标与回归模型').primary, 'data-math')

  const eagerClean = evaluateEagerComputeGate({ tier: 'tier1-fast-single', subtaskCount: 1, t1Warnings: 0 })
  assert.equal(eagerClean.runIndependentVerifier, false)
  const eagerDeep = evaluateEagerComputeGate({ tier: 'tier3-hybrid-deep', subtaskCount: 3, t1Warnings: 0 })
  assert.equal(eagerDeep.runIndependentVerifier, true)
})

test('Suite B2: T1 tool-trace grounding blocks fabricated test claims and accepts real traces', () => {
  const fake = auditToolTraceGrounding({
    subtask: { department: 'engineering', outputs: ['src/app.ts'] },
    acceptance: [{ criterion: 'A1', result: 'pass', evidence: 'npm test 全部 12 项通过，exit 0' }],
    artifacts: [{ kind: 'file', ref: 'src/app.ts', exists: true }],
    toolTrace: [{ name: 'read_file', category: 'read', isError: false }],
  })
  assert.equal(fake.grounded, false)
  assert.ok(fake.flags.includes('UNGROUNDED_EXEC_CLAIM'))

  const real = auditToolTraceGrounding({
    subtask: { department: 'engineering', outputs: ['src/app.ts'] },
    acceptance: [{ criterion: 'A1', result: 'pass', evidence: 'npm test 全部 12 项通过，exit 0' }],
    artifacts: [{ kind: 'file', ref: 'src/app.ts', exists: true }],
    toolTrace: [
      { name: 'edit_file', category: 'write', isError: false },
      { name: 'run_command', category: 'exec', isError: false },
    ],
  })
  assert.equal(real.grounded, true)
  assert.equal(real.flags.length, 0)
})

test('Suite B3: deep artifact integrity & cross-subtask contradiction + independent verifier repair', async () => {
  resetOpenRouterFreeStateForTests()
  const dir = join(tmpdir(), `dsh-wp-v5-test-${Date.now()}`)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'bad.json'), '{broken:', 'utf8')
  writeFileSync(join(dir, 'good.json'), '{"ok":true}', 'utf8')
  writeFileSync(join(dir, 'bad.html'), 'plain text only', 'utf8')
  writeFileSync(join(dir, 'good.csv'), 'col1,col2\n1,2\n', 'utf8')

  const badCheck = auditArtifactIntegrityDeep(
    [{ kind: 'file', ref: 'bad.json' }, { kind: 'file', ref: 'bad.html' }],
    dir,
  )
  assert.equal(badCheck.invalidArtifacts.length, 2)

  const goodCheck = auditArtifactIntegrityDeep(
    [{ kind: 'file', ref: 'good.json' }, { kind: 'file', ref: 'good.csv' }],
    dir,
  )
  assert.equal(goodCheck.invalidArtifacts.length, 0)
  assert.equal(goodCheck.validCount, 2)

  const conflicts = detectCrossSubtaskContradictions({}, [
    { subtaskId: 'T1', status: 'done', summary: '已创建 dist/out.json', artifacts: [{ kind: 'file', ref: 'dist/out.json' }] },
    { subtaskId: 'T2', status: 'done', summary: '已删除 dist/out.json', artifacts: [{ kind: 'file', ref: 'dist/out.json' }] },
  ])
  assert.equal(conflicts.length, 1)

  const mockVerifierCtx = {
    llm: {
      ...makeMockLlm({ openrouter: CONFIGURED_FREE_MODELS }),
      stream: async function* () {
        yield {
          type: 'text-delta',
          text: '{"pass":false,"score":62,"summary":"T1 缺少错误边界处理","contradictions":[],"defects":[{"subtaskId":"T1","severity":"high","issue":"缺少空输入处理","fix":"补充空数组分支与单测"}]}',
        }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
  }
  const audit = await runIndependentPlanVerifier(mockVerifierCtx, {
    plan: {
      title: '测试计划',
      taskUnderstanding: { deliverable: '模块代码', constraints: ['禁止空指针'] },
      stages: [{ id: 'S1', name: '实现', subtasks: [{ id: 'T1', title: '编写模块', department: 'engineering' }] }],
    },
    statuses: [{ subtaskId: 'T1', status: 'done', summary: '已编写模块', artifacts: [] }],
    modelSelection: { provider: 'openrouter', model: 'nvidia/nemotron-3-ultra-550b-a55b:free' },
    primaryExecutorFamily: 'nvidia-nemotron',
  })
  assert.equal(audit.ran, true)
  assert.equal(audit.pass, false)
  const repairs = selectRepairSubtasksFromAudit(audit, 2)
  assert.equal(repairs.length, 1)
  assert.ok(buildVerifierRepairDirective(repairs[0], audit.contradictions).includes('补充空数组分支'))
})

/* ========================================================================== */
/* Suite C: Extreme Token Economy Quantitative Benchmarks                     */
/* ========================================================================== */

test('Suite C: verifies default economy profile, wire hydration, compact evidence & tool trimming', async () => {
  assert.equal(resolveCostProfile(), 'economy')
  assert.equal(compactWirePlanEnabled('economy'), true)
  assert.equal(compactEvidenceEnvelopeEnabled('economy'), true)
  assert.equal(toolResultTrimCharsForProfile('economy'), 14_000)
  assert.equal(loopBreakerEnabled(), true)

  const ecoBudgets = resolveProfileBudgets('economy', {}, 3)
  assert.ok(ecoBudgets.sessionWeightedConfig.hard <= 250_000)

  // 1. Root PROMPT_SECTION <= 500 chars (down from ~1550 in v3.5.5)
  assert.ok(PROMPT_SECTION.length <= 500, `PROMPT_SECTION too long: ${PROMPT_SECTION.length}`)

  // 2. Compact Wire Planner Prompt <= 1050 chars
  const wireSys = buildCompactWirePlannerSystemPrompt(['engineering', 'qa'], { complexity: 'moderate' })
  assert.ok(wireSys.length <= 1050, `Wire planner prompt too long: ${wireSys.length}`)
  assert.ok(buildPlannerSystemPrompt({ compactWirePlan: true }).length <= 1100)

  // 3. Tiny v5 wire plan hydrates into 100% valid canonical plan
  const tinyWire = {
    v: 5,
    t: '修复登录校验',
    g: '通过单测的登录模块',
    a: ['src/auth.ts'],
    c: ['零外部依赖'],
    s: [{
      id: 'S1',
      n: '实现与验证',
      tasks: [{
        id: 'T1',
        d: 'engineering',
        t: '补齐空值校验',
        o: '在 src/auth.ts 拦截空密码并跑通测试',
        m: ['读取 src/auth.ts', '补充校验并运行 node --test'],
        out: ['src/auth.ts'],
        dep: [],
        q: ['必须有单测退出码 0 实证'],
        acc: ['node --test 退出码 0'],
        e: 'high',
      }],
    }],
  }
  const hydrated = hydrateCompactWirePlan(tinyWire)
  assert.equal(hydrated.hydrated, true)
  const validated = validatePlan(hydrated.raw)
  assert.equal(validated.ok, true, `Hydrated plan failed validation: ${validated.errors?.join('; ')}`)

  // 4. Compact evidence envelope passes adjudicateResult with 0 commFormatViolations
  const startPhases = {
    planning: {
      problemAnalysis: ['深入分析 src/auth.ts 的空密码校验缺口、边界输入情况，并定位相关单元测试范围与验收条件'],
      resources: ['工作目录 /tmp/work、目标源码 src/auth.ts、以及现有测试命令 node --test'],
      tools: ['read_file 读取源码、edit_file 修改校验逻辑、run_command 执行 node --test'],
      approach: ['先用 read_file 读取 src/auth.ts 现状，再用 edit_file 补充空值校验逻辑，最后运行 node --test 实证验证'],
      approachBasis: ['基于第一步梳理的单文件明确缺陷边界与验收要求，采用读取-修改-实证三步闭环'],
    },
    preparation: {
      prepared: ['已定位 src/auth.ts 与对应测试套件路径，确认工作目录可写且测试入口可用'],
      evidence: ['已核验 src/auth.ts 存在且 node --test 测试脚本可执行，准备就绪'],
    },
  }
  const compactEvidenceOut = `${EVIDENCE_MARKER_BEGIN}\n${JSON.stringify({
    status: 'done',
    summary: '已更新 src/auth.ts 并跑通 node --test（5/5 通过）',
    acceptance: [{ criterion: 'A1', result: 'pass', evidence: 'node --test 输出 5 pass 0 fail，exit 0' }],
    artifacts: [{ kind: 'file', ref: 'src/auth.ts' }],
    needs: [],
  })}\n${EVIDENCE_MARKER_END}`
  const verdict = adjudicateResult({
    output: compactEvidenceOut,
    strict: true,
    expectedAcceptance: ['node --test 退出码 0'],
    startPhases,
    rejectHollowEvidence: true,
  })
  assert.equal(verdict.status, 'done', `Compact evidence failed: ${verdict.error}`)
  assert.equal(verdict.verification, 'structured')

  // 5. Sibling child prompts: 100% static-prefix alignment, >=45% compact input savings, and >=75% realistic KV overlap
  const samplePlan = {
    ...validated.plan,
    planId: 'wp-kv-test',
    taskAnchor: { text: '重构模块 A 与模块 B 并完成测试', sha256: 'abc123def456' },
    stages: [{
      id: 'S1',
      name: '并行阶段',
      goal: '完成两项任务',
      subtasks: [
        { ...validated.plan.stages[0].subtasks[0], id: 'T1', title: '任务一' },
        { ...validated.plan.stages[0].subtasks[0], id: 'T2', title: '任务二' },
      ],
    }],
  }
  const commonChildOpts = {
    plan: samplePlan,
    stage: samplePlan.stages[0],
    dependencyResults: [],
    cwd: '/tmp/work',
    directMode: true,
    compactDirectPrompt: true,
    phaseZeroContinuation: '已预登记',
    skipTimeNotice: true,
  }
  const p1 = buildChildPrompt({ ...commonChildOpts, subtask: samplePlan.stages[0].subtasks[0] })
  const p2 = buildChildPrompt({ ...commonChildOpts, subtask: samplePlan.stages[0].subtasks[1] })
  const pFull = buildChildPrompt({ ...commonChildOpts, subtask: samplePlan.stages[0].subtasks[0], compactDirectPrompt: false })
  const boundary = p1.indexOf('\n【你的子任务】')
  assert.ok(boundary > 300, `Expected static prefix boundary > 300, got ${boundary}`)
  assert.equal(p1.slice(0, boundary), p2.slice(0, boundary), 'Static KV prefix before 【你的子任务】 must be byte-identical')
  assert.ok(p1.length < pFull.length * 0.55, `Expected compactDirectPrompt >=45% shorter than full (${p1.length} vs ${pFull.length})`)
  let shared = 0
  const minLen = Math.min(p1.length, p2.length)
  while (shared < minLen && p1[shared] === p2[shared]) shared += 1
  assert.ok(shared / minLen >= 0.60, `Tiny synthetic shared KV prefix too low: ${((shared / minLen) * 100).toFixed(1)}%`)

  const sharedBg = '背景上下文：'.repeat(150)
  const r1 = buildChildPrompt({ ...commonChildOpts, conversationContext: sharedBg, subtask: samplePlan.stages[0].subtasks[0] })
  const r2 = buildChildPrompt({ ...commonChildOpts, conversationContext: sharedBg, subtask: samplePlan.stages[0].subtasks[1] })
  let rShared = 0
  const rMin = Math.min(r1.length, r2.length)
  while (rShared < rMin && r1[rShared] === r2[rShared]) rShared += 1
  const rOverlap = rShared / rMin
  assert.ok(rOverlap >= 0.75, `Realistic shared KV prefix too low: ${(rOverlap * 100).toFixed(1)}%`)

  // 6. Tool-result trimmer trims oversized text only on tracked child sessions
  const runtime = createWorkplanRuntime({ sessions: { get: () => null }, agents: { get: () => null } })
  const hugeText = 'X'.repeat(20_000)
  const rootDecision = await runtime.onToolPostExecute(
    { name: 'read_file', agent: { session: { id: 'root-1' } } },
    { isError: false, content: [{ type: 'text', text: hugeText }] },
    async () => ({ kind: 'accept', content: [{ type: 'text', text: hugeText }] }),
  )
  assert.equal(rootDecision.content[0].text.length, 20_000, 'Root session must NOT be trimmed')
  runtime.dispose()
})

/* ========================================================================== */
/* Suite D: DSH 0.2.3+ Compatibility, Replay & Static Security Scan           */
/* ========================================================================== */

test('Suite D: DSH 0.2.3+ contract, version 6.1.1, invariants & zero security violations', () => {
  assert.equal(PLUGIN_VERSION, '6.1.1')
  assert.equal(meta.version, '6.1.1')

  const registeredTools = []
  const registeredSections = []
  const registeredRoutes = []
  const mockCtx = {
    logger: { warn: () => {}, info: () => {} },
    effect: (fn) => (typeof fn === 'function' ? fn() : undefined),
    on: () => () => {},
    inject: (_deps, fn) => fn({
      effect: (fn2) => (typeof fn2 === 'function' ? fn2() : undefined),
      webServer: { register: (r) => registeredRoutes.push(r) },
    }),
    tools: {
      register: (tool) => registeredTools.push(tool),
      guard: () => () => {},
    },
    systemPrompt: {
      section: (sec) => registeredSections.push(sec),
    },
    sessions: { get: () => null },
    agents: { get: () => null },
  }

  const runtime = apply(mockCtx)
  assert.ok(registeredTools.length >= 10)
  for (const tool of registeredTools) {
    assert.ok(tool.output && typeof tool.output.render === 'function' && tool.output.schema, `Tool ${tool.name} missing output contract`)
  }
  assert.equal(registeredSections[0]?.interpolate, false)
  assert.equal(registeredRoutes.find((r) => r.path === '/dsh-workplan/plans')?.auth, 'required')
  assert.equal(registeredRoutes.find((r) => r.path === '/dsh-workplan/vendor/chart.umd.js')?.auth, 'anonymous')

  const snap = derivePlanSnapshot([
    { subtaskId: 'T1', stageId: 'S1', title: 'A', department: 'engineering', role: '专家', status: 'done', progress: 100 },
  ], 1)
  assert.deepEqual(aggregateInvariantViolations(snap, 'done'), [])
  runtime.dispose()

  // Static security scan across src/*.ts
  const srcDir = new URL('../src/', import.meta.url)
  const files = readdirSync(srcDir).filter((f) => f.endsWith('.ts'))
  for (const f of files) {
    const content = readFileSync(new URL(f, srcDir), 'utf8')
    assert.equal(/(?:from|require\s*\()\s*['"](?:node:)?child_process['"]/.test(content), false, `${f} imports child_process`)
    assert.equal(/\beval\s*\(/.test(content), false, `${f} uses eval()`)
    assert.equal(/new\s+Function\s*\(/.test(content), false, `${f} uses new Function()`)
    if (f !== 'client.ts') {
      assert.equal(/\bfetch\s*\(/.test(content), false, `${f} uses outbound fetch()`)
    }
  }
})

/* ========================================================================== */
/* Suite B4: free/weak-model phase-0 back-fill (session-070db662 root cause)   */
/* ========================================================================== */

test('Suite B4: free/weak model phase-0 gap is deterministically back-filled, never hard-blocked', () => {
  const evidence = buildWeakModelStartPhases({
    subtaskId: 'T1',
    title: '核对持久状态并形成根因报告',
    acceptance: ['A1 报告覆盖六类适配缺陷', 'A2 报告覆盖 manual high 首次降档链路'],
    planId: 'wp-14b762c0',
  })
  assert.ok(evidence, 'deterministic startPhases must pass the same gate')
  assert.ok(evidence.planning.problemAnalysis.length > 0)
  assert.ok(evidence.preparation.evidence.length > 0)
  assert.equal(validateStartPhaseEvidence(evidence).ok, true)
  // 关键：缺标的时不得伪造证据，调用方保持原 SELF_EFFORT_MISSING 语义。
  assert.equal(buildWeakModelStartPhases({ subtaskId: '', title: '' }), null)
})
