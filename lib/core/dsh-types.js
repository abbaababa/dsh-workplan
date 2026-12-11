// DSH 宿主接口声明（兼容层源码重写，契约不变）。
//
// 原则：只声明"本插件真的会用到"的宿主契约，逐项对照本机 @deepseek-ai/dsh 的公开声明。
// 本文件几乎全是类型，唯一运行时代码是 extractTextContent（纯函数，便于单测与 mock）。
//
// 阅读顺序：
//   1) JSON Schema 与工具定义
//   2) 会话与智能体
//   3) 消息与模型调用
//   4) 子代理
//   5) 宿主平台服务
//   6) 提问（先问后做的硬闸门）
//   7) 回合前拦截
//   8) 日志与插件上下文
//   9) 纯函数
/* ───────────── 九、纯函数 ───────────── */
/** 是否为"文本块"：type 必须是 'text' 且 text 是字符串 */
function isTextBlock(block) {
    if (!block || typeof block !== 'object')
        return false;
    const record = block;
    return record.type === 'text' && typeof record.text === 'string';
}
/**
 * ContentBlock[] → 纯文本。
 * 三种输入分别对待：
 *   - 字符串：原样返回（有些宿主版本直接给字符串）；
 *   - 不是数组：空串（宁可空，也不要猜未知结构）；
 *   - 数组：只拼接文本块，块间用换行分隔，思考/工具调用等非文本块一律忽略。
 */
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
