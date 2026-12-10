// 判定缓存（9.1.0 第六次全量重写）。
//
// 目标只有一个：同样的任务、同样的模型、同样的规则版本，绝不重复花钱问模型。
//
// 历史病根（已经写进设计，不靠"下次注意"）：
//   1. 旧缓存只比 version、不看条目形状 → 一条脏数据能被当结论用满 24 小时。
//      现在每条读出来都逐字段校验，不合格**当场丢弃**并标记脏。
//   2. 缓存挡在零成本规则前面 → 规则升级后仍按旧结论走。
//      现在键里带 RULES_VERSION，规则一改（+1）旧结论自然失效。
//   3. 键里只有文本+模型 → 插件升级、提示词改了仍命中旧结论。
//      现在键里同时含文本、模型、CACHE_VERSION、RULES_VERSION。
//
// 缓存的定位是"可重算的加速层"：读写失败只返回 false，不抛异常、不影响主流程。
//
// 对外契约（与第五次一致）：CACHE_VERSION=11、RULES_VERSION=3、
// 默认文件 ~/.dsh/workplan/triage-cache-v10.json、TTL 24 小时、最多 500 条。
//
// 第六次的组织方式：把"形状校验"独立成一节（字段 → 子对象 → 整条，从下往上组合），
// 缓存类只保留"取/存/删/清/淘汰/落盘/读盘"七件事。校验顺序、丢弃时机、
// 键的计算口径、原子写与 fsync 全部未变。

import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { stableId } from '../core/ids.js'
import type { TriageResult } from '../core/types.js'
import type { IntentResult } from './intent.js'
import type { AskQuestion } from '../plan/ask.js'
import { isValidAskQuestion } from '../plan/ask.js'
import { normalizeTaskText } from './rules.js'

/** 一次"任务会诊"的结论：难易 + 意图 + 已经生成好的带选项问题 */
export interface CachedAssessment {
  triage: TriageResult
  intent: IntentResult
  questions: AskQuestion[]
}

export interface CacheEntry {
  key: string
  result: CachedAssessment
  createdAt: number
}

/** 缓存格式版本：结构一改就 +1，旧文件整体失效（不迁移，重算一次更便宜） */
export const CACHE_VERSION = 11
/** 规则/提示词版本：triage 规则或 ASSESS_INSTRUCTION 一改就 +1 */
export const RULES_VERSION = 3

/** 默认保留时长与条数上限：过期结论宁可重算，也不能拿旧口径继续执行 */
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000
const MAX_ENTRIES = 500
const DEFAULT_FILE_NAME = 'triage-cache-v10.json'

/* ── 一、形状校验（纯函数，全部只读） ─────────────────────────────── */

const TRIAGE_KINDS: ReadonlySet<string> = new Set(['simple', 'complex', 'unknown'])
const TRIAGE_SOURCES: ReadonlySet<string> = new Set(['explicit', 'rule', 'model', 'cache', 'fallback'])
const INTENT_KINDS: ReadonlySet<string> = new Set(['ask', 'meta', 'clear', 'ignore'])
const INTENT_SOURCES: ReadonlySet<string> = new Set(['model', 'fallback'])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isFilledString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

/** 枚举字段：必须是非空字符串且落在允许集合里 */
function isMemberOf(value: unknown, allowed: ReadonlySet<string>): boolean {
  return isFilledString(value) && allowed.has(value)
}

function isConfidence(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1
}

function isValidTriage(value: unknown): value is TriageResult {
  if (!isPlainObject(value)) return false
  if (!isMemberOf(value.kind, TRIAGE_KINDS)) return false
  if (!isConfidence(value.confidence)) return false
  if (!isFilledString(value.reason)) return false
  return isMemberOf(value.source, TRIAGE_SOURCES)
}

function isValidIntent(value: unknown): value is IntentResult {
  if (!isPlainObject(value)) return false
  if (!isMemberOf(value.kind, INTENT_KINDS)) return false
  if (!Array.isArray(value.questions)) return false
  if (!value.questions.every((item) => typeof item === 'string')) return false
  if (!isFilledString(value.reason)) return false
  return isMemberOf(value.source, INTENT_SOURCES)
}

/** 问题列表：最多 3 条，且每条都必须是"带 2-4 个选项"的合法问题 */
function isValidQuestions(value: unknown): value is AskQuestion[] {
  if (!Array.isArray(value)) return false
  if (value.length > 3) return false
  return value.every((item) => isValidAskQuestion(item))
}

/**
 * 整条形状校验：随便一个字段不合格就整条丢弃（宁可多调一次模型，也不用可疑结论）。
 */
function isValidAssessment(value: unknown): value is CachedAssessment {
  if (!isPlainObject(value)) return false
  if (!isValidTriage(value.triage)) return false
  if (!isValidIntent(value.intent)) return false
  return isValidQuestions(value.questions)
}

/** 读回来时深拷贝，避免调用方改到缓存里的对象 */
function cloneAssessment(result: CachedAssessment): CachedAssessment {
  return {
    triage: { ...result.triage },
    intent: { ...result.intent, questions: [...result.intent.questions] },
    questions: result.questions.map((item) => ({ ...item, options: [...item.options] })),
  }
}

/** 缓存键：归一文本 + 模型 + 规则版本 + 缓存结构版本（任何一项变了都不命中） */
function cacheKeyOf(text: string, modelKey: string): string {
  const model = String(modelKey ?? 'unknown').trim().toLowerCase() || 'unknown'
  return stableId(`${normalizeTaskText(text)}::${model}::c${CACHE_VERSION}::r${RULES_VERSION}`, 32)
}

/* ── 二、缓存本体 ──────────────────────────────────────────────────── */

export class TriageCache {
  private readonly entries = new Map<string, CacheEntry>()
  private readonly file: string | null
  private readonly now: () => number
  private readonly ttlMs: number
  /** 有未落盘的改动才值得写文件；没改过就不写，省 IO */
  private dirty = false

  constructor(options: { file?: string | null; now?: () => number; ttlMs?: number; autoload?: boolean } = {}) {
    this.now = options.now ?? Date.now
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS
    this.file =
      options.file === null ? null : (options.file ?? join(homedir(), '.dsh', 'workplan', DEFAULT_FILE_NAME))
    if (options.autoload !== false) this.load()
  }

  /** 对外暴露的键计算：命中判断、外部清理都要用同一套口径 */
  keyFor(text: string, modelKey: string): string {
    return cacheKeyOf(text, modelKey)
  }

  /** 取一条结论：过期或形状不对就地淘汰，来源如实改标 cache */
  get(key: string): CachedAssessment | null {
    const entry = this.entries.get(key)
    if (!entry) return null
    const expired = !Number.isFinite(entry.createdAt) || this.now() - entry.createdAt > this.ttlMs
    if (expired) {
      this.drop(key)
      return null
    }
    if (!isValidAssessment(entry.result)) {
      this.drop(key)
      return null
    }
    return { ...cloneAssessment(entry.result), triage: { ...entry.result.triage, source: 'cache' } }
  }

  /** 存一条结论：空键或形状不对直接拒绝（不写脏数据） */
  set(key: string, result: CachedAssessment): void {
    if (!key || !isValidAssessment(result)) return
    this.entries.set(key, { key, result: cloneAssessment(result), createdAt: this.now() })
    this.trim()
    this.dirty = true
  }

  delete(key: string): boolean {
    const existed = this.entries.delete(key)
    if (existed) this.dirty = true
    return existed
  }

  clear(): void {
    if (this.entries.size === 0) return
    this.entries.clear()
    this.dirty = true
  }

  get size(): number {
    return this.entries.size
  }

  /** 写缓存文件（原子写 + fsync）；失败返回 false，下次重算即可，不抛异常 */
  persist(): boolean {
    if (!this.file || !this.dirty) return false
    const target = this.file
    const temp = `${target}.tmp-${process.pid}`
    try {
      mkdirSync(dirname(target), { recursive: true })
      const body = `${JSON.stringify({
        version: CACHE_VERSION,
        rulesVersion: RULES_VERSION,
        savedAt: this.now(),
        entries: [...this.entries.values()],
      })}\n`
      const fd = openSync(temp, 'w', 0o600)
      try {
        writeSync(fd, body)
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      renameSync(temp, target)
      this.dirty = false
      return true
    } catch {
      // 缓存是可重算的加速层：写失败只影响速度，不影响正确性；顺手清掉半成品临时文件
      try {
        rmSync(temp, { force: true })
      } catch {
        // 临时文件删不掉也无害（下一次写入会覆盖同名临时文件）
      }
      return false
    }
  }

  /**
   * 读缓存文件：版本/规则版本不符或文件损坏 → 整份忽略或清空；
   * 单条形状不对/过期 → 只丢弃那一条。绝不因为一条脏数据启动失败。
   */
  load(): void {
    if (!this.file || !existsSync(this.file)) return
    const target = this.file
    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(target, 'utf8'))
    } catch {
      // 文件损坏（半截 JSON）：缓存整体丢弃，不影响插件启动
      this.entries.clear()
      return
    }
    if (!isPlainObject(raw)) {
      this.entries.clear()
      return
    }
    // 版本或规则版本不符：旧结论一律不认（不迁移，重算一次更便宜）
    if (Number(raw.version) !== CACHE_VERSION || Number(raw.rulesVersion) !== RULES_VERSION) return
    if (!Array.isArray(raw.entries)) return
    this.entries.clear()
    for (const item of raw.entries) {
      const entry = this.readEntry(item)
      if (entry) this.entries.set(entry.key, entry)
    }
    this.trim()
    this.dirty = false
  }

  /** 从文件里读一条：形状不对或已过期就返回 null（单条丢弃，不连坐整份缓存） */
  private readEntry(item: unknown): CacheEntry | null {
    if (!isPlainObject(item)) return null
    const key = item.key
    if (typeof key !== 'string' || !key) return null
    const createdAt = item.createdAt
    if (typeof createdAt !== 'number' || !Number.isFinite(createdAt)) return null
    if (this.now() - createdAt > this.ttlMs) return null
    if (!isValidAssessment(item.result)) return null
    return { key, result: cloneAssessment(item.result), createdAt }
  }

  /** 淘汰一条：被淘汰也算"内容变了"，需要落盘 */
  private drop(key: string): void {
    this.entries.delete(key)
    this.dirty = true
  }

  /** 只保留最新的 MAX_ENTRIES 条：缓存不能无限膨胀 */
  private trim(): void {
    if (this.entries.size <= MAX_ENTRIES) return
    const ordered = [...this.entries.values()].sort((left, right) => left.createdAt - right.createdAt)
    for (const entry of ordered.slice(0, this.entries.size - MAX_ENTRIES)) this.entries.delete(entry.key)
  }
}
