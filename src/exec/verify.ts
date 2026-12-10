// 机器核验：不认自述，只认"能复核的东西"。
// 文件必须真的存在且非空；代码任务必须给出真实命令退出码；验收必须逐条回应。

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'

import type { Check, Subtask, SubtaskReport, VerifyOutcome } from '../core/types.js'

export interface VerifyContext {
  cwd: string
  exists?: (absolutePath: string) => boolean
  size?: (absolutePath: string) => number
  digest?: (absolutePath: string) => string | null
}

function defaultExists(path: string): boolean {
  try {
    return existsSync(path)
  } catch {
    return false
  }
}

function defaultSize(path: string): number {
  try {
    const stat = statSync(path)
    return stat.isFile() ? stat.size : 0
  } catch {
    return 0
  }
}

function defaultDigest(path: string): string | null {
  try {
    return createHash('sha256').update(readFileSync(path)).digest('hex')
  } catch {
    return null
  }
}

function absoluteOf(cwd: string, ref: string): string {
  return isAbsolute(ref) ? ref : resolve(cwd, ref)
}

export function verifyReport(subtask: Subtask, report: SubtaskReport, context: VerifyContext): VerifyOutcome {
  const exists = context.exists ?? defaultExists
  const size = context.size ?? defaultSize
  const digest = context.digest ?? defaultDigest
  const gaps: string[] = []
  const checks: Check[] = []

  if (report.status === 'blocked') {
    return {
      passed: false,
      checks: [],
      gaps: [report.question ? `子任务受阻：${report.question}` : '子任务受阻但没有说明原因'],
    }
  }
  if (report.status === 'partial') {
    gaps.push('子任务只完成了一部分（partial 按未完成处理）')
  }
  if (!report.summary.trim()) gaps.push('没有给出结论摘要')

  const byId = new Map(report.acceptance.map((item) => [item.id, item]))
  for (const criterion of subtask.acceptance) {
    const check = byId.get(criterion.id)
    if (!check) {
      checks.push({ id: criterion.id, criterion: criterion.text, result: 'unverified', evidence: '未回应此项' })
      gaps.push(`${criterion.id} 没有回应`)
      continue
    }
    if (check.result === 'fail') gaps.push(`${criterion.id} 明确未通过`)
    if (check.result === 'unverified') gaps.push(`${criterion.id} 未验证`)
    if (check.result === 'pass' && !check.evidence.trim()) gaps.push(`${criterion.id} 声称通过但没有证据`)
    checks.push({ id: criterion.id, criterion: criterion.text, result: check.result, evidence: check.evidence })
  }

  // 产物核验：文件必须真实存在且非空
  for (const artifact of report.artifacts) {
    if (artifact.kind !== 'file') continue
    const absolute = absoluteOf(context.cwd, artifact.ref)
    if (!exists(absolute)) {
      gaps.push(`产物文件不存在：${artifact.ref}`)
      continue
    }
    if (size(absolute) <= 0) gaps.push(`产物文件是空的：${artifact.ref}`)
    // 子任务若声明了指纹，必须核对：防止"文件是旧的/不是这次写的"
    if (artifact.sha256 && /^[0-9a-f]{32,64}$/i.test(artifact.sha256)) {
      const actual = digest(absolute)
      if (actual && actual.toLowerCase() !== artifact.sha256.toLowerCase()) {
        gaps.push(`产物内容指纹不一致：${artifact.ref}（声明 ${artifact.sha256.slice(0, 8)}…，实际 ${actual.slice(0, 8)}…）`)
      }
    }
  }

  // 代码类任务：必须有真实执行的命令与退出码
  if (subtask.kind === 'code') {
    const successful = report.commands.filter((item) => item.exit === 0)
    const failed = report.commands.filter((item) => item.exit !== null && item.exit !== 0)
    if (failed.length > 0) gaps.push(`有命令执行失败（退出码非 0）：${failed.map((item) => item.cmd).join('；').slice(0, 160)}`)
    if (successful.length === 0) gaps.push('缺少可复核的命令证据：请在 commands 里写清实际命令与退出码（exit）')
  }

  return { passed: gaps.length === 0, checks, gaps: [...new Set(gaps)] }
}
