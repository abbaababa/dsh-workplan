// 账本与限额：所有花钱的地方都先在这里记账、先问"付得起吗"。
// 预留额度不能被普通子任务吃掉——否则最后连"汇总 + 终检"都做不完。

import { failure } from '../core/errors.js'
import type { Failure } from '../core/errors.js'
import type { Plan, PlanUsage } from '../core/types.js'

export interface UsageDelta {
  requests?: number
  inputTokens?: number
  outputTokens?: number
}

export interface BudgetReport {
  usedTokens: number
  limitTokens: number
  reserveTokens: number
  availableTokens: number
  usedRequests: number
  limitRequests: number
  percent: number
}

export class Ledger {
  constructor(private readonly plan: Plan) {}

  add(delta: UsageDelta): PlanUsage {
    const usage = this.plan.usage
    usage.requests += Math.max(0, Math.floor(delta.requests ?? 0))
    usage.inputTokens += Math.max(0, Math.floor(delta.inputTokens ?? 0))
    usage.outputTokens += Math.max(0, Math.floor(delta.outputTokens ?? 0))
    return usage
  }

  get usedTokens(): number {
    return this.plan.usage.inputTokens + this.plan.usage.outputTokens
  }

  get availableTokens(): number {
    return Math.max(0, this.plan.budget.maxTokens - this.plan.budget.reserveTokens - this.usedTokens)
  }

  report(): BudgetReport {
    const usedTokens = this.usedTokens
    const limitTokens = this.plan.budget.maxTokens
    return {
      usedTokens,
      limitTokens,
      reserveTokens: this.plan.budget.reserveTokens,
      availableTokens: this.availableTokens,
      usedRequests: this.plan.usage.requests,
      limitRequests: this.plan.budget.maxRequests,
      percent: limitTokens > 0 ? Math.min(100, Math.floor((usedTokens / limitTokens) * 100)) : 100,
    }
  }

  canAfford(estimateTokens: number, options: { keepReserve?: boolean } = {}): boolean {
    const keepReserve = options.keepReserve !== false
    const ceiling = keepReserve ? this.plan.budget.maxTokens - this.plan.budget.reserveTokens : this.plan.budget.maxTokens
    return this.usedTokens + Math.max(0, estimateTokens) <= ceiling
  }

  /** 付不起就返回一个"给用户看得懂"的失败；付得起返回 null */
  guard(estimateTokens: number, phase: string): Failure | null {
    const report = this.report()
    if (this.plan.usage.requests >= this.plan.budget.maxRequests) {
      return failure(
        'PLAN_BUDGET_EXCEEDED',
        `请求次数用尽（${report.usedRequests}/${report.limitRequests}）`,
        { detail: { phase, ...report } },
      )
    }
    if (!this.canAfford(estimateTokens)) {
      return failure(
        'PLAN_BUDGET_EXCEEDED',
        `预算不足：已用 ${report.usedTokens}，上限 ${report.limitTokens}（预留 ${report.reserveTokens}），本次预计还需 ${Math.max(0, Math.floor(estimateTokens))}`,
        { detail: { phase, ...report } },
      )
    }
    return null
  }

  summary(): string {
    const report = this.report()
    return `用量 ${report.usedTokens}/${report.limitTokens} tokens（${report.percent}%）｜请求 ${report.usedRequests}/${report.limitRequests}｜可用 ${report.availableTokens}`
  }
}

/** 粗估一次模型调用的 token 成本：输入按字符估、输出按请求上限估 */
export function estimateCallTokens(promptChars: number, maxOutputTokens: number): number {
  const input = Math.ceil(promptChars / 2)
  return input + Math.max(64, Math.floor(maxOutputTokens))
}
