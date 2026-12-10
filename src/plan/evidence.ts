// 证据协议（9.1.0 重写，替代 9.0.0 的 JSON 证据块）。
//
// 9.0.0 的三处致命问题：
//   1. 任务书里自带一份完整的证据示例，子代理把示例抄回来，`parseEvidence` 就认为"有证据"。
//   2. `pass` 只要求 evidence 字符串非空，"已核对""见上文"都能过。
//   3. 命令退出码完全采信子代理自报，插件从不真跑。
//
// 9.1.0 的做法：
//   - 每个子任务有随机暗号（nonce），证据块必须原样带回；抄模板不可能命中。
//   - 逐行格式（不是 JSON），解析容错但校验严格；`pass` 必须给"可核对的内容"。
//   - 明显是占位/回显（"已核对""见上文""无"、或任务书示例原句）→ 直接判不合规。
//   - 命令区分"自报"与"真跑"：真实执行由 exec/verify.ts 完成并写入 source='executed'。

import type { Artifact, Check, CommandProof, Subtask, SubtaskReport } from '../core/types.js'

export const EVIDENCE_START = '<<<WP-EVIDENCE'
export const EVIDENCE_END = '<<<END-WP-EVIDENCE>>>'

const BLOCK = /<<<WP-EVIDENCE(?:\s+nonce=([A-Z0-9]+))?>>>([\s\S]*?)<<<END-WP-EVIDENCE>>>/g
const PLACEHOLDER = /^(?:已核对|见上文|见附件|无|略|n\/a|todo|待补|同上|如上|已确认|ok)$/i
const TEMPLATE_ECHO = /(命令输出或文件路径|关键内容\/数字|证据（文件路径)/

export interface EvidenceParseResult {
  ok: boolean
  report: SubtaskReport | null
  error: string
  /** 命中的暗号（便于上层判断是否被回显） */
  nonce: string | null
}

function lastBlock(text: string): { nonce: string | null; body: string } | null {
  const source = String(text ?? '')
  let found: { nonce: string | null; body: string } | null = null
  BLOCK.lastIndex = 0
  let match = BLOCK.exec(source)
  while (match) {
    found = { nonce: match[1] ?? null, body: match[2] ?? '' }
    match = BLOCK.exec(source)
  }
  return found
}

function splitSections(body: string): Record<string, string[]> {
  const sections: Record<string, string[]> = { acceptance: [], artifacts: [], commands: [] }
  let current = ''
  for (const rawLine of body.split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    const header = /^(status|summary|acceptance|artifacts|commands)\s*[:：]\s*(.*)$/i.exec(line)
    if (header?.[1]) {
      current = header[1].toLowerCase()
      if (current === 'status' || current === 'summary') {
        sections[current] = [header[2] ?? '']
      }
      continue
    }
    if (current === 'acceptance' || current === 'artifacts' || current === 'commands') {
      sections[current]?.push(line)
    }
  }
  return sections
}

function parseStatus(value: string): SubtaskReport['status'] {
  const lower = value.toLowerCase()
  if (lower.includes('partial')) return 'partial'
  if (lower.includes('block') || lower.includes('卡')) return 'blocked'
  return 'done'
}

function parseAcceptanceLines(lines: readonly string[]): Map<string, { result: Check['result']; evidence: string }> {
  const map = new Map<string, { result: Check['result']; evidence: string }>()
  for (const line of lines) {
    const match = /^-?\s*(A\d+)\s*[:：]\s*(pass|fail|unverified|通过|不通过|未验证)\s*(?:\|(.*))?$/i.exec(line)
    if (!match?.[1]) continue
    const raw = (match[2] ?? '').toLowerCase()
    const result: Check['result'] = raw === 'pass' || raw === '通过' ? 'pass' : raw === 'unverified' || raw === '未验证' ? 'unverified' : 'fail'
    map.set(match[1].toUpperCase(), { result, evidence: (match[3] ?? '').trim() })
  }
  return map
}

/**
 * 清洗产物路径：真实交卷里常把说明写在路径后面，例如
 *   /Users/x/清单.csv（工作区根目录的同字节副本，cmp 比对 IDENTICAL）
 * 旧实现把整段当路径 → 真文件被判"不存在"，整份计划被误杀。
 */
export function cleanPathRef(raw: string): string {
  let ref = String(raw ?? '').trim()
  // 先砍掉字段分隔符之后的字节/指纹段（有些交卷把 "| bytes:" 写进了 path 行）
  const bar = ref.indexOf('|')
  if (bar >= 0) ref = ref.slice(0, bar).trim()
  // 路径后面若跟着中文/英文说明（括号或逗号开头），从第一个注释符处截断
  const cut = ref.search(/[（(，,；;。]/)
  if (cut > 0) ref = ref.slice(0, cut).trim()
  return ref
}

function parseArtifacts(lines: readonly string[]): Artifact[] {
  const artifacts: Artifact[] = []
  for (const line of lines) {
    const match = /^-?\s*path\s*[:：]\s*(.+?)(?:\s*\|\s*bytes\s*[:：]\s*(\d+))?(?:\s*\|\s*sha256\s*[:：]\s*([a-f0-9]*))?$/i.exec(line)
    if (!match?.[1]) continue
    const ref = cleanPathRef(match[1])
    if (!ref) continue
    artifacts.push({
      kind: 'file',
      ref,
      bytes: match[2] ? Number(match[2]) : null,
      sha256: match[3] && match[3].length > 0 ? match[3].toLowerCase() : null,
    })
  }
  return artifacts
}

function parseCommands(lines: readonly string[]): CommandProof[] {
  // 兼容两种交卷写法：
  //   - cmd: npm test | exit: 0 | output: ...
  //   - cmd: npm test\n  exit: 0\n  output: ...
  const chunks: string[] = []
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (/^-?\s*cmd\s*[:：]/i.test(line)) {
      chunks.push(line.replace(/^-?\s*cmd\s*[:：]\s*/i, ''))
      continue
    }
    if (chunks.length > 0 && /^(exit|output)\s*[:：]/i.test(line)) {
      chunks[chunks.length - 1] += ` | ${line}`
    }
  }
  const commands: CommandProof[] = []
  for (const chunk of chunks) {
    const parts = chunk.split('|').map((part) => part.trim())
    const cmd = parts[0] ?? ''
    if (!cmd) continue
    let exit: number | null = null
    let output: string | null = null
    for (const part of parts.slice(1)) {
      const exitMatch = /^exit\s*[:：]\s*(-?\d+)/i.exec(part)
      if (exitMatch?.[1] !== undefined) {
        exit = Number(exitMatch[1])
        continue
      }
      const outputMatch = /^output\s*[:：]\s*(.*)$/i.exec(part)
      if (outputMatch) output = (outputMatch[1] ?? '').slice(0, 400)
    }
    commands.push({ cmd, exit, source: 'self', output })
  }
  return commands
}

/**
 * 解析证据块。
 * @param text 子代理的最终答复
 * @param options.nonce 期望暗号（传了就必须匹配）
 * @param options.subtask 用于把验收项对齐到 A1/A2…
 */
export function parseEvidence(text: string, options: { nonce?: string | null; subtask?: Subtask } = {}): EvidenceParseResult {
  const block = lastBlock(text)
  if (!block) {
    return { ok: false, report: null, error: '没有找到证据块（<<<WP-EVIDENCE ...>>>）', nonce: null }
  }
  if (options.nonce && block.nonce !== options.nonce) {
    return { ok: false, report: null, error: `证据暗号不匹配（期望 ${options.nonce}，实际 ${block.nonce ?? '缺失'}）`, nonce: block.nonce }
  }
  if (!block.nonce) {
    return { ok: false, report: null, error: '证据块缺少暗号', nonce: null }
  }

  const sections = splitSections(block.body)
  const statusRaw = (sections.status?.[0] ?? '').trim()
  if (!statusRaw) return { ok: false, report: null, error: '证据块缺少 status', nonce: block.nonce }
  const status = parseStatus(statusRaw)
  const summary = (sections.summary?.[0] ?? '').trim()
  if (!summary) return { ok: false, report: null, error: '证据块缺少 summary', nonce: block.nonce }

  const acceptance = parseAcceptanceLines(sections.acceptance ?? [])
  const artifacts = parseArtifacts(sections.artifacts ?? [])
  const commands = parseCommands(sections.commands ?? [])
  const criteria = options.subtask?.acceptance ?? []
  const checks: Check[] = criteria.map((criterion) => {
    const hit = acceptance.get(criterion.id)
    if (!hit) return { id: criterion.id, criterion: criterion.text, result: 'unverified', evidence: '未回应此项' }
    return { id: criterion.id, criterion: criterion.text, result: hit.result, evidence: hit.evidence }
  })
  if (criteria.length === 0) {
    for (const [id, hit] of acceptance) {
      checks.push({ id, criterion: '', result: hit.result, evidence: hit.evidence })
    }
  }

  // 占位/回显检测：pass 但证据是空话 → 判不合规
  for (const check of checks) {
    if (check.result !== 'pass') continue
    const evidence = check.evidence.trim()
    if (!evidence || PLACEHOLDER.test(evidence)) {
      return { ok: false, report: null, error: `验收 ${check.id} 的通过证据是空话（"${evidence || '空'}"）`, nonce: block.nonce }
    }
    if (TEMPLATE_ECHO.test(evidence)) {
      return { ok: false, report: null, error: `验收 ${check.id} 的证据像是抄任务书示例`, nonce: block.nonce }
    }
  }

  const report: SubtaskReport = {
    status,
    summary,
    acceptance: checks,
    artifacts,
    commands,
    question: null,
    options: [],
  }
  return { ok: true, report, error: '', nonce: block.nonce }
}

/** 把验收项与报告对齐（缺的补 unverified） */
export function coverAcceptance(subtask: Subtask, report: SubtaskReport): Check[] {
  const present = new Map(report.acceptance.map((check) => [check.id.toUpperCase(), check]))
  return subtask.acceptance.map((criterion) => {
    const hit = present.get(criterion.id.toUpperCase())
    if (!hit) return { id: criterion.id, criterion: criterion.text, result: 'unverified' as const, evidence: '未回应此项' }
    return { id: criterion.id, criterion: criterion.text, result: hit.result, evidence: hit.evidence }
  })
}

/** 提取原始证据块文本（给界面/日志用） */
export function extractEvidenceBlock(text: string): string | null {
  const block = lastBlock(text)
  if (!block) return null
  return `${EVIDENCE_START} nonce=${block.nonce ?? ''}>>>\n${block.body.trim()}\n${EVIDENCE_END}`
}

/** 生成一份证据块（用于测试与提示词示例；示例里用占位符，不含真暗号） */
export function toEvidenceBlock(report: SubtaskReport, nonce = 'PLACEHOLDER'): string {
  const lines = [EVIDENCE_START + ` nonce=${nonce}>>>`, `status: ${report.status}`, `summary: ${report.summary}`, 'acceptance:']
  for (const check of report.acceptance) lines.push(`${check.id}: ${check.result} | ${check.evidence}`)
  if (report.artifacts.length > 0) {
    lines.push('artifacts:')
    for (const artifact of report.artifacts) {
      lines.push(`- path: ${artifact.ref} | bytes: ${artifact.bytes ?? ''} | sha256: ${artifact.sha256 ?? ''}`)
    }
  }
  if (report.commands.length > 0) {
    lines.push('commands:')
    for (const command of report.commands) lines.push(`- cmd: ${command.cmd} | exit: ${command.exit ?? ''}`)
  }
  lines.push(EVIDENCE_END)
  return lines.join('\n')
}