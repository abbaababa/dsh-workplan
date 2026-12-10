// 任务书（9.1.0 第六次全量重写）：给子代理的"一次说清"的施工单。
//
// 目标不变：不重复、不遗漏、不注水。任务书里每句话都必须是子代理做决定时真正需要的。
//
// 三个必须持久的约束（9.0.0 的病根，从设计上掐死）：
//   1) 绝不在每份任务书里复制整段用户原文（几百到上千字 × 每个子任务）
//      → 只给「共享摘要（≤200 字）+ 原文前 300 字只读锚点」，其余用指针；
//   2) 证据模板绝不允许出现真暗号或真示例值（否则子代理抄模板就算交卷）
//      → 模板里全是 `<占位符>`，真暗号单独给出且必须原样带回；
//   3) 超预算压缩绝不能把"只读纪律"一起砍掉
//      → 纪律、验收、暗号、证据格式是**不可压缩块**，只压缩背景/输入/上游细节，
//        且先"缩短"再"删块"，尽量把原文锚点保留下来。
//
// 第六次重写的组织方式：把"不可压缩块"与"可压缩块"彻底分开渲染，
// 再按压缩阶梯（COMPRESSION_STEPS）逐档重试，直到估算 token 落进预算。
// 渲染结果与上一版完全一致（同一份子任务 → 同一份任务书文本）：
// 架构契约要求任务书的 token 预算与证据协议稳定，调用方与测试都按这些文本核对。
// 任务书里写一行"本任务预期深度"（effortBriefLine），让子代理知道该写多深；
// 档位由 service 统一分配，这里只读不判。
//
// 硬上限：900 tokens（估算）。

import { clampText, estimateTokens } from '../core/text.js'
import type { Subtask } from '../core/types.js'
import { EVIDENCE_END, EVIDENCE_START } from './evidence.js'
import { effortBriefLine } from './effort.js'

export { EVIDENCE_END, EVIDENCE_START }

/** 默认预算：900 tokens（架构契约里的硬上限） */
export const DEFAULT_BRIEF_TOKENS = 900
/** 预算下限：再小就连纪律与暗号都放不下了，不再往下压 */
export const MIN_BRIEF_TOKENS = 400

/**
 * 证据块模板：字段名与 plan/evidence.ts 的解析器严格对应，改一处必须同时改两处。
 * 这里只能出现占位符（`<…>`），绝不允许出现真暗号或真示例值。
 */
export const EVIDENCE_TEMPLATE = [
  `${EVIDENCE_START} nonce=<任务书给你的暗号>>>`,
  'status: done | partial | blocked',
  'summary: <一句话结论>',
  'acceptance:',
  'A1: pass | <真实文件路径 + 关键数字 / 命令输出摘要>',
  'A2: fail | <缺什么>',
  'artifacts:',
  '- path: <产物路径> | bytes: <字节数> | sha256: <64位hex，可留空>',
  'commands:',
  '- cmd: <真实命令> | exit: <退出码> | output: <末 200 字>',
  EVIDENCE_END,
].join('\n')

/**
 * 交卷纪律 + 证据格式。
 * 关键纪律：证据块必须写在**最终答复正文**的最后；`send_message` 不算交卷。
 */
export function buildEvidenceInstruction(nonce?: string): string {
  const secret = typeof nonce === 'string' && nonce.trim() ? nonce.trim() : '<任务书给你的暗号>'
  return [
    '【交卷：唯一通道】',
    `暗号：${secret}`,
    '证据块必须写在这轮**最终答复正文**的最后；用 send_message 发的不算交卷，插件只读最终答复正文（中途发过也要再写一遍）。',
    '格式（<> 换成真实内容，暗号原样带回）：',
    EVIDENCE_TEMPLATE,
    '【证据纪律】pass 后面必须给可核对内容（真实路径 / 关键数字 / 命令输出）；"已核对""见上文""无"算空话，直接判不通过；拿不准写 unverified；artifacts 只写真实存在的产物；代码任务必须写真实命令与退出码；全做完写 done，做一半写 partial，卡住写 blocked。',
  ].join('\n')
}

export interface BriefOptions {
  /** 用户任务原文（只给前 300 字只读锚点，不整段复制） */
  task: string
  /** 共享任务摘要（≤200 字） */
  taskSummary?: string
  /** 上游子任务结果摘要（只传摘要，不传全文） */
  upstream?: readonly string[]
  /** 任务书 token 上限（默认 900） */
  maxTokens?: number
  /** 额外纪律（例如调用方要求只读） */
  readOnly?: boolean
  /** 原子性检查的提示（只提醒，不阻断） */
  warnings?: readonly string[]
}

/** 一个小节：标题 + 正文；正文为空就整节省略（不给空壳标题占字数） */
function section(title: string, body: string): string {
  return body.trim() ? `【${title}】\n${body}` : ''
}

/** 一行一条；每行按字数上限压缩（0 表示不压缩） */
function bulletList(items: readonly string[], clampChars: number): string {
  return items.map((item) => `- ${clampText(item, clampChars, '已截断')}`).join('\n')
}

/** 纪律块：不可压缩，只随 readOnly 切换第一条 */
function disciplineText(readOnly: boolean): string {
  return [
    readOnly
      ? '只读纪律：不许创建、修改、删除任何文件，只能读取与检索。'
      : '写权限纪律：只改与目标直接相关的文件，不做无关重构。',
    '必须交卷：证据块必须出现在最终答复正文，否则一律按未完成处理。',
    '不许编造：禁止编造文件、数字、命令输出；拿不准写 unverified。',
  ].join('\n')
}

/** 验收块：一行一条，条数永不删减（只允许在最后几档压缩每行文字长度） */
function acceptanceBlock(subtask: Subtask, texts: readonly string[]): string {
  return subtask.acceptance.map((item, index) => `${item.id} ${texts[index] ?? item.text}`).join('\n')
}

/** 质量块：没写就补一条兜底纪律，绝不留空 */
function qualityBlock(subtask: Subtask, clampChars: number): string {
  if (subtask.quality.length === 0) return '- 结论必须可复核，不编造'
  return subtask.quality.map((item) => `- ${clampChars > 0 ? clampText(item, clampChars, '已压缩') : item}`).join('\n')
}

/** 单个压缩档：0 表示"这一块整块删掉"或"不压缩文字"，其余是每行最大字符数 */
interface CompressionStep {
  anchor: number
  summary: number
  inputs: number
  upstream: number
  warnings: number
  /** 0 = 不压缩验收文字（绝不删条数） */
  acceptance: number
  quality: number
}

/**
 * 压缩阶梯：先"缩短文字"，再"整块删背景/上游"，最后才压缩验收/质量文字长度。
 * 纪律、验收条数、暗号、证据格式永远不在"整块删"的范围内（输入只缩文字、不删块）。
 */
const COMPRESSION_STEPS: readonly CompressionStep[] = [
  { anchor: 300, summary: 200, inputs: 120, upstream: 160, warnings: 120, acceptance: 0, quality: 0 },
  { anchor: 200, summary: 120, inputs: 100, upstream: 100, warnings: 80, acceptance: 0, quality: 0 },
  { anchor: 120, summary: 80, inputs: 80, upstream: 60, warnings: 0, acceptance: 0, quality: 0 },
  { anchor: 0, summary: 80, inputs: 80, upstream: 0, warnings: 0, acceptance: 0, quality: 0 },
  { anchor: 0, summary: 0, inputs: 80, upstream: 0, warnings: 0, acceptance: 0, quality: 0 },
  { anchor: 0, summary: 0, inputs: 60, upstream: 0, warnings: 0, acceptance: 120, quality: 60 },
  { anchor: 0, summary: 0, inputs: 60, upstream: 0, warnings: 0, acceptance: 80, quality: 40 },
]

interface RenderInput {
  subtask: Subtask
  readOnly: boolean
  step: CompressionStep
  task: string
  taskSummary: string
  upstream: readonly string[]
  warnings: readonly string[]
}

/**
 * 「不可压缩块」：子任务身份、目标、主产物、验收、质量、预期深度、纪律。
 * 这些块一条都不许删——删掉任何一块，子代理就会用"看起来做完"换走真交付。
 */
function renderFixedBlocks(input: RenderInput): string[] {
  const { subtask, readOnly, step } = input
  const acceptanceTexts =
    step.acceptance > 0
      ? subtask.acceptance.map((item) => clampText(item.text, step.acceptance, '验收文字已压缩'))
      : subtask.acceptance.map((item) => item.text)
  const acceptance =
    subtask.acceptance.length > 0
      ? acceptanceBlock(subtask, acceptanceTexts)
      : '（无验收项：按最终答复里的证据逐条自证）'

  return [
    `【你的子任务】${subtask.id} ${subtask.title}`,
    section('目标', subtask.goal),
    section('主产物', subtask.deliverable),
    section('验收标准（逐条回应，一条都不许漏）', acceptance),
    section('质量要求', qualityBlock(subtask, step.quality)),
    section('预期深度', effortBriefLine(subtask)),
    section('纪律', disciplineText(readOnly)),
  ].filter((block) => block.length > 0)
}

/**
 * 「可压缩块」：共享摘要、原文锚点、输入、上游结果、提醒。
 * 阶梯越高，块越短甚至整块消失；但也只在后面几档才动它们。
 */
function renderVariableBlocks(input: RenderInput): string[] {
  const { subtask, step } = input
  const blocks: string[] = []
  if (step.summary > 0) blocks.push(section('计划目标（共享摘要）', clampText(input.taskSummary, step.summary, '摘要已截断')))
  if (step.anchor > 0) blocks.push(section('原始要求锚点（只读，不得改写）', clampText(input.task, step.anchor, '原文较长已截断')))
  if (step.inputs > 0 && subtask.inputs.length > 0) blocks.push(section('输入', bulletList(subtask.inputs, step.inputs)))
  if (step.upstream > 0 && input.upstream.length > 0) blocks.push(section('上游结果（摘要）', bulletList(input.upstream, step.upstream)))
  if (step.warnings > 0 && input.warnings.length > 0) blocks.push(section('提醒（只提示，不阻断）', bulletList(input.warnings, step.warnings)))
  return blocks.filter((block) => block.length > 0)
}

function renderBrief(input: RenderInput): string {
  const fixed = renderFixedBlocks(input).join('\n')
  const variable = renderVariableBlocks(input).join('\n\n')
  return [fixed, variable, buildEvidenceInstruction(input.subtask.nonce)].filter((part) => part.length > 0).join('\n\n')
}

/**
 * 生成一份子任务任务书。
 * 五件套（目标/输入/主产物/验收/质量要求）+ 预期深度 + 纪律 + 证据协议 + 暗号，一个都不少。
 * 超预算时按 COMPRESSION_STEPS 逐档压缩；纪律、验收、暗号、证据格式是最后被保留的块
 * （宁可略超预算，也不砍质量门）。
 */
export function buildSubtaskBrief(subtask: Subtask, options: BriefOptions): string {
  const maxTokens = Math.max(MIN_BRIEF_TOKENS, Math.floor(options.maxTokens ?? DEFAULT_BRIEF_TOKENS))
  const base: Omit<RenderInput, 'step'> = {
    subtask,
    readOnly: subtask.readOnly || options.readOnly === true,
    task: String(options.task ?? '')
      .replace(/\r\n?/g, '\n')
      .trim(),
    taskSummary: String(options.taskSummary ?? '').trim(),
    upstream: options.upstream ?? [],
    warnings: options.warnings ?? [],
  }

  let last = ''
  for (const step of COMPRESSION_STEPS) {
    last = renderBrief({ ...base, step })
    if (estimateTokens(last) <= maxTokens) return last
  }
  // 所有档位都试过仍超预算：说明任务本身的信息量就是大。这里明确接受"轻微超出"，
  // 而不是靠删纪律/暗号换一个"看起来达标"的任务书。
  return last
}

/**
 * 会话级提示：一次只注入"当前该干什么"，不把整份计划反复塞进上下文。
 */
export function buildSessionNotice(input: {
  planId: string
  state: string
  next: readonly string[]
  done: number
  total: number
  blocked?: readonly string[]
}): string {
  if (input.state === 'awaiting-confirm') {
    return `【工作计划】${input.planId} 正在等你确认口径；收到你的答复后再继续，别急着派活。`
  }
  if (input.state === 'done') {
    return `【工作计划】${input.planId} 已全部完成（${input.done}/${input.total}）；用 dsh_workplan_status 可以看每条的验收证据。`
  }
  const next = input.next.length > 0 ? input.next.slice(0, 3).join('、') : '无（等待用户或上游）'
  const blocked = input.blocked && input.blocked.length > 0 ? `，卡住 ${input.blocked.slice(0, 3).join('、')}` : ''
  return `【工作计划】${input.planId} 进度 ${input.done}/${input.total}，状态 ${input.state}${blocked}，下一步：${next}。用 dsh_workplan_run 继续；用 dsh_workplan_status 看详情。`
}
