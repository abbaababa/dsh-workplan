import { randomBytes } from 'node:crypto';
export function asPlanId(raw) {
    return raw;
}
export function asUnitId(raw) {
    return raw;
}
export function asSessionId(raw) {
    return raw;
}
export function asFactorId(raw) {
    return raw;
}
export function makePlanId() {
    const timePart = Date.now().toString(36).slice(-6);
    const randPart = randomBytes(2).toString('hex');
    return `wp12-${timePart}-${randPart}`;
}
export function makeUnitId(index) {
    return `U${index + 1}`;
}
export function makeFactorId(index) {
    return `F${index + 1}`;
}
export function clampInt(value, fallback, min, max) {
    const n = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(n))
        return fallback;
    return Math.max(min, Math.min(max, Math.floor(n)));
}
export function safeStr(value, fallback = '') {
    if (typeof value === 'string')
        return value.trim();
    if (value === null || value === undefined)
        return fallback;
    return String(value).trim();
}
