// 难易判定规则（9.1.0 重写）：零成本、可解释。
//
// 修复 9.0.0 的病根：
//   1. "以问号/吗结尾"直接判简单，会误杀"能帮我补齐全部测试吗？"这类真任务。
//      现在先看动作与产物信号，只有"确实没有动作/产物/路径/步骤"的纯问句才降级。
//   2. 长度直接加分，把长聊天、长问句推成复杂任务。
//      现在长度只是弱信号：没有任何"干活信号"时，长度不得把任务推成复杂。
//
// 返回 null 表示"规则拿不准"，交给上层用会话模型判一次（只一次）。
const ACTION_VERBS = /(实现|修复|重构|开发|部署|编写|撰写|改写|修改|润色|校对|补全|补齐|完善|写一份|写个|写|做一个|制作|生成|输出|导出|整理|汇总|梳理|提炼|分析|研究|评估|对比|诊断|审查|复盘|排查|优化|迁移|测试|设计|规划|拆解|搭建|制作|统计|计算|核对|调研|收集|采集|画|绘制)/;
const DELIVERABLES = /(报告|周报|日报|月报|纪要|文档|表格|清单|脚本|代码|方案|计划书|计划|ppt|幻灯片|readme|说明书|接口|页面|图表|总结|大纲|简历|测试用例|单元测试|网页|网站|html)/i;
const FILE_HINTS = /(\/Users\/|\.(ts|tsx|js|mjs|json|md|csv|xlsx|docx|pdf|yaml|yml|py|html|xml)\b|https?:\/\/)/i;
const MULTI_STEP = /(首先|第一步|第二步|步骤\s*\d|先.{0,12}再|然后|接着|最后|之后)/;
const PARALLEL = /(并且|同时|另外|还要|以及|分别|顺便)/;
const HARD_REQUIREMENTS = /(必须|要求|验收|不允许|严禁|逐条|每一条|每一个|全部|不超过|至少)/g;
const GREETING = /^(你好|您好|hi|hello|hey|谢谢|多谢|早|晚安|在吗|ok|好的|收到)[\s!！。.~，,]*$/i;
const SMALL_TALK = /(^哈哈|笑死|好无聊|随便聊聊|讲个笑话|今天天气)/;
export function normalizeTaskText(text) {
    return text.replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').trim();
}
function countMatches(text, pattern) {
    const global = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
    return [...text.matchAll(global)].length;
}
function listLines(text) {
    return text.split('\n').filter((line) => /^\s*(?:\d+[.、)）]|[-*•])\s+\S/.test(line));
}
/**
 * 纯提问句：结尾是问号或"吗/呢"，并且**没有任何干活信号**（动作词/产物/路径/编号步骤）。
 * 用途：不要把"今天几号？"这种一句话问题拿去派子代理。
 */
export function isQuestionOnly(rawText) {
    const text = normalizeTaskText(rawText);
    const asks = /[？?]\s*$/.test(text) || /(吗|呢)[。.!！]?\s*$/.test(text);
    if (!asks)
        return false;
    if (ACTION_VERBS.test(text))
        return false;
    if (DELIVERABLES.test(text))
        return false;
    if (FILE_HINTS.test(text))
        return false;
    return listLines(text).length < 2;
}
/** 规则判定：simple / complex / null（拿不准） */
export function ruleTriage(rawText) {
    const text = normalizeTaskText(rawText);
    if (!text)
        return { kind: 'simple', confidence: 0.98, reason: '空消息', source: 'rule' };
    if (GREETING.test(text))
        return { kind: 'simple', confidence: 0.97, reason: '问候语', source: 'rule' };
    if (SMALL_TALK.test(text) && !ACTION_VERBS.test(text) && !DELIVERABLES.test(text)) {
        return { kind: 'simple', confidence: 0.9, reason: '闲聊', source: 'rule' };
    }
    const verbs = countMatches(text, ACTION_VERBS);
    const deliverables = countMatches(text, DELIVERABLES);
    const files = FILE_HINTS.test(text);
    const steps = listLines(text);
    const multi = MULTI_STEP.test(text);
    const parallel = PARALLEL.test(text);
    const requirements = countMatches(text, HARD_REQUIREMENTS);
    const workSignal = verbs > 0 || deliverables > 0 || files || steps.length >= 2 || multi;
    if (isQuestionOnly(text) && text.length < 120) {
        return { kind: 'simple', confidence: 0.85, reason: '纯提问句（没有动作/产物/步骤）', source: 'rule' };
    }
    // 没有任何"干活信号"：短句判简单，长句交模型（长度本身不足以判复杂）
    if (!workSignal) {
        if (text.length <= 60)
            return { kind: 'simple', confidence: 0.8, reason: '短句且无动作要求', source: 'rule' };
        return null;
    }
    // 明确的复杂：有动作 + 至少两个结构信号（步骤/产物/路径/多步/并列/硬要求）
    let structural = 0;
    if (steps.length >= 2)
        structural += 2;
    if (deliverables > 0)
        structural += 1;
    if (files)
        structural += 1;
    if (multi)
        structural += 1;
    if (parallel)
        structural += 1;
    if (requirements >= 2)
        structural += 1;
    if (verbs >= 2)
        structural += 1;
    if (text.length >= 140)
        structural += 1;
    if (verbs > 0 && (structural >= 2 || steps.length >= 2)) {
        return {
            kind: 'complex',
            confidence: Math.min(0.95, 0.6 + structural * 0.05),
            reason: `动作 + 结构信号 ${structural} 分`,
            source: 'rule',
        };
    }
    return null;
}
