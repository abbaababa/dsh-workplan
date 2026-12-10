// 零成本难易规则（9.1.0 第二次全量重写）。
//
// 设计纪律：
//   1. 规则只回答"明显简单"与"明显复杂"两种极端；**拿不准必须返回 null**，
//      交给上层用会话模型判一次（只一次，结果会缓存）。规则不许猜中间地带。
//   2. 规则零成本、可解释：每个结论都要带上人能看懂的理由。
//   3. 长度只是弱信号：没有任何"干活信号"时，长聊天绝不能被长度推成复杂。
//   4. 问号结尾不自动等于简单：先看有没有动作词/产物/文件路径/编号步骤，
//      都没有的纯提问句才降级为简单（否则"能帮我补齐全部测试吗？"会被误杀）。
//
// 返回 null 表示"规则拿不准"，不是失败，也不是简单。
/** 干活动作：出现这些词说明用户要的是"做东西"，不是聊天 */
const ACTION_VERBS = /(实现|修复|重构|开发|部署|编写|撰写|改写|修改|润色|校对|补全|补齐|完善|写一份|写一篇|写个|做一个|做一份|制作|生成|输出|导出|整理|汇总|梳理|提炼|分析|研究|评估|对比|诊断|审查|复盘|排查|优化|迁移|测试|设计|规划|拆解|搭建|统计|计算|核对|调研|收集|采集|绘制|画一?张|翻译|总结|落地|接入|联调|压测|打包)/;
/** 交付物名词：出现即说明用户心里有"要交什么东西" */
const DELIVERABLES = /(报告|周报|日报|月报|纪要|文档|表格|清单|脚本|代码|方案|计划书|计划|ppt|幻灯片|readme|说明书|接口|页面|图表|总结|大纲|简历|测试用例|单元测试|网页|网站|html|数据表|数据集|看板|仪表盘)/i;
/** 文件/路径/网址：具体到"东西在哪"，几乎不可能是寒暄 */
const FILE_HINTS = /(\/Users\/|\/home\/|[A-Za-z]:\\|\.(ts|tsx|js|mjs|cjs|json|md|csv|xlsx|xls|docx|pdf|yaml|yml|py|html|xml|sql|sh|png|jpg|jpeg|svg|txt)\b|https?:\/\/)/i;
/** 编号/项目符号行：用户自己已经把步骤列出来了 */
const STEP_LINE = /^\s*(?:\d+[.、)）]|[-*•])\s+\S/;
/** 多步语气 */
const MULTI_STEP = /(首先|第一步|第二步|第三|步骤\s*\d|先.{0,12}再|然后|接着|最后|之后)/;
/** 并列语气：一件事不够，要同时做几件 */
const PARALLEL = /(并且|同时|另外|还要|以及|分别|顺便|顺便再)/;
/** 硬性要求：出现两个以上基本就是有验收口径的正式任务 */
const HARD_REQUIREMENTS = /(必须|要求|验收|不允许|严禁|逐条|每一条|每一个|全部|不超过|至少|务必)/g;
const GREETING = /^(你好|您好|hi|hello|hey|谢谢|多谢|早|晚安|在吗|ok|好的|收到|嗯+|哦+)[\s!！。.~，,?？]*$/i;
const SMALL_TALK = /(^哈哈|笑死|好无聊|随便聊聊|讲个笑话|今天天气)/;
const BARE_REPLY = /^(?:好|行|可以|没问题|对的|是的|不是|不要|不用|不需要|继续|停|取消|暂停)[\s!！。.~，,]*$/i;
/** 统一换行与空白：规则匹配前必须先归一，否则 CRLF 会漏掉行首编号 */
export function normalizeTaskText(text) {
    return String(text ?? '')
        .replace(/\r\n?/g, '\n')
        .replace(/[ \t]+/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}
function countMatches(text, pattern) {
    const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
    const global = new RegExp(pattern.source, flags);
    return [...text.matchAll(global)].length;
}
function listLines(text) {
    return text.split('\n').filter((line) => STEP_LINE.test(line));
}
/**
 * 有没有"干活信号"：动作词 / 产物 / 路径 / 两条以上编号步骤 / 多步语气。
 * 只看有没有，不判断难度；难度由 ruleTriage 打分。
 */
export function hasWorkSignal(rawText) {
    const text = normalizeTaskText(rawText);
    if (!text)
        return false;
    if (ACTION_VERBS.test(text))
        return true;
    if (DELIVERABLES.test(text))
        return true;
    if (FILE_HINTS.test(text))
        return true;
    if (listLines(text).length >= 2)
        return true;
    return MULTI_STEP.test(text);
}
/**
 * 纯提问句：结尾是问号或"吗/呢"，并且**没有任何干活信号**。
 * 用途：不要把"今天几号？"这种一句话问题派给子代理去执行。
 */
export function isQuestionOnly(rawText) {
    const text = normalizeTaskText(rawText);
    if (!text)
        return false;
    const asks = /[？?]\s*$/.test(text) || /(吗|呢)\s*[。.!！]?\s*$/.test(text);
    if (!asks)
        return false;
    if (ACTION_VERBS.test(text))
        return false;
    if (DELIVERABLES.test(text))
        return false;
    if (FILE_HINTS.test(text))
        return false;
    if (MULTI_STEP.test(text))
        return false;
    return listLines(text).length < 2;
}
/**
 * 规则判定：simple / complex / null（拿不准）。
 * 任何返回值都带 source:'rule' 与一句人话理由，方便界面解释"为什么这么做"。
 */
export function ruleTriage(rawText) {
    const text = normalizeTaskText(rawText);
    if (!text)
        return { kind: 'simple', confidence: 0.99, reason: '空消息：没有可执行内容', source: 'rule' };
    if (GREETING.test(text))
        return { kind: 'simple', confidence: 0.97, reason: '问候/寒暄，不是任务', source: 'rule' };
    if (BARE_REPLY.test(text))
        return { kind: 'simple', confidence: 0.96, reason: '应答词，不是任务', source: 'rule' };
    if (SMALL_TALK.test(text) && !hasWorkSignal(text)) {
        return { kind: 'simple', confidence: 0.9, reason: '闲聊，没有动作要求', source: 'rule' };
    }
    if (isQuestionOnly(text) && text.length < 120) {
        return { kind: 'simple', confidence: 0.85, reason: '纯提问句：没有动作、产物或文件路径', source: 'rule' };
    }
    // 没有任何干活信号：短句判简单；长句交给模型（长度本身不足以判复杂）
    if (!hasWorkSignal(text)) {
        if (text.length <= 60)
            return { kind: 'simple', confidence: 0.8, reason: '短句且无动作要求', source: 'rule' };
        return null;
    }
    const verbs = countMatches(text, ACTION_VERBS);
    const deliverables = countMatches(text, DELIVERABLES);
    const files = FILE_HINTS.test(text);
    const steps = listLines(text).length;
    const multi = MULTI_STEP.test(text);
    const parallel = PARALLEL.test(text);
    const requirements = countMatches(text, HARD_REQUIREMENTS);
    // 结构分：只用来区分"明显复杂"，不是精确刻度
    let score = 0;
    if (steps >= 2)
        score += 2;
    else if (steps === 1)
        score += 1;
    if (deliverables > 0)
        score += 1;
    if (files)
        score += 1;
    if (multi)
        score += 1;
    if (parallel)
        score += 1;
    if (requirements >= 2)
        score += 1;
    if (verbs >= 2)
        score += 1;
    if (text.length >= 140)
        score += 1;
    const strong = verbs > 0 || deliverables > 0 || files || steps >= 2;
    const clearlyComplex = strong &&
        (score >= 2 || steps >= 2 || (requirements >= 2 && text.length >= 100) || (verbs >= 2 && deliverables > 0));
    if (clearlyComplex) {
        return {
            kind: 'complex',
            confidence: Math.min(0.95, 0.6 + score * 0.05),
            reason: `动作/产物信号明确，结构分 ${score}（步骤 ${steps}、产物 ${deliverables}、硬要求 ${requirements}）`,
            source: 'rule',
        };
    }
    // 有活儿但结构不足以定案：交给模型，规则不猜
    return null;
}
