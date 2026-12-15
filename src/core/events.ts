import { createHash } from 'node:crypto';
import type { PlanEvent, PlanV12 } from './types.js';

export interface PlanEventMeta {
  readonly operator?: string;
  readonly reason?: string;
  readonly before?: string;
  readonly after?: string;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * 事件内容规范序列化：字段顺序固定，保证同一事件在任何机器上哈希一致。
 * 旧事件没有 seq/hash，读取时保持原样，不伪造链。
 */
export function canonicalEventPayload(ev: PlanEvent): string {
  return JSON.stringify({
    seq: ev.seq ?? null,
    timestamp: ev.timestamp,
    kind: ev.kind,
    text: ev.text,
    operator: ev.operator ?? null,
    reason: ev.reason ?? null,
    before: ev.before ?? null,
    after: ev.after ?? null,
  });
}

/** 计算下一条事件的哈希：sha256(prevHash + '\n' + 规范化内容)。 */
export function hashPlanEvent(event: Omit<PlanEvent, 'hash' | 'prevHash'>, prevHash: string): string {
  return sha256(`${prevHash}\n${canonicalEventPayload(event as PlanEvent)}`);
}

/**
 * 只追加事件：不截断历史（修复旧版只留 40 条的问题），并给新事件加上序号与哈希链。
 * 旧计划最后一条没有哈希时，以 genesis 作为链起点；旧事件本身仍可读。
 */
export function appendPlanEvent(
  plan: PlanV12,
  kind: PlanEvent['kind'],
  text: string,
  meta: PlanEventMeta = {},
  at: number = Date.now(),
): PlanV12 {
  // 开关关闭时严格回落旧行为：只保留最近 40 条、不加序号/哈希链。
  if (plan.foundation && plan.foundation.switches.appendOnlyEvents === false) {
    const legacyEvent: PlanEvent = {
      timestamp: at,
      kind,
      text,
      ...(meta.operator !== undefined ? { operator: meta.operator } : {}),
      ...(meta.reason !== undefined ? { reason: meta.reason } : {}),
      ...(meta.before !== undefined ? { before: meta.before } : {}),
      ...(meta.after !== undefined ? { after: meta.after } : {}),
    };
    const events = [...plan.events, legacyEvent].slice(-40);
    return { ...plan, events, updatedAt: Date.now() };
  }
  const events = appendEventList(plan.events, kind, text, meta, at);
  return { ...plan, events, updatedAt: Date.now() };
}

export function appendEventList(
  existing: readonly PlanEvent[],
  kind: PlanEvent['kind'],
  text: string,
  meta: PlanEventMeta = {},
  at: number = Date.now(),
): PlanEvent[] {
  const last = existing.length > 0 ? existing[existing.length - 1] : undefined;
  const prevHash = last?.hash ?? 'genesis';
  const seq = (last?.seq ?? 0) + 1;
  const base: Omit<PlanEvent, 'hash' | 'prevHash'> = {
    timestamp: at,
    seq,
    kind,
    text,
    ...(meta.operator !== undefined ? { operator: meta.operator } : {}),
    ...(meta.reason !== undefined ? { reason: meta.reason } : {}),
    ...(meta.before !== undefined ? { before: meta.before } : {}),
    ...(meta.after !== undefined ? { after: meta.after } : {}),
  };
  const hash = hashPlanEvent(base, prevHash);
  return [...existing, { ...base, prevHash, hash }];
}

/**
 * 校验哈希链：只校验带 hash 的事件（旧计划前缀没有链，视为历史兼容），
 * 任一环断裂立即指出位置。
 */
export function verifyEventChain(events: readonly PlanEvent[]): {
  readonly ok: boolean;
  readonly hashedCount: number;
  readonly brokenAt?: number;
  readonly reason?: string;
} {
  let checked = 0;
  let expectedPrev: string | undefined;
  let expectedSeq: number | undefined;
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    if (!ev || typeof ev.hash !== 'string' || ev.hash.length === 0) continue;
    if (expectedPrev !== undefined) {
      if (ev.prevHash !== expectedPrev) {
        return { ok: false, hashedCount: checked, brokenAt: i, reason: 'prevHash 与上一条事件哈希不一致' };
      }
      if (expectedSeq !== undefined && ev.seq !== expectedSeq) {
        return { ok: false, hashedCount: checked, brokenAt: i, reason: '事件序号不连续' };
      }
    }
    const expectedHash = hashPlanEvent(
      {
        timestamp: ev.timestamp,
        ...(ev.seq !== undefined ? { seq: ev.seq } : {}),
        kind: ev.kind,
        text: ev.text,
        ...(ev.operator !== undefined ? { operator: ev.operator } : {}),
        ...(ev.reason !== undefined ? { reason: ev.reason } : {}),
        ...(ev.before !== undefined ? { before: ev.before } : {}),
        ...(ev.after !== undefined ? { after: ev.after } : {}),
      },
      ev.prevHash ?? 'genesis',
    );
    if (expectedHash !== ev.hash) {
      return { ok: false, hashedCount: checked, brokenAt: i, reason: '事件内容与哈希不一致（疑似被改写）' };
    }
    checked += 1;
    expectedPrev = ev.hash;
    expectedSeq = ev.seq !== undefined ? ev.seq + 1 : undefined;
  }
  return { ok: true, hashedCount: checked };
}

/** 把链校验结果摘要写进计划地基状态（只读展示，不修复证据）。 */
export function eventsIntegrityOf(events: readonly PlanEvent[]): {
  readonly chained: boolean;
  readonly firstEventAt?: number;
  readonly lastHash?: string;
} {
  const hashed = events.filter((e) => typeof e.hash === 'string');
  const check = verifyEventChain(events);
  const last = events.length > 0 ? events[events.length - 1] : undefined;
  return {
    chained: hashed.length > 0 && check.ok,
    ...(hashed[0]?.timestamp !== undefined ? { firstEventAt: hashed[0].timestamp } : {}),
    ...(last?.hash !== undefined ? { lastHash: last.hash } : {}),
  };
}
