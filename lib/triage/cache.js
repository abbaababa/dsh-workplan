// 判定缓存（9.1.0 第二次全量重写）。
//
// 目标：同样的任务、同样的模型、同样的规则版本，不重复花钱问模型。
//
// 修复的历史病根（必须写进设计，不能靠"下次注意"）：
//   1. 旧缓存只校验 version，不校验条目形状 → 一条脏数据能被当新结论用满 24 小时。
//      现在每条缓存读出来都要逐字段校验；不合格的条目**当场丢弃**并标记为脏。
//   2. 缓存挡在零成本规则前面 → 规则升级后仍按旧结论走。
//      现在键里带 RULES_VERSION，规则一改（+1）旧结论自然失效。
//   3. 键里只有文本 + 模型 → 插件升级、换了提示词仍命中旧结论。
//      现在键里同时含 CACHE_VERSION、RULES_VERSION 与模型标识。
//
// 缓存永远是"可重算的加速层"：读写失败只返回 false，不抛异常、不影响主流程。
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { stableId } from '../core/ids.js';
import { isValidAskQuestion } from '../plan/ask.js';
import { normalizeTaskText } from './rules.js';
/** 缓存格式版本：结构一改就 +1，旧文件整体失效（不迁移，重算一次更便宜） */
export const CACHE_VERSION = 11;
/** 规则/提示词版本：triage 规则或 ASSESS_INSTRUCTION 一改就 +1 */
export const RULES_VERSION = 3;
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 500;
const VALID_TRIAGE_KINDS = new Set(['simple', 'complex', 'unknown']);
const VALID_TRIAGE_SOURCES = new Set(['explicit', 'rule', 'model', 'cache', 'fallback']);
const VALID_INTENT_KINDS = new Set(['ask', 'meta', 'clear', 'ignore']);
const VALID_INTENT_SOURCES = new Set(['model', 'fallback']);
function isRecord(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
function isNonEmptyString(value) {
    return typeof value === 'string' && value.trim().length > 0;
}
function isValidTriage(value) {
    if (!isRecord(value))
        return false;
    if (!isNonEmptyString(value.kind) || !VALID_TRIAGE_KINDS.has(value.kind))
        return false;
    if (typeof value.confidence !== 'number' || !Number.isFinite(value.confidence))
        return false;
    if (value.confidence < 0 || value.confidence > 1)
        return false;
    if (!isNonEmptyString(value.reason))
        return false;
    if (!isNonEmptyString(value.source) || !VALID_TRIAGE_SOURCES.has(value.source))
        return false;
    return true;
}
function isValidIntent(value) {
    if (!isRecord(value))
        return false;
    if (!isNonEmptyString(value.kind) || !VALID_INTENT_KINDS.has(value.kind))
        return false;
    if (!Array.isArray(value.questions))
        return false;
    if (!value.questions.every((item) => typeof item === 'string'))
        return false;
    if (!isNonEmptyString(value.reason))
        return false;
    if (!isNonEmptyString(value.source) || !VALID_INTENT_SOURCES.has(value.source))
        return false;
    return true;
}
function isValidQuestions(value) {
    if (!Array.isArray(value))
        return false;
    if (value.length > 3)
        return false;
    return value.every((item) => isValidAskQuestion(item));
}
/**
 * 形状校验：随便一条不合格就整条丢弃（宁可多调一次模型，也不用可疑结论）。
 */
function isValidAssessment(value) {
    if (!isRecord(value))
        return false;
    if (!isValidTriage(value.triage))
        return false;
    if (!isValidIntent(value.intent))
        return false;
    return isValidQuestions(value.questions);
}
/** 读回来时深拷贝，避免调用方改缓存里的对象 */
function cloneAssessment(result) {
    return {
        triage: { ...result.triage },
        intent: { ...result.intent, questions: [...result.intent.questions] },
        questions: result.questions.map((item) => ({ ...item, options: [...item.options] })),
    };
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
            options.file === null
                ? null
                : (options.file ?? join(homedir(), '.dsh', 'workplan', 'triage-cache-v10.json'));
        if (options.autoload !== false)
            this.load();
    }
    /** 缓存键：归一文本 + 模型 + 规则版本 + 缓存结构版本（任何一项变了都不命中） */
    keyFor(text, modelKey) {
        const model = String(modelKey ?? 'unknown').trim().toLowerCase() || 'unknown';
        return stableId(`${normalizeTaskText(text)}::${model}::c${CACHE_VERSION}::r${RULES_VERSION}`, 32);
    }
    get(key) {
        const entry = this.entries.get(key);
        if (!entry)
            return null;
        if (!Number.isFinite(entry.createdAt) || this.now() - entry.createdAt > this.ttlMs) {
            this.entries.delete(key);
            this.dirty = true;
            return null;
        }
        if (!isValidAssessment(entry.result)) {
            this.entries.delete(key);
            this.dirty = true;
            return null;
        }
        const value = cloneAssessment(entry.result);
        // 来源标注必须诚实：结论来自缓存，就必须写 cache
        value.triage = { ...value.triage, source: 'cache' };
        return value;
    }
    set(key, result) {
        if (!key || !isValidAssessment(result))
            return;
        this.entries.set(key, { key, result: cloneAssessment(result), createdAt: this.now() });
        this.trim();
        this.dirty = true;
    }
    delete(key) {
        const existed = this.entries.delete(key);
        if (existed)
            this.dirty = true;
        return existed;
    }
    clear() {
        if (this.entries.size === 0)
            return;
        this.entries.clear();
        this.dirty = true;
    }
    get size() {
        return this.entries.size;
    }
    /** 写缓存文件（原子写 + fsync）；失败返回 false，下次重算即可，不抛异常 */
    persist() {
        if (!this.file || !this.dirty)
            return false;
        const temp = `${this.file}.tmp-${process.pid}`;
        try {
            mkdirSync(dirname(this.file), { recursive: true });
            const body = `${JSON.stringify({
                version: CACHE_VERSION,
                rulesVersion: RULES_VERSION,
                savedAt: this.now(),
                entries: [...this.entries.values()],
            })}\n`;
            const fd = openSync(temp, 'w', 0o600);
            try {
                writeSync(fd, body);
                fsyncSync(fd);
            }
            finally {
                closeSync(fd);
            }
            renameSync(temp, this.file);
            this.dirty = false;
            return true;
        }
        catch {
            // 缓存是可重算的加速层：写失败只影响速度，不影响正确性；顺手清掉半成品临时文件
            try {
                rmSync(temp, { force: true });
            }
            catch {
                // 临时文件删不掉也无害（下一次写入会覆盖同名临时文件）
            }
            return false;
        }
    }
    /**
     * 读缓存文件：版本/规则版本不符或文件损坏 → 整份忽略；
     * 单条形状不对/过期 → 只丢弃那一条。绝不因为一条脏数据启动失败。
     */
    load() {
        if (!this.file || !existsSync(this.file))
            return;
        let raw;
        try {
            raw = JSON.parse(readFileSync(this.file, 'utf8'));
        }
        catch {
            // 文件损坏（半截 JSON）：缓存整体丢弃，不影响插件启动
            this.entries.clear();
            return;
        }
        if (!isRecord(raw)) {
            this.entries.clear();
            return;
        }
        if (Number(raw.version) !== CACHE_VERSION || Number(raw.rulesVersion) !== RULES_VERSION)
            return;
        if (!Array.isArray(raw.entries))
            return;
        this.entries.clear();
        for (const item of raw.entries) {
            if (!isRecord(item))
                continue;
            const key = item.key;
            if (typeof key !== 'string' || !key)
                continue;
            const createdAt = item.createdAt;
            if (typeof createdAt !== 'number' || !Number.isFinite(createdAt))
                continue;
            if (this.now() - createdAt > this.ttlMs)
                continue;
            const result = item.result;
            if (!isValidAssessment(result))
                continue;
            this.entries.set(key, { key, result: cloneAssessment(result), createdAt });
        }
        this.trim();
        this.dirty = false;
    }
    /** 只保留最新的 MAX_ENTRIES 条：缓存不能无限膨胀 */
    trim() {
        if (this.entries.size <= MAX_ENTRIES)
            return;
        const ordered = [...this.entries.values()].sort((a, b) => a.createdAt - b.createdAt);
        for (const entry of ordered.slice(0, this.entries.size - MAX_ENTRIES))
            this.entries.delete(entry.key);
    }
}
