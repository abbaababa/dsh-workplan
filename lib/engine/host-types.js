// 11.4.0 宿主契约：面向 DSH 0.3.0-rc.1 原生能力（最小结构声明，兼容安全降级）。
//
// 设计纪律：
//   1) 只声明真正用到的字段，不复制宿主内部实现；宿主多给的字段一律不关心；
//   2) 可选能力显式写 `?`，缺失时由 capabilities/adapters 平滑回退；
//   3) 原生对接 DSH 0.3.0-rc.1：exec.concludeTurn()、tools.restrict({ allow })、tools.guard()、
//      subagents.sendMessage/selectModel/maxDepth、tokenMeter.contextPressure、
//      subagent/start|end、agent/turn-stopping、agent/disposed、tools/result；
//   4) 禁止 as never 强制类型逃逸。
/* ───────────────────────── 十一、纯文本提取 ───────────────────────── */
function isTextBlock(block) {
    if (!block || typeof block !== 'object')
        return false;
    const record = block;
    return record.type === 'text' && typeof record.text === 'string';
}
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
