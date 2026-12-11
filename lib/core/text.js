// 纯文本工具（兼容层源码重写，契约不变）。
//
// 模型输出不可信，所以三条底线：
//   1) 长度必须能估——预算、截断、账本都靠它；
//   2) 超长必须显式截断并标注被删了多少，绝不静默丢内容；
//   3) 要从噪声里捞出"最后一个能解析的 JSON"，而不是看见花括号就当答案。
//
// 本文件只做纯函数，不读文件、不发请求、不依赖宿主，方便单测与复用。
/* ───────────── 一、体积估算与截断 ───────────── */
/**
 * 中日韩文字范围：这类字符一个字符约等于一个 token；
 * 其余文字（英文、数字、标点）约 4 个字符一个 token。
 */
const CJK_CHAR = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/;
/** 粗估 token 数（向上取整）：CJK 1 字 = 1 token，其余 4 字符 = 1 token */
export function estimateTokens(text) {
    if (!text)
        return 0;
    let cjk = 0;
    let rest = 0;
    for (const char of text) {
        if (CJK_CHAR.test(char))
            cjk += 1;
        else
            rest += 1;
    }
    return Math.ceil(cjk + rest / 4);
}
/** 截断提示"…（已截断 N 字符）"预留的字符额度，保证标注不会被裁掉 */
const TRUNCATION_NOTE_RESERVE = 24;
/**
 * 截断并显式标注：保留开头，尾部写明"截断 + 被删字符数"。
 * maxChars<=0 表示不需要任何内容，直接返回空串；未超长时原样返回。
 */
export function clampText(text, maxChars, note = '已截断') {
    if (maxChars <= 0)
        return '';
    if (text.length <= maxChars)
        return text;
    const keep = Math.max(0, maxChars - TRUNCATION_NOTE_RESERVE);
    const removed = text.length - keep;
    return `${text.slice(0, keep)}…（${note} ${removed} 字符）`;
}
/* ───────────── 二、JSON 提取 ───────────── */
/** 去掉最外层的一对 ``` 代码围栏（带语言名也去）；没有围栏就返回去空白后的原文 */
export function stripCodeFence(text) {
    const trimmed = text.trim();
    const fenced = /^```(?:[a-zA-Z0-9_-]+)?\s*\n([\s\S]*?)\n```\s*$/.exec(trimmed);
    return fenced?.[1]?.trim() ?? trimmed;
}
/**
 * 从 start 处的 { 或 [ 出发，找与之配对的闭括号下标。
 * 字符串里的括号和转义引号不算结构，否则模型写的 "含 } 的字符串" 会被误判。
 * 找不到配对（文本被截断）时返回 null。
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
function parsesAsJson(candidate) {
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
 *
 * 选法：在所有"括号配对且能被 JSON.parse 接受"的片段里，取结束位置最靠后的一个。
 * 这等价于旧实现的"逐个候选、落在已选答案内部的碎片跳过"，但表达更直接：
 * 外层对象/数组的结束位置永远不早于它内部碎片，所以天然不会被内部碎片顶掉；
 * 正文里的 [1] 这类引用虽然看起来像数组，但若能被解析也只是在答案之前，会被更靠后的答案覆盖。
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
        // 结束位置不更靠后的候选不可能是"最后的答案"，直接跳过（含已选答案内部的碎片）
        if (best !== null && end <= best.end)
            continue;
        const candidate = source.slice(cursor, end + 1);
        if (!parsesAsJson(candidate))
            continue;
        best = { text: candidate, start: cursor, end };
    }
    return best?.text ?? null;
}
export function safeJsonParse(text) {
    const raw = extractJson(text);
    if (raw === null)
        return null;
    try {
        return JSON.parse(raw);
    }
    catch {
        return null;
    }
}
/* ───────────── 三、排版与读取小工具 ───────────── */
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
/** 多行去重压行：用于要点列表；空行、纯空白行、重复行直接丢掉 */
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
/** 只接受字符串；其它类型返回 null（调用方据此决定是否用默认值） */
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
