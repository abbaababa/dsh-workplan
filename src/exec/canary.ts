// 开工前体检（兼容层源码重写；判定口径与对外契约不变）。
//
// 为什么要有这一层：子任务里常见的"注定失败"其实不用花钱问模型就能看出来——
//   1. 工作目录不存在、不是目录、或者不可写；
//   2. 任务书里写死的输入（看起来是路径，且不是 http 链接）在磁盘上根本不存在；
//   3. 产物要落到的目录（主产物所在目录，或主产物本身就是目录）不可写。
// 这些都属于"工具/环境"问题，调度器拿到 { ok:false, kind:'tool' } 就直接标 blocked，
// 一次模型调用都不花；确认环境恢复后同档重试即可。
//
// 本模块只做只读探测：不建目录、不写文件、不执行命令、不起子进程。
// 所有失败分支都给人能看懂的一句中文原因，不允许抛异常（preflight 永不 throw）。
//
// 重写版按"三道闸"组织：先查工作目录（所有相对路径的基准），再查写死的输入，
// 最后查产物目录（允许目录还没建，只要最近的已存在祖先可写）。

import { accessSync, constants, statSync } from 'node:fs'
import { dirname, isAbsolute, resolve } from 'node:path'
import type { Subtask } from '../core/types.js'
import { cleanPathRef } from '../plan/evidence.js'

/**
 * 体检结论：只有 ok=true 才允许派活。
 * kind 与 exec/remedy.ts 的失败分型口径保持一致：'tool' 表示环境/工具问题，
 * 'ambiguity' 预留给"任务书本身说不清"的场景（当前规则不会主动产出它）。
 */
export type PreflightResult = { ok: true } | { ok: false; kind: 'tool' | 'ambiguity'; reason: string }

/** 目录向上回溯的保险丝：路径再深也不会转满一圈 */
const MAX_ANCESTOR_HOPS = 64

/** 本地路径的判定：带协议头的 URL 一律当远程引用，不做本地存在性检查 */
const SCHEME_URL = /^[a-z][a-z0-9+.-]*:\/\//i

/** 通过体检的结论：每次新建普通对象，调用方怎么用都不会串味 */
function healthy(): PreflightResult {
  return { ok: true }
}

/** 体检不通过：统一用 tool（环境问题），原因必须是一句人话 */
function blocked(reason: string): PreflightResult {
  return { ok: false, kind: 'tool', reason }
}

/* ── 一、路径识别 ─────────────────────────────────────────────────── */

/** 看起来像"文件路径"而不是一句人话：带协议头的 URL 不算，单独的汉字/单词也不算 */
function looksLikeLocalPath(raw: string): boolean {
  const text = raw.trim()
  if (text.length === 0) return false
  if (SCHEME_URL.test(text)) return false
  return text.includes('/') || text.includes('\\')
}

/** 相对路径按工作目录解析；绝对路径原样使用 */
function absoluteOf(cwd: string, ref: string): string {
  return isAbsolute(ref) ? ref : resolve(cwd, ref)
}

/* ── 二、只读探测：读不到的异常统一当成"不存在/不可用" ───────────── */

/** 一条路径此刻在磁盘上的身份：目录 / 别的东西 / 根本读不到 */
type PathKind = 'directory' | 'other' | 'missing'

function kindOf(target: string): PathKind {
  try {
    return statSync(target).isDirectory() ? 'directory' : 'other'
  } catch {
    // 不存在、权限不足、路径非法：在体检口径里一律等于"这里没法开工"
    return 'missing'
  }
}

function exists(target: string): boolean {
  try {
    statSync(target)
    return true
  } catch {
    return false
  }
}

/** 可写判定用 W_OK：目录上就是"能在里面增删条目" */
function writable(target: string): boolean {
  try {
    accessSync(target, constants.W_OK)
    return true
  } catch {
    return false
  }
}

/**
 * 找"最近的、已经存在的目录"。
 * 产物可以写在一个还没建的目录里（子任务自己会建），所以只要最近的祖先目录可写就够了。
 */
function nearestExistingDirectory(start: string): string | null {
  let current = resolve(start)
  for (let hop = 0; hop < MAX_ANCESTOR_HOPS; hop += 1) {
    const kind = kindOf(current)
    if (kind === 'directory') return current
    // 祖先位置上是个文件：再往上找也没有意义（路径已经不可能变成目录）
    if (kind === 'other') return null
    const parent = dirname(current)
    if (parent === current) return null
    current = parent
  }
  return null
}

/** 主产物要落到的目录：本身已是目录就用它，否则用它的父目录；没有产物描述则返回 null */
function deliverableDirectory(subtask: Subtask, cwd: string): string | null {
  const ref = cleanPathRef(typeof subtask.deliverable === 'string' ? subtask.deliverable : '')
  if (ref.length === 0) return null
  const absolute = absoluteOf(cwd, ref)
  return kindOf(absolute) === 'directory' ? absolute : dirname(absolute)
}

/* ── 三、三道闸 ───────────────────────────────────────────────────── */

/** 第一闸：工作目录必须存在、是目录、可写（它是所有相对路径的基准） */
function checkWorkspace(cwd: string): PreflightResult | null {
  const workspace = typeof cwd === 'string' && cwd.trim().length > 0 ? resolve(cwd) : ''
  if (workspace.length === 0) return blocked('没有可用的工作目录（cwd 为空）')

  const kind = kindOf(workspace)
  if (kind === 'missing') return blocked(`工作目录不存在：${workspace}`)
  if (kind === 'other') return blocked(`工作目录不是目录：${workspace}`)
  if (!writable(workspace)) return blocked(`工作目录不可写：${workspace}`)
  return null
}

/** 第二闸：输入里"写死的本地路径"必须存在；描述性文字与 URL 不查（查了只会误杀） */
function checkInputs(subtask: Subtask, workspace: string): PreflightResult | null {
  const inputs = Array.isArray(subtask.inputs) ? subtask.inputs : []
  for (const input of inputs) {
    if (typeof input !== 'string' || !looksLikeLocalPath(input)) continue
    const ref = cleanPathRef(input)
    if (ref.length === 0) continue
    if (!exists(absoluteOf(workspace, ref))) return blocked(`任务书里的输入不存在：${ref}`)
  }
  return null
}

/** 第三闸：产物目录的"最近已存在祖先"必须可写，不强行要求目录已经建好 */
function checkDeliverableDirectory(subtask: Subtask, workspace: string): PreflightResult | null {
  const targetDir = deliverableDirectory(subtask, workspace)
  if (targetDir === null) return null

  const existing = nearestExistingDirectory(targetDir)
  if (existing === null) return blocked(`产物目录不存在：${targetDir}`)
  if (!writable(existing)) return blocked(`产物目录不可写：${existing}`)
  return null
}

/* ── 四、入口 ─────────────────────────────────────────────────────── */

/**
 * 派活前体检：cwd → 输入文件 → 产物目录，先命中先返回。
 * 顺序上的考虑：cwd 是所有相对路径的基准，它不对后面都不用查；
 * 输入文件缺失是最常见的"白跑一次模型"，所以排在产物目录之前。
 */
export function preflight(subtask: Subtask, cwd: string): PreflightResult {
  const workspaceFailure = checkWorkspace(cwd)
  if (workspaceFailure !== null) return workspaceFailure

  const workspace = resolve(cwd)
  const inputFailure = checkInputs(subtask, workspace)
  if (inputFailure !== null) return inputFailure

  const deliverableFailure = checkDeliverableDirectory(subtask, workspace)
  if (deliverableFailure !== null) return deliverableFailure

  return healthy()
}
