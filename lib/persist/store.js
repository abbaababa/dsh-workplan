// 计划存储（9.1.0 第六次全量重写）：原子写、可对账索引、会话状态、v9 只读兼容、难度统计。
//
// 目录约定（dir = v10 根目录，默认 ~/.dsh/workplan/v10）：
//   <dir>/plans/<planId>.json         一份计划一个文件（唯一事实来源）
//   <dir>/plans/<planId>.events.jsonl 追加式事件日志（解释"当时发生了什么"）
//   <dir>/plans/index.json            派生索引（可随时从计划文件重建）
//   <dir>/session-state.json          会话级状态（处理过的消息、当前计划）
//   <dir>/effort-stats.json           期望值记账与校准（原子写、最多 5000 桶）
//   <dir>/../v9/plans/index.json      9.0.0 旧索引：只读展示，legacy: true，绝不执行
//
// 五条硬规矩：
//   1. 原子写：临时文件 → fsync → rename → 尽力 fsync 目录；任一步失败返回 STORE_IO，绝不假装成功。
//   2. 索引不许是"长期不失效的旧快照"：每次 list/save 都重新读盘并与计划文件对账，文件为准。
//   3. 坏档隔离：单个计划/单行索引坏掉只跳过它并写错误记录，不让整个列表崩。
//   4. 错误可读：所有失败进内存错误列表（errors()）并写 stderr，界面/排查都能看到原因。
//   5. 统计文件坏掉只是"从空账重新校准"：读不出就返回空账并记录，绝不阻断计划执行。
import * as fs from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { failure } from '../core/errors.js';
import { fail, ok } from '../core/result.js';
import { SCHEMA_VERSION } from '../core/types.js';
import { MAX_BUCKETS, emptyEffortStats, normalizeEffortStats } from '../plan/effort.js';
import { planFromFile, planProgress, planToFile } from '../plan/plan.js';
const PLANS_SUBDIR = 'plans';
const INDEX_NAME = 'index.json';
const SESSION_FILE_NAME = 'session-state.json';
/** 期望值记账文件：与 plans/ 同级，默认 ~/.dsh/workplan/v10/effort-stats.json */
const EFFORT_FILE_NAME = 'effort-stats.json';
const INDEX_VERSION = 10;
const TASK_LIMIT = 80;
const ERROR_LIMIT = 200;
/** 计划 id 只允许安全字符：防止路径穿越与奇怪文件名 */
const PLAN_ID = /^[a-z0-9][a-z0-9-]{3,64}$/i;
const PLAN_STATES = [
    'draft',
    'awaiting-confirm',
    'ready',
    'running',
    'paused',
    'blocked',
    'done',
    'cancelled',
];
/** "还活着"的计划：能继续推进或需要用户处理；done/cancelled 不再算当前计划 */
const LIVE_STATES = new Set([
    'draft',
    'awaiting-confirm',
    'ready',
    'running',
    'paused',
    'blocked',
]);
/** 任何异常 → 一段可读文字（日志与返回信息都不允许出现 [object Object]） */
function reasonOf(error) {
    if (error instanceof Error)
        return error.message;
    return typeof error === 'string' ? error : String(error);
}
/** 文件不存在：ENOENT 单独识别，用来区分"没这个文件"和"读盘坏了" */
function isMissing(error) {
    return typeof error === 'object' && error !== null && error.code === 'ENOENT';
}
function validPlanId(planId) {
    return PLAN_ID.test(planId);
}
function isPlanState(value) {
    return typeof value === 'string' && PLAN_STATES.includes(value);
}
/** 非负整数；脏值返回 null（调用方据此判该行无效） */
function nonNegativeInt(value) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0)
        return null;
    return Math.floor(value);
}
/** 非负时间戳；脏值返回 null */
function nonNegativeTime(value) {
    return nonNegativeInt(value);
}
/** 看板一行里显示的任务名：压掉换行与多余空白、去掉结尾标点，超长截断 */
function flattenTask(text) {
    const flat = text.replace(/\s+/g, ' ').trim().replace(/[：:、，,\s]+$/, '');
    if (flat.length <= TASK_LIMIT)
        return flat;
    return `${flat.slice(0, TASK_LIMIT - 1)}…`;
}
/** 新的在前；同一时间戳按 id 排，保证写出的索引稳定（便于比对与测试） */
function sortRows(rows) {
    rows.sort((left, right) => right.updatedAt - left.updatedAt || left.planId.localeCompare(right.planId));
    return rows;
}
/** 两行是否完全一致（对账时决定要不要写盘） */
function sameRow(left, right) {
    return (left.planId === right.planId &&
        left.sessionId === right.sessionId &&
        left.task === right.task &&
        left.state === right.state &&
        left.done === right.done &&
        left.total === right.total &&
        left.updatedAt === right.updatedAt);
}
/** 索引行严格校验：任何字段不合法都判该行无效，由调用方按计划文件重建 */
function decodeIndexRow(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return null;
    const record = value;
    if (typeof record.planId !== 'string' || !validPlanId(record.planId))
        return null;
    if (!isPlanState(record.state))
        return null;
    const done = nonNegativeInt(record.done);
    const total = nonNegativeInt(record.total);
    const updatedAt = nonNegativeTime(record.updatedAt);
    if (done === null || total === null || updatedAt === null || done > total)
        return null;
    const rawSession = record.sessionId;
    let sessionId;
    if (rawSession === null || rawSession === undefined)
        sessionId = null;
    else if (typeof rawSession === 'string')
        sessionId = rawSession;
    else
        return null;
    const task = typeof record.task === 'string' ? record.task.slice(0, TASK_LIMIT) : '';
    return { planId: record.planId, sessionId, task, state: record.state, done, total, updatedAt };
}
/** 指纹时间表清洗：只保留有限的数字值（键保持原样） */
function cleanFingerprints(value) {
    const result = {};
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return result;
    for (const [key, at] of Object.entries(value)) {
        if (typeof at === 'number' && Number.isFinite(at))
            result[key] = Math.floor(at);
    }
    return result;
}
/** 单个会话条目：字段类型不对整条判无效；重复消息 id 只留第一次 */
function decodeSessionEntry(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return null;
    const entry = value;
    const rawHandled = entry.handledMessageIds;
    const handled = [];
    if (rawHandled !== undefined && rawHandled !== null) {
        if (!Array.isArray(rawHandled))
            return null;
        for (const id of rawHandled) {
            if (typeof id !== 'string' || !id || handled.includes(id))
                continue;
            handled.push(id);
        }
    }
    const rawPlanId = entry.currentPlanId;
    if (rawPlanId !== undefined && rawPlanId !== null && typeof rawPlanId !== 'string')
        return null;
    const rawFingerprints = entry.fingerprinedAt;
    if (rawFingerprints !== undefined && rawFingerprints !== null) {
        if (typeof rawFingerprints !== 'object' || Array.isArray(rawFingerprints))
            return null;
        for (const at of Object.values(rawFingerprints)) {
            if (typeof at !== 'number' || !Number.isFinite(at))
                return null;
        }
    }
    const rawUpdated = entry.updatedAt;
    if (rawUpdated !== undefined && rawUpdated !== null) {
        if (typeof rawUpdated !== 'number' || !Number.isFinite(rawUpdated))
            return null;
    }
    return {
        handledMessageIds: handled,
        currentPlanId: typeof rawPlanId === 'string' && rawPlanId ? rawPlanId : null,
        fingerprinedAt: cleanFingerprints(rawFingerprints),
        updatedAt: typeof rawUpdated === 'number' && Number.isFinite(rawUpdated) ? Math.floor(rawUpdated) : 0,
    };
}
/** 读会话状态：结构不对返回 null（调用方给空结构，并记录一条可读错误） */
function decodeSessionState(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        return null;
    const record = raw;
    if (record.schemaVersion !== undefined && Number(record.schemaVersion) !== SCHEMA_VERSION)
        return null;
    const rawSessions = record.sessions;
    if (!rawSessions || typeof rawSessions !== 'object' || Array.isArray(rawSessions))
        return null;
    const sessions = {};
    for (const [sessionId, value] of Object.entries(rawSessions)) {
        if (!sessionId)
            continue;
        const entry = decodeSessionEntry(value);
        // 任一会话条目损坏就整份判损坏：宁可让调用方知道"读不出来"，也不要假装读到一半
        if (!entry)
            return null;
        sessions[sessionId] = entry;
    }
    return { schemaVersion: SCHEMA_VERSION, sessions };
}
/** 写会话状态前清洗：只保留契约字段，非法值给安全默认 */
function cleanSessionState(state) {
    const sessions = {};
    for (const [sessionId, entry] of Object.entries(state.sessions)) {
        if (!sessionId || !entry || typeof entry !== 'object')
            continue;
        const handled = Array.isArray(entry.handledMessageIds)
            ? [...new Set(entry.handledMessageIds.filter((id) => typeof id === 'string' && id.length > 0))]
            : [];
        sessions[sessionId] = {
            handledMessageIds: handled,
            currentPlanId: typeof entry.currentPlanId === 'string' && entry.currentPlanId ? entry.currentPlanId : null,
            fingerprinedAt: cleanFingerprints(entry.fingerprinedAt),
            updatedAt: Number.isFinite(entry.updatedAt) ? Math.floor(entry.updatedAt) : Date.now(),
        };
    }
    return { schemaVersion: SCHEMA_VERSION, sessions };
}
/** 统计规范化：先按契约清洗坏条目，再限制桶数量（先到先留，避免文件无限长大） */
function trimStats(raw) {
    const stats = normalizeEffortStats(raw);
    const keys = Object.keys(stats.buckets);
    if (keys.length <= MAX_BUCKETS)
        return stats;
    const buckets = {};
    for (const key of keys.slice(0, MAX_BUCKETS)) {
        const bucket = stats.buckets[key];
        if (bucket)
            buckets[key] = bucket;
    }
    return { schemaVersion: 1, buckets, updatedAt: stats.updatedAt };
}
export class PlanStore {
    /** v10 根目录（计划文件在 <dir>/plans/ 下，会话状态与难度统计在 <dir>/ 下） */
    dir;
    /** 期望值记账文件的完整路径（与 plans/ 同级） */
    effortStatsPath;
    plansRoot;
    legacyIndexPath;
    indexFile;
    sessionFile;
    issueLog = [];
    /** 已经写过的日志键：同一条原因只刷一次，避免每次 list 都写 stderr */
    loggedKeys = new Set();
    /** 同步重入计数：嵌套调用直接复用外层临界区，避免自己等自己 */
    lockDepth = 0;
    tempSeq = 0;
    constructor(options = {}) {
        this.dir = options.dir ?? join(homedir(), '.dsh', 'workplan', 'v10');
        this.plansRoot = join(this.dir, PLANS_SUBDIR);
        this.legacyIndexPath = join(dirname(this.dir), 'v9', PLANS_SUBDIR, INDEX_NAME);
        this.indexFile = join(this.plansRoot, INDEX_NAME);
        this.sessionFile = join(this.dir, SESSION_FILE_NAME);
        this.effortStatsPath = join(this.dir, EFFORT_FILE_NAME);
    }
    // —————————————————————————— 对外 API ——————————————————————————
    /**
     * 计划列表（含 v9 旧档只读行）。每次调用都对账"索引 ↔ 计划文件"：
     * 文件为准，索引修正后写回；写回失败会记录，列表仍返回文件真相。
     */
    list() {
        return this.withinLock(() => {
            const scanned = this.scanPlans();
            const index = this.readIndex();
            const reconciled = this.reconcile(index, scanned);
            if (reconciled.changed)
                this.writeIndex(reconciled.rows);
            const main = reconciled.rows.map((row) => ({ ...row }));
            const mainIds = new Set(main.map((row) => row.planId));
            const legacy = this.listLegacy().filter((row) => !mainIds.has(row.planId));
            return [...main, ...legacy];
        });
    }
    /** 读计划：严格校验；不存在报 PLAN_NOT_FOUND，损坏报 STORE_CORRUPT；v9 旧档拒绝执行 */
    load(planId) {
        if (!validPlanId(planId))
            return fail(failure('PLAN_NOT_FOUND', `非法计划 id：${planId}`));
        const file = this.planFile(planId);
        if (!fs.existsSync(file)) {
            return fail(failure('PLAN_NOT_FOUND', `计划 ${planId} 不存在（可能已被删除）`));
        }
        let text;
        try {
            text = fs.readFileSync(file, 'utf8');
        }
        catch (error) {
            if (isMissing(error))
                return fail(failure('PLAN_NOT_FOUND', `计划 ${planId} 不存在`));
            return fail(failure('STORE_IO', `读取计划 ${planId} 失败：${reasonOf(error)}`));
        }
        let raw;
        try {
            raw = JSON.parse(text);
        }
        catch (error) {
            return fail(failure('STORE_CORRUPT', `计划 ${planId} 不是合法 JSON：${reasonOf(error)}`, {
                detail: { planId, file },
            }));
        }
        // 9.1.0 只执行 v10：v9 旧档走 listLegacy() 只读展示，不允许被当成本次可执行计划
        const parsed = planFromFile(raw, { allowLegacy: false });
        if (!parsed.ok) {
            this.warnOnce(`load:${planId}`, `计划 ${planId} 内容不合规：${parsed.error.message}`, 'plan', planId);
        }
        return parsed;
    }
    /** 保存计划：原子写 + fsync + 索引更新（索引失败重试一次，仍失败明确返回 STORE_IO） */
    save(plan) {
        if (!validPlanId(plan.planId)) {
            return fail(failure('STORE_IO', `非法计划 id：${String(plan.planId)}`, { retryable: false }));
        }
        if (plan.schemaVersion !== SCHEMA_VERSION) {
            return fail(failure('STORE_IO', `计划版本必须是 ${SCHEMA_VERSION}，实际是 ${String(plan.schemaVersion)}`, {
                retryable: false,
            }));
        }
        let payload;
        try {
            payload = `${JSON.stringify(planToFile(plan))}\n`;
        }
        catch (error) {
            return fail(failure('STORE_IO', `计划无法序列化：${reasonOf(error)}`, { retryable: false }));
        }
        return this.withinLock(() => {
            const written = this.atomicWrite(this.planFile(plan.planId), payload, '写计划文件');
            if (!written.ok) {
                this.reportIssue('plan', plan.planId, written.error.message);
                return fail(written.error);
            }
            const indexed = this.upsertIndexRow(plan);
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
        if (!validPlanId(planId))
            return fail(failure('STORE_IO', `非法计划 id：${planId}`, { retryable: false }));
        return this.withinLock(() => {
            try {
                const file = this.planFile(planId);
                if (fs.existsSync(file))
                    fs.unlinkSync(file);
                const events = this.eventsFile(planId);
                if (fs.existsSync(events))
                    fs.unlinkSync(events);
            }
            catch (error) {
                const message = `删除计划 ${planId} 失败：${reasonOf(error)}`;
                this.reportIssue('plan', planId, message);
                return fail(failure('STORE_IO', message));
            }
            // 绝不在"索引为空"时把索引写成空数组：先按磁盘扫描，再只摘掉这一行
            const rows = [...this.scanPlans().values()].filter((row) => row.planId !== planId);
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
    /** 追加一行事件 JSONL：失败不抛，但会进内存错误列表（errors() 可查） */
    appendEvent(planId, event) {
        if (!validPlanId(planId)) {
            this.reportIssue('event', planId, `事件日志的计划 id 非法，已丢弃：${planId}`);
            return;
        }
        let fd = null;
        try {
            const line = `${JSON.stringify({ at: Date.now(), ...event })}\n`;
            fs.mkdirSync(this.plansRoot, { recursive: true });
            fd = fs.openSync(this.eventsFile(planId), 'a');
            fs.writeSync(fd, line);
            // 事件日志也落盘：断电后还能解释当时到底发生了什么
            fs.fsyncSync(fd);
        }
        catch (error) {
            this.reportIssue('event', planId, `事件日志写入失败（计划本身不受影响）：${reasonOf(error)}`);
        }
        finally {
            if (fd !== null) {
                try {
                    fs.closeSync(fd);
                }
                catch {
                    // 关闭失败不覆盖上面的原始错误：真正的失败已经记录
                }
            }
        }
    }
    /** 本会话"当前计划"：优先还活着的，其次最新的；v9 旧档不参选 */
    latestForSession(sessionId) {
        const rows = this.list().filter((row) => row.legacy !== true && row.sessionId === sessionId);
        const alive = rows.filter((row) => LIVE_STATES.has(row.state));
        // list() 已按 updatedAt 倒序，第一个就是最新的
        return (alive.length > 0 ? alive : rows)[0] ?? null;
    }
    /** 本会话所有活着的计划（draft/awaiting-confirm/ready/running/paused/blocked），v9 不参选 */
    liveForSession(sessionId) {
        return this.list().filter((row) => row.legacy !== true && row.sessionId === sessionId && LIVE_STATES.has(row.state));
    }
    /** 读会话级状态：文件缺失或损坏都返回空结构（不抛错）；损坏会记录一条可读错误 */
    sessionState() {
        const blank = () => ({ schemaVersion: SCHEMA_VERSION, sessions: {} });
        if (!fs.existsSync(this.sessionFile))
            return blank();
        let raw;
        try {
            raw = JSON.parse(fs.readFileSync(this.sessionFile, 'utf8'));
        }
        catch (error) {
            this.warnOnce('session-state', `会话状态读取失败，按空状态继续（下次保存会重写）：${reasonOf(error)}`, 'session-state', null);
            return blank();
        }
        const parsed = decodeSessionState(raw);
        if (parsed)
            return parsed;
        this.warnOnce('session-state', '会话状态内容损坏，按空状态继续（下次保存会重写；旧文件不覆盖）', 'session-state', null);
        return blank();
    }
    /** 原子保存会话级状态（失败返回 STORE_IO，并记录） */
    saveSessionState(state) {
        let payload;
        try {
            payload = `${JSON.stringify(cleanSessionState(state))}\n`;
        }
        catch (error) {
            return fail(failure('STORE_IO', `会话状态无法序列化：${reasonOf(error)}`, { retryable: false }));
        }
        return this.withinLock(() => {
            const written = this.atomicWrite(this.sessionFile, payload, '写会话状态');
            if (!written.ok)
                this.reportIssue('session-state', null, written.error.message);
            return written;
        });
    }
    /**
     * 读取期望值记账：文件缺失 → 空账；文件损坏/坏条目 → normalizeEffortStats 兜底。
     * 任何情况下都不抛异常、不阻断计划执行，只把原因写进 errors()。
     */
    loadEffortStats() {
        if (!fs.existsSync(this.effortStatsPath))
            return emptyEffortStats();
        try {
            return trimStats(JSON.parse(fs.readFileSync(this.effortStatsPath, 'utf8')));
        }
        catch (error) {
            this.warnOnce('effort-stats-read', `难度统计读取失败，按空账继续（不影响计划执行）：${reasonOf(error)}`, 'effort-stats', null);
            return emptyEffortStats();
        }
    }
    /**
     * 原子保存期望值记账（临时文件 + fsync + rename + 尽力 fsync 目录）。
     * 写入前再规范化一次（坏条目丢弃、最多 5000 桶）；失败返回 STORE_IO，不抛异常。
     */
    saveEffortStats(stats) {
        let payload;
        try {
            payload = `${JSON.stringify(trimStats(stats))}\n`;
        }
        catch (error) {
            return fail(failure('STORE_IO', `难度统计无法序列化：${reasonOf(error)}`, { retryable: false }));
        }
        return this.withinLock(() => {
            const written = this.atomicWrite(this.effortStatsPath, payload, '写难度统计');
            if (!written.ok)
                this.reportIssue('effort-stats', null, written.error.message);
            return written;
        });
    }
    /** 9.0.0 旧计划（~/.dsh/workplan/v9）：只读展示；索引读不出来就安静跳过并记录一次 */
    listLegacy() {
        // 没有 v9 目录是正常情况（新装机器），不写日志、不算错误
        if (!fs.existsSync(this.legacyIndexPath))
            return [];
        let raw;
        try {
            raw = JSON.parse(fs.readFileSync(this.legacyIndexPath, 'utf8'));
        }
        catch (error) {
            this.warnOnce('legacy-index', `9.0.0 旧索引读取失败，已跳过旧计划展示：${reasonOf(error)}`, 'legacy', null);
            return [];
        }
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            this.warnOnce('legacy-index', '9.0.0 旧索引结构不对，已跳过旧计划展示', 'legacy', null);
            return [];
        }
        const rawPlans = raw.plans;
        if (!Array.isArray(rawPlans)) {
            this.warnOnce('legacy-index', '9.0.0 旧索引缺少 plans 数组，已跳过旧计划展示', 'legacy', null);
            return [];
        }
        const rows = [];
        const seen = new Set();
        for (const item of rawPlans) {
            const row = decodeIndexRow(item);
            if (!row || seen.has(row.planId)) {
                // 单行坏掉只跳过这一行，不连累其它旧计划；日志只写一次，避免每次 list 都刷屏
                this.warnOnce('legacy-row', '9.0.0 旧索引里有坏行，已跳过该行', 'legacy', null);
                continue;
            }
            seen.add(row.planId);
            rows.push({ ...row, legacy: true });
        }
        return sortRows(rows);
    }
    /** 从计划文件重建索引（显式调用；失败写日志并记录，不抛错） */
    rebuildIndex() {
        this.withinLock(() => {
            this.writeIndex(sortRows([...this.scanPlans().values()]));
        });
    }
    /** 内存里的失败记录（索引/计划/事件/会话状态/旧档/难度统计），供界面或排查读取 */
    errors() {
        return this.issueLog.map((entry) => ({ ...entry }));
    }
    // —————————————————————————— 索引 ——————————————————————————
    /**
     * 读索引：每次调用都重新读盘（不再有"长期不失效的 indexCache"）。
     * rows=null 表示"没有可用索引"；corrupt=true 表示文件存在但坏了（需要重建并写回）。
     */
    readIndex() {
        if (!fs.existsSync(this.indexFile))
            return { rows: null, corrupt: false };
        let raw;
        try {
            raw = JSON.parse(fs.readFileSync(this.indexFile, 'utf8'));
        }
        catch (error) {
            this.warnOnce('index-read', `索引文件损坏，改为按计划文件重建：${reasonOf(error)}`, 'index', null);
            return { rows: null, corrupt: true };
        }
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            this.warnOnce('index-read', '索引文件结构不对，改为按计划文件重建', 'index', null);
            return { rows: null, corrupt: true };
        }
        const body = raw;
        // 兼容没有 version 字段但结构正确的索引；明确是别的版本（例如 9.0.0 的 version:9）就重建
        if (body.version !== undefined && Number(body.version) !== INDEX_VERSION) {
            this.warnOnce('index-read', `索引版本不是 ${INDEX_VERSION}，改为按计划文件重建`, 'index', null);
            return { rows: null, corrupt: true };
        }
        if (!Array.isArray(body.plans)) {
            this.warnOnce('index-read', '索引缺少 plans 数组，改为按计划文件重建', 'index', null);
            return { rows: null, corrupt: true };
        }
        const rows = [];
        const seen = new Set();
        for (const item of body.plans) {
            const row = decodeIndexRow(item);
            if (!row) {
                this.warnOnce('index-row', '索引里有不合规的行，改为按计划文件重建', 'index', null);
                return { rows: null, corrupt: true };
            }
            if (seen.has(row.planId)) {
                this.warnOnce('index-row', `索引里出现重复计划 ${row.planId}，改为按计划文件重建`, 'index', null);
                return { rows: null, corrupt: true };
            }
            seen.add(row.planId);
            rows.push(row);
        }
        return { rows, corrupt: false };
    }
    /** 扫描计划目录，按计划文件生成索引行；坏档跳过并记录，不连累其它计划 */
    scanPlans() {
        const rows = new Map();
        let names;
        try {
            if (!fs.existsSync(this.plansRoot))
                return rows;
            names = fs.readdirSync(this.plansRoot);
        }
        catch (error) {
            this.warnOnce('scan-dir', `列出计划目录失败：${reasonOf(error)}`, 'plan', null);
            return rows;
        }
        for (const name of names) {
            if (!name.endsWith('.json') || name === INDEX_NAME)
                continue;
            const planId = name.slice(0, -'.json'.length);
            // 非计划文件名（例如别的手写文件）不参与索引，避免把不相干文件当计划
            if (!validPlanId(planId))
                continue;
            const file = join(this.plansRoot, name);
            let parsed;
            try {
                parsed = planFromFile(JSON.parse(fs.readFileSync(file, 'utf8')), { allowLegacy: false });
            }
            catch (error) {
                this.warnOnce(`scan:${planId}`, `计划文件损坏，已跳过：${name}（${reasonOf(error)}）`, 'plan', planId);
                continue;
            }
            if (!parsed.ok) {
                this.warnOnce(`scan:${planId}`, `计划文件不合规，已跳过：${name}（${parsed.error.message}）`, 'plan', planId);
                continue;
            }
            if (parsed.value.planId !== planId) {
                this.warnOnce(`scan:${planId}`, `计划文件名与内部 id 不一致，已跳过：${name}`, 'plan', planId);
                continue;
            }
            rows.set(planId, this.rowOf(parsed.value));
        }
        return rows;
    }
    /** 对账：索引行换成"计划文件真相"；changed=true 表示需要写回索引 */
    reconcile(index, scanned) {
        if (index.rows === null) {
            // 索引缺失（新装机器）且没有计划：不凭空写空索引；索引损坏则重写成文件真相
            return { rows: sortRows([...scanned.values()]), changed: index.corrupt || scanned.size > 0 };
        }
        const staleById = new Map(index.rows.map((row) => [row.planId, row]));
        const rows = [];
        let changed = false;
        for (const [planId, fresh] of scanned) {
            const stale = staleById.get(planId);
            if (stale && sameRow(stale, fresh))
                rows.push(stale);
            else {
                rows.push(fresh);
                changed = true;
            }
        }
        // 索引里有、磁盘上却没有（已删或文件损坏）：索引行作废
        if (index.rows.length !== scanned.size)
            changed = true;
        return { rows: sortRows(rows), changed };
    }
    /** 保存计划后更新索引：按磁盘重建行集合，再放上计划文件真相（绝不整体覆盖旧快照） */
    upsertIndexRow(plan) {
        const rows = [...this.scanPlans().values()].filter((row) => row.planId !== plan.planId);
        rows.push(this.rowOf(plan));
        return this.writeIndex(sortRows(rows));
    }
    /** 写索引：失败重试一次；仍失败记录并返回 STORE_IO（调用方负责把失败传出去） */
    writeIndex(rows) {
        const payload = this.indexPayload(rows);
        const first = this.atomicWrite(this.indexFile, payload, '写索引');
        if (first.ok)
            return ok(undefined);
        const retried = this.atomicWrite(this.indexFile, payload, '写索引（已重试一次）');
        if (retried.ok)
            return ok(undefined);
        const message = `索引写入失败（已重试一次）：${retried.error.message}`;
        this.reportIssue('index', null, message);
        return fail(failure('STORE_IO', message, { retryable: true, detail: { indexPath: this.indexFile } }));
    }
    /** 索引落盘格式：只在派生区，不带 legacy 标记（旧档绝不写进 v10 索引） */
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
            task: flattenTask(plan.intent || plan.task),
            state: plan.state,
            done: progress.done,
            total: progress.total,
            updatedAt: plan.updatedAt,
        };
    }
    // —————————————————————————— 文件与日志 ——————————————————————————
    planFile(planId) {
        return join(this.plansRoot, `${planId}.json`);
    }
    eventsFile(planId) {
        return join(this.plansRoot, `${planId}.events.jsonl`);
    }
    /** 临时文件名：同目录、带 pid 与序号，随机后缀避免同名碰撞 */
    tempPath(directory, target) {
        this.tempSeq += 1;
        return join(directory, `.${basename(target)}.tmp-${process.pid}-${this.tempSeq}-${Math.random().toString(36).slice(2, 8)}`);
    }
    /** 写临时文件并 fsync：返回后数据已经在盘上，rename 才有意义 */
    writeTempFile(path, text) {
        const fd = fs.openSync(path, 'w');
        try {
            fs.writeSync(fd, text);
            // 断电后要么看到旧文件，要么看到完整新文件；不允许出现空文件/半页
            fs.fsyncSync(fd);
        }
        finally {
            try {
                fs.closeSync(fd);
            }
            catch {
                // 关闭失败不覆盖写入/fsync 的原始错误
            }
        }
    }
    /**
     * 原子写：tmp 文件 → fsync 文件 → rename → 尽力 fsync 目录。
     * 任何一步失败都清理临时文件并返回 STORE_IO——绝不"写一半还报成功"。
     */
    atomicWrite(target, text, what) {
        const directory = dirname(target);
        let temp = null;
        try {
            fs.mkdirSync(directory, { recursive: true });
            temp = this.tempPath(directory, target);
            this.writeTempFile(temp, text);
            fs.renameSync(temp, target);
            temp = null;
        }
        catch (error) {
            if (temp !== null) {
                try {
                    fs.unlinkSync(temp);
                }
                catch {
                    // 临时文件清理失败不重要：真正的错误是要返回的那一个
                }
            }
            return fail(failure('STORE_IO', `${what}失败：${reasonOf(error)}`, { retryable: true, detail: { target } }));
        }
        this.syncDirectory(directory);
        return ok(undefined);
    }
    /** rename 之后尽力 fsync 目录，让"改名"本身也落盘；个别平台不允许打开目录，只记录不判失败 */
    syncDirectory(directory) {
        try {
            const fd = fs.openSync(directory, 'r');
            try {
                fs.fsyncSync(fd);
            }
            finally {
                try {
                    fs.closeSync(fd);
                }
                catch {
                    // 关闭失败不影响任何结论
                }
            }
        }
        catch (error) {
            // 每个目录只记一次：写盘会频繁发生，日志不能刷屏
            this.warnOnce(`dir-fsync:${directory}`, `目录 fsync 不可用（已尽力，不影响写入结果）：${reasonOf(error)}`, 'directory', null);
        }
    }
    /** 同一进程内的写操作互斥：同步临界区不会被别的同步调用打断；重入计数防止嵌套死锁 */
    withinLock(run) {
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
    warnOnce(key, message, scope, planId) {
        if (this.loggedKeys.has(key))
            return;
        this.loggedKeys.add(key);
        this.reportIssue(scope, planId, message);
    }
    /** 记录失败：进内存列表 + 写 stderr；日志本身失败不能反过来影响存储 */
    reportIssue(scope, planId, message) {
        this.issueLog.push({ at: Date.now(), scope, planId, message });
        if (this.issueLog.length > ERROR_LIMIT)
            this.issueLog.splice(0, this.issueLog.length - ERROR_LIMIT);
        try {
            console.warn(`[dsh-workplan/store] ${message}`);
        }
        catch {
            // 某些宿主可能移除了 console；日志失败不能反过来影响存储结果
        }
    }
}
// —————————————————————————— 模块级便捷入口 ——————————————————————————
//
// 给"手里没有 PlanStore 实例"的调用方（例如执行结束后的记账钩子）使用。
// 传 dir 时与该目录下的 PlanStore 完全同源；不传则用默认根目录。
/** 读取期望值记账（默认 ~/.dsh/workplan/v10）；坏文件返回空账，不抛 */
export function loadEffortStats(dir) {
    return new PlanStore(dir === undefined ? {} : { dir }).loadEffortStats();
}
/** 原子保存期望值记账（默认 ~/.dsh/workplan/v10）；失败返回 Result，不抛 */
export function saveEffortStats(stats, dir) {
    return new PlanStore(dir === undefined ? {} : { dir }).saveEffortStats(stats);
}
