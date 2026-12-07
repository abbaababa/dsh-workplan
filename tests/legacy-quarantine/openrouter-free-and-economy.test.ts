import test, { afterEach } from 'node:test'
import assert from 'node:assert/strict'

import {
  buildCompactFreePlannerSystemPrompt,
  clearLearnedModelQuirks,
  coerceOpenRouterFreeWireTypes,
  extractTopLevelPatchKeys,
  getLearnedModelQuirks,
  isFlagshipFreeModel,
  isOpenRouterFreeModel,
  isOpenRouterStreamObserverActive,
  mergeSystemIntoUserMessages,
  mergeTopLevelPlanPatch,
  observeOpenRouterFreeStream,
  paceOpenRouterFreeRequest,
  resetOpenRouterPacingState,
  resolveEffectiveSubtaskConcurrency,
  resolveOpenRouterFreeProfile,
  shouldUseNoToolsDirectMode,
  stripReasoningTags,
} from '../src/openrouter-free.js'
import {
  adjudicateResult,
  buildChildPrompt,
  DEPARTMENT_IDS,
  extractJsonWithMeta,
  normalizeEvidencePayload,
  normalizePlanRaw,
  parseEvidenceBlock,
  repairJsonStructure,
  rescueEvidenceFromFence,
  validatePlan,
} from '../src/plan.js'
import { classifyModelCapacityTier, shouldTriggerBestOfNPlanning } from '../src/test-time-boost.js'
import { compactDirectChildPromptEnabled } from '../src/caps.js'
import { workplanToolAdmitted } from '../src/host.js'

afterEach(() => {
  clearLearnedModelQuirks()
  resetOpenRouterPacingState()
  delete process.env.DSH_WORKPLAN_NO_TOOLS_MODE
  delete process.env.DSH_WORKPLAN_OPENROUTER_FREE_MIN_INTERVAL_MS
  delete process.env.DSH_WORKPLAN_COMPACT_CHILD_PROMPT
})

test('[OpenRouter-Free] 全量识别本机实配 12 个免费模型与非免费基准（不误伤旗舰、不错漏 Gemma-4 / LFM-1.7B）', () => {
  const freeModels = [
    'baidu/ernie-5.5-flash-preview:free',
    'google/gemma-4-26b-a4b-it:free',
    'google/gemma-4-31b-it:free',
    'liquid/lfm-3-1.7b:free',
    'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
    'nvidia/nemotron-3-ultra-550b-a55b:free',
    'nvidia/nemotron-3.5-lightning:free',
    'nvidia/nemotron-3.5-super-vl:free',
    'openrouter/free',
    'particle-ai/particle-1:free',
    'recursive/flint-v1.0:free',
  ]
  for (const model of freeModels) {
    assert.equal(isOpenRouterFreeModel('openrouter', model), true, `应识别为免费模型: ${model}`)
    assert.equal(resolveEffectiveSubtaskConcurrency('openrouter', model, 5), 1, `免费模型并发应自动串行: ${model}`)
  }

  // Gemma-4 必须识别为 system-role 敏感，自动合并 system -> user
  const gemma4 = resolveOpenRouterFreeProfile('openrouter', 'google/gemma-4-31b-it:free')
  assert.equal(gemma4.preferMergedSystem, true)
  assert.equal(gemma4.preferSingleTurnRepair, true)

  // LFM-3-1.7B 必须识别为轻量弱模型 & likelyNoTools
  const lfm = resolveOpenRouterFreeProfile('openrouter', 'liquid/lfm-3-1.7b:free')
  assert.equal(lfm.likelyNoTools, true)
  assert.equal(classifyModelCapacityTier('liquid/lfm-3-1.7b:free'), 'weak')

  // Nemotron-3-ultra-550b 与 super-vl 必须识别为旗舰免费大模型而非小参数弱模型
  assert.equal(isFlagshipFreeModel('nvidia/nemotron-3-ultra-550b-a55b:free'), true)
  assert.equal(isFlagshipFreeModel('nvidia/nemotron-3.5-super-vl:free'), true)
  assert.equal(classifyModelCapacityTier('nvidia/nemotron-3-ultra-550b-a55b:free'), 'standard')
  assert.equal(classifyModelCapacityTier('nvidia/nemotron-3.5-super-vl:free'), 'standard')

  // openrouter/free 盲盒路由视为弱候选
  const router = resolveOpenRouterFreeProfile('openrouter', 'openrouter/free')
  assert.equal(router.isFreeRouter, true)
  assert.equal(classifyModelCapacityTier('openrouter/free'), 'weak')

  // 非免费商业主力模型零侵入
  assert.equal(isOpenRouterFreeModel('deepseek', 'deepseek-chat'), false)
  assert.equal(resolveEffectiveSubtaskConcurrency('deepseek', 'deepseek-chat', 5), 5)
  assert.equal(resolveOpenRouterFreeProfile('deepseek', 'deepseek-chat').active, false)
})

test('[OpenRouter-Free] llm/stream 只读护航：严禁修改深度冻结 options + 自动学习 429 冷却与模型怪癖', async () => {
  process.env.DSH_WORKPLAN_OPENROUTER_FREE_MIN_INTERVAL_MS = '15'
  const handlers: Array<(options: any, next: () => AsyncIterable<any>) => AsyncIterable<any>> = []
  const fakeCtx = {
    on(event: string, fn: any) {
      assert.equal(event, 'llm/stream')
      handlers.push(fn)
      return () => {}
    },
  }
  const dispose = observeOpenRouterFreeStream(fakeCtx)
  assert.equal(isOpenRouterStreamObserverActive(), true)

  try {
    const handler = handlers[0]
    assert.ok(handler)

    // 1) 非免费模型同步直通 next()，零异步包装、零延迟
    const stdOptions = Object.freeze({
      provider: 'deepseek',
      model: 'deepseek-chat',
      messages: Object.freeze([{ role: 'user', content: 'hi' }]),
    })
    const directMarker = {
      async *[Symbol.asyncIterator]() {
        yield { type: 'text-delta', text: 'ok' }
      },
    }
    const passthrough = handler(stdOptions, () => directMarker)
    assert.equal(passthrough, directMarker, '非 OpenRouter 免费模型应直接同步返回 next() 流')

    // 2) 深度冻结的 OpenRouter 免费模型 options 绝不报错，且自动捕获 finish.error 学进缓存
    const freeOptions = Object.freeze({
      provider: 'openrouter',
      model: 'custom/new-free-model:free',
      messages: Object.freeze([{ role: 'system', content: 'sys' }]),
    })
    const outStream = handler(freeOptions, () => ({
      async *[Symbol.asyncIterator]() {
        yield {
          type: 'finish',
          reason: {
            kind: 'error',
            failure: { code: 'INVALID_REQUEST', message: 'Developer instruction is not enabled; No endpoints found that support tool use; retry after 1s' },
          },
        }
      },
    }))
    const chunks: any[] = []
    for await (const c of outStream) chunks.push(c)
    assert.equal(chunks.length, 1)

    const learned = getLearnedModelQuirks('openrouter', 'custom/new-free-model:free')
    assert.equal(learned?.noSystemRole, true)
    assert.equal(learned?.noToolCalling, true)
    assert.equal(shouldUseNoToolsDirectMode({ provider: 'openrouter', model: 'custom/new-free-model:free' }).enabled, true)

    // 验证 cooldown 确实被 recordOpenRouterCooldown 推后（下一次请求会等待）
    const waited = await paceOpenRouterFreeRequest(resolveOpenRouterFreeProfile('openrouter', 'custom/new-free-model:free'))
    assert.ok(waited > 0, `429/retry-after 后冷却等待应 > 0，实际=${waited}`)
  } finally {
    dispose()
    assert.equal(isOpenRouterStreamObserverActive(), false)
  }
})

test('[Evidence 真实崩溃修复] 平衡 JSON 提取 + 无损线格式归一，同时守住反空洞与证据门禁', () => {
  // 真实 12-02 线上崩溃形态：合法 JSON 后附带多余字符 / 多余 } / 前缀示例对象
  const withTrailingGarbage = [
    '思考完成，提交结果如下：',
    'WORKPLAN_EVIDENCE:START',
    '{"example": "ignored"}',
    '{"status":"completed","phases":{"planning":{"problemAnalysis":["全面梳理 parseEvidenceBlock 在遇到尾随字符、多余大括号或前缀片段时的崩溃原因及约束边界，定位到 JSON.parse 直接抛出 Unexpected non-whitespace character 的根因"],"resources":["src/plan.ts 解析源码、tests/fixtures 回归用例与 node:test 运行环境权限"],"tools":["read_file 读取源码与 grep 精确定位；node --test 跑真实测试验证修复效果"],"approach":["在 src/plan.ts 中新增字符串感知的平衡 JSON 提取函数 extractBalancedJsonObjects，逆序提取最后一个带 status 的完整对象，并增加无损线格式归一 normalizeEvidencePayload"],"approachBasis":["依据第一步定位出的尾随字符截断根因，使用字符串扫描跳过引号内部括号干扰，既解决报错又绝不放宽校验门禁"]},"preparation":{"prepared":["已确认 src/plan.ts 目标行号、相关调用链以及 node --test 运行环境均处于就绪状态"],"evidence":["已完成 read src/plan.ts 核对与编译参数检查"]},"execution":{"steps":"修改 parseEvidenceBlock 并运行 node --test 全部用例"},"verification":{"retrospective":{"noIssues":true}}},"acceptance":[{"id":"A1","passed":true,"output":"node --test pass=12, fail=0"}],"artifacts":["reports/out.md"],"departmentSummary":{"keyResults":"已修通解析器并验证 12/12 通过"}}}}',
    '以上全部工作已完成，请查收！',
    'WORKPLAN_EVIDENCE:END',
  ].join('\n')

  const parsed = parseEvidenceBlock(withTrailingGarbage)
  assert.equal(parsed.found, true)
  assert.equal(parsed.malformed, false, `不应因尾随文本或多余括号报 malformed: ${parsed.parseError}`)
  assert.equal(parsed.payload?.status, 'done')

  const verdict = adjudicateResult({
    output: withTrailingGarbage,
    expectedAcceptance: ['测试全部通过（给出退出码与通过数）'],
    rejectHollowEvidence: true,
  })
  assert.equal(verdict.status, 'done', `合法实证应判定 done，实际 error=${verdict.error}`)
  assert.equal(verdict.artifacts[0]?.kind, 'file')
  assert.equal(verdict.artifacts[0]?.ref, 'reports/out.md')

  // 无 MARKER 仅 Markdown fenced + 前缀噪点 JSON 也能精准提取最后一个带 status 的真实回执
  const bareRescued = rescueEvidenceFromFence('调试碎片：{"tmp":1}\n\n```json\n{"status":"done","acceptance":[{"criterion":"A1","result":"pass","evidence":"exit 0 (5/5)"}],"phases":{"execution":{"steps":["s"],"deviations":[]},"verification":{"retrospective":{"noIssues":true}}}}\n```\n完毕')
  assert.equal(bareRescued?.status, 'done')

  // 红线：无证据的 passed:true 绝不放行！空洞证据 "ok" 也必须继续拦住！
  const emptyEvidencePayload = normalizeEvidencePayload({
    status: 'completed',
    phases: {
      planning: {
        problemAnalysis: ['全面梳理问题与约束边界并确认目标与验收标准、现状、未知项及核心主要矛盾'],
        resources: ['目标文件与本地测试运行环境及验证工具链就绪'],
        tools: ['node 测试运行器与源码检索工具用于定位与核验'],
        approach: ['基于定位结果执行最小精准改动并运行真实测试核验，确保不引入任何回归'],
        approachBasis: ['依据问题定位与代码现状设计确定性修改与验证方案'],
      },
      preparation: { prepared: ['已完成文件检查与本地编译环境核验确认就绪'], evidence: ['已完成本地只读核查与编译准备'] },
      execution: { steps: ['step'], deviations: [] },
      verification: { retrospective: { noIssues: true } },
    },
    acceptance: [{ id: 'A1', passed: true, evidence: '' }],
    departmentSummary: { keyResults: ['done'] },
  })
  const rejectedEmpty = adjudicateResult({
    output: `WORKPLAN_EVIDENCE:START\n${JSON.stringify(emptyEvidencePayload)}\nWORKPLAN_EVIDENCE:END`,
    expectedAcceptance: ['运行测试'],
    rejectHollowEvidence: true,
  })
  assert.equal(rejectedEmpty.status, 'blocked', 'passed:true 但 evidence 为空绝不可通过')
})

test('[Complex Quality] 复杂任务 × 输出窗自适应规划提示词 + 重复杂 Best-of-2 门禁', () => {
  const lightPrompt = buildCompactFreePlannerSystemPrompt(DEPARTMENT_IDS, {
    complexity: 'light',
    maxOutputTokens: 65536,
  })
  assert.match(lightPrompt, /1 个阶段.*1-2 个原子子任务/)

  const heavyFlagshipPrompt = buildCompactFreePlannerSystemPrompt(DEPARTMENT_IDS, {
    complexity: 'heavy',
    maxOutputTokens: 65536,
    isFlagshipFree: true,
  })
  assert.match(heavyFlagshipPrompt, /2-4 个阶段.*3-6 个职责单一的原子子任务/)
  assert.match(heavyFlagshipPrompt, /末阶段必须含独立核验\/汇总子任务/)

  const heavyTinyRouterPrompt = buildCompactFreePlannerSystemPrompt(DEPARTMENT_IDS, {
    complexity: 'heavy',
    maxOutputTokens: 4096,
    isFreeRouter: true,
  })
  assert.match(heavyTinyRouterPrompt, /2-3 个阶段.*2-4 个高密度原子子任务/)
  assert.match(heavyTinyRouterPrompt, /<=60 字/)

  const weakScore = {
    score: 42,
    breakdown: { acceptanceVerifiability: 8, artifactMethodConcreteness: 8, causalCleanliness: 12, anchorAlignment: 8, capacityAtomicity: 6 },
    weaknesses: ['缺少具体核验口径'],
    hollowCriteria: [],
  }
  assert.equal(
    shouldTriggerBestOfNPlanning({ score: weakScore, capacityTier: 'weak', openRouterFree: true, planningComplexity: 'light' }),
    false,
    '免费模型简单任务不浪费 Best-of-2 配额',
  )
  assert.equal(
    shouldTriggerBestOfNPlanning({ score: weakScore, capacityTier: 'weak', openRouterFree: true, planningComplexity: 'heavy' }),
    true,
    '免费模型重复杂任务低分(<50)应触发 1 次 KV 精修保底质量',
  )
})

test('[Extreme Token Economy] compactDirectChildPrompt 开启后体积锐减 >=45% 且跨兄弟 KV 前缀 100% 字节一致', () => {
  assert.equal(compactDirectChildPromptEnabled('balanced'), true)
  assert.equal(compactDirectChildPromptEnabled('ultra-lean'), true)
  assert.equal(compactDirectChildPromptEnabled('full'), false)

  const plan = {
    planId: 'wp-eco-1',
    taskAnchor: { text: '修复 src/foo.ts 的空指针并运行网页测试', sha256: 'abc1234567890def' },
    taskUnderstanding: {
      originalRequest: '修复 src/foo.ts 的空指针并运行网页测试',
      deliverable: '修复补丁与网页测试报告',
      anchors: ['src/foo.ts'],
      constraints: ['严禁删除任何现有测试文件', '只修改必要文件'],
      successCriteria: ['node --test 全绿', '网页界面实测无报错'],
      knownFacts: [],
      unknowns: [],
      assumptions: [],
    },
    contradictions: { primary: { statement: '高质与极省 token 并存' } },
    verification: [{ item: '全量单测与真实浏览器核验', method: '运行 node --test 并真实打开页面检查', evidence: '退出码 0 与真实截图' }],
    stages: [{
      id: 'S1',
      name: '修复与验证',
      goal: '修好空指针并完成网页端到端验证',
      rationale: '原子化推进',
      checkpoint: '全部测试绿灯',
      subtasks: [
        {
          id: 'T1',
          title: '修复 src/foo.ts 空指针',
          department: 'engineering',
          role: 'expert',
          objective: '修复 src/foo.ts 空指针边界并验证',
          method: ['读取 src/foo.ts', '修补边界判断'],
          inputs: ['src/foo.ts'],
          outputs: ['src/foo.ts'],
          acceptance: ['tsc 零报错', '单元测试全绿'],
          qualityRequirements: ['严禁破坏既有导出签名'],
          risk: '回归边界异常',
          dependsOn: [],
        },
        {
          id: 'T2',
          title: '验证网页 frontend.html 渲染',
          department: 'qa',
          role: 'expert',
          objective: '验证网页 frontend.html 渲染与 Console 无报错',
          method: ['打开真实浏览器验证 frontend.html'],
          inputs: ['src/foo.ts'],
          outputs: ['reports/ui-check.md'],
          acceptance: ['页面渲染正常', 'Console 无报错'],
          qualityRequirements: ['严禁拿 curl 冒充真实浏览器验收'],
          risk: 'UI 白屏',
          dependsOn: ['T1'],
        },
      ],
    }],
  }

  const common = {
    plan,
    stage: plan.stages[0],
    dependencyResults: [],
    cwd: '/tmp/repo',
    conversationContext: '用户刚刚确认直接修。\n'.repeat(80),
    skipTimeNotice: true,
    directMode: true,
    compactBackground: true,
    phaseZeroContinuation: '【开工登记证据已在规划阶段由平台预登记】',
  }

  const fullPrompt = buildChildPrompt({ ...common, subtask: plan.stages[0].subtasks[0], llmRulesBrief: '部门负责人强制流程：先梳理再用 delegate 分配。' })
  const compactT1 = buildChildPrompt({ ...common, subtask: plan.stages[0].subtasks[0], compactDirectPrompt: true })
  const compactT2 = buildChildPrompt({ ...common, subtask: plan.stages[0].subtasks[1], compactDirectPrompt: true })

  const savingsRatio = 1 - compactT1.length / fullPrompt.length
  assert.ok(savingsRatio >= 0.45, `紧凑直执提示词应至少缩减 45%，实际缩减 ${(savingsRatio * 100).toFixed(1)}% (full=${fullPrompt.length}, compact=${compactT1.length})`)

  const prefixT1 = compactT1.slice(0, compactT1.indexOf('\n【你的子任务】'))
  const prefixT2 = compactT2.slice(0, compactT2.indexOf('\n【你的子任务】'))
  assert.ok(prefixT1.length > 200)
  assert.equal(prefixT1, prefixT2, '跨兄弟子任务的静态前缀必须 100% 逐字节一致，保证供应商 KV 前缀缓存全命中')

  // 关键防偏离/Web/Phase-0 契约一个不丢
  assert.match(compactT1, /【直执单会话模式】/)
  assert.match(compactT1, /phase-0 已登记 phases\.planning \/ phases\.preparation/)
  assert.match(compactT1, /严禁删除任何现有测试文件/)
  assert.match(compactT2, /【Web\/UI 真实浏览器验收硬要求】/)
})

test('[Plan Repair & Wire Coercion] 多余闭合 } / 包裹壳 / 字符串数字 / 顶层增量补丁 / Gemma system 折叠 / 免工具策略', () => {
  const dirtyText = `<think>先推理一下...</think>\n\`\`\`json\n{"plan":{"version":"1","title":"测试","taskUnderstanding":{"anchors":["A"],"deliverable":"D","successCriteria":["S"]},"contradictions":{"primary":{"statement":"P","evidence":["E"],"whyPrimary":"W"}},"stages":[{"id":"S1","name":"阶段","goal":"目标","rationale":"原因","checkpoint":"点","subtasks":[{"id":"T1","title":"任务","department":"投研分析","departmentRationale":"匹配","role":"expert","objective":"做完","method":"步骤1","inputs":null,"outputs":"reports/a.md","dependsOn":null,"qualityRequirements":["高质量"],"acceptance":"通过","risk":"无","estimateMinutes":"10","reasoningEffort":"normal"}]}]},"risks":[{"risk":"R","likelihood":"高","impact":"I","mitigation":"M","trigger":"T"}],"verification":[{"item":"V","method":"VM","evidence":"VE"}],"practiceLoop":{"plan":["p1","p2"],"do":"d","check":"c","act":"a"}}}\n\`\`\``
  const cleaned = stripReasoningTags(dirtyText)
  assert.doesNotMatch(cleaned, /<think>/)
  const extracted = extractJsonWithMeta(dirtyText)
  const unwrapped = normalizePlanRaw(extracted.value).raw
  const coerced = coerceOpenRouterFreeWireTypes(unwrapped, { departmentIds: DEPARTMENT_IDS }).raw
  const res = validatePlan(coerced)
  assert.equal(res.ok, true, `经过结构提升与无损线类型归一应通过校验: ${JSON.stringify((res as any).errors)}`)
  assert.ok(res.plan)
  assert.equal(res.plan.stages[0].subtasks[0].department, 'finance')
  assert.equal(res.plan.stages[0].subtasks[0].estimateMinutes, 10)
  assert.equal(res.plan.stages[0].subtasks[0].reasoningEffort, 'low')

  // 多余闭合 root '}' 后接 top-level key
  const brokenRootBrace = '{"version":1,"stages":[{"id":"S1"}]},"risks":[]}'
  const fixedBrace = repairJsonStructure(brokenRootBrace)
  assert.equal(JSON.parse(fixedBrace).risks.length, 0)

  // 顶层增量补丁提取与合并
  const keys = extractTopLevelPatchKeys(['risks: 缺失', 'practiceLoop.act: 不能为空'])
  assert.deepEqual(keys.sort(), ['practiceLoop', 'risks'])
  const merged = mergeTopLevelPlanPatch(
    { version: 1, stages: [{ id: 'S1' }] },
    { risks: [{ risk: 'r', likelihood: 'low', impact: 'i', mitigation: 'm', trigger: 't' }], practiceLoop: { plan: 'p', do: 'd', check: 'c', act: 'a' } },
    keys,
  )
  assert.equal(merged.appliedKeys.length, 2)
  assert.equal(merged.merged.stages.length, 1)

  // Gemma system 折叠
  const folded = mergeSystemIntoUserMessages([
    { role: 'system', content: [{ type: 'text', text: 'SYS' }] },
    { role: 'user', content: [{ type: 'text', text: 'USR' }] },
  ])
  assert.equal(folded.length, 1)
  assert.equal(folded[0].role, 'user')
  assert.match(folded[0].content[0].text, /SYS/)
  assert.match(folded[0].content[0].text, /USR/)

  // 免工具模式下全量隐藏 dsh_workplan_* 工具
  process.env.DSH_WORKPLAN_NO_TOOLS_MODE = '1'
  assert.equal(workplanToolAdmitted('dsh_workplan_dispatch', { header: { depth: 0 } }), false)
})
