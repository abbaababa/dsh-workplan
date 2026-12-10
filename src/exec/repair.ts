// 返修决策（9.1.0 第六次全量重写；判定口径与第二至第五次完全一致，仅重新组织实现与注释）。
//
// 要守住的三条老规矩：
//   1. 返修门槛 = 有具体缺口 + 还有返修额度 + 预算付得起，缺一条就停；
//   2. 返修任务书只追加缺口，不重发整份任务，明确要求"只补缺口、不重做已通过的部分"；
//   3. 返修失败由调度器如实标 blocked 并写明原因；没有具体缺口时干脆不返修。
//
// 本文件是纯函数模块：不读盘、不调模型、不改入参，只做"该不该返修 + 任务书怎么拼"。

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

/** 缺口清洗：非字符串一律当空串；调用方可能来自旧版本/外部脚本，不能假设类型一定对 */
function gapText(item: unknown): string {
  return typeof item === 'string' ? item.trim() : ''
}

/**
 * 合并两头缺口：机器核验没过就带上核验缺口，评审没过就带上评审缺口。
 * 顺序固定为"机器先、评审后"，运行时去空、去重，最多保留前 6 条。
 */
function mergeGaps(verify: VerifyOutcome, judge: JudgeOutcome | null): string[] {
  const machineGaps = verify.passed ? [] : verify.gaps
  const judgeGaps = judge !== null && !judge.passed ? judge.gaps : []

  const kept: string[] = []
  const seen = new Set<string>()
  for (const item of [...machineGaps, ...judgeGaps]) {
    const text = gapText(item)
    if (text.length === 0 || seen.has(text)) continue
    seen.add(text)
    kept.push(text)
    if (kept.length === MAX_REPAIR_GAPS) break
  }
  return kept
}

/**
 * 返修决策：三道闸门依次过（有缺口 → 未超上限 → 付得起），全过才返修。
 * 顺序固定：先判断"有没有可修的东西"，再判断"还让不让修"，最后判断"修得起吗"，
 * 这样任何一个分支都能给出最贴近当前局面的原因。
 */
export function decideRepair(input: RepairInput): RepairDecision {
  const gaps = mergeGaps(input.verify, input.judge)
  if (gaps.length === 0) {
    return { repair: false, gaps: [], reason: '没有具体缺口，返修无从下手' }
  }
  if (input.repairs >= input.maxRepairs) {
    return { repair: false, gaps, reason: `已达到返修上限（${input.repairs}/${input.maxRepairs} 次）` }
  }
  if (!input.budgetOk) {
    return { repair: false, gaps, reason: '预算不足，返修会继续花钱，已停止' }
  }
  return {
    repair: true,
    gaps,
    reason: `有 ${gaps.length} 处具体缺口，返修第 ${input.repairs + 1} 次（上限 ${input.maxRepairs} 次）`,
  }
}

/** 返修任务书末尾的纪律：只补缺口、证据要真、暗号照旧 */
const REPAIR_DISCIPLINE = [
  '1) 只补正上面列出的缺口，不要重做已经通过的部分，不要扩大范围；',
  '2) 如果缺口是"证据不足"，把真实证据补进证据块（真实路径 + 关键数字/命令输出）；',
  '3) 如果缺口是"产物不合格"，就修产物，并重新给出真实字节数与指纹；',
  '4) 修完仍要附完整证据块，暗号必须与原任务书一致；不许编造。',
]

/**
 * 返修任务书：原任务书原样保留（验收、纪律、证据协议都在），只在末尾追加"上一轮没通过的原因"。
 * 缺口清洗后为空时原样返回，绝不塞一份空洞的"返修说明"。
 */
export function buildRepairBrief(brief: string, gaps: readonly string[]): string {
  const cleaned: string[] = []
  for (const item of gaps) {
    if (cleaned.length === MAX_REPAIR_GAPS) break
    const text = gapText(item)
    if (text) cleaned.push(text)
  }
  if (cleaned.length === 0) return brief

  const numbered = cleaned.map((item, index) => `${index + 1}. ${item}`).join('\n')
  return [
    brief,
    '',
    '【上一轮没通过的原因（必须先修这些）】',
    numbered,
    '【返修纪律】',
    ...REPAIR_DISCIPLINE,
  ].join('\n')
}
