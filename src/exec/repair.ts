// 返修决策：只在"确实有具体缺口 + 还付得起"时才返修，且只返修一次。
// 返修不是重做：只针对缺口补正，已经做对的部分不再重跑（省 token、避免回退）。

import type { JudgeOutcome, VerifyOutcome } from '../core/types.js'

export interface RepairInput {
  repairs: number
  maxRepairs: number
  budgetOk: boolean
  verify: VerifyOutcome
  judge: JudgeOutcome | null
}

export interface RepairDecision {
  repair: boolean
  gaps: string[]
  reason: string
}

export function decideRepair(input: RepairInput): RepairDecision {
  const gaps = [...(input.verify.passed ? [] : input.verify.gaps), ...(input.judge && !input.judge.passed ? input.judge.gaps : [])]
  const unique = [...new Set(gaps.map((item) => item.trim()).filter(Boolean))]
  if (unique.length === 0) return { repair: false, gaps: [], reason: '没有具体缺口' }
  if (input.repairs >= input.maxRepairs) return { repair: false, gaps: unique, reason: `已达到返修上限（${input.maxRepairs} 次）` }
  if (!input.budgetOk) return { repair: false, gaps: unique, reason: '预算不足，先不返修' }
  return { repair: true, gaps: unique.slice(0, 8), reason: '有具体缺口，返修一次' }
}

/** 返修任务书：在原始任务书后面追加"上一轮没通过的原因"，明确只修这些 */
export function buildRepairBrief(brief: string, gaps: readonly string[]): string {
  const list = gaps.slice(0, 8).map((item, index) => `${index + 1}. ${item}`).join('\n')
  return [
    brief,
    '',
    '【上一轮没通过的原因（必须先修这些）】',
    list,
    '【返修纪律】只补正上面列出的缺口，不要重做已经做对的部分，不要扩大范围；修完仍要附完整证据块。',
  ].join('\n')
}
