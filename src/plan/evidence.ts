// 证据协议（9.1.0 第二次全量重写）：容错解析 + 严格核验。
//
// 9.0.0 的三处致命问题：
//   1) 任务书里自带一份完整证据示例，子代理把示例原样抄回来，解析器就认为"有证据"。
//   2) pass 只要求证据字符串非空，"已核对""见上文""无"都能过。
//   3) 命令退出码完全采信子代理自报，插件从不真跑（真跑在 exec/verify.ts，本模块只负责解析）。
//
// 9.1.0 的做法：
//   - 每个子任务一枚随机暗号（nonce）：证据块必须原样带回，抄模板不可能命中。
//   - 逐行格式（不是 JSON）：解析容错，但校验严格；格式不对就明确报"哪里不对"。
//   - 空话（已核对/见上文/无）与抄模板 → 直接判不合规；真文件不因"路径后面带说明"被误杀。
//   - 命令支持两种写法：单行 `cmd | exit | output`，或多行 `cmd` / `exit` / `output`。
//   - 交卷原文由调度器保存在 record.evidenceText；resume 时用本模块**重新解析**旧证据重放核验。

import type { Artifact, Check, CommandProof, Subtask, SubtaskReport } from '../core/types.js'

export const EVIDENCE_START = '<<<WP-EVIDENCE'
export const EVIDENCE_END = '<<<END-WP-EVIDENCE>>>'

/**
 * 证据块：暗号可有可无（这里是"能否解析"，不是"是否合规"），
 * 只认最后一个完整块；没有 END 的残块留到最后兜底。
 */
const BLOCK = /<<<\s*WP-EVIDENCE(?:\s+nonce=([^\s>]+))?\s*>>>([\s\S]*?)<<<\s*END-WP-EVIDENCE\s*>>>/g
const OPEN_BLOCK = /<<<\s*WP-EVIDENCE(?:\s+nonce=([^\s>]+))?\s*>>>/g

/** 空话：写了等于没写 */
const PLACEHOLDER_VALUE =
  /^(?:已核对|已确认|已检查|已验证|已看过|已处理|见上文|见上文所述|见附件|见报告|见文件|见截图|同上|如上|如上所述|略|无|无异常|没问题|通过|正常|完成|ok|okay|done|n\/a|na|none|todo|tbd|待补|待确认)(?:[，,。.；;、]?\s*(?:无问题|没问题|通过|一致|已完成|已处理|完毕|无异常|待补))*$/i

/**
 * 整段正文里出现这些字样，只可能是把任务书里的示例抄回来了。
 * 只放"只存在于模板占位符里"的字符串，避免误杀真实证据（例如"命令输出摘要"本身是正常说法）。
 */
const TEMPLATE_ECHO_BODY = /(任务书给你的暗号|64位hex|64 位 hex)/
/** 单条证据"长得就像占位符"：整体是 <...>，或"证据（文件路径…）"这种模板句式 */
const TEMPLATE_ECHO_VALUE = /^(?:<[^>\n]*>|具体证据[：:]?\s*[（(]|证据[：:]?\s*[（(]\s*文件路径)/

type SectionName = 'status' | 'summary' | 'acceptance' | 'artifacts' | 'commands'

const HEADER: Readonly<Record<string, SectionName>> = {
  status: 'status',
  状态: 'status',
  summary: 'summary',
  summary_line: 'summary',
  摘要: 'summary',
  结论: 'summary',
  acceptance: 'acceptance',
  验收: 'acceptance',
  artifacts: 'artifacts',
  产物: 'artifacts',
  交付物: 'artifacts',
  commands: 'commands',
  命令: 'commands',
}

const HEADER_LINE = /^([A-Za-z_]+|[\u4e00-\u9fff]{2,4})\s*[:：]\s*(.*)$/

export interface EvidenceParseResult {
  ok: boolean
  report: SubtaskReport | null
  /** 不合规时的可读原因（直接进核验缺口，用户/评审都看得到） */
  error: string
  /** 命中的暗号（便于上层判断是否被回显） */
  nonce: string | null
}

interface RawBlock {
  nonce: string | null
  body: string
  raw: string
}

function lastBlock(text: string): RawBlock | null {
  const source = String(text ?? '')
  BLOCK.lastIndex = 0
  let found: RawBlock | null = null
  let match = BLOCK.exec(source)
  while (match !== null) {
    found = { nonce: match[1] ?? null, body: match[2] ?? '', raw: match[0] }
    match = BLOCK.exec(source)
  }
  if (found) return found
  // 容错：只写了开头、忘了结尾的残块，取最后一个开头到正文结尾当候选（内容仍要过严格校验）
  OPEN_BLOCK.lastIndex = 0
  let open: RawBlock | null = null
  let start = OPEN_BLOCK.exec(source)
  while (start !== null) {
    open = { nonce: start[1] ?? null, body: source.slice(start.index + start[0].length), raw: source.slice(start.index) }
    start = OPEN_BLOCK.exec(source)
  }
  return open
}

function oneLine(text: string, maxChars: number): string {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  return flat.length <= maxChars ? flat : `${flat.slice(0, Math.max(0, maxChars - 1))}…`
}

/**
 * 清洗产物路径。真实交卷里常把说明写在路径后面，例如：
 *   /Users/x/清单.csv（工作区根目录的同字节副本，cmp 比对 IDENTICAL）
 *   out/report.md，共 12 页
 *   out/report.md | bytes: 1234 | sha256: ...
 * 旧实现把整段当路径 → 真文件被判"不存在"，整份计划被误杀。
 * 顺序固定：先砍 `|` 之后的字段，再从第一个 `（`/`(`/`，`/`,`/`；`/`;`/`。` 处截断注释。
 */
const PLACEHOLDER_REF = /^(?:none|no|n\/a|na|null|nil|无|没有|-+)$/i

function isPlaceholderRef(ref: string): boolean {
  return PLACEHOLDER_REF.test(ref.trim())
}

const PROSE_LABEL = /^(?:说明|备注|注|理由|依据|注意|结论|note|notes|remark|reason)\s*[:：]/i

function looksLikeArtifactRef(ref: string): boolean {
  const value = ref.trim()
  if (!value) return false
  if (PROSE_LABEL.test(value)) return false
  if (isPlaceholderRef(value)) return false
  return /[\\/]/.test(value) || /\.[a-z0-9]{1,8}$/i.test(value) || /^~/.test(value) || /\/$/.test(value)
}

function isPlaceholderArtifactLine(line: string): boolean {
  const body = line.replace(/^[-*•]\s*/, '').split('|')[0]?.trim() ?? ''
  const ref = (/^path\s*[:：]\s*([\s\S]*)$/i.exec(body)?.[1] ?? body).trim()
  return isPlaceholderRef(ref) || PROSE_LABEL.test(ref) || !looksLikeArtifactRef(ref)
}

export function cleanPathRef(raw: string): string {
  let ref = String(raw ?? '').trim()
  const bar = ref.indexOf('|')
  if (bar >= 0) ref = ref.slice(0, bar).trim()
  const cut = ref.search(/[（(，,；;。]/)
  if (cut > 0) ref = ref.slice(0, cut).trim()
  return ref.replace(/^["'`“”‘’《》]+/, '').replace(/["'`“”‘’《》]+$/, '').trim()
}

interface Sections {
  status: string[]
  summary: string[]
  acceptance: string[]
  artifacts: string[]
  commands: string[]
}

/** 按段头切段；段头独占一行时，下一行非空文本补成该段的值 */
function splitSections(body: string): Sections {
  const sections: Sections = { status: [], summary: [], acceptance: [], artifacts: [], commands: [] }
  let current: SectionName | null = null
  let pendingSingle: SectionName | null = null
  for (const rawLine of body.split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    const headerMatch = HEADER_LINE.exec(line)
    const headerName = headerMatch?.[1] ? HEADER[headerMatch[1].toLowerCase()] : undefined
    if (headerName && headerMatch) {
      current = headerName
      // 换段时必须丢掉上一段的"待填值"，否则后面随便一行会被误当 status/summary
      pendingSingle = null
      const inline = (headerMatch[2] ?? '').trim()
      if (inline) sections[current].push(inline)
      else if (current === 'status' || current === 'summary') pendingSingle = current
      continue
    }
    if (pendingSingle && (pendingSingle === 'status' || pendingSingle === 'summary')) {
      sections[pendingSingle].push(line)
      pendingSingle = null
      continue
    }
    if (current) sections[current].push(line)
  }
  return sections
}

function parseStatus(value: string): SubtaskReport['status'] | null {
  const text = value.toLowerCase()
  if (/(partial|部分|一半|未完成)/.test(text)) return 'partial'
  if (/(block|卡|受阻|失败|无法)/.test(text)) return 'blocked'
  if (/(done|complete|success|pass|完成|成功)/.test(text)) return 'done'
  return null
}

interface AcceptanceHit {
  result: Check['result']
  evidence: string
}

/** 验收行：`A1: pass | 证据`；也容忍 `- A1: pass | 证据` 与不带冒号的写法 */
function parseAcceptanceLines(lines: readonly string[]): Map<string, AcceptanceHit> {
  const map = new Map<string, AcceptanceHit>()
  const pattern = /^[-*•]?\s*(A\d+)\s*[:：]?\s*(pass|fail|unverified|通过|不通过|未验证|未回应)\s*(?:\|?\s*([\s\S]*))?$/i
  for (const rawLine of lines) {
    const match = pattern.exec(rawLine.trim())
    if (!match?.[1]) continue
    const raw = (match[2] ?? '').toLowerCase()
    const result: Check['result'] =
      raw === 'pass' || raw === '通过' ? 'pass' : raw === 'unverified' || raw === '未验证' || raw === '未回应' ? 'unverified' : 'fail'
    map.set(match[1].toUpperCase(), { result, evidence: (match[3] ?? '').trim() })
  }
  return map
}

function parseArtifacts(lines: readonly string[]): Artifact[] {
  const artifacts: Artifact[] = []
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) continue
    const body = line.replace(/^[-*•]\s*/, '')
    const fields = body.split('|')
    const first = (fields[0] ?? '').trim()
    const pathField = /^path\s*[:：]\s*([\s\S]*)$/i.exec(first)
    let ref = ''
    if (pathField) ref = cleanPathRef(pathField[1] ?? '')
    else if (!/(?:bytes|sha256|size)\s*[:：]/i.test(first)) ref = cleanPathRef(first)
    if (!ref) continue
    if (isPlaceholderRef(ref)) continue
    // 散文行（如“说明：本任务受只读纪律约束”“note: 不许创建文件”）不是产物
    if (PROSE_LABEL.test(ref) || !looksLikeArtifactRef(ref)) continue
    let bytes: number | null = null
    let sha256: string | null = null
    for (const field of fields.slice(1)) {
      const value = field.trim()
      const bytesField = /^(?:bytes|size|字节)\s*[:：]\s*([\s\S]*)$/i.exec(value)
      if (bytesField) {
        const digits = (bytesField[1] ?? '').replace(/[^\d]/g, '')
        const parsed = digits ? Number(digits) : NaN
        bytes = Number.isFinite(parsed) && parsed > 0 ? parsed : null
        continue
      }
      const shaField = /^sha256\s*[:：]\s*([\s\S]*)$/i.exec(value)
      if (shaField) {
        const digest = (shaField[1] ?? '').trim().toLowerCase()
        sha256 = /^[a-f0-9]{64}$/.test(digest) ? digest : null
      }
    }
    artifacts.push({ kind: /^https?:\/\//i.test(ref) ? 'url' : 'file', ref, bytes, sha256 })
  }
  return artifacts
}

interface CommandChunk {
  head: string
  exit: number | null
  output: string | null
  sawOutput: boolean
}

/**
 * 命令证据：兼容两种写法。
 *   单行：`- cmd: npm test | exit: 0 | output: 12 pass`
 *   多行：`- cmd: npm test` 换行 `  exit: 0` 换行 `  output: 12 pass`
 * cmd 字段里出现的 `|` 只可能是在分隔 exit/output（安全允许清单的命令本身不含 `|`）。
 */
function parseCommands(lines: readonly string[]): CommandProof[] {
  const chunks: CommandChunk[] = []
  let current: CommandChunk | null = null
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) continue
    const cmdMatch = /^[-*•]?\s*cmd\s*[:：]\s*([\s\S]*)$/i.exec(line)
    if (cmdMatch) {
      current = { head: (cmdMatch[1] ?? '').trim(), exit: null, output: null, sawOutput: false }
      chunks.push(current)
      continue
    }
    if (!current) continue
    const exitMatch = /^[-*•]?\s*exit\s*[:：]\s*(-?\d+)?/i.exec(line)
    if (exitMatch) {
      if (exitMatch[1] !== undefined) current.exit = Number(exitMatch[1])
      continue
    }
    const outputMatch = /^[-*•]?\s*output\s*[:：]\s*([\s\S]*)$/i.exec(line)
    if (outputMatch) {
      current.output = outputMatch[1] ?? ''
      current.sawOutput = true
      continue
    }
    if (current.sawOutput) current.output = `${current.output ?? ''}\n${line}`
    else current.head = `${current.head} ${line}`.trim()
  }

  const commands: CommandProof[] = []
  for (const chunk of chunks) {
    const parts = chunk.head.split('|').map((part) => part.trim())
    const command = parts[0] ?? ''
    let exit = chunk.exit
    let output = chunk.output
    let sawOutput = chunk.sawOutput
    for (const part of parts.slice(1)) {
      const exitPart = /^exit\s*[:：]\s*(-?\d+)/i.exec(part)
      if (exitPart?.[1] !== undefined) {
        exit = Number(exitPart[1])
        continue
      }
      const outputPart = /^output\s*[:：]\s*([\s\S]*)$/i.exec(part)
      if (outputPart) {
        output = outputPart[1] ?? ''
        sawOutput = true
        continue
      }
      if (sawOutput) output = `${output ?? ''} | ${part}`
    }
    if (!command) continue
    const proof: CommandProof = { cmd: command, exit, source: 'self', output: output === null ? null : output.slice(0, 400) }
    commands.push(proof)
  }
  return commands
}

function looksPlaceholder(value: string): boolean {
  return PLACEHOLDER_VALUE.test(value.replace(/\s+/g, '')) || PLACEHOLDER_VALUE.test(value.trim())
}

function looksTemplateValue(value: string): boolean {
  const text = value.trim()
  if (!text) return false
  return TEMPLATE_ECHO_VALUE.test(text) || TEMPLATE_ECHO_BODY.test(text)
}

/** 证据不合规的失败结果（统一构造，避免每处手写字段） */
function invalid(error: string, nonce: string | null): EvidenceParseResult {
  return { ok: false, report: null, error, nonce }
}

/**
 * 解析证据块。
 * @param text 子代理的最终答复（只读最终答复，不读中间消息）
 * @param options.nonce 期望暗号：传了就必须完全一致
 * @param options.subtask 用于把验收项对齐到 A1/A2…（缺项记 unverified）
 */
export function parseEvidence(text: string, options: { nonce?: string | null; subtask?: Subtask } = {}): EvidenceParseResult {
  const block = lastBlock(text)
  if (!block) return invalid('交卷里没有证据块（要包含 <<<WP-EVIDENCE nonce=…>>> … <<<END-WP-EVIDENCE>>>）', null)

  const expected = typeof options.nonce === 'string' && options.nonce.trim() ? options.nonce.trim() : null
  const actual = block.nonce ? block.nonce.trim() : null
  if (expected && actual !== expected) {
    return invalid(`证据暗号不匹配（任务书要求 ${expected}，实际 ${actual ?? '缺失'}）；请原样带回任务书里的暗号`, actual)
  }
  if (!actual) return invalid('证据块缺少暗号（nonce），无法证明是本子任务的交卷', null)

  if (TEMPLATE_ECHO_BODY.test(block.body)) {
    return invalid('证据块里出现任务书的示例原文（占位符），判定为抄模板回显', actual)
  }

  const sections = splitSections(block.body)
  const statusRaw = (sections.status[0] ?? '').trim()
  if (!statusRaw) return invalid('证据块缺少 status（done / partial / blocked）', actual)
  const status = parseStatus(statusRaw)
  if (!status) return invalid(`status 不是 done/partial/blocked（实际写的是「${oneLine(statusRaw, 30)}」）`, actual)

  const summary = (sections.summary[0] ?? '').trim()
  if (!summary) return invalid('证据块缺少 summary（一句话结论）', actual)
  if (looksPlaceholder(summary) || looksTemplateValue(summary)) {
    return invalid('summary 是空话或任务书示例原文，等于没写结论', actual)
  }

  const bodyLines = block.body.split('\n')
  const acceptanceLines = sections.acceptance
  const artifactLines = sections.artifacts
  const commandLines = sections.commands

  // 容错：段头写漏了也尽量认（只在对应段为空时兜底扫全文，段头存在但写错仍按格式错误处理）
  const hits =
    acceptanceLines.length > 0 ? parseAcceptanceLines(acceptanceLines) : parseAcceptanceLines(bodyLines)
  if (acceptanceLines.length > 0 && hits.size === 0) {
    return invalid('acceptance 段格式不对：每行要写成 `A1: pass | 具体证据`（pass/fail/unverified 三选一）', actual)
  }
  const artifacts = parseArtifacts(
    artifactLines.length > 0
      ? artifactLines
      : bodyLines.filter((line) => /^[-*•]?\s*path\s*[:：]/i.test(line.trim())),
  )
  if (artifactLines.length > 0 && artifacts.length === 0 && !artifactLines.every(isPlaceholderArtifactLine)) {
    return invalid('artifacts 段格式不对：每行要写成 `- path: <路径> | bytes: <字节数> | sha256: <指纹>`', actual)
  }
  // 命令可能是多行写法（cmd / exit / output 分行），所以兜底要扫全文而不是只挑 cmd 行
  let commandSource: readonly string[] = commandLines
  if (commandLines.length === 0 && /\bcmd\s*[:：]/i.test(block.body)) commandSource = bodyLines
  const commands = parseCommands(commandSource)
  if (commandLines.length > 0 && commands.length === 0) {
    return invalid('commands 段格式不对：每行要写成 `- cmd: <命令> | exit: <退出码> | output: <摘要>`', actual)
  }

  const criteria = options.subtask?.acceptance ?? []
  const checks: Check[] = criteria.map((criterion) => {
    const hit = hits.get(criterion.id.toUpperCase())
    if (!hit) return { id: criterion.id, criterion: criterion.text, result: 'unverified', evidence: '未回应此项' }
    return { id: criterion.id, criterion: criterion.text, result: hit.result, evidence: hit.evidence }
  })
  if (criteria.length === 0) {
    for (const [id, hit] of hits) checks.push({ id, criterion: '', result: hit.result, evidence: hit.evidence })
  }

  // 严格核验：pass 必须有可核对的内容；空话与模板句式一律判不合规
  for (const check of checks) {
    if (check.result !== 'pass') continue
    const evidence = check.evidence.trim()
    if (!evidence) return invalid(`验收 ${check.id} 写了 pass 却没有给任何证据`, actual)
    if (looksPlaceholder(evidence)) {
      return invalid(`验收 ${check.id} 的"证据"是空话（「${oneLine(evidence, 20)}」），按未通过处理`, actual)
    }
    if (looksTemplateValue(evidence)) {
      return invalid(`验收 ${check.id} 的证据像是抄任务书里的示例占位符`, actual)
    }
  }

  const report: SubtaskReport = {
    status,
    summary: oneLine(summary, 300),
    acceptance: checks,
    artifacts,
    commands,
    question: null,
    options: [],
  }
  return { ok: true, report, error: '', nonce: actual }
}

/** 把验收项与报告对齐（缺的补 unverified，绝不让缺项变通过） */
export function coverAcceptance(subtask: Subtask, report: SubtaskReport): Check[] {
  const present = new Map(report.acceptance.map((check) => [check.id.toUpperCase(), check]))
  return subtask.acceptance.map((criterion) => {
    const hit = present.get(criterion.id.toUpperCase())
    if (!hit) {
      return { id: criterion.id, criterion: criterion.text, result: 'unverified' as const, evidence: '未回应此项' }
    }
    return { id: criterion.id, criterion: criterion.text, result: hit.result, evidence: hit.evidence }
  })
}

/** 提取原始证据块文本（给界面/日志/旧证据重放用） */
export function extractEvidenceBlock(text: string): string | null {
  const block = lastBlock(text)
  if (!block) return null
  const raw = block.raw.trim()
  return raw.length > 0 ? raw : null
}

/**
 * 生成一份证据块（测试与提示词示例用；示例里用占位符，不含真暗号）。
 * 输出必须能被 parseEvidence 原样往返（同一份报告 → 文本 → 报告）。
 */
export function toEvidenceBlock(report: SubtaskReport, nonce = 'PLACEHOLDER'): string {
  const lines: string[] = [
    `${EVIDENCE_START} nonce=${nonce}>>>`,
    `status: ${report.status}`,
    `summary: ${oneLine(report.summary, 300)}`,
  ]
  if (report.acceptance.length > 0) {
    lines.push('acceptance:')
    for (const check of report.acceptance) lines.push(`${check.id}: ${check.result} | ${oneLine(check.evidence, 300)}`)
  }
  if (report.artifacts.length > 0) {
    lines.push('artifacts:')
    for (const artifact of report.artifacts) {
      lines.push(`- path: ${artifact.ref} | bytes: ${artifact.bytes ?? ''} | sha256: ${artifact.sha256 ?? ''}`)
    }
  }
  if (report.commands.length > 0) {
    lines.push('commands:')
    for (const command of report.commands) {
      const tail = command.output ? ` | output: ${oneLine(command.output, 200)}` : ''
      lines.push(`- cmd: ${command.cmd} | exit: ${command.exit ?? ''}${tail}`)
    }
  }
  lines.push(EVIDENCE_END)
  return lines.join('\n')
}
