// 11.2.0 ID 工具：稳定、可读、不撞车。
import { createHash, randomBytes } from 'node:crypto';
export function stableId(text) {
    return createHash('sha256').update(String(text)).digest('hex').slice(0, 12);
}
export function newPlanId(now = Date.now()) {
    const time = Math.max(0, Math.floor(now)).toString(36).slice(-6);
    const rand = randomBytes(3).toString('hex').slice(0, 4);
    return `wp-${time}-${rand}`;
}
export function packageId(index) {
    return `P${index}`;
}
export function laneId(packageIndex, laneIndex) {
    return `L${packageIndex}.${laneIndex}`;
}
export function mergeId(packageIndex) {
    return `M${packageIndex}`;
}
export function acceptanceId(index) {
    return `A${index}`;
}
export function newNonce() {
    return randomBytes(5).toString('hex').toUpperCase();
}
export function nextAcceptanceId(existing) {
    let max = 0;
    for (const id of existing) {
        const match = /^A(\d+)$/.exec(id);
        const digits = match?.[1];
        if (digits)
            max = Math.max(max, Number(digits));
    }
    return acceptanceId(max + 1);
}
