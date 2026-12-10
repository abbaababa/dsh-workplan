// 调度：按依赖图放行、按并发上限开跑、按预算闸门刹车。
// 每个子任务走同一条流水线：执行 → 机器核验 → （不合格）返修一次 → 独立评审 → 定状态。

import type { Failure } from '../core/errors.js'
import { failure } from '../core/errors.js'
import { ok } from '../core/result.js'
import type { Result } from '../core/result.js'
import type { JudgeOutcome, Plan, Subtask, SubtaskReport } from '../core/types.js'
import { Ledger } from '../economy/usage.js'
import { addNote, hasBlocked, isFinished, setPlanState, setSubtaskState } from '../plan/plan.js'
import { readySubtasks } from '../plan/graph.js'
import { decideRepair } from './repair.js'
import type { VerifyContext } from './verify.js'
import { verifyReport } from './verify.js'

export interface ExecutorContext {
  attempt: number
  /** 子代理一启动就回调 childId，便于取消时精确打断（不要等跑完） */
  onChildStart?: (childId: string) => void
  /** 上游子任务的结论摘要（只传摘要，不传全文） */
  upstream: string[]
  /** 返修时的具体缺口；空数组表示首次执行 */
  gaps: string[]
  signal?: AbortSignal
}

export interface ExecutorOutput {
  report: SubtaskReport
  requests: number
  inputTokens: number
  outputTokens: number
  /** 子代理会话 id：记下来才能在取消时精确打断它 */
  childId?: string
}

export interface Executor {
  run(subtask: Subtask, context: ExecutorContext): Promise<Result<ExecutorOutput, Failure>>
}

export interface JudgeFn {
  (subtask: Subtask, report: SubtaskReport, verify: ReturnType<typeof verifyReport>): Promise<Result<JudgeOutcome, Failure>>
}

export interface SchedulerDeps {
  executor: Executor
  judge: JudgeFn
  verifyContext: VerifyContext
  persist?: (plan: Plan) => void
  now?: () => number
  concurrency?: number
  maxRepairs?: number
  /** 每次执行前的预算预估（tokens）；默认 3000 */
  estimateRunTokens?: number
}

export interface RunSummary {
  state: 'done' | 'blocked' | 'paused' | 'cancelled'
  done: number
  total: number
  blocked: string[]
  reason: string
}

function upstreamSummaries(plan: Plan, subtask: Subtask): string[] {
  return subtask.dependsOn
    .map((dependency) => {
      const record = plan.records[dependency]
      const summary = record?.report?.summary
      return summary ? `${dependency}: ${summary.slice(0, 300)}` : null
    })
    .filter((item): item is string => Boolean(item))
}

export async function runPlan(
  plan: Plan,
  deps: SchedulerDeps,
  options: { signal?: AbortSignal } = {},
): Promise<Result<RunSummary, Failure>> {
  const ledger = new Ledger(plan)
  const concurrency = Math.max(1, Math.min(4, deps.concurrency ?? 2))
  const maxRepairs = Math.max(0, deps.maxRepairs ?? 1)
  const estimateRunTokens = Math.max(200, deps.estimateRunTokens ?? 3_000)
  const persist = (): void => {
    deps.persist?.(plan)
  }

  setPlanState(plan, 'running')
  persist()

  const runOne = async (subtask: Subtask): Promise<void> => {
    const record = plan.records[subtask.id]
    if (!record) return

    const guard = ledger.guard(estimateRunTokens, 'subtask')
    if (guard) {
      setSubtaskState(plan, subtask.id, 'blocked', { failure: guard, finishedAt: deps.now?.() ?? Date.now() })
      addNote(plan, `${subtask.id} 因预算暂停：${guard.publicMessage}`)
      return
    }

    const attempt = record.attempts + 1
    const startedAt = deps.now?.() ?? Date.now()
    setSubtaskState(plan, subtask.id, 'running', { attempts: attempt, startedAt })
    persist()

    const context: ExecutorContext = {
      attempt,
      upstream: upstreamSummaries(plan, subtask),
      gaps: [],
      onChildStart: (childId: string) => {
        setSubtaskState(plan, subtask.id, 'running', { attempts: attempt, startedAt, childId })
        persist()
      },
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    }

    let output = await deps.executor.run(subtask, context)
    // 执行期间被取消/暂停：不要再把结果写进计划，直接标跳过
    if (options.signal?.aborted) {
      setSubtaskState(plan, subtask.id, 'skipped', { finishedAt: deps.now?.() ?? Date.now() })
      persist()
      return
    }
    if (!output.ok) {
      if (output.error.code === 'PLAN_BUDGET_EXCEEDED') {
        setSubtaskState(plan, subtask.id, 'blocked', { failure: output.error, finishedAt: Date.now() })
        addNote(plan, `${subtask.id} 因预算暂停：${output.error.publicMessage}`)
        return
      }
      setSubtaskState(plan, subtask.id, 'blocked', { failure: output.error, finishedAt: Date.now() })
      persist()
      return
    }

    ledger.add({ requests: output.value.requests, inputTokens: output.value.inputTokens, outputTokens: output.value.outputTokens })
    let report = output.value.report
    let verify = verifyReport(subtask, report, deps.verifyContext)

    // 机器核验不过 → 返修一次
    let repairs = record.repairs
    if (!verify.passed) {
      const decision = decideRepair({
        repairs,
        maxRepairs,
        budgetOk: ledger.canAfford(estimateRunTokens),
        verify,
        judge: null,
      })
      if (decision.repair) {
        repairs += 1
        setSubtaskState(plan, subtask.id, 'repairing', { repairs, verify })
        persist()
        addNote(plan, `${subtask.id} 机器核验未通过，返修一次：${decision.gaps[0] ?? ''}`)
        const repairGuard = ledger.guard(estimateRunTokens, 'repair')
        if (repairGuard) {
          setSubtaskState(plan, subtask.id, 'blocked', { failure: repairGuard, verify, finishedAt: Date.now() })
          return
        }
        const repairOutput = await deps.executor.run(subtask, { ...context, attempt: attempt + 1, gaps: decision.gaps })
        if (repairOutput.ok) {
          ledger.add({
            requests: repairOutput.value.requests,
            inputTokens: repairOutput.value.inputTokens,
            outputTokens: repairOutput.value.outputTokens,
          })
          report = repairOutput.value.report
          verify = verifyReport(subtask, report, deps.verifyContext)
        }
      }
    }

    if (!verify.passed) {
      setSubtaskState(plan, subtask.id, 'blocked', {
        report,
        verify,
        repairs,
        failure: failure('VERIFY_FAILED', verify.gaps.join('；') || '机器核验未通过'),
        finishedAt: Date.now(),
      })
      persist()
      return
    }

    setSubtaskState(plan, subtask.id, 'judging', { report, verify, repairs })
    persist()
    const judged = await deps.judge(subtask, report, verify)
    let judge: JudgeOutcome | null = judged.ok ? judged.value : null
    if (!judged.ok) {
      setSubtaskState(plan, subtask.id, 'blocked', {
        report,
        verify,
        repairs,
        failure: judged.error,
        finishedAt: Date.now(),
      })
      persist()
      return
    }

    // 评审不过 → 返修一次再评
    if (judge && !judge.passed) {
      const decision = decideRepair({
        repairs,
        maxRepairs,
        budgetOk: ledger.canAfford(estimateRunTokens),
        verify,
        judge,
      })
      if (decision.repair) {
        repairs += 1
        setSubtaskState(plan, subtask.id, 'repairing', { repairs, report, verify, judge })
        persist()
        addNote(plan, `${subtask.id} 评审未通过，返修一次：${decision.gaps[0] ?? ''}`)
        const repairGuard = ledger.guard(estimateRunTokens, 'repair')
        if (repairGuard) {
          setSubtaskState(plan, subtask.id, 'blocked', { failure: repairGuard, report, verify, judge, finishedAt: Date.now() })
          return
        }
        const repairOutput = await deps.executor.run(subtask, { ...context, attempt: attempt + 1, gaps: decision.gaps })
        if (repairOutput.ok) {
          ledger.add({
            requests: repairOutput.value.requests,
            inputTokens: repairOutput.value.inputTokens,
            outputTokens: repairOutput.value.outputTokens,
          })
          report = repairOutput.value.report
          verify = verifyReport(subtask, report, deps.verifyContext)
          if (verify.passed) {
            const rejudged = await deps.judge(subtask, report, verify)
            judge = rejudged.ok ? rejudged.value : null
          }
        }
      }
    }

    if (verify.passed && judge?.passed) {
      setSubtaskState(plan, subtask.id, 'done', {
      report,
      verify,
      judge,
      repairs,
      ...(output.value.childId ? { childId: output.value.childId } : {}),
      finishedAt: Date.now(),
    })
    } else {
      setSubtaskState(plan, subtask.id, 'blocked', {
        report,
        verify,
        judge,
        repairs,
        ...(output.value.childId ? { childId: output.value.childId } : {}),
        failure: failure('JUDGE_FAILED', judge?.gaps.join('；') || '评审未通过'),
        finishedAt: Date.now(),
      })
    }
    persist()
  }

  /** 取消/暂停时，把还在途中的子任务标成"跳过"，避免界面显示"正在做"但计划已停 */
  const markAborted = (): void => {
    for (const subtask of plan.subtasks) {
      const record = plan.records[subtask.id]
      if (record && ['running', 'judging', 'repairing'].includes(record.state)) {
        setSubtaskState(plan, subtask.id, 'skipped', { finishedAt: deps.now?.() ?? Date.now() })
      }
    }
  }

  // 主循环：每轮取"就绪"的一批并发执行；没有就绪就结束（成功或受阻）
  for (let round = 0; round < 200; round += 1) {
    if (options.signal?.aborted) {
      markAborted()
      const cancelled = plan.state === 'cancelled'
      setPlanState(plan, cancelled ? 'cancelled' : 'paused')
      persist()
      return ok({ state: cancelled ? 'cancelled' : 'paused', done: 0, total: plan.subtasks.length, blocked: [], reason: cancelled ? '用户取消' : '用户暂停' })
    }
    if (isFinished(plan)) break
    const ready = readySubtasks(plan.subtasks, plan.records)
    if (ready.length === 0) break
    const batch = ready.slice(0, concurrency)
    await Promise.all(batch.map((subtask) => runOne(subtask)))
  }

  if (options.signal?.aborted) markAborted()
  const done = plan.subtasks.filter((subtask) => plan.records[subtask.id]?.state === 'done').length
  const blocked = plan.subtasks.filter((subtask) => plan.records[subtask.id]?.state === 'blocked').map((subtask) => subtask.id)
  // 用户已经取消的计划，绝不能被"迟到的执行结果"改回 blocked/done
  const state: RunSummary['state'] = plan.state === 'cancelled'
    ? 'cancelled'
    : options.signal?.aborted
      ? 'paused'
      : blocked.length > 0 || !isFinished(plan)
        ? 'blocked'
        : 'done'
  setPlanState(plan, state)
  persist()

  return ok({
    state,
    done,
    total: plan.subtasks.length,
    blocked,
    reason: state === 'done' ? '全部子任务通过核验与评审' : hasBlocked(plan) ? '有子任务受阻' : '仍有子任务未完成',
  })
}
