// 结构化输出解析（9.1.0 重写，替代 9.0.0 的 protocol/ 六件套）。
//
// 纪律：
//   1. 只认"最后一个能解析的 JSON"（模型常把示例放前面、答案放后面）。
//   2. 字段类型不对一律按"没有"处理，绝不把字符串当数字、把对象当数组。
//   3. 解析失败必须能被调用方看见（返回 null），不许静默生成半个对象。
import { extractJson } from '../core/text.js';
/** 解析成对象；不是对象（数组/标量）同样返回 null */
export function parseJsonObject(text) {
    const raw = extractJson(text);
    if (!raw)
        return null;
    try {
        const value = JSON.parse(raw);
        if (!value || typeof value !== 'object' || Array.isArray(value))
            return null;
        return value;
    }
    catch {
        return null;
    }
}
/** 解析成数组 */
export function parseJsonArray(text) {
    const raw = extractJson(text);
    if (!raw)
        return null;
    try {
        const value = JSON.parse(raw);
        return Array.isArray(value) ? value : null;
    }
    catch {
        return null;
    }
}
export function readString(value, maxLength = 2_000) {
    if (typeof value !== 'string')
        return null;
    const text = value.trim();
    if (!text)
        return null;
    return text.length <= maxLength ? text : text.slice(0, maxLength);
}
export function readNumber(value, fallback = 0) {
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}
export function readBoolean(value, fallback = false) {
    return typeof value === 'boolean' ? value : fallback;
}
export function readStringArray(value, maxItems = 20, maxLength = 200) {
    if (!Array.isArray(value))
        return [];
    const result = [];
    for (const item of value.slice(0, maxItems)) {
        const text = readString(item, maxLength);
        if (text)
            result.push(text);
    }
    return result;
}
export function readObjectArray(value, maxItems = 20) {
    if (!Array.isArray(value))
        return [];
    const result = [];
    for (const item of value.slice(0, maxItems)) {
        if (item && typeof item === 'object' && !Array.isArray(item))
            result.push(item);
    }
    return result;
}
export function readEnum(value, allowed) {
    if (typeof value !== 'string')
        return null;
    const normalized = value.trim().toLowerCase();
    for (const candidate of allowed) {
        if (candidate.toLowerCase() === normalized)
            return candidate;
    }
    return null;
}
/** 从多个候选键里取第一个非空字符串 */
export function pickString(record, keys, maxLength = 2_000) {
    for (const key of keys) {
        const text = readString(record[key], maxLength);
        if (text)
            return text;
    }
    return null;
}
/** 从多个候选键里取第一个数组 */
export function pickArray(record, keys) {
    for (const key of keys) {
        const value = record[key];
        if (Array.isArray(value))
            return value;
    }
    return [];
}
