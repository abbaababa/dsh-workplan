// 标识生成（9.1.0 第二次全量重写）。
import { createHash, randomBytes } from 'node:crypto';
/** 内容指纹：同样输入永远同样 id（缓存键、去重） */
export function stableId(input, length = 12) {
    return createHash('sha256').update(input, 'utf8').digest('hex').slice(0, length);
}
/** 计划 id：wp-<时间 base36>-<随机 4 位>，人可读、可排序、不撞车 */
export function newPlanId(now = Date.now()) {
    const time = Math.max(0, Math.floor(now)).toString(36);
    return `wp-${time}-${randomBytes(2).toString('hex')}`;
}
export function subtaskId(index) {
    return `T${Math.max(1, Math.floor(index))}`;
}
export function nextSubtaskId(existing) {
    let max = 0;
    for (const id of existing) {
        const match = /^T(\d+)$/.exec(id);
        if (match)
            max = Math.max(max, Number(match[1]));
    }
    return subtaskId(max + 1);
}
export function acceptanceId(index) {
    return `A${Math.max(1, Math.floor(index))}`;
}
/** 防回显暗号：每个子任务一枚 */
export function newNonce() {
    return randomBytes(5).toString('hex').toUpperCase();
}
export function messageKey(sessionId, messageId) {
    return stableId(`${sessionId}::msg::${messageId}`, 32);
}
