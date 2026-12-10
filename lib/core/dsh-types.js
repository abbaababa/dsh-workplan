// DSH 宿主接口声明（9.1.0 第三次全量重写）。
// 只声明"我们真的会用到"的宿主契约；逐项对照本机 @deepseek-ai/dsh 的公开 .d.ts。
// 全部为类型声明，运行时只导出 extractTextContent 一个纯函数，方便单测与 mock。
/* ── 9. 纯函数 ─────────────────────────────────────────────────────── */
/** 单个内容块是否文本块 */
function isTextBlock(block) {
    if (!block || typeof block !== 'object')
        return false;
    const record = block;
    return record.type === 'text' && typeof record.text === 'string';
}
/** ContentBlock[] → 纯文本。字符串原样返回；非数组返回空；文本块用换行拼接。 */
export function extractTextContent(content) {
    if (typeof content === 'string')
        return content;
    if (!Array.isArray(content))
        return '';
    const parts = [];
    for (const block of content) {
        if (isTextBlock(block))
            parts.push(block.text);
    }
    return parts.join('\n');
}
