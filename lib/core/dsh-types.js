// DSH 宿主接口声明（9.1.0 重写）。
// 依据：本机运行的 @deepseek-ai/dsh 0.2.3-alpha.4 的公开 .d.ts 与实现，
// 逐项核对过（agent/pre-step、tools.register、subagents、llm、userQuestions、
// systemPrompt、workingDirectory、webServer）。不猜、不"宽松兜底"：
// 类型写错会让代码在运行时静默失效（9.0.0 就吃过这个亏）。
/** 从任意消息内容里抽取纯文本（ContentBlock[] → string） */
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
