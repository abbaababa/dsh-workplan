// 计划存储：原子写、索引、事件日志。
// 设计原则：文件损坏不能连累其它计划；所有写入失败都变成 Result，不裸抛异常。
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { failure } from '../core/errors.js';
import { fail, ok } from '../core/result.js';
import { planFromFile, planToFile, planProgress } from '../plan/plan.js';
import { shortenPaths } from '../plan/decompose.js';
const PLAN_ID = /^[a-z0-9][a-z0-9-]{3,64}$/i;
/** 展示用任务摘要：压掉长路径、去掉被截断的半个路径与结尾标点 */
function displayTask(text) {
    return shortenPaths(text)
        .replace(/\/[\w.@+-]*$/, '')
        .replace(/[：:、，,\s]+$/, '')
        .trim();
}
function isSafeId(planId) {
    return PLAN_ID.test(planId);
}
export class PlanStore {
    dir;
    now;
    indexCache = null;
    constructor(options = {}) {
        this.dir = options.dir ?? join(homedir(), '.dsh', 'workplan', 'v9', 'plans');
        this.now = options.now ?? Date.now;
    }
    fileFor(planId) {
        return join(this.dir, `${planId}.json`);
    }
    get indexPath() {
        return join(this.dir, 'index.json');
    }
    /** 原子保存：先写临时文件再改名，断电/崩溃不会留下半个文件 */
    save(plan) {
        if (!isSafeId(plan.planId))
            return fail(failure('STORE_IO', `非法计划 id：${plan.planId}`));
        try {
            mkdirSync(this.dir, { recursive: true });
            const target = this.fileFor(plan.planId);
            const temp = `${target}.tmp-${process.pid}`;
            writeFileSync(temp, `${JSON.stringify(planToFile(plan))}\n`, 'utf8');
            renameSync(temp, target);
            this.updateIndex(plan);
            return ok(undefined);
        }
        catch (error) {
            return fail(failure('STORE_IO', `保存计划失败：${error instanceof Error ? error.message : String(error)}`));
        }
    }
    load(planId) {
        if (!isSafeId(planId))
            return fail(failure('PLAN_NOT_FOUND', `非法计划 id：${planId}`));
        const file = this.fileFor(planId);
        if (!existsSync(file))
            return fail(failure('PLAN_NOT_FOUND', `计划 ${planId} 不存在`));
        try {
            const raw = JSON.parse(readFileSync(file, 'utf8'));
            return planFromFile(raw);
        }
        catch (error) {
            return fail(failure('STORE_CORRUPT', `读取计划失败：${error instanceof Error ? error.message : String(error)}`));
        }
    }
    remove(planId) {
        if (!isSafeId(planId))
            return fail(failure('STORE_IO', `非法计划 id：${planId}`));
        try {
            const file = this.fileFor(planId);
            if (existsSync(file))
                unlinkSync(file);
            const events = join(this.dir, `${planId}.events.jsonl`);
            if (existsSync(events))
                unlinkSync(events);
            this.indexCache = (this.indexCache ?? []).filter((item) => item.planId !== planId);
            this.writeIndex(this.indexCache);
            return ok(undefined);
        }
        catch (error) {
            return fail(failure('STORE_IO', `删除计划失败：${error instanceof Error ? error.message : String(error)}`));
        }
    }
    list() {
        if (this.indexCache)
            return [...this.indexCache];
        const entries = this.readIndex() ?? this.rebuildIndex();
        this.indexCache = entries;
        return [...entries];
    }
    /** 一个会话只跟一个"活着"的计划：优先 running/paused，其次最新 */
    latestForSession(sessionId) {
        const alive = this.list().filter((item) => item.sessionId === sessionId && item.state !== 'cancelled' && item.state !== 'done');
        if (alive.length > 0)
            return alive.sort((a, b) => b.updatedAt - a.updatedAt)[0] ?? null;
        const any = this.list().filter((item) => item.sessionId === sessionId);
        return any.sort((a, b) => b.updatedAt - a.updatedAt)[0] ?? null;
    }
    appendEvent(planId, event) {
        if (!isSafeId(planId))
            return;
        try {
            mkdirSync(this.dir, { recursive: true });
            const file = join(this.dir, `${planId}.events.jsonl`);
            writeFileSync(file, `${JSON.stringify({ at: this.now(), ...event })}\n`, { encoding: 'utf8', flag: 'a' });
        }
        catch {
            // 事件日志是辅助证据：写不进去不影响计划正确性
        }
    }
    readIndex() {
        if (!existsSync(this.indexPath))
            return null;
        try {
            const raw = JSON.parse(readFileSync(this.indexPath, 'utf8'));
            if (!Array.isArray(raw?.plans))
                return null;
            return raw.plans
                .filter((item) => Boolean(item && typeof item === 'object' && item.planId))
                .map((item) => ({ ...item, sessionId: item.sessionId ?? null, task: displayTask(String(item.task ?? '')) }));
        }
        catch {
            return null;
        }
    }
    rebuildIndex() {
        const entries = [];
        try {
            if (!existsSync(this.dir))
                return entries;
            for (const name of readdirSync(this.dir)) {
                if (!name.endsWith('.json') || name === 'index.json')
                    continue;
                try {
                    const raw = JSON.parse(readFileSync(join(this.dir, name), 'utf8'));
                    const parsed = planFromFile(raw);
                    if (!parsed.ok)
                        continue;
                    entries.push(this.entryOf(parsed.value));
                }
                catch {
                    // 单个文件坏了就跳过，不连累其它计划
                }
            }
        }
        catch {
            return entries;
        }
        this.writeIndex(entries);
        return entries;
    }
    entryOf(plan) {
        const progress = planProgress(plan);
        return {
            planId: plan.planId,
            sessionId: plan.sessionId,
            task: displayTask(plan.intent || plan.task).slice(0, 80),
            state: plan.state,
            done: progress.done,
            total: progress.total,
            updatedAt: plan.updatedAt,
        };
    }
    updateIndex(plan) {
        const entries = this.indexCache ?? this.readIndex() ?? [];
        const next = entries.filter((item) => item.planId !== plan.planId);
        next.push(this.entryOf(plan));
        next.sort((a, b) => b.updatedAt - a.updatedAt);
        this.indexCache = next;
        this.writeIndex(next);
    }
    writeIndex(entries) {
        try {
            mkdirSync(this.dir, { recursive: true });
            const temp = `${this.indexPath}.tmp-${process.pid}`;
            writeFileSync(temp, `${JSON.stringify({ version: 9, savedAt: this.now(), plans: entries.slice(0, 200) }, null, 1)}\n`, 'utf8');
            renameSync(temp, this.indexPath);
        }
        catch {
            // 索引写失败只影响列表速度，下一次保存会重建
        }
    }
    stats() {
        try {
            if (!existsSync(this.dir))
                return { plans: 0, bytes: 0 };
            let bytes = 0;
            let plans = 0;
            for (const name of readdirSync(this.dir)) {
                if (!name.endsWith('.json'))
                    continue;
                const size = statSync(join(this.dir, name)).size;
                bytes += size;
                if (name !== 'index.json')
                    plans += 1;
            }
            return { plans, bytes };
        }
        catch {
            return { plans: 0, bytes: 0 };
        }
    }
}
