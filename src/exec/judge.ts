// 独立评审：换一个"只看事实"的视角，回答一个问题——这份交付能不能给用户看。
// 关键约束：机器核验没过就不调模型（省钱）；评审只拿事实，不拿子任务的自夸。

import type { Failure } from '../core/errors.js'
import { fail, ok } from '../core/result.js'
import type { Result } from '../core/result.js'
import { clampText } from '../core/text.js'
import { parseStructured, readBoolean, readNumber, readString, readStringArray } from '../adapt/protocol.js'
import type { JudgeOutcome, Subtask, SubtaskReport, VerifyOutcome } from '../core/types.js'

export interface JudgeInput {
  task: string
  subtask: Subtask
  report: SubtaskReport
  verify: VerifyOutcome
}

export const JUDGE_INSTRUCTION = [
  '你是独立评审，只依据下面给出的事实判断，不接受自述。',
  '只输出 JSON：{"passed":true,"score":0-100,"gaps":["具体缺口"],"reason":"不超过40字"}',
  '不通过时 gaps 必须写清"还差什么、怎么补"，让人能照着改；不要写空话。',
].join('\n')

export function buildJudgePrompt(input: JudgeInput): string {
  const acceptance = input.subtask.acceptance
    .map((item) => `${item.id} ${clampText(item.text, 120)}`)
    .join('；')
  const checks = input.report.acceptance
    .map((item) => `${item.id} ${item.result}｜${clampText(item.evidence || '无证据', 160)}`)
    .join('\n')
  const commands = input.report.commands.map((item) => `${clampText(item.cmd, 120)} → exit ${item.exit ?? '未提供'}`).join('\n')
  const artifacts = input.report.artifacts.map((item) => `${item.kind}:${clampText(item.ref, 120)}`).join('；')

  return [
    JUDGE_INSTRUCTION,
    `任务要求（节选）：${clampText(input.task, 300)}`,
    `子任务：${input.subtask.id} ${clampText(input.subtask.title, 60)}`,
    `应交付：${clampText(input.subtask.deliverable, 120)}`,
    `验收标准：${acceptance}`,
    `交卷摘要：${clampText(input.report.summary || '（无）', 300)}`,
    `验收回应：\n${checks}`,
    commands ? `命令证据：\n${commands}` : '命令证据：无',
    artifacts ? `产物：${artifacts}` : '产物：无',
    input.verify.gaps.length > 0 ? `机器核验问题：${input.verify.gaps.slice(0, 5).map((item) => clampText(item, 120)).join('；')}` : '机器核验：通过',
  ]
    .filter(Boolean)
    .join('\n')
}

export function parseVerdict(text: string): Result<JudgeOutcome, Failure> {
  const parsed = parseStructured(text, 'json-text')
  if (!parsed.ok) return fail({ ...parsed.error, detail: text.slice(0, 300) })
  const record = parsed.value
  const passed = readBoolean(record.passed ?? record.ok ?? record.result, false)
  const score = Math.max(0, Math.min(100, readNumber(record.score, passed ? 80 : 40)))
  const PLACEHOLDER = /^(无|无缺口|没有|none|n\/a|-|—|nothing|null)$/i
  const gaps = readStringArray(record.gaps ?? record.issues, 8, 200)
    .map((item) => item.trim())
    .filter((item) => item.length > 0 && !PLACEHOLDER.test(item))
  const reason = readString(record.reason ?? record.comment, '').slice(0, 120) || (passed ? '通过' : '未通过')
  // 评审通过时缺口一律清空：模型常把"无"写进 gaps，界面不能把它当成问题展示
  if (passed) return ok({ passed, score, gaps: [], reason })
  if (gaps.length === 0) gaps.push('评审未通过但没有说明缺口')
  return ok({ passed, score, gaps, reason })
}

export async function judgeReport(
  callModel: (prompt: string) => Promise<Result<string, Failure>>,
  input: JudgeInput,
): Promise<Result<JudgeOutcome, Failure>> {
  // 机器核验没过 → 直接判不通过，不花这次钱
  if (!input.verify.passed) {
    return ok({ passed: false, score: 0, gaps: input.verify.gaps.slice(0, 8), reason: '机器核验未通过' })
  }
  const answer = await callModel(buildJudgePrompt(input))
  if (!answer.ok) return fail(answer.error)
  return parseVerdict(answer.value)
}
