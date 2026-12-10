// 独立评审（9.1.0 第四次全量重写；口径与第二次/第三次一致，只重排实现与措辞）。
//
// 病根回顾：如果评审输入是子代理自己的话（summary + 自写 evidence + 自报命令），
// 等于让被评审者自己写证词——子代理越会写，评审越容易过。
//
// 所以评审输入只放"机器看到的事实"：
//   - 机器核验逐条结果（哪条过、哪条没过、证据文字是什么）；
//   - 机器发现的缺口；
//   - 真实产物清单与命令退出码（并明确标注"插件真跑"或"子代理自报"）；
//   - 验收标准原文（来自计划，不采信子代理改写）。
//
// 不变式：子代理的 summary/自夸一律不进入提示词；评审输出解析失败 = 不通过
// （绝不默认通过）；机器核验没过时，评审即使说"通过"也按不通过处理（机器事实优先）。

import type { Failure } from '../core/errors.js'
import { fail, ok } from '../core/result.js'
import type { Result } from '../core/result.js'
import type { JudgeOutcome, Subtask, SubtaskReport, VerifyOutcome } from '../core/types.js'
import { parseJsonObject, pickArray, pickString, readNumber, readStringArray } from '../adapt/json.js'
import { clampText } from '../core/text.js'

export const JUDGE_INSTRUCTION = [
  '你是独立评审员。你只能依据下面给出的「机器核验事实」判断子任务是否真的达标，输出一个 JSON 对象：',
  '{"pass":true,"score":0-100,"gaps":["具体缺口"],"reason":"不超过40字"}',
  '评审规则：',
  '1) 机器核验没有通过、或证据块不合规的，一律 pass=false；',
  '2) 只有「产物真实存在、验收逐条有可核对证据、结论与证据一致」才允许 pass=true；',
  '3) 子代理的自述、自夸、总结都不算证据；夹带的解释文字也不用采信；',
  '4) gaps 最多 5 条，每条必须具体到「缺什么、怎么补」；',
  '5) 只输出 JSON，不要输出 Markdown、解释或寒暄。',
].join('\n')

/** 评审看到的东西：只有任务、子任务、机器核验结论与交卷里的"声明" */
export interface JudgeInput {
  /** 计划任务（plan.task：原始要求 + 用户补充确认） */
  task: string
  subtask: Subtask
  report: SubtaskReport
  verify: VerifyOutcome
}

/** 由 service 注入的评审闭包：内部走 adapt/llm.ts 的 callModel */
export type JudgeFn = (
  subtask: Subtask,
  report: SubtaskReport,
  verify: VerifyOutcome,
) => Promise<Result<JudgeOutcome, Failure>>

export interface ParsedJudge {
  passed: boolean
  score: number
  gaps: string[]
  reason: string
}

const MAX_JUDGE_GAPS = 5
const MAX_GAP_CHARS = 200
const MAX_REASON_CHARS = 120
/** 评审没说分数时的兜底分：过了按 80，没过按 30（只有解析失败才走 0 分） */
const DEFAULT_SCORE_PASSED = 80
const DEFAULT_SCORE_FAILED = 30
/** 机器核验没过却判"通过"时，评审分被压到这个上限以下 */
const CEILING_WHEN_MACHINE_FAILED = 40

/** 解析评审 JSON；不是对象、pass 不是布尔 → null（调用方按"不通过"处理） */
export function parseJudgePayload(text: string): ParsedJudge | null {
  const record = parseJsonObject(text)
  if (!record) return null
  if (typeof record.pass !== 'boolean') return null
  const rawScore = readNumber(record.score, record.pass ? DEFAULT_SCORE_PASSED : DEFAULT_SCORE_FAILED)
  const score = Math.max(0, Math.min(100, Math.round(rawScore)))
  const gaps = readStringArray(pickArray(record, ['gaps', 'issues', 'problems']), MAX_JUDGE_GAPS, MAX_GAP_CHARS)
  const reason = (pickString(record, ['reason', 'why', 'conclusion'], MAX_REASON_CHARS) ?? '').slice(0, MAX_REASON_CHARS)
  return { passed: record.pass, score, gaps, reason }
}

// ——————————————————————— 提示词素材（全部来自机器事实） ———————————————————————

function acceptanceLines(subtask: Subtask): string {
  return subtask.acceptance.map((item) => `${item.id} ${item.text}`).join('\n') || '（没有验收项）'
}

function checkLines(verify: VerifyOutcome): string {
  return (
    verify.checks
      .map((check) => `${check.id} ${check.result}｜${check.evidence.trim() || '（没有给出证据文字）'}`)
      .join('\n') || '（没有逐条核验记录）'
  )
}

function artifactLines(report: SubtaskReport): string {
  if (report.artifacts.length === 0) return '（子代理没有声明产物）'
  return report.artifacts
    .map((item) => {
      const kind = item.kind === 'file' ? '文件' : item.kind
      const bytes = item.bytes !== null ? `｜声明 ${item.bytes} 字节` : ''
      const hash = item.sha256 ? `｜声明 sha256 ${item.sha256.slice(0, 16)}…` : ''
      return `${kind} ${item.ref}${bytes}${hash}`
    })
    .join('\n')
}

function commandLines(report: SubtaskReport): string {
  if (report.commands.length === 0) return '（没有命令证据）'
  return report.commands
    .map((item) => {
      const source = item.source === 'executed' ? '插件真跑（可信）' : '子代理自报（未核实）'
      return `${item.cmd} → exit ${item.exit ?? '未给出'}｜${source}`
    })
    .join('\n')
}

function gapLines(verify: VerifyOutcome): string {
  if (verify.gaps.length === 0) return '（机器没有发现缺口）'
  return verify.gaps.map((gap, index) => `${index + 1}. ${gap}`).join('\n')
}

/**
 * 组装评审提示：只给机器事实，不给子代理的自我评价。
 * 特别注意：这里刻意不拼 report.summary / report.question —— 那是子代理的自述，
 * 一旦进入提示词就会被评审当成证据。
 */
export function buildJudgePrompt(input: JudgeInput): string {
  const { subtask, verify, report } = input
  return [
    JUDGE_INSTRUCTION,
    '',
    '【机器核验事实】下面每一行都来自插件对磁盘与命令的真实检查，不是子代理的叙述。',
    `【计划任务】${clampText(input.task, 240, '已截断')}`,
    `【子任务】${subtask.id} ${subtask.title}`,
    `【主产物】${subtask.deliverable}`,
    `【验收标准（计划原文）】\n${acceptanceLines(subtask)}`,
    `【机器核验结论】${verify.passed ? '通过' : '未通过'}｜证据块合规：${verify.evidenceOk ? '是' : '否'}`,
    `【逐条核验（机器）】\n${checkLines(verify)}`,
    `【机器发现的缺口】\n${gapLines(verify)}`,
    `【产物清单（子代理声明）】\n${artifactLines(report)}`,
    `【命令与退出码（真跑/自报已标注）】\n${commandLines(report)}`,
    '',
    '注意：「产物清单」与「命令」只说明子代理声明了什么；是否真实存在、退出码是否可信，一律以「机器核验结论」为准。',
    '现在只输出一个 JSON 对象。',
  ].join('\n')
}

// ——————————————————————— 判定 ———————————————————————

/**
 * 调一次评审模型并解析结论。
 * - 模型调用失败 → 返回 fail（由调度器如实记为"评审没做成"，不冒充通过）；
 * - 输出不可解析 → 按"不通过"处理；
 * - 机器核验没过 → 评审不能判通过。
 */
export async function judgeReport(
  callModel: (prompt: string) => Promise<Result<string, Failure>>,
  input: JudgeInput,
): Promise<Result<JudgeOutcome, Failure>> {
  const answer = await callModel(buildJudgePrompt(input))
  if (!answer.ok) return fail(answer.error)

  const parsed = parseJudgePayload(answer.value)
  if (!parsed) {
    return ok({
      passed: false,
      score: 0,
      gaps: [`评审输出不是合法 JSON（按不通过处理）`],
      reason: '评审输出不可解析',
    })
  }

  // 机器事实优先：核验没过或证据不合规时，评审说"通过"也翻不了案
  const machinePassed = input.verify.passed && input.verify.evidenceOk
  if (!machinePassed && parsed.passed) {
    const gaps = input.verify.gaps.length > 0 ? input.verify.gaps.slice(0, MAX_JUDGE_GAPS) : ['机器核验未通过，评审不能判通过']
    return ok({
      passed: false,
      score: Math.min(parsed.score, CEILING_WHEN_MACHINE_FAILED),
      gaps,
      reason: '机器核验未通过，评审不能判通过',
    })
  }

  if (!parsed.passed) {
    const gaps = parsed.gaps.length > 0 ? parsed.gaps : [parsed.reason || '评审没有给出具体缺口']
    return ok({ passed: false, score: parsed.score, gaps, reason: parsed.reason || '评审未通过' })
  }

  return ok({ passed: true, score: parsed.score, gaps: [], reason: parsed.reason || '通过' })
}
