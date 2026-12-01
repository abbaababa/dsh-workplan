/*
 * [2.5.0][自配档] 用户要求 2 新口径「先配置后开工」平台强制机制回归。
 *
 * 口径：负责人/专家/组员各自按自己任务复杂度自配推理等级；phase-0 以 low 启动、
 * 唯一职责=评估复杂度+提交自配（负责人 review.taskReasoningEffort；叶子
 * delegate action=self_effort）；平台登记后立即以自配档接续 phase-1（宿主契约：
 * reasoningEffort 创建时解析、同会话不可换档 ⇒ interruptByParent(continuable)+
 * 新激活携带 phase-0 产物+完整任务书+继续勿重做）；分工表 per-member 档降为建议、
 * 成员自配为权威；继承仅旧计划回放兼容。持久化：effortOverride（既有）+
 * delegates[].selfEffort/delegateSelfEfforts（新增）消毒+durable 写入与回放消费
 * 双侧接线+重置保留+重试/续跑沿用。
 * [3.0.8] review 同收 startPhases 五步开工证据（负责人开工闸）：本文件 review
 * 调用一律附共享合格夹具，自配档被测语义不变。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { createWorkplanRuntime, reconstructFromSession, dispatchPlan } from '../src/runtime.js'
import { applyStatus, buildPlanMessage, buildUpdateMessage, createStatuses, flushPendingWorkplanUpdates } from '../src/plan.js'
import { planDelegations } from '../src/llm-rules.js'
import { MAIN_START_PHASES_FIXTURE } from './helpers/main-deep-think.js'
import { memberDoneOutcome } from './helpers/member-done-outcome.js'

const QWEN = 'qwen3-max-preview'

function makePlan() {
  return {
    planId: 'wp-250-self', sessionId: 'session-root', createdTurn: 1, createdAt: 1000, title: '自配档用例',
    stages: [{ id: 'S1', name: '实施', subtasks: [{ id: 'T1', title: '部门任务', department: 'engineering', dependsOn: [] }] }],
  }
}

function makeRuntime(opts: { failPhase1?: boolean; capacity?: number } = {}) {
  const plan = makePlan()
  const events: any[] = []
  const rootSession: any = {
    id: 'session-root', header: { createdAt: 1000, cwd: '/tmp/self-cwd' },
    get seq() { return events.length },
    append(type: string, data: any) { events.push({ type, data }); return data },
    eventAt: (seq: number) => events[seq], events,
  }
  const leaderSession: any = { id: 'child-leader', header: { createdAt: 1000, parentSession: 'session-root', cwd: '/tmp/self-cwd' }, append() {}, events: [] }
  const spawned: any[] = []
  const spawnAttempts = { count: 0 }
  /*
   * [3.1.8] 并发池夹具：模拟宿主 ActivationPool——空位不足即抛
   * ACTIVATION_LIMIT_REACHED；容量在用例里显式调整，等价于「phase-0 回合结束、
   * 宿主释放并发位」。默认无限，既有用例零影响。
   */
  const spawnState = { active: 0, capacity: opts.capacity ?? Number.POSITIVE_INFINITY }
  const setCapacity = (value: number) => { spawnState.capacity = value }
  const interrupts: any[] = []
  const leaderAgent: any = { session: leaderSession, options: { provider: 'qw', model: QWEN } }
  const ctx: any = {
    logger: { warn() {} },
    subagents: {
      startActivation: async (request: any) => {
        spawnAttempts.count += 1
        if (spawnState.active >= spawnState.capacity) {
          throw Object.assign(new Error(`subagent limit reached (active child limit: ${spawnState.capacity})`), { code: 'ACTIVATION_LIMIT_REACHED' })
        }
        // [2.5.5][T3] 夹具适配：复杂声明 8 人分工表 ⇒ phase-0 成功 8 次后才进入接续尝试（原 2 人）。
        if (opts.failPhase1 && spawnAttempts.count > 8) throw new Error('spawn rejected')
        spawnState.active += 1
        const childId = `member-${spawned.length + 1}`
        let resolveResult: any
        const result = new Promise((resolve) => { resolveResult = resolve })
        spawned.push({ childId, request, resolveResult })
        return { childId, result, dispose: async () => { spawnState.active = Math.max(0, spawnState.active - 1) } }
      },
      interruptByParent: (childId: string, parentId: string, mode: string) => { interrupts.push({ childId, parentId, mode }); return { ok: true } },
      // [T6] 预估送达通道 stub：self_effort 登记后经 sendMessage 投给负责人（缺此函数会 ESTIMATE_DELIVERY_FAILED）。
      sendMessage: async () => 'msg-self-effort-stub',
    },
    sessions: { get: (id: string) => (id === 'session-root' ? rootSession : id === 'child-leader' ? leaderSession : undefined), list: () => [], eventAt: () => undefined },
    agents: { get: (id: string) => (id === 'child-leader' ? leaderAgent : undefined) },
  }
  const runtime: any = createWorkplanRuntime(ctx, { version: 'test-version' })
  const statuses: any = createStatuses(plan)
  statuses[0].status = 'in_progress'
  statuses[0].childId = 'child-leader'
  const record = { plan, statuses, updatedAt: 0, errors: [], notices: [] }
  runtime.state.records.set('session-root', record)
  return { runtime, record, rootSession, spawned, spawnAttempts, spawnState, setCapacity, interrupts, leaderAgent, ctx }
}

const consolidation = (overrides: any = {}) => ({
  // [2.5.4][T3R1] 夹具适配：补足合计字数 ≥40/40/20（断言意图零改动）。
  problemAnalysis: ['现状：任务拆给专家与组员；目标是保质保量完成；约束是不改无关文件；边界是只做分内工作。'],
  approach: ['专家做核心实现：先确认入口再最小改动，并附聚焦单测自测；组员整理证据清单并逐条核对验收。'],
  approachBasis: ["第二轮分工的方法、流程、步骤基于第一轮完成好的全部结果：质量与时间的主要矛盾决定专家承担核心实现、组员承担自测与证据，约束决定不改无关文件。"],
  assignments: [
    { member: 'Expert-A', role: 'expert', task: '实现核心逻辑后自测', reasoningEffort: 'low', qualityRequirements: ['必须给出可复核的命令输出或文件证据'] },
    { member: 'Member-B', role: 'expert', task: '整理验收证据清单', qualityRequirements: ['必须给出可复核的命令输出或文件证据'] },
  ],
  ...overrides,
})
// [2.5.4][T4] 按 D1/D2 新契约适配，意图不变：复杂档（medium/high/xhigh/max）分工表须合计 ≥8 人。
// 默认 consolidation() 保持 2 人（非复杂用例依赖上限 6）；复杂用例专用 8 人表，
// Expert-A 的 low 建议档原样保留（phase-0 按分工表档启动/自配权威的被测意图不变，3.5.2 起）。
const assignments8 = () => [
  { member: 'Expert-A', role: 'expert', task: '实现核心逻辑后自测', reasoningEffort: 'low', qualityRequirements: ['必须给出可复核的命令输出或文件证据'] },
  { member: 'Member-B', role: 'expert', task: '整理验收证据清单', qualityRequirements: ['必须给出可复核的命令输出或文件证据'] },
  ...Array.from({ length: 6 }, (_, i) => ({
    member: `Member-${String.fromCharCode(67 + i)}`, role: 'expert', task: `单一目标子任务 ${i + 3}（单一主产物、可独立验收）`, qualityRequirements: ['必须给出可复核的命令输出或文件证据'],
  })),
]
const leafAgent = (childId: string) => ({ session: { id: childId, header: { parentSession: 'child-leader', cwd: '/tmp/self-cwd' } }, options: { provider: 'qw', model: QWEN } })
const promptOf = (s: any) => s.request.prompt[0].text
const effortOf = (s: any) => s.request.agentOptions.reasoningEffort

test('自配档：dispatch 叶子 phase-0 一律 low 启动，任务书唯一职责=self_effort 自配（分工表档降为建议）', async () => {
  const { runtime, spawned, leaderAgent } = makeRuntime()
  // [2.5.4][T4] 按 D1/D2 新契约适配，意图不变：声明 xhigh=复杂 ⇒ 分工表扩到 8 人，phase-0 按分工表档启动的被测行为（3.5.2 起）。
  await runtime.delegateTool(leaderAgent, { action: 'review', consolidation: consolidation({ taskReasoningEffort: 'xhigh', assignments: assignments8() }), startPhases: MAIN_START_PHASES_FIXTURE })
  const r = await runtime.delegateTool(leaderAgent, { action: 'dispatch' })
  assert.equal(r.ok, true, JSON.stringify(r))
  for (const s of spawned) {
    const memberLabel = assignments8().find((a: any) => promptOf(s).includes(String(a.member)))
    assert.ok(memberLabel, 'spawn 提示词必须含成员名')
    assert.equal(effortOf(s), memberLabel?.reasoningEffort ?? 'xhigh', 'phase-0 按分工表档启动（未配档成员继承整体档 xhigh）')
    assert.match(promptOf(s), /self_effort/, 'phase-0 任务书必须写明自配义务')
    assert.match(promptOf(s), /唯一职责/, 'phase-0 唯一职责=评估复杂度+自配')
    assert.match(promptOf(s), /不得派生任何第四层/, '叶子禁令保留')
  }
})

test('自配档 e2e：叶子 self_effort 登记（钳制留痕）→ 平台以自配档接续 phase-1，携带 phase-0 产物+继续勿重做，childId 台账更新', async () => {
  const { runtime, record, rootSession, spawned, interrupts, leaderAgent } = makeRuntime()
  // [2.5.5][T3] 原则①：review 补复杂声明＋8 人表绕过禁派闸；self_effort/接续被测意图不变，
  // 接续激活索引随 8 叶子顺延（spawned[2]→spawned[8]）。
  await runtime.delegateTool(leaderAgent, { action: 'review', consolidation: consolidation({ taskReasoningEffort: 'xhigh', assignments: assignments8() }), startPhases: MAIN_START_PHASES_FIXTURE })
  await runtime.delegateTool(leaderAgent, { action: 'dispatch' })
  const r = await runtime.delegateTool(leafAgent('member-1'), { action: 'self_effort', reasoningEffort: 'max', complexityRationale: '跨模块根因排查，验证难度高', startPhases: MAIN_START_PHASES_FIXTURE, timeNotice: { declaredMinutes: 20, reason: '跨模块根因排查，验证难度高' } })
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(r.selfEffort, 'xhigh', 'qwen 家族 max→xhigh 钳制')
  assert.equal(r.clamped.requested, 'max')
  assert.equal(spawned.length, 9, '接续必须新派生 phase-1 激活（8 叶子 phase-0 + 1 接续）')
  assert.equal(effortOf(spawned[8]), 'xhigh', 'phase-1 以自配档激活（权威，覆盖分工表建议 low）')
  const p1 = promptOf(spawned[8])
  assert.match(p1, /phase-0→phase-1 接续/, '接续块必须在任务书中')
  assert.match(p1, /跨模块根因排查/, 'phase-0 产物（复杂度依据）随接续携带')
  assert.match(p1, /继续勿重做/, '禁止重做 phase-0 已完成工作')
  assert.match(p1, /实现核心逻辑后自测/, '完整任务书随接续携带')
  // [2.5.5][T3] 复杂声明使 review 登记也中断负责人 phase-0（既有 stall-fix 口径），
  // 叶子 self_effort 中断顺延为 interrupts[1]，原断言逐字保留。
  assert.deepEqual(interrupts[0], { childId: 'child-leader', parentId: 'session-root', mode: 'continuable' }, 'review 自配登记中断负责人 phase-0')
  assert.deepEqual(interrupts[1], { childId: 'member-1', parentId: 'child-leader', mode: 'continuable' }, 'phase-0 回合经 parent authority continuable 中断')
  const row = record.statuses[0]
  assert.equal(row.delegates[0].selfEffort, 'xhigh')
  assert.equal(row.delegates[0].selfEffortRequested, 'max')
  assert.equal(row.delegates[0].childId, 'member-9', '台账 childId 更新为 phase-1 会话')
  assert.equal(row.delegateSelfEfforts['Expert-A'], 'xhigh')
  flushPendingWorkplanUpdates(rootSession)
  assert.match(JSON.stringify(rootSession.events), /selfEffort/, 'durable workplan-update 携带 selfEffort')
  // phase-1 结算正常落档
  spawned[8].resolveResult(memberDoneOutcome('专家结论：完成'))
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(record.statuses[0].delegates[0].status, 'done')
})

test('自配档：非法档拒绝/缺依据拒绝/非叶子拒绝（平台硬校验）', async () => {
  const { runtime, leaderAgent } = makeRuntime()
  // [2.5.5][T3] 原则①：review 补复杂声明＋8 人表绕过禁派闸，self_effort 硬校验断言逐字保留。
  await runtime.delegateTool(leaderAgent, { action: 'review', consolidation: consolidation({ taskReasoningEffort: 'xhigh', assignments: assignments8() }), startPhases: MAIN_START_PHASES_FIXTURE })
  await runtime.delegateTool(leaderAgent, { action: 'dispatch' })
  const bad = await runtime.delegateTool(leafAgent('member-1'), { action: 'self_effort', reasoningEffort: 'ultra', complexityRationale: 'x' })
  assert.equal(bad.ok, false); assert.equal(bad.code, 'SELF_EFFORT_INVALID')
  const noWhy = await runtime.delegateTool(leafAgent('member-1'), { action: 'self_effort', reasoningEffort: 'medium' })
  assert.equal(noWhy.ok, false); assert.equal(noWhy.code, 'SELF_EFFORT_RATIONALE_MISSING')
  const notLeaf = await runtime.delegateTool(leaderAgent, { action: 'self_effort', reasoningEffort: 'medium', complexityRationale: 'x' })
  assert.equal(notLeaf.ok, false); assert.equal(notLeaf.code, 'SELF_EFFORT_NOT_LEAF')
  const stranger = await runtime.delegateTool(leafAgent('member-unknown'), { action: 'self_effort', reasoningEffort: 'medium', complexityRationale: 'x' })
  assert.equal(stranger.ok, false); assert.equal(stranger.code, 'SELF_EFFORT_NOT_LEAF')
})

test('自配档：接续失败重试 1 次仍败 ⇒ SELF_EFFORT_CONTINUATION_FAILED 显式报错，禁止静默降档，自配档保留', async () => {
  const { runtime, record, spawned, spawnAttempts, leaderAgent } = makeRuntime({ failPhase1: true })
  // [2.5.5][T3] 原则①：review 补复杂声明＋8 人表；failPhase1 阈值同步为 8 次 phase-0 之后。
  await runtime.delegateTool(leaderAgent, { action: 'review', consolidation: consolidation({ taskReasoningEffort: 'xhigh', assignments: assignments8() }), startPhases: MAIN_START_PHASES_FIXTURE })
  await runtime.delegateTool(leaderAgent, { action: 'dispatch' })
  const r = await runtime.delegateTool(leafAgent('member-1'), { action: 'self_effort', reasoningEffort: 'medium', complexityRationale: '中等复杂度', startPhases: MAIN_START_PHASES_FIXTURE, timeNotice: { declaredMinutes: 15, reason: '中等复杂度' } })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'SELF_EFFORT_CONTINUATION_FAILED')
  assert.equal(spawnAttempts.count, 10, '必须恰好重试 1 次（8 次 phase-0 成功 + 2 次接续尝试失败）')
  assert.equal(spawned.length, 8, '失败的接续尝试不产生会话')
  const row = record.statuses[0]
  assert.equal(row.delegates[0].status, 'failed')
  assert.match(row.delegates[0].error, /禁止静默降档/)
  assert.equal(row.delegates[0].selfEffort, 'medium', '自配档保留，重派直接沿用')
  assert.equal(row.delegateSelfEfforts['Expert-A'], 'medium')
})

test('自配档：重置保留 delegateSelfEfforts；重派直接以自配档接续 phase-1（不再 phase-0）', async () => {
  const { runtime, record, spawned, leaderAgent } = makeRuntime()
  // [2.5.5][T3] 原则①：review 补复杂声明＋8 人表绕过禁派闸；重置保留/重派读档意图不变。
  await runtime.delegateTool(leaderAgent, { action: 'review', consolidation: consolidation({ taskReasoningEffort: 'xhigh', assignments: assignments8() }), startPhases: MAIN_START_PHASES_FIXTURE })
  await runtime.delegateTool(leaderAgent, { action: 'dispatch' })
  await runtime.delegateTool(leafAgent('member-1'), { action: 'self_effort', reasoningEffort: 'xhigh', complexityRationale: '非常复杂', startPhases: MAIN_START_PHASES_FIXTURE, timeNotice: { declaredMinutes: 25, reason: '非常复杂' } })
  // 全部结算后重派：Expert-A 已自配 ⇒ phase-1 直连；Member-B 未自配 ⇒ 仍 phase-0。
  // [2.5.5][T3] 8 叶子＋1 接续全部以中断结算（原 2 叶子逐个 resolve 的等价扩展）。
  for (const s of spawned) s.resolveResult({ stopReason: 'error', diagnostic: '中断' })
  await new Promise((resolve) => setTimeout(resolve, 10))
  // 重置（pending）后 delegateSelfEfforts 保留
  record.statuses = applyStatus(record.statuses, 'T1', { status: 'pending' })
  assert.equal(record.statuses[0].delegateSelfEfforts['Expert-A'], 'xhigh', '自配档是任务级配置，重置不清除')
  record.statuses[0].status = 'in_progress'
  record.statuses[0].childId = 'child-leader'
  // 重置清掉 consolidation（尝试痕迹）⇒ 重新 review 后才可 dispatch；自配档台账保留。
  const reReview = await runtime.delegateTool(leaderAgent, { action: 'review', consolidation: consolidation({ taskReasoningEffort: 'xhigh', assignments: assignments8() }), startPhases: MAIN_START_PHASES_FIXTURE })
  assert.equal(reReview.ok, true, JSON.stringify(reReview))
  const again = await runtime.delegateTool(leaderAgent, { action: 'dispatch' })
  assert.equal(again.ok, true, JSON.stringify(again))
  const expertSpawn = spawned.find((s: any) => promptOf(s).includes('Expert-A') && effortOf(s) === 'xhigh' && promptOf(s).includes('自配档接续'))
  assert.ok(expertSpawn, '已自配成员重派必须直接以自配档 phase-1 接续')
  const memberSpawns = spawned.filter((s: any) => promptOf(s).includes('Member-B'))
  assert.equal(effortOf(memberSpawns[memberSpawns.length - 1]), 'xhigh', '未自配成员仍 phase-0，按分工表档（继承整体档 xhigh）启动')
})

test('自配档：durable 回放消费端恢复 selfEffort/delegateSelfEfforts（G1 教训：写入+消费双侧接线）', () => {
  const plan = { ...makePlan(), contradictions: { primary: { statement: '自配档回放不丢' } } }
  const events: any[] = []
  const session: any = {
    id: 'session-root', header: { createdAt: 1000 },
    get seq() { return events.length },
    append(type: string, data: any) { events.push({ type, data }); return data },
    eventAt: (seq: number) => events[seq], events,
  }
  session.append('user/message', buildPlanMessage(plan))
  session.append('user/message', buildUpdateMessage({
    planId: plan.planId, subtaskId: 'T1', status: 'in_progress', revision: 2,
    effortOverride: 'xhigh',
    delegateSelfEfforts: { 'Expert-A': 'xhigh' },
    delegates: [{ member: 'Expert-A', role: 'expert', task: '实现', effort: 'low', selfEffort: 'xhigh', selfEffortRequested: 'max', complexityRationale: '跨模块', childId: 'member-3', status: 'running', qualityRequirements: ['必须给出可复核的命令输出或文件证据'] }],
  }))
  const rebuilt: any = reconstructFromSession(session)
  const row = rebuilt.statuses.find((item: any) => item.subtaskId === 'T1')
  assert.equal(row.effortOverride, 'xhigh')
  assert.equal(row.delegateSelfEfforts['Expert-A'], 'xhigh', '自配档台账回放恢复')
  assert.equal(row.delegates[0].selfEffort, 'xhigh', 'delegates[].selfEffort 回放恢复')
  assert.equal(row.delegates[0].selfEffortRequested, 'max')
  assert.equal(row.delegates[0].complexityRationale, '跨模块')
})

test('自配档：负责人 phase-0 low → review 自配 → 平台以自配档接续 phase-1（携带 phase-0 输出+继续勿重做，不耗重试预算）', async () => {
  const { runtime, record, spawned, ctx, rootSession } = makeRuntime()
  record.statuses[0].status = 'pending'
  record.statuses[0].childId = null
  const plan = record.plan
  let reviewDone: any = null
  const origStart = ctx.subagents.startActivation
  ctx.subagents.startActivation = async (request: any) => {
    const act = await origStart(request)
    if (spawned.length === 1) {
      // phase-0 期间负责人提交 review 自配（真实链路由叶子工具调用触发）
      setTimeout(async () => {
        reviewDone = await runtime.delegateTool(
          { session: { id: act.childId, header: { parentSession: 'session-root', cwd: '/tmp/self-cwd' } }, options: { provider: 'qw', model: QWEN } },
          // [2.5.4][T4] 按 D1/D2 新契约适配，意图不变：声明 xhigh=复杂 ⇒ 分工表扩到 8 人，负责人 phase-0→phase-1 接续意图不变。
          { action: 'review', consolidation: consolidation({ taskReasoningEffort: 'xhigh', assignments: assignments8() }), startPhases: MAIN_START_PHASES_FIXTURE },
        )
        spawned[spawned.length - 1].resolveResult({ stopReason: 'completed', output: [{ type: 'text', text: 'phase-0 梳理完成：主要矛盾是质量与时间' }] })
      }, 0)
    } else {
      spawned[spawned.length - 1].resolveResult({ stopReason: 'completed', output: [{ type: 'text', text: 'T1 已完成：散文结论（strictEvidence=false）' }] })
    }
    return act
  }
  await dispatchPlan(ctx, record, {
    agent: { session: rootSession, options: {} },
    signal: new AbortController().signal,
    idleTimeoutMs: 60000, childTimeoutMs: 60000, totalTimeoutMs: 30000,
    strictEvidence: false,
  })
  assert.equal(reviewDone?.ok, true, JSON.stringify(reviewDone))
  assert.ok(spawned.length >= 2, 'phase-0 之后必须有 phase-1 接续激活')
  assert.equal(effortOf(spawned[0]), 'high', '负责人 phase-0 按计划档启动（T1 计划档=high）')
  assert.match(promptOf(spawned[0]), /唯一职责/, 'phase-0 任务书唯一职责=评估+自配')
  assert.equal(effortOf(spawned[1]), 'xhigh', 'phase-1 以负责人自配档激活')
  assert.match(promptOf(spawned[1]), /phase-0→phase-1 接续/, '接续块注入')
  assert.match(promptOf(spawned[1]), /phase-0 梳理完成/, 'phase-0 产物随接续携带')
  assert.match(promptOf(spawned[1]), /继续勿重做/)
  assert.match(promptOf(spawned[1]), /执行要求/, 'phase-1 携带完整任务书')
  assert.equal(record.statuses[0].status, 'done', 'phase-1 正常结算（接续不耗重试预算）')
})

test('自配档：重试/续跑读档——effortOverride 已登记时直接 phase-1 自配档，不再 phase-0', async () => {
  const { runtime, record, spawned, ctx, rootSession } = makeRuntime()
  record.statuses[0].status = 'pending'
  record.statuses[0].childId = null
  record.statuses = applyStatus(record.statuses, 'T1', { effortOverride: 'medium', updatedBy: 'child' })
  const origStart = ctx.subagents.startActivation
  ctx.subagents.startActivation = async (request: any) => {
    const act = await origStart(request)
    spawned[spawned.length - 1].resolveResult({ stopReason: 'completed', output: [{ type: 'text', text: '完成 prose' }] })
    return act
  }
  await dispatchPlan(ctx, record, {
    agent: { session: rootSession, options: {} },
    signal: new AbortController().signal,
    idleTimeoutMs: 60000, childTimeoutMs: 60000, totalTimeoutMs: 30000,
    strictEvidence: false,
  })
  assert.equal(effortOf(spawned[0]), 'medium', '已登记自配档 ⇒ 首发即 phase-1 自配档（重试/续跑/回放同判据）')
  assert.ok(!promptOf(spawned[0]).includes('phase-0（先配置后开工'), '不再走 phase-0')
})

test('自配档：旧计划回放零迁移——未配置视同 low 禁派；带复杂声明的旧产物（无新字段）照常工作，建议档计算保留', () => {
  // [2.5.5][T3] 原则②：无整体声明的旧产物按 D3 视同 low ⇒ 新拒因（零迁移＝不报错、走新闸）。
  const legacy = planDelegations({ consolidation: consolidation(), model: QWEN })
  assert.equal(legacy.ok, false)
  assert.equal(legacy.code, 'DELEGATE_LOW_TASK_FORBIDDEN')
  assert.match(legacy.error!, /direct/)
  // [2.5.5][T3] 原则①：带复杂声明但无 selfEffort 新字段的旧产物照常通过，
  // 建议档计算保留（Expert-A 显式 low 原样；未配档组员继承整体档）——兼容意图不变。
  const legacyComplex = planDelegations({ consolidation: consolidation({ taskReasoningEffort: 'xhigh', assignments: assignments8() }), model: QWEN })
  assert.equal(legacyComplex.ok, true, '旧梳理产物（无 selfEffort 概念）照常通过')
  assert.deepEqual(legacyComplex.members.map((m) => m.effort), ['low', ...Array(7).fill('xhigh')], '建议档计算保留（兼容），实际启动档由平台按分工表档下发（3.5.2 起）')
  const plan = { ...makePlan(), contradictions: { primary: { statement: '旧计划' } } }
  const events: any[] = []
  const session: any = { id: 'session-root', header: { createdAt: 1000 }, get seq() { return events.length }, append(t: string, d: any) { events.push({ type: t, data: d }); return d }, eventAt: (n: number) => events[n], events }
  session.append('user/message', buildPlanMessage(plan))
  session.append('user/message', buildUpdateMessage({ planId: plan.planId, subtaskId: 'T1', status: 'in_progress', revision: 2 }))
  const rebuilt: any = reconstructFromSession(session)
  assert.equal(rebuilt.statuses[0].effortOverride, undefined, '旧日志无新字段 ⇒ 零迁移不报错')
})

/*
 * [3.1.8][P0 D6] 治本回归：宿主并发位满时，self_effort 绝不在工具调用里等新激活。
 *
 * 现场（wp-d3448f95 / T3，2026-11-22）：7 名专家 + 1 名负责人 = 默认 8 个并发位
 * 全部占满；叶子 phase-0 调用 self_effort 后，旧实现先中断自己的回合再同步 await
 * 新激活。新激活要空位，空位要等回合结束，回合又等工具返回 ⇒ 自锁，最长约 20
 * 分钟无响应。治本后：容量满 ⇒ 立即返回 continuation='scheduled'，回合结束后由
 * 后台任务自动接续 phase-1，台账 childId/结算全部照旧。
 */
test('[3.1.8] 并发位已满时 self_effort 立即返回 scheduled，回合结束后后台自动接续 phase-1', async () => {
  const { runtime, record, spawned, setCapacity, leaderAgent } = makeRuntime({ capacity: 8 })
  await runtime.delegateTool(leaderAgent, { action: 'review', consolidation: consolidation({ taskReasoningEffort: 'xhigh', assignments: assignments8() }), startPhases: MAIN_START_PHASES_FIXTURE })
  const dispatched = await runtime.delegateTool(leaderAgent, { action: 'dispatch' })
  assert.equal(dispatched.ok, true, JSON.stringify(dispatched))
  assert.equal(spawned.length, 8, '8 名专家 phase-0 已占满默认并发位')

  const beganAt = Date.now()
  const r = await runtime.delegateTool(leafAgent('member-1'), {
    action: 'self_effort',
    reasoningEffort: 'xhigh',
    complexityRationale: '跨模块根因排查，验证难度高',
    startPhases: MAIN_START_PHASES_FIXTURE,
    timeNotice: { declaredMinutes: 20, reason: '跨模块根因排查，验证难度高' },
  })
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(r.continuation, 'scheduled', '容量满时必须立即返回，不阻塞工具调用')
  assert.ok(Date.now() - beganAt < 1000, '工具调用不得排队等待（旧实现最长约 20 分钟）')

  let row = record.statuses[0]
  assert.equal(row.delegates[0].childId, 'member-1', 'phase-0 会话 id 仍在台账')
  assert.equal(row.delegates[0].continuationPending, true, '交接过渡标记必须落档')
  assert.equal(row.delegates[0].status, 'running')

  // 等价于：phase-0 回合结束，宿主释放一个并发位。
  setCapacity(9)
  await new Promise((resolve) => setTimeout(resolve, 400))
  assert.equal(spawned.length, 9, '后台必须自动接续 phase-1（不需要模型重试）')
  assert.equal(effortOf(spawned[8]), 'xhigh', 'phase-1 以自配档激活')
  row = record.statuses[0]
  assert.equal(row.delegates[0].childId, 'member-9', '台账 childId 更新为 phase-1 会话')
  assert.equal(row.delegates[0].continuationPending, false, '接续完成后必须清除过渡标记')

  spawned[8].resolveResult(memberDoneOutcome('专家结论：完成'))
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(record.statuses[0].delegates[0].status, 'done', '接续后的结算链路不回归')
})

/*
 * [3.1.8][P0 D7] 回归：并发位不足时 dispatch 不得把负责人工具调用拖到宿主上限。
 * 本轮排队预算用完 ⇒ 立即返回 queued 清单；等下级结算后补派，只启动未启动成员，
 * 已在跑的成员按 childId 跳过，绝不重复拉起（重复拉起 = 重复烧 token）。
 */
test('[3.1.8] 派发排队预算用完立即返回 queued；补派只启动未启动成员', async () => {
  const previous = process.env.DSH_WORKPLAN_DISPATCH_QUEUE_MAX_WAIT_MS
  process.env.DSH_WORKPLAN_DISPATCH_QUEUE_MAX_WAIT_MS = '30'
  try {
    // 8 人复杂分工表（复杂档下限 8），并发位只给 6 个：第 7 人开始排队。
    const { runtime, record, spawned, setCapacity, leaderAgent } = makeRuntime({ capacity: 6 })
    const reviewed = await runtime.delegateTool(leaderAgent, { action: 'review', consolidation: consolidation({ taskReasoningEffort: 'xhigh', assignments: assignments8() }), startPhases: MAIN_START_PHASES_FIXTURE })
    assert.equal(reviewed.ok, true, JSON.stringify(reviewed))
    const beganAt = Date.now()
    const first = await runtime.delegateTool(leaderAgent, { action: 'dispatch' })
    assert.equal(first.ok, true, JSON.stringify(first))
    assert.ok(Date.now() - beganAt < 3000, '预算用完必须立即返回（旧实现按成员各等 10 分钟）')
    assert.deepEqual(first.queued, ['Member-G', 'Member-H'], '未启动成员必须进入队列并显式返回')
    assert.equal(spawned.length, 6, '只有拿到并发位的成员被激活')
    let row = record.statuses[0]
    assert.equal(row.delegates.length, 8, '全部分工表成员都要先登记（旧实现只登记到第 8 个）')
    assert.equal(row.delegates[6].childId, null)
    assert.equal(row.delegates[6].status, 'running')

    // 等价于：已有下级结算释放并发位。
    setCapacity(12)
    const second = await runtime.delegateTool(leaderAgent, { action: 'dispatch' })
    assert.equal(second.ok, true, JSON.stringify(second))
    assert.equal(second.queued, undefined, '补派成功后不应再有排队成员')
    assert.equal(spawned.length, 8, '补派只启动未启动成员，已在跑成员不重复拉起')
    const labels = spawned.map((item: any) => String(item.request.label))
    assert.equal(new Set(labels).size, labels.length, '同一成员绝不能被重复拉起（重复 = 重复烧 token）')
    assert.match(labels[6], /Member-G/, '补派激活的是排队的那个成员')
    row = record.statuses[0]
    assert.equal(row.delegates[6].childId, 'member-7')
  } finally {
    if (previous === undefined) delete process.env.DSH_WORKPLAN_DISPATCH_QUEUE_MAX_WAIT_MS
    else process.env.DSH_WORKPLAN_DISPATCH_QUEUE_MAX_WAIT_MS = previous
  }
})
