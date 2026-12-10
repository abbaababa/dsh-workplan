// 纯文本工具（9.1.0 重写）：长度估算、截断、JSON 提取、空白归一。
// 这些函数被适配层/任务书/解析器共用，必须零依赖、可单测。
//
// 与 9.0.0 的差别：
//   1. extractJson 现在真的"取最后一个合法 JSON"（旧实现注释这么写、代码却取第一个，
//      遇到正文里的 [1] 引用标记就会抓错）。
//   2. 所有截断都显式标注，不静默丢内容。
const CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/;
/**
 * 粗估 token 数：中日韩字符按 1 token/字，其余按 4 字符/token。
 * 只用于"预算守卫"，不用于计费；真实用量以模型返回的 usage 为准。
 */
export function estimateTokens(text) {
    if (!text)
        return 0;
    let cjk = 0;
    let other = 0;
    for (const char of text) {
        if (CJK.test(char))
            cjk += 1;
        else
            other += 1;
    }
    return Math.ceil(cjk + other / 4);
}
/** 截断并显式标注，绝不静默丢内容 */
export function clampText(text, maxChars, note = '已截断') {
    if (maxChars <= 0)
        return '';
    if (text.length <= maxChars)
        return text;
    const keep = Math.max(0, maxChars - 24);
    return `${text.slice(0, keep)}…（${note} ${text.length - keep} 字符）`;
}
/** 去掉 ``` 代码围栏，供 JSON 解析前清洗 */
export function stripCodeFence(text) {
    const trimmed = text.trim();
    const fence = /^```(?:[a-zA-Z0-9_-]+)?\s*\n([\s\S]*?)\n```\s*$/.exec(trimmed);
    return fence?.[1]?.trim() ?? trimmed;
}
/** 从 start 处的开括号找到配平的闭括号下标；字符串内的括号与转义不计数 */
function matchBalanced(source, start) {
    const opener = source[start];
    if (opener !== '{' && opener !== '[')
        return null;
    const closer = opener === '{' ? '}' : ']';
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let index = start; index < source.length; index += 1) {
        const char = source[index];
        if (inString) {
            if (escaped)
                escaped = false;
            else if (char === '\\')
                escaped = true;
            else if (char === '"')
                inString = false;
            continue;
        }
        if (char === '"') {
            inString = true;
            continue;
        }
        if (char === opener)
            depth += 1;
        else if (char === closer) {
            depth -= 1;
            if (depth === 0)
                return index;
        }
    }
    return null;
}
/**
 * 从任意文本里抓"最后一个能解析的 JSON"对象/数组。
 * 为什么取最后一个：模型常把示例放在前面、真正答案放在最后；
 * 而正文里的 `[1]` 引用标记会被"取第一个"的实现误抓。
 */
export function extractJson(text) {
    const source = stripCodeFence(text);
    let found = null;
    let foundStart = -1;
    let foundEnd = -1;
    for (let index = 0; index < source.length; index += 1) {
        const char = source[index];
        if (char !== '{' && char !== '[')
            continue;
        const end = matchBalanced(source, index);
        if (end === null)
            continue;
        // 已经被上一个更大的合法 JSON 包住：不是"另一个答案"，跳过
        if (found !== null && index > foundStart && end <= foundEnd)
            continue;
        const candidate = source.slice(index, end + 1);
        try {
            JSON.parse(candidate);
            found = candidate;
            foundStart = index;
            foundEnd = end;
        }
        catch {
            // 这个候选不是合法 JSON：继续往后找，不整段放弃
        }
    }
    return found;
}
/** 安全解析：先抓最后一个合法 JSON，再 JSON.parse；失败返回 null，不抛异常 */
export function safeJsonParse(text) {
    const raw = extractJson(text);
    if (!raw)
        return null;
    try {
        return JSON.parse(raw);
    }
    catch {
        return null;
    }
}
/** 空白归一（保留段落分隔） */
export function normalizeWhitespace(text) {
    return text.replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}
/** 压成一行，便于表格/日志展示 */
export function oneLine(text, maxChars = 200) {
    const flat = text.replace(/\s+/g, ' ').trim();
    return flat.length <= maxChars ? flat : `${flat.slice(0, Math.max(0, maxChars - 1))}…`;
}
/** 去掉重复空行与首尾空白的句子列表（用于生成任务书） */
export function sentences(lines) {
    const seen = new Set();
    const result = [];
    for (const line of lines) {
        const value = oneLine(line, 400);
        if (!value || seen.has(value))
            continue;
        seen.add(value);
        result.push(value);
    }
    return result;
}
/** 从文本里读出 JSON 字符串字段；只在类型正确时返回值，避免把数字/对象当字符串 */
export function readString(value) {
    return typeof value === 'string' ? value : null;
}
/** 把任意值安全转成可读字符串（用于日志与错误信息） */
export function stringifySafe(value) {
    try {
        return JSON.stringify(value);
    }
    catch {
        return String(value);
    }
}
