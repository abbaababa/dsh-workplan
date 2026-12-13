// 11.3.0 持久化层：原子写入、统一真实进度（含归并）、旧档无损加载。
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
import type { EffortLevel, Plan10, WorkNode } from './types.js';
import { EFFORT_LEVELS, ENGINE_VERSION, SCHEMA_VERSION, isRecord, numOf } from './types.js';
import { planProgress } from './plan.js';

export interface PlanIndexRow {
  planId: string;
  sessionId: string;
  state: string;
  task: string;
  updatedAt: number;
  done: number;
  total: number;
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

const TERMINAL: ReadonlySet<string> = new Set(['done', 'cancelled']);
const MAX_INDEX_ROWS = 200;
let writeSeq = 0;

function readJson<T>(path: string): T | null {
  try {
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch {
    return null;
  }
}

/** 原子写：带单调递增序号避免同一毫秒并发写入临时文件冲突 */
function atomicWrite(path: string, body: string): void {
  writeSeq = (writeSeq + 1) % 1_000_000;
  const temp = `${path}.tmp-${process.pid}-${Date.now()}-${writeSeq}`;
  writeFileSync(temp, body, 'utf8');
  renameSync(temp, path);
}

function isPlan(value: unknown): value is Plan10 {
  if (!isRecord(value)) return false;
  return typeof value.planId === 'string' && Array.isArray(value.nodes) && typeof value.state === 'string';
}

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
  };
}

function rowFromPlan(plan: Plan10): PlanIndexRow {
  const progress = planProgress(plan);
  return {
    planId: plan.planId,
    sessionId: plan.sessionId,
    state: plan.state,
    task: plan.task.slice(0, 200),
    updatedAt: plan.updatedAt,
    done: progress.done,
    total: progress.total,
  };
}

function normalizeEffort(value: unknown): EffortLevel {
  if (value === 'light') return 'low';
  if (value === 'heavy') return 'high';
  if (value === 'critical') return 'max';
  return typeof value === 'string' && (EFFORT_LEVELS as readonly string[]).includes(value)
    ? (value as EffortLevel)
    : 'medium';
}

function normalizePlan(plan: Plan10): Plan10 {
  plan.engineVersion = typeof plan.engineVersion === 'string' && plan.engineVersion ? plan.engineVersion : ENGINE_VERSION;
  plan.requirements = Array.isArray(plan.requirements) ? plan.requirements : [];
  for (const node of plan.nodes as WorkNode[]) {
    node.steps = Array.isArray(node.steps) ? node.steps : [];
    node.effort = normalizeEffort(node.effort);
    node.effortReason = typeof node.effortReason === 'string' && node.effortReason ? node.effortReason : '旧计划加载：按原状态继续';
    node.effortSource = node.effortSource ?? 'fallback';
    node.covers = Array.isArray(node.covers) ? node.covers : [];
    node.acceptance = Array.isArray(node.acceptance)
      ? node.acceptance.map((item, index) => ({
          id: typeof item.id === 'string' && item.id ? item.id : `A${index + 1}`,
          text: String(item.text ?? ''),
          ...(item.check ? { check: item.check } : {}),
        }))
      : [];
    const acceptanceText = node.acceptance.map((item) => item.text).join(' ');
    if (
      node.readOnly &&
      /([\\/]|\.[A-Za-z0-9]{1,8}$)/.test(node.deliverable.trim()) === false &&
      /(文件存在|生成文件|写入文件|保存到|落盘|输出文件)/.test(`${node.deliverable} ${acceptanceText}`)
    ) {
      node.readOnly = false;
      node.effortReason = `${node.effortReason}；旧计划只读与文件验收冲突，加载时改为可写`;
    }
  }
  return plan;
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

  ensure(): void {
    mkdirSync(this.plansDir, { recursive: true });
  }

  private planPath(planId: string): string {
    return join(this.plansDir, `${planId}.json`);
  }

  private eventPath(planId: string): string {
    return join(this.plansDir, `${planId}.events.jsonl`);
  }

  save(plan: Plan10): void {
    this.ensure();
    plan.updatedAt = Date.now();
    atomicWrite(this.planPath(plan.planId), JSON.stringify(plan));
    this.updateIndex(plan);
    if (plan.sessionId) this.setSessionPlan(plan.sessionId, plan.planId);
  }

  load(planId: string): Plan10 | null {
    const parsed = readJson<unknown>(this.planPath(planId));
    return isPlan(parsed) ? normalizePlan(parsed) : null;
  }

  loadBySession(sessionId: string): Plan10 | null {
    const planId = this.sessionPlan(sessionId);
    return planId ? this.load(planId) : null;
  }

  index(): PlanIndex {
    const parsed = readJson<unknown>(this.indexPath);
    if (!isRecord(parsed) || !Array.isArray(parsed.plans)) {
      return { version: SCHEMA_VERSION, savedAt: 0, plans: [] };
    }
    const rawRows = parsed.plans.filter(isIndexRow);
    const plans = rawRows.map((raw) => {
      const row = baseRow(raw);
      if (typeof raw.total === 'number' && Number.isFinite(raw.total)) {
        return {
          ...row,
          done: numOf(raw.done, 0),
          total: numOf(raw.total, 0),
        };
      }
      const plan = this.load(row.planId);
      if (!plan) return { ...row, done: 0, total: 0 };
      const progress = planProgress(plan);
      return {
        ...row,
        done: progress.done,
        total: progress.total,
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
    if (index.plans.length > MAX_INDEX_ROWS) index.plans = index.plans.slice(-MAX_INDEX_ROWS);
    atomicWrite(this.indexPath, JSON.stringify(index));
  }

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
    if (state.sessions[sessionId] === planId) return;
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

  appendEvent(planId: string, event: Record<string, unknown>): void {
    try {
      appendFileSync(this.eventPath(planId), `${JSON.stringify({ at: Date.now(), ...event })}\n`, 'utf8');
    } catch {
      // ignore
    }
  }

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
        // skip broken line
      }
    }
    return events;
  }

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
