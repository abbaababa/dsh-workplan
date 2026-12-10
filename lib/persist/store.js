// 计划存储（9.1.0 重写）：原子写、可对账索引、会话级状态、v9 只读兼容。
//
// 目录约定（dir = v10 根目录，默认 ~/.dsh/workplan/v10）：
//   <dir>/plans/<planId>.json / <planId>.events.jsonl / index.json
//   <dir>/session-state.json
//   <dir>/../v9/plans/index.json（9.0.0 旧索引，只读展示，legacy: true）
//
// 现场病根与修法：
//   1. 写文件 tmp → fsync 文件 → rename → 尽力 fsync 目录；任一步失败返回 STORE_IO，不静默成功。
//   2. 索引不再长期缓存后整体覆盖：每次更新前重新读盘，行内容以计划文件为准；写失败重试一次，仍失败明确报错。
//   3. list() 每次对账 state/updatedAt/done/total/task/sessionId，修正后写回索引。
//   4. remove() 先删文件再按磁盘重建行集合，绝不会在缓存为空时把索引写成空数组。
//   5. 会话级状态（处理过的消息 / 当前计划）持久化，重启不丢。
//   6. 事件日志失败不抛，但写日志 + 进内存错误列表，不静默丢。
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeSync, } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { failure } from '../core/errors.js';
import { fail, ok } from '../core/result.js';
import { SCHEMA_VERSION } from '../core/types.js';
import { shortenPaths } from '../plan/decompose.js';
import { planFromFile, planProgress, planToFile } from '../plan/plan.js';
const PLAN_ID = /^[a-z0-9][a-z0-9-]{3,64}$/i;
const PLANS_DIR = 'plans';
const INDEX_FILE = 'index.json';
const SESSION_STATE_FILE = 'session-state.json';
const INDEX_VERSION = 10;
const TASK_LIMIT = 80;
const MAX_ERRORS = 200;
/** 计划状态集合（与 core/types.ts 的 PlanState 一一对应，用于校验读回的数据） */
const PLAN_STATES = new Set([
    'draft',
    'awaiting-confirm',
    'ready',
    'running',
    'paused',
    'blocked',
    'done',
    'cancelled',
]);
/** "还活着"的计划：能继续推进或者需要用户处理；done/cancelled 不再算当前计划 */
const LIVE_STATES = new Set(['draft', 'awaiting-confirm', 'ready', 'running', 'paused', 'blocked']);
function messageOf(error) {
    if (error instanceof Error)
        return error.message;
    return typeof error === 'string' ? error : String(error);
}
function isMissingFile(error) {
    return typeof error === 'object' && error !== null && error.code === 'ENOENT';
}
function isSafeId(planId) {
    return PLAN_ID.test(planId);
}
function isPlanState(value) {
    return typeof value === 'string' && PLAN_STATES.has(value);
}
function toCount(value) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0)
        return null;
    return Math.floor(value);
}
function toTimestamp(value) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0)
        return null;
    return Math.floor(value);
}
/** 展示用任务摘要：压掉长路径、去掉被截断的半个路径与结尾标点 */
function displayTask(text) {
    return shortenPaths(text)
        .replace(/\/[\w.@+-]*$/, '')
        .replace(/[：:、，,\s]+$/, '')
        .trim()
        .slice(0, TASK_LIMIT);
}
/** 新的在前；同一时间戳按 id 排，保证写出的文件稳定（便于比对与测试） */
function sortRows(rows) {
    return rows.sort((a, b) => b.updatedAt - a.updatedAt || a.planId.localeCompare(b.planId));
}
function sameRow(a, b) {
    return (a.planId === b.planId &&
        a.sessionId === b.sessionId &&
        a.task === b.task &&
        a.state === b.state &&
        a.done === b.done &&
        a.total === b.total &&
        a.updatedAt === b.updatedAt);
}
/**
 * 索引行严格校验。9.0.0 的 readIndex 只校验 planId，state/done/total 全信任磁盘，索引一脏就永远脏。
 * 这里任何字段不合法都判该行无效，由调用方整体重建索引。
 */
function toIndexRow(value) {
    if (!value || typeof value !== 'object')
        return null;
    const record = value;
    if (typeof record.planId !== 'string' || !isSafeId(record.planId))
        return null;
    if (!isPlanState(record.state))
        return null;
    const done = toCount(record.done);
    const total = toCount(record.total);
    const updatedAt = toTimestamp(record.updatedAt);
    if (done === null || total === null || updatedAt === null || done > total)
        return null;
    const sessionRaw = record.sessionId;
    let sessionId;
    if (sessionRaw === null || sessionRaw === undefined)
        sessionId = null;
    else if (typeof sessionRaw === 'string')
        sessionId = sessionRaw;
    else
        return null;
    const task = typeof record.task === 'string' ? record.task.slice(0, TASK_LIMIT) : '';
    return { planId: record.planId, sessionId, task, state: record.state, done, total, updatedAt };
}
function sanitizeFingerprints(value) {
    const result = {};
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return result;
    for (const [key, at] of Object.entries(value)) {
        if (typeof at === 'number' && Number.isFinite(at))
            result[key] = Math.floor(at);
    }
    return result;
}
function parseSessionEntry(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return null;
    const entry = value;
    const handledRaw = entry.handledMessageIds;
    const handled = [];
    if (Array.isArray(handledRaw)) {
        for (const id of handledRaw) {
            if (typeof id === 'string' && !handled.includes(id))
                handled.push(id);
        }
    }
    else if (handledRaw !== undefined && handledRaw !== null)
        return null;
    const currentPlanId = entry.currentPlanId;
    if (currentPlanId !== undefined && currentPlanId !== null && typeof currentPlanId !== 'string')
        return null;
    const fingerprintRaw = entry.fingerprinedAt;
    if (fingerprintRaw !== undefined && fingerprintRaw !== null) {
        if (typeof fingerprintRaw !== 'object' || Array.isArray(fingerprintRaw))
            return null;
        for (const at of Object.values(fingerprintRaw)) {
            if (typeof at !== 'number' || !Number.isFinite(at))
                return null;
        }
    }
    const updatedRaw = entry.updatedAt;
    if (updatedRaw !== undefined && updatedRaw !== null && (typeof updatedRaw !== 'number' || !Number.isFinite(updatedRaw))) {
        return null;
    }
    return {
        handledMessageIds: handled,
        currentPlanId: typeof currentPlanId === 'string' ? currentPlanId : null,
        fingerprinedAt: sanitizeFingerprints(fingerprintRaw),
        updatedAt: typeof updatedRaw === 'number' && Number.isFinite(updatedRaw) ? Math.floor(updatedRaw) : 0,
    };
}
/** 读会话状态：结构不对返回 null（调用方给空结构，而不是抛错） */
function parseSessionState(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        return null;
    const record = raw;
    if (record.schemaVersion !== undefined && Number(record.schemaVersion) !== SCHEMA_VERSION)
        return null;
    const sessionsRaw = record.sessions;
    if (!sessionsRaw || typeof sessionsRaw !== 'object' || Array.isArray(sessionsRaw))
        return null;
    const sessions = {};
    for (const [sessionId, value] of Object.entries(sessionsRaw)) {
        if (!sessionId)
            continue;
        const parsed = parseSessionEntry(value);
        // 任一会话条目损坏就整份判损坏：宁可让调用方知道"读不出来"，也不要假装读到一半
        if (!parsed)
            return null;
        sessions[sessionId] = parsed;
    }
    return { schemaVersion: SCHEMA_VERSION, sessions };
}
/** 写会话状态前清洗：只保留契约字段，非法值给安全默认 */
function normalizeSessionState(state) {
    const sessions = {};
    for (const [sessionId, entry] of Object.entries(state.sessions)) {
        if (!sessionId || !entry || typeof entry !== 'object')
            continue;
        const handled = Array.isArray(entry.handledMessageIds)
            ? [...new Set(entry.handledMessageIds.filter((id) => typeof id === 'string'))]
            : [];
        sessions[sessionId] = {
            handledMessageIds: handled,
            currentPlanId: typeof entry.currentPlanId === 'string' ? entry.currentPlanId : null,
            fingerprinedAt: sanitizeFingerprints(entry.fingerprinedAt),
            updatedAt: Number.isFinite(entry.updatedAt) ? Math.floor(entry.updatedAt) : Date.now(),
        };
    }
    return { schemaVersion: SCHEMA_VERSION, sessions };
}
export class PlanStore {
    /** v10 根目录（计划文件在 <dir>/plans/ 下，会话状态在 <dir>/session-state.json） */
    dir;
    plansDir;
    legacyDir;
    indexPath;
    sessionStatePath;
    errorLog = [];
    loggedOnce = new Set();
    lockDepth = 0;
    tempSeq = 0;
    constructor(options = {}) {
        this.dir = options.dir ?? join(homedir(), '.dsh', 'workplan', 'v10');
        this.plansDir = join(this.dir, PLANS_DIR);
        this.legacyDir = join(dirname(this.dir), 'v9');
        this.indexPath = join(this.plansDir, INDEX_FILE);
        this.sessionStatePath = join(this.dir, SESSION_STATE_FILE);
    }
    // —————————————————————————— 对外 API ——————————————————————————
    /**
     * 计划列表（含 v9 旧档只读行）。每次调用都对账"索引 ↔ 计划文件"：
     * 文件为准，索引修正后写回；写回失败会记录并写日志，列表仍返回文件真相。
     */
    list() {
        return this.exclusive(() => {
            const reconciled = this.reconcileIndex(this.readIndex());
            if (reconciled.changed)
                this.writeIndex(reconciled.rows);
            const main = reconciled.rows.map((row) => ({ ...row }));
            const legacy = this.listLegacy().filter((row) => !main.some((current) => current.planId === row.planId));
            return [...main, ...legacy];
        });
    }
    /** 读计划：严格校验；不存在报 PLAN_NOT_FOUND，损坏报 STORE_CORRUPT */
    load(planId) {
        if (!isSafeId(planId))
            return fail(failure('PLAN_NOT_FOUND', `非法计划 id：${planId}`));
        const file = this.planFile(planId);
        if (!existsSync(file))
            return fail(failure('PLAN_NOT_FOUND', `计划 ${planId} 不存在`));
        let text;
        try {
            text = readFileSync(file, 'utf8');
        }
        catch (error) {
            if (isMissingFile(error))
                return fail(failure('PLAN_NOT_FOUND', `计划 ${planId} 不存在`));
            return fail(failure('STORE_IO', `读取计划 ${planId} 失败：${messageOf(error)}`));
        }
        let raw;
        try {
            raw = JSON.parse(text);
        }
        catch (error) {
            return fail(failure('STORE_CORRUPT', `计划 ${planId} 不是合法 JSON：${messageOf(error)}`));
        }
        // 9.1.0 只执行 v10：v9 旧档走 listLegacy() 只读展示，不允许被当成本次可执行计划
        const parsed = planFromFile(raw, { allowLegacy: false });
        if (!parsed.ok)
            this.logOnce(`load:${planId}`, `计划 ${planId} 内容不合规：${parsed.error.message}`, 'plan', planId);
        return parsed;
    }
    /** 保存计划：原子写 + fsync + 索引更新（索引失败重试一次，仍失败明确返回 STORE_IO） */
    save(plan) {
        if (!isSafeId(plan.planId))
            return fail(failure('STORE_IO', `非法计划 id：${plan.planId}`, { retryable: false }));
        if (plan.schemaVersion !== SCHEMA_VERSION) {
            return fail(failure('STORE_IO', `计划版本必须是 ${SCHEMA_VERSION}，实际是 ${String(plan.schemaVersion)}`, { retryable: false }));
        }
        let payload;
        try {
            payload = `${JSON.stringify(planToFile(plan))}\n`;
        }
        catch (error) {
            return fail(failure('STORE_IO', `计划无法序列化：${messageOf(error)}`, { retryable: false }));
        }
        return this.exclusive(() => {
            const written = this.atomicWrite(this.planFile(plan.planId), payload, '写计划文件');
            if (!written.ok) {
                this.record('plan', plan.planId, written.error.message);
                return fail(written.error);
            }
            const indexed = this.upsertRow(plan);
            if (!indexed.ok) {
                // 计划文件已经是新的（它就是事实来源），但索引没跟上：失败必须如实返回，不能"看起来成功"
                return fail(failure('STORE_IO', `计划 ${plan.planId} 已写入，但索引更新失败：${indexed.error.message}`, {
                    retryable: true,
                    detail: { planId: plan.planId },
                }));
            }
            return ok(undefined);
        });
    }
    /** 删除计划：先删文件（含事件日志），再按磁盘重建索引行；失败如实返回 */
    remove(planId) {
        if (!isSafeId(planId))
            return fail(failure('STORE_IO', `非法计划 id：${planId}`, { retryable: false }));
        return this.exclusive(() => {
            try {
                const file = this.planFile(planId);
                if (existsSync(file))
                    unlinkSync(file);
                const events = this.eventsFile(planId);
                if (existsSync(events))
                    unlinkSync(events);
            }
            catch (error) {
                const message = `删除计划 ${planId} 失败：${messageOf(error)}`;
                this.record('plan', planId, message);
                return fail(failure('STORE_IO', message));
            }
            // 关键：绝不在"索引缓存为空"时把索引写成空数组。先读盘/重建，再只摘掉这一行。
            const rows = this.reconcileIndex(this.readIndex()).rows.filter((row) => row.planId !== planId);
            const written = this.writeIndex(sortRows(rows));
            if (!written.ok) {
                return fail(failure('STORE_IO', `计划 ${planId} 的文件已删除，但索引更新失败：${written.error.message}`, {
                    retryable: true,
                    detail: { planId },
                }));
            }
            return ok(undefined);
        });
    }
    /** 追加一行事件 JSONL：失败不抛，但会写日志并进内存错误列表（`errors()` 可查） */
    appendEvent(planId, event) {
        if (!isSafeId(planId)) {
            this.record('event', planId, `事件日志的计划 id 非法，已丢弃：${planId}`);
            return;
        }
        let fd = null;
        try {
            const line = `${JSON.stringify({ at: Date.now(), ...event })}\n`;
            mkdirSync(this.plansDir, { recursive: true });
            fd = openSync(this.eventsFile(planId), 'a');
            writeSync(fd, line);
            // 事件日志也落盘：断电后还能解释"当时到底发生了什么"
            fsyncSync(fd);
        }
        catch (error) {
            this.record('event', planId, `事件日志写入失败（计划本身不受影响）：${messageOf(error)}`);
        }
        finally {
            if (fd !== null) {
                try {
                    closeSync(fd);
                }
                catch {
                    // 关闭失败不覆盖上面的原始错误：错误已经在上面记录过
                }
            }
        }
    }
    /** 本会话的"当前计划"：优先还活着的，其次最新的；v9 旧档不参选 */
    latestForSession(sessionId) {
        const rows = this.list().filter((row) => row.legacy !== true && row.sessionId === sessionId);
        if (rows.length === 0)
            return null;
        const alive = rows.filter((row) => LIVE_STATES.has(row.state));
        // list() 已按 updatedAt 倒序，第一个就是最新的
        return (alive.length > 0 ? alive : rows)[0] ?? null;
    }
    /** 本会话所有活着的计划（draft/awaiting-confirm/ready/running/paused/blocked），v9 旧档不参选 */
    liveForSession(sessionId) {
        return this.list().filter((row) => row.legacy !== true && row.sessionId === sessionId && LIVE_STATES.has(row.state));
    }
    /** 读会话级状态：文件缺失或损坏都返回空结构（不抛错），损坏会写日志并记录 */
    sessionState() {
        const empty = () => ({ schemaVersion: SCHEMA_VERSION, sessions: {} });
        if (!existsSync(this.sessionStatePath))
            return empty();
        let raw;
        try {
            raw = JSON.parse(readFileSync(this.sessionStatePath, 'utf8'));
        }
        catch (error) {
            this.logOnce('session-state', `会话状态读取失败，按空状态继续（下次保存会重写）：${messageOf(error)}`, 'session-state', null);
            return empty();
        }
        const parsed = parseSessionState(raw);
        if (!parsed) {
            this.logOnce('session-state', '会话状态内容损坏，按空状态继续（下次保存会重写；旧文件不覆盖）', 'session-state', null);
            return empty();
        }
        return parsed;
    }
    /** 原子保存会话级状态 */
    saveSessionState(state) {
        let payload;
        try {
            payload = `${JSON.stringify(normalizeSessionState(state))}\n`;
        }
        catch (error) {
            return fail(failure('STORE_IO', `会话状态无法序列化：${messageOf(error)}`, { retryable: false }));
        }
        return this.exclusive(() => {
            const written = this.atomicWrite(this.sessionStatePath, payload, '写会话状态');
            if (!written.ok)
                this.record('session-state', null, written.error.message);
            return written;
        });
    }
    /** 9.0.0 旧计划（~/.dsh/workplan/v9）：只读展示；索引读不出来就安静跳过并写日志一次 */
    listLegacy() {
        const file = join(this.legacyDir, PLANS_DIR, INDEX_FILE);
        // 没有 v9 目录是正常情况（新装机器），不写日志、不算错误
        if (!existsSync(file))
            return [];
        let raw;
        try {
            raw = JSON.parse(readFileSync(file, 'utf8'));
        }
        catch (error) {
            this.logOnce('legacy-index', `9.0.0 旧索引读取失败，已跳过旧计划展示：${messageOf(error)}`, 'legacy', null);
            return [];
        }
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            this.logOnce('legacy-index', '9.0.0 旧索引结构不对，已跳过旧计划展示', 'legacy', null);
            return [];
        }
        const plansRaw = raw.plans;
        if (!Array.isArray(plansRaw)) {
            this.logOnce('legacy-index', '9.0.0 旧索引缺少 plans 数组，已跳过旧计划展示', 'legacy', null);
            return [];
        }
        const rows = [];
        for (const item of plansRaw) {
            const row = toIndexRow(item);
            if (!row) {
                // 单行坏掉只跳过这一行，不连累其它旧计划；日志只写一次，避免每次 list 都刷屏
                this.logOnce('legacy-row', '9.0.0 旧索引里有坏行，已跳过该行', 'legacy', null);
                continue;
            }
            rows.push({ ...row, legacy: true });
        }
        return sortRows(rows);
    }
    /** 从计划文件重建索引（显式调用；失败写日志并记录，不抛错） */
    rebuildIndex() {
        this.exclusive(() => {
            const scanned = this.scanPlans();
            this.writeIndex(sortRows([...scanned.values()]));
        });
    }
    /** 内存里的失败记录（事件日志 / 会话状态 / 索引写失败等），供界面或排查读取 */
    errors() {
        return this.errorLog.map((entry) => ({ ...entry }));
    }
    // —————————————————————————— 索引 ——————————————————————————
    /**
     * 读索引：每次调用都重新读盘（不再有"长期不失效的 indexCache"）。
     * 结构非法 / 任一字段非法 / 有重复 id → 返回 null，交给调用方按计划文件重建。
     */
    readIndex() {
        if (!existsSync(this.indexPath))
            return null;
        let raw;
        try {
            raw = JSON.parse(readFileSync(this.indexPath, 'utf8'));
        }
        catch (error) {
            this.logOnce('index-read', `索引文件损坏，改为按计划文件重建：${messageOf(error)}`, 'index', null);
            return null;
        }
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            this.logOnce('index-read', '索引文件结构不对，改为按计划文件重建', 'index', null);
            return null;
        }
        const body = raw;
        // 兼容没有 version 字段但结构正确的索引；明确是别的版本（例如 9.0.0 的 version:9）就重建
        if (body.version !== undefined && Number(body.version) !== INDEX_VERSION) {
            this.logOnce('index-read', `索引版本不是 ${INDEX_VERSION}，改为按计划文件重建`, 'index', null);
            return null;
        }
        if (!Array.isArray(body.plans)) {
            this.logOnce('index-read', '索引缺少 plans 数组，改为按计划文件重建', 'index', null);
            return null;
        }
        const rows = [];
        const seen = new Set();
        for (const item of body.plans) {
            const row = toIndexRow(item);
            if (!row) {
                this.logOnce('index-row', '索引里有不合规的行，改为按计划文件重建', 'index', null);
                return null;
            }
            if (seen.has(row.planId)) {
                this.logOnce('index-row', `索引里出现重复计划 ${row.planId}，改为按计划文件重建`, 'index', null);
                return null;
            }
            seen.add(row.planId);
            rows.push(row);
        }
        return rows;
    }
    /** 扫描计划目录，按计划文件生成索引行（文件损坏就跳过并写日志，不连累其它计划） */
    scanPlans() {
        const rows = new Map();
        let names;
        try {
            if (!existsSync(this.plansDir))
                return rows;
            names = readdirSync(this.plansDir);
        }
        catch (error) {
            this.logOnce('scan-dir', `列出计划目录失败：${messageOf(error)}`, 'plan', null);
            return rows;
        }
        for (const name of names) {
            if (!name.endsWith('.json') || name === INDEX_FILE)
                continue;
            const planId = name.slice(0, -'.json'.length);
            // 非计划文件名（例如别的手写文件）不参与索引，避免把不相干文件当计划
            if (!isSafeId(planId))
                continue;
            const file = join(this.plansDir, name);
            let parsed;
            try {
                parsed = planFromFile(JSON.parse(readFileSync(file, 'utf8')), { allowLegacy: false });
            }
            catch (error) {
                this.logOnce(`scan:${planId}`, `计划文件损坏，已跳过：${name}（${messageOf(error)}）`, 'plan', planId);
                continue;
            }
            if (!parsed.ok) {
                this.logOnce(`scan:${planId}`, `计划文件不合规，已跳过：${name}（${parsed.error.message}）`, 'plan', planId);
                continue;
            }
            if (parsed.value.planId !== planId) {
                this.logOnce(`scan:${planId}`, `计划文件名与内部 id 不一致，已跳过：${name}`, 'plan', planId);
                continue;
            }
            rows.set(planId, this.rowOf(parsed.value));
        }
        return rows;
    }
    /** 对账：索引行换成"计划文件真相"；changed=true 表示索引需要写回（差异、或索引原本不存在/损坏） */
    reconcileIndex(cached) {
        const scanned = this.scanPlans();
        if (cached === null) {
            // 没有索引（或索引坏了）：按文件重建；文件一个都没有时不必凭空写一个空索引
            return { rows: sortRows([...scanned.values()]), changed: scanned.size > 0 };
        }
        const previous = new Map(cached.map((row) => [row.planId, row]));
        const rows = [];
        let changed = false;
        for (const [planId, fresh] of scanned) {
            const old = previous.get(planId);
            if (old && sameRow(old, fresh))
                rows.push(old);
            else {
                rows.push(fresh);
                changed = true;
            }
        }
        // 索引里有、磁盘上却没有（已删或文件损坏）：索引行作废
        for (const old of cached) {
            if (!scanned.has(old.planId))
                changed = true;
        }
        return { rows: sortRows(rows), changed };
    }
    /** 保存计划后更新索引：先重新读盘并对账，再只替换自己这一行（绝不整体覆盖旧快照） */
    upsertRow(plan) {
        const rows = this.reconcileIndex(this.readIndex()).rows.filter((row) => row.planId !== plan.planId);
        rows.push(this.rowOf(plan));
        return this.writeIndex(sortRows(rows));
    }
    /** 写索引：失败重试一次；仍失败记录并返回 STORE_IO（调用方负责把失败传出去） */
    writeIndex(rows) {
        const payload = this.indexPayload(rows);
        const first = this.atomicWrite(this.indexPath, payload, '写索引');
        if (first.ok)
            return ok(undefined);
        const retried = this.atomicWrite(this.indexPath, payload, '写索引（重试一次）');
        if (retried.ok)
            return ok(undefined);
        const message = `索引写入失败（已重试一次）：${retried.error.message}`;
        this.record('index', null, message);
        return fail(failure('STORE_IO', message, { retryable: true, detail: { indexPath: this.indexPath } }));
    }
    indexPayload(rows) {
        const plans = rows
            .filter((row) => row.legacy !== true)
            .map((row) => ({
            planId: row.planId,
            sessionId: row.sessionId,
            task: row.task,
            state: row.state,
            done: row.done,
            total: row.total,
            updatedAt: row.updatedAt,
        }));
        return `${JSON.stringify({ version: INDEX_VERSION, savedAt: Date.now(), plans }, null, 1)}\n`;
    }
    /** 计划 → 索引行（唯一映射入口，避免界面口径与存储口径打架） */
    rowOf(plan) {
        const progress = planProgress(plan);
        return {
            planId: plan.planId,
            sessionId: plan.sessionId,
            task: displayTask(plan.intent || plan.task),
            state: plan.state,
            done: progress.done,
            total: progress.total,
            updatedAt: plan.updatedAt,
        };
    }
    // —————————————————————————— 文件与日志 ——————————————————————————
    planFile(planId) {
        return join(this.plansDir, `${planId}.json`);
    }
    eventsFile(planId) {
        return join(this.plansDir, `${planId}.events.jsonl`);
    }
    /**
     * 原子写：tmp 文件 → fsync 文件 → rename → 尽力 fsync 目录。
     * 任何一步失败都清理临时文件并返回 STORE_IO——绝不"写一半还报成功"。
     */
    atomicWrite(target, text, what) {
        const directory = dirname(target);
        let temp = null;
        try {
            mkdirSync(directory, { recursive: true });
            this.tempSeq += 1;
            temp = join(directory, `.${basename(target)}.tmp-${process.pid}-${this.tempSeq}-${Math.random().toString(36).slice(2, 8)}`);
            const fd = openSync(temp, 'w');
            try {
                writeSync(fd, text);
                // 断电后要么看到旧文件，要么看到完整新文件；不允许出现空文件/半页
                fsyncSync(fd);
            }
            finally {
                try {
                    closeSync(fd);
                }
                catch {
                    // 关闭失败不覆盖写入/fsync 的原始错误
                }
            }
            renameSync(temp, target);
            temp = null;
        }
        catch (error) {
            if (temp !== null) {
                try {
                    unlinkSync(temp);
                }
                catch {
                    // 临时文件清理失败不重要：真正的错误是下面要返回的那一个
                }
            }
            return fail(failure('STORE_IO', `${what}失败：${messageOf(error)}`, { retryable: true, detail: { target } }));
        }
        this.fsyncDir(directory);
        return ok(undefined);
    }
    /** rename 之后尽力 fsync 目录，让"改名"本身也落盘；个别平台不允许打开目录，只记录不判失败 */
    fsyncDir(directory) {
        try {
            const fd = openSync(directory, 'r');
            try {
                fsyncSync(fd);
            }
            finally {
                try {
                    closeSync(fd);
                }
                catch {
                    // 关闭失败不影响任何结论
                }
            }
        }
        catch (error) {
            // 每个目录只记一次：写盘会频繁发生，日志不能刷屏
            this.logOnce(`dir-fsync:${directory}`, `目录 fsync 不可用（已尽力，不影响写入结果）：${messageOf(error)}`, 'directory', null);
        }
    }
    /** 同一进程内的写操作互斥：同步临界区不可能被别的同步调用打断，这里再加重入计数防止嵌套死锁 */
    exclusive(run) {
        if (this.lockDepth > 0)
            return run();
        this.lockDepth += 1;
        try {
            return run();
        }
        finally {
            this.lockDepth -= 1;
        }
    }
    /** 只记录一次同类日志（避免每次 list() 都刷同一条） */
    logOnce(key, message, scope, planId) {
        if (this.loggedOnce.has(key))
            return;
        this.loggedOnce.add(key);
        this.record(scope, planId, message);
    }
    /** 记录失败：进内存列表 + 写 stderr 日志；日志本身失败也不能影响存储 */
    record(scope, planId, message) {
        this.errorLog.push({ at: Date.now(), scope, planId, message });
        if (this.errorLog.length > MAX_ERRORS)
            this.errorLog.splice(0, this.errorLog.length - MAX_ERRORS);
        try {
            console.warn(`[dsh-workplan/store] ${message}`);
        }
        catch {
            // 某些宿主可能移除了 console；日志失败不能反过来影响存储结果
        }
    }
}
