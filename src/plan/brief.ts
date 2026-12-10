// 任务书：给子代理的"一次说清"的施工单。
// 目标是不重复、不遗漏、不注水：任务书里的每句话都必须是子代理做决定时真正需要的。

import { clampText, estimateTokens } from '../core/text.js'
import type { Subtask } from '../core/types.js'

export const EVIDENCE_START = '<!-- WORKPLAN_EVIDENCE:START -->'
export const EVIDENCE_END = '<!-- WORKPLAN_EVIDENCE:END -->'

/** 证据块模板：字段名与解析器严格对应，改一处必须同时改 evidence.ts */
export const EVIDENCE_TEMPLATE =
  '{"status":"done","summary":"一句话结论","acceptance":[{"id":"A1","result":"pass","evidence":"命令输出或文件路径"}],"artifacts":[{"kind":"file","ref":"相对路径"}],"commands":[{"cmd":"实际执行的命令","exit":0}],"question":"","options":[]}'

export interface BriefOptions {
  /** 用户任务原文（只读锚点） */
  task: string
  /** 上游子任务的结果摘要 */
  upstream?: readonly string[]
  /** 任务书 token 上限 */
  maxTokens?: number
  /** 是否只读（禁止改动文件） */
  readOnly?: boolean
}

const DEFAULT_MAX_TOKENS = 1_200

export function buildEvidenceInstruction(): string {
  return [
    `【回报格式】完成后，在回答最后原样附上证据块（标记必须成对出现）：`,
    EVIDENCE_START,
    EVIDENCE_TEMPLATE,
    EVIDENCE_END,
    '规则：acceptance 必须逐条覆盖验收标准（A1、A2…），result 只能是 pass/fail/unverified；pass 必须带可复核证据（命令输出、文件路径、引用）；无法确认写 unverified，绝不写 pass。artifacts 只写真实产出；文件类产物建议同时给出 sha256（`shasum -a 256 文件`），插件会逐字节核对。代码类任务必须在 commands 里给出真实执行的命令与退出码（exit）。',
  ].join('\n')
}

export function buildSubtaskBrief(subtask: Subtask, options: BriefOptions): string {
  const maxTokens = Math.max(400, options.maxTokens ?? DEFAULT_MAX_TOKENS)
  const taskAnchor = clampText(options.task.trim(), 600, '原文较长已截断')

  const acceptance = subtask.acceptance.map((item) => `${item.id} ${item.text}`).join('\n')
  const quality = subtask.quality.length > 0 ? subtask.quality.map((item) => `- ${item}`).join('\n') : '- 结论必须可复核，不编造'
  const inputs = subtask.inputs.length > 0 ? subtask.inputs.map((item) => `- ${clampText(item, 160, '已截断')}`).join('\n') : '- 无额外输入'
  const upstream =
    options.upstream && options.upstream.length > 0
      ? options.upstream.map((item) => `- ${clampText(item, 200, '已截断')}`).join('\n')
      : '- 无'

  const header = [
    `【你的子任务】${subtask.id} ${subtask.title}`,
    `【目标】${subtask.goal}`,
    `【主产物】${subtask.deliverable}`,
    `【原始要求（只读锚点，不得改写）】${taskAnchor}`,
    `【输入】\n${inputs}`,
    `【上游结果】\n${upstream}`,
    `【验收标准（逐条回应）】\n${acceptance}`,
    `【质量要求】\n${quality}`,
    `【纪律】${
      subtask.readOnly || options.readOnly
        ? '本任务只读：禁止修改、创建、删除任何文件；用读取与检索类工具取证。'
        : '只改与目标直接相关的文件；不顺手做别的事。'
    } 禁止编造事实、文件或命令输出；无法确认就写 unverified。`,
  ].join('\n')

  let brief = `${header}\n\n${buildEvidenceInstruction()}`
  if (estimateTokens(brief) <= maxTokens) return brief

  // 超预算时按"最不影响判断"的顺序压缩：先砍原文，再砍上游摘要，最后砍质量要求
  const compactHeader = [
    `【你的子任务】${subtask.id} ${subtask.title}`,
    `【目标】${subtask.goal}`,
    `【主产物】${subtask.deliverable}`,
    `【原始要求（节选）】${clampText(options.task.trim(), 240, '原文较长已截断')}`,
    `【验收标准（逐条回应）】\n${acceptance}`,
    `【质量要求】\n${quality}`,
    `【纪律】${subtask.readOnly || options.readOnly ? '只读，禁止改动文件。' : '只改必要文件。'}禁止编造；无法确认写 unverified。`,
  ].join('\n')
  brief = `${compactHeader}\n\n${buildEvidenceInstruction()}`
  if (estimateTokens(brief) <= maxTokens) return brief

  const minimal = [
    `【子任务】${subtask.id} ${subtask.title}`,
    `【目标】${subtask.goal}`,
    `【产物】${subtask.deliverable}`,
    `【验收】\n${acceptance}`,
    buildEvidenceInstruction(),
  ].join('\n')
  return minimal
}

/** 一次只注入"当前该干什么"，不把整份计划反复塞进上下文 */
export function buildSessionNotice(input: {
  planId: string
  state: string
  next: readonly string[]
  done: number
  total: number
}): string {
  const next = input.next.length > 0 ? input.next.slice(0, 3).join('、') : '无'
  return `【工作计划】${input.planId} 进度 ${input.done}/${input.total}，状态 ${input.state}，下一步：${next}。用 dsh_workplan_run 继续；用 dsh_workplan_status 看详情。`
}
