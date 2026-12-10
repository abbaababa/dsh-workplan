// 开工前体检（9.1.0 第六次全量重写新增；docs/rewrite6-contract.md §3）。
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

/** 通过体检的结论：每次新建一个普通对象，调用方怎么用都不会串味 */
function passed(): PreflightResult {
  return { ok: true }
}

/** 目录向上回溯的保险丝：路径再深也不会转满一圈 */
const MAX_ANCESTOR_HOPS = 64

// ——————————————————————— 路径识别 ———————————————————————

/** 看起来像"文件路径"而不是一句人话：带协议头的 URL 不算，单独的汉字/单词也不算 */
function looksLikePath(raw: string): boolean {
  const text = raw.trim()
  if (text.length === 0) return false
  // http(s)、file 等带协议的一律按"远程/特殊引用"处理，不做本地存在性检查
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return false
  return text.includes('/') || text.includes('\\')
}

function toAbsolute(cwd: string, ref: string): string {
  return isAbsolute(ref) ? ref : resolve(cwd, ref)
}

// ——————————————————————— 只读探测 ———————————————————————

/** 三次探测都只看"这一条路径是什么"，读不到的异常统一当成"不存在/不可用" */
type DirProbe = 'directory' | 'other' | 'missing'

function probeDirectory(target: string): DirProbe {
  try {
    return statSync(target).isDirectory() ? 'directory' : 'other'
  } catch {
    // 不存在、权限不足、路径非法：在体检口径里一律等于"这里没法开工"
    return 'missing'
  }
}

function pathExists(target: string): boolean {
  try {
    statSync(target)
    return true
  } catch {
    return false
  }
}

/** 可写判定用 W_OK：目录上就是"能在里面增删条目" */
function isWritable(target: string): boolean {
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
    const probe = probeDirectory(current)
    if (probe === 'directory') return current
    if (probe === 'other') return null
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
  const absolute = toAbsolute(cwd, ref)
  if (probeDirectory(absolute) === 'directory') return absolute
  return dirname(absolute)
}

// ——————————————————————— 入口 ———————————————————————

/**
 * 派活前体检：cwd → 输入文件 → 产物目录，先命中先返回。
 * 顺序上的考虑：cwd 是所有相对路径的基准，它不对后面都不用查；
 * 输入文件缺失是最常见的"白跑一次模型"，所以排在产物目录之前。
 */
export function preflight(subtask: Subtask, cwd: string): PreflightResult {
  const workspace = typeof cwd === 'string' && cwd.trim().length > 0 ? resolve(cwd) : ''
  if (workspace.length === 0) {
    return { ok: false, kind: 'tool', reason: '没有可用的工作目录（cwd 为空）' }
  }

  const workspaceProbe = probeDirectory(workspace)
  if (workspaceProbe === 'missing') {
    return { ok: false, kind: 'tool', reason: `工作目录不存在：${workspace}` }
  }
  if (workspaceProbe === 'other') {
    return { ok: false, kind: 'tool', reason: `工作目录不是目录：${workspace}` }
  }
  if (!isWritable(workspace)) {
    return { ok: false, kind: 'tool', reason: `工作目录不可写：${workspace}` }
  }

  // 输入：只查"写死的本地路径"；描述性文字和 URL 不查（查了只会误杀）
  const inputs = Array.isArray(subtask.inputs) ? subtask.inputs : []
  for (const input of inputs) {
    if (typeof input !== 'string' || !looksLikePath(input)) continue
    const ref = cleanPathRef(input)
    if (ref.length === 0) continue
    if (!pathExists(toAbsolute(workspace, ref))) {
      return { ok: false, kind: 'tool', reason: `任务书里的输入不存在：${ref}` }
    }
  }

  // 产物目录：只要"最近的已存在祖先"可写就放行，不强行要求目录已经建好
  const targetDir = deliverableDirectory(subtask, workspace)
  if (targetDir !== null) {
    const existing = nearestExistingDirectory(targetDir)
    if (existing === null) {
      return { ok: false, kind: 'tool', reason: `产物目录不存在：${targetDir}` }
    }
    if (!isWritable(existing)) {
      return { ok: false, kind: 'tool', reason: `产物目录不可写：${existing}` }
    }
  }

  return passed()
}
