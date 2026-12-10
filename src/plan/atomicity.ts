// 原子性检查（9.1.0 第四次全量重写）。
//
// 只回答一个问题：这个子任务是不是"拆到位"了？
// 拆到位的定义（四条，缺一条就该退回重拆）：
//   ① 一个单一目标（goal 非空，且不是"两件要分别动手、各自带产物"的事）；
//   ② 一个唯一主产物（deliverable 非空，且与 readOnly 不矛盾）；
//   ③ 一组能逐条核验的验收项（acceptance 非空，条数过多只提示）；
//   ④ 工作量单个子代理一趟扛得住（workload 不许是 large）。
//
// 两条硬纪律（9.0.0 的病根，这里从设计上掐死）：
//   - error 只留给真拆不动的问题；"同时/以及/分别/；"这类日常词单独给 warn，只提示不否决。
//     否则"统计同时在线人数"这种正常标题会被误杀，整份模型拆解跟着作废。
//   - 阈值一律用**原始值**判定。先把标题截到 40 字再判"超 40 字"，规则永远不会触发。
//
// 第四次重写只动了组织方式：判定逻辑、消息文案、阈值、issue 顺序全部与上一版一致，
// 因为调用方（拆解的那次自纠、任务书提醒、核验缺口）依赖的就是这些可读文案与原顺序。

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

/** 按并列词/分号切小句（切完去掉空段：连续分隔符不产生"空的一件"） */
function splitClauses(text: string): string[] {
  const clauses: string[] = []
  for (const part of text.split(SEPARATOR)) {
    const value = part.trim()
    if (value) clauses.push(value)
  }
  return clauses
}

/**
 * 判定"一个子任务塞了两件要分别动手的事"，必要条件缺一不可：
 *   ① 句子里确实出现并列词或分号；
 *   ② 至少两个小句各自含动作词；
 *   ③ 两个小句各自带主产物名词（或分号两侧都是 ≥3 字的完整动作句）。
 * 于是"统计同时在线人数"（第二句"在线人数"没有动作词）不会被误判成两件事。
 */
function looksLikeTwoJobs(text: string): boolean {
  if (!CONJUNCTION.test(text) && !/[；;]/.test(text)) return false
  const parts = splitClauses(text)
  if (parts.length < 2) return false
  if (parts.filter((part) => ACTION_VERB.test(part)).length < 2) return false
  if (parts.filter((part) => DELIVERABLE_NOUN.test(part)).length >= 2) return true
  // 没有产物名词时，只有"分号两侧都是完整动作句"才算真拆开（分号是人的明确分界）
  const halves = text
    .split(/[；;]/)
    .map((half) => half.trim())
    .filter((half) => half.length > 0)
  return halves.length >= 2 && halves.every((half) => ACTION_VERB.test(half) && half.length >= 3)
}

/** 缺目标：子代理不知道该干什么 */
function checkGoal(goal: string, add: (code: AtomicityCode, severity: AtomicitySeverity, message: string) => void): void {
  if (!goal) add('NO_GOAL', 'error', '缺少单一目标（goal 为空）')
}

/** 缺主产物：做完了没有可交付的东西 */
function checkDeliverable(deliverable: string, add: (code: AtomicityCode, severity: AtomicitySeverity, message: string) => void): void {
  if (!deliverable) add('NO_DELIVERABLE', 'error', '缺少主产物（deliverable 为空）')
}

/** 缺验收：没法判断算不算做完；空白字符串等于没写 */
function checkAcceptance(
  subtask: Subtask,
  add: (code: AtomicityCode, severity: AtomicitySeverity, message: string) => void,
): void {
  const filled = subtask.acceptance.filter((item) => item.text.trim().length > 0)
  if (subtask.acceptance.length === 0 || filled.length === 0) {
    add('NO_ACCEPTANCE', 'error', '缺少验收项（acceptance 为空）')
  }
}

/** 标题上限：按原始长度判，先截断再判等于没判 */
function checkTitle(title: string, add: (code: AtomicityCode, severity: AtomicitySeverity, message: string) => void): void {
  if (title.length > TITLE_MAX) {
    add('TITLE_TOO_LONG', 'error', `标题超过 ${TITLE_MAX} 字（实际 ${title.length} 字），必须重写成一句话标题`)
    return
  }
  if (title.length > TITLE_WARN) {
    add('TITLE_TOO_LONG', 'warn', `标题偏长（${title.length} 字），建议压到 ${TITLE_WARN} 字内`)
  }
}

/** 工作量：large 表示单个子代理一趟干不完，必须继续拆 */
function checkWorkload(subtask: Subtask, add: (code: AtomicityCode, severity: AtomicitySeverity, message: string) => void): void {
  if (subtask.workload === 'large') {
    add('WORKLOAD_LARGE', 'error', '工作量超出单个子代理一趟能做完的范围（workload=large），必须继续拆小')
  }
}

/** 多目标：只拦"两件要分别动手、各自带产物"的真问题；并列词只提示 */
function checkObjectives(
  objectiveText: string,
  add: (code: AtomicityCode, severity: AtomicitySeverity, message: string) => void,
): void {
  if (looksLikeTwoJobs(objectiveText)) {
    add('MULTI_OBJECTIVE', 'error', '一个子任务里塞了两件需要分别动手的事，必须拆成两个子任务')
    return
  }
  if (CONJUNCTION.test(objectiveText) || /[；;]/.test(objectiveText)) {
    add('CONJUNCTION', 'warn', '出现并列词或分号；如果确实只有一件事，可以保留')
  }
}

/** 只读却把文件当主产物：交卷时必然要么违规、要么假完成 */
function checkReadOnlyConflict(
  deliverable: string,
  readOnly: boolean,
  add: (code: AtomicityCode, severity: AtomicitySeverity, message: string) => void,
): void {
  if (isFileDeliverable(deliverable) && readOnly) {
    add('READONLY_FILE_DELIVERABLE', 'error', '主产物是文件，却把任务设成了只读（readOnly: true），两者只能留一个')
  }
}

/** 验收条数与文字长度：只提示，不否决 */
function checkAcceptanceShape(
  subtask: Subtask,
  add: (code: AtomicityCode, severity: AtomicitySeverity, message: string) => void,
): void {
  if (subtask.acceptance.length > ACCEPTANCE_MAX) {
    add('TOO_MANY_ACCEPTANCE', 'warn', `验收项偏多（${subtask.acceptance.length} 条），建议并成 ${ACCEPTANCE_MAX} 条以内`)
  }
  for (const item of subtask.acceptance) {
    if (item.text.length > ACCEPTANCE_TEXT_MAX) {
      add('ACCEPTANCE_TOO_LONG', 'warn', `验收 ${item.id} 的文字偏长（${item.text.length} 字），建议压到 ${ACCEPTANCE_TEXT_MAX} 字内`)
    }
  }
}

/** 依赖必须指向真实存在的子任务（传了全集才查） */
function checkDependencies(
  dependsOn: readonly string[],
  ids: readonly string[],
  add: (code: AtomicityCode, severity: AtomicitySeverity, message: string) => void,
): void {
  const known = new Set(ids)
  for (const dependency of dependsOn) {
    if (!known.has(dependency)) add('UNKNOWN_DEPENDENCY', 'error', `依赖了不存在的子任务 ${dependency}`)
  }
}

/**
 * 检查一个子任务是否原子。
 * @param subtask 待检查的子任务：标题/验收一律传原始值，调用方不许先截断
 * @param ids 合法依赖 id 集合；不传就不查依赖（构造中的草稿阶段没有全集）
 */
export function checkAtomic(subtask: Subtask, ids?: readonly string[]): AtomicityIssue[] {
  const issues: AtomicityIssue[] = []
  const add = (code: AtomicityCode, severity: AtomicitySeverity, message: string): void => {
    issues.push({ code, severity, message })
  }

  const title = subtask.title.trim()
  const goal = subtask.goal.trim()
  const deliverable = subtask.deliverable.trim()

  checkGoal(goal, add)
  checkDeliverable(deliverable, add)
  checkAcceptance(subtask, add)
  checkTitle(title, add)
  checkWorkload(subtask, add)
  checkObjectives(`${title} ${goal}`, add)
  checkReadOnlyConflict(deliverable, subtask.readOnly, add)
  checkAcceptanceShape(subtask, add)
  if (ids !== undefined) checkDependencies(subtask.dependsOn, ids, add)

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
