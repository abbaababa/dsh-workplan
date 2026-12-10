// 原子性检查：一个子任务必须"小到能一次干完、能独立验收"。
// 规则来自一个朴素事实：凡是"顺带再做一件事"的任务，最后都做不好，而且会拖垮预算。

import type { Subtask } from '../core/types.js'

export type AtomicIssueCode =
  | 'TITLE_TOO_LONG'
  | 'GOAL_TOO_LONG'
  | 'GOAL_MULTI_SENTENCE'
  | 'CONJUNCTION'
  | 'NO_DELIVERABLE'
  | 'DELIVERABLE_TOO_LONG'
  | 'TOO_FEW_ACCEPTANCE'
  | 'TOO_MANY_ACCEPTANCE'
  | 'ACCEPTANCE_TOO_LONG'
  | 'ACCEPTANCE_TOO_SHORT'
  | 'UNKNOWN_DEPENDENCY'
  | 'SELF_DEPENDENCY'

export interface AtomicIssue {
  code: AtomicIssueCode
  field: 'title' | 'goal' | 'deliverable' | 'acceptance' | 'dependsOn'
  message: string
}

export const LIMITS = {
  titleChars: 40,
  goalChars: 300,
  deliverableChars: 160,
  acceptanceChars: 200,
  acceptanceMinChars: 4,
  acceptanceMin: 1,
  acceptanceMax: 5,
} as const

/** 并列词/并列符号：出现就说明"一个任务里塞了两件事" */
const CONJUNCTION_PHRASES = [
  '并且',
  '并同时',
  '并完成',
  '并输出',
  '并生成',
  '并写',
  '并给出',
  '并分析',
  '并修复',
  '并测试',
  '并整理',
  '并进行',
  '并核对',
  '并提交',
  '同时',
  '另外',
  '还要',
  '以及',
  '分别',
  '顺便',
  '然后',
  '接着',
  '之后再',
  '最后再',
  '；',
  ';',
]

export function findConjunctions(text: string): string[] {
  const found: string[] = []
  for (const phrase of CONJUNCTION_PHRASES) {
    if (text.includes(phrase)) found.push(phrase)
  }
  return found
}

function sentenceCount(text: string): number {
  const trimmed = text.trim().replace(/[。！？!?]+$/, '')
  return trimmed.split(/[。！？!?]/).filter((part) => part.trim().length > 0).length
}

/** 逐项检查，返回所有问题（不是"第一个问题就返回"，便于一次性给出修复清单） */
export function checkAtomic(subtask: Subtask, allIds: readonly string[] = []): AtomicIssue[] {
  const issues: AtomicIssue[] = []

  if (subtask.title.length > LIMITS.titleChars) {
    issues.push({ code: 'TITLE_TOO_LONG', field: 'title', message: `标题超过 ${LIMITS.titleChars} 字` })
  }
  const titleConjunctions = findConjunctions(subtask.title)
  if (titleConjunctions.length > 0) {
    issues.push({ code: 'CONJUNCTION', field: 'title', message: `标题里有并列表达：${titleConjunctions.join('、')}` })
  }

  if (subtask.goal.length > LIMITS.goalChars) {
    issues.push({ code: 'GOAL_TOO_LONG', field: 'goal', message: `目标超过 ${LIMITS.goalChars} 字` })
  }
  if (sentenceCount(subtask.goal) > 1) {
    issues.push({ code: 'GOAL_MULTI_SENTENCE', field: 'goal', message: '目标里有多句话，应拆成多个子任务' })
  }
  const goalConjunctions = findConjunctions(subtask.goal)
  if (goalConjunctions.length > 0) {
    issues.push({ code: 'CONJUNCTION', field: 'goal', message: `目标里有并列表达：${goalConjunctions.join('、')}` })
  }

  if (!subtask.deliverable.trim()) {
    issues.push({ code: 'NO_DELIVERABLE', field: 'deliverable', message: '缺少主产物' })
  } else if (subtask.deliverable.length > LIMITS.deliverableChars) {
    issues.push({ code: 'DELIVERABLE_TOO_LONG', field: 'deliverable', message: `产物描述超过 ${LIMITS.deliverableChars} 字` })
  }

  if (subtask.acceptance.length < LIMITS.acceptanceMin) {
    issues.push({ code: 'TOO_FEW_ACCEPTANCE', field: 'acceptance', message: '至少要有一条验收标准' })
  }
  if (subtask.acceptance.length > LIMITS.acceptanceMax) {
    issues.push({ code: 'TOO_MANY_ACCEPTANCE', field: 'acceptance', message: `验收标准最多 ${LIMITS.acceptanceMax} 条` })
  }
  for (const criterion of subtask.acceptance) {
    if (criterion.text.length > LIMITS.acceptanceChars) {
      issues.push({ code: 'ACCEPTANCE_TOO_LONG', field: 'acceptance', message: `验收 ${criterion.id} 超过 ${LIMITS.acceptanceChars} 字` })
    }
    if (criterion.text.trim().length < LIMITS.acceptanceMinChars) {
      issues.push({ code: 'ACCEPTANCE_TOO_SHORT', field: 'acceptance', message: `验收 ${criterion.id} 太笼统` })
    }
  }

  for (const dependency of subtask.dependsOn) {
    if (dependency === subtask.id) {
      issues.push({ code: 'SELF_DEPENDENCY', field: 'dependsOn', message: '不能依赖自己' })
    } else if (allIds.length > 0 && !allIds.includes(dependency)) {
      issues.push({ code: 'UNKNOWN_DEPENDENCY', field: 'dependsOn', message: `依赖了不存在的子任务 ${dependency}` })
    }
  }

  return issues
}

export function isAtomic(subtask: Subtask, allIds: readonly string[] = []): boolean {
  return checkAtomic(subtask, allIds).length === 0
}

/** 0-100 的原子性得分：用于挑选"最像原子的"模型输出，也用于看板展示 */
export function atomicityScore(subtask: Subtask, allIds: readonly string[] = []): number {
  const issues = checkAtomic(subtask, allIds)
  if (issues.length === 0) return 100
  let score = 100
  for (const issue of issues) {
    switch (issue.code) {
      case 'CONJUNCTION':
        score -= 20
        break
      case 'GOAL_MULTI_SENTENCE':
        score -= 15
        break
      case 'NO_DELIVERABLE':
        score -= 25
        break
      case 'TOO_FEW_ACCEPTANCE':
        score -= 20
        break
      case 'UNKNOWN_DEPENDENCY':
      case 'SELF_DEPENDENCY':
        score -= 15
        break
      default:
        score -= 8
    }
  }
  return Math.max(0, score)
}

/** 把"看起来该拆"的句子按并列词切开，给模型/人一个修复建议 */
export function suggestSplits(text: string): string[] {
  let parts = [text]
  for (const phrase of ['并且', '同时', '另外', '还要', '以及', '然后', '接着', '；', ';']) {
    parts = parts.flatMap((part) => part.split(phrase))
  }
  return parts.map((part) => part.trim()).filter((part) => part.length >= 4)
}
