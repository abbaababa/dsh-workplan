/**
 * 规划器三阶智能自适应推理档位（light / moderate / heavy）与环境变量优先级单元测试：
 *  1) classifyPlanningComplexity / isComplexPlanningTask 三阶分类边界；
 *  2) balanced 模式下非 qwen（low / high / max）与 qwen（low / medium / xhigh）路由与封顶；
 *  3) DSH_WORKPLAN_PLANNER_REASONING_EFFORT 在 balanced / ultra-lean 下优先于自动封顶；
 *  4) DSH_WORKPLAN_PLANNER_USER_EFFORT=1 / DSH_WORKPLAN_ADAPTIVE_PLANNER_EFFORT=0 / full 模式（3.5.2 契约）；
 *  5) 未知模型名（model: ''）绝不裸发 'max'（[3.2.4][D5]）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  classifyPlanningComplexity,
  isComplexPlanningTask,
  runPlanner,
} from '../src/runtime.js'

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

function minimalValidPlanJson(): string {
  return JSON.stringify({
    version: 1,
    title: '三阶规划器校验测试计划',
    taskUnderstanding: {
      anchors: ['测试任务'],
      deliverable: '交付说明',
      successCriteria: ['按要求完成'],
      constraints: [],
      knownFacts: [],
      unknowns: [],
      assumptions: [],
    },
    contradictions: {
      primary: { statement: '范围与成本矛盾', evidence: ['测试输入'], whyPrimary: '需聚焦重点' },
      secondary: [],
      transformationConditions: [],
    },
    stages: [{
      id: 'S1',
      name: '执行阶段',
      goal: '完成测试交付',
      rationale: '单阶段最小合法结构',
      checkpoint: '验证输出完整',
      subtasks: [{
        id: 'T1',
        title: '完成主任务',
        department: 'engineering',
        departmentRationale: '工程实现',
        role: '资深架构师',
        objective: '按任务原文完成交付',
        method: ['读取上下文后执行最小完整交付'],
        inputs: ['任务原文'],
        outputs: ['交付产物'],
        dependsOn: [],
        qualityRequirements: ['必须核对事实与路径'],
        acceptance: ['输出完整且可复核'],
        risk: '无',
        reasoningEffort: 'low',
      }],
    }],
    risks: [],
    verification: [{ item: '交付复核', method: '核对证据', evidence: '日志' }],
    practiceLoop: { plan: '梳理', do: '执行', check: '复核', act: '收尾' },
  })
}

async function probePlannerEffort(params: {
  taskText: string
  model?: string
  userEffort?: string
  costProfile?: 'balanced' | 'ultra-lean' | 'full'
  env?: Record<string, string | undefined>
}) {
  const seenRequests: any[] = []
  const telemetry: any = {}
  const ctx: any = {
    llm: {
      stream(req: any) {
        seenRequests.push(req)
        const text = minimalValidPlanJson()
        return (async function* () {
          yield { type: 'text-delta', text }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    },
  }
  await withEnv({
    DSH_WORKPLAN_CONTEXT_GUARD: 'off',
    DSH_WORKPLAN_PLANNER_REASONING_EFFORT: undefined,
    DSH_WORKPLAN_PLANNER_USER_EFFORT: undefined,
    DSH_WORKPLAN_ADAPTIVE_PLANNER_EFFORT: undefined,
    ...(params.env ?? {}),
  }, async () => {
    await runPlanner(ctx, {
      taskText: params.taskText,
      cwd: '/tmp',
      sessionId: 'sess-3tier-probe',
      modelSelection: {
        provider: 'test-provider',
        model: params.model ?? 'deepseek-chat',
        ...(params.userEffort !== undefined ? { reasoningEffort: params.userEffort } : {}),
      },
      signal: new AbortController().signal,
      costProfile: params.costProfile ?? 'balanced',
      tripletPrompting: false,
      telemetry,
    })
  })
  assert.equal(seenRequests.length, 1, '合法最小计划应单轮通过')
  return {
    sentEffort: seenRequests[0].reasoningEffort as string | undefined,
    telemetry,
  }
}

const LIGHT_TASK = '把 README.md 的版本号改成 3.5.2'
const MODERATE_TASK = '帮我重构 src/auth.ts 的 token 刷新逻辑并补齐单元测试'
const HEAVY_TASK = '排查并重构整个全链路鉴权并发架构问题，严禁修改数据库表结构'

test('[3-tier] classifyPlanningComplexity 与 isComplexPlanningTask 三阶边界矩阵', () => {
  assert.equal(classifyPlanningComplexity(''), 'light')
  assert.equal(classifyPlanningComplexity(LIGHT_TASK), 'light')
  assert.equal(isComplexPlanningTask(LIGHT_TASK), false)

  assert.equal(classifyPlanningComplexity(MODERATE_TASK), 'moderate')
  assert.equal(classifyPlanningComplexity('重构鉴权模块架构 src/auth.ts'), 'moderate')
  assert.equal(classifyPlanningComplexity('调研一下 Redis 和 Memcached 在本项目缓存场景下的选型对比'), 'moderate')
  assert.equal(classifyPlanningComplexity('设计导出 CSV 功能，第一步加后端接口，第二步加前端按钮'), 'moderate')
  assert.equal(classifyPlanningComplexity('请做研究分析，禁止编造任何结论'), 'moderate')
  assert.equal(isComplexPlanningTask(MODERATE_TASK), true)

  assert.equal(classifyPlanningComplexity(HEAVY_TASK), 'heavy')
  assert.equal(
    classifyPlanningComplexity('请对整个认证与权限系统做全面架构审计、根因排查与多模块重构方案设计'),
    'heavy',
  )
  assert.equal(
    classifyPlanningComplexity('写一份 A 股 159667 ETF 的深度投资研报，分多阶段完成宏观、行业、估值与风险压力测试'),
    'heavy',
  )
  assert.equal(
    classifyPlanningComplexity('为新产品完成原型设计、UI 视觉布局规划，同时完成后端接口代码实现与单元测试，并进行调研分析、对比评估与安全合规审计。'),
    'heavy',
  )
  const longSingleHeavy = `${'请详细整理并重构整个模块接口与边界条件，补齐回归验证并给出完整方案说明。'.repeat(14)}此处需要重点关注全链路架构稳定性。`
  assert.ok(longSingleHeavy.length > 420)
  assert.equal(classifyPlanningComplexity(longSingleHeavy), 'heavy')
})

test('[3-tier] balanced 模式下非 qwen 模型（deepseek-chat）按轻/中/重三阶路由并尊重较低用户选档', async () => {
  const lightWithMax = await probePlannerEffort({ taskText: LIGHT_TASK, model: 'deepseek-chat', userEffort: 'max' })
  assert.equal(lightWithMax.sentEffort, 'low')
  assert.equal(lightWithMax.telemetry.planningComplexity, 'light')
  assert.equal(lightWithMax.telemetry.reasoningEffortSource, 'user-capped-low')

  const modWithMax = await probePlannerEffort({ taskText: MODERATE_TASK, model: 'deepseek-chat', userEffort: 'max' })
  assert.equal(modWithMax.sentEffort, 'high')
  assert.equal(modWithMax.telemetry.planningComplexity, 'moderate')
  assert.equal(modWithMax.telemetry.reasoningEffortSource, 'user-capped-high')

  const heavyWithMax = await probePlannerEffort({ taskText: HEAVY_TASK, model: 'deepseek-chat', userEffort: 'max' })
  assert.equal(heavyWithMax.sentEffort, 'max')
  assert.equal(heavyWithMax.telemetry.planningComplexity, 'heavy')
  assert.equal(heavyWithMax.telemetry.reasoningEffortSource, 'user')

  const heavyWithHigh = await probePlannerEffort({ taskText: HEAVY_TASK, model: 'deepseek-chat', userEffort: 'high' })
  assert.equal(heavyWithHigh.sentEffort, 'high', 'heavy 任务下用户显式选了更低档 high 时必须尊重用户上限')
  assert.equal(heavyWithHigh.telemetry.reasoningEffortSource, 'user')

  const heavyNoUser = await probePlannerEffort({ taskText: HEAVY_TASK, model: 'deepseek-chat' })
  assert.equal(heavyNoUser.sentEffort, 'max')
  assert.equal(heavyNoUser.telemetry.reasoningEffortSource, 'default-max')
})

test('[3-tier] balanced 模式下 qwen 模型（qwen3-max）按 low / medium / xhigh 三阶路由', async () => {
  const lightWithXhigh = await probePlannerEffort({ taskText: LIGHT_TASK, model: 'qwen3-max', userEffort: 'xhigh' })
  assert.equal(lightWithXhigh.sentEffort, 'low')
  assert.equal(lightWithXhigh.telemetry.reasoningEffortSource, 'user-capped-low')

  const modWithXhigh = await probePlannerEffort({ taskText: MODERATE_TASK, model: 'qwen3-max', userEffort: 'xhigh' })
  assert.equal(modWithXhigh.sentEffort, 'medium')
  assert.equal(modWithXhigh.telemetry.reasoningEffortSource, 'user-capped-medium')

  const heavyWithXhigh = await probePlannerEffort({ taskText: HEAVY_TASK, model: 'qwen3-max', userEffort: 'xhigh' })
  assert.equal(heavyWithXhigh.sentEffort, 'xhigh')
  assert.equal(heavyWithXhigh.telemetry.reasoningEffortSource, 'user')

  const heavyWithMax = await probePlannerEffort({ taskText: HEAVY_TASK, model: 'qwen3-max', userEffort: 'max' })
  assert.equal(heavyWithMax.sentEffort, 'xhigh')
  assert.equal(heavyWithMax.telemetry.reasoningEffortSource, 'user→qwen-rule:max→xhigh')

  const heavyWithMedium = await probePlannerEffort({ taskText: HEAVY_TASK, model: 'qwen3-max', userEffort: 'medium' })
  assert.equal(heavyWithMedium.sentEffort, 'medium', 'qwen heavy 下用户显式选 medium 时必须尊重用户上限')
  assert.equal(heavyWithMedium.telemetry.reasoningEffortSource, 'user')

  const heavyNoUser = await probePlannerEffort({ taskText: HEAVY_TASK, model: 'qwen3-max' })
  assert.equal(heavyNoUser.sentEffort, 'xhigh')
  assert.equal(heavyNoUser.telemetry.reasoningEffortSource, 'default-xhigh')
})

test('[3-tier] balanced 模式下 DSH_WORKPLAN_PLANNER_REASONING_EFFORT 优先于自动封顶', async () => {
  const modForcedMax = await probePlannerEffort({
    taskText: MODERATE_TASK,
    model: 'deepseek-chat',
    userEffort: 'max',
    env: { DSH_WORKPLAN_PLANNER_REASONING_EFFORT: 'max' },
  })
  assert.equal(modForcedMax.sentEffort, 'max')
  assert.equal(modForcedMax.telemetry.reasoningEffortSource, 'env')

  const heavyForcedLow = await probePlannerEffort({
    taskText: HEAVY_TASK,
    model: 'deepseek-chat',
    userEffort: 'max',
    env: { DSH_WORKPLAN_PLANNER_REASONING_EFFORT: 'low' },
  })
  assert.equal(heavyForcedLow.sentEffort, 'low')
  assert.equal(heavyForcedLow.telemetry.reasoningEffortSource, 'env')
})

test('[3-tier] 逃生阀、ultra-lean/full 模式隔离与未知模型兜底保护', async () => {
  const userEffortEscape = await probePlannerEffort({
    taskText: MODERATE_TASK,
    model: 'deepseek-chat',
    userEffort: 'max',
    env: { DSH_WORKPLAN_PLANNER_USER_EFFORT: '1' },
  })
  assert.equal(userEffortEscape.sentEffort, 'max')
  assert.equal(userEffortEscape.telemetry.reasoningEffortSource, 'user')

  const adaptiveOff = await probePlannerEffort({
    taskText: MODERATE_TASK,
    model: 'deepseek-chat',
    userEffort: 'max',
    env: { DSH_WORKPLAN_ADAPTIVE_PLANNER_EFFORT: '0' },
  })
  assert.equal(adaptiveOff.sentEffort, 'max')
  assert.equal(adaptiveOff.telemetry.reasoningEffortSource, 'user')

  const ultraLeanHeavy = await probePlannerEffort({
    taskText: HEAVY_TASK,
    model: 'deepseek-chat',
    userEffort: 'max',
    costProfile: 'ultra-lean',
  })
  assert.equal(ultraLeanHeavy.sentEffort, 'low')
  assert.equal(ultraLeanHeavy.telemetry.reasoningEffortSource, 'default-low')

  const ultraLeanEnvHigh = await probePlannerEffort({
    taskText: HEAVY_TASK,
    model: 'deepseek-chat',
    userEffort: 'max',
    costProfile: 'ultra-lean',
    env: { DSH_WORKPLAN_PLANNER_REASONING_EFFORT: 'high' },
  })
  assert.equal(ultraLeanEnvHigh.sentEffort, 'high')
  assert.equal(ultraLeanEnvHigh.telemetry.reasoningEffortSource, 'env')

  const fullLightUserBeatsEnv = await probePlannerEffort({
    taskText: LIGHT_TASK,
    model: 'deepseek-chat',
    userEffort: 'max',
    costProfile: 'full',
    env: { DSH_WORKPLAN_PLANNER_REASONING_EFFORT: 'low' },
  })
  assert.equal(fullLightUserBeatsEnv.sentEffort, 'max', 'full 模式必须保持 3.5.2 用户初始档优先于 env 的契约')
  assert.equal(fullLightUserBeatsEnv.telemetry.reasoningEffortSource, 'user')

  const unknownModelHeavy = await probePlannerEffort({
    taskText: HEAVY_TASK,
    model: '',
    costProfile: 'balanced',
  })
  assert.equal(unknownModelHeavy.sentEffort, undefined, '未知模型名严禁裸发 max，必须省略 reasoningEffort')
  assert.equal(unknownModelHeavy.telemetry.reasoningEffortSource, 'default-omit')
})
