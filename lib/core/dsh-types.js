// DSH 宿主接口声明（9.1.0 第五次全量重写）。
// 原则：只声明"本插件真的会用到"的宿主契约，逐项对照本机 @deepseek-ai/dsh 的公开声明。
// 本文件几乎全是类型；运行时只导出一个纯函数 extractTextContent，方便单测与 mock。
// 章节顺序按"数据形状 → 会话 → 模型 → 子代理 → 平台服务 → 交互 → 拦截 → 上下文"排列。
/* ── 九、纯函数 ─────────────────────────────────────────────────────── */
/** 是否为"文本块"：type 必须是 'text' 且 text 是字符串 */
function isTextBlock(block) {
    if (!block || typeof block !== 'object')
        return false;
    const record = block;
    return record.type === 'text' && typeof record.text === 'string';
}
/** ContentBlock[] → 纯文本：字符串原样返回；非数组返回空串；文本块之间用换行连接 */
export function extractTextContent(content) {
    if (typeof content === 'string')
        return content;
    if (!Array.isArray(content))
        return '';
    return content
        .filter(isTextBlock)
        .map((block) => block.text)
        .join('\n');
}
