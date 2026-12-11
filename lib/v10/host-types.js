// 10.1.0 宿主契约：本插件真正用到的 DSH 接口，全部只做“结构声明”。
//
// 设计纪律：
//   1) 只声明需要的字段，不复制宿主内部实现；宿主多给的字段一律不关心；
//   2) 可选能力显式写 `?`，缺失时由 capabilities/adapters 回退，绝不假设某个
//      DSH 版本一定有 capacityOf / outputSchema / sandbox / workspaceChanges；
//   3) 联合类型尽量宽容（例如 LlmChunk 末尾留 { type: string; ... }），
//      未知事件只当“不认识”忽略，不让一个新事件把整次模型调用打断；
//   4) 本文件唯一的运行时代码是 extractTextContent，纯函数、可单测、可 mock。
//
// 对调用方的承诺：这些类型只描述“我们能调用的最小面”，宿主升级新增字段不会
// 破坏本插件；反过来，本插件也不会依赖任何未公开的宿主内部细节。
/* ───────────────────────── 十三、运行时工具函数 ───────────────────────── */
/** 文本块判定：只认 {type:'text', text:string}，别的类型一律不当正文 */
function isTextBlock(block) {
    if (!block || typeof block !== 'object')
        return false;
    const record = block;
    return record.type === 'text' && typeof record.text === 'string';
}
/**
 * ContentBlock[] → 纯文本。
 * 规则：字符串原样返回；数组只拼接文本块，非文本块（图片、工具块等）忽略；
 * 其它类型返回空串。子代理交卷与消息读取都靠它把富内容收敛成可解析的正文。
 */
export function extractTextContent(content) {
    if (typeof content === 'string')
        return content;
    if (!Array.isArray(content))
        return '';
    const pieces = [];
    for (const block of content) {
        if (isTextBlock(block))
            pieces.push(block.text);
    }
    return pieces.join('\n');
}
