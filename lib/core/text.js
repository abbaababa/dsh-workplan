// 纯文本工具（9.1.0 第二次全量重写）：长度估算、截断、JSON 提取、空白归一。
const CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/;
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
export function stripCodeFence(text) {
    const trimmed = text.trim();
    const fence = /^```(?:[a-zA-Z0-9_-]+)?\s*\n([\s\S]*?)\n```\s*$/.exec(trimmed);
    return fence?.[1]?.trim() ?? trimmed;
}
function matchBalanced(source, start) {
    const opener = source.charAt(start);
    if (opener !== '{' && opener !== '[')
        return null;
    const closer = opener === '{' ? '}' : ']';
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let index = start; index < source.length; index += 1) {
        const char = source.charAt(index);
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
/** 取"最后一个能解析的 JSON"：模型常把示例放前、答案放后；正文的 [1] 引用也不会被误抓 */
export function extractJson(text) {
    const source = stripCodeFence(text);
    let found = null;
    let foundStart = -1;
    let foundEnd = -1;
    for (let index = 0; index < source.length; index += 1) {
        const char = source.charAt(index);
        if (char !== '{' && char !== '[')
            continue;
        const end = matchBalanced(source, index);
        if (end === null)
            continue;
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
            // 不是合法 JSON：继续找
        }
    }
    return found;
}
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
export function normalizeWhitespace(text) {
    return text.replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}
export function oneLine(text, maxChars = 200) {
    const flat = text.replace(/\s+/g, ' ').trim();
    return flat.length <= maxChars ? flat : `${flat.slice(0, Math.max(0, maxChars - 1))}…`;
}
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
export function readString(value) {
    return typeof value === 'string' ? value : null;
}
export function stringifySafe(value) {
    try {
        return JSON.stringify(value);
    }
    catch {
        return String(value);
    }
}
