// 纯文本工具（9.1.0 第六次全量重写）。
// 模型输出不可信，所以三条底线：
//   1) 长度必须能估（预算与截断都靠它）；
//   2) 超长必须显式截断并标注，绝不静默丢内容；
//   3) JSON 要能从噪声里捞出"最后一个能解析的"，而不是看见花括号就当答案。
/* ── 一、体积估算与截断 ─────────────────────────────────────────────── */
/** 中日韩字符范围：这类文字一个字符≈一个 token，其它文字约 4 字符一个 token */
const CJK_CHAR = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/;
/** 粗估 token 数（向上取整）：CJK 1 字 = 1 token，其余 4 字符 = 1 token */
export function estimateTokens(text) {
    if (!text)
        return 0;
    let cjkCount = 0;
    let otherCount = 0;
    for (const char of text) {
        if (CJK_CHAR.test(char))
            cjkCount += 1;
        else
            otherCount += 1;
    }
    return Math.ceil(cjkCount + otherCount / 4);
}
/** 截断提示占用的字符额度：给"…（已截断 N 字符）"这段文字预留 */
const TRUNCATION_NOTE_BUDGET = 24;
/**
 * 截断并显式标注：保留开头、尾部写明"截断 + 被删字符数"。
 * maxChars<=0 视为不需要任何内容，直接返回空串；不超长时原样返回。
 */
export function clampText(text, maxChars, note = '已截断') {
    if (maxChars <= 0)
        return '';
    if (text.length <= maxChars)
        return text;
    const keep = Math.max(0, maxChars - TRUNCATION_NOTE_BUDGET);
    const removed = text.length - keep;
    return `${text.slice(0, keep)}…（${note} ${removed} 字符）`;
}
/* ── 二、JSON 提取：从噪声里捞最后一个合法答案 ──────────────────────── */
/** 去掉最外层的一对 ``` 代码围栏（带语言名也去）；没有围栏就返回去空白后的原文 */
export function stripCodeFence(text) {
    const trimmed = text.trim();
    const fenced = /^```(?:[a-zA-Z0-9_-]+)?\s*\n([\s\S]*?)\n```\s*$/.exec(trimmed);
    return fenced?.[1]?.trim() ?? trimmed;
}
/**
 * 从 start 处的 { 或 [ 出发，找与之配对的闭括号下标。
 * 字符串内的括号与转义引号不算结构，否则模型写的 "含 } 的字符串" 会被误判。
 */
function matchClosingBracket(source, start) {
    const opener = source.charAt(start);
    if (opener !== '{' && opener !== '[')
        return null;
    const closer = opener === '{' ? '}' : ']';
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let cursor = start; cursor < source.length; cursor += 1) {
        const char = source.charAt(cursor);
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
        }
        else if (char === opener) {
            depth += 1;
        }
        else if (char === closer) {
            depth -= 1;
            if (depth === 0)
                return cursor;
        }
    }
    return null;
}
function isJsonText(candidate) {
    try {
        JSON.parse(candidate);
        return true;
    }
    catch {
        return false;
    }
}
/**
 * 取"最后一个能解析的 JSON"：模型常把示例放前、答案放后。
 * 已验证区块内部再出现的候选直接跳过，避免把同一段答案的碎片重复解析；
 * 正文里的 [1] 这类引用解析不过，自然不会被误抓。
 */
export function extractJson(text) {
    const source = stripCodeFence(text);
    let best = null;
    for (let cursor = 0; cursor < source.length; cursor += 1) {
        const char = source.charAt(cursor);
        if (char !== '{' && char !== '[')
            continue;
        const end = matchClosingBracket(source, cursor);
        if (end === null)
            continue;
        // 落在"当前最佳候选"内部的片段不参与比较：它只是同一段答案的碎片
        if (best !== null && cursor > best.start && end <= best.end)
            continue;
        const candidate = source.slice(cursor, end + 1);
        if (!isJsonText(candidate))
            continue;
        best = { text: candidate, start: cursor, end };
    }
    return best?.text ?? null;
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
/* ── 三、排版与读取小工具 ───────────────────────────────────────────── */
/** 统一换行、压缩行内空白与多余空行：提示词与界面都更稳 */
export function normalizeWhitespace(text) {
    return text
        .replace(/\r\n?/g, '\n')
        .replace(/[ \t]+/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}
/** 压成一行并限长：超过 maxChars 时截到 maxChars-1 再补省略号 */
export function oneLine(text, maxChars = 200) {
    const flat = text.replace(/\s+/g, ' ').trim();
    if (flat.length <= maxChars)
        return flat;
    return `${flat.slice(0, Math.max(0, maxChars - 1))}…`;
}
/** 多行去重压行：用于要点列表；空行、空白行、重复行直接丢掉 */
export function sentences(lines) {
    const seen = new Set();
    const picked = [];
    for (const line of lines) {
        const value = oneLine(line, 400);
        if (value.length === 0 || seen.has(value))
            continue;
        seen.add(value);
        picked.push(value);
    }
    return picked;
}
export function readString(value) {
    return typeof value === 'string' ? value : null;
}
/** 安全序列化：循环引用等极端情况也返回字符串，绝不抛异常 */
export function stringifySafe(value) {
    try {
        return JSON.stringify(value);
    }
    catch {
        return String(value);
    }
}
