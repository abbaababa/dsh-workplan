// 返修决策（9.1.0 重写）。
//
// 9.0.0 的病根：
//   - 返修失败被静默吞掉，唯一一次机会被消耗，用户只看到"核验没通过"的旧文案；
//   - 返修没有区分"能靠补证据修好"和"根本做错了"，后者越修越贵。
//
// 9.1.0：
//   - 只有"有具体缺口 + 还付得起 + 没超过上限"才返修；
//   - 返修任务书只追加缺口，要求"只补缺口，不重做已通过的部分"；
//   - 返修失败要单独记录，并由调度器如实标 blocked。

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
  const gaps = [
    ...(input.verify.passed ? [] : input.verify.gaps),
    ...(input.judge && !input.judge.passed ? input.judge.gaps : []),
  ]
  const unique = [...new Set(gaps.map((item) => item.trim()).filter(Boolean))]
  if (unique.length === 0) return { repair: false, gaps: [], reason: '没有具体缺口' }
  if (input.repairs >= input.maxRepairs) return { repair: false, gaps: unique, reason: `已达到返修上限（${input.maxRepairs} 次）` }
  if (!input.budgetOk) return { repair: false, gaps: unique, reason: '预算不足，先不返修' }
  return { repair: true, gaps: unique.slice(0, 6), reason: '有具体缺口，返修一次' }
}

/** 返修任务书：在原始任务书后面追加"上一轮没通过的原因"，明确只修这些 */
export function buildRepairBrief(brief: string, gaps: readonly string[]): string {
  const list = gaps.slice(0, 6).map((item, index) => `${index + 1}. ${item}`).join('\n')
  return [
    brief,
    '',
    '【上一轮没通过的原因（必须先修这些）】',
    list,
    '【返修纪律】只补正上面列出的缺口，不要重做已经通过的部分，不要扩大范围；',
    '如果缺口是"证据不足"，就把真实证据补进证据块；如果缺口是"产物不合格"，就修产物并重新给出真实字节数与指纹；',
    '修完仍要附完整证据块，暗号必须与原任务书一致。',
  ].join('\n')
}