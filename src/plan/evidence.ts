// 证据协议（9.1.0 第六次全量重写）：容错解析 + 严格核验。
//
// 这个模块只做两件事：**把交卷文本解析成结构化报告**、**判断这份交卷合不合规**。
// 真执行命令、真核文件是 exec/verify.ts 的事；这里绝不采信"我跑过了"这种自述。
//
// 9.0.0 的三处致命问题，这里是设计上的解法：
//   1) 任务书自带完整证据示例 → 子代理抄示例就算"有证据"。
//      解法：每个子任务一枚随机暗号（nonce），必须原样带回；模板里只有占位符，
//            抄模板会命中"回显"判定，直接不合规。
//   2) pass 只要求证据字符串非空 → "已核对""见上文""无"都能过。
//      解法：空话词表 + 模板句式两条闸门，命中即判不合规。
//   3) 真实交卷常把说明写在路径后面 → 整段被当路径，真文件被判"不存在"。
//      解法：cleanPathRef 固定顺序清洗（先砍 `|` 字段，再从括号/逗号/分号/句号处截断注释）。
//
// 格式容错、核验严格——这是本模块唯一的态度：
//   - 分节段头可以写英文或中文；段头写漏了也尽量兜底认；
//   - 命令支持单行 `cmd | exit | output` 与多行 `cmd` / `exit` / `output`；
//   - 产物支持目录、中文路径、空字节、可空指纹；散文行绝不当产物。
//
// 第六次重写把解析拆成六段固定的流水线（定位块 → 清洗 → 分节 → 逐段解析 → 合规判定 → 出口），
// 对外行为与上一版完全一致：解析结果、错误文案、判定顺序都不动，
// 因为 exec 层、界面与测试都按这些可读原因展示"为什么不算交卷"。

import type { Artifact, Check, CommandProof, Subtask, SubtaskReport } from '../core/types.js'

export const EVIDENCE_START = '<<<WP-EVIDENCE'
export const EVIDENCE_END = '<<<END-WP-EVIDENCE>>>'

/**
 * 证据块：暗号可有可无（这里只判"能否解析"，暗号合规在 parseEvidence 里单独判）。
 * 只认最后一个完整块；一个完整的都没有时，才退到"只有开头、忘了结尾"的残块。
 */
const COMPLETE_BLOCK = /<<<\s*WP-EVIDENCE(?:\s+nonce=([^\s>]+))?\s*>>>([\s\S]*?)<<<\s*END-WP-EVIDENCE\s*>>>/g
const OPEN_BLOCK = /<<<\s*WP-EVIDENCE(?:\s+nonce=([^\s>]+))?\s*>>>/g

/** 空话：写了等于没写 */
const PLACEHOLDER_VALUE =
  /^(?:已核对|已确认|已检查|已验证|已看过|已处理|见上文|见上文所述|见附件|见报告|见文件|见截图|同上|如上|如上所述|略|无|无异常|没问题|通过|正常|完成|ok|okay|done|n\/a|na|none|todo|tbd|待补|待确认)(?:[，,。.；;、]?\s*(?:无问题|没问题|通过|一致|已完成|已处理|完毕|无异常|待补))*$/i

/**
 * 整段正文里出现这些字样，只可能是把任务书里的示例抄回来了。
 * 只放"只存在于模板占位符里"的字符串，避免误杀真实证据（"命令输出摘要"本身是正常说法）。
 */
const TEMPLATE_ECHO_BODY = /(任务书给你的暗号|64位hex|64 位 hex)/
/** 单条证据"长得就像占位符"：整体是 <...>，或"证据（文件路径…）"这种模板句式 */
const TEMPLATE_ECHO_VALUE = /^(?:<[^>\n]*>|具体证据[：:]?\s*[（(]|证据[：:]?\s*[（(]\s*文件路径)/

/** 散文标签：这些开头的行是"说明"，不是"产物路径" */
const PROSE_LABEL = /^(?:说明|备注|注|理由|依据|注意|结论|note|notes|remark|reason)\s*[:：]/i
/** 占位产物：写了等于没写 */
const PLACEHOLDER_REF = /^(?:none|no|n\/a|na|null|nil|无|没有|-+)$/i

type SectionName = 'status' | 'summary' | 'acceptance' | 'artifacts' | 'commands'

/** 段头别名：英文、下划线、中文都认（中文限 2-4 字，防止长句被误判成段头） */
const SECTION_TITLES: Readonly<Record<string, SectionName>> = {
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

/** 段头行：`名字: 值`；名字只能是纯英文/下划线，或 2-4 个汉字 */
const HEADER_LINE = /^([A-Za-z_]+|[\u4e00-\u9fff]{2,4})\s*[:：]\s*(.*)$/

/** 验收行：`A1: pass | 证据`（容忍项目符号、中文结果词、漏写冒号） */
const ACCEPTANCE_LINE = /^[-*•]?\s*(A\d+)\s*[:：]?\s*(pass|fail|unverified|通过|不通过|未验证|未回应)\s*(?:\|?\s*([\s\S]*))?$/i
/** 单行命令：`cmd: … | exit: 0 | output: …` */
const CMD_LINE = /^[-*•]?\s*cmd\s*[:：]\s*([\s\S]*)$/i
const EXIT_LINE = /^[-*•]?\s*exit\s*[:：]\s*(-?\d+)?/i
const OUTPUT_LINE = /^[-*•]?\s*output\s*[:：]\s*([\s\S]*)$/i
const EXIT_FIELD = /^exit\s*[:：]\s*(-?\d+)/i
const OUTPUT_FIELD = /^output\s*[:：]\s*([\s\S]*)$/i
/** 产物行：`- path: …` 或直接给路径 */
const PATH_FIELD = /^path\s*[:：]\s*([\s\S]*)$/i
const BYTES_FIELD = /^(?:bytes|size|字节)\s*[:：]\s*([\s\S]*)$/i
const SHA_FIELD = /^sha256\s*[:：]\s*([\s\S]*)$/i
/** 一行里出现这些字段名，说明它不是"路径"而是字段行 */
const META_FIELD = /(?:bytes|sha256|size)\s*[:：]/i

export interface EvidenceParseResult {
  ok: boolean
  report: SubtaskReport | null
  /** 不合规时的可读原因（直接进核验缺口，用户与评审都看得到） */
  error: string
  /** 命中的暗号（便于上层判断是否被回显） */
  nonce: string | null
}

interface LocatedBlock {
  nonce: string | null
  body: string
  raw: string
}

/** 用同一份源码新建扫描器：/g 正则的 lastIndex 绝不跨调用串味 */
function scanner(pattern: RegExp): RegExp {
  return new RegExp(pattern.source, pattern.flags)
}

// ————————————————————— 一、定位证据块 —————————————————————

/** 最后一个完整块；没有完整块才退到最后一个残块（残块内容仍要过全部严格校验） */
function locateBlock(text: string): LocatedBlock | null {
  const source = String(text ?? '')

  let complete: LocatedBlock | null = null
  for (const match of source.matchAll(scanner(COMPLETE_BLOCK))) {
    complete = { nonce: match[1] ?? null, body: match[2] ?? '', raw: match[0] }
  }
  if (complete) return complete

  let open: LocatedBlock | null = null
  for (const match of source.matchAll(scanner(OPEN_BLOCK))) {
    const start = match.index ?? 0
    open = { nonce: match[1] ?? null, body: source.slice(start + match[0].length), raw: source.slice(start) }
  }
  return open
}

// ————————————————————— 二、文本与路径清洗 —————————————————————

/** 压成一行并硬截断（用于错误文案里的短引用） */
function oneLine(text: string, maxChars: number): string {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  return flat.length <= maxChars ? flat : `${flat.slice(0, Math.max(0, maxChars - 1))}…`
}

function isPlaceholderRef(ref: string): boolean {
  return PLACEHOLDER_REF.test(ref.trim())
}

/** "看起来像产物引用"：有目录分隔符、有扩展名、是 ~ 开头或目录（/ 结尾） */
function looksLikeArtifactRef(ref: string): boolean {
  const value = ref.trim()
  if (!value) return false
  if (PROSE_LABEL.test(value)) return false
  if (isPlaceholderRef(value)) return false
  return /[\\/]/.test(value) || /\.[a-z0-9]{1,8}$/i.test(value) || /^~/.test(value) || /\/$/.test(value)
}

/** 整行是不是"写不出真实路径的占位/散文行"（用于"产物段整体为空"时的宽容判定） */
function isPlaceholderArtifactLine(line: string): boolean {
  const body = line.replace(/^[-*•]\s*/, '').split('|')[0]?.trim() ?? ''
  const ref = (PATH_FIELD.exec(body)?.[1] ?? body).trim()
  return isPlaceholderRef(ref) || PROSE_LABEL.test(ref) || !looksLikeArtifactRef(ref)
}

/**
 * 清洗产物路径。真实交卷里常把说明写在路径后面，例如：
 *   /Users/x/清单.csv（工作区根目录的同字节副本，cmp 比对 IDENTICAL）
 *   out/report.md，共 12 页
 *   out/report.md | bytes: 1234 | sha256: ...
 * 旧实现把整段当路径 → 真文件被判"不存在"，整份计划被误杀。
 * 顺序固定：先砍 `|` 之后的字段，再从第一个 `（`/`(`/`，`/`,`/`；`/`;`/`。` 处截断注释，
 * 最后剥掉包裹的引号/书名号（但不能剥掉路径内部的字符）。
 */
export function cleanPathRef(raw: string): string {
  let ref = String(raw ?? '').trim()
  const bar = ref.indexOf('|')
  if (bar >= 0) ref = ref.slice(0, bar).trim()
  const cut = ref.search(/[（(，,；;。]/)
  if (cut > 0) ref = ref.slice(0, cut).trim()
  return ref
    .replace(/^["'`“”‘’《》]+/, '')
    .replace(/["'`“”‘’《》]+$/, '')
    .trim()
}

// ————————————————————— 三、按段头分节 —————————————————————

interface Sections {
  status: string[]
  summary: string[]
  acceptance: string[]
  artifacts: string[]
  commands: string[]
}

function emptySections(): Sections {
  return { status: [], summary: [], acceptance: [], artifacts: [], commands: [] }
}

/**
 * 按段头切段。
 * 细节：段头独占一行时，紧跟着的第一行非空文本补成该段的值（`status` / `summary` 常这么写）；
 * 换段时必须丢掉上一段"待填值"，否则后面随便一行会被误塞进上一段。
 */
function splitSections(body: string): Sections {
  const sections = emptySections()
  let current: SectionName | null = null
  let awaitingValue: SectionName | null = null

  for (const rawLine of body.split('\n')) {
    const line = rawLine.trim()
    if (!line) continue

    const headerMatch = HEADER_LINE.exec(line)
    const headerName = headerMatch?.[1] ? SECTION_TITLES[headerMatch[1].toLowerCase()] : undefined
    if (headerName && headerMatch) {
      current = headerName
      awaitingValue = null
      const inline = (headerMatch[2] ?? '').trim()
      if (inline) sections[current].push(inline)
      else if (current === 'status' || current === 'summary') awaitingValue = current
      continue
    }
    if (awaitingValue) {
      sections[awaitingValue].push(line)
      awaitingValue = null
      continue
    }
    if (current) sections[current].push(line)
  }
  return sections
}

// ————————————————————— 四、逐段解析 —————————————————————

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

/**
 * 验收行：`A1: pass | 证据`。
 * 容忍 `- A1: pass | 证据`、中文结果词、以及漏写冒号的写法；
 * 只认 A1/A2… 这种显式编号——没有编号的行不算回应了验收项。
 */
function parseAcceptanceLines(lines: readonly string[]): Map<string, AcceptanceHit> {
  const hits = new Map<string, AcceptanceHit>()
  for (const rawLine of lines) {
    const match = ACCEPTANCE_LINE.exec(rawLine.trim())
    if (!match?.[1]) continue
    const raw = (match[2] ?? '').toLowerCase()
    const result: Check['result'] =
      raw === 'pass' || raw === '通过' ? 'pass' : raw === 'unverified' || raw === '未验证' || raw === '未回应' ? 'unverified' : 'fail'
    hits.set(match[1].toUpperCase(), { result, evidence: (match[3] ?? '').trim() })
  }
  return hits
}

/**
 * 产物段：每行 `- path: <路径> | bytes: <字节> | sha256: <指纹>`。
 * 目录产物合法（存在性由 verify 判）；字节/指纹缺失不算错，留给 verify 去核。
 * 散文行（"说明：…"）与占位值（无/n/a）不是产物，直接跳过。
 */
function parseArtifacts(lines: readonly string[]): Artifact[] {
  const artifacts: Artifact[] = []

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) continue
    const body = line.replace(/^[-*•]\s*/, '')
    const fields = body.split('|')
    const first = (fields[0] ?? '').trim()

    const pathField = PATH_FIELD.exec(first)
    let ref = ''
    if (pathField) ref = cleanPathRef(pathField[1] ?? '')
    else if (!META_FIELD.test(first)) ref = cleanPathRef(first)
    if (!ref) continue
    if (isPlaceholderRef(ref)) continue
    if (PROSE_LABEL.test(ref) || !looksLikeArtifactRef(ref)) continue

    let bytes: number | null = null
    let sha256: string | null = null
    for (const field of fields.slice(1)) {
      const value = field.trim()
      const bytesField = BYTES_FIELD.exec(value)
      if (bytesField) {
        const digits = (bytesField[1] ?? '').replace(/[^\d]/g, '')
        const parsed = digits ? Number(digits) : Number.NaN
        bytes = Number.isFinite(parsed) && parsed > 0 ? parsed : null
        continue
      }
      const shaField = SHA_FIELD.exec(value)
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
 * cmd 字段里的 `|` 只可能是在分隔 exit/output（安全允许清单里的命令本身不含 `|`）。
 * 解析阶段一律标 `source: 'self'`（子代理自报）；真跑之后由 exec/verify 改写。
 */
function parseCommands(lines: readonly string[]): CommandProof[] {
  const chunks: CommandChunk[] = []
  let current: CommandChunk | null = null

  // 第一步：按行归拢成 chunk（cmd 开新块，exit/output 及其续行并进当前块）
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) continue

    const cmdMatch = CMD_LINE.exec(line)
    if (cmdMatch) {
      current = { head: (cmdMatch[1] ?? '').trim(), exit: null, output: null, sawOutput: false }
      chunks.push(current)
      continue
    }
    if (!current) continue

    const exitMatch = EXIT_LINE.exec(line)
    if (exitMatch) {
      if (exitMatch[1] !== undefined) current.exit = Number(exitMatch[1])
      continue
    }
    const outputMatch = OUTPUT_LINE.exec(line)
    if (outputMatch) {
      current.output = outputMatch[1] ?? ''
      current.sawOutput = true
      continue
    }
    // 续行：还没出现 output 时并入命令本身；出现过 output 后并入输出（多行输出很常见）
    if (current.sawOutput) current.output = `${current.output ?? ''}\n${line}`
    else current.head = `${current.head} ${line}`.trim()
  }

  // 第二步：把 chunk 展开成标准命令证据（单行 `| exit | output` 也在这里拆开）
  const commands: CommandProof[] = []
  for (const chunk of chunks) {
    const parts = chunk.head.split('|').map((part) => part.trim())
    const command = parts[0] ?? ''
    let exit = chunk.exit
    let output = chunk.output
    let sawOutput = chunk.sawOutput

    for (const part of parts.slice(1)) {
      const exitPart = EXIT_FIELD.exec(part)
      if (exitPart?.[1] !== undefined) {
        exit = Number(exitPart[1])
        continue
      }
      const outputPart = OUTPUT_FIELD.exec(part)
      if (outputPart) {
        output = outputPart[1] ?? ''
        sawOutput = true
        continue
      }
      if (sawOutput) output = `${output ?? ''} | ${part}`
    }
    if (!command) continue
    commands.push({ cmd: command, exit, source: 'self', output: output === null ? null : output.slice(0, 400) })
  }
  return commands
}

// ————————————————————— 五、合规判定 —————————————————————

function looksPlaceholder(value: string): boolean {
  return PLACEHOLDER_VALUE.test(value.replace(/\s+/g, '')) || PLACEHOLDER_VALUE.test(value.trim())
}

function looksTemplateValue(value: string): boolean {
  const text = value.trim()
  if (!text) return false
  return TEMPLATE_ECHO_VALUE.test(text) || TEMPLATE_ECHO_BODY.test(text)
}

/** 不合规结果统一构造，避免每处手写字段（前一版漏字段的坑） */
function invalid(error: string, nonce: string | null): EvidenceParseResult {
  return { ok: false, report: null, error, nonce }
}

/** 验收项与交卷里的 A1/A2… 对齐：没回应的记 unverified，绝不让缺项变通过 */
function alignChecks(criteria: readonly { id: string; text: string }[], hits: Map<string, AcceptanceHit>): Check[] {
  const checks: Check[] = criteria.map((criterion) => {
    const hit = hits.get(criterion.id.toUpperCase())
    if (!hit) return { id: criterion.id, criterion: criterion.text, result: 'unverified', evidence: '未回应此项' }
    return { id: criterion.id, criterion: criterion.text, result: hit.result, evidence: hit.evidence }
  })
  if (criteria.length === 0) {
    for (const [id, hit] of hits) checks.push({ id, criterion: '', result: hit.result, evidence: hit.evidence })
  }
  return checks
}

/** 严格核验：pass 必须有可核对内容；空话与模板句式一律判不合规（这是"证据"的底线） */
function firstBadCheck(checks: readonly Check[]): string | null {
  for (const check of checks) {
    if (check.result !== 'pass') continue
    const evidence = check.evidence.trim()
    if (!evidence) return `验收 ${check.id} 写了 pass 却没有给任何证据`
    if (looksPlaceholder(evidence)) return `验收 ${check.id} 的"证据"是空话（「${oneLine(evidence, 20)}」），按未通过处理`
    if (looksTemplateValue(evidence)) return `验收 ${check.id} 的证据像是抄任务书里的示例占位符`
  }
  return null
}

// ————————————————————— 六、对外入口 —————————————————————

/**
 * 解析证据块。
 * @param text 子代理的**最终答复正文**（不读中间消息、不读 send_message）
 * @param options.nonce 期望暗号：传了就必须完全一致
 * @param options.subtask 用于把验收项对齐到 A1/A2…（缺项记 unverified）
 */
export function parseEvidence(text: string, options: { nonce?: string | null; subtask?: Subtask } = {}): EvidenceParseResult {
  const block = locateBlock(text)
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
  const bodyLines = block.body.split('\n')

  // status / summary：各取第一行；空话或模板原文都算没写
  const statusRaw = (sections.status[0] ?? '').trim()
  if (!statusRaw) return invalid('证据块缺少 status（done / partial / blocked）', actual)
  const status = parseStatus(statusRaw)
  if (!status) return invalid(`status 不是 done/partial/blocked（实际写的是「${oneLine(statusRaw, 30)}」）`, actual)

  const summary = (sections.summary[0] ?? '').trim()
  if (!summary) return invalid('证据块缺少 summary（一句话结论）', actual)
  if (looksPlaceholder(summary) || looksTemplateValue(summary)) {
    return invalid('summary 是空话或任务书示例原文，等于没写结论', actual)
  }

  // 验收段：段头写了但一行都认不出 → 明说格式不对；段头漏写 → 兜底扫全文
  const hits = sections.acceptance.length > 0 ? parseAcceptanceLines(sections.acceptance) : parseAcceptanceLines(bodyLines)
  if (sections.acceptance.length > 0 && hits.size === 0) {
    return invalid('acceptance 段格式不对：每行要写成 `A1: pass | 具体证据`（pass/fail/unverified 三选一）', actual)
  }

  // 产物段：段头漏写时只兜底认显式 `path:` 行，避免把散文行当产物
  const artifacts = parseArtifacts(
    sections.artifacts.length > 0 ? sections.artifacts : bodyLines.filter((line) => /^[-*•]?\s*path\s*[:：]/i.test(line.trim())),
  )
  if (sections.artifacts.length > 0 && artifacts.length === 0 && !sections.artifacts.every(isPlaceholderArtifactLine)) {
    return invalid('artifacts 段格式不对：每行要写成 `- path: <路径> | bytes: <字节数> | sha256: <指纹>`', actual)
  }

  // 命令可能是多行写法（cmd / exit / output 分行），所以兜底也必须扫全文而不是只挑 cmd 行
  let commandSource: readonly string[] = sections.commands
  if (sections.commands.length === 0 && /\bcmd\s*[:：]/i.test(block.body)) commandSource = bodyLines
  const commands = parseCommands(commandSource)
  if (sections.commands.length > 0 && commands.length === 0) {
    return invalid('commands 段格式不对：每行要写成 `- cmd: <命令> | exit: <退出码> | output: <摘要>`', actual)
  }

  const checks = alignChecks(options.subtask?.acceptance ?? [], hits)
  const badCheck = firstBadCheck(checks)
  if (badCheck) return invalid(badCheck, actual)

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
    if (!hit) return { id: criterion.id, criterion: criterion.text, result: 'unverified' as const, evidence: '未回应此项' }
    return { id: criterion.id, criterion: criterion.text, result: hit.result, evidence: hit.evidence }
  })
}

/** 提取原始证据块文本（给界面/日志/旧证据重放用） */
export function extractEvidenceBlock(text: string): string | null {
  const block = locateBlock(text)
  if (!block) return null
  const raw = block.raw.trim()
  return raw.length > 0 ? raw : null
}

/**
 * 生成一份证据块（测试与提示词示例用；示例里用占位符，不含真暗号）。
 * 输出必须能被 parseEvidence 原样往返（同一份报告 → 文本 → 报告 → 文本完全一致）。
 */
export function toEvidenceBlock(report: SubtaskReport, nonce = 'PLACEHOLDER'): string {
  const lines: string[] = [`${EVIDENCE_START} nonce=${nonce}>>>`, `status: ${report.status}`, `summary: ${oneLine(report.summary, 300)}`]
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
