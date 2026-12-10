// 原子性检查（9.1.0 第六次全量重写）。
//
// 本文件只回答一件事：这个子任务是不是"拆到位"了？
// 拆到位 = 下面四条同时成立：
//   ① 目标单一（goal 非空，且不是"两件各自要动手、各自带产物"的事）；
//   ② 主产物唯一（deliverable 非空，且与只读设定不冲突）；
//   ③ 验收能逐条核验（acceptance 至少一条非空；条数/字数过多只提示）；
//   ④ 工作量单趟扛得住（workload 不能是 large）。
//
// 两条纪律沿用上一版（9.0.0 的病根）：
//   - error 只给真拆不动的问题。"同时/以及/分别/；"这类日常并列词只给 warn；
//     否则"统计同时在线人数"这种正常标题会被误杀，整份拆解跟着作废。
//   - 阈值一律用原始值判定。先截断再判长度，规则就永远触发不了。
//
// 第六次重写的组织方式：每个检查项各自是一个纯函数、自己产出一组 issue，
// 再由 checkAtomic 按**固定顺序**汇总。判定规则、提示文案、阈值与 issue 顺序
// 与上一版逐字一致——调用方（拆解自纠、任务书提醒、核验缺口）依赖的正是
// 这些可读文案与原顺序，任何顺序变化都会改变"第一个报出来的原因"。

import { failure } from '../core/errors.js'
import type { Failure } from '../core/errors.js'
import { fail, ok } from '../core/result.js'
import type { Result } from '../core/result.js'
import type { Subtask } from '../core/types.js'

export type AtomicityCode =
  | 'NO_GOAL'
  | 'NO_DELIVERABLE'
  | 'NO_ACCEPTANCE'
  | 'MULTI_OBJECTIVE'
  | 'WORKLOAD_LARGE'
  | 'TITLE_TOO_LONG'
  | 'READONLY_FILE_DELIVERABLE'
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

/** 标题硬上限：超过就必须重写（60 字以内的标题正常人都读得懂） */
export const TITLE_MAX = 60
/** 标题提示线：超过只是建议压短，不否决 */
export const TITLE_WARN = 40
/** 单次计划子任务上限：超过要求模型收敛，绝不静默截断 */
export const MAX_SUBTASKS = 8
/** 验收条数提示线 */
export const ACCEPTANCE_MAX = 5
/** 单条验收文字提示线 */
export const ACCEPTANCE_TEXT_MAX = 200

/**
 * 动作词表。唯一用途：数"有几个小句要分别动手"。
 * 不用它判断任务难易——难易是 triage 的事，两件事混在一起会互相污染。
 */
const ACTION_VERB =
  /(实现|修复|重构|开发|部署|编写|撰写|改写|修改|润色|校对|补全|补齐|完善|制作|生成|输出|导出|整理|汇总|梳理|提炼|分析|研究|评估|对比|诊断|审查|复盘|排查|优化|迁移|测试|设计|规划|拆解|搭建|统计|计算|核对|调研|收集|采集|画|绘制|读取|写入|检查|验证|获取|清洗|提取|提交|上传|删除|新增|更新|替换|合并|拆分|编译|运行|执行|跑|写|读|改|查|建|做)/

/** 并列词：出现只提示；只有两侧"各自都能动手、各自带产物"才升级成 error */
const CONJUNCTION = /(并且|同时|另外|还要|以及|分别|然后再|接着再|之后|顺便)/
/** 分句符：中文分号天然表示两件事的分界 */
const SEPARATOR = /[；;]|(?:并且|同时|另外|还要|以及|分别|然后再|接着再|之后|顺便)/
/** 硬分号：只有分号两侧都是"完整动作句"时才升级成 error */
const HARD_SEPARATOR = /[；;]/

/**
 * 能被当成"主产物"的名词。
 * 判定要"两侧都有产物"：光出现并列词不够——"分析并且给出结论"只有一侧有产物，
 * 它仍然是一件事（分析完给结论），不该拦。
 */
const DELIVERABLE_NOUN =
  /(报告|文档|表格|清单|代码|脚本|测试|用例|数据|图表|幻灯片|ppt|页面|接口|方案|计划|需求|功能|模块|文件|指标|结论|摘要|说明|手册|readme|html|csv|json|md|xlsx|记录|台账)/i

/** 交付物"像文件"：有扩展名，或者带目录分隔符 */
const FILE_DELIVERABLE = /(\.(ts|tsx|js|mjs|cjs|json|md|csv|xlsx|docx|pdf|html|py|png|jpg|jpeg|svg|txt|yml|yaml)\b|\/)/

/** 主产物是不是一个文件/目录路径（只读任务 + 文件产物 = 自相矛盾） */
export function isFileDeliverable(deliverable: string): boolean {
  return FILE_DELIVERABLE.test(String(deliverable ?? '').trim())
}

// ————————————————————— 文本切分与"两件事"判定 —————————————————————

/** 按并列词/分号切小句（切完去掉空段：连续分隔符不产生"空的一件"） */
function splitClauses(text: string): string[] {
  const clauses: string[] = []
  for (const segment of text.split(SEPARATOR)) {
    const clause = segment.trim()
    if (clause !== '') clauses.push(clause)
  }
  return clauses
}

/** 句子里是否出现并列词或分号（这是"可能是两件事"的第一道门） */
function hasConjunction(text: string): boolean {
  return CONJUNCTION.test(text) || HARD_SEPARATOR.test(text)
}

/**
 * 判定"一个子任务塞了两件要分别动手的事"，必要条件缺一不可：
 *   ① 句子里确实出现并列词或分号；
 *   ② 至少两个小句各自含动作词；
 *   ③ 两个小句各自带主产物名词（或分号两侧都是 ≥3 字的完整动作句）。
 * 于是"统计同时在线人数"（第二句"在线人数"没有动作词）不会被误判成两件事。
 */
function looksLikeTwoJobs(text: string): boolean {
  if (!hasConjunction(text)) return false
  const clauses = splitClauses(text)
  if (clauses.length < 2) return false
  if (clauses.filter((clause) => ACTION_VERB.test(clause)).length < 2) return false
  if (clauses.filter((clause) => DELIVERABLE_NOUN.test(clause)).length >= 2) return true
  // 没有产物名词时，只有"分号两侧都是完整动作句"才算真拆开（分号是人的明确分界）
  const halves = text
    .split(HARD_SEPARATOR)
    .map((half) => half.trim())
    .filter((half) => half !== '')
  return halves.length >= 2 && halves.every((half) => ACTION_VERB.test(half) && half.length >= 3)
}

// ————————————————————— 单个检查项（按 checkAtomic 的固定顺序排列） —————————————————————

function newIssue(code: AtomicityCode, severity: AtomicitySeverity, message: string): AtomicityIssue {
  return { code, severity, message }
}

/** 缺目标：子代理不知道该干什么 */
function goalIssues(goal: string): AtomicityIssue[] {
  if (goal !== '') return []
  return [newIssue('NO_GOAL', 'error', '缺少单一目标（goal 为空）')]
}

/** 缺主产物：做完了没有可交付的东西 */
function deliverableIssues(deliverable: string): AtomicityIssue[] {
  if (deliverable !== '') return []
  return [newIssue('NO_DELIVERABLE', 'error', '缺少主产物（deliverable 为空）')]
}

/** 缺验收：没法判断算不算做完；空白字符串等于没写 */
function acceptanceIssues(subtask: Subtask): AtomicityIssue[] {
  const filled = subtask.acceptance.filter((item) => item.text.trim().length > 0)
  if (subtask.acceptance.length > 0 && filled.length > 0) return []
  return [newIssue('NO_ACCEPTANCE', 'error', '缺少验收项（acceptance 为空）')]
}

/** 标题上限：按原始长度判，先截断再判等于没判 */
function titleIssues(title: string): AtomicityIssue[] {
  if (title.length > TITLE_MAX) {
    return [newIssue('TITLE_TOO_LONG', 'error', `标题超过 ${TITLE_MAX} 字（实际 ${title.length} 字），必须重写成一句话标题`)]
  }
  if (title.length > TITLE_WARN) {
    return [newIssue('TITLE_TOO_LONG', 'warn', `标题偏长（${title.length} 字），建议压到 ${TITLE_WARN} 字内`)]
  }
  return []
}

/** 工作量：large 表示单个子代理一趟干不完，必须继续拆 */
function workloadIssues(subtask: Subtask): AtomicityIssue[] {
  if (subtask.workload !== 'large') return []
  return [newIssue('WORKLOAD_LARGE', 'error', '工作量超出单个子代理一趟能做完的范围（workload=large），必须继续拆小')]
}

/** 多目标：只拦"两件要分别动手、各自带产物"的真问题；并列词只提示 */
function objectiveIssues(objectiveText: string): AtomicityIssue[] {
  if (looksLikeTwoJobs(objectiveText)) {
    return [newIssue('MULTI_OBJECTIVE', 'error', '一个子任务里塞了两件需要分别动手的事，必须拆成两个子任务')]
  }
  if (hasConjunction(objectiveText)) {
    return [newIssue('CONJUNCTION', 'warn', '出现并列词或分号；如果确实只有一件事，可以保留')]
  }
  return []
}

/** 只读却把文件当主产物：交卷时必然要么违规、要么假完成 */
function readOnlyConflictIssues(deliverable: string, readOnly: boolean): AtomicityIssue[] {
  if (!(readOnly && isFileDeliverable(deliverable))) return []
  return [newIssue('READONLY_FILE_DELIVERABLE', 'error', '主产物是文件，却把任务设成了只读（readOnly: true），两者只能留一个')]
}

/** 验收条数与文字长度：只提示，不否决 */
function acceptanceShapeIssues(subtask: Subtask): AtomicityIssue[] {
  const issues: AtomicityIssue[] = []
  if (subtask.acceptance.length > ACCEPTANCE_MAX) {
    issues.push(newIssue('TOO_MANY_ACCEPTANCE', 'warn', `验收项偏多（${subtask.acceptance.length} 条），建议并成 ${ACCEPTANCE_MAX} 条以内`))
  }
  for (const item of subtask.acceptance) {
    if (item.text.length > ACCEPTANCE_TEXT_MAX) {
      issues.push(newIssue('ACCEPTANCE_TOO_LONG', 'warn', `验收 ${item.id} 的文字偏长（${item.text.length} 字），建议压到 ${ACCEPTANCE_TEXT_MAX} 字内`))
    }
  }
  return issues
}

/** 依赖必须指向真实存在的子任务（传了全集才查） */
function dependencyIssues(dependsOn: readonly string[], ids: readonly string[]): AtomicityIssue[] {
  const known = new Set(ids)
  const issues: AtomicityIssue[] = []
  for (const dependency of dependsOn) {
    if (!known.has(dependency)) issues.push(newIssue('UNKNOWN_DEPENDENCY', 'error', `依赖了不存在的子任务 ${dependency}`))
  }
  return issues
}

// ————————————————————— 对外入口 —————————————————————

/**
 * 检查一个子任务是否原子。
 * @param subtask 待检查的子任务：标题/验收一律传原始值，调用方不许先截断
 * @param ids 合法依赖 id 集合；不传就不查依赖（构造中的草稿阶段没有全集）
 */
export function checkAtomic(subtask: Subtask, ids?: readonly string[]): AtomicityIssue[] {
  const title = subtask.title.trim()
  const goal = subtask.goal.trim()
  const deliverable = subtask.deliverable.trim()

  // 顺序固定：缺目标 → 缺产物 → 缺验收 → 标题 → 工作量 → 多目标 → 只读冲突 → 验收形状 → 依赖
  const issues: AtomicityIssue[] = [
    ...goalIssues(goal),
    ...deliverableIssues(deliverable),
    ...acceptanceIssues(subtask),
    ...titleIssues(title),
    ...workloadIssues(subtask),
    ...objectiveIssues(`${title} ${goal}`),
    ...readOnlyConflictIssues(deliverable, subtask.readOnly),
    ...acceptanceShapeIssues(subtask),
  ]
  if (ids !== undefined) issues.push(...dependencyIssues(subtask.dependsOn, ids))
  return issues
}

/** 原子性打分（0-100）：error 每项扣 20，warn 每项扣 5。只用于展示与排序，不参与拦截 */
export function atomicityScore(subtask: Subtask): number {
  const penalty = checkAtomic(subtask).reduce((sum, issue) => sum + (issue.severity === 'error' ? 20 : 5), 0)
  return Math.max(0, 100 - penalty)
}

/**
 * 给出"可以怎么拆"的建议（只提示，绝不自动改计划）。
 * 单句返回空数组，表示这句话没有可拆之处。
 */
export function suggestSplits(text: string): string[] {
  const parts = splitClauses(String(text ?? ''))
  if (parts.length < 2) return []
  return parts.map((part) => part.replace(/^[，,、。；;\s]+/, '').trim()).filter((part) => part.length > 0)
}

/**
 * 批量检查：error 汇总成失败（调用方据此让模型自纠一次），warn 作为备注返回。
 * warn 绝不阻断——否则"日常并列词"会把一份好计划判死。
 */
export function checkSubtasks(subtasks: readonly Subtask[]): Result<{ warnings: string[] }, Failure> {
  const ids = subtasks.map((subtask) => subtask.id)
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
    return fail(failure('DECOMPOSE_NOT_ATOMIC', errors.join('；'), { detail: { warnings, errors } }))
  }
  return ok({ warnings })
}
