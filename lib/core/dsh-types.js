// DSH 宿主接口声明（9.1.0 第二次全量重写）。
// 依据本机 @deepseek-ai/dsh 0.2.3-alpha.4 的公开 .d.ts 与实现逐项核对。
/** ContentBlock[] → 纯文本 */
export function extractTextContent(content) {
    if (typeof content === 'string')
        return content;
    if (!Array.isArray(content))
        return '';
    const parts = [];
    for (const block of content) {
        if (block && typeof block === 'object') {
            const record = block;
            if (record.type === 'text' && typeof record.text === 'string')
                parts.push(record.text);
        }
    }
    return parts.join('\n');
}
