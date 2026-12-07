/**
 * [3.5.0] Causal Order / Triplet Prompting + MACoT（多智能体协作合成思维链）全链路验证测试：
 *  1. canonicalizePlanCausalOrder：同阶段/跨阶段无环倒置自动按因果拓扑序归位、顺带剪枝间接捷径、不损坏真环拒因；
 *  2. analyzeCausalOrderTriplets：准确计算 causalOrder/causalRank、三元组间接冗余、隐含断链、相互歧义冲突与熵分；
 *  3. extractMacotCapsule + synthesizeMacotUpstreamChain：结构化产物压缩成 ≤240 字 MACoT 胶囊、Triplet 冗余压成 1 行指针且保留直连独有产物、纯文本旧夹具向后兼容；
 *  4. synthesizeMacotDeliveryChain + buildResultMessage：按因果序抽取 departmentSummary.keyResults/steps/artifacts 并保留【各部门交付摘要】；
 *  5. autoWireTripletCausalGaps + dependencyAuditWarnings：隐含文件路径断链自动补线防竞态；
 *  6. calibrateMacotEfforts：共同根因低档守护 + 机械尾叶与 MACoT 护航叶精准降 1 档，严守模型家族允许集；
 *  7. orderReadySubtasksByCausalOrder：下游解锁瓶颈优先，纯并行平铺（edgeCount===0）严格保持原序；
 *  8. renderMacotExecutionGuidance + KV 缓存不变性：单任务零开销、动态尾限反思、Node-0 与静态前缀 100% 字节一致；
 *  9. runPlanner 预校验归位：倒置草稿第 1 轮直接通过（calls===1，0 次重生成重试）；
 * 10. runPlanner 单轮 KV 缓存 Triplet 微补丁：低熵 1 次调用、高熵支持 {"ok":true} 与极小补丁 JSON、失败严格 fail-open、ultra-lean 不增发；
 * 11. buildExpertContextPacket 第三层同步享 MACoT 胶囊 + Triplet 剪枝 + 因果序；
 * 12. dsh_workplan_status 暴露 causalMacot 审计与单行摘要，源码无 DAG-Think-Twice 残留。
 */
import assert from 'node:assert/strict'
import { execSync } from 'node:child_process'
import test from 'node:test'

import { causalMacotEnabled, tripletPromptingEnabled } from '../src/caps.js'
import { buildExpertContextPacket } from '../src/context-packets.js'
import {
  analyzeCausalOrderTriplets,
  applyTripletPatch,
  autoWireTripletCausalGaps,
  buildTripletDisambiguationPrompt,
  calibrateMacotEfforts,
  canonicalizePlanCausalOrder,
  compactCausalMacotAudit,
  extractMacotCapsule,
  isTripletPromptApproved,
  orderReadySubtasksByCausalOrder,
  parseTripletPatch,
  renderCausalMacotSummary,
  renderMacotExecutionGuidance,
  synthesizeMacotDeliveryChain,
  synthesizeMacotUpstreamChain,
} from '../src/causal-order-macot.js'
import { buildChildPrompt, buildResultMessage, dependencyAuditWarnings, validatePlan } from '../src/plan.js'
import { buildChildSystemAnchor, createWorkplanRuntime, runPlanner } from '../src/runtime.js'

function makeSubtask(id: string, overrides: Record<string, any> = {}): any {
  return {
    id,
    title: `${id} 子任务`,
    department: 'engineering',
    departmentRationale: '工程研发职责匹配',
    role: '资深工程师·全球顶尖水准',
    objective: `完成 ${id} 的实现工作`,
    method: ['读取输入', '实施并校验'],
    inputs: ['需求描述'],
    outputs: [`reports/${id.toLowerCase()}.md`],
    dependsOn: [],
    qualityRequirements: ['必须附真实输出证据'],
    acceptance: [`A1 ${id} 结果可复核`],
    risk: '范围偏差',
    estimateMinutes: 10,
    reasoningEffort: 'high',
    ...overrides,
  }
}

function makeDiamondPlan(overrides: Record<string, any> = {}): any {
  return {
    version: 1,
    planId: 'wp-macot-350',
    title: '因果序与MACoT协作测试计划',
    costProfile: 'balanced',
    taskAnchor: { text: '完成全链路分析并严格核对一致性，禁止编造数据。', sha256: 'd'.repeat(64) },
    taskUnderstanding: {
      originalRequest: '完成全链路分析并严格核对一致性，禁止编造数据。',
      deliverable: 'reports/final.md',
      successCriteria: ['跨支线一致性核对通过'],
      constraints: ['禁止编造数据'],
      knownFacts: [],
      unknowns: [],
      assumptions: [],
    },
    contradictions: {
      primary: { statement: '成本与因果准确性', evidence: ['多支线汇聚'], whyPrimary: '决策核心' },
      secondary: [],
      transformationConditions: [],
    },
    stages: [
      {
        id: 'S1',
        name: '阶段1',
        goal: '根因与支线',
        rationale: '按因果序展开',
        checkpoint: '基线产物齐备',
        subtasks: [
          makeSubtask('T1', {
            title: '冻结核心 Schema 与基线',
            outputs: ['reports/base.json'],
            dependsOn: [],
            estimateMinutes: 20,
            reasoningEffort: 'high',
          }),
          makeSubtask('T2', {
            title: '采集链路 A 并消化基线',
            inputs: ['reports/base.json'],
            outputs: ['reports/branch-a.json'],
            dependsOn: ['T1'],
            estimateMinutes: 15,
          }),
          makeSubtask('T3', {
            title: '采集链路 B 并消化基线',
            inputs: ['reports/base.json'],
            outputs: ['reports/branch-b.json'],
            dependsOn: ['T1'],
            estimateMinutes: 15,
          }),
        ],
      },
      {
        id: 'S2',
        name: '阶段2',
        goal: '汇合与交付',
        rationale: '整合多支线结论',
        checkpoint: '一致性核对通过',
        subtasks: [
          makeSubtask('T4', {
            title: '汇合整合与一致核对',
            department: 'writing',
            inputs: ['reports/branch-a.json', 'reports/branch-b.json'],
            outputs: ['reports/final.md'],
            dependsOn: ['T1', 'T2', 'T3'], // T1 已被 T2/T3 中介传导
            method: ['交叉核对 branch-a 与 branch-b 口径一致性'],
            acceptance: ['A1 一致性交叉核对无矛盾'],
            estimateMinutes: 10,
          }),
        ],
      },
    ],
    risks: [{ risk: '口径矛盾', likelihood: 'medium', impact: '高', mitigation: '交叉核对', trigger: '字段缺失' }],
    verification: [{ item: '一致核对', method: '脚本校核', evidence: '核对日志' }],
    practiceLoop: { plan: '拆解', do: '执行', check: '检查', act: '修正' },
    ...overrides,
  }
}

test('[3.5.0] canonicalizePlanCausalOrder 自动按 Kahn 因果序归位倒置计划，真环原样交给 validatePlan 拦截', () => {
  const invertedPlan = makeDiamondPlan()
  // 故意把 S1 里子任务倒置成 [T3, T2, T1]，并让 S2 先出现或混合倒置，同时保留无环性
  invertedPlan.stages[0].subtasks = [
    invertedPlan.stages[0].subtasks[2], // T3 (depends T1)
    invertedPlan.stages[0].subtasks[1], // T2 (depends T1)
    invertedPlan.stages[0].subtasks[0], // T1 (root)
  ]
  const rawCheckBefore = validatePlan(invertedPlan)
  assert.equal(rawCheckBefore.ok, false, '未归位前 validatePlan 会因先后倒置拒绝')

  const canonical = canonicalizePlanCausalOrder(invertedPlan)
  assert.equal(canonical.reordered, true)
  assert.equal(canonical.prunedShortcuts, 1, '冗余边 T1->T4 同时在预处理中被 Triplet 剪枝')
  const checkAfter = validatePlan(canonical.raw)
  assert.equal(checkAfter.ok, true, `因果序归位后必须一次通过校验：${JSON.stringify(checkAfter.errors)}`)
  assert.equal(canonical.raw.stages[0].subtasks[0].id, 'T1')
  assert.equal(canonical.raw.stages[1].subtasks[0].dependsOn.includes('T1'), false)

  // 真环绝不静默掩盖，原样留给 validatePlan 拒绝
  const cyclic = makeDiamondPlan()
  cyclic.stages[0].subtasks[0].dependsOn = ['T2']
  const cyclicRes = canonicalizePlanCausalOrder(cyclic)
  assert.equal(cyclicRes.reordered, false)
  assert.equal(validatePlan(cyclicRes.raw).ok, false)
})

test('[3.5.0] analyzeCausalOrderTriplets 识别因果序、互引歧义三元组、断链与熵分', () => {
  assert.equal(analyzeCausalOrderTriplets(null).nodeCount, 0)

  const plan = makeDiamondPlan()
  const a = analyzeCausalOrderTriplets(plan)
  assert.equal(a.nodeCount, 4)
  assert.deepEqual(a.causalOrder, ['T1', 'T2', 'T3', 'T4'])
  assert.equal(a.nodes.T1.causalRank, 1)
  assert.equal(a.nodes.T4.causalRank, 4)
  assert.deepEqual(a.fanoutRoots, ['T1'])
  assert.deepEqual(a.mediators, ['T2', 'T3'])
  assert.deepEqual(a.convergences, ['T4'])
  assert.equal(a.indirectShortcuts.length, 1)
  assert.equal(a.indirectShortcuts[0].preservedDirectArtifact, false)

  // 同文件输出写碰撞触发 AMBIGUOUS_MUTUAL_TRIPLET (weight=40 -> needsTripletPrompt=true)
  const colliding = makeDiamondPlan()
  colliding.stages[0].subtasks[2].outputs = ['reports/branch-a.json']
  const ac = analyzeCausalOrderTriplets(colliding)
  assert.ok(ac.issues.some((i) => i.code === 'AMBIGUOUS_MUTUAL_TRIPLET'))
  assert.equal(ac.needsTripletPrompt, true)
})

test('[3.5.0] extractMacotCapsule + synthesizeMacotUpstreamChain 合成 ≤240 字 MACoT 胶囊且保护独有直连产物', () => {
  const plan = makeDiamondPlan()
  const longText = '详尽原始日志描述。'.repeat(120)
  const statuses = [
    {
      subtaskId: 'T1',
      title: '冻结核心 Schema 与基线',
      status: 'done',
      summary: longText,
      artifacts: [{ ref: 'reports/base.json', exists: true }],
      departmentSummary: { keyResults: ['已完成 Schema v2 冻结'] },
    },
    {
      subtaskId: 'T2',
      title: '采集链路 A',
      status: 'done',
      summary: longText,
      artifacts: [{ ref: 'reports/branch-a.json', exists: true }],
      phases: {
        execution: { steps: ['校验 API 返回字段', '导出标准 JSON'], deviations: [] },
        verification: { retrospective: { noIssues: false, prevention: ['必须核对时区为 UTC+8'] } },
      },
      acceptance: [{ criterion: 'A1', result: 'pass', evidence: '通过 12 条字段断言' }],
      departmentSummary: { keyResults: ['A 支线 100% 收齐'], keyInfo: ['样本量 1280 条'] },
    },
    {
      subtaskId: 'T3',
      title: '采集链路 B',
      status: 'done',
      summary: '普通旧摘要文本',
      artifacts: [{ ref: 'reports/branch-b.json', exists: true }],
    },
  ]

  const capsuleT2 = extractMacotCapsule(statuses[1])
  assert.ok(capsuleT2 && capsuleT2.text.length <= 240)
  assert.match(capsuleT2!.text, /结论:A 支线 100% 收齐/)
  assert.match(capsuleT2!.text, /链:校验 API 返回字段→导出标准 JSON/)
  assert.match(capsuleT2!.text, /证:样本量 1280 条/)
  assert.match(capsuleT2!.text, /防坑:必须核对时区为 UTC\+8/)

  // 纯文本无结构化字段时返回 null
  assert.equal(extractMacotCapsule(statuses[2]), null)

  // 反序传入 dependencyResults，验证按因果序重排 + T1 被剪枝 + T2 被合成 [MACoT] 胶囊 + T3 纯文本原样保活
  const depsInput = [
    { id: 'T3', title: '链路 B', status: 'done', summary: '普通旧摘要文本', artifacts: ['reports/branch-b.json'] },
    { id: 'T2', title: '链路 A', status: 'done', summary: longText, artifacts: ['reports/branch-a.json'] },
    { id: 'T1', title: '基线', status: 'done', summary: longText, artifacts: ['reports/base.json'] },
  ]
  const synth = synthesizeMacotUpstreamChain(plan, 'T4', depsInput, statuses)
  assert.deepEqual(synth.results.map((r) => r.id), ['T1', 'T2', 'T3'], '必须按因果序 T1≺T2≺T3 排列')
  assert.deepEqual(synth.prunedIds, ['T1'])
  assert.deepEqual(synth.capsuleIds, ['T2'])
  assert.match(synth.results[0].summary, /Triplet 传递剪枝省 token/)
  assert.equal(synth.results[0].artifacts.length, 0)
  assert.match(synth.results[1].summary, /^\[MACoT\] /)
  assert.ok(synth.results[1].summary.length < 260, 'MACoT 胶囊长度必须远小于 800 字')
  assert.equal(synth.results[2].summary, '普通旧摘要文本')

  // buildChildPrompt 与 buildExpertContextPacket 同步生效
  const childPrompt = buildChildPrompt({
    plan,
    subtask: plan.stages[1].subtasks[0],
    stage: plan.stages[1],
    dependencyResults: depsInput,
    statuses,
    cwd: '/tmp',
  })
  assert.ok(!childPrompt.includes(longText))
  assert.match(childPrompt, /\[MACoT\] 结论:A 支线 100% 收齐/)

  const expertPacket = buildExpertContextPacket({ plan, statuses, subtaskId: 'T4', member: '专家乙', stage: 'execution' })
  assert.match(expertPacket, /Triplet 省 token/)
  assert.match(expertPacket, /\[MACoT\]/)
  assert.match(expertPacket, /Causal-Order\/MACoT｜多支线汇合/)

  // T4 显式直连 T1 独有未介导产物时绝不剪枝
  const directPlan = makeDiamondPlan()
  directPlan.stages[0].subtasks[0].outputs = ['reports/base.json', 'reports/raw-unique.csv']
  directPlan.stages[1].subtasks[0].inputs.push('reports/raw-unique.csv')
  const directSynth = synthesizeMacotUpstreamChain(directPlan, 'T4', depsInput, statuses)
  assert.deepEqual(directSynth.prunedIds, [])
  assert.ok(directSynth.capsuleIds.includes('T1'))
})

test('[3.5.0] synthesizeMacotDeliveryChain 与 buildResultMessage 按因果序渲染交付摘要', () => {
  const plan = makeDiamondPlan()
  const statuses = [
    {
      subtaskId: 'T4',
      title: '汇合交付',
      status: 'done',
      verification: 'structured',
      acceptance: [{ criterion: 'A1', result: 'pass', evidence: 'ok' }],
      departmentSummary: { keyResults: ['全链路终稿定稿'] },
      artifacts: [{ kind: 'file', ref: 'reports/final.md', exists: true }],
    },
    {
      subtaskId: 'T1',
      title: '基线冻结',
      status: 'done',
      verification: 'structured',
      acceptance: [{ criterion: 'A1', result: 'pass', evidence: 'ok' }],
      departmentSummary: { keyResults: ['Schema 基线冻结'] },
      phases: { execution: { steps: ['校验字段表'], deviations: [] } },
      artifacts: [{ kind: 'file', ref: 'reports/base.json', exists: true }],
    },
  ]
  const lines = synthesizeMacotDeliveryChain(plan, statuses)
  assert.equal(lines.length, 2)
  assert.ok(lines[0].startsWith('- T1 '), 'T1 因果序靠前必须排在 T4 前面')
  assert.match(lines[0], /结论：Schema 基线冻结/)
  assert.match(lines[1], /结论：全链路终稿定稿/)

  const msg = buildResultMessage({
    planId: 'wp-macot-350',
    plan,
    phase: 'done',
    stats: { total: 2, done: 2, blocked: 0, pending: 0, running: 0 },
    statuses,
  })
  assert.match(msg.content[0].text, /【各部门交付摘要】/)
  assert.match(msg.content[0].text, /Schema 基线冻结/)
})

test('[3.5.0] autoWireTripletCausalGaps 与 dependencyAuditWarnings 探测并补齐隐含文件路径依赖', () => {
  const plan = makeDiamondPlan()
  plan.stages[1].subtasks[0].dependsOn = ['T1', 'T2'] // 漏连 T3
  const warnings = dependencyAuditWarnings(plan)
  assert.ok(warnings.some((w) => w.includes('T3→T4') && w.includes('reports/branch-b.json')))

  const wired = autoWireTripletCausalGaps(plan)
  assert.equal(wired.wired.length, 1)
  assert.ok(plan.stages[1].subtasks[0].dependsOn.includes('T3'))
  assert.equal(analyzeCausalOrderTriplets(plan).implicitGaps.length, 0)
})

test('[3.5.0] calibrateMacotEfforts 守护低档源头并让机械尾叶与 MACoT 护航下游精准省思考链', () => {
  const plan = makeDiamondPlan()
  plan.stages[0].subtasks[0].reasoningEffort = 'low' // 源头 T1 被配低档
  plan.stages[0].subtasks[1].reasoningEffort = 'xhigh' // T2 为带 method 的非硬攻坚下游，有 T1 MACoT 护航（非叶，不动）
  // T4 无下游且有上游 T2/T3 MACoT 护航，非硬工程攻坚却被配成 max -> 降 1 档
  plan.stages[1].subtasks[0].reasoningEffort = 'max'

  const qwenPlan = JSON.parse(JSON.stringify(plan))
  const qwenCal = calibrateMacotEfforts(qwenPlan, { allowedEfforts: ['low', 'medium', 'xhigh'], costProfile: 'balanced' })
  assert.ok(qwenCal.some((c) => c.subtaskId === 'T1' && c.to === 'medium' && c.direction === 'guard-root'))
  assert.ok(qwenCal.some((c) => c.subtaskId === 'T4' && c.to === 'xhigh' && c.direction === 'macot-downshift-scaffolded'))

  const nonQwenPlan = JSON.parse(JSON.stringify(plan))
  const nonQwenCal = calibrateMacotEfforts(nonQwenPlan, { allowedEfforts: ['low', 'high', 'max'], costProfile: 'balanced' })
  assert.equal(nonQwenPlan.stages[0].subtasks[0].reasoningEffort, 'high')
  assert.equal(nonQwenPlan.stages[1].subtasks[0].reasoningEffort, 'high')
  assert.equal(nonQwenCal.length, 2)

  // 硬核重构/排查尾叶绝不误降档
  const hardLeafPlan = makeDiamondPlan()
  hardLeafPlan.stages[1].subtasks[0].title = '跨系统根因排查与并发架构重构'
  hardLeafPlan.stages[1].subtasks[0].objective = '解决并发安全架构冲突'
  hardLeafPlan.stages[1].subtasks[0].reasoningEffort = 'max'
  const hardCal = calibrateMacotEfforts(hardLeafPlan, { allowedEfforts: ['low', 'high', 'max'], costProfile: 'balanced' })
  assert.equal(hardCal.some((c) => c.subtaskId === 'T4'), false, '核心工程攻坚叶节点不得降档')
})

test('[3.5.0] orderReadySubtasksByCausalOrder 瓶颈优先，纯平铺并行保持声明原序', () => {
  const plan = makeDiamondPlan()
  const t0 = makeSubtask('T0', { title: '孤立小动作', estimateMinutes: 1, reasoningEffort: 'low' })
  plan.stages[0].subtasks.unshift(t0)

  const ordered = orderReadySubtasksByCausalOrder(plan, [t0, plan.stages[0].subtasks[1]])
  assert.equal(ordered[0].id, 'T1', '解锁后续 3 个节点的瓶颈 T1 必须优先于孤立节点 T0')

  // 无因果边的平铺任务（即便 effort 从 low 到 max 混合），严格保持原序
  const flat = {
    stages: [{
      id: 'S1',
      subtasks: [
        makeSubtask('A', { reasoningEffort: 'low' }),
        makeSubtask('B', { reasoningEffort: 'max' }),
        makeSubtask('C', { reasoningEffort: 'medium' }),
      ],
    }],
  }
  const flatOrdered = orderReadySubtasksByCausalOrder(flat, flat.stages[0].subtasks)
  assert.deepEqual(flatOrdered.map((s) => s.id), ['A', 'B', 'C'])
})

test('[3.5.0] MACoT 适度反思动尾指令仅落动态尾部，Node-0 与静态前缀 100% 字节一致', () => {
  const plan = makeDiamondPlan()
  assert.equal(buildChildSystemAnchor(plan, plan.stages[0].subtasks[1]), buildChildSystemAnchor(plan, plan.stages[0].subtasks[2]))

  const p1 = buildChildPrompt({ plan, subtask: plan.stages[0].subtasks[0], stage: plan.stages[0], dependencyResults: [], cwd: '/tmp' })
  const p2 = buildChildPrompt({ plan, subtask: plan.stages[0].subtasks[1], stage: plan.stages[0], dependencyResults: [], cwd: '/tmp' })
  const idx = p1.indexOf('\n【你的子任务】')
  assert.ok(idx > 2000)
  assert.equal(p1.slice(0, idx), p2.slice(0, idx), 'buildChildPrompt 静态共享前缀必须逐字节一致')
  assert.match(p1, /Causal-Order\/MACoT｜因果总源头/)
  assert.match(p2, /Causal-Order\/MACoT｜因果中介/)

  const single = { stages: [{ id: 'S1', subtasks: [makeSubtask('T1')] }] }
  assert.equal(renderMacotExecutionGuidance(analyzeCausalOrderTriplets(single), 'T1'), '')
})

test('[3.5.0] runPlanner：预校验因果重排 1 轮直过 + 单轮 KV 缓存 Triplet 微补丁', async () => {
  const prevGuard = process.env.DSH_WORKPLAN_CONTEXT_GUARD
  process.env.DSH_WORKPLAN_CONTEXT_GUARD = 'off'
  try {
    // 1. 倒置草稿在 Attempt 1 即经 canonicalizePlanCausalOrder 归位成功（calls === 1，不重生成！）
    const inverted = makeDiamondPlan()
    inverted.stages[0].subtasks = [
      inverted.stages[0].subtasks[2],
      inverted.stages[0].subtasks[1],
      inverted.stages[0].subtasks[0],
    ]
    const callsInverted: any[] = []
    const rescuedPlan = await runPlanner({
      llm: {
        stream(req: any) {
          callsInverted.push(req.messages)
          return (async function* () {
            yield { type: 'text-delta', text: JSON.stringify(inverted) }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      },
    }, {
      taskText: '完成全链路分析并严格核对一致性，禁止编造数据。',
      cwd: '/tmp',
      sessionId: 'macot-reorder-1',
      modelSelection: { provider: 'deepseek-account', model: 'deepseek-flash' },
      signal: new AbortController().signal,
      costProfile: 'balanced',
    })
    assert.equal(callsInverted.length, 1, '倒置无环计划经因果序归位后 1 轮直接成功')
    assert.equal(rescuedPlan.causalMacotAudit.reorderedToCausalOrder, true)
    assert.equal(rescuedPlan.causalMacotAudit.prunedShortcuts, 1)

    // 2. 高熵三元组触发 1 次 KV 缓存 Triplet 微补丁，仅靠几十字微补丁即可降熵采纳（不重写整份计划！）
    const risky = makeDiamondPlan()
    risky.stages[0].subtasks[0].reasoningEffort = 'low'
    risky.stages[1].subtasks[0].dependsOn = ['T2'] // 漏连 T3 (implicit gap +35)
    risky.stages[1].subtasks[0].method = ['直接汇总结论']
    risky.stages[1].subtasks[0].acceptance = ['A1 报告写完']
    risky.stages[1].subtasks[0].qualityRequirements = ['排版整洁']
    const riskyJson = JSON.stringify(risky)

    const microPatchJson = JSON.stringify({
      addEdges: [['T3', 'T4']],
      addGuards: [{ id: 'T4', acceptance: '交叉核对 branch-a 与 branch-b 口径一致' }],
    })
    const callsPatch: any[] = []
    const patchedPlan = await runPlanner({
      llm: {
        stream(req: any) {
          callsPatch.push(req.messages)
          const reply = callsPatch.length === 1 ? riskyJson : microPatchJson
          return (async function* () {
            yield { type: 'text-delta', text: reply }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      },
    }, {
      taskText: '完成全链路分析并严格核对一致性，禁止编造数据。',
      cwd: '/tmp',
      sessionId: 'macot-patch-1',
      modelSelection: { provider: 'deepseek-account', model: 'deepseek-flash' },
      signal: new AbortController().signal,
      costProfile: 'balanced',
    })
    assert.equal(callsPatch.length, 2)
    assert.equal(callsPatch[1][0].content[0].text, callsPatch[0][0].content[0].text, '100% 复用 Attempt 1 system KV 缓存')
    assert.equal(callsPatch[1][1].content[0].text, callsPatch[0][1].content[0].text, '100% 复用 Attempt 1 user KV 缓存')
    assert.equal(patchedPlan.causalMacotAudit.tripletPrompted, true)
    assert.equal(patchedPlan.causalMacotAudit.tripletPatchApplied, true)
    assert.ok(patchedPlan.stages[1].subtasks[0].dependsOn.includes('T3'))
    assert.equal(patchedPlan.stages[0].subtasks[0].reasoningEffort, 'high')
    assert.equal(patchedPlan.causalMacotAudit.tripletEntropyScore, 0)

    // 3. ultra-lean 仅 1 次调用 + 仍运行 0 费用补线
    const callsUltra: any[] = []
    const ultraPlan = await runPlanner({
      llm: {
        stream(req: any) {
          callsUltra.push(req.messages)
          return (async function* () {
            yield { type: 'text-delta', text: riskyJson }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      },
    }, {
      taskText: '完成全链路分析并严格核对一致性，禁止编造数据。',
      cwd: '/tmp',
      sessionId: 'macot-ultra-1',
      modelSelection: { provider: 'deepseek-account', model: 'deepseek-flash' },
      signal: new AbortController().signal,
      costProfile: 'ultra-lean',
    })
    assert.equal(callsUltra.length, 1)
    assert.equal(ultraPlan.causalMacotAudit.tripletPrompted, false)
    assert.equal(ultraPlan.causalMacotAudit.wiredPaths, 1)

    // 4. 引入真环的恶意微补丁被安全拒收并 fail-open 保留 Attempt 1
    const basePlan = makeDiamondPlan()
    const cyclicPatch = parseTripletPatch('{"addEdges":[["T4","T1"]]}')!
    const badPatchRes = applyTripletPatch(basePlan, cyclicPatch)
    assert.equal(badPatchRes.applied, false)
  } finally {
    if (prevGuard === undefined) delete process.env.DSH_WORKPLAN_CONTEXT_GUARD
    else process.env.DSH_WORKPLAN_CONTEXT_GUARD = prevGuard
  }
})

test('[3.5.0] dsh_workplan_status 透传 causalMacot、摘要格式化且源码零 DAG-Think-Twice 残留', async () => {
  assert.equal(causalMacotEnabled('balanced'), true)
  assert.equal(tripletPromptingEnabled('balanced'), true)
  assert.equal(tripletPromptingEnabled('ultra-lean'), false)
  assert.equal(isTripletPromptApproved('{"ok":true}'), true)
  assert.equal(isTripletPromptApproved('OK'), true)

  const plan = makeDiamondPlan()
  const analysis = analyzeCausalOrderTriplets(plan)
  assert.ok(buildTripletDisambiguationPrompt(analysis).includes('Causal Order / Triplet'))
  const audit = compactCausalMacotAudit(analysis, { tripletPrompted: true, tripletPatchApplied: true })
  const summary = renderCausalMacotSummary(audit)
  assert.match(summary, /Causal-Order\/MACoT：4 节点\/5 边/)
  assert.match(summary, /因果序 T1≺T2≺T3≺T4/)
  assert.match(summary, /Triplet微补丁已生效/)

  const session: any = {
    id: 'root-status-macot',
    seq: 1,
    header: { cwd: '/tmp' },
    append() { this.seq += 1 },
    eventAt() { return null },
  }
  const runtime = createWorkplanRuntime({ sessions: { get: () => session } } as any)
  runtime.state.records.set(session.id, {
    plan: { ...plan, causalMacotAudit: audit, createdAt: Date.now(), sessionId: session.id },
    statuses: plan.stages.flatMap((s: any) => s.subtasks.map((st: any) => ({ subtaskId: st.id, title: st.title, status: 'pending' }))),
    phase: 'planning',
    errors: [],
  })
  const st: any = await runtime.statusTool({ session }, {})
  assert.equal(st.ok, true)
  assert.equal(st.causalMacot?.engine, 'causal-order-macot')
  assert.deepEqual(st.causalMacot?.causalOrder, ['T1', 'T2', 'T3', 'T4'])

  // 确认源码与测试目录已彻底清理旧实现残留（排除本测试断言自身）
  const leftover = execSync(
    'grep -rn --exclude=causal-order-macot-350.test.ts "dag-think-twice\\|dagThinkTwice\\|DAG-Think-Twice" src/ tests/ || true',
    { cwd: process.cwd(), encoding: 'utf8' },
  ).trim()
  assert.equal(leftover, '', `发现残留 DAG-Think-Twice 引用:\n${leftover}`)
})
