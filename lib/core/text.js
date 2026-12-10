// 纯文本工具（9.1.0 第三次全量重写）。
// 模型输出不可信：长度要估、超长要显式截断、JSON 要从噪声里"捞出最后一个能解析的"。
/** 中日韩文字：一个字符约等于一个 token；其它语言约 4 字符一个 token */
const CJK_CHAR = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/;
/** 粗估 token 数（向上取整）：CJK 1 字 = 1 token，其余 4 字符 = 1 token */
export function estimateTokens(text) {
    if (!text)
        return 0;
    let cjk = 0;
    let other = 0;
    for (const char of text) {
        if (CJK_CHAR.test(char))
            cjk += 1;
        else
            other += 1;
    }
    return Math.ceil(cjk + other / 4);
}
/**
 * 截断并显式标注，绝不静默丢内容：
 * 保留尾部（含提示）不超过 maxChars；maxChars<=0 视为不需要内容。
 */
export function clampText(text, maxChars, note = '已截断') {
    if (maxChars <= 0)
        return '';
    if (text.length <= maxChars)
        return text;
    const keep = Math.max(0, maxChars - 24);
    return `${text.slice(0, keep)}…（${note} ${text.length - keep} 字符）`;
}
/** 去掉最外层的一对 ``` 代码围栏（带语言名也去） */
export function stripCodeFence(text) {
    const trimmed = text.trim();
    const fenced = /^```(?:[a-zA-Z0-9_-]+)?\s*\n([\s\S]*?)\n```\s*$/.exec(trimmed);
    return fenced?.[1]?.trim() ?? trimmed;
}
/** 从 start 处的 { 或 [ 出发，返回与之配对的闭括号下标；考虑字符串内的括号与转义 */
function findBalancedEnd(source, start) {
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
/**
 * 取"最后一个能解析的 JSON"：模型常把示例放前、答案放后；
 * 正文里的 [1] 这类引用解析不过，自然不会误抓。嵌套在同一块内的重复候选跳过。
 */
export function extractJson(text) {
    const source = stripCodeFence(text);
    let best = null;
    let bestStart = -1;
    let bestEnd = -1;
    for (let index = 0; index < source.length; index += 1) {
        const char = source.charAt(index);
        if (char !== '{' && char !== '[')
            continue;
        const end = findBalancedEnd(source, index);
        if (end === null)
            continue;
        // 已被收下的外层区块里的候选：不重复解析（保留最先成功的那次）
        if (best !== null && index > bestStart && end <= bestEnd)
            continue;
        const candidate = source.slice(index, end + 1);
        try {
            JSON.parse(candidate);
            best = candidate;
            bestStart = index;
            bestEnd = end;
        }
        catch {
            // 不是合法 JSON：继续往后找
        }
    }
    return best;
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
/** 统一换行与空白，压缩空行：界面与提示词都更稳 */
export function normalizeWhitespace(text) {
    return text.replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}
/** 压成一行并限长（超长加省略号） */
export function oneLine(text, maxChars = 200) {
    const flat = text.replace(/\s+/g, ' ').trim();
    return flat.length <= maxChars ? flat : `${flat.slice(0, Math.max(0, maxChars - 1))}…`;
}
/** 多行去重压行：用于"要点列表"，空行与重复行直接丢掉 */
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
/** 安全序列化：循环引用等极端情况也不抛异常 */
export function stringifySafe(value) {
    try {
        return JSON.stringify(value);
    }
    catch {
        return String(value);
    }
}
