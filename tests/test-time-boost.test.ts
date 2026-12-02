/**
 * [3.5.4] 弱模型测试时增智与推理缩放引擎全链路验证：
 *  1) Feature switches (`testTimeBoostEnabled`, `verifierEffortEscalationEnabled`, `bestOfNPlanningMode`);
 *  2) `classifyModelCapacityTier` 容量档位分类矩阵与 env 覆盖；
 *  3) `escalateEffortOnVerifierFailure` qwen/非qwen +1 梯级升档、能力支持钳制、非校验错误/锁档/ultra-lean 拒绝；
 *  4) `runPlanner`：校验器失败触发升档重试、弱模型自动 KV 缓存 Best-of-2 单调择优、Candidate 2 退化安全保底、主力模型 0 冗余开销；
 *  5) `executeSubtask`：子任务校验失败升档 + On-Policy 定向纠偏、盘上 `ARTIFACT_INVALID` 一轮修复闭环、同计划实时自适配护栏（In-Context TTRL）；
 *  6) `verifySubtask`（`dsh_workplan_verify`）：T1 程序化空洞检查与盘上输出物真实体检（`verifierHints` / `artifactAudit`）；
 *  7) KV 前缀逐字节不变性：动态尾注入与兄弟共享静态前缀 / Node-0 锚点零冲突。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  bestOfNPlanningMode,
  testTimeBoostEnabled,
  verifierEffortEscalationEnabled,
} from '../src/caps.js'
import {
  buildChildPrompt,
  buildPlanMessage,
  EVIDENCE_MARKER_BEGIN,
  EVIDENCE_MARKER_END,
} from '../src/plan.js'
import {
  buildChildSystemAnchor,
  createWorkplanRuntime,
  dispatchPlan,
  runPlanner,
  shouldRetryAttempt,
} from '../src/runtime.js'
import {
  classifyModelCapacityTier,
  escalateEffortOnVerifierFailure,
  scorePlanVerifiability,
  selectBetterPlanCandidate,
} from '../src/test-time-boost.js'
import { MAIN_START_PHASES_FIXTURE } from './helpers/main-deep-think.js'
import { seedLeaderSelfEffort, selfEffortStatuses } from './helpers/self-effort-contract.js'

process.env.DSH_WORKPLAN_LESSONS_FILE = join(
  tmpdir(),
  `test-time-boost-lessons-${process.pid}.jsonl`,
)

async function withEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<T> | T,
): Promise<T> {
  const prev = new Map<string, string | undefined>()
  for (const key of Object.keys(overrides)) {
    prev.set(key, process.env[key])
    const val = overrides[key]
    if (val === undefined) delete process.env[key]
    else process.env[key] = val
  }
  try {
    return await fn()
  } finally {
    for (const [key, val] of prev.entries()) {
      if (val === undefined) delete process.env[key]
      else process.env[key] = val
    }
  }
}

function makePlanCandidate(opts: {
  hollow?: boolean
  extraOutput?: string
} = {}) {
  return {
    version: 1,
    planId: 'wp-ttb-plan',
    title: '弱模型增智测试计划',
    taskUnderstanding: {
      anchors: ['修复配置校验并返回测试结果'],
      deliverable: '配置模块与验收结果',
      successCriteria: ['单元测试全部通过'],
      constraints: ['严禁跳过校验'],
      knownFacts: [],
      unknowns: [],
      assumptions: [],
    },
    contradictions: {
      primary: { statement: '轻量模型易漏检与严格交付之间的矛盾', evidence: ['测试背景'], whyPrimary: '需靠验证抓手' },
      secondary: [],
      transformationConditions: [],
    },
    stages: [{
      id: 'S1',
      name: '核心实现与核验',
      goal: '交付合法配置并跑通测试',
      rationale: '原子化单阶段实施',
      checkpoint: '配置文件 JSON 合法且单测通过',
      subtasks: [{
        id: 'T1',
        title: '写出配置并跑通验证',
        department: 'engineering',
        departmentRationale: '工程落地',
        role: '资深开发专家',
        objective: '更新配置文件并运行测试验证',
        method: opts.hollow
          ? ['执行']
          : ['先 read 读取现有配置现状，再精准写入 reports/config.json 并运行 node --test 校验'],
        inputs: ['需求描述'],
        outputs: opts.hollow
          ? ['结果']
          : [opts.extraOutput ?? 'reports/config.json'],
        dependsOn: [],
        qualityRequirements: ['必须核对文件真实存在且通过校验'],
        acceptance: opts.hollow
          ? ['ok', '完成']
          : ['reports/config.json JSON 语法合法且字段完整', 'node --test 退出码 exit code 0'],
        risk: '配置截断',
        reasoningEffort: 'low',
      }],
    }],
    risks: [],
    verification: [{ item: '交付复核', method: 'node --test', evidence: 'exit code 0' }],
    practiceLoop: { plan: '梳理', do: '执行', check: '复核', act: '收尾' },
  }
}

function phasesFixture(evidenceText = 'npm test passed: 12 passed, 0 failed (exit code 0)') {
  return {
    planning: MAIN_START_PHASES_FIXTURE.planning,
    preparation: MAIN_START_PHASES_FIXTURE.preparation,
    execution: { steps: ['先读取现有现状再写入产物并执行命令验证'], deviations: [] },
    verification: {
      allPassed: true,
      checks: [{ criterion: 'A1 输出真实有效', method: 'node check', evidence: evidenceText }],
      requirementCheck: '逐条实证复核通过',
      retrospective: { noIssues: true },
    },
  }
}

function makeEvidenceOutput(opts: {
  status?: 'done' | 'blocked'
  artifacts?: Array<{ kind: string; ref: string }>
  evidence?: string
  phases?: any
} = {}) {
  const payload = {
    status: opts.status ?? 'done',
    phases: opts.phases ?? phasesFixture(opts.evidence),
    acceptance: [{
      criterion: 'A1 输出真实有效',
      result: 'pass',
      evidence: opts.evidence ?? 'node --test exit code 0, reports/out.json 校验合法',
    }],
    artifacts: opts.artifacts ?? [],
    needs: [],
  }
  return `交付说明已完成。\n${EVIDENCE_MARKER_BEGIN}\n${JSON.stringify(payload)}\n${EVIDENCE_MARKER_END}`
}

function makeSession(cwd: string) {
  const events: any[] = []
  return {
    id: 'sess-ttb-root',
    header: { createdAt: 1000, cwd },
    get seq() { return events.length },
    append(type: string, data: any) { events.push({ type, data }); return data },
    eventAt: (seq: number) => events[seq],
    events,
  }
}

test('[3.5.4] 开关矩阵：balanced / ultra-lean / full 与环境变量覆盖', async () => {
  await withEnv({
    DSH_WORKPLAN_TEST_TIME_BOOST: undefined,
    DSH_WORKPLAN_VERIFIER_ESCALATION: undefined,
    DSH_WORKPLAN_BEST_OF_N: undefined,
  }, () => {
    assert.equal(testTimeBoostEnabled('balanced'), true)
    assert.equal(verifierEffortEscalationEnabled('balanced'), true)
    assert.equal(bestOfNPlanningMode('balanced'), 'auto')

    assert.equal(testTimeBoostEnabled('ultra-lean'), true)
    assert.equal(verifierEffortEscalationEnabled('ultra-lean'), false)
    assert.equal(bestOfNPlanningMode('ultra-lean'), 'off')

    assert.equal(testTimeBoostEnabled('full'), true)
    assert.equal(verifierEffortEscalationEnabled('full'), false)
    assert.equal(bestOfNPlanningMode('full'), 'auto')
  })

  await withEnv({
    DSH_WORKPLAN_TEST_TIME_BOOST: '1',
    DSH_WORKPLAN_VERIFIER_ESCALATION: '1',
  }, () => {
    assert.equal(verifierEffortEscalationEnabled('full'), true)
  })

  await withEnv({
    DSH_WORKPLAN_TEST_TIME_BOOST: '0',
    DSH_WORKPLAN_VERIFIER_ESCALATION: undefined,
    DSH_WORKPLAN_BEST_OF_N: undefined,
  }, () => {
    assert.equal(testTimeBoostEnabled('balanced'), false)
    assert.equal(verifierEffortEscalationEnabled('balanced'), false)
    assert.equal(bestOfNPlanningMode('balanced'), 'off')
  })

  await withEnv({
    DSH_WORKPLAN_TEST_TIME_BOOST: '1',
    DSH_WORKPLAN_BEST_OF_N: '2',
  }, () => {
    assert.equal(bestOfNPlanningMode('balanced'), 'always')
  })
})

test('[3.5.4] classifyModelCapacityTier 准确识别轻量弱模型、主力模型与显式覆盖', async () => {
  await withEnv({ DSH_WORKPLAN_WEAK_MODEL: undefined }, () => {
    assert.equal(classifyModelCapacityTier('llama-3.2-1b'), 'weak')
    assert.equal(classifyModelCapacityTier('qwen2.5-7b-instruct'), 'weak')
    assert.equal(classifyModelCapacityTier('gpt-4o-mini'), 'weak')
    assert.equal(classifyModelCapacityTier('gemini-2.5-flash'), 'weak')
    assert.equal(classifyModelCapacityTier('claude-3-5-haiku'), 'weak')
    assert.equal(classifyModelCapacityTier('phi-4-mini'), 'weak')

    assert.equal(classifyModelCapacityTier('deepseek-chat'), 'standard')
    assert.equal(classifyModelCapacityTier('qwen3-max'), 'standard')
    assert.equal(classifyModelCapacityTier('gpt-4o'), 'standard')
    assert.equal(classifyModelCapacityTier('llama-3.3-70b'), 'standard')
    assert.equal(classifyModelCapacityTier('claude-sonnet-4'), 'standard')
    assert.equal(classifyModelCapacityTier(''), 'unknown')
  })

  await withEnv({ DSH_WORKPLAN_WEAK_MODEL: '1' }, () => {
    assert.equal(classifyModelCapacityTier('deepseek-chat'), 'weak')
  })
  await withEnv({ DSH_WORKPLAN_WEAK_MODEL: '0' }, () => {
    assert.equal(classifyModelCapacityTier('gpt-4o-mini'), 'standard')
  })
})

test('[3.5.4] escalateEffortOnVerifierFailure：家族梯级 +1 升档、能力钳制与安全拒绝条件', () => {
  const nonQwen1 = escalateEffortOnVerifierFailure({
    scope: 'planner',
    currentEffort: 'low',
    modelId: 'gpt-4o-mini',
    failureCode: 'INVALID_PLAN',
    costProfile: 'balanced',
  })
  assert.deepEqual(nonQwen1, {
    escalated: true,
    from: 'low',
    to: 'high',
    reason: 'verifier-escalation:INVALID_PLAN:low->high',
  })

  const nonQwen2 = escalateEffortOnVerifierFailure({
    scope: 'subtask',
    currentEffort: 'high',
    modelId: 'gpt-4o-mini',
    failureCode: 'ARTIFACT_INVALID',
    costProfile: 'balanced',
  })
  assert.equal(nonQwen2.escalated, true)
  assert.equal(nonQwen2.to, 'max')

  const qwen1 = escalateEffortOnVerifierFailure({
    scope: 'planner',
    currentEffort: 'low',
    modelId: 'qwen2.5-7b',
    failureCode: 'INVALID_JSON',
    costProfile: 'balanced',
  })
  assert.equal(qwen1.escalated, true)
  assert.equal(qwen1.to, 'medium')

  const clamped = escalateEffortOnVerifierFailure({
    scope: 'subtask',
    currentEffort: 'low',
    modelId: 'gpt-4o-mini',
    supportedEfforts: ['low'],
    failureCode: 'EVIDENCE_INCOMPLETE',
    costProfile: 'balanced',
  })
  assert.equal(clamped.escalated, false)

  const nonVerifier = escalateEffortOnVerifierFailure({
    scope: 'subtask',
    currentEffort: 'low',
    modelId: 'gpt-4o-mini',
    failureCode: 'CHILD_TIMEOUT',
    costProfile: 'balanced',
  })
  assert.equal(nonVerifier.escalated, false)

  const locked = escalateEffortOnVerifierFailure({
    scope: 'planner',
    currentEffort: 'low',
    modelId: 'gpt-4o-mini',
    failureCode: 'INVALID_PLAN',
    costProfile: 'balanced',
    lockedByEnv: true,
  })
  assert.equal(locked.escalated, false)

  const ultra = escalateEffortOnVerifierFailure({
    scope: 'planner',
    currentEffort: 'low',
    modelId: 'gpt-4o-mini',
    failureCode: 'INVALID_PLAN',
    costProfile: 'ultra-lean',
  })
  assert.equal(ultra.escalated, false)
})

test('[3.5.4] runPlanner：校验器失败触发 +1 升档，弱模型低分自动 Best-of-2 单调择优，强模型 0 冗余调用', async () => {
  // 1) 校验器失败触发低档 -> 中/高档自适配升档
  const escalatedRequests: any[] = []
  const telemetryEsc: any = {}
  const badPlanText = JSON.stringify({ version: 1, title: '缺失 stages' })
  const goodStrongPlanText = JSON.stringify(makePlanCandidate({ hollow: false }))
  await withEnv({
    DSH_WORKPLAN_CONTEXT_GUARD: 'off',
    DSH_WORKPLAN_PLANNER_REASONING_EFFORT: undefined,
    DSH_WORKPLAN_BEST_OF_N: undefined,
  }, async () => {
    const plan = await runPlanner({
      llm: {
        stream(req: any) {
          escalatedRequests.push(req)
          const text = escalatedRequests.length === 1 ? badPlanText : goodStrongPlanText
          return (async function* () {
            yield { type: 'text-delta', text }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      },
    }, {
      taskText: '把 README.md 的版本号改成 3.5.4',
      cwd: '/tmp',
      sessionId: 'sess-esc-1',
      modelSelection: { provider: 'p', model: 'deepseek-chat', reasoningEffort: 'low' },
      signal: new AbortController().signal,
      costProfile: 'balanced',
      tripletPrompting: false,
      telemetry: telemetryEsc,
    })
    assert.equal(escalatedRequests.length, 2)
    assert.equal(escalatedRequests[0].reasoningEffort, 'low')
    assert.equal(escalatedRequests[1].reasoningEffort, 'high')
    assert.equal(telemetryEsc.reasoningEffort, 'high')
    assert.equal(telemetryEsc.effortEscalations.length, 1)
    assert.equal(plan.testTimeBoostAudit.effortEscalations, 1)
  })

  // 2) 弱模型首版计划空泛 (<65分) => 自动触发 KV 缓存 Best-of-2 并单调选择高分第 2 版
  const bonRequests: any[] = []
  const telemetryBon: any = {}
  const hollowPlanText = JSON.stringify(makePlanCandidate({ hollow: true }))
  const refinedPlanText = JSON.stringify(makePlanCandidate({ hollow: false }))
  await withEnv({
    DSH_WORKPLAN_CONTEXT_GUARD: 'off',
    DSH_WORKPLAN_PLANNER_REASONING_EFFORT: undefined,
    DSH_WORKPLAN_BEST_OF_N: undefined,
  }, async () => {
    const pickedPlan = await runPlanner({
      llm: {
        stream(req: any) {
          bonRequests.push(req)
          const text = bonRequests.length === 1 ? hollowPlanText : refinedPlanText
          return (async function* () {
            yield { type: 'text-delta', text }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      },
    }, {
      taskText: '写出配置文件并验证通过',
      cwd: '/tmp',
      sessionId: 'sess-bon-weak',
      modelSelection: { provider: 'p', model: 'gpt-4o-mini', reasoningEffort: 'low' },
      signal: new AbortController().signal,
      costProfile: 'balanced',
      tripletPrompting: true,
      telemetry: telemetryBon,
    })
    assert.equal(bonRequests.length, 2, '弱模型低分草稿必须自动触发 Best-of-2 精修')
    assert.equal(bonRequests[1].messages.length, 4, 'Candidate 2 必须复用多轮 KV 前缀')
    assert.equal(telemetryBon.bestOfNUsed, true)
    assert.equal(telemetryBon.bestOfNCandidates, 2)
    assert.ok(pickedPlan.testTimeBoostAudit.planQualityScore >= 85)
    assert.equal(pickedPlan.stages[0].subtasks[0].outputs[0], 'reports/config.json')
  })

  // 3) 单调保护：若 Candidate 2 分数不如 Candidate 1，绝不倒退
  const sLow = scorePlanVerifiability(makePlanCandidate({ hollow: true }), null, { capacityTier: 'weak' })
  const sHigh = scorePlanVerifiability(makePlanCandidate({ hollow: false }), null, { capacityTier: 'weak' })
  assert.ok(sHigh.score > sLow.score)
  const mono = selectBetterPlanCandidate(
    { plan: 'A-strong', score: sHigh },
    { plan: 'B-weak', score: sLow },
  )
  assert.equal(mono.winner, 'a')
  assert.equal(mono.plan, 'A-strong')

  // 4) 主力强模型 + auto 模式，即便分数偏低也不触发额外 Best-of-N（零浪费）
  const strongRequests: any[] = []
  await withEnv({ DSH_WORKPLAN_CONTEXT_GUARD: 'off', DSH_WORKPLAN_BEST_OF_N: undefined }, async () => {
    await runPlanner({
      llm: {
        stream(req: any) {
          strongRequests.push(req)
          return (async function* () {
            yield { type: 'text-delta', text: hollowPlanText }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      },
    }, {
      taskText: '把 README.md 改一下',
      cwd: '/tmp',
      sessionId: 'sess-strong-nowaste',
      modelSelection: { provider: 'p', model: 'deepseek-chat', reasoningEffort: 'low' },
      signal: new AbortController().signal,
      costProfile: 'balanced',
      tripletPrompting: true,
    })
    assert.equal(strongRequests.length, 1, '标准强模型不得无故消费 Best-of-2')
  })
})

test('[3.5.4] executeSubtask：ARTIFACT_INVALID 盘上修复闭环 + 升档重试 + 计划内实时自适配护栏', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'ttb-subtask-'))
  try {
    mkdirSync(join(workDir, 'reports'), { recursive: true })
    const outFile = 'reports/out.json'
    const absOut = join(workDir, outFile)

    const plan: any = {
      planId: 'wp-ttb-exec',
      costProfile: 'balanced',
      title: '双子任务自适配验收',
      taskUnderstanding: { originalRequest: '产出真实有效 JSON 并汇总', deliverable: 'out.json + note.md' },
      contradictions: { primary: { statement: '防空文件过关' }, secondary: [], transformationConditions: [] },
      stages: [{
        id: 'S1',
        name: '执行',
        goal: '产出并验证',
        rationale: '串联两步以验证计划内实时自适配',
        checkpoint: '均有效',
        subtasks: [
          {
            id: 'T1',
            title: '写出结构化数据',
            department: 'engineering',
            role: 'engineer',
            objective: '写出 reports/out.json 并校验',
            method: ['写入并执行校验'],
            inputs: [],
            outputs: [outFile],
            acceptance: ['A1 输出真实有效'],
            risk: 'JSON 损坏',
            dependsOn: [],
            reasoningEffort: 'low',
          },
          {
            id: 'T2',
            title: '生成最终摘要',
            department: 'engineering',
            role: 'engineer',
            objective: '输出总结',
            method: ['整理总结'],
            inputs: [outFile],
            outputs: ['reports/note.md'],
            acceptance: ['A1 输出真实有效'],
            risk: '低',
            dependsOn: ['T1'],
            reasoningEffort: 'low',
          },
        ],
      }],
    }
    const session = makeSession(workDir)
    session.append('user/message', buildPlanMessage(plan))
    seedLeaderSelfEffort(session, plan, 'low')

    const calls: Array<{ effort: string; prompt: string }> = []
    const ctx: any = {
      logger: { warn() {} },
      subagents: {
        startActivation: async (spec: any) => {
          const prompt = String(spec?.prompt?.[0]?.text ?? '')
          const effort = String(spec?.agentOptions?.reasoningEffort ?? '')
          calls.push({ effort, prompt })
          const idx = calls.length
          if (idx === 1) {
            // T1 第 1 次：写出损坏 JSON，校验器必须拦截为 ARTIFACT_INVALID 并触发回喂
            writeFileSync(absOut, '{"broken": ', 'utf8')
            return {
              childId: 'child-1',
              result: Promise.resolve({
                stopReason: 'completed',
                output: [{ type: 'text', text: makeEvidenceOutput({ artifacts: [{ kind: 'file', ref: outFile }] }) }],
              }),
              dispose: async () => {},
            }
          }
          if (idx === 2) {
            // T1 第 2 次：修复磁盘 JSON，带着升档与 On-Policy 纠偏完成
            writeFileSync(absOut, JSON.stringify({ ok: true, items: [1, 2] }), 'utf8')
            return {
              childId: 'child-2',
              result: Promise.resolve({
                stopReason: 'completed',
                output: [{ type: 'text', text: makeEvidenceOutput({ artifacts: [{ kind: 'file', ref: outFile }] }) }],
              }),
              dispose: async () => {},
            }
          }
          // T2 第 1 次：直接提交合法结果
          writeFileSync(join(workDir, 'reports/note.md'), '# 真实完整报告\n经过验证确认 out.json 包含完整字段。\n', 'utf8')
          return {
            childId: 'child-3',
            result: Promise.resolve({
              stopReason: 'completed',
              output: [{ type: 'text', text: makeEvidenceOutput({ artifacts: [{ kind: 'file', ref: 'reports/note.md' }] }) }],
            }),
            dispose: async () => {},
          }
        },
      },
      sessions: { get: () => undefined, list: () => [], eventAt: () => undefined },
    }

    assert.equal(shouldRetryAttempt({ code: 'ARTIFACT_INVALID' }, 1, 60_000, 10_000), true)
    assert.equal(shouldRetryAttempt({ code: 'ARTIFACT_INVALID' }, 2, 60_000, 10_000), false)

    const result = await dispatchPlan(ctx, {
      plan,
      statuses: selfEffortStatuses(plan),
      errors: [],
      phase: 'planning',
      updatedAt: Date.now(),
    }, {
      agent: { session },
      signal: new AbortController().signal,
      modelSelection: { provider: 'p', model: 'gpt-4o-mini' },
      cwd: workDir,
      conversationContext: '',
      strictEvidence: true,
    })

    const t1Row = result.statuses.find((s: any) => s.subtaskId === 'T1')
    const t2Row = result.statuses.find((s: any) => s.subtaskId === 'T2')
    assert.equal(t1Row?.status, 'done', JSON.stringify(result.errors))
    assert.equal(t2Row?.status, 'done', JSON.stringify(result.errors))

    assert.equal(calls.length, 3)
    assert.equal(calls[0].effort, 'low')
    assert.equal(calls[1].effort, 'high', 'T1 校验失败重试应从 low 自动升档到 high')
    assert.match(calls[0].prompt, /RAT 读验交替微协议/, '弱模型动态尾必须带 RAT 微脚手架')
    assert.match(calls[1].prompt, /定向纠偏指令/, '重试必须带上 On-Policy 定向纠偏')
    assert.match(calls[1].prompt, /out\.json/, '纠偏必须点名具体无效产物')
    assert.match(calls[2].prompt, /本计划实时自适配/, 'T2 动态尾必须实时继承 T1 的校验失误护栏')
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('[3.5.4] dsh_workplan_verify（verifyTool）：T1 真实盘上产物核验与空洞证据告警', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'ttb-verify-'))
  try {
    mkdirSync(join(workDir, 'reports'), { recursive: true })
    writeFileSync(join(workDir, 'reports/good.json'), '{"ok":true}', 'utf8')
    writeFileSync(join(workDir, 'reports/empty.md'), '', 'utf8')

    const plan: any = {
      planId: 'wp-ttb-verify',
      costProfile: 'balanced',
      title: '核验工具真实体检',
      contradictions: { primary: { statement: '真实核盘检验' } },
      stages: [{
        id: 'S1',
        name: '核验',
        goal: '查盘',
        rationale: '核验测试',
        checkpoint: '完成',
        subtasks: [{
          id: 'T1',
          title: '核验产物',
          department: 'engineering',
          role: 'engineer',
          objective: '核验产物有效',
          method: ['写盘后核验'],
          inputs: [],
          outputs: ['reports/good.json', 'reports/empty.md', 'reports/missing.txt'],
          acceptance: ['文件有效'],
          risk: '低',
          dependsOn: [],
        }],
      }],
    }
    const session = makeSession(workDir)
    session.append('user/message', buildPlanMessage(plan))
    const childSession: any = {
      id: 'child-verify-t1',
      header: { parentSession: session.id, cwd: workDir },
    }
    const rt = createWorkplanRuntime({
      sessions: { get: (id: string) => (id === session.id ? session : undefined) },
    }, {})
    rt.state.records.set(session.id, {
      plan,
      statuses: [{ subtaskId: 'T1', childId: childSession.id, status: 'in_progress' }],
      errors: [],
      notices: [],
    })
    const out: any = await rt.verifyTool({ session: childSession }, {
      phases: {
        planning: MAIN_START_PHASES_FIXTURE.planning,
        preparation: MAIN_START_PHASES_FIXTURE.preparation,
        execution: { steps: ['已完成文件输出并自查'], deviations: [] },
        verification: {
          allPassed: true,
          checks: [{ criterion: '文件有效', method: 'check', evidence: 'ok' }],
          requirementCheck: '已检查',
          retrospective: { noIssues: true },
        },
      },
    })
    assert.equal(out.ok, true)
    assert.ok(out.artifactAudit)
    assert.deepEqual(out.artifactAudit.verified, ['reports/good.json'])
    assert.deepEqual(out.artifactAudit.missing, ['reports/missing.txt'])
    assert.equal(out.artifactAudit.invalid.length, 1)
    assert.equal(out.artifactAudit.invalid[0].ref, 'reports/empty.md')
    assert.ok(Array.isArray(out.verifierHints) && out.verifierHints.length >= 2)
    assert.ok(out.verifierHints.some((h: string) => /空洞/.test(h)))
    assert.ok(out.verifierHints.some((h: string) => /reports\/missing\.txt/.test(h)))
    assert.ok(out.verifierHints.some((h: string) => /reports\/empty\.md/.test(h)))
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('[3.5.4] 静态 KV 前缀逐字节不变性：testTimeBoostTail 绝不污染共享前缀或 Node-0 锚点', () => {
  const plan: any = {
    planId: 'wp-kv-354',
    title: 'KV 前缀锁定验证',
    taskAnchor: { text: '修复模块并补齐测试', sha256: 'abc123def456' },
    taskUnderstanding: { originalRequest: '修复模块并补齐测试', deliverable: '补丁与测试', constraints: ['禁止破坏缓存'] },
    contradictions: { primary: { statement: '缓存与个性化矛盾' } },
    stages: [{
      id: 'S1',
      name: '实施',
      goal: '交付',
      rationale: '隔离变化',
      checkpoint: '通过',
      subtasks: [
        { id: 'T1', title: '子任务甲', department: 'engineering', role: '专家', objective: '修改甲', method: ['改甲'], inputs: [], outputs: ['a.ts'], acceptance: ['单测通过'], risk: '无', dependsOn: [] },
        { id: 'T2', title: '子任务乙', department: 'research', role: '专家', objective: '调研乙', method: ['查乙'], inputs: [], outputs: ['b.md'], acceptance: ['结论有据'], risk: '无', dependsOn: [] },
      ],
    }],
  }
  const t1 = plan.stages[0].subtasks[0]
  const t2 = plan.stages[0].subtasks[1]
  assert.equal(buildChildSystemAnchor(plan, t1), buildChildSystemAnchor(plan, t2))

  const p1 = buildChildPrompt({
    plan,
    subtask: t1,
    stage: plan.stages[0],
    dependencyResults: [],
    cwd: '/tmp/repo',
    testTimeBoostTail: '【RAT 读验交替微协议】自定义尾注 A',
  })
  const p2 = buildChildPrompt({
    plan,
    subtask: t2,
    stage: plan.stages[0],
    dependencyResults: [],
    cwd: '/tmp/repo',
    testTimeBoostTail: '',
  })
  const splitToken = '\n【你的子任务】'
  const prefix1 = p1.slice(0, p1.indexOf(splitToken))
  const prefix2 = p2.slice(0, p2.indexOf(splitToken))
  assert.ok(prefix1.length > 200)
  assert.equal(prefix1, prefix2, '【你的子任务】之前静态前缀必须跨子任务逐字节相同')
  assert.match(p1.slice(p1.indexOf(splitToken)), /【RAT 读验交替微协议】自定义尾注 A/)
})
