// 调度核心（兼容层源码重写）：把计划真正跑完，并保证"没做完的绝不算完成"。
//
// 这一版把"失败后的处置"钉成一条纪律：
// "只有推理不足才升档；工具坏了换工具；证据坏了重放；钱/取消/歧义只停手问人。"
//   1. 派活前先 preflight（exec/canary.ts）：工作目录/输入文件/产物目录不对，
//      直接 blocked + failureClass 'tool'，一次模型调用都不花；
//   2. 首次尝试用"起跑档"（effortStartTier，旧计划缺省时按难度账单临时算），
//      起跑档永远不高于计划档，省 token 但不赌；
//   3. 失败后 classifyFailure（exec/remedy.ts）分型，再按分型行动：
//        reasoning → 升一档，额外重试一次（最多 1 次，既有规则保留）；
//        tool      → 同档重试一次，任务书追加"换工具/换数据源"提示，绝不升档；
//        evidence  → 先重放已交证据（不重跑子代理），恢复不了再进原有返修；
//        budget    → 只暂停问用户（"预算不足（未降档）"），绝不降档、绝不超支；
//        ambiguity → blocked 并写清要用户澄清什么；
//        unknown   → 安全默认停手（不自动升档）。
//   4. failureClass / remedy 写进子任务记录，界面与日志都能解释"为什么这么处置"。
//
// 其余口径一律沿用（逐条保持不变）：
//   - 派活按难度档位给推理等级；uniform（自适应关闭）时统一 critical/max；
//   - 预算不足只暂停、不降档；派活前 canAfford + reserve 在同一同步片段完成；
//   - 终检只认 done，且必须"机器核验 + 独立评审"都通过；skipped/waiting 绝不算完成；
//   - 恢复时先重放旧证据（runPlan 开头），通过就直接 done；
//   - 失败隔离：自身失败标 blocked，只有依赖失败上游的下游标 waiting，上游恢复后放回；
//   - 每个 await 之后检查取消；取消 → 在途标 skipped、计划 paused；
//   - 返修一次（repairs < maxRepairs），仍不过就如实 blocked 并写清缺口；
//   - 任何异常路径都不能让占额泄漏，也不能让整批派活崩掉。
//
// 重写版按"一条主循环 + 几个收口函数"组织：
//   收口（recordDone / recordBlocked / recordSkipped）→ 单次尝试（runAttempt）
//   → 失败后的分型处置（continueAfterFailure）→ 一轮并发（runRound）
//   → 整份计划（runPlan）。所有写状态的地方都只经过这些函数，口径不会分叉。

import type { Failure } from '../core/errors.js'
import { failure } from '../core/errors.js'
import { fail, ok } from '../core/result.js'
import type { Result } from '../core/result.js'
import type {
  EffortSource,
  EffortTier,
  FailureClass,
  JudgeOutcome,
  Plan,
  PlanState,
  PlanUsage,
  Remedy,
  Subtask,
  SubtaskReport,
  VerifyOutcome,
} from '../core/types.js'
import { estimateRunTokens } from '../economy/usage.js'
import type { Ledger } from '../economy/usage.js'
import { downstreamOf, readySubtasks } from '../plan/graph.js'
import { parseEvidence } from '../plan/evidence.js'
import { planProgress, refreshReady, setSubtaskState, summarizePlan } from '../plan/plan.js'
import { markWaiting, pushNote, resetRetryableSubtasks, setPlanState } from '../plan/state.js'
import {
  DEFAULT_EFFORT_POLICY,
  TIERS,
  effortForTier,
  escalateTier,
  startTierFor,
  tierIndex,
  tierOf,
} from '../plan/effort.js'
import type { EffortPolicy, EffortStats, ReasoningEffort } from '../plan/effort.js'
import { preflight } from './canary.js'
import type { PreflightResult } from './canary.js'
import { classifyFailure } from './remedy.js'
import type { FailureClassification } from './remedy.js'
import { buildRepairBrief, decideRepair } from './repair.js'
import { verifyReport } from './verify.js'
import type { VerifyContext } from './verify.js'
import type { JudgeFn } from './judge.js'
import type { ExecutorRunOutput, SubtaskExecutor } from './subagent.js'

/* ── 一、对外类型 ─────────────────────────────────────────────────── */

export interface RunSummary {
  state: PlanState
  done: number
  total: number
  /** 自己失败的子任务（blocked） */
  blocked: string[]
  /** 在等失败上游的子任务（waiting，不是自己的错） */
  waiting: string[]
  summary: string
  usage: PlanUsage
}

export interface SchedulerDeps {
  executor: SubtaskExecutor
  judge: JudgeFn
  verifyContext: VerifyContext
  persist(plan: Plan): void
  ledger: Ledger
  concurrency: number
  maxRepairs: number
  /** 由 service 提供：把计划摘要、上游摘要、缺口拼成任务书；缺省时用内置任务书 */
  buildBrief?(subtask: Subtask, gaps: readonly string[]): string
  /** 难度→推理等级的策略；缺省/undefined 时退回 DEFAULT_EFFORT_POLICY */
  effortPolicy?: EffortPolicy
  /** false = 统一最高档（复现旧行为，用于 A/B）；缺省按 true（自适应） */
  adaptiveEffort?: boolean
  /** 难度历史账单：旧计划没有 effortStartTier 时，调度侧据此临时算起跑档 */
  effortStats?: EffortStats
  signal?: AbortSignal
}

export interface RunOptions {
  signal?: AbortSignal
}

export interface FinalizeResult {
  ok: boolean
  blocked: string[]
  reasons: string[]
}

/** 一次尝试的三种结局：取消 / 派活本身失败（可能带分型）/ 真的交卷了（交卷不等于通过） */
type AttemptResult =
  | { kind: 'cancelled' }
  | { kind: 'failed'; failure: Failure; directive?: FailureDirective }
  | {
      kind: 'submitted'
      report: SubtaskReport
      verify: VerifyOutcome
      judge: JudgeOutcome | null
      judgeError: Failure | null
    }

type SubmittedAttempt = Extract<AttemptResult, { kind: 'submitted' }>
type FailedAttempt = Extract<AttemptResult, { kind: 'failed' }>

/** 评审阶段归一口径：取消，或带着（可能为空的）评审结论继续 */
type JudgePhase = { cancelled: true } | { cancelled: false; judge: JudgeOutcome | null; judgeError: Failure | null }

/** 额外重试（升档/同档换工具）的结局：没做 / 已收口（done|blocked|paused|skipped）/ 做了还是没过 */
type RetryOutcome =
  | { kind: 'skipped' }
  | { kind: 'closed' }
  | { kind: 'failed'; verify: VerifyOutcome; judge: JudgeOutcome | null; judgeError: Failure | null; gaps: string[] }

/** 判定"这次失败有没有质量缺口"需要的四样东西 */
interface VerdictEvidence {
  verify: VerifyOutcome
  judge: JudgeOutcome | null
  judgeError: Failure | null
  gaps: readonly string[]
}

/** 落进记录的分型结论 */
interface FailureDirective {
  failureClass: FailureClass
  remedy: Remedy
  reason: string
}

/** 一轮并发派活的统计 */
interface WaveResult {
  reserved: number
  budgetLimited: boolean
}

/* ── 二、常量与文案 ───────────────────────────────────────────────── */

const CONCURRENCY_CAP = 8
/** 轮数上限：子任务数 × 4 + 8，防止状态机异常时死循环空转 */
const ROUND_BASE = 4
const ROUND_EXTRA = 8
/** 预算不足时唯一允许的动作：暂停问用户（绝不降档、绝不超支） */
const BUDGET_PAUSE_NOTE = '预算不足（未降档）：请加预算、跳过或取消'
const BUDGET_NOTE_MARK = '预算不足（未降档）'
/** 评审分低于这个数，就算"质量真的不够"（升档的第二个触发信号，与 remedy.ts 同口径） */
const SCORE_FLOOR = 80
/** 允许"失败后升档"的档位来源：显式定过档的才算；fallback（旧档兜底）不升 */
const ESCALATION_SOURCES: readonly EffortSource[] = ['rule', 'model', 'manual', 'escalated', 'economy']
/** 工具类失败同档重试时追加的提示：只换手段，不重做需求 */
const TOOL_RETRY_HINT = [
  '【本次是同档重试（工具/环境类失败，不是推理不足，不升档）】',
  '1) 换工具、换数据源或换命令：上一轮失败点在于命令/网络/权限/程序不存在，不是结论不够聪明；',
  '2) 只修失败的那一步，已经拿到的结论与证据可以沿用；',
  '3) 不要靠猜或编造绕过工具问题；确实绕不过去就在交卷里如实写 blocked 并说明卡点。',
].join('\n')

const EMPTY_USAGE = {
  requests: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  estimatedTokens: 0,
} as const

/** 分型/补救的中文标签：备注与界面说人话，不把枚举名直接丢给用户 */
const FAILURE_LABEL: Readonly<Record<FailureClass, string>> = {
  reasoning: '推理不足',
  tool: '工具/环境问题',
  evidence: '证据块问题',
  ambiguity: '需求歧义',
  budget: '预算/取消/超时',
  unknown: '未归类',
}
const REMEDY_LABEL: Readonly<Record<Remedy, string>> = {
  escalate: '升一档重试',
  'retry-tool': '同档换工具重试',
  replay: '重放已交证据',
  ask: '请用户澄清',
  pause: '暂停等用户决定',
  stop: '停手',
}

/* ── 三、小工具 ───────────────────────────────────────────────────── */

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  try {
    return JSON.stringify(error)
  } catch {
    // 循环引用等极端情况：退回 String，绝不让报错处理本身再抛一次
    return String(error)
  }
}

/** 结算占额：用量按估算值记（宿主不提供子代理实测），负数/小数一律归一 */
function releaseReservation(ledger: Ledger, reserved: number, estimatedTokens: number): void {
  ledger.settle(reserved, { ...EMPTY_USAGE, estimatedTokens: Math.max(0, Math.floor(estimatedTokens)) })
}

/** 推理等级策略：调用方没传（旧测试/旧调用）时退回默认策略，绝不因此崩 */
function effortPolicy(deps: SchedulerDeps): EffortPolicy {
  return deps.effortPolicy ?? DEFAULT_EFFORT_POLICY
}

/** 自适应是否真的开着：显式 false、或策略关闭，都按"统一最高档"处理 */
function adaptiveOn(deps: SchedulerDeps): boolean {
  return deps.adaptiveEffort !== false && effortPolicy(deps).enabled !== false
}

/** 某一档位这次派活要用的推理等级：adaptive 关掉时统一 critical/max（复现旧行为） */
function effortForTierAt(tier: EffortTier, deps: SchedulerDeps): ReasoningEffort {
  if (!adaptiveOn(deps)) return effortForTier('critical', effortPolicy(deps))
  return effortForTier(tier, effortPolicy(deps))
}

/** 计划档：子任务最终允许的最高档（旧档缺省 heavy，与 tierOf 同口径） */
function plannedTier(subtask: Subtask): EffortTier {
  return tierOf(subtask)
}

/** 起跑档不允许高于计划档：写坏的数据也不能让第一枪比计划还贵 */
function clampStart(start: EffortTier, planned: EffortTier): EffortTier {
  const index = Math.min(tierIndex(start), tierIndex(planned))
  return TIERS[Math.max(0, index)] ?? planned
}

/**
 * 首次尝试用哪一档：
 *   1. 计划/服务已经写好 effortStartTier → 用它（再夹一次，绝不超过计划档）；
 *   2. 旧计划没有起跑档，但调度侧拿到了难度账单 → 用 startTierFor 临时算；
 *   3. 什么都没有 → 直接用计划档（绝不为省 token 赌一把）。
 */
function startTierOf(subtask: Subtask, deps: SchedulerDeps): EffortTier {
  const planned = plannedTier(subtask)
  if (subtask.effortStartTier) return clampStart(subtask.effortStartTier, planned)
  if (deps.effortStats) {
    return clampStart(startTierFor(subtask, effortPolicy(deps), deps.effortStats, planned), planned)
  }
  return planned
}

/**
 * 保存计划。宿主写盘失败不能把调度打崩（内存里的进度仍然有效），
 * 但必须在计划备注里留痕，绝不静默假装保存成功。
 */
function savePlan(plan: Plan, deps: SchedulerDeps): void {
  try {
    deps.persist(plan)
  } catch (error) {
    pushNote(plan, `保存计划失败（继续在内存里执行）：${describeError(error).slice(0, 120)}`)
  }
}

function verificationContext(deps: SchedulerDeps, startedAt: number | null): VerifyContext {
  return { ...deps.verifyContext, ...(startedAt !== null ? { startedAt } : {}) }
}

/** 交卷解析失败时的占位报告：字段齐全，便于记录与界面展示 */
function emptySubmission(): SubtaskReport {
  return {
    status: 'done',
    summary: '',
    acceptance: [],
    artifacts: [],
    commands: [],
    question: null,
    options: [],
  }
}

/** 缺口去空、去重，保留发现顺序 */
function distinctGaps(raw: readonly string[]): string[] {
  const unique: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    const text = typeof item === 'string' ? item.trim() : ''
    if (!text || seen.has(text)) continue
    seen.add(text)
    unique.push(text)
  }
  return unique
}

/** 处于"卡住"（自己失败 / 被取消 / 在等上游）的子任务 id：失败隔离的起点 */
function unfinishedIds(plan: Plan): string[] {
  const ids: string[] = []
  for (const subtask of plan.subtasks) {
    const state = plan.records[subtask.id]?.state
    if (state === 'blocked' || state === 'skipped' || state === 'waiting') ids.push(subtask.id)
  }
  return ids
}

/** 按状态分拣：自己失败（blocked）与在等上游（waiting），顺序跟计划里的子任务顺序一致 */
function stuckLists(plan: Plan): { blocked: string[]; waiting: string[] } {
  const blocked: string[] = []
  const waiting: string[] = []
  for (const subtask of plan.subtasks) {
    const state = plan.records[subtask.id]?.state
    if (state === 'blocked') blocked.push(subtask.id)
    else if (state === 'waiting') waiting.push(subtask.id)
  }
  return { blocked, waiting }
}

/** 一次交卷的缺口：核验没过带核验缺口，评审没过带评审缺口；不是交卷就没有缺口 */
function attemptGaps(result: AttemptResult): string[] {
  if (result.kind !== 'submitted') return []
  return [
    ...(result.verify.passed ? [] : result.verify.gaps),
    ...(result.judge && !result.judge.passed ? result.judge.gaps : []),
  ]
}

function directiveOf(classification: FailureClassification): FailureDirective {
  return { failureClass: classification.kind, remedy: classification.remedy, reason: classification.reason }
}

function budgetDirective(reason: string): FailureDirective {
  return { failureClass: 'budget', remedy: 'pause', reason }
}

/** 把分型写进记录：失败原因不只说"没过"，还说清是哪一类、建议怎么处置 */
function writeDirective(plan: Plan, subtask: Subtask, directive: FailureDirective): void {
  const record = plan.records[subtask.id]
  if (!record) return
  const moved = setSubtaskState(plan, subtask.id, record.state, {
    failureClass: directive.failureClass,
    remedy: directive.remedy,
  })
  if (moved.ok) return
  // 防御兜底：补丁被拒也不能把"为什么 blocked"弄丢（内存里仍要有分型）
  record.failureClass = directive.failureClass
  record.remedy = directive.remedy
}

/** 标记记录"已分型"并留一句人话备注（同一次失败只写一条，避免刷屏） */
function noteDirective(plan: Plan, subtask: Subtask, directive: FailureDirective): void {
  pushNote(
    plan,
    `${subtask.id} 失败分型：${FAILURE_LABEL[directive.failureClass]}（建议：${REMEDY_LABEL[directive.remedy]}）—— ${directive.reason.slice(0, 160)}`,
  )
}

/** 进入新尝试/完成/重放成功时清掉上一轮的分型痕迹：界面只看"当前这一轮"的病因 */
function clearDirective(plan: Plan, subtask: Subtask): void {
  const record = plan.records[subtask.id]
  if (!record) return
  const moved = setSubtaskState(plan, subtask.id, record.state, { failureClass: null, remedy: null })
  if (moved.ok) return
  delete record.failureClass
  delete record.remedy
}

/* ── 四、失败隔离：waiting 不连坐 ─────────────────────────────────── */

/**
 * 失败隔离：只把「依赖失败上游」的下游标 waiting（不标 blocked）。
 * 上游恢复（变回 done）后 resumeWaiting 会把它们放回 pending，继续跑。
 */
function markDownstreamWaiting(plan: Plan, roots: readonly string[]): string[] {
  if (roots.length === 0) return []
  const affected = new Set<string>()
  for (const root of roots) {
    for (const id of downstreamOf(plan.subtasks, root)) affected.add(id)
  }

  const marked: string[] = []
  let changed = true
  // 反复扫到不动为止：上游的 waiting 会让更下游的 waiting 也成立（链式传播）
  while (changed) {
    changed = false
    for (const id of affected) {
      const record = plan.records[id]
      if (!record || (record.state !== 'pending' && record.state !== 'ready')) continue
      const subtask = plan.subtasks.find((item) => item.id === id)
      if (!subtask) continue
      const stuck = subtask.dependsOn.filter((dep) => {
        const upstream = plan.records[dep]?.state
        return upstream === 'blocked' || upstream === 'skipped' || upstream === 'waiting'
      })
      if (stuck.length === 0) continue
      markWaiting(plan, id, `等待上游 ${stuck.join('、')} 完成（上游还没有做完，不是自己的错）`)
      marked.push(id)
      changed = true
    }
  }
  return marked
}

/** 上游恢复后：把「依赖都已完成」的 waiting 放回 pending（由 refreshReady 再推成 ready） */
function resumeWaiting(plan: Plan): number {
  let released = 0
  let changed = true
  while (changed) {
    changed = false
    for (const subtask of plan.subtasks) {
      const record = plan.records[subtask.id]
      if (!record || record.state !== 'waiting') continue
      const ready = subtask.dependsOn.every((dep) => plan.records[dep]?.state === 'done')
      if (!ready) continue
      const moved = setSubtaskState(plan, subtask.id, 'pending', { failure: null, finishedAt: null })
      if (!moved.ok) continue
      released += 1
      changed = true
    }
  }
  return released
}

function allSubtasksDone(plan: Plan): boolean {
  return plan.subtasks.length > 0 && plan.subtasks.every((subtask) => plan.records[subtask.id]?.state === 'done')
}

function buildSummary(plan: Plan): RunSummary {
  const progress = planProgress(plan)
  const stuck = stuckLists(plan)
  return {
    state: plan.state,
    done: progress.done,
    total: progress.total,
    blocked: stuck.blocked,
    waiting: stuck.waiting,
    summary: summarizePlan(plan),
    usage: plan.usage,
  }
}

/* ── 五、终检 / 暂停 / 取消 ───────────────────────────────────────── */

/**
 * 终检（唯一允许计划变 done 的口径）：
 * 每个子任务都必须是 done，并且有机器核验记录（passed + 证据合规 + 验收逐条 pass）
 * 与独立评审记录（passed）。skipped / waiting / blocked 一律不算完成。
 */
export function finalizePlan(plan: Plan): FinalizeResult {
  const blocked: string[] = []
  const reasons: string[] = []

  for (const subtask of plan.subtasks) {
    const record = plan.records[subtask.id]
    const reject = (reason: string): void => {
      blocked.push(subtask.id)
      reasons.push(reason)
    }
    if (!record) {
      reject(`${subtask.id} 没有执行记录`)
      continue
    }
    if (record.state !== 'done') {
      reject(`${subtask.id} 状态是 ${record.state}（只有 done 算完成）`)
      continue
    }
    if (!record.verify) {
      reject(`${subtask.id} 没有机器核验记录`)
      continue
    }
    if (!record.verify.evidenceOk) reject(`${subtask.id} 的证据块不合规`)
    if (!record.verify.passed) reject(`${subtask.id} 机器核验未通过`)
    const failedChecks = record.verify.checks.filter((check) => check.result !== 'pass')
    if (failedChecks.length > 0) {
      reject(`${subtask.id} 验收没有逐条通过：${failedChecks.map((check) => check.id).join('、')}`)
    }
    if (!record.judge) reject(`${subtask.id} 没有独立评审记录`)
    else if (!record.judge.passed) reject(`${subtask.id} 独立评审未通过`)
  }

  const uniqueBlocked = [...new Set(blocked)]
  return {
    ok: plan.subtasks.length > 0 && uniqueBlocked.length === 0,
    blocked: uniqueBlocked,
    reasons: [...new Set(reasons)],
  }
}

function suspendPlan(plan: Plan, note: string): void {
  const moved = setPlanState(plan, 'paused', note)
  if (!moved.ok) pushNote(plan, `计划状态未能置为 paused：${moved.error.message}`)
}

/** 预算不足的唯一收口：暂停（备注固定、可重复调用不重复刷备注） */
function suspendForBudget(plan: Plan, deps: SchedulerDeps): void {
  if (plan.state === 'running') {
    suspendPlan(plan, BUDGET_PAUSE_NOTE)
  } else if (!plan.notes.some((note) => note.includes(BUDGET_NOTE_MARK))) {
    pushNote(plan, BUDGET_PAUSE_NOTE)
  }
  savePlan(plan, deps)
}

/** 取消时把在途（running/judging/repairing）标 skipped：它们没有完成，绝不能算 done */
function skipInFlight(plan: Plan): string[] {
  const skipped: string[] = []
  for (const subtask of plan.subtasks) {
    const record = plan.records[subtask.id]
    if (!record) continue
    if (record.state !== 'running' && record.state !== 'judging' && record.state !== 'repairing') continue
    const moved = setSubtaskState(plan, subtask.id, 'skipped', { finishedAt: Date.now(), childId: null })
    if (moved.ok) skipped.push(subtask.id)
    else pushNote(plan, `${subtask.id} 取消时未能标记为 skipped：${moved.error.message}`)
  }
  return skipped
}

function finishAsCancelled(plan: Plan, deps: SchedulerDeps): Result<RunSummary, Failure> {
  const skipped = skipInFlight(plan)
  if (skipped.length > 0) pushNote(plan, `已取消：在途子任务标 skipped（${skipped.join('、')}），它们不算完成`)
  suspendPlan(plan, '执行被取消：计划已暂停（可以随时继续）')
  savePlan(plan, deps)
  return ok(buildSummary(plan))
}

/* ── 六、旧证据重放 ───────────────────────────────────────────────── */

/** 把一份旧交卷原文重新解析并核验；解析不出来返回 null（重放失败按"没恢复"处理） */
function reparseEvidence(
  subtask: Subtask,
  text: string,
  deps: SchedulerDeps,
  startedAt: number | null,
): { report: SubtaskReport; verify: VerifyOutcome } | null {
  const parsed = parseEvidence(text, { nonce: subtask.nonce, subtask })
  if (!parsed.ok || !parsed.report) return null
  const verify = verifyReport(subtask, { report: parsed.report, evidenceOk: true }, verificationContext(deps, startedAt))
  return { report: parsed.report, verify }
}

/**
 * 旧证据重放：只对"卡住（blocked）且留有交卷原文"的子任务，用当前解析器重新解析 + 核验。
 * 通过就直接 done，不重跑子代理（省钱，也不会把已经做好的活再做一遍）。
 * skipped 不重放：那是"被取消"，不是"做完了"。
 */
async function replayEvidence(
  plan: Plan,
  deps: SchedulerDeps,
  signal: AbortSignal | undefined,
): Promise<{ recovered: string[]; cancelled: boolean }> {
  const recovered: string[] = []

  for (const subtask of plan.subtasks) {
    if (isAborted(signal)) return { recovered, cancelled: true }
    const record = plan.records[subtask.id]
    if (!record || record.state !== 'blocked') continue
    const text = record.evidenceText
    if (!text || !text.trim()) continue

    const parsed = reparseEvidence(subtask, text, deps, record.startedAt)
    if (!parsed) continue
    const { report, verify } = parsed

    if (!verify.passed) {
      // 重放没通过：把最新核验结论写回（不迁移状态），界面能看到真实缺口
      setSubtaskState(plan, subtask.id, 'blocked', { verify, report })
      continue
    }

    let judge = record.judge
    if (!judge?.passed) {
      const judged = await deps.judge(subtask, report, verify)
      if (isAborted(signal)) {
        setSubtaskState(plan, subtask.id, 'blocked', { verify, report })
        return { recovered, cancelled: true }
      }
      if (!judged.ok) {
        setSubtaskState(plan, subtask.id, 'blocked', { verify, report })
        continue
      }
      judge = judged.value
    }
    if (!judge?.passed) {
      setSubtaskState(plan, subtask.id, 'blocked', { verify, judge, report })
      continue
    }

    const moved = setSubtaskState(plan, subtask.id, 'done', {
      finishedAt: Date.now(),
      childId: null,
      report,
      verify,
      judge,
      failure: null,
    })
    if (moved.ok) {
      clearDirective(plan, subtask)
      recovered.push(subtask.id)
      resumeWaiting(plan)
    }
  }

  return { recovered, cancelled: isAborted(signal) }
}

/**
 * 单个子任务的"已交证据重放"（本次尝试内，不重跑子代理、不重调评审）：
 * 只重新解析 evidenceText 并核验；已有通过的评审结论才算恢复。
 * 这是幂等操作，真正能翻案的是 runPlan 开头的整批重放；
 * 保留它是为了契约口径统一：证据类失败先走重放，而不是立刻重跑模型。
 */
function replayCurrentEvidence(plan: Plan, subtask: Subtask, deps: SchedulerDeps): boolean {
  const record = plan.records[subtask.id]
  if (!record) return false
  const text = record.evidenceText
  if (!text || !text.trim()) return false

  const parsed = reparseEvidence(subtask, text, deps, record.startedAt)
  if (!parsed || !parsed.verify.passed) return false
  const judge = record.judge
  if (!judge?.passed) return false

  const moved = setSubtaskState(plan, subtask.id, 'done', {
    finishedAt: Date.now(),
    childId: null,
    report: parsed.report,
    verify: parsed.verify,
    judge,
    failure: null,
  })
  if (!moved.ok) return false
  clearDirective(plan, subtask)
  resumeWaiting(plan)
  refreshReady(plan)
  savePlan(plan, deps)
  return true
}

/* ── 七、一次尝试：体检 → 派活 → 结算 → 核验 → 评审 ─────────────── */

/** 进入一次尝试：刷新 startedAt（只读核验靠它），并推进到 running */
function enterAttempt(plan: Plan, subtask: Subtask, deps: SchedulerDeps): Result<void, Failure> {
  const record = plan.records[subtask.id]
  if (!record) return fail(failure('PLAN_NOT_FOUND', `计划 ${plan.planId} 里没有子任务 ${subtask.id}`))

  if (record.state === 'pending') {
    const toReady = setSubtaskState(plan, subtask.id, 'ready')
    if (!toReady.ok) return fail(toReady.error)
  }
  if (record.state !== 'running') {
    const moved = setSubtaskState(plan, subtask.id, 'running', {
      attempts: record.attempts + 1,
      // 每次尝试都要刷新开始时间：只读任务用它判断"文件是不是这次被改写的"
      startedAt: Date.now(),
      finishedAt: null,
      childId: null,
      failure: null,
    })
    if (!moved.ok) return fail(moved.error)
  }
  clearDirective(plan, subtask)
  savePlan(plan, deps)
  return ok(undefined)
}

/** 解析交卷并做机器核验；证据块不合规时补一条"证据块不合规"缺口（绝不静默当成没交卷） */
function readSubmission(
  subtask: Subtask,
  deps: SchedulerDeps,
  text: string,
  startedAt: number | null,
): { report: SubtaskReport; verify: VerifyOutcome } {
  const ctx = verificationContext(deps, startedAt)
  const parsed = parseEvidence(text, { nonce: subtask.nonce, subtask })
  if (parsed.ok && parsed.report) {
    return { report: parsed.report, verify: verifyReport(subtask, { report: parsed.report, evidenceOk: true }, ctx) }
  }
  const report = emptySubmission()
  const verify = verifyReport(subtask, { report, evidenceOk: false }, ctx)
  return {
    report,
    verify: {
      ...verify,
      passed: false,
      gaps: [`证据块不合规：${parsed.error || '解析失败'}`, ...verify.gaps].slice(0, 12),
    },
  }
}

/**
 * 核验通过才调评审；调用抛错归一成 judgeError，await 之后立刻查取消。
 * 返回 cancelled 时调用方负责把"已交卷"写回记录再收口。
 */
async function judgeIfVerified(
  subtask: Subtask,
  deps: SchedulerDeps,
  signal: AbortSignal | undefined,
  report: SubtaskReport,
  verify: VerifyOutcome,
): Promise<JudgePhase> {
  if (!verify.passed) return { cancelled: false, judge: null, judgeError: null }
  try {
    const judged = await deps.judge(subtask, report, verify)
    if (isAborted(signal)) return { cancelled: true }
    return { cancelled: false, judge: judged.ok ? judged.value : null, judgeError: judged.ok ? null : judged.error }
  } catch (error) {
    return {
      cancelled: false,
      judge: null,
      judgeError: failure('JUDGE_FAILED', `评审调用异常：${describeError(error).slice(0, 200)}`, {
        retryable: false,
      }),
    }
  }
}

/** 体检失败 → 直接 blocked 用的分型：工具问题停手，需求歧义请用户澄清 */
function preflightDirective(result: Extract<PreflightResult, { ok: false }>): FailureDirective {
  return {
    failureClass: result.kind,
    remedy: result.kind === 'ambiguity' ? 'ask' : 'stop',
    reason: `开工前体检未通过：${result.reason}`,
  }
}

/**
 * 一次尝试：体检 → 派活 → 结算账本 → 收交卷 → 机器核验 →（核验通过才）独立评审。
 * 无论成功/失败/取消/异常，所占额度一定会结算（finally 兜底），不会把预算卡死。
 */
async function runAttempt(
  plan: Plan,
  subtask: Subtask,
  deps: SchedulerDeps,
  signal: AbortSignal | undefined,
  reserved: number,
  brief: string,
  tier: EffortTier,
): Promise<AttemptResult> {
  let settled = false
  const release = (estimatedTokens: number): void => {
    if (settled) return
    settled = true
    releaseReservation(deps.ledger, reserved, estimatedTokens)
  }

  try {
    // 1) 派活前体检：环境/输入/产物目录不对，一次模型调用都不花
    const check = preflight(subtask, deps.verifyContext.cwd)
    if (!check.ok) {
      const directive = preflightDirective(check)
      return {
        kind: 'failed',
        failure: failure('SUBTASK_BLOCKED', directive.reason, { retryable: false }),
        directive,
      }
    }

    const begun = enterAttempt(plan, subtask, deps)
    if (!begun.ok) return { kind: 'failed', failure: begun.error }
    if (isAborted(signal)) return { kind: 'cancelled' }

    const record = plan.records[subtask.id]
    const startedAt = record?.startedAt ?? null
    const attemptNo = record?.attempts ?? 1

    // 本轮的实际推理等级：按传入的档位算（起跑档/升档档/返修档），写进记录并透传给 executor
    const effort = effortForTierAt(tier, deps)
    if (record) {
      record.effortUsed = effort
      record.effortFallback = false
    }
    savePlan(plan, deps)

    let output: Result<ExecutorRunOutput, Failure>
    try {
      output = await deps.executor.run({
        subtask,
        brief,
        attempt: attemptNo,
        effort,
        ...(signal ? { signal } : {}),
        onChildStart: (childId: string) => {
          const current = plan.records[subtask.id]
          if (current) current.childId = childId
          savePlan(plan, deps)
        },
      })
    } catch (error) {
      return {
        kind: 'failed',
        failure: failure('SUBTASK_FAILED', `派活异常：${describeError(error).slice(0, 200)}`, { retryable: false }),
      }
    }

    // await 之后第一件事：按实测（子代理只能估算）结算占额，并把估算写进记录（界面能看见）
    const spent = output.ok ? Math.max(0, Math.floor(output.value.estimatedTokens)) : 0
    release(spent)
    const spentRecord = plan.records[subtask.id]
    if (spentRecord && spent > 0) spentRecord.estimatedTokens += spent

    // 宿主拒绝了推理等级参数：如实标记"已回退"，这本身不判失败
    if (output.ok && output.value.effortFallback === true) {
      if (spentRecord) spentRecord.effortFallback = true
      pushNote(plan, `${subtask.id} 宿主不支持推理等级 ${effort}，已去掉该参数回退为继承值（不判失败）`)
      savePlan(plan, deps)
    }

    if (isAborted(signal)) return { kind: 'cancelled' }
    if (!output.ok) {
      if (output.error.code === 'CANCELLED' && isAborted(signal)) return { kind: 'cancelled' }
      return { kind: 'failed', failure: output.error }
    }

    const submitted = setSubtaskState(plan, subtask.id, 'judging', { childId: null, finishedAt: null, failure: null })
    if (!submitted.ok) return { kind: 'failed', failure: submitted.error }

    const text = output.value.text
    const { report, verify } = readSubmission(subtask, deps, text, startedAt)

    if (isAborted(signal)) {
      setSubtaskState(plan, subtask.id, 'judging', { report, verify, evidenceText: text })
      return { kind: 'cancelled' }
    }

    const phase = await judgeIfVerified(subtask, deps, signal, report, verify)
    if (phase.cancelled) {
      setSubtaskState(plan, subtask.id, 'judging', { report, verify, evidenceText: text })
      return { kind: 'cancelled' }
    }

    setSubtaskState(plan, subtask.id, 'judging', {
      report,
      verify,
      judge: phase.judge,
      evidenceText: text,
      failure: null,
    })
    savePlan(plan, deps)
    return { kind: 'submitted', report, verify, judge: phase.judge, judgeError: phase.judgeError }
  } finally {
    // 任何异常路径都不让占额泄漏（预算闸门不会被一次异常永久卡死）
    release(0)
  }
}

/* ── 八、失败分型 → 处置 ──────────────────────────────────────────── */

/**
 * 这次失败有没有"质量缺口"证据。两个信号满足任意一个即可：
 *   - 机器核验没过（它一定带具体缺口：证据不合规/产物不存在/验收没过…）；
 *   - 独立评审给的分低于 80（分数低 = 质量真的不够，哪怕它嘴上说通过）。
 * 两者都没有（例如评审只是调用失败、或评审 85 分判不通过）→ 不升档，交给返修。
 */
function gapSignals(verify: VerifyOutcome, judge: JudgeOutcome | null): string[] {
  const signals: string[] = []
  if (!verify.passed) {
    const first = verify.gaps.find((gap) => gap.trim())
    signals.push(first ? `核验有真缺口：${first.trim().slice(0, 80)}` : '核验未通过（有真缺口）')
  }
  if (judge && judge.score < SCORE_FLOOR) {
    signals.push(`评审只给 ${judge.score} 分（低于 ${SCORE_FLOOR}）`)
  }
  return signals
}

/**
 * 分型的"可执行化"：
 *   - evidence 只有在"确实有可重放的旧证据（能解析出报告）"时才按证据类处理；
 *     交上来的东西根本解析不出证据块（例如一句"我做完了，没有证据块"），那不是格式问题，
 *     而是子代理没交出可核验的成果——按推理/交卷质量不足处理，允许升档。
 *   - 其它分型原样返回。
 */
function effectiveClassification(
  subtask: Subtask,
  plan: Plan,
  signals: { failure?: Failure | null; verify?: VerifyOutcome | null; judge?: JudgeOutcome | null },
): FailureDirective {
  const classified = directiveOf(
    classifyFailure({
      ...(signals.failure ? { failure: signals.failure } : {}),
      ...(signals.verify ? { verify: signals.verify } : {}),
      ...(signals.judge ? { judge: signals.judge } : {}),
    }),
  )
  if (classified.failureClass !== 'evidence') return classified

  const text = plan.records[subtask.id]?.evidenceText
  const parsed = text && text.trim() ? parseEvidence(text, { nonce: subtask.nonce, subtask }) : null
  if (parsed?.ok && parsed.report) return classified

  return {
    failureClass: 'reasoning',
    remedy: 'escalate',
    reason: `证据块无法重放（没有可解析的旧证据），按推理/交卷质量不足处理：${classified.reason}`,
  }
}

/**
 * 是否允许升档：
 *   - 这次失败必须有质量缺口（核验缺口 或 评审 <80），没有就不升；
 *   - 从未升过档（escalations<1）；
 *   - 档位来源必须是显式定档（rule/model/manual/escalated/economy）；
 *     兜底档 fallback 保持既有行为：只返修、不升档，避免改变旧计划的执行次数；
 *   - 还能再升一档（light→heavy、heavy→critical，critical 封顶）；
 *   - uniform（adaptiveEffort=false）或自适应关闭时不升档（本来就统一最高档）。
 */
function escalationAllowed(
  plan: Plan,
  subtask: Subtask,
  deps: SchedulerDeps,
  signals: readonly string[],
  fromTier: EffortTier,
): boolean {
  if (signals.length === 0) return false
  const record = plan.records[subtask.id]
  if (!record) return false
  if ((record.escalations ?? 0) >= 1) return false
  if (subtask.effortTier === undefined) return false
  const source = subtask.effortSource
  if (source === undefined || !ESCALATION_SOURCES.includes(source)) return false
  if (deps.adaptiveEffort === false) return false
  if (effortPolicy(deps).enabled === false) return false
  return escalateTier(fromTier) !== null
}

/** 升档并额外重试一次（只在 reasoning 分型下调用） */
async function escalateOnce(
  plan: Plan,
  subtask: Subtask,
  deps: SchedulerDeps,
  signal: AbortSignal | undefined,
  evidence: VerdictEvidence,
  fromTier: EffortTier,
): Promise<RetryOutcome> {
  const signals = gapSignals(evidence.verify, evidence.judge)
  if (!escalationAllowed(plan, subtask, deps, signals, fromTier)) return { kind: 'skipped' }
  const record = plan.records[subtask.id]
  if (!record) return { kind: 'skipped' }
  const next = escalateTier(fromTier)
  if (!next) return { kind: 'skipped' }

  // 升档重试需要额外预算：预算不足只暂停问用户，绝不降档、绝不超支
  const estimate = estimateRunTokens(subtask)
  if (!deps.ledger.canAfford(estimate)) {
    recordBlocked(
      plan,
      subtask,
      deps,
      failure('PLAN_BUDGET_EXCEEDED', '预算不足（未降档）：升档重试需要额外预算，已暂停等用户决定', { retryable: false }),
      evidence.gaps,
      '',
      budgetDirective('升档重试需要额外预算，只能暂停等用户'),
    )
    suspendForBudget(plan, deps)
    return { kind: 'closed' }
  }

  const policy = effortPolicy(deps)
  subtask.effortTier = next
  subtask.effortSource = 'escalated'
  const reason =
    typeof subtask.effortReason === 'string' && subtask.effortReason.trim()
      ? subtask.effortReason.trim()
      : '（未记录定档理由）'
  subtask.effortReason = `${reason}；未通过后自动升档：${fromTier} → ${next}（质量优先）`
  record.escalations = (record.escalations ?? 0) + 1
  pushNote(
    plan,
    `${subtask.id} 未通过（${signals.slice(0, 2).join('；')}）：难度档 ${fromTier} → ${next}（推理等级 ${effortForTier(fromTier, policy)} → ${effortForTier(next, policy)}），额外重试一次`,
  )

  // 状态机只能 judging → repairing → running：用 repairing 作为"这次额外重试"的载体（不增加 repairs 计数）
  if (record.state !== 'repairing') {
    const moved = setSubtaskState(plan, subtask.id, 'repairing', { finishedAt: null, failure: null })
    if (!moved.ok) {
      recordBlocked(plan, subtask, deps, moved.error, evidence.gaps)
      return { kind: 'closed' }
    }
  }
  savePlan(plan, deps)
  if (isAborted(signal)) {
    recordSkipped(plan, subtask, deps)
    return { kind: 'closed' }
  }
  deps.ledger.reserve(estimate)

  const retried = await runAttempt(
    plan,
    subtask,
    deps,
    signal,
    estimate,
    briefForAttempt(plan, deps, subtask, evidence.gaps),
    next,
  )
  if (retried.kind === 'cancelled' || isAborted(signal)) {
    recordSkipped(plan, subtask, deps)
    return { kind: 'closed' }
  }
  if (retried.kind === 'failed') {
    const directive = retried.directive ?? directiveOf(classifyFailure({ failure: retried.failure }))
    recordBlocked(plan, subtask, deps, retried.failure, evidence.gaps, '升档重试没有完成', directive)
    return { kind: 'closed' }
  }
  if (retried.verify.passed && retried.judge?.passed) {
    recordDone(plan, subtask, retried.report, retried.verify, retried.judge, deps)
    return { kind: 'closed' }
  }
  // 升档重试也没过：把结论交回调用方，让返修（如果还有额度）继续
  return {
    kind: 'failed',
    verify: retried.verify,
    judge: retried.judge,
    judgeError: retried.judgeError,
    gaps: distinctGaps([...evidence.gaps, ...attemptGaps(retried)]),
  }
}

/**
 * 工具/环境类失败：同档重试一次（绝不升档）。
 * 任务书追加"换工具/换数据源"提示；状态机同样借 repairing→running 承载，不占返修额度。
 * 预算不足只暂停（与升档重试同一口径），绝不偷偷降档。
 */
async function retryToolOnce(
  plan: Plan,
  subtask: Subtask,
  deps: SchedulerDeps,
  signal: AbortSignal | undefined,
  evidence: VerdictEvidence,
  tier: EffortTier,
): Promise<RetryOutcome> {
  const record = plan.records[subtask.id]
  if (!record) return { kind: 'skipped' }
  const estimate = estimateRunTokens(subtask)
  if (!deps.ledger.canAfford(estimate)) {
    recordBlocked(
      plan,
      subtask,
      deps,
      failure('PLAN_BUDGET_EXCEEDED', '预算不足（未降档）：同档重试需要额外预算，已暂停等用户决定', { retryable: false }),
      evidence.gaps,
      '',
      budgetDirective('同档重试需要额外预算，只能暂停等用户'),
    )
    suspendForBudget(plan, deps)
    return { kind: 'closed' }
  }

  if (record.state !== 'repairing') {
    const moved = setSubtaskState(plan, subtask.id, 'repairing', { finishedAt: null, failure: null })
    if (!moved.ok) {
      recordBlocked(plan, subtask, deps, moved.error, evidence.gaps)
      return { kind: 'closed' }
    }
  }
  pushNote(
    plan,
    `${subtask.id} 工具/环境类失败：同档重试一次（不升档，推理等级仍是 ${effortForTierAt(tier, deps)}），任务书要求换工具/换数据源`,
  )
  savePlan(plan, deps)
  if (isAborted(signal)) {
    recordSkipped(plan, subtask, deps)
    return { kind: 'closed' }
  }
  deps.ledger.reserve(estimate)

  const brief = `${briefForAttempt(plan, deps, subtask, evidence.gaps)}\n\n${TOOL_RETRY_HINT}`
  const retried = await runAttempt(plan, subtask, deps, signal, estimate, brief, tier)
  if (retried.kind === 'cancelled' || isAborted(signal)) {
    recordSkipped(plan, subtask, deps)
    return { kind: 'closed' }
  }
  if (retried.kind === 'failed') {
    const directive = retried.directive ?? directiveOf(classifyFailure({ failure: retried.failure }))
    recordBlocked(plan, subtask, deps, retried.failure, evidence.gaps, '同档重试没有完成', directive)
    return { kind: 'closed' }
  }
  if (retried.verify.passed && retried.judge?.passed) {
    recordDone(plan, subtask, retried.report, retried.verify, retried.judge, deps)
    return { kind: 'closed' }
  }
  return {
    kind: 'failed',
    verify: retried.verify,
    judge: retried.judge,
    judgeError: retried.judgeError,
    gaps: distinctGaps([...evidence.gaps, ...attemptGaps(retried)]),
  }
}

/* ── 九、结论落账：done / blocked / skipped ──────────────────────── */

function failureOfVerdict(
  subtask: Subtask,
  verify: VerifyOutcome,
  judge: JudgeOutcome | null,
  judgeError: Failure | null,
  fallback: string,
): Failure {
  const suffix = fallback ? `（${fallback}）` : ''
  if (judgeError) return failure('JUDGE_FAILED', `独立评审没有做成：${judgeError.message}${suffix}`, { retryable: false })
  if (!verify.passed) return failure('VERIFY_FAILED', `机器核验未通过${suffix}`, { retryable: false })
  if (judge && !judge.passed) {
    return failure('JUDGE_FAILED', `独立评审未通过：${judge.reason || '未给出理由'}${suffix}`, { retryable: false })
  }
  return failure('VERIFY_FAILED', `子任务 ${subtask.id} 没有通过核验${suffix}`, { retryable: false })
}

function recordDone(
  plan: Plan,
  subtask: Subtask,
  report: SubtaskReport,
  verify: VerifyOutcome,
  judge: JudgeOutcome,
  deps: SchedulerDeps,
): void {
  const moved = setSubtaskState(plan, subtask.id, 'done', {
    finishedAt: Date.now(),
    childId: null,
    report,
    verify,
    judge,
    failure: null,
  })
  if (!moved.ok) {
    // 状态机不允许 → 绝不能假装完成：如实标 blocked 并记录原因
    pushNote(plan, `${subtask.id} 未能标记为 done：${moved.error.message}`)
    const record = plan.records[subtask.id]
    if (record && record.state !== 'done') {
      setSubtaskState(plan, subtask.id, 'blocked', { finishedAt: Date.now(), failure: moved.error })
      markDownstreamWaiting(plan, unfinishedIds(plan))
    }
    savePlan(plan, deps)
    return
  }
  clearDirective(plan, subtask)
  // 上游完成：把等它的下游放回 pending，再重算就绪
  resumeWaiting(plan)
  refreshReady(plan)
  savePlan(plan, deps)
}

function recordSkipped(plan: Plan, subtask: Subtask, deps: SchedulerDeps): void {
  const record = plan.records[subtask.id]
  if (!record || record.state === 'done' || record.state === 'blocked' || record.state === 'skipped') {
    savePlan(plan, deps)
    return
  }
  const moved = setSubtaskState(plan, subtask.id, 'skipped', { finishedAt: Date.now(), childId: null })
  if (!moved.ok) pushNote(plan, `${subtask.id} 取消时未能标记为 skipped：${moved.error.message}`)
  savePlan(plan, deps)
}

function recordBlocked(
  plan: Plan,
  subtask: Subtask,
  deps: SchedulerDeps,
  reason: Failure,
  gaps: readonly string[],
  prefix = '',
  directive?: FailureDirective,
): void {
  const record = plan.records[subtask.id]
  if (!record) {
    savePlan(plan, deps)
    return
  }
  // 已经完成的绝不改写成失败（状态机也不允许）
  if (record.state === 'done') return

  const detail = distinctGaps(gaps).slice(0, 4).join('；')
  const message = `${prefix ? `${prefix}：` : ''}${reason.message}${detail ? `（缺口：${detail}）` : ''}`
  const payload = failure(reason.code, message, { retryable: false })
  const moved = setSubtaskState(plan, subtask.id, 'blocked', {
    finishedAt: Date.now(),
    childId: null,
    failure: payload,
  })
  if (!moved.ok) pushNote(plan, `${subtask.id} 未能标记为 blocked：${moved.error.message}`)
  // 失败分型与补救：只有真的被标成 blocked 才写入（done 绝不挂失败痕迹）
  if (moved.ok && directive) {
    writeDirective(plan, subtask, directive)
    noteDirective(plan, subtask, directive)
  }
  // 失败隔离：下游等待，不连坐成"自己的错"
  markDownstreamWaiting(plan, unfinishedIds(plan))
  savePlan(plan, deps)
}

/** recordBlocked 的兜底版本：审计/状态机异常也不能让整批派活崩掉 */
function safelyBlock(
  plan: Plan,
  subtask: Subtask,
  deps: SchedulerDeps,
  reason: Failure,
  gaps: readonly string[],
): void {
  try {
    recordBlocked(plan, subtask, deps, reason, gaps)
  } catch (error) {
    pushNote(plan, `${subtask.id} 标记 blocked 失败：${describeError(error).slice(0, 120)}`)
  }
}

/* ── 十、任务书 ───────────────────────────────────────────────────── */

function fallbackBrief(subtask: Subtask): string {
  const acceptance = subtask.acceptance.map((item) => `${item.id}: ${item.text}`).join('\n') || '（没有验收项）'
  const inputs = subtask.inputs.join('、') || '（无）'
  return [
    `【子任务】${subtask.id} ${subtask.title}`,
    `【目标】${subtask.goal}`,
    `【输入】${inputs}`,
    `【主产物】${subtask.deliverable}`,
    `【验收】\n${acceptance}`,
    '【纪律】只做本子任务；读写边界内操作；不许编造；必须交卷。',
    '【证据协议】在最终答复末尾输出证据块，暗号必须原样带回：',
    `<<<WP-EVIDENCE nonce=${subtask.nonce}>>>`,
    'status: done',
    'summary: 一句话结论',
    'acceptance:',
    `${subtask.acceptance[0]?.id ?? 'A1'}: pass | 文件路径 + 关键数字/命令输出摘要`,
    'artifacts:',
    '- path: 相对或绝对路径 | bytes: 字节数 | sha256: 64位hex或留空',
    'commands:',
    '- cmd: 命令 | exit: 退出码',
    '<<<END-WP-EVIDENCE>>>',
  ].join('\n')
}

function briefForAttempt(plan: Plan, deps: SchedulerDeps, subtask: Subtask, gaps: readonly string[]): string {
  let provided: string | undefined
  try {
    provided = deps.buildBrief?.(subtask, gaps)
  } catch (error) {
    // service 的任务书拼装异常不能拖垮整批派活：退回内置任务书，并写进备注（可见降级）
    pushNote(plan, `${subtask.id} 任务书拼装异常，已改用内置任务书：${describeError(error).slice(0, 120)}`)
    provided = undefined
  }
  if (typeof provided === 'string' && provided.trim()) return provided
  const base = fallbackBrief(subtask)
  return gaps.length > 0 ? buildRepairBrief(base, gaps) : base
}

/* ── 十一、单个子任务的完整处理 ──────────────────────────────────── */

/**
 * 初次尝试之后仍没过：先按分型决定第一步（升档 / 同档换工具 / 重放证据 / 停手），
 * 再走原有返修；两条路都走不通就如实 blocked。
 */
async function continueAfterFailure(
  plan: Plan,
  subtask: Subtask,
  deps: SchedulerDeps,
  signal: AbortSignal | undefined,
  first: SubmittedAttempt,
): Promise<void> {
  let gaps = attemptGaps(first)
  let verdict: VerdictEvidence = { verify: first.verify, judge: first.judge, judgeError: first.judgeError, gaps }
  // 首次尝试的档位：起跑档（可能低于计划档）。升档从这里往上走一档。
  const firstTier = startTierOf(subtask, deps)

  let directive = effectiveClassification(subtask, plan, {
    failure: first.judgeError,
    verify: first.verify,
    judge: first.judge,
  })
  writeDirective(plan, subtask, directive)
  noteDirective(plan, subtask, directive)
  savePlan(plan, deps)

  // 预算/取消/超时：只暂停问用户（绝不降档）
  if (directive.failureClass === 'budget') {
    recordBlocked(
      plan,
      subtask,
      deps,
      failure('PLAN_BUDGET_EXCEEDED', `预算/取消/超时类失败：${directive.reason}`, { retryable: false }),
      gaps,
      '',
      directive,
    )
    suspendForBudget(plan, deps)
    return
  }
  // 需求歧义：停手请用户澄清，不猜着做、也不升档
  if (directive.failureClass === 'ambiguity') {
    pushNote(plan, `${subtask.id} 需要用户澄清后才能继续：${directive.reason}`)
    recordBlocked(
      plan,
      subtask,
      deps,
      failureOfVerdict(subtask, first.verify, first.judge, first.judgeError, '需求歧义'),
      gaps,
      '',
      directive,
    )
    return
  }
  // 拿不准：安全默认停手（不自动升档，也不额外烧钱）
  if (directive.failureClass === 'unknown') {
    recordBlocked(
      plan,
      subtask,
      deps,
      failureOfVerdict(subtask, first.verify, first.judge, first.judgeError, directive.reason),
      gaps,
      '',
      directive,
    )
    return
  }

  let allowEscalate = directive.failureClass === 'reasoning'

  // 工具/环境类：同档重试一次（任务书追加换工具提示），绝不升档
  if (directive.failureClass === 'tool') {
    const retried = await retryToolOnce(plan, subtask, deps, signal, verdict, firstTier)
    if (retried.kind === 'closed') return
    if (isAborted(signal)) {
      recordSkipped(plan, subtask, deps)
      return
    }
    if (retried.kind === 'failed') {
      verdict = { verify: retried.verify, judge: retried.judge, judgeError: retried.judgeError, gaps: retried.gaps }
      gaps = retried.gaps
      const again = effectiveClassification(subtask, plan, {
        failure: retried.judgeError,
        verify: retried.verify,
        judge: retried.judge,
      })
      directive = again.failureClass === 'tool' ? { ...again, remedy: 'retry-tool' } : again
      writeDirective(plan, subtask, directive)
      savePlan(plan, deps)
    }
    allowEscalate = false
  }

  // 证据类：先重放已交证据（不重跑子代理）；恢复不了再进原有返修，但不升档
  if (directive.failureClass === 'evidence') {
    if (replayCurrentEvidence(plan, subtask, deps)) {
      pushNote(plan, `${subtask.id} 已交证据重放核验通过（没有重跑子代理）`)
      return
    }
    pushNote(plan, `${subtask.id} 证据类失败：已尝试重放旧证据（未恢复），转返修且不升档（${REMEDY_LABEL.replay}）`)
    allowEscalate = false
  }

  // 推理不足：升一档，额外重试一次（最多 1 次，既有规则保留）
  if (allowEscalate) {
    const escalated = await escalateOnce(plan, subtask, deps, signal, verdict, firstTier)
    if (escalated.kind === 'closed') return
    if (escalated.kind === 'failed') {
      // 升档重试也没过：结论与缺口换成这一次的，继续走返修
      verdict = {
        verify: escalated.verify,
        judge: escalated.judge,
        judgeError: escalated.judgeError,
        gaps: escalated.gaps,
      }
      gaps = escalated.gaps
    }
  }
  if (isAborted(signal)) {
    recordSkipped(plan, subtask, deps)
    return
  }

  const record = plan.records[subtask.id]
  const repairs = record?.repairs ?? 0
  const estimate = estimateRunTokens(subtask)
  const budgetOk = deps.ledger.canAfford(estimate)
  const decision = decideRepair({
    repairs,
    maxRepairs: deps.maxRepairs,
    // 同步查额：与随后的 reserve 在同一个同步片段里
    budgetOk,
    verify: verdict.verify,
    judge: verdict.judge,
  })

  if (!decision.repair) {
    // 预算不足是"暂停问用户"，不是"这个子任务做错了"
    if (!budgetOk && gaps.length > 0 && repairs < deps.maxRepairs) {
      recordBlocked(
        plan,
        subtask,
        deps,
        failure('PLAN_BUDGET_EXCEEDED', '预算不足（未降档）：返修需要额外预算，已暂停等用户决定', { retryable: false }),
        gaps,
        '',
        budgetDirective('返修需要额外预算，只能暂停等用户'),
      )
      suspendForBudget(plan, deps)
      return
    }
    recordBlocked(
      plan,
      subtask,
      deps,
      failureOfVerdict(subtask, verdict.verify, verdict.judge, verdict.judgeError, decision.reason),
      gaps,
      '',
      directive,
    )
    return
  }

  const moved = setSubtaskState(plan, subtask.id, 'repairing', {
    repairs: repairs + 1,
    finishedAt: null,
    failure: null,
  })
  if (!moved.ok) {
    recordBlocked(plan, subtask, deps, moved.error, gaps, '', directive)
    return
  }
  pushNote(plan, `${subtask.id} 未通过核验/评审，开始第 ${repairs + 1} 次返修：${decision.gaps.slice(0, 2).join('；')}`)
  savePlan(plan, deps)
  if (isAborted(signal)) {
    recordSkipped(plan, subtask, deps)
    return
  }

  if (!deps.ledger.canAfford(estimate)) {
    recordBlocked(
      plan,
      subtask,
      deps,
      failure('PLAN_BUDGET_EXCEEDED', '预算不足（未降档）：无法返修，已暂停等用户决定', { retryable: false }),
      gaps,
      '',
      budgetDirective('返修需要额外预算，只能暂停等用户'),
    )
    suspendForBudget(plan, deps)
    return
  }
  deps.ledger.reserve(estimate)

  // 返修用计划档（不是起跑档）：已经把便宜档试过了，返修要拿出计划的完整实力
  const repaired = await runAttempt(
    plan,
    subtask,
    deps,
    signal,
    estimate,
    briefForAttempt(plan, deps, subtask, decision.gaps),
    plannedTier(subtask),
  )
  if (repaired.kind === 'cancelled' || isAborted(signal)) {
    recordSkipped(plan, subtask, deps)
    return
  }
  if (repaired.kind === 'failed') {
    const failedDirective = repaired.directive ?? directiveOf(classifyFailure({ failure: repaired.failure }))
    recordBlocked(plan, subtask, deps, repaired.failure, gaps, '返修没有完成', failedDirective)
    return
  }
  if (repaired.verify.passed && repaired.judge?.passed) {
    recordDone(plan, subtask, repaired.report, repaired.verify, repaired.judge, deps)
    return
  }

  const repairGaps = distinctGaps([...decision.gaps, ...attemptGaps(repaired)])
  const afterDirective = effectiveClassification(subtask, plan, {
    failure: repaired.judgeError,
    verify: repaired.verify,
    judge: repaired.judge,
  })
  writeDirective(plan, subtask, afterDirective)
  savePlan(plan, deps)

  // 返修也没过：只有"推理不足"才允许再给一次升档重试；工具/证据类到此为止
  if (afterDirective.failureClass === 'reasoning') {
    const afterRepair = await escalateOnce(
      plan,
      subtask,
      deps,
      signal,
      {
        verify: repaired.verify,
        judge: repaired.judge,
        judgeError: repaired.judgeError,
        gaps: repairGaps,
      },
      plannedTier(subtask),
    )
    if (afterRepair.kind === 'closed') return
    if (isAborted(signal)) {
      recordSkipped(plan, subtask, deps)
      return
    }
    if (afterRepair.kind === 'failed') {
      recordBlocked(
        plan,
        subtask,
        deps,
        failureOfVerdict(subtask, afterRepair.verify, afterRepair.judge, afterRepair.judgeError, '升档重试后仍未通过'),
        distinctGaps([...repairGaps, ...afterRepair.gaps]),
        '升档重试后仍未通过',
        afterDirective,
      )
      return
    }
  }

  recordBlocked(
    plan,
    subtask,
    deps,
    failureOfVerdict(subtask, repaired.verify, repaired.judge, repaired.judgeError, '返修后仍未通过'),
    repairGaps,
    '返修后仍未通过',
    afterDirective,
  )
}

/** 首次尝试失败（没交卷 / 体检没过）的落账：分型、blocked、预算类再暂停 */
function recordFailedAttempt(plan: Plan, subtask: Subtask, deps: SchedulerDeps, result: FailedAttempt): void {
  const directive = result.directive ?? directiveOf(classifyFailure({ failure: result.failure }))
  recordBlocked(plan, subtask, deps, result.failure, [], '', directive)
  if (directive.failureClass === 'budget') suspendForBudget(plan, deps)
}

async function runOneSubtask(
  plan: Plan,
  subtask: Subtask,
  deps: SchedulerDeps,
  signal: AbortSignal | undefined,
  reserved: number,
): Promise<void> {
  try {
    const first = await runAttempt(
      plan,
      subtask,
      deps,
      signal,
      reserved,
      briefForAttempt(plan, deps, subtask, []),
      startTierOf(subtask, deps),
    )
    if (first.kind === 'cancelled' || isAborted(signal)) {
      recordSkipped(plan, subtask, deps)
      return
    }
    // 派活本身失败（体检不过/超时/取消/宿主拒绝）：没有交卷可返修，按分型如实 blocked
    if (first.kind === 'failed') {
      recordFailedAttempt(plan, subtask, deps, first)
      return
    }
    if (first.verify.passed && first.judge?.passed) {
      recordDone(plan, subtask, first.report, first.verify, first.judge, deps)
      return
    }
    await continueAfterFailure(plan, subtask, deps, signal, first)
  } catch (error) {
    // 调度层异常不能崩掉整个计划：如实标 blocked，并写清是"调度异常"
    recordBlocked(
      plan,
      subtask,
      deps,
      failure('UNEXPECTED', `调度异常：${describeError(error).slice(0, 200)}`, { retryable: false }),
      [],
    )
  }
}

/* ── 十二、并发一轮 ───────────────────────────────────────────────── */

/**
 * 跑一轮：先放回可恢复的 waiting、重算就绪，然后在同一个同步片段里"查额 + 占额"。
 * 返回本轮占到的数量（0 表示没有可派活的了）与本轮是否撞到预算上限。
 */
async function runRound(
  plan: Plan,
  deps: SchedulerDeps,
  signal: AbortSignal | undefined,
  concurrency: number,
): Promise<WaveResult> {
  resumeWaiting(plan)
  refreshReady(plan)
  const ready = readySubtasks(plan.subtasks, plan.records)
  if (ready.length === 0) return { reserved: 0, budgetLimited: false }

  const slots: Array<{ subtask: Subtask; estimate: number }> = []
  let budgetLimited = false
  for (const subtask of ready) {
    if (slots.length >= concurrency) break
    const estimate = estimateRunTokens(subtask)
    // 同一个同步片段里"查 + 占"：并发下下一个子任务再查时能看到这笔占额
    if (!deps.ledger.canAfford(estimate)) {
      budgetLimited = true
      break
    }
    deps.ledger.reserve(estimate)
    slots.push({ subtask, estimate })
  }
  if (slots.length === 0) return { reserved: 0, budgetLimited }

  await Promise.all(
    slots.map(async (item) => {
      try {
        await runOneSubtask(plan, item.subtask, deps, signal, item.estimate)
      } catch (error) {
        // 最后一道防线：runOneSubtask 内部已尽量兜底，这里继续兜住"编程异常"，绝不整批崩掉
        safelyBlock(
          plan,
          item.subtask,
          deps,
          failure('UNEXPECTED', `调度异常：${describeError(error).slice(0, 200)}`, { retryable: false }),
          [],
        )
      }
    }),
  )
  return { reserved: slots.length, budgetLimited }
}

/* ── 十三、跑完整份计划 ───────────────────────────────────────────── */

/** 开跑前的状态闸门：返回 null 表示可以继续，否则返回该直接交回的失败 */
function gateBeforeRun(plan: Plan): Failure | null {
  if (plan.state === 'cancelled') {
    return failure('PLAN_STATE_INVALID', `计划 ${plan.planId} 已取消，不能再执行`)
  }
  if (plan.subtasks.length === 0) return failure('PLAN_STATE_INVALID', '计划没有子任务，无法执行')
  if (plan.state === 'draft' || plan.state === 'awaiting-confirm') {
    return failure(
      'PLAN_NOT_READY',
      plan.state === 'draft' ? '计划还是草稿，不能直接执行' : '计划还在等待用户确认，不能直接执行',
    )
  }
  return null
}

/** 收尾时把"谁在等、谁自己失败"写成一句人话 */
function blockedNote(plan: Plan, final: FinalizeResult): string {
  const { blocked: blockedIds, waiting: waitingIds } = stuckLists(plan)
  const parts: string[] = []
  if (blockedIds.length > 0) parts.push(`自身失败：${blockedIds.join('、')}`)
  if (waitingIds.length > 0) parts.push(`在等上游：${waitingIds.join('、')}`)
  if (parts.length === 0) parts.push(`终检未通过：${final.reasons.slice(0, 4).join('；')}`)
  return `执行结束但没有全部完成（${parts.join('；')}）`
}

/**
 * 跑完整份计划。
 * 顺序：running → 旧证据重放 → 复位可重试 → 就绪 → 并发执行（失败隔离）→ 终检。
 * 返回 ok(RunSummary) 表示"这一轮正常结束"（可能是 done/paused/blocked），
 * 返回 fail 仅表示计划根本无法开跑（已取消/没有子任务/状态不允许）。
 */
export async function runPlan(
  plan: Plan,
  deps: SchedulerDeps,
  options: RunOptions = {},
): Promise<Result<RunSummary, Failure>> {
  const signal = options.signal ?? deps.signal

  if (plan.state === 'done') return ok(buildSummary(plan))
  const gated = gateBeforeRun(plan)
  if (gated) return fail(gated)

  if (isAborted(signal)) {
    // 还没开跑就取消：也按"取消 → 暂停"收口（先合法进入 running，再暂停，状态机不跳步）
    if (plan.state !== 'running') setPlanState(plan, 'running', '执行前已被取消')
    return finishAsCancelled(plan, deps)
  }

  if (plan.state !== 'running') {
    const moved = setPlanState(plan, 'running', '开始执行计划')
    if (!moved.ok) return fail(moved.error)
  }
  savePlan(plan, deps)

  // 1) 先重放旧证据：解析器修好/上游恢复后，已经交过卷的活不必重跑
  const replayed = await replayEvidence(plan, deps, signal)
  if (replayed.cancelled) return finishAsCancelled(plan, deps)
  if (replayed.recovered.length > 0) {
    pushNote(plan, `旧证据重放：${replayed.recovered.join('、')} 用已交证据重新核验通过，没有重跑子代理`)
    resumeWaiting(plan)
    savePlan(plan, deps)
  }

  // 2) 复位可重试（skipped/blocked/waiting → pending），再重算就绪
  const reset = resetRetryableSubtasks(plan)
  if (reset > 0) pushNote(plan, `恢复执行：${reset} 个未完成子任务放回待执行`)
  resumeWaiting(plan)
  refreshReady(plan)
  savePlan(plan, deps)

  // 3) 主循环：并发派活（同步占额 → await → 结算 → 失败隔离）
  const concurrency = Math.max(1, Math.min(CONCURRENCY_CAP, Math.floor(deps.concurrency || 1)))
  const roundLimit = plan.subtasks.length * ROUND_BASE + ROUND_EXTRA
  let rounds = 0
  let budgetLimited = false

  while (!isAborted(signal) && plan.state === 'running' && rounds < roundLimit) {
    rounds += 1
    const round = await runRound(plan, deps, signal, concurrency)
    if (round.budgetLimited) budgetLimited = true
    if (round.reserved === 0) break
    if (isAborted(signal)) break
    // 运行中预算不足会由子任务内部暂停计划：不要再继续派活（更不许偷偷降档）
    if (plan.state !== 'running') break
    savePlan(plan, deps)
  }

  if (isAborted(signal)) return finishAsCancelled(plan, deps)
  if (rounds >= roundLimit) pushNote(plan, '调度达到轮数上限，按当前进度收尾（避免死循环空转）')

  // 4) 收尾：失败隔离一遍（谁在等、谁自己失败），再重算就绪
  markDownstreamWaiting(plan, unfinishedIds(plan))
  resumeWaiting(plan)
  refreshReady(plan)
  savePlan(plan, deps)

  // 5) 预算不足：只暂停（备注固定），绝不降档、绝不超支
  if (budgetLimited && !allSubtasksDone(plan) && plan.state === 'running') suspendForBudget(plan, deps)
  // 子任务内部已经因预算暂停：保持 paused，不要被后面的 blocked 收口覆盖
  if (plan.state === 'paused' && !allSubtasksDone(plan)) {
    savePlan(plan, deps)
    return ok(buildSummary(plan))
  }

  // 6) 终检：只有全部 done 且核验 + 评审都通过才允许 done
  const final = finalizePlan(plan)
  if (final.ok) {
    const moved = setPlanState(plan, 'done', '全部子任务通过机器核验与独立评审')
    if (!moved.ok) pushNote(plan, `计划状态未能置为 done：${moved.error.message}`)
    savePlan(plan, deps)
    return ok(buildSummary(plan))
  }

  const note = blockedNote(plan, final)
  const moved = setPlanState(plan, 'blocked', note)
  if (!moved.ok) pushNote(plan, `计划状态未能置为 blocked：${moved.error.message}`)
  savePlan(plan, deps)
  return ok(buildSummary(plan))
}
