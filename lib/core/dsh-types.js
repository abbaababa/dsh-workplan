// DSH 宿主接口声明（9.1.0 第六次全量重写）。
// 原则：只声明"本插件真的会用到"的宿主契约，逐项对照本机 @deepseek-ai/dsh 的公开声明。
// 本文件几乎全是类型，唯一运行时代码是 extractTextContent（纯函数，便于单测与 mock）。
// 章节顺序：Schema 与工具 → 会话与智能体 → 消息与模型 → 子代理 → 平台服务 → 提问 → 拦截 → 上下文 → 纯函数。
/* ── 九、纯函数 ─────────────────────────────────────────────────────── */
/** 是否为"文本块"：type 必须是 'text' 且 text 是字符串 */
function isPlainTextBlock(block) {
    if (!block || typeof block !== 'object')
        return false;
    const record = block;
    return record.type === 'text' && typeof record.text === 'string';
}
/**
 * ContentBlock[] → 纯文本。
 * 三种输入分别对待：字符串原样返回；不是数组返回空串；数组只拼接文本块，块间用换行分隔。
 * 非文本块（思考、工具调用等）一律忽略：它们不是给用户看的正文。
 */
export function extractTextContent(content) {
    if (typeof content === 'string')
        return content;
    if (!Array.isArray(content))
        return '';
    const pieces = [];
    for (const block of content) {
        if (isPlainTextBlock(block))
            pieces.push(block.text);
    }
    return pieces.join('\n');
}
