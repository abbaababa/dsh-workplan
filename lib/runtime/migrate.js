import { DEFAULT_FOUNDATION_SETTINGS, normalizeFoundationSettings } from './foundation.js';
const REQUIRED_ARRAYS = ['units', 'factors', 'events', 'blackboard'];
export function migratePlanRecord(input, now = Date.now()) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw new Error('迁移失败：计划记录不是对象');
    }
    let plan = { ...input };
    const applied = [];
    const notes = [];
    if (plan.schemaVersion !== 12) {
        plan = { ...plan, schemaVersion: 12 };
        applied.push('schemaVersion->12');
    }
    for (const key of REQUIRED_ARRAYS) {
        const rec = plan;
        if (!Array.isArray(rec[key])) {
            rec[key] = [];
            applied.push(`ensure-${key}-array`);
        }
    }
    if (!plan.foundation) {
        // 旧计划没有 foundation：登记兼容层并显式关闭新能力，保持旧行为。
        const legacySwitches = {
            ...DEFAULT_FOUNDATION_SETTINGS,
            planIsolation: 'off',
            provenance: false,
            userModelPolicy: false,
            clarificationDecisionLog: false,
            appendOnlyEvents: false,
            shadowUsdLedger: false,
            allowFreeBackupSwitch: false,
            assertionAudit: false,
            evidenceLedger: false,
        };
        plan = {
            ...plan,
            foundation: {
                switches: legacySwitches,
                effortMode: 'adaptive',
                subtaskEfforts: [],
                clarificationLog: [],
                artifacts: [],
            },
        };
        applied.push('foundation.legacy-compat(switches off)');
        notes.push('旧计划没有 foundation：补登记兼容层并显式关闭新能力，保持旧行为；未编造用户模型、工作目录、证据账本或终审记录。');
    }
    else {
        const normalized = normalizeFoundationSettings(plan.foundation.switches);
        plan = {
            ...plan,
            foundation: {
                ...plan.foundation,
                switches: normalized,
                effortMode: normalized.effortMode,
            },
        };
        applied.push('foundation.switches normalized');
    }
    plan = { ...plan, updatedAt: now };
    return { plan, applied, notes };
}
/** 迁移前后数据完整性检查：返回旧记录顶层字段中“丢失或被删除”的键列表（新增顶层键不算丢失）。 */
export function lostTopLevelKeys(before, after) {
    if (!before || typeof before !== 'object' || Array.isArray(before))
        return [];
    if (!after || typeof after !== 'object' || Array.isArray(after))
        return Object.keys(before);
    const beforeRec = before;
    const afterRec = after;
    return Object.keys(beforeRec).filter((k) => Object.prototype.hasOwnProperty.call(afterRec, k) === false);
}
