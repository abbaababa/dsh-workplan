// 10.1.0 核心契约：计划、节点、预算、证据、展开配置。
//
// 本文件是 v11 schema 的唯一事实来源。三条底线：
//   1) 字段只增不减：旧档缺字段由迁移层补默认，运行期不假设可选字段一定存在；
//   2) 非法值不猜：解析/校验失败就报错，不把错数据“修”成合法值；
//   3) 类型即文档：调用方只看这里就能知道一个节点的全部状态与预算含义。
//
// 与 9.1.0 的根本差别：旧版是扁平的 Subtask 列表；新版用 kind（package/lane/merge）
// 加 parentId 表达“工作包 → 并行车道 → 归并”的两级结构，且仍然存成一个扁平数组，
// 方便持久化、图算法与回放。
/** v11 schema 版本号；旧档升级后固定写这个值 */
export const SCHEMA_VERSION = 11;
export const DEFAULT_FANOUT_CONFIG = {
    minSpeedup: 1.5,
    minFailureGain: 0.3,
    minCoverageGain: 0.1,
    maxOverheadRatio: 0.35,
    maxLanes: 6,
    stepMs: 2000,
};
export const DEFAULT_BUDGET = {
    maxNodes: 24,
    maxRequests: 40,
    maxTokens: 120_000,
    reserveTokens: 18_000,
};
/** 每个包最多展开出多少节点（lane + merge）；超过就拒绝展开，绝不静默截断 */
export const MAX_NODES_PER_PACKAGE = 8;
/** 一次计划最多多少个顶层 package */
export const MAX_PACKAGES = 6;
/** 一次展开最少/最多车道 */
export const MIN_LANES = 2;
export const MAX_LANES = 6;
export const AXES = [
    'source',
    'component',
    'section',
    'scenario',
    'dataset',
    'question',
    'batch',
    'none',
];
export const EFFORT_TIERS = ['light', 'heavy', 'critical'];
export const TASK_KINDS = ['code', 'data', 'doc', 'analysis', 'mixed'];
export const WORKLOADS = ['small', 'medium', 'large'];
/* ───────────────────────── 宽容解析工具 ───────────────────────── */
/** 普通对象判定：排除 null 与数组 */
export function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
/** 取字符串并 trim；其它类型一律当空串，避免把数字/对象塞进文本字段 */
export function textOf(value) {
    return typeof value === 'string' ? value.trim() : '';
}
/** 取整数并夹在 [min,max]；非有限数字回退 fallback（fallback 本身不夹） */
export function numOf(value, fallback, min = 0, max = Number.MAX_SAFE_INTEGER) {
    if (typeof value !== 'number' || !Number.isFinite(value))
        return fallback;
    return Math.min(max, Math.max(min, Math.floor(value)));
}
/** 宽容布尔：true/1/yes/on 为真，false/0/no/off/空串为假，其他回退 */
export function boolOf(value, fallback) {
    if (typeof value === 'boolean')
        return value;
    if (typeof value === 'number')
        return Number.isFinite(value) ? value !== 0 : fallback;
    if (typeof value === 'string') {
        const clean = value.trim().toLowerCase();
        if (clean === 'true' || clean === '1' || clean === 'yes' || clean === 'on')
            return true;
        if (clean === 'false' || clean === '0' || clean === 'no' || clean === 'off' || clean === '')
            return false;
    }
    return fallback;
}
/** 枚举归一：只接受白名单内的字符串，否则回退 */
export function oneOf(value, allowed, fallback) {
    return typeof value === 'string' && allowed.includes(value) ? value : fallback;
}
