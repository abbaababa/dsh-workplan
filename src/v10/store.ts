// 持久化层：计划 JSON + 索引 + 会话当前计划 + 事件流。
//
// 目录（默认 ~/.dsh/workplan/v11/）：
//   plans/<planId>.json          计划本体（唯一事实来源）
//   plans/<planId>.events.jsonl  事件流（只追加，失败不影响主流程）
//   plans/index.json             计划索引（最多保留最近 200 条）
//   session-state.json           会话 → 当前计划号
//
// 写入原则：
//   1) 先写临时文件再 rename，崩溃时不破坏旧档；
//   2) 读失败返回 null/空，不把坏档当空档覆盖；
//   3) 索引只是缓存，读不到就从计划文件补齐，绝不因为索引坏了丢计划。

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Plan10 } from './types.js';
import { SCHEMA_VERSION, isRecord, numOf } from './types.js';
import { migrateLegacyPlan } from './migration.js';

/** 索引行：看板列表只读这些字段，避免每次轮询都加载完整计划 */
export interface PlanIndexRow {
  planId: string;
  sessionId: string;
  state: string;
  task: string;
  updatedAt: number;
  done: number;
  total: number;
  legacy?: boolean;
}

export interface PlanIndex {
  version: number;
  savedAt: number;
  plans: PlanIndexRow[];
}

export interface SessionState {
  version: number;
  sessions: Record<string, string>;
}

/** 终态：不再出现在“活计划”列表里 */
const TERMINAL: ReadonlySet<string> = new Set(['done', 'cancelled']);

/** 索引行只保留足够标识的字段，最多 200 条 */
const MAX_INDEX_ROWS = 200;

function readJson<T>(path: string): T | null {
  try {
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch {
    return null;
  }
}

/** 原子写：临时文件与目标同目录，rename 是原子的 */
function atomicWrite(path: string, body: string): void {
  const temp = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(temp, body, 'utf8');
  renameSync(temp, path);
}

/** 计划的最低可加载条件；字段不全的旧档交给迁移层，不在这里猜 */
function isPlan(value: unknown): value is Plan10 {
  if (!isRecord(value)) return false;
  return typeof value.planId === 'string' && Array.isArray(value.nodes) && typeof value.state === 'string';
}

/**
 * 索引行只要求 planId：其它字段缺失时归一成空值，
 * 保证旧索引/半截索引不会让列表整段消失，也不会让读取抛错。
 */
function isIndexRow(value: unknown): value is Record<string, unknown> & { planId: string } {
  return isRecord(value) && typeof value.planId === 'string' && value.planId.length > 0;
}

function baseRow(row: Record<string, unknown> & { planId: string }): PlanIndexRow {
  return {
    planId: row.planId,
    sessionId: typeof row.sessionId === 'string' ? row.sessionId : '',
    state: typeof row.state === 'string' ? row.state : '',
    task: typeof row.task === 'string' ? row.task : '',
    updatedAt:
      typeof row.updatedAt === 'number' && Number.isFinite(row.updatedAt) ? row.updatedAt : 0,
    done: 0,
    total: -1,
    ...(row.legacy === true ? { legacy: true } : {}),
  };
}

function rowFromPlan(plan: Plan10): PlanIndexRow {
  return {
    planId: plan.planId,
    sessionId: plan.sessionId,
    state: plan.state,
    task: plan.task.slice(0, 200),
    updatedAt: plan.updatedAt,
    done: plan.nodes.filter((node) => node.state === 'done').length,
    total: plan.nodes.length,
    legacy: plan.legacy === true,
  };
}

export class Store10 {
  readonly dir: string;
  readonly plansDir: string;
  readonly indexPath: string;
  readonly sessionPath: string;

  constructor(dir?: string) {
    this.dir = dir ?? join(homedir(), '.dsh', 'workplan', 'v11');
    this.plansDir = join(this.dir, 'plans');
    this.indexPath = join(this.plansDir, 'index.json');
    this.sessionPath = join(this.dir, 'session-state.json');
    this.ensure();
  }

  /** 只创建本插件自己的目录，不碰用户的其它目录 */
  ensure(): void {
    mkdirSync(this.plansDir, { recursive: true });
  }

  private planPath(planId: string): string {
    return join(this.plansDir, `${planId}.json`);
  }

  private eventPath(planId: string): string {
    return join(this.plansDir, `${planId}.events.jsonl`);
  }

  /** 保存计划：更新 updatedAt → 写计划 → 更新索引 → 绑定会话 */
  save(plan: Plan10): void {
    this.ensure();
    plan.updatedAt = Date.now();
    atomicWrite(this.planPath(plan.planId), JSON.stringify(plan));
    this.updateIndex(plan);
    if (plan.sessionId) this.setSessionPlan(plan.sessionId, plan.planId);
  }

  /** 读取计划；不存在/损坏/结构不对都返回 null，绝不返回半个计划 */
  load(planId: string): Plan10 | null {
    const parsed = readJson<unknown>(this.planPath(planId));
    return isPlan(parsed) ? parsed : null;
  }

  loadBySession(sessionId: string): Plan10 | null {
    const planId = this.sessionPlan(sessionId);
    return planId ? this.load(planId) : null;
  }

  /** 读索引；索引缺失/损坏时返回空索引，不抛错 */
  index(): PlanIndex {
    const parsed = readJson<unknown>(this.indexPath);
    if (!isRecord(parsed) || !Array.isArray(parsed.plans)) {
      return { version: SCHEMA_VERSION, savedAt: 0, plans: [] };
    }
    const rawRows = parsed.plans.filter(isIndexRow);
    const plans = rawRows.map((raw) => {
      const row = baseRow(raw);
      // 新索引自带 done/total/legacy；旧索引没有就按需读一次计划文件补齐
      if (typeof raw.total === 'number' && Number.isFinite(raw.total)) {
        return {
          ...row,
          done: numOf(raw.done, 0),
          total: numOf(raw.total, 0),
          legacy: row.legacy === true,
        };
      }
      const plan = this.load(row.planId);
      if (!plan) return { ...row, done: 0, total: 0, legacy: row.legacy === true };
      return {
        ...row,
        done: plan.nodes.filter((node) => node.state === 'done').length,
        total: plan.nodes.length,
        legacy: plan.legacy === true,
      };
    });
    return {
      version: typeof parsed.version === 'number' ? parsed.version : SCHEMA_VERSION,
      savedAt: typeof parsed.savedAt === 'number' ? parsed.savedAt : 0,
      plans,
    };
  }

  list(): PlanIndexRow[] {
    return this.index().plans;
  }

  private updateIndex(plan: Plan10): void {
    const index = this.index();
    const row = rowFromPlan(plan);
    const existing = index.plans.findIndex((item) => item.planId === plan.planId);
    if (existing >= 0) index.plans[existing] = row;
    else index.plans.push(row);
    index.version = SCHEMA_VERSION;
    index.savedAt = Date.now();
    // 只裁索引，计划文件本身不删，避免误删用户数据
    if (index.plans.length > MAX_INDEX_ROWS) index.plans = index.plans.slice(-MAX_INDEX_ROWS);
    atomicWrite(this.indexPath, JSON.stringify(index));
  }

  /** 某会话的活计划（非终态），按更新时间倒序；读不到的计划文件直接跳过 */
  liveForSession(sessionId: string): Plan10[] {
    const rows = this.index()
      .plans.filter((row) => row.sessionId === sessionId && !TERMINAL.has(row.state))
      .sort((left, right) => right.updatedAt - left.updatedAt);
    const plans: Plan10[] = [];
    for (const row of rows) {
      const plan = this.load(row.planId);
      if (plan && !TERMINAL.has(plan.state)) plans.push(plan);
    }
    return plans;
  }

  sessionPlan(sessionId: string): string | null {
    const state = readJson<unknown>(this.sessionPath);
    if (!isRecord(state) || !isRecord(state.sessions)) return null;
    const planId = state.sessions[sessionId];
    return typeof planId === 'string' && planId.length > 0 ? planId : null;
  }

  setSessionPlan(sessionId: string, planId: string): void {
    const state = this.readSessionState();
    state.sessions[sessionId] = planId;
    atomicWrite(this.sessionPath, JSON.stringify(state));
  }

  clearSessionPlan(sessionId: string): void {
    const state = this.readSessionState();
    if (!state.sessions[sessionId]) return;
    delete state.sessions[sessionId];
    atomicWrite(this.sessionPath, JSON.stringify(state));
  }

  private readSessionState(): SessionState {
    const parsed = readJson<unknown>(this.sessionPath);
    if (!isRecord(parsed) || !isRecord(parsed.sessions)) {
      return { version: SCHEMA_VERSION, sessions: {} };
    }
    const sessions: Record<string, string> = {};
    for (const [sessionId, planId] of Object.entries(parsed.sessions)) {
      if (typeof planId === 'string' && planId) sessions[sessionId] = planId;
    }
    return { version: SCHEMA_VERSION, sessions };
  }

  /** 事件流只追加；写失败不影响主流程，计划 JSON 才是事实来源 */
  appendEvent(planId: string, event: Record<string, unknown>): void {
    try {
      appendFileSync(this.eventPath(planId), `${JSON.stringify({ at: Date.now(), ...event })}\n`, 'utf8');
    } catch {
      // 事件流失败不影响主流程
    }
  }

  /** 读事件流；坏行跳过，不因为一行坏数据丢整条流 */
  events(planId: string): Array<Record<string, unknown>> {
    let text: string;
    try {
      text = readFileSync(this.eventPath(planId), 'utf8');
    } catch {
      return [];
    }
    const events: Array<Record<string, unknown>> = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as unknown;
        if (isRecord(parsed)) events.push(parsed);
      } catch {
        // 跳过坏行
      }
    }
    return events;
  }

  /** 把 9.1.0 旧档导入 v11；已存在的不覆盖；返回导入数量 */
  importLegacy(sourceDir: string): number {
    if (!existsSync(sourceDir)) return 0;
    let imported = 0;
    try {
      for (const name of readdirSync(sourceDir)) {
        if (!name.endsWith('.json') || name === 'index.json') continue;
        const planId = name.replace(/\.json$/, '');
        // 已有同名计划（无论新旧）就不动，避免覆盖用户在用的数据
        if (this.load(planId)) continue;
        const parsed = readJson<unknown>(join(sourceDir, name));
        const migrated = migrateLegacyPlan(parsed);
        if (!migrated) continue;
        this.save(migrated);
        imported += 1;
      }
    } catch {
      return imported;
    }
    return imported;
  }

  /** 只读巡检：计划文件数、坏档数、可加载计划号；用于诊断，不改任何文件 */
  diagnostics(): { files: number; broken: number; planIds: string[] } {
    try {
      const files = readdirSync(this.plansDir).filter(
        (name) => name.endsWith('.json') && name !== 'index.json',
      );
      const planIds: string[] = [];
      let broken = 0;
      for (const file of files) {
        const planId = file.replace(/\.json$/, '');
        const plan = this.load(planId);
        if (plan) planIds.push(planId);
        else broken += 1;
      }
      return { files: files.length, broken, planIds };
    } catch {
      return { files: 0, broken: 0, planIds: [] };
    }
  }
}
