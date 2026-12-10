// 判定缓存：同样的任务不重复花钱问模型。
// 键 = 规范化文本指纹 + 模型标识；TTL 默认 24 小时；上限 500 条，超出淘汰最旧。

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { stableId } from '../core/ids.js'
import type { TriageResult } from '../core/types.js'
import { normalizeTaskText } from './rules.js'

export interface CacheEntry {
  key: string
  result: TriageResult
  createdAt: number
}

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000
const MAX_ENTRIES = 500

export class TriageCache {
  private readonly entries = new Map<string, CacheEntry>()
  private readonly file: string | null
  private readonly now: () => number
  private readonly ttlMs: number
  private dirty = false

  constructor(options: { file?: string | null; now?: () => number; ttlMs?: number; autoload?: boolean } = {}) {
    this.now = options.now ?? Date.now
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS
    this.file = options.file === null ? null : options.file ?? join(homedir(), '.dsh', 'workplan', 'v9-triage.json')
    if (options.autoload !== false) this.load()
  }

  keyFor(text: string, modelKey: string): string {
    return `${stableId(`${normalizeTaskText(text)}::${modelKey.toLowerCase()}`, 32)}`
  }

  get(key: string): TriageResult | null {
    const entry = this.entries.get(key)
    if (!entry) return null
    if (this.now() - entry.createdAt > this.ttlMs) {
      this.entries.delete(key)
      this.dirty = true
      return null
    }
    return entry.result
  }

  set(key: string, result: TriageResult): void {
    this.entries.set(key, { key, result, createdAt: this.now() })
    if (this.entries.size > MAX_ENTRIES) {
      const oldest = [...this.entries.values()].sort((a, b) => a.createdAt - b.createdAt).slice(0, this.entries.size - MAX_ENTRIES)
      for (const entry of oldest) this.entries.delete(entry.key)
    }
    this.dirty = true
  }

  get size(): number {
    return this.entries.size
  }

  persist(): boolean {
    if (!this.file || !this.dirty) return false
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      const temp = `${this.file}.tmp-${process.pid}`
      writeFileSync(temp, `${JSON.stringify({ version: 9, savedAt: this.now(), entries: [...this.entries.values()] })}\n`, 'utf8')
      renameSync(temp, this.file)
      this.dirty = false
      return true
    } catch {
      return false
    }
  }

  load(): void {
    if (!this.file || !existsSync(this.file)) return
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8')) as { entries?: unknown }
      if (!Array.isArray(raw.entries)) return
      for (const item of raw.entries) {
        if (!item || typeof item !== 'object') continue
        const entry = item as CacheEntry
        if (!entry.key || !entry.result) continue
        if (this.now() - Number(entry.createdAt) > this.ttlMs) continue
        this.entries.set(entry.key, { key: entry.key, result: entry.result, createdAt: Number(entry.createdAt) })
      }
    } catch {
      this.entries.clear()
    }
  }
}
