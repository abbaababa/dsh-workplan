// 调度核心（9.1.0 第五次全量重写）：把计划真正跑完，并保证"没做完的绝不算完成"。
//
// 本版行为与第四次完全一致，核心升级仍是"失败升级"的触发口径
// （docs/rewrite4-contract.md §1.6）：
//   - 触发信号：机器核验没过（有具体缺口） 或 评审只给了不到 80 分；
//   - 同时满足：从未升过档（escalations<1）、档位来源属于显式定档
//     （rule/model/manual/escalated/economy）、还能再升一档（critical 封顶）、自适应开着；
//   - 动作：升一档、额外重试一次，仍不过再走返修；返修后仍不过才 blocked；
//   - 旧档兜底（effortSource='fallback'）不升档：旧计划的执行次数与基线行为保持不变。
//
// 其余口径一律沿用（第二次/第三次重写确立）：
//   1. 派活按难度档位给推理等级：tierOf(subtask) → effortForTier(policy)，写
//      record.effortUsed 并透传给 executor；uniform（自适应关闭）时统一 critical/max。
//   2. 预算不足只暂停、不降档：备注固定写明"预算不足（未降档）：请加预算、跳过或取消"；
//      绝不自动降档、绝不超支。
//   3. 终检只认 done，且必须"机器核验 + 独立评审"都通过；skipped/waiting 绝不算完成。
//   4. 恢复时先重放旧证据（evidenceText + parseEvidence + verifyReport），通过就直接 done。
//   5. 失败隔离：自身失败标 blocked；只把依赖失败上游的下游标 waiting，上游恢复后自动放回。
//   6. 派活前同一个同步片段里 canAfford + reserve，结束后 settle（并发下不越过预算闸门）。
//   7. 每个 await 之后检查取消；取消 → 在途标 skipped、计划 paused。
//   8. 返修一次（repairs < maxRepairs），还不过就如实 blocked 并写清缺口。

import type { Failure } from '../core/errors.js'
import { failure } from '../core/errors.js'
import { fail, ok } from '../core/result.js'
import type { Result } from '../core/result.js'
import type {
  EffortSource,
  JudgeOutcome,
  Plan,
  PlanState,
  PlanUsage,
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
import { DEFAULT_EFFORT_POLICY, effortForTier, escalateTier, tierOf } from '../plan/effort.js'
import type { EffortPolicy, ReasoningEffort } from '../plan/effort.js'
import { buildRepairBrief, decideRepair } from './repair.js'
import { verifyReport } from './verify.js'
import type { VerifyContext } from './verify.js'
import type { JudgeFn } from './judge.js'
import type { ExecutorRunOutput, SubtaskExecutor } from './subagent.js'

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

/** 一次尝试的三种结局：取消 / 派活本身失败 / 真的交卷了（交卷不等于通过） */
type AttemptResult =
  | { kind: 'cancelled' }
  | { kind: 'failed'; failure: Failure }
  | {
      kind: 'submitted'
      report: SubtaskReport
      verify: VerifyOutcome
      judge: JudgeOutcome | null
      judgeError: Failure | null
    }

type SubmittedAttempt = Extract<AttemptResult, { kind: 'submitted' }>

/** 评审阶段归一口径：取消，或带着（可能为空的）评审结论继续 */
type JudgePhase = { cancelled: true } | { cancelled: false; judge: JudgeOutcome | null; judgeError: Failure | null }

/** 升档重试的结局：没升 / 已收口（done|blocked|paused|skipped）/ 升了但还是没过 */
type EscalationOutcome =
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

const CONCURRENCY_CAP = 8
/** 预算不足时唯一允许的动作：暂停问用户（绝不降档、绝不超支） */
const BUDGET_PAUSE_NOTE = '预算不足（未降档）：请加预算、跳过或取消'
const BUDGET_NOTE_MARK = '预算不足（未降档）'
/** 评审分低于这个数，就算"质量真的不够"（升档的第二个触发信号） */
const SCORE_FLOOR = 80
/** 允许"失败后升档"的档位来源：显式定过档的才算；fallback（旧档兜底）不升 */
const ESCALATION_SOURCES: readonly EffortSource[] = ['rule', 'model', 'manual', 'escalated', 'economy']
const EMPTY_USAGE = {
  requests: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  estimatedTokens: 0,
} as const

// ——————————————————————— 小工具 ———————————————————————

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

/**
 * 本次派活用哪个推理等级：
 *   - adaptiveEffort === false 或 policy.enabled === false → critical/max（复现旧行为）；
 *   - 否则按子任务档位映射（light→low、heavy→high、critical→max）。
 */
function effortFor(subtask: Subtask, deps: SchedulerDeps): ReasoningEffort {
  const policy = effortPolicy(deps)
  if (deps.adaptiveEffort === false || policy.enabled === false) return effortForTier('critical', policy)
  return effortForTier(tierOf(subtask), policy)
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

// ——————————————————————— 失败隔离：waiting 不连坐 ———————————————————————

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

// ——————————————————————— 终检 / 暂停 / 取消 ———————————————————————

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

// ——————————————————————— 旧证据重放 ———————————————————————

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

    const parsed = parseEvidence(text, { nonce: subtask.nonce, subtask })
    if (!parsed.ok || !parsed.report) continue
    const report = parsed.report
    const verify = verifyReport(subtask, { report, evidenceOk: true }, verificationContext(deps, record.startedAt))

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
      recovered.push(subtask.id)
      resumeWaiting(plan)
    }
  }

  return { recovered, cancelled: isAborted(signal) }
}

// ——————————————————————— 一次尝试：派活 → 结算 → 核验 → 评审 ———————————————————————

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

/**
 * 一次尝试：派活 → 结算账本 → 收交卷 → 机器核验 →（核验通过才）独立评审。
 * 无论成功/失败/取消/异常，所占额度一定会结算（finally 兜底），不会把预算卡死。
 */
async function runAttempt(
  plan: Plan,
  subtask: Subtask,
  deps: SchedulerDeps,
  signal: AbortSignal | undefined,
  reserved: number,
  brief: string,
): Promise<AttemptResult> {
  let settled = false
  const release = (estimatedTokens: number): void => {
    if (settled) return
    settled = true
    releaseReservation(deps.ledger, reserved, estimatedTokens)
  }

  try {
    const begun = enterAttempt(plan, subtask, deps)
    if (!begun.ok) return { kind: 'failed', failure: begun.error }
    if (isAborted(signal)) return { kind: 'cancelled' }

    const record = plan.records[subtask.id]
    const startedAt = record?.startedAt ?? null
    const attemptNo = record?.attempts ?? 1

    // 本轮的实际推理等级：写进记录（界面可见），并透传给 executor
    const effort = effortFor(subtask, deps)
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

// ——————————————————————— 失败升级（本版升级的是触发条件） ———————————————————————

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
 * 是否允许升档（本版口径）：
 *   - 这次失败必须有质量缺口（核验缺口 或 评审 <80），没有就不升；
 *   - 从未升过档（escalations<1）；
 *   - 档位来源必须是显式定档（rule/model/manual/escalated/economy）；
 *     兜底档 fallback 保持既有行为：只返修、不升档，避免改变旧计划的执行次数；
 *   - 还能再升一档（light→heavy、heavy→critical，critical 封顶）；
 *   - uniform（adaptiveEffort=false）或自适应关闭时不升档（本来就统一最高档）。
 */
function escalationAllowed(plan: Plan, subtask: Subtask, deps: SchedulerDeps, signals: readonly string[]): boolean {
  if (signals.length === 0) return false
  const record = plan.records[subtask.id]
  if (!record) return false
  if ((record.escalations ?? 0) >= 1) return false
  if (subtask.effortTier === undefined) return false
  const source = subtask.effortSource
  if (source === undefined || !ESCALATION_SOURCES.includes(source)) return false
  if (deps.adaptiveEffort === false) return false
  if (effortPolicy(deps).enabled === false) return false
  return escalateTier(tierOf(subtask)) !== null
}

/**
 * 升一档并额外重试一次。
 *   - skipped：本次不满足升档条件，调用方继续走返修/blocked 原流程；
 *   - closed：已经收口（done/blocked/paused/skipped），调用方直接返回；
 *   - failed：升档重试也没过，返回它的核验/评审结论，调用方可以继续返修。
 * 升档重试本身不是"返修"，不增加 repairs 计数；状态机借 repairing→running 承载这一次额外尝试。
 */
async function escalateOnce(
  plan: Plan,
  subtask: Subtask,
  deps: SchedulerDeps,
  signal: AbortSignal | undefined,
  evidence: VerdictEvidence,
): Promise<EscalationOutcome> {
  const signals = gapSignals(evidence.verify, evidence.judge)
  if (!escalationAllowed(plan, subtask, deps, signals)) return { kind: 'skipped' }
  const record = plan.records[subtask.id]
  if (!record) return { kind: 'skipped' }
  const from = tierOf(subtask)
  const next = escalateTier(from)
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
  subtask.effortReason = `${reason}；未通过后自动升档：${from} → ${next}（质量优先）`
  record.escalations = (record.escalations ?? 0) + 1
  pushNote(
    plan,
    `${subtask.id} 未通过（${signals.slice(0, 2).join('；')}）：难度档 ${from} → ${next}（推理等级 ${effortForTier(from, policy)} → ${effortForTier(next, policy)}），额外重试一次`,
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

  const retried = await runAttempt(plan, subtask, deps, signal, estimate, briefForAttempt(plan, deps, subtask, evidence.gaps))
  if (retried.kind === 'cancelled' || isAborted(signal)) {
    recordSkipped(plan, subtask, deps)
    return { kind: 'closed' }
  }
  if (retried.kind === 'failed') {
    recordBlocked(plan, subtask, deps, retried.failure, evidence.gaps, '升档重试没有完成')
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

// ——————————————————————— 结论落账 ———————————————————————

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

// ——————————————————————— 任务书 ———————————————————————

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

// ——————————————————————— 单个子任务的完整处理 ———————————————————————

/**
 * 初次尝试之后仍没过：先看能不能升档重试，再走返修；两条路都走不通就如实 blocked。
 * （调用方的 try/catch 仍然兜住这里的异常，口径与"整段流程包在 try 里"一致。）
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

  // 失败升级（本版口径）：核验有真缺口 或 评审 <80 → 升一档、额外重试一次（只升一次）
  const escalated = await escalateOnce(plan, subtask, deps, signal, verdict)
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
    )
    return
  }

  const moved = setSubtaskState(plan, subtask.id, 'repairing', {
    repairs: repairs + 1,
    finishedAt: null,
    failure: null,
  })
  if (!moved.ok) {
    recordBlocked(plan, subtask, deps, moved.error, gaps)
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
    )
    suspendForBudget(plan, deps)
    return
  }
  deps.ledger.reserve(estimate)

  const repaired = await runAttempt(
    plan,
    subtask,
    deps,
    signal,
    estimate,
    briefForAttempt(plan, deps, subtask, decision.gaps),
  )
  if (repaired.kind === 'cancelled' || isAborted(signal)) {
    recordSkipped(plan, subtask, deps)
    return
  }
  if (repaired.kind === 'failed') {
    recordBlocked(plan, subtask, deps, repaired.failure, gaps, '返修没有完成')
    return
  }
  if (repaired.verify.passed && repaired.judge?.passed) {
    recordDone(plan, subtask, repaired.report, repaired.verify, repaired.judge, deps)
    return
  }

  const repairGaps = distinctGaps([...decision.gaps, ...attemptGaps(repaired)])

  // 返修也没过：如果前面还没升过档、而这次有质量缺口，再给一次升档重试
  const afterRepair = await escalateOnce(plan, subtask, deps, signal, {
    verify: repaired.verify,
    judge: repaired.judge,
    judgeError: repaired.judgeError,
    gaps: repairGaps,
  })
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
    )
    return
  }

  recordBlocked(
    plan,
    subtask,
    deps,
    failureOfVerdict(subtask, repaired.verify, repaired.judge, repaired.judgeError, '返修后仍未通过'),
    repairGaps,
    '返修后仍未通过',
  )
}

async function runOneSubtask(
  plan: Plan,
  subtask: Subtask,
  deps: SchedulerDeps,
  signal: AbortSignal | undefined,
  reserved: number,
): Promise<void> {
  try {
    const first = await runAttempt(plan, subtask, deps, signal, reserved, briefForAttempt(plan, deps, subtask, []))
    if (first.kind === 'cancelled' || isAborted(signal)) {
      recordSkipped(plan, subtask, deps)
      return
    }
    // 派活本身失败（超时/取消/宿主拒绝）：没有交卷可返修，直接如实 blocked
    if (first.kind === 'failed') {
      recordBlocked(plan, subtask, deps, first.failure, [])
      return
    }
    if (first.kind !== 'submitted') return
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

// ——————————————————————— 并发一轮 ———————————————————————

/**
 * 跑一轮：先放回可恢复的 waiting、重算就绪，然后在同一个同步片段里"查额 + 占额"。
 * 返回本轮占到的数量（0 表示没有可派活的了）与本轮是否撞到预算上限。
 */
async function runRound(
  plan: Plan,
  deps: SchedulerDeps,
  signal: AbortSignal | undefined,
  concurrency: number,
): Promise<{ reserved: number; budgetLimited: boolean }> {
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

// ——————————————————————— 跑完整份计划 ———————————————————————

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

  if (plan.state === 'cancelled') return fail(failure('PLAN_STATE_INVALID', `计划 ${plan.planId} 已取消，不能再执行`))
  if (plan.state === 'done') return ok(buildSummary(plan))
  if (plan.subtasks.length === 0) return fail(failure('PLAN_STATE_INVALID', '计划没有子任务，无法执行'))
  if (plan.state === 'draft' || plan.state === 'awaiting-confirm') {
    return fail(
      failure(
        'PLAN_NOT_READY',
        plan.state === 'draft' ? '计划还是草稿，不能直接执行' : '计划还在等待用户确认，不能直接执行',
      ),
    )
  }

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
  const roundLimit = plan.subtasks.length * 4 + 8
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

  const { blocked: blockedIds, waiting: waitingIds } = stuckLists(plan)
  const parts: string[] = []
  if (blockedIds.length > 0) parts.push(`自身失败：${blockedIds.join('、')}`)
  if (waitingIds.length > 0) parts.push(`在等上游：${waitingIds.join('、')}`)
  if (parts.length === 0) parts.push(`终检未通过：${final.reasons.slice(0, 4).join('；')}`)
  const note = `执行结束但没有全部完成（${parts.join('；')}）`
  const moved = setPlanState(plan, 'blocked', note)
  if (!moved.ok) pushNote(plan, `计划状态未能置为 blocked：${moved.error.message}`)
  savePlan(plan, deps)
  return ok(buildSummary(plan))
}