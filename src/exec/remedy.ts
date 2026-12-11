// 失败分型与补救建议（兼容层源码重写；判定顺序与对外契约不变）。
//
// 为什么要把"失败"再分一次类：同一个"没通过"背后的病根完全不同——
//   - 模型脑子不够（推理不足）：升一档再想一次才有用；
//   - 工具/网络/权限/命令不存在：换工具、换数据源、修环境，升档纯属白烧钱；
//   - 证据块不合规（暗号/格式/模板）：把已经交上来的证据重放核验即可，不必重跑子代理；
//   - 预算/取消/超时：只能暂停等用户加预算或决定，绝不偷偷降档；
//   - 拿不准：安全默认"停手"，不自动升档。
//
// 本模块是纯函数：不读盘、不调模型、不改入参，只回答"这是哪一类失败 + 建议怎么补救 + 一句人话原因"。
// 判定顺序（先命中先返回，顺序就是规则本身）：
//   1. failure.code 属于 CANCELLED / PLAN_BUDGET_EXCEEDED / SUBTASK_TIMEOUT → budget / pause；
//   2. 核验缺口命中工具/环境特征（退出码、curl、网络、ECONN、权限、not found、命令不存在、timeout）→ tool / retry-tool；
//   3. 核验缺口命中证据特征（证据、暗号、格式、模板）→ evidence / replay；
//   4. 有评审结论且"没通过"（passed=false，或分数 <80，或给出了缺口）→ reasoning / escalate；
//   5. 其余核验未通过（VERIFY_FAILED）→ reasoning / escalate；
//   6. 其它一律 unknown / stop（安全默认，不自动升档）。
//
// 边界口径：
//   - 只看"核验缺口"（verify 未通过时的 gaps）；评审缺口不参与工具/证据分型，避免把"评审员不满意"误判成环境问题；
//   - 缺口文本做大小写不敏感匹配（ECONN、curl、timeout 可能来自英文报错）；
//   - 分型只是"建议"，最终做不做由调度器按档位、预算与既有状态机决定。

import type { Failure } from '../core/errors.js'
import type { FailureClass, JudgeOutcome, Remedy, VerifyOutcome } from '../core/types.js'

/** 分类结论：kind 决定病根，remedy 决定下一步动作，reason 给界面/日志一句人话 */
export interface FailureClassification {
  kind: FailureClass
  remedy: Remedy
  reason: string
}

/** classifyFailure 的输入：三者都可缺省（旧调用/异常路径只拿得到其中一部分） */
export interface FailureSignals {
  failure?: Failure | null
  verify?: VerifyOutcome | null
  judge?: JudgeOutcome | null
}

/** 第一优先：这些错误码说明"资源/时间被卡住了"，唯一正确的动作是暂停问用户 */
const PAUSE_CODES: ReadonlySet<Failure['code']> = new Set(['CANCELLED', 'PLAN_BUDGET_EXCEEDED', 'SUBTASK_TIMEOUT'])

/** 工具/环境特征：命令跑不通、网络不通、权限不够、程序找不到、超时 */
const TOOL_PATTERN = /退出码|curl|网络|ECONN|权限|not found|命令不存在|timed? ?out/i

/** 证据特征：交卷格式/暗号/模板/证据本身的问题 */
const EVIDENCE_PATTERN = /证据|暗号|格式|模板/

/** 评审分低于这个数就算"质量真的不够"（与调度器升档门槛同一口径） */
const SCORE_FLOOR = 80

/** 原因截断长度：太长会把日志和备注撑爆 */
const REASON_SLICE = 120

/** 取"核验未通过时的缺口"；核验通过（或没有核验）时没有缺口可分类 */
function verificationGaps(verify: VerifyOutcome | null | undefined): string[] {
  if (!verify || verify.passed) return []
  return verify.gaps.filter((gap) => typeof gap === 'string' && gap.trim().length > 0)
}

/** 评审是否算"没通过"：明确判否、分数不够、或者给出了具体缺口，三者满足其一 */
function judgeUnhappy(judge: JudgeOutcome | null | undefined): boolean {
  if (!judge) return false
  return judge.passed === false || judge.score < SCORE_FLOOR || judge.gaps.length > 0
}

/** 把缺口压成一句短原因：太长会把日志和备注撑爆 */
function brief(text: string): string {
  return text.trim().slice(0, REASON_SLICE)
}

/** 第一条命中某类特征的缺口：先命中先用，不做优先级排序 */
function firstGapMatching(gaps: readonly string[], pattern: RegExp): string | null {
  for (const gap of gaps) {
    if (pattern.test(gap)) return gap
  }
  return null
}

/** 暂停类失败：预算/取消/超时只停手问人，不改档、不重试 */
function pauseClassification(failure: Failure): FailureClassification {
  return {
    kind: 'budget',
    remedy: 'pause',
    reason: `错误码 ${failure.code} 属于预算/取消/超时，只能暂停等用户决定：${brief(failure.message)}`,
  }
}

/** 证据类失败：已交证据还能重放，不急着让子代理重跑 */
function evidenceClassification(gap: string): FailureClassification {
  return { kind: 'evidence', remedy: 'replay', reason: `核验缺口指向证据块问题：${brief(gap)}` }
}

/** 工具类失败：同档换手段重试，绝不加钱升档 */
function toolClassification(gap: string): FailureClassification {
  return { kind: 'tool', remedy: 'retry-tool', reason: `核验缺口指向工具/环境问题：${brief(gap)}` }
}

/** 评审没过：这是"质量/推理"信号，允许升一档（是否真升由调度器再判） */
function judgeClassification(judge: JudgeOutcome): FailureClassification {
  const score = Number.isFinite(judge.score) ? judge.score : 0
  const why = judge.reason || judge.gaps[0] || '未给出理由'
  return { kind: 'reasoning', remedy: 'escalate', reason: `独立评审没有通过（${score} 分）：${brief(why)}` }
}

/** 核验没过但没有任何工具/证据特征：按"推理不足"处理 */
function verifyClassification(gaps: readonly string[]): FailureClassification {
  const firstGap = gaps[0] ?? '核验未通过（没有给出具体缺口）'
  return { kind: 'reasoning', remedy: 'escalate', reason: `机器核验未通过：${brief(firstGap)}` }
}

/** 拿不准：安全默认停手，绝不猜着升档 */
function unknownClassification(failure: Failure | null): FailureClassification {
  return {
    kind: 'unknown',
    remedy: 'stop',
    reason: failure ? `未归类的失败（${failure.code}）：${brief(failure.message)}` : '没有可判定的失败信息',
  }
}

/**
 * 失败分型（唯一入口）。
 * 先看错误码（预算/取消/超时），再看核验缺口的特征（工具/证据），再看评审，
 * 最后把"其余核验未通过"归为推理不足，其它未知一律停手。
 */
export function classifyFailure(input: FailureSignals): FailureClassification {
  const failure = input.failure ?? null
  const verify = input.verify ?? null
  const judge = input.judge ?? null

  // 1) 预算/取消/超时：只暂停，不改档、不重试
  if (failure && PAUSE_CODES.has(failure.code)) return pauseClassification(failure)

  const gaps = verificationGaps(verify)

  // 2) 核验缺口指向工具/环境：同档换工具重试，绝不升档
  const toolGap = firstGapMatching(gaps, TOOL_PATTERN)
  if (toolGap !== null) return toolClassification(toolGap)

  // 3) 核验缺口指向证据块：重放已交证据，不重跑子代理
  const evidenceGap = firstGapMatching(gaps, EVIDENCE_PATTERN)
  if (evidenceGap !== null) return evidenceClassification(evidenceGap)

  // 4) 评审没过：这是"质量/推理"信号，允许升一档（是否真升由调度器再判）
  if (judge && judgeUnhappy(judge)) return judgeClassification(judge)

  // 5) 其余核验未通过：没有工具/证据特征，就按"推理不足"处理
  const verifyFailed = (verify !== null && !verify.passed) || failure?.code === 'VERIFY_FAILED'
  if (verifyFailed) return verifyClassification(gaps)

  // 6) 其它：拿不准就停手，绝不猜着升档
  return unknownClassification(failure)
}
