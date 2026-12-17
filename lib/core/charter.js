import { createHash } from 'node:crypto';
/** 把任务原文做稳定归一：仅用于“是不是同一道题”的判定，不改用户看到的原题。 */
export function normalizeTaskIdentity(task) {
    return task
        .replace(/\r\n?/g, '\n')
        .normalize('NFKC')
        .replace(/[\t ]+/g, ' ')
        .replace(/\n{2,}/g, '\n')
        .trim();
}
function pickDeliverable(task) {
    const lower = task.toLowerCase();
    if (/\.html?\b|网页|网页版|浏览器打开/.test(lower)) {
        return { kind: 'html', audience: '打开网页就能看懂的人', openWith: '浏览器直接打开' };
    }
    if (/\bpdf\b|\.pdf\b/.test(lower)) {
        return { kind: 'pdf', audience: '阅读成品文档的人', openWith: 'PDF 阅读器打开' };
    }
    if (/\bdocx?\b|word|文档/.test(lower)) {
        return { kind: 'docx', audience: '阅读成品文档的人', openWith: 'Word 或兼容软件打开' };
    }
    if (/\bxlsx?\b|excel|表格/.test(lower)) {
        return { kind: 'xlsx', audience: '需要表格的人', openWith: 'Excel 或兼容表格软件打开' };
    }
    if (/\bpptx?\b|ppt|幻灯片|演示文稿/.test(lower)) {
        return { kind: 'pptx', audience: '看演示的人', openWith: 'PowerPoint 或兼容软件打开' };
    }
    if (/\bjson\b|json\s*文件/.test(lower)) {
        return { kind: 'json', audience: '需要结构化数据的人', openWith: '文本编辑器或程序打开' };
    }
    if (/\bmd\b|markdown|\.md\b/.test(lower)) {
        return { kind: 'markdown', audience: '阅读文字稿的人', openWith: '任意 Markdown 阅读器打开' };
    }
    return { kind: 'text', audience: '要阅读成品的人', openWith: '按原文指定或默认方式打开' };
}
/**
 * 从任务原文与已确认用户回答生成一份确定性合同。
 * 模型可以提出更好的分析角度，但不能改写这张纸；要加范围只能回到同一合同更新并让用户确认。
 */
export function buildTaskCharter(ledger) {
    const normalized = normalizeTaskIdentity(ledger.originalTask);
    const answered = [...ledger.entries]
        .sort((a, b) => a.capturedAt - b.capturedAt || a.id.localeCompare(b.id))
        .map((e) => `${e.question}|${[...e.selected, e.custom ?? ''].join('；')}`)
        .join('\n');
    const fingerprint = createHash('sha256')
        .update(`${normalized}\n---\n${answered}`, 'utf8')
        .digest('hex');
    return {
        version: 1,
        fingerprint,
        revision: ledger.revision,
        goal: normalized,
        deliverable: pickDeliverable(normalized),
        mustInclude: ledger.mandatoryClauses.map((c) => ({
            id: c.id,
            text: c.text,
            source: c.source,
        })),
        mustNot: [
            '编造不存在的来源、数据或实测结果',
            '把预测、推断写成已经发生的事实',
            '用内部编号代替读者能看懂的说明',
        ],
        assumptions: [
            '按原题与已确认回答执行；没有确认的内容不擅自扩大范围。',
        ],
        risks: [
            '资料无法取得时，必须写明缺口，不能假装看过。',
            '涉及预测时，必须说明假设、区间和失效条件，不能承诺一定发生。',
        ],
        completionRule: '全部必需条款真实落地；全部必需断言有结论；必须修的缺口为 0。建议项可带说明交付，未经用户确认不得把缺口隐藏。',
    };
}
/** 以合同指纹为唯一任务身份；没有合同的老计划退回题干文本。 */
export function sameTaskIdentity(planTask, currentTask) {
    return Boolean(planTask && normalizeTaskIdentity(planTask) === normalizeTaskIdentity(currentTask));
}
/**
 * 把任务合同逐字带进规划、写作与终审提示。
 * 它不是“给模型参考的建议”，而是“这一题的范围和验收底线，模型不能偷偷改”。
 */
export function charterPromptBlock(charter) {
    if (!charter)
        return '';
    const mustInclude = charter.mustInclude.length
        ? charter.mustInclude.map((item) => `- [${item.id}] ${item.text}（来源：${item.source}）`).join('\n')
        : '- （没有额外条款，按原题执行）';
    return [
        `【固定任务合同（指纹 ${charter.fingerprint.slice(0, 16)}，第 ${charter.revision} 版；模型不能自行改题）】`,
        `唯一目标：${charter.goal}`,
        `交付物：${charter.deliverable.kind}｜给谁看：${charter.deliverable.audience}｜怎么打开：${charter.deliverable.openWith}`,
        '必须落实：',
        mustInclude,
        `绝对不做：${charter.mustNot.join('；')}`,
        `已知假设：${charter.assumptions.join('；')}`,
        `已知风险：${charter.risks.join('；')}`,
        `完成规则：${charter.completionRule}`,
        '若你认为合同本身要改，必须停下来向用户说明并取得明确同意，不能悄悄扩大或缩小范围。',
    ].join('\n');
}
