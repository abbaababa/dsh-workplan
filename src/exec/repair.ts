// 返修决策（9.1.0 第四次全量重写；口径与第二次/第三次一致，只重排实现与措辞）。
//
// 病根回顾：
//   - 返修失败被静默吞掉，唯一一次机会被消耗，用户只看到旧的"核验没通过"文案；
//   - 不区分"补证据就能过"和"根本做错了"，后者越修越贵；
//   - 返修任务书把整份任务重发一遍，子代理把做过的活再做一遍。
//
// 不变式：
//   - 只有「有具体缺口 + 还付得起 + 没超过上限」才返修；
//   - 返修任务书只追加缺口，明确"只补缺口，不重做已通过的部分"；
//   - 返修失败由调度器如实标 blocked，并写清真实原因；
//   - 没有具体缺口时不返修（无从下手，返修只会烧钱）。

import type { JudgeOutcome, VerifyOutcome } from '../core/types.js'

export interface RepairInput {
  /** 本子任务已经返修过几次 */
  repairs: number
  /** 允许的返修上限（来自配置） */
  maxRepairs: number
  /** 预算是否还付得起一次返修 */
  budgetOk: boolean
  verify: VerifyOutcome
  judge: JudgeOutcome | null
}

export interface RepairDecision {
  repair: boolean
  /** 返修任务书里只带这些缺口 */
  gaps: string[]
  reason: string
}

/** 返修只补最关键的几处，不扩散：多带一条缺口就多一次"顺手重做"的风险 */
const MAX_REPAIR_GAPS = 6

/**
 * 缺口合并：核验没通过就带核验缺口，评审没通过就带评审缺口；
 * 去重、去空、截断到前 6 条，顺序保持"机器先、评审后"。
 */
function collectGaps(verify: VerifyOutcome, judge: JudgeOutcome | null): string[] {
  const raw = [...(verify.passed ? [] : verify.gaps), ...(judge && !judge.passed ? judge.gaps : [])]
  const unique: string[] = []
  for (const item of raw) {
    const text = typeof item === 'string' ? item.trim() : ''
    if (!text || unique.includes(text)) continue
    unique.push(text)
    if (unique.length >= MAX_REPAIR_GAPS) break
  }
  return unique
}

/** 返修决策：三道闸门全过才返修（有缺口 / 未超上限 / 付得起） */
export function decideRepair(input: RepairInput): RepairDecision {
  const gaps = collectGaps(input.verify, input.judge)
  if (gaps.length === 0) return { repair: false, gaps: [], reason: '没有具体缺口，返修无从下手' }

  if (input.repairs >= input.maxRepairs) {
    return { repair: false, gaps, reason: `已达到返修上限（${input.repairs}/${input.maxRepairs} 次）` }
  }
  if (!input.budgetOk) return { repair: false, gaps, reason: '预算不足，返修会继续花钱，已停止' }

  return {
    repair: true,
    gaps,
    reason: `有 ${gaps.length} 处具体缺口，返修第 ${input.repairs + 1} 次（上限 ${input.maxRepairs} 次）`,
  }
}

/**
 * 返修任务书：保留原任务书（验收/纪律/证据协议都在），只追加"上一轮没通过的原因"。
 * 没有缺口时原样返回，避免给子代理一份空的"返修"说明。
 */
export function buildRepairBrief(brief: string, gaps: readonly string[]): string {
  const list = gaps
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter(Boolean)
    .slice(0, MAX_REPAIR_GAPS)
  if (list.length === 0) return brief

  const numbered = list.map((item, index) => `${index + 1}. ${item}`).join('\n')
  return [
    brief,
    '',
    '【上一轮没通过的原因（必须先修这些）】',
    numbered,
    '【返修纪律】',
    '1) 只补正上面列出的缺口，不要重做已经通过的部分，不要扩大范围；',
    '2) 如果缺口是"证据不足"，把真实证据补进证据块（真实路径 + 关键数字/命令输出）；',
    '3) 如果缺口是"产物不合格"，就修产物，并重新给出真实字节数与指纹；',
    '4) 修完仍要附完整证据块，暗号必须与原任务书一致；不许编造。',
  ].join('\n')
}
