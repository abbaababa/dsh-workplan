// 原子性检查（9.1.0 重写）。
//
// 9.0.0 的病根：
//   1. 把"同时/以及/分别/；"这类日常词一律当成"一个任务塞了两件事"，
//      连"统计同时在线人数"都判违规；而且任一问题就让整份模型拆解作废、静默退回模板。
//   2. 标题先截到 40 字再判"超 40 字"，规则永远不触发（假检查）。
//
// 9.1.0 的口径：
//   - error（必须拆）：缺目标、缺主产物、缺验收；一个目标里塞了两个不同的动作 + 两个不同产物；
//     标题原本就超长；工作量为 large；依赖指向不存在的子任务。
//   - warn（提示，不否决）：出现并列词但只有一个动作；验收条数偏多；验收文字偏长。
//   调用方只对 error 拦截；warn 写进任务书备注，避免误杀。

import { failure } from '../core/errors.js'
import type { Failure } from '../core/errors.js'
import { fail, ok } from '../core/result.js'
import type { Result } from '../core/result.js'
import type { Subtask } from '../core/types.js'

export type AtomicityCode =
  | 'NO_GOAL'
  | 'NO_DELIVERABLE'
  | 'NO_ACCEPTANCE'
  | 'TITLE_TOO_LONG'
  | 'MULTI_OBJECTIVE'
  | 'WORKLOAD_LARGE'
  | 'UNKNOWN_DEPENDENCY'
  | 'CONJUNCTION'
  | 'TOO_MANY_ACCEPTANCE'
  | 'ACCEPTANCE_TOO_LONG'

export type AtomicitySeverity = 'error' | 'warn'

export interface AtomicityIssue {
  code: AtomicityCode
  severity: AtomicitySeverity
  message: string
}

const CONJUNCTION = /(并且|同时|另外|还要|以及|分别|然后再|接着再|顺便)/
const ACTION = /(实现|修复|重构|开发|部署|编写|撰写|改写|修改|润色|校对|补全|完善|制作|生成|输出|导出|整理|汇总|梳理|提炼|分析|研究|评估|对比|诊断|审查|复盘|排查|优化|迁移|测试|设计|规划|拆解|搭建|统计|计算|核对|调研|收集|采集|画|绘制|读取|写入|检查|验证)/g

export const TITLE_MAX = 60
export const TITLE_WARN = 40
export const ACCEPTANCE_MAX = 5
export const ACCEPTANCE_TEXT_MAX = 200

function countActions(text: string): number {
  return [...text.matchAll(new RegExp(ACTION.source, 'g'))].length
}

/**
 * 数一数"有几个需要分别动手的动作"：
 * 只有并列词两侧都是"动词开头的动作"才算两件事；
 * "统计同时在线人数"这种只有一个动作的，不算。
 */
function countObjectiveParts(text: string): number {
  if (!CONJUNCTION.test(text)) return countActions(text) >= 2 ? 1 : 0
  const parts = text
    .split(/[；;]|并且|同时|另外|然后再|接着再/)
    .map((part) => part.trim())
    .filter(Boolean)
  const verbStart = /^(?:读|写|改|查|看|做|跑|测|算|画|删|建|加|拆|移|统计|整理|分析|核对|验证|生成|创建|修复|重构|部署|提取|导出|提交)/
  const actionable = parts.filter((part) => verbStart.test(part) || countActions(part) > 0)
  return actionable.length
}

/** 检查一个子任务是否"足够单一、足够可验收"；ids 为合法依赖 id 集合（不传则不查依赖） */
export function checkAtomic(subtask: Subtask, ids?: readonly string[]): AtomicityIssue[] {
  const issues: AtomicityIssue[] = []

  if (!subtask.goal.trim()) issues.push({ code: 'NO_GOAL', severity: 'error', message: '缺少单一目标' })
  if (!subtask.deliverable.trim()) issues.push({ code: 'NO_DELIVERABLE', severity: 'error', message: '缺少主产物' })
  if (subtask.acceptance.length === 0) issues.push({ code: 'NO_ACCEPTANCE', severity: 'error', message: '缺少验收项' })
  if (subtask.title.length > TITLE_MAX) {
    issues.push({ code: 'TITLE_TOO_LONG', severity: 'error', message: `标题超过 ${TITLE_MAX} 字（${subtask.title.length}）` })
  } else if (subtask.title.length > TITLE_WARN) {
    issues.push({ code: 'TITLE_TOO_LONG', severity: 'warn', message: `标题偏长（${subtask.title.length} 字），建议压到 ${TITLE_WARN} 字内` })
  }
  if (subtask.workload === 'large') {
    issues.push({ code: 'WORKLOAD_LARGE', severity: 'error', message: '工作量超出单个子代理的能力，必须继续拆' })
  }

  const deliverable = subtask.deliverable.trim()
  const looksLikeFile = /(\.(ts|tsx|js|mjs|json|md|csv|xlsx|docx|pdf|html|py)\b|\/)/.test(deliverable)
  const objectiveParts = countObjectiveParts(`${subtask.title} ${subtask.goal}`)
  if (objectiveParts >= 2) {
    issues.push({ code: 'MULTI_OBJECTIVE', severity: 'error', message: '一个子任务里塞了两件需要分别动手的事，必须拆开' })
  } else if (CONJUNCTION.test(subtask.title) || CONJUNCTION.test(subtask.goal)) {
    issues.push({ code: 'CONJUNCTION', severity: 'warn', message: '出现并列词；若不是两件事可以保留' })
  }
  if (looksLikeFile && subtask.readOnly) {
    issues.push({ code: 'NO_DELIVERABLE', severity: 'error', message: '交付物是文件，却把任务设成了只读' })
  }

  if (subtask.acceptance.length > ACCEPTANCE_MAX) {
    issues.push({ code: 'TOO_MANY_ACCEPTANCE', severity: 'warn', message: `验收项偏多（${subtask.acceptance.length} 条）` })
  }
  for (const item of subtask.acceptance) {
    if (item.text.length > ACCEPTANCE_TEXT_MAX) {
      issues.push({ code: 'ACCEPTANCE_TOO_LONG', severity: 'warn', message: `验收 ${item.id} 文字偏长` })
    }
  }

  if (ids) {
    const known = new Set(ids)
    for (const dependency of subtask.dependsOn) {
      if (!known.has(dependency)) {
        issues.push({ code: 'UNKNOWN_DEPENDENCY', severity: 'error', message: `依赖了不存在的子任务 ${dependency}` })
      }
    }
  }

  return issues
}

export function atomicityScore(subtask: Subtask): number {
  const issues = checkAtomic(subtask)
  let score = 100
  for (const issue of issues) score -= issue.severity === 'error' ? 20 : 5
  return Math.max(0, score)
}

/** 给出拆分建议（按并列词/分号切），只用于提示，不自动改计划 */
export function suggestSplits(text: string): string[] {
  return text
    .split(/[；;]|并且|同时|另外|然后再|接着再/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
}

/** 批量检查：只把 error 汇总成失败；warn 作为备注返回 */
export function checkSubtasks(subtasks: readonly Subtask[]): Result<{ warnings: string[] }, Failure> {
  const ids = subtasks.map((item) => item.id)
  const errors: string[] = []
  const warnings: string[] = []
  for (const subtask of subtasks) {
    for (const issue of checkAtomic(subtask, ids)) {
      const line = `${subtask.id} ${issue.message}`
      if (issue.severity === 'error') errors.push(line)
      else warnings.push(line)
    }
  }
  if (errors.length > 0) {
    return fail(failure('DECOMPOSE_NOT_ATOMIC', errors.join('；'), { detail: { warnings } }))
  }
  return ok({ warnings })
}