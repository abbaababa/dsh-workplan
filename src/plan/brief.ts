// 任务书（9.1.0 重写）：给子代理的"一次说清"的施工单。
//
// 目标：不重复、不遗漏、不注水；任务书里每句话都必须是子代理做决定时真正需要的。
//
// 修复 9.0.0 的病根：
//   1. 每份任务书都复制整段任务原文（几百到上千字 × 每个子任务）→ 现在只给
//      "共享摘要 + 300 字只读锚点"，其余用指针。
//   2. 证据模板直接内嵌在任务书里，子代理抄回来就算证据 → 现在模板用占位符，
//      真暗号单独给出，且证据必须引用真实产物。
//   3. 超预算压缩时把"只读纪律"一起砍掉 → 现在纪律/验收/暗号是不可压缩块。

import { clampText, estimateTokens } from '../core/text.js'
import type { Subtask } from '../core/types.js'
import { EVIDENCE_START, EVIDENCE_END } from './evidence.js'

export { EVIDENCE_START, EVIDENCE_END }

/** 证据块模板：字段名与 evidence.ts 的解析器严格对应，改一处必须同时改两处 */
export const EVIDENCE_TEMPLATE = [
  `${EVIDENCE_START} nonce=<任务书给你的暗号>>>`,
  'status: done | partial | blocked',
  'summary: 一句话结论',
  'acceptance:',
  'A1: pass | 具体证据（文件路径/关键数字/命令输出摘要）',
  'A2: fail | 缺什么',
  'artifacts:',
  '- path: 产出文件路径 | bytes: 1234 | sha256: <64位hex，可留空>',
  'commands:',
  '- cmd: 实际执行的命令 | exit: 0 | output: 末 200 字',
  EVIDENCE_END,
].join('\n')

export function buildEvidenceInstruction(nonce?: string): string {
  const secret = nonce && nonce.length > 0 ? nonce : '<任务书给你的暗号>'
  return [
    `【交卷格式（必须原样带回暗号）】暗号：${secret}`,
    '【唯一交卷通道】证据块必须写在你这一轮的**最终答复正文**最后；不要用 send_message 发给别人，不要只说"已发送"。',
    '（如果之前用消息发过，最终答复里仍必须再完整写一遍；插件只读最终答复。）',
    EVIDENCE_TEMPLATE,
    '【证据纪律】acceptance 必须逐条回应 A1、A2…；pass 必须写可核对的内容（文件路径、关键数字、命令输出摘要），',
    '写"已核对""见上文""无"这类空话一律按未通过处理；无法确认写 unverified，绝不写 pass；',
    'artifacts 只写真实存在的主产物；代码类任务必须在 commands 里写真实命令与退出码；',
    'status 只有真正完成才写 done，只做了一部分写 partial，被卡住写 blocked。',
  ].join('\n')
}

export interface BriefOptions {
  /** 用户任务原文（只读锚点） */
  task: string
  /** 共享任务摘要（≤200 字，避免每份任务书都塞整段原文） */
  taskSummary?: string
  /** 上游子任务的结果摘要（只传摘要，不传全文） */
  upstream?: readonly string[]
  /** 任务书 token 上限 */
  maxTokens?: number
  /** 额外纪律（例如"只读"） */
  readOnly?: boolean
  /** 原子性检查的提示（不阻断，只提醒） */
  warnings?: readonly string[]
}

const DEFAULT_MAX_TOKENS = 900

function section(title: string, body: string): string {
  return body ? `【${title}】\n${body}` : ''
}

export function buildSubtaskBrief(subtask: Subtask, options: BriefOptions): string {
  const maxTokens = Math.max(400, options.maxTokens ?? DEFAULT_MAX_TOKENS)
  const anchor = clampText(options.task.trim(), 300, '原文较长已截断')
  const summary = clampText((options.taskSummary ?? '').trim(), 200, '摘要已截断')
  const acceptance = subtask.acceptance.map((item) => `${item.id} ${item.text}`).join('\n')
  const quality = subtask.quality.length > 0 ? subtask.quality.map((item) => `- ${item}`).join('\n') : '- 结论必须可复核，不编造'
  const inputs = subtask.inputs.length > 0 ? subtask.inputs.map((item) => `- ${clampText(item, 120, '已截断')}`).join('\n') : ''
  const upstream =
    options.upstream && options.upstream.length > 0
      ? options.upstream.map((item) => `- ${clampText(item, 160, '已截断')}`).join('\n')
      : ''
  const readOnly = subtask.readOnly || options.readOnly === true
  const discipline = readOnly
    ? '本任务只读：禁止修改、创建、删除任何文件；用读取与检索类工具取证。禁止编造事实、文件或命令输出。'
    : '只改与目标直接相关的文件，不顺手做别的事；禁止编造事实、文件或命令输出。'
  const warnings = options.warnings && options.warnings.length > 0 ? options.warnings.map((item) => `- ${item}`).join('\n') : ''

  // 不可压缩块：目标 / 主产物 / 验收 / 纪律 / 暗号与证据格式
  const core = [
    `【你的子任务】${subtask.id} ${subtask.title}`,
    section('目标', subtask.goal),
    section('主产物', subtask.deliverable),
    section('验收标准（逐条回应）', acceptance),
    section('纪律', discipline),
  ]
    .filter(Boolean)
    .join('\n')

  const optional = [
    section('计划目标（共享摘要）', summary),
    section('原始要求（只读锚点，不得改写）', anchor),
    section('输入', inputs),
    section('上游结果（摘要）', upstream),
    section('质量要求', quality),
    section('提醒', warnings),
  ]
    .filter(Boolean)
    .join('\n')

  const evidence = buildEvidenceInstruction(subtask.nonce)
  let brief = [core, optional, evidence].filter(Boolean).join('\n\n')
  if (estimateTokens(brief) <= maxTokens) return brief

  // 超预算：按"最不影响判断"的顺序压缩，绝不砍 core 与 evidence
  const compactOptional = [section('计划目标（共享摘要）', summary), section('上游结果（摘要）', upstream)]
    .filter(Boolean)
    .join('\n')
  brief = [core, compactOptional, evidence].filter(Boolean).join('\n\n')
  if (estimateTokens(brief) <= maxTokens) return brief

  const minimal = [core, buildEvidenceInstruction(subtask.nonce)].filter(Boolean).join('\n\n')
  return minimal
}

/** 一次只注入"当前该干什么"，不把整份计划反复塞进上下文 */
export function buildSessionNotice(input: {
  planId: string
  state: string
  next: readonly string[]
  done: number
  total: number
  blocked?: readonly string[]
}): string {
  const next = input.next.length > 0 ? input.next.slice(0, 3).join('、') : '无'
  if (input.state === 'awaiting-confirm') {
    return `【工作计划】${input.planId} 正在等你确认，得到答复后再继续。`
  }
  const blocked = input.blocked && input.blocked.length > 0 ? `，卡住 ${input.blocked.slice(0, 3).join('、')}` : ''
  return `【工作计划】${input.planId} 进度 ${input.done}/${input.total}，状态 ${input.state}${blocked}，下一步：${next}。用 dsh_workplan_run 继续；用 dsh_workplan_status 看详情。`
}