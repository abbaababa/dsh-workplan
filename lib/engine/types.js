// 11.5.0 核心契约：严格收尾（429 原地热唤醒 / 严防崩溃跳过）→ 终端车道装配防重 → 精化语义合并 → 严格验真对账。
//
// 11.5.0 架构原则：
//   1) 所有核心类型集中在此文件，保证上下层依赖严格单向无环；
//   2) schemaVersion 维持 11，确保旧计划与现有网页看板完全兼容；
//   3) 失败分类明确区分“限流/网络拥堵（不升档、不扣返修、原地热唤醒）”与“质量缺口”及“致命不可恢复故障”；
//   4) 数据流自动拓扑 + 隔离沙盒 + 终端车道装配 + 精化事实融合 + 信息守恒审稿 + 严格单调对账；
//   5) 原生对接 DSH 0.3.0-rc.1 tools.guard、sendMessage 热续跑与生命周期对账。
/** schema 版本号；11.5.0 沿用 11，兼容现有看板与旧档 */
export const SCHEMA_VERSION = 11;
/** 引擎版本：写进计划，标识本次规划与执行所用的引擎版本 */
export const ENGINE_VERSION = '11.5.0';
/* ───────────────────────── 默认值与上限 ───────────────────────── */
/** 真实用量统计下（含子代理全步数），默认总计费预算给足 60 万，预留 3 万 */
export const DEFAULT_BUDGET = {
    maxNodes: 48,
    maxRequests: 120,
    maxTokens: 600_000,
    reserveTokens: 30_000,
};
export const MAX_PACKAGES = 16;
export const MAX_NODES_PER_PACKAGE = 9;
export const MIN_LANES = 2;
export const MAX_LANES = 8;
export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
export const TASK_KINDS = ['code', 'data', 'doc', 'analysis', 'mixed'];
export const WORKLOADS = ['small', 'medium', 'large'];
/* ───────────────────────── 宽容解析工具 ───────────────────────── */
export function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
export function textOf(value) {
    return typeof value === 'string' ? value.trim() : '';
}
export function numOf(value, fallback, min = 0, max = Number.MAX_SAFE_INTEGER) {
    if (typeof value !== 'number' || !Number.isFinite(value))
        return fallback;
    return Math.min(max, Math.max(min, Math.floor(value)));
}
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
export function oneOf(value, allowed, fallback) {
    return typeof value === 'string' && allowed.includes(value) ? value : fallback;
}
