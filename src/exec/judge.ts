// 独立评审（兼容层源码重写；输入口径与对外契约不变）。
//
// 病根：把子代理自己的话当评审依据，等于让被评审者自己写证词；子代理越会写，评审越容易过。
//
// 因此评审输入只允许出现"机器看到的事实"：
//   - 机器核验的逐条结果（过了哪条、没过哪条、证据原文）；
//   - 机器发现的缺口；
//   - 子代理声明的产物清单与命令退出码（明确标注"插件真跑"还是"子代理自报"）；
//   - 验收标准原文（来自计划，不采信子代理的改写）。
//
// 三条不变式：
//   1. report.summary / report.question 这类自述绝不进入提示词；
//   2. 评审输出解析失败 = 不通过（绝不默认通过）；
//   3. 机器核验没过时，评审即使说"通过"也按不通过处理（机器事实优先）。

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

/** 评审看到的东西：任务、子任务、机器核验结论，以及交卷里的"声明"（不是证据本身） */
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

/* ── 一、解析阈值 ─────────────────────────────────────────────────── */

/** 评审缺口最多 5 条：太多会淹没"最该先补的那一条" */
const MAX_JUDGE_GAPS = 5
const MAX_GAP_CHARS = 200
const MAX_REASON_CHARS = 120
/** 评审没给分数时的兜底分：通过按 80、不通过按 30；解析失败才走 0 分 */
const DEFAULT_SCORE_PASSED = 80
const DEFAULT_SCORE_FAILED = 30
/** 机器核验没过却判"通过"时，评审分被压到这个上限 */
const CEILING_WHEN_MACHINE_FAILED = 40
/** 任务原文进提示词前的截断长度：够看懂目标，不把整段长文塞进评审 */
const MAX_TASK_CHARS = 240

/* ── 二、解析：输出不合规就是"没有结论" ───────────────────────────── */

/** 分数归一：四舍五入后夹到 0-100，外面再传脏值也只会在合法区间里 */
function clampScore(raw: number): number {
  return Math.max(0, Math.min(100, Math.round(raw)))
}

/** 解析评审 JSON：不是对象或 pass 不是布尔值 → null，由调用方按"不通过"处理 */
export function parseJudgePayload(text: string): ParsedJudge | null {
  const record = parseJsonObject(text)
  if (!record || typeof record.pass !== 'boolean') return null

  const fallback = record.pass ? DEFAULT_SCORE_PASSED : DEFAULT_SCORE_FAILED
  const score = clampScore(readNumber(record.score, fallback))
  const gaps = readStringArray(pickArray(record, ['gaps', 'issues', 'problems']), MAX_JUDGE_GAPS, MAX_GAP_CHARS)
  const reason = (pickString(record, ['reason', 'why', 'conclusion'], MAX_REASON_CHARS) ?? '').slice(0, MAX_REASON_CHARS)
  return { passed: record.pass, score, gaps, reason }
}

/* ── 三、提示词素材：每一行都来自机器事实 ─────────────────────────── */

/** 验收标准：来自计划原文（子代理改写的一律不采信） */
function acceptanceLines(subtask: Subtask): string {
  const lines = subtask.acceptance.map((item) => `${item.id} ${item.text}`)
  return lines.length > 0 ? lines.join('\n') : '（没有验收项）'
}

/** 机器逐条核验：结果 + 证据原文 */
function checkLines(verify: VerifyOutcome): string {
  const lines = verify.checks.map(
    (check) => `${check.id} ${check.result}｜${check.evidence.trim() || '（没有给出证据文字）'}`,
  )
  return lines.length > 0 ? lines.join('\n') : '（没有逐条核验记录）'
}

/** 产物清单：只列"子代理声明了什么"，真假由机器核验结论负责 */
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

/** 命令证据：真跑与自报必须分开标注，绝不让自报显得像实测 */
function commandLines(report: SubtaskReport): string {
  if (report.commands.length === 0) return '（没有命令证据）'
  return report.commands
    .map((item) => {
      const trust = item.source === 'executed' ? '插件真跑（可信）' : '子代理自报（未核实）'
      return `${item.cmd} → exit ${item.exit ?? '未给出'}｜${trust}`
    })
    .join('\n')
}

/** 机器缺口：编号列出，顺序即核验发现顺序 */
function gapLines(verify: VerifyOutcome): string {
  if (verify.gaps.length === 0) return '（机器没有发现缺口）'
  return verify.gaps.map((gap, index) => `${index + 1}. ${gap}`).join('\n')
}

/** 机器核验这一段：结论 + 逐条 + 缺口，全部是插件自己检查出来的事实 */
function machineFactsBlock(subtask: Subtask, verify: VerifyOutcome): string[] {
  return [
    `【验收标准（计划原文）】\n${acceptanceLines(subtask)}`,
    `【机器核验结论】${verify.passed ? '通过' : '未通过'}｜证据块合规：${verify.evidenceOk ? '是' : '否'}`,
    `【逐条核验（机器）】\n${checkLines(verify)}`,
    `【机器发现的缺口】\n${gapLines(verify)}`,
  ]
}

/** 声明那一段：子代理说的东西，只能当"声明"，不能当证据 */
function declarationBlock(report: SubtaskReport): string[] {
  return [
    `【产物清单（子代理声明）】\n${artifactLines(report)}`,
    `【命令与退出码（真跑/自报已标注）】\n${commandLines(report)}`,
  ]
}

/**
 * 组装评审提示：只给机器事实，不给子代理的自我评价。
 * 这里刻意不拼 report.summary / report.question：那是子代理的自述，进提示词就会被当成证据。
 */
export function buildJudgePrompt(input: JudgeInput): string {
  const { subtask, verify, report } = input

  const header = [
    JUDGE_INSTRUCTION,
    '',
    '【机器核验事实】下面每一行都来自插件对磁盘与命令的真实检查，不是子代理的叙述。',
    `【计划任务】${clampText(input.task, MAX_TASK_CHARS, '已截断')}`,
    `【子任务】${subtask.id} ${subtask.title}`,
    `【主产物】${subtask.deliverable}`,
  ]
  const footer = [
    '',
    '注意：「产物清单」与「命令」只说明子代理声明了什么；是否真实存在、退出码是否可信，一律以「机器核验结论」为准。',
    '现在只输出一个 JSON 对象。',
  ]
  return [...header, ...machineFactsBlock(subtask, verify), ...declarationBlock(report), ...footer].join('\n')
}

/* ── 四、判定：机器事实优先 ───────────────────────────────────────── */

/** 机器核验没通过时，评审声称的"通过"一律作废，缺口用机器缺口顶上 */
function overridePassing(parsed: ParsedJudge, verify: VerifyOutcome): JudgeOutcome {
  const gaps = verify.gaps.length > 0 ? verify.gaps.slice(0, MAX_JUDGE_GAPS) : ['机器核验未通过，评审不能判通过']
  return {
    passed: false,
    score: Math.min(parsed.score, CEILING_WHEN_MACHINE_FAILED),
    gaps,
    reason: '机器核验未通过，评审不能判通过',
  }
}

/** 解析失败：按不通过处理，绝不默认通过（0 分是为了让看板一眼看出"没评审成"） */
function unparsableOutcome(): JudgeOutcome {
  return {
    passed: false,
    score: 0,
    gaps: ['评审输出不是合法 JSON（按不通过处理）'],
    reason: '评审输出不可解析',
  }
}

/** 评审明确判不通过：缺口优先用评审给的，没给就用理由兜底 */
function rejectedOutcome(parsed: ParsedJudge): JudgeOutcome {
  const gaps = parsed.gaps.length > 0 ? parsed.gaps : [parsed.reason || '评审没有给出具体缺口']
  return { passed: false, score: parsed.score, gaps, reason: parsed.reason || '评审未通过' }
}

/**
 * 调一次评审模型并解析结论。
 * - 模型调用失败 → fail（调度器如实记为"评审没做成"，不冒充通过）；
 * - 输出不可解析 → 不通过；
 * - 机器核验没过 → 评审不能判通过。
 */
export async function judgeReport(
  callModel: (prompt: string) => Promise<Result<string, Failure>>,
  input: JudgeInput,
): Promise<Result<JudgeOutcome, Failure>> {
  const answer = await callModel(buildJudgePrompt(input))
  if (!answer.ok) return fail(answer.error)

  const parsed = parseJudgePayload(answer.value)
  if (!parsed) return ok(unparsableOutcome())

  const machinePassed = input.verify.passed && input.verify.evidenceOk
  if (!machinePassed && parsed.passed) return ok(overridePassing(parsed, input.verify))

  if (!parsed.passed) return ok(rejectedOutcome(parsed))

  return ok({ passed: true, score: parsed.score, gaps: [], reason: parsed.reason || '通过' })
}
