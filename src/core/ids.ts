import { randomBytes } from 'node:crypto';

declare const PLAN_BRAND: unique symbol;
declare const UNIT_BRAND: unique symbol;
declare const SESSION_BRAND: unique symbol;
declare const FACTOR_BRAND: unique symbol;

export type PlanId = string & { readonly [PLAN_BRAND]: true };
export type UnitId = string & { readonly [UNIT_BRAND]: true };
export type SessionId = string & { readonly [SESSION_BRAND]: true };
export type FactorId = string & { readonly [FACTOR_BRAND]: true };

export function asPlanId(raw: string): PlanId {
  return raw as PlanId;
}

export function asUnitId(raw: string): UnitId {
  return raw as UnitId;
}

export function asSessionId(raw: string): SessionId {
  return raw as SessionId;
}

export function asFactorId(raw: string): FactorId {
  return raw as FactorId;
}

export function makePlanId(): PlanId {
  const timePart = Date.now().toString(36).slice(-6);
  const randPart = randomBytes(2).toString('hex');
  return `wp12-${timePart}-${randPart}` as PlanId;
}

export function makeUnitId(index: number): UnitId {
  return `U${index + 1}` as UnitId;
}

export function makeFactorId(index: number): FactorId {
  return `F${index + 1}` as FactorId;
}

export function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

export function safeStr(value: unknown, fallback = ''): string {
  if (typeof value === 'string') return value.trim();
  if (value === null || value === undefined) return fallback;
  return String(value).trim();
}
