// 证据解析：子代理的"交卷凭证"必须机器可校验。
// 自述不算证据：pass 必须带可复核的东西（命令输出/文件路径/引用），否则一律 unverified。

import { failure } from '../core/errors.js'
import type { Failure } from '../core/errors.js'
import { fail, ok } from '../core/result.js'
import type { Result } from '../core/result.js'
import { clampText, extractJson } from '../core/text.js'
import type { Artifact, Check, CheckResult, CommandProof, Subtask, SubtaskReport } from '../core/types.js'
import { EVIDENCE_END, EVIDENCE_START } from './brief.js'

export function extractEvidenceBlock(text: string): string | null {
  const start = text.indexOf(EVIDENCE_START)
  if (start < 0) return null
  const end = text.indexOf(EVIDENCE_END, start)
  if (end < 0) return null
  const inner = text.slice(start + EVIDENCE_START.length, end).trim()
  return inner || null
}

function readResult(value: unknown): CheckResult {
  const text = String(value ?? '').trim().toLowerCase()
  if (text === 'pass' || text === 'fail' || text === 'unverified') return text
  return 'unverified'
}

function readChecks(value: unknown): Check[] {
  if (!Array.isArray(value)) return []
  const checks: Check[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    const id = String(record.id ?? record.criterion ?? '').trim()
    const evidence = String(record.evidence ?? record.proof ?? '').trim()
    const result = readResult(record.result ?? record.status)
    checks.push({
      id: id || `A${checks.length + 1}`,
      criterion: String(record.criterion ?? record.text ?? '').trim().slice(0, 200),
      result: result === 'pass' && evidence.length === 0 ? 'unverified' : result,
      evidence: clampText(evidence, 400),
    })
  }
  return checks
}

function readArtifacts(value: unknown): Artifact[] {
  if (!Array.isArray(value)) return []
  const artifacts: Artifact[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    const kindText = String(record.kind ?? '').trim().toLowerCase()
    const kind = kindText === 'file' || kindText === 'url' || kindText === 'note' ? kindText : 'note'
    const ref = String(record.ref ?? record.path ?? record.value ?? '').trim()
    if (!ref) continue
    artifacts.push({
      kind,
      ref: clampText(ref, 300),
      sha256: typeof record.sha256 === 'string' ? record.sha256 : null,
      bytes: typeof record.bytes === 'number' ? record.bytes : null,
    })
    if (artifacts.length >= 20) break
  }
  return artifacts
}

function readCommands(value: unknown): CommandProof[] {
  if (!Array.isArray(value)) return []
  const result: CommandProof[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    const cmd = String(record.cmd ?? record.command ?? '').trim()
    if (!cmd) continue
    const rawExit = record.exit ?? record.exitCode ?? record.code
    const exit = typeof rawExit === 'number' && Number.isFinite(rawExit) ? Math.floor(rawExit) : Number.isFinite(Number(rawExit)) && rawExit !== null && rawExit !== '' ? Math.floor(Number(rawExit)) : null
    result.push({ cmd: cmd.slice(0, 300), exit })
    if (result.length >= 10) break
  }
  return result
}

/** 解析交卷文本：优先取标记块，找不到就取最后一个 JSON 对象（宽容但不放水） */
export function parseEvidence(text: string): Result<SubtaskReport, Failure> {
  const block = extractEvidenceBlock(text)
  const candidates = [block, extractJson(text)].filter((item): item is string => Boolean(item))
  if (candidates.length === 0) return fail(failure('SUBTASK_FAILED', '交卷内容里没有证据块'))

  for (const candidate of candidates) {
    let parsed: unknown
    try {
      parsed = JSON.parse(candidate)
    } catch {
      continue
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
    const record = parsed as Record<string, unknown>
    const statusText = String(record.status ?? '').trim().toLowerCase()
    const status = statusText === 'done' || statusText === 'blocked' || statusText === 'partial' ? statusText : null
    if (!status) continue
    const question = String(record.question ?? '').trim()
    if (status === 'blocked' && !question) {
      return fail(failure('SUBTASK_BLOCKED', '标记为受阻但没有写清卡在哪里（question 为空）'))
    }
    const options = Array.isArray(record.options)
      ? record.options.map((item) => String(item ?? '').trim()).filter(Boolean).slice(0, 5)
      : []
    return ok({
      status,
      summary: clampText(String(record.summary ?? record.conclusion ?? '').trim(), 600),
      acceptance: readChecks(record.acceptance ?? record.checks),
      artifacts: readArtifacts(record.artifacts),
      commands: readCommands(record.commands),
      question: question ? clampText(question, 400) : null,
      options,
    })
  }

  return fail(failure('SUBTASK_FAILED', '证据块不是合法 JSON 或缺少 status'))
}

export interface CoverageResult {
  /** 验收项里没有对应回应的 */
  missing: string[]
  /** 回应了但写成 pass 却没有证据的（已按 unverified 处理，此处单独列出便于说明） */
  unsupported: string[]
  /** 明确没通过的 */
  failed: string[]
}

export function coverAcceptance(subtask: Subtask, report: SubtaskReport): CoverageResult {
  const expected = subtask.acceptance.map((item) => item.id)
  const byId = new Map(report.acceptance.map((item) => [item.id, item]))
  const missing: string[] = []
  const unsupported: string[] = []
  const failed: string[] = []
  for (const id of expected) {
    const check = byId.get(id)
    if (!check) {
      missing.push(id)
      continue
    }
    if (check.result === 'fail') failed.push(id)
    if (check.result === 'pass' && check.evidence.trim().length === 0) unsupported.push(id)
  }
  return { missing, unsupported, failed }
}

/** 把报告序列化回证据块（用于存档与看板导出） */
export function toEvidenceBlock(report: SubtaskReport): string {
  const payload = {
    status: report.status,
    summary: report.summary,
    acceptance: report.acceptance.map((item) => ({ id: item.id, result: item.result, evidence: item.evidence })),
    artifacts: report.artifacts.map((item) => ({ kind: item.kind, ref: item.ref })),
    commands: report.commands,
    question: report.question ?? '',
    options: report.options,
  }
  return `${EVIDENCE_START}\n${JSON.stringify(payload)}\n${EVIDENCE_END}`
}
