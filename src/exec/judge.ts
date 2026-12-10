// 独立评审（9.1.0 重写）。
//
// 9.0.0 的病根：评审输入是子代理的自述（summary + 自己写的 evidence + 自报命令），
// 等于让被评审者自己写证词。子代理越会写，评审越容易过。
//
// 9.1.0 的输入只给"机器看到的事实"：
//   - 机器核验逐条结果（哪条过、哪条没过、为什么）；
//   - 真实产物的路径/字节数（由 verify 核对过）；
//   - 子代理的一句话结论（只作为上下文，不作为证据）；
//   - 验收标准原文（由计划给出，不采信子代理改写）。
//
// 评审输出解析失败 = 不通过（绝不默认通过）。

import type { Failure } from '../core/errors.js'
import { failure } from '../core/errors.js'
import { fail, ok } from '../core/result.js'
import type { Result } from '../core/result.js'
import type { JudgeOutcome, Subtask, SubtaskReport, VerifyOutcome } from '../core/types.js'
import { parseJsonObject, pickArray, pickString, readBoolean, readNumber, readStringArray } from '../adapt/json.js'
import { clampText } from '../core/text.js'

export const JUDGE_INSTRUCTION = [
  '你是独立评审员。只根据"机器核验事实"判断这个子任务是否真的达标，输出 JSON：',
  '{"pass":true,"score":0-100,"gaps":["具体缺口"],"reason":"不超过40字"}',
  '规则：',
  '1) 机器核验没过的项，不要判通过；',
  '2) 只有"产物真实存在、验收逐条有可核对证据、结论与证据一致"才判 pass；',
  '3) 空洞的话（"已完成""已核对"）不算证据；',
  '4) gaps 最多 5 条，每条必须具体到"缺什么、怎么补"；',
  '5) 不要输出解释或 Markdown。',
].join('\n')

export interface JudgeInput {
  task: string
  subtask: Subtask
  report: SubtaskReport
  verify: VerifyOutcome
}

export type JudgeFn = (subtask: Subtask, report: SubtaskReport, verify: VerifyOutcome) => Promise<Result<JudgeOutcome, Failure>>

export interface ParsedJudge {
  passed: boolean
  score: number
  gaps: string[]
  reason: string
}

export function parseJudgePayload(text: string): ParsedJudge | null {
  const record = parseJsonObject(text)
  if (!record) return null
  if (typeof record.pass !== 'boolean') return null
  const score = Math.max(0, Math.min(100, Math.round(readNumber(record.score, record.pass ? 80 : 40))))
  const gaps = readStringArray(pickArray(record, ['gaps', 'issues']), 5, 200)
  const reason = (pickString(record, ['reason', 'why'], 80) ?? '').slice(0, 80)
  return { passed: readBoolean(record.pass, false), score, gaps, reason }
}

/** 组装评审提示：只给事实，不给自夸 */
export function buildJudgePrompt(input: JudgeInput): string {
  const acceptance = input.subtask.acceptance.map((item) => `${item.id} ${item.text}`).join('\n')
  const checks = input.verify.checks.map((check) => `${check.id} ${check.result}｜${check.evidence || '无'}`).join('\n')
  const artifacts =
    input.report.artifacts.length > 0
      ? input.report.artifacts.map((item) => `${item.ref}${item.bytes !== null ? `（${item.bytes} 字节）` : ''}`).join('\n')
      : '（没有声明产物）'
  const commands =
    input.report.commands.length > 0
      ? input.report.commands.map((item) => `${item.cmd} → exit ${item.exit ?? '未知'}（${item.source === 'executed' ? '插件真跑' : '子代理自报'}）`).join('\n')
      : '（没有命令证据）'
  return [
    JUDGE_INSTRUCTION,
    '',
    `【任务】${clampText(input.task, 240, '已截断')}`,
    `【子任务】${input.subtask.id} ${input.subtask.title}`,
    `【主产物】${input.subtask.deliverable}`,
    `【验收标准】\n${acceptance}`,
    `【机器核验】${input.verify.passed ? '通过' : '未通过'}`,
    `【逐条结果】\n${checks || '（无）'}`,
    `【缺口】\n${input.verify.gaps.join('\n') || '（无）'}`,
    `【真实产物】\n${artifacts}`,
    `【命令】\n${commands}`,
  ].join('\n')
}

export async function judgeReport(
  callModel: (prompt: string) => Promise<Result<string, Failure>>,
  input: JudgeInput,
): Promise<Result<JudgeOutcome, Failure>> {
  const prompt = buildJudgePrompt(input)
  const answer = await callModel(prompt)
  if (!answer.ok) return fail(answer.error)
  const parsed = parseJudgePayload(answer.value)
  if (!parsed) {
    return ok({
      passed: false,
      score: 0,
      gaps: ['评审输出不是合法 JSON，按不通过处理'],
      reason: '评审输出不可解析',
    })
  }
  return ok({
    passed: parsed.passed,
    score: parsed.score,
    gaps: parsed.passed ? [] : parsed.gaps.length > 0 ? parsed.gaps : [parsed.reason || '评审未给出具体缺口'],
    reason: parsed.reason || (parsed.passed ? '通过' : '未通过'),
  })
}

export function judgeFailure(outcome: JudgeOutcome): Failure {
  return failure('JUDGE_FAILED', `独立评审未通过：${outcome.gaps.join('；')}`, { detail: outcome })
}