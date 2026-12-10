// 判定缓存（9.1.0 重写）：同样的任务不重复花钱问模型。
//
// 修复 9.0.0 的病根：
//   1. 缓存文件 version 固定 9 且 load 完全不校验版本/形状 → 旧结论、脏条目都会被当新结论用满 24h。
//   2. 缓存挡在零成本规则前面 → 规则升级后仍按旧结论走。
//      现在 key 里带规则版本，规则先跑，只有"模型结论"才入缓存。
//   3. 只按文本+模型做键，插件升级后仍然命中旧结论。现在键里含 VERSION。
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { stableId } from '../core/ids.js';
import { normalizeTaskText } from './rules.js';
export const CACHE_VERSION = 10;
/** 规则版本：规则一改就 +1，旧缓存自动失效（不用等 24h） */
export const RULES_VERSION = 2;
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 500;
const VALID_KINDS = new Set(['simple', 'complex', 'unknown']);
const VALID_SOURCES = new Set(['explicit', 'rule', 'model', 'cache', 'fallback']);
function isValidTriage(value) {
    if (!value || typeof value !== 'object')
        return false;
    const record = value;
    if (typeof record.kind !== 'string' || !VALID_KINDS.has(record.kind))
        return false;
    if (typeof record.confidence !== 'number' || !Number.isFinite(record.confidence))
        return false;
    if (record.confidence < 0 || record.confidence > 1)
        return false;
    if (typeof record.reason !== 'string' || record.reason.length === 0)
        return false;
    if (typeof record.source !== 'string' || !VALID_SOURCES.has(record.source))
        return false;
    return true;
}
function isValidAssessment(value) {
    if (!value || typeof value !== 'object')
        return false;
    const record = value;
    if (!isValidTriage(record.triage))
        return false;
    const intent = record.intent;
    if (!intent || typeof intent !== 'object')
        return false;
    const kind = intent.kind;
    if (kind !== 'ask' && kind !== 'meta' && kind !== 'clear' && kind !== 'ignore')
        return false;
    if (!Array.isArray(intent.questions))
        return false;
    return true;
}
export class TriageCache {
    entries = new Map();
    file;
    now;
    ttlMs;
    dirty = false;
    constructor(options = {}) {
        this.now = options.now ?? Date.now;
        this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
        this.file =
            options.file === null ? null : options.file ?? join(homedir(), '.dsh', 'workplan', 'triage-cache-v10.json');
        if (options.autoload !== false)
            this.load();
    }
    keyFor(text, modelKey) {
        return stableId(`${normalizeTaskText(text)}::${modelKey.toLowerCase()}::r${RULES_VERSION}`, 32);
    }
    get(key) {
        const entry = this.entries.get(key);
        if (!entry)
            return null;
        if (this.now() - entry.createdAt > this.ttlMs) {
            this.entries.delete(key);
            this.dirty = true;
            return null;
        }
        if (!isValidAssessment(entry.result)) {
            this.entries.delete(key);
            this.dirty = true;
            return null;
        }
        return { triage: { ...entry.result.triage, source: 'cache' }, intent: { ...entry.result.intent } };
    }
    set(key, result) {
        if (!isValidAssessment(result))
            return;
        this.entries.set(key, { key, result: { triage: { ...result.triage }, intent: { ...result.intent } }, createdAt: this.now() });
        if (this.entries.size > MAX_ENTRIES) {
            const oldest = [...this.entries.values()]
                .sort((a, b) => a.createdAt - b.createdAt)
                .slice(0, this.entries.size - MAX_ENTRIES);
            for (const entry of oldest)
                this.entries.delete(entry.key);
        }
        this.dirty = true;
    }
    get size() {
        return this.entries.size;
    }
    persist() {
        if (!this.file || !this.dirty)
            return false;
        try {
            mkdirSync(dirname(this.file), { recursive: true });
            const temp = `${this.file}.tmp-${process.pid}`;
            const body = JSON.stringify({ version: CACHE_VERSION, rulesVersion: RULES_VERSION, savedAt: this.now(), entries: [...this.entries.values()] });
            writeFileSync(temp, `${body}\n`, 'utf8');
            renameSync(temp, this.file);
            this.dirty = false;
            return true;
        }
        catch {
            // 缓存写失败不影响主流程：下次重新判定即可
            return false;
        }
    }
    load() {
        if (!this.file || !existsSync(this.file))
            return;
        try {
            const raw = JSON.parse(readFileSync(this.file, 'utf8'));
            if (Number(raw.version) !== CACHE_VERSION || Number(raw.rulesVersion) !== RULES_VERSION)
                return;
            if (!Array.isArray(raw.entries))
                return;
            for (const item of raw.entries) {
                if (!item || typeof item !== 'object')
                    continue;
                const entry = item;
                if (typeof entry.key !== 'string' || !entry.key)
                    continue;
                if (!isValidAssessment(entry.result))
                    continue;
                if (this.now() - Number(entry.createdAt) > this.ttlMs)
                    continue;
                this.entries.set(entry.key, { key: entry.key, result: { ...entry.result }, createdAt: Number(entry.createdAt) });
            }
        }
        catch {
            // 缓存文件损坏：直接丢弃，不影响插件启动
            this.entries.clear();
        }
    }
}
