// 拆解：把用户的一段话，变成"可独立验收的子任务"。
// 四种策略，按"零模型调用的优先"排序：
//   ① explicit  用户自己给了清单（编号/项目符号）→ 直接照抄结构
//   ② outline   文本自带大纲（标题/一二三/步骤）→ 按大纲切
//   ③ template  领域模板（代码/数据/报告/分析）→ 保证任何任务都有可执行骨架
//   ④ model     以上都不够时，才花一次模型调用做语义拆解
// 前三种零 token；第四种只在"长且无结构"的任务上触发，详见 needsModelPlanning。
import { failure } from '../core/errors.js';
import { acceptanceId } from '../core/ids.js';
import { fail, ok } from '../core/result.js';
import { checkAtomic } from './atomicity.js';
const DEFAULT_MAX = 12;
export function detectTaskKind(text) {
    const signals = [
        ['code', /实现|重构|修复|缺陷|bug|单元测试|代码|函数|接口|脚本|编译|部署|api|typescript|javascript|python|sql/i],
        ['data', /数据|表格|csv|excel|统计|指标|计算|回测|数据库|清洗|取数/i],
        ['doc', /报告|文档|总结|ppt|幻灯片|排版|写作|readme|说明书/i],
        ['analysis', /分析|研究|评估|对比|调研|诊断|审查|复盘|推演/i],
    ];
    const hits = signals.filter(([, pattern]) => pattern.test(text)).map(([kind]) => kind);
    if (hits.length === 0)
        return 'mixed';
    if (hits.length > 2)
        return 'mixed';
    return hits[0] ?? 'mixed';
}
function cleanLine(line) {
    return line
        .replace(/^\s*(?:[-*•·]|\d+[.、)）]|[①②③④⑤⑥⑦⑧⑨⑩⑪⑫])\s*/, '')
        .replace(/^\s*/, '')
        .trim();
}
/**
 * 把超长绝对路径压成文件名：标题要给人看，不是给机器看。
 * 例："在 /Users/x/proj/docs/README.md 写入说明" → "在 README.md 写入说明"
 */
export function shortenPaths(text) {
    return text.replace(/(?:\/[\w.@+-]+){2,}\/([\w.@+-]+)/g, '$1');
}
const FILE_NAME = /([\w.@+-]+\.(?:md|ts|tsx|js|mjs|json|csv|xlsx|txt|py|html|pdf|sh|yml|yaml))/i;
/** 一条清单项的"主产物"：能从文本里认出文件名就用文件名，否则用短描述 */
function deliverableFor(item) {
    const match = FILE_NAME.exec(item);
    if (match && match[1])
        return match[1];
    const shortened = shortenPaths(item).trim();
    const brief = shortened.length <= 40 ? shortened : `${shortened.slice(0, 39)}…`;
    return `「${brief}」对应的产物`;
}
function titleFor(text) {
    const shortened = shortenPaths(text).replace(/\s+/g, ' ').trim();
    return shortened.length <= 40 ? shortened : `${shortened.slice(0, 39)}…`;
}
/** ① 用户自己给了清单：编号或项目符号，至少 2 条 */
export function splitExplicitList(text) {
    const lines = text.split(/\r?\n/);
    const items = [];
    for (const line of lines) {
        if (/^\s*(?:[-*•·]|\d+[.、)）]|[①②③④⑤⑥⑦⑧⑨⑩⑪⑫])\s+\S/.test(line)) {
            const value = cleanLine(line);
            if (value.length >= 2)
                items.push(value);
        }
    }
    if (items.length < 2)
        return null;
    return items.slice(0, DEFAULT_MAX);
}
/** ② 文本自带大纲：Markdown 标题或"一、二、三"或"步骤 1" */
export function splitOutline(text) {
    const lines = text.split(/\r?\n/);
    const headings = [];
    const pattern = /^\s*(?:#{1,4}\s+(.+)|[一二三四五六七八九十]+[、.]\s*(.+)|（[一二三四五六七八九十]+）\s*(.+)|步骤\s*\d+[:：]\s*(.+)|Step\s*\d+[:：]\s*(.+))\s*$/;
    for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index] ?? '';
        const match = pattern.exec(line);
        if (!match)
            continue;
        const title = (match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5] ?? '').trim();
        if (title)
            headings.push({ index, title });
    }
    if (headings.length < 2)
        return null;
    const sections = [];
    for (let index = 0; index < headings.length; index += 1) {
        const current = headings[index];
        const next = headings[index + 1];
        if (!current)
            continue;
        const body = lines
            .slice(current.index + 1, next ? next.index : lines.length)
            .join('\n')
            .trim();
        sections.push({ title: current.title, body });
    }
    return sections.slice(0, DEFAULT_MAX);
}
function acceptanceList(items) {
    return items.filter((item) => item.trim().length >= 4);
}
/** ③ 领域模板：任何时候都能给出一个"能开工"的骨架 */
export function templateDrafts(task, kind) {
    const source = `任务原文：${task.slice(0, 400)}`;
    if (kind === 'code') {
        return [
            {
                title: '定位现状与根因',
                goal: '读相关代码与资料，写出现状事实与根因判断。',
                inputs: [source],
                deliverable: '现状与根因说明（含文件:行号证据）',
                acceptance: acceptanceList(['列出至少 3 条可复核的现状事实，并给出文件:行号', '给出根因判断与依据，指出不修会有什么后果']),
                quality: ['只读：不修改任何文件', '结论必须能在代码里回查'],
                dependsOnIndexes: [],
                kind: 'analysis',
                readOnly: true,
            },
            {
                title: '实施必要改动',
                goal: '按根因修改代码，产出可用的改动。',
                inputs: [source, '上游产物：现状与根因说明'],
                deliverable: '代码改动（明确到文件路径）',
                acceptance: acceptanceList(['完成用户要求的改动，并逐处说明理由', '改动后能通过类型检查或编译，贴命令与退出码']),
                quality: ['不顺手改无关代码', '保持既有风格与接口兼容'],
                dependsOnIndexes: [1],
                kind: 'code',
                readOnly: false,
            },
            {
                title: '验证改动',
                goal: '运行相关测试或检查，记录真实结果。',
                inputs: [source, '上游产物：代码改动'],
                deliverable: '验证记录（命令、输出、退出码）',
                acceptance: acceptanceList(['相关测试全部通过且退出码为 0', '失败项如实记录，不隐瞒']),
                quality: ['只跑必要命令，避免重复消耗', '证据必须可复现'],
                dependsOnIndexes: [2],
                kind: 'code',
                readOnly: false,
            },
        ];
    }
    if (kind === 'data') {
        return [
            {
                title: '取数与清洗',
                goal: '收集所需数据，清洗成可用格式。',
                inputs: [source],
                deliverable: '数据文件或表格',
                acceptance: acceptanceList(['数据来源可追溯，字段含义写清楚', '缺失与异常值已处理并说明口径']),
                quality: ['不编造数据', '统一时间与单位口径'],
                dependsOnIndexes: [],
                kind: 'data',
                readOnly: false,
            },
            {
                title: '计算与核对',
                goal: '按口径计算指标，给出结果。',
                inputs: [source, '上游产物：数据文件或表格'],
                deliverable: '结果表或计算结果',
                acceptance: acceptanceList(['计算口径与公式写清楚', '抽样复核至少 3 个数字可由输入复算']),
                quality: ['保留计算脚本或公式', '结果可复现'],
                dependsOnIndexes: [1],
                kind: 'data',
                readOnly: false,
            },
            {
                title: '口径说明与交付',
                goal: '写清口径与限制，交付结果。',
                inputs: [source, '上游产物：结果表或计算结果'],
                deliverable: '口径说明与最终交付说明',
                acceptance: acceptanceList(['口径、假设、限制逐条写明', '结论与数据一致，无夸大']),
                quality: ['让不懂技术的人也能看懂'],
                dependsOnIndexes: [2],
                kind: 'doc',
                readOnly: false,
            },
        ];
    }
    if (kind === 'doc') {
        return [
            {
                title: '取证与要点整理',
                goal: '收集关键事实与出处，整理成要点清单。',
                inputs: [source],
                deliverable: '关键事实清单（含出处）',
                acceptance: acceptanceList(['每条事实都有出处，无法确认的标注待确认', '要点覆盖任务要求的全部主题']),
                quality: ['不编造事实与数字'],
                dependsOnIndexes: [],
                kind: 'analysis',
                readOnly: true,
            },
            {
                title: '撰写主体内容',
                goal: '按要点清单写出交付文档。',
                inputs: [source, '上游产物：关键事实清单'],
                deliverable: '文档文件',
                acceptance: acceptanceList(['结构完整，覆盖全部要点', '每个数字与结论都能追溯到事实清单']),
                quality: ['大白话表述，少用术语', '不写空话套话'],
                dependsOnIndexes: [1],
                kind: 'doc',
                readOnly: false,
            },
            {
                title: '自检与修订',
                goal: '逐条核对要求，修正问题。',
                inputs: [source, '上游产物：文档文件'],
                deliverable: '质检记录与修订说明',
                acceptance: acceptanceList(['逐条核对验收项并给出证据', '发现的问题已修正或如实标注']),
                quality: ['不把未验证项写成已通过'],
                dependsOnIndexes: [2],
                kind: 'analysis',
                readOnly: false,
            },
        ];
    }
    return [
        {
            title: '取证与问题梳理',
            goal: '查清现状与约束，写清要解决的问题。',
            inputs: [source],
            deliverable: '现状与问题清单',
            acceptance: acceptanceList(['列出可复核的现状事实', '写清约束、未知项与主要矛盾']),
            quality: ['只读取证，结论可回查'],
            dependsOnIndexes: [],
            kind: 'analysis',
            readOnly: true,
        },
        {
            title: '给出结论与依据',
            goal: '基于事实给出结论与可执行建议。',
            inputs: [source, '上游产物：现状与问题清单'],
            deliverable: '结论与依据说明',
            acceptance: acceptanceList(['每条结论都有事实支撑', '给出可执行建议与优先级']),
            quality: ['区分事实与推测', '不夸大确定性'],
            dependsOnIndexes: [1],
            kind: 'analysis',
            readOnly: false,
        },
        {
            title: '整理成最终交付',
            goal: '把结论整理成可交付成果。',
            inputs: [source, '上游产物：结论与依据说明'],
            deliverable: '最终交付物',
            acceptance: acceptanceList(['覆盖任务要求的每一部分', '结论与证据一致，无遗漏']),
            quality: ['大白话，能直接给人看'],
            dependsOnIndexes: [2],
            kind: 'doc',
            readOnly: false,
        },
    ];
}
export function draftToSubtask(draft, index, ids) {
    const id = `T${index}`;
    const acceptance = draft.acceptance.map((text, position) => ({
        id: acceptanceId(position + 1),
        text: text.trim(),
    }));
    return {
        id,
        title: draft.title.trim().slice(0, 40),
        goal: draft.goal.trim(),
        inputs: draft.inputs.filter(Boolean).slice(0, 6),
        deliverable: draft.deliverable.trim(),
        acceptance,
        quality: draft.quality.filter(Boolean).slice(0, 4),
        dependsOn: draft.dependsOnIndexes
            .map((oneBased) => ids[oneBased - 1] ?? `T${oneBased}`)
            .filter((value, position, list) => value !== id && list.indexOf(value) === position),
        kind: draft.kind,
        readOnly: draft.readOnly,
    };
}
/** 零模型开销的拆解：清单 → 大纲 → 模板 */
export function decomposeLocal(task, options = {}) {
    const max = Math.max(2, Math.min(DEFAULT_MAX, options.maxSubtasks ?? DEFAULT_MAX));
    const kind = detectTaskKind(task);
    const explicit = splitExplicitList(task);
    if (explicit && explicit.length >= 2) {
        // 编号清单通常隐含先后顺序：默认串行（用"分别/独立/并行"显式声明才会并行），
        // 宁可少并行，也不要把有依赖的步骤同时跑。
        const drafts = explicit.slice(0, max).map((item, index) => ({
            title: titleFor(item),
            goal: `完成「${shortenPaths(item).slice(0, 120)}」这一项。`,
            inputs: [`任务原文：${task.slice(0, 300)}`],
            deliverable: deliverableFor(item),
            acceptance: [`产出与「${shortenPaths(item).slice(0, 60)}」一致，可被他人复核`],
            quality: ['只做这一项，不扩大范围'],
            dependsOnIndexes: index > 0 && !/分别|独立|并行/.test(item) ? [index] : [],
            kind,
            readOnly: false,
        }));
        return { strategy: 'explicit', subtasks: buildSubtasks(drafts) };
    }
    const outline = splitOutline(task);
    if (outline && outline.length >= 2) {
        const drafts = outline.slice(0, max).map((section, index) => ({
            title: titleFor(section.title),
            goal: `完成「${section.title.slice(0, 80)}」这一节。`,
            inputs: [`任务原文：${task.slice(0, 300)}`, ...(section.body ? [`本节原始内容：${section.body.slice(0, 200)}`] : [])],
            deliverable: deliverableFor(section.title),
            acceptance: [`内容覆盖本节要求，关键事实可回查`],
            quality: ['不写与本节目无关的内容'],
            dependsOnIndexes: index > 0 ? [index] : [],
            kind,
            readOnly: false,
        }));
        return { strategy: 'outline', subtasks: buildSubtasks(drafts) };
    }
    return { strategy: 'template', subtasks: buildSubtasks(templateDrafts(task, kind)) };
}
function buildSubtasks(drafts) {
    const ids = drafts.map((_, index) => `T${index + 1}`);
    return drafts.map((draft, index) => draftToSubtask(draft, index + 1, ids));
}
/** ④ 什么时候才值得花一次模型调用：长、且没有现成结构 */
export function needsModelPlanning(task, local) {
    if (local.strategy === 'explicit' || local.strategy === 'outline')
        return false;
    const length = task.trim().length;
    if (length < 200)
        return false;
    const hasMultipleDeliverables = /(报告|文档|表格|csv|代码|脚本|ppt|图|清单)/gi.test(task);
    return hasMultipleDeliverables || length >= 260;
}
export const PLANNER_INSTRUCTION = [
    '你是任务拆解器。把用户任务拆成 2-8 个子任务，每个子任务必须"单一目标、单一产物、可独立验收"。',
    '只输出 JSON：{"intent":"一句话复述","subtasks":[{"title":"≤40字","goal":"一句话，不含并列词","inputs":["输入"],"deliverable":"一个主产物","acceptance":["验收1","验收2"],"quality":["质量要求"],"dependsOn":[1],"kind":"code|data|doc|analysis|mixed","readOnly":false}]}',
    'dependsOn 用 1 开始的序号表示前置子任务。不含"并且/同时/另外/以及/然后"等并列表达。不要解释，不要代码块。',
].join('\n');
function readStrings(value, max, maxChars) {
    const list = Array.isArray(value) ? value : [];
    const result = [];
    for (const item of list) {
        const text = typeof item === 'string' ? item.trim() : '';
        if (!text)
            continue;
        result.push(text.slice(0, maxChars));
        if (result.length >= max)
            break;
    }
    return result;
}
function readIndexes(value) {
    const list = Array.isArray(value) ? value : [];
    const result = [];
    for (const item of list) {
        const text = String(item ?? '').trim();
        const match = /^T?(\d+)$/i.exec(text);
        const number = match ? Number(match[1]) : 0;
        if (number >= 1)
            result.push(number);
    }
    return [...new Set(result)];
}
/** 把模型输出规范化成子任务；不合规就带着具体问题返回失败，便于上层重问一次 */
export function normalizeModelPayload(payload, task, options = {}) {
    const max = Math.max(2, Math.min(DEFAULT_MAX, options.maxSubtasks ?? DEFAULT_MAX));
    if (!payload || typeof payload !== 'object')
        return fail(failure('DECOMPOSE_EMPTY', '模型没有返回拆解结果'));
    const record = payload;
    const rawList = Array.isArray(record.subtasks) ? record.subtasks : Array.isArray(record.items) ? record.items : Array.isArray(record) ? record : [];
    const drafts = [];
    for (const raw of rawList) {
        if (!raw || typeof raw !== 'object')
            continue;
        const item = raw;
        const title = String(item.title ?? item.name ?? '').trim();
        const goal = String(item.goal ?? item.objective ?? '').trim();
        const deliverable = String(item.deliverable ?? item.artifact ?? item.output ?? '').trim();
        if (!title || !goal)
            continue;
        const kindText = String(item.kind ?? '').trim().toLowerCase();
        const kind = ['code', 'data', 'doc', 'analysis', 'mixed'].includes(kindText) ? kindText : detectTaskKind(`${title} ${goal}`);
        drafts.push({
            title,
            goal,
            inputs: readStrings(item.inputs, 4, 200),
            deliverable,
            acceptance: readStrings(item.acceptance ?? item.acceptances, 5, 200),
            quality: readStrings(item.quality ?? item.requirements, 4, 200),
            dependsOnIndexes: readIndexes(item.dependsOn ?? item.depends ?? item.after),
            kind,
            readOnly: item.readOnly === true || kind === 'analysis',
        });
        if (drafts.length >= max)
            break;
    }
    if (drafts.length < 2)
        return fail(failure('DECOMPOSE_EMPTY', '模型只给出 1 个子任务或没有给出子任务'));
    const subtasks = buildSubtasks(drafts);
    const ids = subtasks.map((item) => item.id);
    const problems = [];
    for (const subtask of subtasks) {
        for (const issue of checkAtomic(subtask, ids)) {
            problems.push(`${subtask.id} ${issue.field}: ${issue.message}`);
        }
    }
    if (problems.length > 0) {
        return fail(failure('DECOMPOSE_NOT_ATOMIC', problems.slice(0, 12).join('；'), { detail: problems }));
    }
    const intent = String(record.intent ?? record.summary ?? '').trim().slice(0, 120) || task.slice(0, 60);
    return ok({ intent, subtasks });
}
