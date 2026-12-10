// 原子性检查（9.1.0 第二次全量重写）。
//
// 这个模块只回答一个问题：这个子任务"拆到位"了吗？
// 拆到位 = 有一个单一目标、一个唯一主产物、一组能逐条核验的验收项、工作量单个子代理扛得住。
//
// 9.0.0 的两个病根，这里从设计上根除：
//   1) 把"同时/以及/分别/；"这类日常词一律当成"一个任务塞了两件事"，
//      连"统计同时在线人数"都判违规；而且任一条问题就让整份模型拆解作废。
//      → 现在 error 只留给真拆不动的问题；并列词单独给 warn，只提示不否决。
//   2) 先把标题截到 40 字再判"超 40 字"，规则永远不触发（假检查）。
//      → 现在阈值一律用**原始值**判定，调用方也不许先截断再交进来。
//
// 判定口径（error 才拦截，warn 只写备注）：
//   error：缺目标、缺主产物、缺验收、一个子任务塞了两件要分别动手且各自带产物的事、
//          标题超过硬上限、工作量 large、依赖指向不存在的子任务、只读任务却把文件当主产物。
//   warn ：出现并列词但只有一个动作、验收条数偏多、验收文字偏长、标题偏长。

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

/** 标题硬上限：超过就必须重写（44 字以内的标题正常人都读得懂） */
export const TITLE_MAX = 60
/** 标题提示线：超过只是建议压短 */
export const TITLE_WARN = 40
/** 单次计划允许多少个子任务；超过要求模型收敛，绝不静默截断 */
export const MAX_SUBTASKS = 8
/** 验收项条数的提示线 */
export const ACCEPTANCE_MAX = 5
/** 单条验收文字的提示线 */
export const ACCEPTANCE_TEXT_MAX = 200

/**
 * 动作词表。用途只有一个：数"要不要分别动手"，
 * 绝不用它判断任务难易（难易是 triage 的事）。
 */
const ACTION_VERB =
  /(实现|修复|重构|开发|部署|编写|撰写|改写|修改|润色|校对|补全|补齐|完善|制作|生成|输出|导出|整理|汇总|梳理|提炼|分析|研究|评估|对比|诊断|审查|复盘|排查|优化|迁移|测试|设计|规划|拆解|搭建|统计|计算|核对|调研|收集|采集|画|绘制|读取|写入|检查|验证|获取|清洗|提取|提交|上传|删除|新增|更新|替换|合并|拆分|迁移|编译|运行|执行|跑|写|读|改|查|建|做)/

/** 并列词：出现只提示；只有在"两侧都能各自动手"时才升级成 error */
const CONJUNCTION = /(并且|同时|另外|还要|以及|分别|然后再|接着再|之后|顺便)/
/** 分句符：中文分号天然表示两件事的分界 */
const SEPARATOR = /[；;]|(?:并且|同时|另外|还要|以及|分别|然后再|接着再|之后|顺便)/

/**
 * 能被当成"主产物"的名词。
 * 并列两侧各自都有产物，才算真的两件事；"分析并且给出结论"只有一侧有产物，
 * 说明它仍然是一件事（分析完给结论），不该拦。
 */
const DELIVERABLE_NOUN =
  /(报告|文档|表格|清单|代码|脚本|测试|用例|数据|图表|幻灯片|ppt|页面|接口|方案|计划|需求|功能|模块|文件|指标|结论|摘要|说明|手册|readme|html|csv|json|md|xlsx|记录|台账)/i

/** 交付物"像文件"：有扩展名或带目录分隔符 */
const FILE_DELIVERABLE = /(\.(ts|tsx|js|mjs|cjs|json|md|csv|xlsx|docx|pdf|html|py|png|jpg|jpeg|svg|txt|yml|yaml)\b|\/)/

/** 按并列词/分号把一句话切成若干小句 */
function segments(text: string): string[] {
  return text
    .split(SEPARATOR)
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
}

/**
 * 是否真的"一个子任务塞了两件要分别动手的事"。
 * 必要条件（缺一不可）：
 *   ① 句子里确实出现并列词或分号；
 *   ② 至少两个小句各自含动作词；
 *   ③ 两个小句各自带主产物名词（或分号两侧都是 ≥3 字的完整动作句）。
 * 因此"统计同时在线人数"（第二小句"在线人数"没有动作）不会被误判。
 */
function countsAsTwoObjectives(text: string): boolean {
  if (!CONJUNCTION.test(text) && !/[；;]/.test(text)) return false
  const parts = segments(text)
  if (parts.length < 2) return false
  const actionable = parts.filter((part) => ACTION_VERB.test(part))
  if (actionable.length < 2) return false
  const withProduct = parts.filter((part) => DELIVERABLE_NOUN.test(part))
  if (withProduct.length >= 2) return true
  const clauses = text
    .split(/[；;]/)
    .map((clause) => clause.trim())
    .filter((clause) => clause.length > 0)
  return clauses.length >= 2 && clauses.every((clause) => ACTION_VERB.test(clause) && clause.length >= 3)
}

/** 主产物是不是一个文件/目录路径 */
export function isFileDeliverable(deliverable: string): boolean {
  return FILE_DELIVERABLE.test(String(deliverable ?? '').trim())
}

/**
 * 检查一个子任务是否原子。
 * @param subtask 待检查的子任务（标题/验收用原始值，不要提前截断）
 * @param ids 合法依赖 id 集合；不传则不查依赖
 */
export function checkAtomic(subtask: Subtask, ids?: readonly string[]): AtomicityIssue[] {
  const issues: AtomicityIssue[] = []
  const title = subtask.title.trim()
  const goal = subtask.goal.trim()
  const deliverable = subtask.deliverable.trim()
  const acceptance = subtask.acceptance.filter((item) => item.text.trim().length > 0)

  // ① 缺目标：子代理不知道该干什么
  if (!goal) issues.push({ code: 'NO_GOAL', severity: 'error', message: '缺少单一目标（goal 为空）' })

  // ② 缺主产物：做完没有可交付的东西
  if (!deliverable) issues.push({ code: 'NO_DELIVERABLE', severity: 'error', message: '缺少主产物（deliverable 为空）' })

  // ③ 缺验收：无法判断算不算做完
  if (subtask.acceptance.length === 0 || acceptance.length === 0) {
    issues.push({ code: 'NO_ACCEPTANCE', severity: 'error', message: '缺少验收项（acceptance 为空）' })
  }

  // ④ 标题：按原始长度判定，先截断再判等于没判
  if (title.length > TITLE_MAX) {
    issues.push({
      code: 'TITLE_TOO_LONG',
      severity: 'error',
      message: `标题超过 ${TITLE_MAX} 字（实际 ${title.length} 字），必须重写成一句话标题`,
    })
  } else if (title.length > TITLE_WARN) {
    issues.push({
      code: 'TITLE_TOO_LONG',
      severity: 'warn',
      message: `标题偏长（${title.length} 字），建议压到 ${TITLE_WARN} 字内`,
    })
  }

  // ⑤ 工作量：large 表示单个子代理一趟干不完，必须继续拆
  if (subtask.workload === 'large') {
    issues.push({
      code: 'WORKLOAD_LARGE',
      severity: 'error',
      message: '工作量超出单个子代理一趟能做完的范围（workload=large），必须继续拆小',
    })
  }

  // ⑥ 多目标：只拦"两件要分别动手、各自带产物"的真问题
  const objectiveText = `${title} ${goal}`
  if (countsAsTwoObjectives(objectiveText)) {
    issues.push({
      code: 'MULTI_OBJECTIVE',
      severity: 'error',
      message: '一个子任务里塞了两件需要分别动手的事，必须拆成两个子任务',
    })
  } else if (CONJUNCTION.test(objectiveText) || /[；;]/.test(objectiveText)) {
    issues.push({
      code: 'CONJUNCTION',
      severity: 'warn',
      message: '出现并列词或分号；如果确实只有一件事，可以保留',
    })
  }

  // ⑦ 只读任务却把文件当主产物：自相矛盾，交卷时必然要么违规要么假完成
  if (isFileDeliverable(deliverable) && subtask.readOnly) {
    issues.push({
      code: 'READONLY_FILE_DELIVERABLE',
      severity: 'error',
      message: '主产物是文件，却把任务设成了只读（readOnly: true），两者只能留一个',
    })
  }

  // ⑧ 验收条数与文字长度：只提示，不否决
  if (subtask.acceptance.length > ACCEPTANCE_MAX) {
    issues.push({
      code: 'TOO_MANY_ACCEPTANCE',
      severity: 'warn',
      message: `验收项偏多（${subtask.acceptance.length} 条），建议并成 ${ACCEPTANCE_MAX} 条以内`,
    })
  }
  for (const item of subtask.acceptance) {
    if (item.text.length > ACCEPTANCE_TEXT_MAX) {
      issues.push({
        code: 'ACCEPTANCE_TOO_LONG',
        severity: 'warn',
        message: `验收 ${item.id} 的文字偏长（${item.text.length} 字），建议压到 ${ACCEPTANCE_TEXT_MAX} 字内`,
      })
    }
  }

  // ⑨ 依赖必须指向真实存在的子任务（传了 ids 才查）
  if (ids) {
    const known = new Set(ids)
    for (const dependency of subtask.dependsOn) {
      if (!known.has(dependency)) {
        issues.push({
          code: 'UNKNOWN_DEPENDENCY',
          severity: 'error',
          message: `依赖了不存在的子任务 ${dependency}`,
        })
      }
    }
  }

  return issues
}

/** 原子性打分（0-100）：error 每项扣 20，warn 每项扣 5；仅用于展示与排序，不参与拦截 */
export function atomicityScore(subtask: Subtask): number {
  let score = 100
  for (const issue of checkAtomic(subtask)) score -= issue.severity === 'error' ? 20 : 5
  return Math.max(0, score)
}

/**
 * 给出"可以怎么拆"的建议（只提示，绝不自动改计划）。
 * 单句返回空数组，表示这句话没有可拆之处。
 */
export function suggestSplits(text: string): string[] {
  const parts = segments(String(text ?? ''))
  if (parts.length < 2) return []
  return parts.map((part) => part.replace(/^[，,、。；;\s]+/, '').trim()).filter((part) => part.length > 0)
}

/**
 * 批量检查：error 汇总成失败（调用方据此让模型自纠），warn 作为备注返回。
 * 注意：warn 绝不阻断，避免把"日常并列词"当成拆解失败。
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
    return fail(
      failure('DECOMPOSE_NOT_ATOMIC', errors.join('；'), {
        detail: { warnings, errors },
      }),
    )
  }
  return ok({ warnings })
}
