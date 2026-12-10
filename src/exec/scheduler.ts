// 调度器（9.1.0 重写）：把计划真正跑完，并保证"没做完的绝不算完成"。
//
// 9.0.0 的病根：
//   1. skipped 被当成"已结束"，暂停后恢复会立刻判 done（done=0 却显示 100%）。
//   2. 评审/返修两个 await 之后不再检查取消 → 取消后还会再花一次模型调用。
//   3. 预算"先查后跑"，并发下同时越过闸门，超支 (并发−1) 倍。
//   4. 返修失败被静默吞掉，唯一一次机会被消耗。
//
// 9.1.0 的口径：
//   - 每个 await 之后都检查取消；取消 → 在途标 skipped、计划 paused。
//   - 派活前先 reserve、结束后 settle；并发也不会超支。
//   - 只有"核验通过 + 评审通过"才 done；否则修一次；还不行就 blocked。
//   - 全部子任务 done 才允许计划 done；终检逐条对账。

import type { Failure } from '../core/errors.js'
import { failure } from '../core/errors.js'
import { fail, ok } from '../core/result.js'
import type { Result } from '../core/result.js'
import { planProgress, refreshReady, setSubtaskState, summarizePlan } from '../plan/plan.js'
import type { JudgeOutcome, Plan, PlanState, PlanUsage, Subtask, SubtaskReport, SubtaskState } from '../core/types.js'
import { parseEvidence } from '../plan/evidence.js'
import { blockDownstream, readySubtasks } from '../plan/graph.js'
import { pushNote, resetRetryableSubtasks } from '../plan/state.js'
import { decideRepair } from './repair.js'
import { verifyReport } from './verify.js'
import type { VerifyContext } from './verify.js'
import type { JudgeFn } from './judge.js'
import type { SubtaskExecutor } from './subagent.js'
import { estimateRunTokens } from '../economy/usage.js'
import type { Ledger } from '../economy/usage.js'
import { setPlanState } from '../plan/state.js'

export interface RunSummary {
  state: PlanState
  done: number
  total: number
  blocked: string[]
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
  /** 由 service 提供：把计划摘要、上游摘要、缺口拼成任务书 */
  buildBrief(subtask: Subtask, gaps: readonly string[]): string
}

export interface RunOptions {
  signal?: AbortSignal
}

function cancelled(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

function summarize(plan: Plan): RunSummary {
  const progress = planProgress(plan)
  return {
    state: plan.state,
    done: progress.done,
    total: progress.total,
    blocked: plan.subtasks
      .filter((subtask) => plan.records[subtask.id]?.state === 'blocked')
      .map((subtask) => subtask.id),
    summary: summarizePlan(plan),
    usage: plan.usage,
  }
}

/** 终检：每个子任务都必须 done + 核验通过 + 评审通过，缺一项都不算完成 */
export function finalizePlan(plan: Plan): { ok: boolean; blocked: string[]; reasons: string[] } {
  const blocked: string[] = []
  const reasons: string[] = []
  for (const subtask of plan.subtasks) {
    const record = plan.records[subtask.id]
    if (!record || record.state !== 'done') {
      blocked.push(subtask.id)
      reasons.push(`${subtask.id} 状态是 ${record?.state ?? 'pending'}`)
      continue
    }
    if (!record.verify?.passed) {
      blocked.push(subtask.id)
      reasons.push(`${subtask.id} 机器核验未通过`)
    }
    if (!record.judge?.passed) {
      blocked.push(subtask.id)
      reasons.push(`${subtask.id} 独立评审未通过`)
    }
  }
  return { ok: blocked.length === 0, blocked, reasons }
}

export async function runPlan(plan: Plan, deps: SchedulerDeps, options: RunOptions = {}): Promise<Result<RunSummary, Failure>> {
  const signal = options.signal
  if (plan.state === 'cancelled') return fail(failure('PLAN_STATE_INVALID', '计划已取消'))
  if (plan.state === 'done') return ok(summarize(plan))
  if (plan.state !== 'running') {
    const moved = setPlanState(plan, 'running', '开始执行')
    if (!moved.ok) return fail(moved.error)
  }

  // 先尝试"用已交证据重新核验"：解析器修复后不必重跑子代理
  await recoverBlockedEvidence(plan, deps)
  const resetCount = resetRetryableSubtasks(plan)
  if (resetCount > 0) {
    pushNote(plan, `恢复执行：${resetCount} 个子任务复位重试`)
    deps.persist(plan)
  }
  refreshReady(plan)

  const concurrency = Math.max(1, Math.min(6, Math.floor(deps.concurrency)))
  let budgetPaused = false

  while (!cancelled(signal)) {
    refreshReady(plan)
    const ready = readySubtasks(plan.subtasks, plan.records)
    if (ready.length === 0) break

    const batch = ready.slice(0, concurrency)
    let stop = false
    const running = batch.map(async (subtask) => {
      if (stop) return
      const estimate = estimateRunTokens(subtask)
      if (!deps.ledger.canAfford(estimate)) {
        budgetPaused = true
        stop = true
        return
      }
      deps.ledger.reserve(estimate)
      await runSubtask(plan, subtask, deps, signal, estimate)
      deps.persist(plan)
    })
    await Promise.all(running)
    if (budgetPaused || cancelled(signal)) break
  }

  if (cancelled(signal)) {
    markInFlightSkipped(plan)
    if (plan.state === 'running') setPlanState(plan, 'paused', '执行被取消（已暂停）')
    deps.persist(plan)
    return ok(summarize(plan))
  }

  // 收尾：所有终态之后做终检；skipped/blocked 一律不算完成
  const progress = planProgress(plan)
  if (progress.total > 0 && progress.done === progress.total) {
    const final = finalizePlan(plan)
    if (final.ok) {
      setPlanState(plan, 'done', '全部子任务通过核验与评审')
    } else {
      setPlanState(plan, 'blocked', `终检未通过：${final.reasons.slice(0, 4).join('；')}`)
    }
  } else if (budgetPaused) {
    setPlanState(plan, 'paused', '预算不足，已暂停（可调高预算后继续）')
  } else {
    const blockedIds = plan.subtasks
      .filter((subtask) => plan.records[subtask.id]?.state === 'blocked')
      .map((subtask) => subtask.id)
    const reason = blockedIds.length > 0 ? `卡住的子任务：${blockedIds.join('、')}` : '还有子任务没有完成'
    setPlanState(plan, 'blocked', `执行结束但未全部完成（${reason}）`)
  }

  deps.persist(plan)
  return ok(summarize(plan))
}

/**
 * 恢复核验：对"卡住但留有交卷原文"的子任务，用当前解析器重新解析+核验。
 * 通过就不重跑子代理（省钱、也不会把已经做好的活再做一遍）；不通过则保持卡住。
 */
async function recoverBlockedEvidence(plan: Plan, deps: SchedulerDeps): Promise<number> {
  let recovered = 0
  for (const subtask of plan.subtasks) {
    const record = plan.records[subtask.id]
    if (!record || record.state !== 'blocked' || !record.evidenceText) continue
    const parsed = parseEvidence(record.evidenceText, { nonce: subtask.nonce, subtask })
    if (!parsed.ok || !parsed.report) continue
    const verify = verifyReport(
      subtask,
      { report: parsed.report, evidenceOk: true },
      { ...deps.verifyContext, ...(record.startedAt !== null ? { startedAt: record.startedAt } : {}) },
    )
    if (!verify.passed) continue
    let judge = record.judge
    if (!judge?.passed) {
      const judged = await deps.judge(subtask, parsed.report, verify)
      if (!judged.ok || !judged.value.passed) continue
      judge = judged.value
    }
    const moved = setSubtaskState(plan, subtask.id, 'done', {
      finishedAt: Date.now(),
      report: parsed.report,
      verify,
      judge,
      failure: null,
    })
    if (!moved.ok) continue
    pushNote(plan, `恢复核验：${subtask.id} 用已交证据重新核验通过，未重跑子代理`)
    recovered += 1
  }
  if (recovered > 0) {
    // 上游恢复后，把"等它"的下游放回 pending，让它们正常继续
    for (const subtask of plan.subtasks) {
      const record = plan.records[subtask.id]
      if (!record || record.state !== 'blocked') continue
      const depsDone = subtask.dependsOn.every((id) => plan.records[id]?.state === 'done')
      if (!depsDone) continue
      setSubtaskState(plan, subtask.id, 'pending', { failure: null })
    }
    deps.persist(plan)
  }
  return recovered
}

function markInFlightSkipped(plan: Plan): void {
  for (const subtask of plan.subtasks) {
    const record = plan.records[subtask.id]
    if (!record) continue
    if (record.state === 'running' || record.state === 'judging' || record.state === 'repairing') {
      setSubtaskState(plan, subtask.id, 'skipped', { finishedAt: Date.now() })
    }
  }
}

function settle(plan: Plan, ledger: Ledger, reserved: number, output: { estimatedTokens?: number } | null): void {
  ledger.settle(reserved, {
    requests: output ? 1 : 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    estimatedTokens: output?.estimatedTokens ?? 0,
  })
}

async function runSubtask(
  plan: Plan,
  subtask: Subtask,
  deps: SchedulerDeps,
  signal: AbortSignal | undefined,
  reserved: number,
): Promise<void> {
  const record = plan.records[subtask.id]
  if (!record) return

  setSubtaskState(plan, subtask.id, 'running', {
    attempts: record.attempts + 1,
    // 每次尝试都要刷新开始时间：只读核验靠它判断"文件是不是这次被改的"
    startedAt: Date.now(),
    finishedAt: null,
    failure: null,
  })
  deps.persist(plan)

  const first = await executeOnce(plan, subtask, deps, signal, reserved, deps.buildBrief(subtask, []))
  if (!first.ok) return
  if (first.value.cancelled) return

  let report = first.value.report
  let verify = first.value.verify
  let judge = first.value.judge
  let repairs = record.repairs

  if (!verify.passed || !judge || !judge.passed) {
    const decision = decideRepair({
      repairs,
      maxRepairs: deps.maxRepairs,
      budgetOk: deps.ledger.canAfford(estimateRunTokens(subtask)),
      verify,
      judge,
    })
    if (decision.repair) {
      setSubtaskState(plan, subtask.id, 'repairing', { repairs: repairs + 1 })
      deps.persist(plan)
      repairs += 1
      const estimate = estimateRunTokens(subtask)
      if (!deps.ledger.canAfford(estimate)) {
        settle(plan, deps.ledger, 0, null)
        markBlocked(plan, subtask, deps, verify, judge, '预算不足，无法返修')
        return
      }
      deps.ledger.reserve(estimate)
      const repaired = await executeOnce(plan, subtask, deps, signal, estimate, deps.buildBrief(subtask, decision.gaps))
      if (!repaired.ok) {
        settle(plan, deps.ledger, estimate, null)
        markBlocked(plan, subtask, deps, verify, judge, '返修失败：子代理没有返回有效交卷')
        return
      }
      if (repaired.value.cancelled) return
      report = repaired.value.report
      verify = repaired.value.verify
      judge = repaired.value.judge
    }
  }

  if (verify.passed && judge?.passed) {
    setSubtaskState(plan, subtask.id, 'done', {
      finishedAt: Date.now(),
      childId: null,
      report,
      verify,
      judge,
    })
    deps.persist(plan)
    return
  }
  markBlocked(plan, subtask, deps, verify, judge, verify.passed ? '评审未通过' : '机器核验未通过')
}

interface OnceResult {
  cancelled: boolean
  report: SubtaskReport
  verify: ReturnType<typeof verifyReport>
  judge: JudgeOutcome | null
}

async function executeOnce(
  plan: Plan,
  subtask: Subtask,
  deps: SchedulerDeps,
  signal: AbortSignal | undefined,
  reserved: number,
  brief: string,
): Promise<Result<OnceResult, Failure>> {
  const record = plan.records[subtask.id]
  if (!record) return fail(failure('PLAN_NOT_FOUND', '子任务记录不存在'))
  if (cancelled(signal)) {
    settle(plan, deps.ledger, reserved, null)
    setSubtaskState(plan, subtask.id, 'skipped', { finishedAt: Date.now() })
    return ok({ cancelled: true, report: emptyReport(), verify: emptyVerify(), judge: null })
  }

  const output = await deps.executor.run({
    subtask,
    brief,
    attempt: record.attempts,
    ...(signal ? { signal } : {}),
    onChildStart: (childId: string) => {
      const current = plan.records[subtask.id]
      if (current) current.childId = childId
      deps.persist(plan)
    },
  })

  if (cancelled(signal)) {
    settle(plan, deps.ledger, reserved, null)
    setSubtaskState(plan, subtask.id, 'skipped', { finishedAt: Date.now() })
    return ok({ cancelled: true, report: emptyReport(), verify: emptyVerify(), judge: null })
  }

  if (!output.ok) {
    settle(plan, deps.ledger, reserved, null)
    setSubtaskState(plan, subtask.id, 'blocked', {
      finishedAt: Date.now(),
      failure: output.error,
      childId: null,
      estimatedTokens: record.estimatedTokens,
    })
    deps.persist(plan)
    return ok({ cancelled: false, report: emptyReport(), verify: emptyVerify(), judge: null })
  }

  settle(plan, deps.ledger, reserved, output.value)

  // 交卷 → 先进入 judging，再做证据解析与机器核验
  setSubtaskState(plan, subtask.id, 'judging', { childId: null })
  const parsed = parseEvidence(output.value.text, { nonce: subtask.nonce, subtask })
  if (!parsed.ok || !parsed.report) {
    const verify = verifyReport(subtask, { report: emptyReport(), evidenceOk: false }, { ...deps.verifyContext, ...(record.startedAt !== null ? { startedAt: record.startedAt } : {}) })
    const withGap = { ...verify, gaps: [parsed.error || '证据块不合规', ...verify.gaps].slice(0, 6), passed: false }
    setSubtaskState(plan, subtask.id, 'judging', { verify: withGap, report: null, evidenceText: output.value.text })
    deps.persist(plan)
    return ok({ cancelled: false, report: emptyReport(), verify: withGap, judge: null })
  }

  const report = parsed.report
  const verify = verifyReport(subtask, { report, evidenceOk: true }, { ...deps.verifyContext, ...(record.startedAt !== null ? { startedAt: record.startedAt } : {}) })
  let judge = null
  if (verify.passed) {
    if (cancelled(signal)) {
      setSubtaskState(plan, subtask.id, 'skipped', { finishedAt: Date.now() })
      return ok({ cancelled: true, report, verify, judge: null })
    }
    const judged = await deps.judge(subtask, report, verify)
    if (cancelled(signal)) {
      setSubtaskState(plan, subtask.id, 'skipped', { finishedAt: Date.now() })
      return ok({ cancelled: true, report, verify, judge: null })
    }
    if (judged.ok) judge = judged.value
    else judge = { passed: false, score: 0, gaps: [judged.error.publicMessage], reason: judged.error.message }
  }
  setSubtaskState(plan, subtask.id, 'judging', { report, verify, judge, evidenceText: output.value.text })
  deps.persist(plan)
  return ok({ cancelled: false, report, verify, judge })
}

function markBlocked(
  plan: Plan,
  subtask: Subtask,
  deps: SchedulerDeps,
  verify: ReturnType<typeof verifyReport>,
  judge: { passed: boolean; gaps: string[] } | null,
  reason: string,
): void {
  const gaps = [...(verify.passed ? [] : verify.gaps), ...(judge && !judge.passed ? judge.gaps : [])]
  const state: SubtaskState = 'blocked'
  setSubtaskState(plan, subtask.id, state, {
    finishedAt: Date.now(),
    failure: failure('VERIFY_FAILED', `${reason}：${gaps.slice(0, 4).join('；') || '无具体缺口'}`, { retryable: false }),
  })
  blockDownstream(plan.subtasks, plan.records, subtask.id, reason)
  deps.persist(plan)
}

function emptyReport(): SubtaskReport {
  return { status: 'done', summary: '', acceptance: [], artifacts: [], commands: [], question: null, options: [] }
}

function emptyVerify(): ReturnType<typeof verifyReport> {
  return { passed: false, checks: [], gaps: ['没有交卷'], evidenceOk: false }
}