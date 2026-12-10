// 难易判定规则：零成本、可解释。
// 规则只负责"明显的简单/明显的复杂"，模糊地带交给模型（见 classify.ts）。
const ACTION_VERBS = /(实现|修复|重构|开发|部署|编写|撰写|写一份|写个|写|做一个|制作|生成|输出|导出|整理|汇总|梳理|提炼|分析|研究|评估|对比|诊断|审查|复盘|排查|优化|迁移|测试|设计|规划|拆解)/g;
const DELIVERABLES = /(报告|周报|日报|月报|纪要|文档|表格|清单|脚本|代码|方案|计划书|计划|ppt|幻灯片|readme|说明书|接口|页面|图表|总结|大纲|简历)/gi;
const FILE_HINTS = /(\/Users\/|\.(ts|tsx|js|mjs|json|md|csv|xlsx|docx|pdf|yaml|yml|py)\b|https?:\/\/)/i;
const MULTI_STEP = /(首先|第一步|第二步|步骤\s*\d|先.{0,12}再|然后|接着|最后)/;
const PARALLEL = /(并且|同时|另外|还要|以及|分别|顺便)/g;
const HARD_REQUIREMENTS = /(必须|要求|验收|不允许|严禁|逐条|每一条|每一个|全部)/g;
const GREETING = /^(你好|您好|hi|hello|hey|谢谢|多谢|早|晚安|在吗|ok|好的)[\s!！。.~]*$/i;
const SIMPLE_QUESTION = /(是什么|什么意思|怎么读|为什么|多少|几号|几点|谁|哪里|吗[?？]?$)/;
const FILE_DELIVERABLE = /(报告|文档|表格|清单|脚本|方案|ppt|幻灯片|readme|说明书|图表|文件)/i;
const FILE_PATH = /(\/Users\/|\.(ts|js|mjs|json|md|csv|xlsx|docx|pdf|py|html)\b)/i;
/**
 * 提问句：结尾是问号或"吗/呢"，且没有文件产物、没有文件路径、没有编号步骤。
 * 用途：提问不该被当成"要干活的活"去自动派子代理（那会把 token 花在回答一句话的问题上）。
 */
export function isQuestionOnly(rawText) {
    const text = normalizeTaskText(rawText);
    const asks = /[？?]\s*$/.test(text) || /(吗|呢)[。.!！]?\s*$/.test(text);
    if (!asks)
        return false;
    if (FILE_DELIVERABLE.test(text))
        return false;
    if (FILE_PATH.test(text))
        return false;
    const listLines = text.split(/\r?\n/).filter((line) => /^\s*(?:\d+[.、)）]|[-*•])\s+\S/.test(line)).length;
    return listLines < 2;
}
export function normalizeTaskText(text) {
    return text.replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').trim();
}
function countMatches(text, pattern) {
    const global = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
    return [...text.matchAll(global)].length;
}
/** 返回 null 表示"规则拿不准"，需要模型或调用方决定 */
export function ruleTriage(rawText) {
    const text = normalizeTaskText(rawText);
    if (!text)
        return { kind: 'simple', confidence: 0.98, reason: '空消息', source: 'rule' };
    if (GREETING.test(text))
        return { kind: 'simple', confidence: 0.97, reason: '问候语', source: 'rule' };
    // 提问型消息（没有文件产物/路径/步骤）：短的就直接当简单任务，别为一句问话建计划
    if (isQuestionOnly(text) && text.length < 120) {
        return { kind: 'simple', confidence: 0.8, reason: '提问句：插件不参与', source: 'rule' };
    }
    const verbs = countMatches(text, ACTION_VERBS);
    const files = FILE_HINTS.test(text);
    const deliverables = countMatches(text, DELIVERABLES);
    const parallel = countMatches(text, PARALLEL);
    const listLines = text.split('\n').filter((line) => /^\s*(?:\d+[.、)）]|[-*•])\s+\S/.test(line)).length;
    const requirements = countMatches(text, HARD_REQUIREMENTS);
    let score = 0;
    if (text.length >= 100)
        score += 1;
    if (text.length >= 150)
        score += 2;
    if (text.length >= 400)
        score += 1;
    if (requirements >= 2)
        score += 2;
    else if (requirements === 1)
        score += 1;
    if (/[？?]\s*$/.test(text) && text.length >= 60)
        score += 1;
    if (listLines >= 3)
        score += 3;
    if (MULTI_STEP.test(text))
        score += 2;
    if (files)
        score += 2;
    if (verbs >= 2)
        score += 1;
    if (deliverables >= 1)
        score += 1;
    if (deliverables >= 2)
        score += 1;
    if (parallel >= 2)
        score += 1;
    // 兜底：既"要东西"又"有动作"的消息，即使短，也不能当闲聊
    if (deliverables >= 1 && verbs >= 1 && text.length >= 12)
        score = Math.max(score, 3);
    if (score >= 3) {
        return { kind: 'complex', confidence: Math.min(0.95, 0.6 + score * 0.05), reason: `多步/多产物信号 ${score} 分`, source: 'rule' };
    }
    // 明显的简单：短、没有任何动作词、没有文件、不是多步
    if (text.length <= 40 && verbs === 0 && !files && !MULTI_STEP.test(text) && deliverables === 0) {
        return { kind: 'simple', confidence: 0.85, reason: '短句且无动作要求', source: 'rule' };
    }
    if (text.length <= 80 && SIMPLE_QUESTION.test(text) && verbs === 0 && !files && deliverables === 0) {
        return { kind: 'simple', confidence: 0.8, reason: '单点问答', source: 'rule' };
    }
    return null;
}
