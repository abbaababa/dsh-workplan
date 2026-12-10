// 纯文本工具：长度估算、截断、JSON 提取、空白归一。
// 这些函数被适配层/任务书/解析器共用，必须零依赖、可单测。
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
/**
 * 从任意文本里抓第一个"括号配平"的 JSON 对象/数组。
 * 处理字符串内的括号与转义，避免模型前后多说一句话就解析失败。
 */
export function extractJson(text) {
    const source = stripCodeFence(text);
    const start = source.search(/[[{]/);
    if (start < 0)
        return null;
    const opener = source[start];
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
                return source.slice(start, index + 1);
        }
    }
    return null;
}
/** 安全解析：先抓 JSON，再 JSON.parse；失败返回 null，不抛异常 */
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
