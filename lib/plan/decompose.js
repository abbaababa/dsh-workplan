// 任务拆解（9.1.0 重写）。
//
// 四条路径，按"先省钱、后智能"排序：
//   ① explicit —— 用户自己给了编号清单（零模型调用）；
//   ② outline  —— 用户给了大纲/标题（零模型调用）；
//   ③ model    —— 你指定的模型 + 你指定的推理等级做语义拆解（主路径）；
//   ④ template —— 只有模型不可用时才用领域模板，并写进 plan.degradation（界面可见）。
//
// 修复 9.0.0 的病根：
//   - 模型拆解被原子性检查误杀后"静默"退回模板 → 现在失败会记录原因，且先让模型自纠一次；
//   - 依赖序号按原始列表计、过滤后错位 → 现在先建"旧序号→新 id"映射；
//   - analysis 一律强制只读、交付物是文件也不许写 → 现在由交付物决定读写；
//   - 超长清单/大纲静默截断丢内容 → 现在截断会写进 notes，并由覆盖对账拦住漏项。
import { failure } from '../core/errors.js';
import { newNonce } from '../core/ids.js';
import { fail, ok } from '../core/result.js';
import { checkAtomic, checkSubtasks } from './atomicity.js';
import { validateDependencies } from './graph.js';
import { normalizeTaskText } from '../triage/rules.js';
const KIND_RULES = [
    { kind: 'code', pattern: /(代码|函数|模块|重构|bug|单元测试|接口|src\/|\.ts\b|\.js\b|编译|部署|脚本)/i },
    { kind: 'data', pattern: /(数据|csv|表格|统计|指标|清洗|口径|数据库|sql)/i },
    { kind: 'doc', pattern: /(报告|文档|周报|日报|方案书|说明书|readme|ppt|幻灯片|文案|总结)/i },
    { kind: 'analysis', pattern: /(分析|研究|评估|判断|推演|预测|走势|风险|对比|复盘)/i },
];
export function detectTaskKind(text) {
    const value = String(text ?? '');
    let hits = 0;
    let kind = 'mixed';
    for (const rule of KIND_RULES) {
        if (rule.pattern.test(value)) {
            hits += 1;
            if (hits === 1)
                kind = rule.kind;
        }
    }
    return hits === 1 ? kind : 'mixed';
}
/** 把标题/目标里的绝对路径压成文件名：给人的标题不需要一整条路径 */
export function shortenPaths(text) {
    return String(text ?? '').replace(/(?:\/[\w.\-]+){2,}\/([\w.\-]+)/g, '$1').replace(/\s+/g, ' ').trim();
}
/** 显式清单：只把"像步骤"的行当清单；"要求：1) 不超过 500 字"这类约束不算步骤 */
export function splitExplicitList(text) {
    const lines = normalizeTaskText(text).split('\n');
    const items = [];
    for (const line of lines) {
        const match = /^\s*(?:\d+[.、)）]|[-*•])\s+(.+)$/.exec(line);
        if (!match?.[1])
            continue;
        items.push(match[1].trim());
    }
    if (items.length < 2)
        return [];
    // 全部条目都像"约束"（没有动作词、没有路径）时，不把它们当步骤
    const hasAction = items.some((item) => /(写|读|改|查|跑|测|算|画|建|拆|移|做|生成|整理|分析|核对|验证|部署|实现|提取|提交|导出)/.test(item));
    const hasPath = items.some((item) => /(\/Users\/|\.(ts|js|md|json|csv|xlsx|py|html)\b)/i.test(item));
    if (!hasAction && !hasPath)
        return [];
    return items;
}
export function splitOutline(text) {
    const lines = normalizeTaskText(text).split('\n');
    const sections = [];
    let current = null;
    for (const line of lines) {
        const heading = /^#{1,6}\s+(.+)$/.exec(line) ??
            /^(?:[一二三四五六七八九十]+)[、.．]\s*(.+)$/.exec(line) ??
            /^第[一二三四五六七八九十\d]+[章节部分]\s*[:：]?\s*(.+)$/.exec(line);
        if (heading?.[1]) {
            if (current)
                sections.push(current);
            current = { title: heading[1].trim(), body: '' };
            continue;
        }
        if (current)
            current.body += `${line}\n`;
    }
    if (current)
        sections.push(current);
    return sections.filter((section) => section.title.length > 0);
}
/** 交付物：能拿到路径就用路径，否则给一个可判定的说明 */
const FILE_EXT = 'ts|tsx|js|mjs|json|md|csv|xlsx|docx|pdf|html|py';
const ABS_PATH = new RegExp(`(?:^|\\s)(\\/[\\w.\\-]+(?:\\/[\\w.\\-]+)+\\.(?:${FILE_EXT}))(?=\\s|$|[，。；,;])`);
const REL_PATH = new RegExp(`(?:^|\\s)((?:[\\w.\\-]+\\/)+[\\w.\\-]+\\.(?:${FILE_EXT}))(?=\\s|$|[，。；,;])`);
function deliverableOf(line, kind) {
    const abs = ABS_PATH.exec(line);
    if (abs?.[1])
        return abs[1];
    const rel = REL_PATH.exec(line);
    if (rel?.[1])
        return rel[1];
    if (kind === 'code')
        return '代码改动';
    if (kind === 'data')
        return '数据处理结果';
    if (kind === 'doc')
        return '文档文件';
    if (kind === 'analysis')
        return '分析结论';
    return '交付说明';
}
function readOnlyOf(line, deliverable) {
    if (/(\.(ts|tsx|js|mjs|json|md|csv|xlsx|docx|pdf|html|py)\b|\/)/.test(deliverable))
        return false;
    const writes = /(写|改|生成|创建|制作|补上|提取|导出|修复|重构|部署|整理)/.test(line);
    return !writes;
}
function draftFromLine(line) {
    const kind = detectTaskKind(line);
    const clean = shortenPaths(line);
    const deliverable = deliverableOf(line, kind);
    return {
        title: clean.length <= 38 ? clean : `${clean.slice(0, 36)}…`,
        goal: line,
        inputs: [],
        deliverable,
        acceptance: ['完成后给出可核验的证据（文件/命令退出码/数据出处）'],
        quality: ['不编造，无法确认的标注"待确认"'],
        kind,
        readOnly: readOnlyOf(line, deliverable),
        workload: 'small',
    };
}
/** 领域模板：只在模型不可用时使用 */
export function templateDrafts(task, kind) {
    const base = {
        code: [
            {
                title: '定位问题与改动点',
                goal: '读代码找出需要改动的位置，产出清单。',
                inputs: [shortenPaths(task)],
                deliverable: '问题清单',
                acceptance: ['列出至少 3 处问题并给出文件:行号'],
                quality: ['只读，不许改文件'],
                kind: 'code',
                readOnly: true,
                workload: 'small',
            },
            {
                title: '实施最小改动',
                goal: '按清单完成代码改动，保持最小改动。',
                inputs: ['上游问题清单'],
                deliverable: '代码改动',
                acceptance: ['改动范围与清单一致'],
                quality: ['不引入无关重构'],
                kind: 'code',
                readOnly: false,
                workload: 'medium',
            },
            {
                title: '运行测试并收尾',
                goal: '运行测试确认改动可用，记录结果。',
                inputs: ['上游代码改动'],
                deliverable: '测试结果记录',
                acceptance: ['测试命令退出码为 0'],
                quality: ['失败的用例要如实列出'],
                kind: 'code',
                readOnly: false,
                workload: 'small',
            },
        ],
        data: [
            {
                title: '取数与清洗',
                goal: '获取原始数据并清洗成可用格式。',
                inputs: [shortenPaths(task)],
                deliverable: '清洗后的数据文件',
                acceptance: ['说明数据来源与清洗规则'],
                quality: ['不编造数据'],
                kind: 'data',
                readOnly: false,
                workload: 'medium',
            },
            {
                title: '计算指标',
                goal: '按口径计算关键指标。',
                inputs: ['上游数据文件'],
                deliverable: '指标结果',
                acceptance: ['每个指标都有计算口径'],
                quality: ['口径写清楚，不模糊'],
                kind: 'data',
                readOnly: false,
                workload: 'medium',
            },
            {
                title: '核对与呈现',
                goal: '核对结果并整理成可读输出。',
                inputs: ['上游指标结果'],
                deliverable: '结果说明',
                acceptance: ['抽样复核至少 2 项'],
                quality: ['单位与口径一致'],
                kind: 'data',
                readOnly: false,
                workload: 'small',
            },
        ],
        doc: [
            {
                title: '取证与要点',
                goal: '收集事实与出处，整理成要点清单。',
                inputs: [shortenPaths(task)],
                deliverable: '关键事实清单',
                acceptance: ['每条事实都有出处'],
                quality: ['只读，不编造'],
                kind: 'doc',
                readOnly: true,
                workload: 'medium',
            },
            {
                title: '撰写主体',
                goal: '按要点清单写出交付文档。',
                inputs: ['上游事实清单'],
                deliverable: '文档文件',
                acceptance: ['结构完整且覆盖全部要点'],
                quality: ['大白话，少用术语'],
                kind: 'doc',
                readOnly: false,
                workload: 'medium',
            },
            {
                title: '校对与定稿',
                goal: '逐条核对要求并修正问题。',
                inputs: ['上游文档'],
                deliverable: '定稿说明',
                acceptance: ['逐条回应验收项并给出证据'],
                quality: ['不把未验证项写成已通过'],
                kind: 'doc',
                readOnly: false,
                workload: 'small',
            },
        ],
        analysis: [
            {
                title: '明确口径与取证',
                goal: '确认数据来源与口径，收集可用事实。',
                inputs: [shortenPaths(task)],
                deliverable: '口径与事实清单',
                acceptance: ['写清数据来源与时间范围'],
                quality: ['只读，不编造'],
                kind: 'analysis',
                readOnly: true,
                workload: 'medium',
            },
            {
                title: '分析与推演',
                goal: '按口径完成分析并给出结论。',
                inputs: ['上游口径与事实清单'],
                deliverable: '分析结论',
                acceptance: ['每个结论都能追溯到事实'],
                quality: ['区分事实与推测'],
                kind: 'analysis',
                readOnly: false,
                workload: 'medium',
            },
            {
                title: '校验与结论',
                goal: '校验关键数字并给出最终结论。',
                inputs: ['上游分析结论'],
                deliverable: '校验记录',
                acceptance: ['抽查至少 2 个关键数字'],
                quality: ['不一致要说明原因'],
                kind: 'analysis',
                readOnly: false,
                workload: 'small',
            },
        ],
        mixed: [
            {
                title: '拆解与取证',
                goal: '明确范围并收集完成任务所需材料。',
                inputs: [shortenPaths(task)],
                deliverable: '材料清单',
                acceptance: ['列出关键材料与出处'],
                quality: ['只读'],
                kind: 'mixed',
                readOnly: true,
                workload: 'medium',
            },
            {
                title: '执行主体工作',
                goal: '按清单完成主体工作并产出交付物。',
                inputs: ['上游材料清单'],
                deliverable: '交付物',
                acceptance: ['交付物真实存在且可核验'],
                quality: ['不编造'],
                kind: 'mixed',
                readOnly: false,
                workload: 'medium',
            },
            {
                title: '核对与收尾',
                goal: '核对交付物并给出结论。',
                inputs: ['上游交付物'],
                deliverable: '核对记录',
                acceptance: ['逐条回应验收项'],
                quality: ['未通过要如实说明'],
                kind: 'mixed',
                readOnly: false,
                workload: 'small',
            },
        ],
    };
    return base[kind];
}
/** 草稿 → 子任务：id 由外部序号决定，依赖按 id 解析 */
export function draftToSubtask(draft, index, ids) {
    const id = ids[index - 1] ?? `T${index}`;
    return {
        id,
        title: draft.title,
        goal: draft.goal,
        inputs: draft.inputs,
        deliverable: draft.deliverable,
        acceptance: draft.acceptance.map((text, position) => ({ id: `A${position + 1}`, text })),
        quality: draft.quality,
        dependsOn: [],
        kind: draft.kind,
        readOnly: draft.readOnly,
        nonce: newNonce(),
        workload: draft.workload,
    };
}
/** 把草稿列表转成子任务，并按"默认串行"建依赖（显式并行时才不串） */
export function buildSubtasks(drafts, text) {
    const ids = drafts.map((_, index) => `T${index + 1}`);
    const parallel = /(分别|独立|并行|互不依赖)/.test(text);
    return drafts.map((draft, index) => {
        const item = draftToSubtask(draft, index + 1, ids);
        if (!parallel && index > 0)
            item.dependsOn = [ids[index - 1]];
        return item;
    });
}
/** 本地拆解：清单 → 大纲 → 单任务 → 模板。返回的 subtasks 已可用（模型可用时会被替换） */
export function decomposeLocal(rawText) {
    const text = normalizeTaskText(rawText);
    const notes = [];
    const list = splitExplicitList(text);
    if (list.length >= 2) {
        const capped = list.slice(0, 12);
        if (list.length > capped.length)
            notes.push(`清单共 ${list.length} 项，已按上限保留前 ${capped.length} 项（其余必须由模型重拆或人工补）`);
        return { strategy: 'explicit', subtasks: buildSubtasks(capped.map(draftFromLine), text), notes };
    }
    const outline = splitOutline(text);
    if (outline.length >= 2) {
        const capped = outline.slice(0, 12);
        if (outline.length > capped.length)
            notes.push(`大纲共 ${outline.length} 节，已按上限保留前 ${capped.length} 节`);
        const drafts = capped.map((section) => draftFromLine(`${section.title}：${section.body.trim() || section.title}`));
        return { strategy: 'outline', subtasks: buildSubtasks(drafts, text), notes };
    }
    const heavy = /(项目|系统|整体|全面|所有|全部|方案|报告|分析|复杂|研究|评估|设计|规划)/.test(text);
    if (text.length <= 120 && !heavy && !/(并且|同时|然后|步骤|首先)/.test(text)) {
        const draft = {
            title: shortenPaths(text).slice(0, 38) || '完成用户要求',
            goal: text || '完成用户要求',
            inputs: [],
            deliverable: deliverableOf(text, detectTaskKind(text)),
            acceptance: ['完成后给出可核验的证据'],
            quality: ['不编造'],
            kind: detectTaskKind(text),
            readOnly: false,
            workload: 'small',
        };
        return { strategy: 'single', subtasks: buildSubtasks([draft], text), notes };
    }
    const kind = detectTaskKind(text);
    return {
        strategy: 'template',
        subtasks: buildSubtasks(templateDrafts(text, kind), text),
        notes: [...notes, `本地模板（${kind}）只是兜底，模型可用时应改用模型拆解`],
    };
}
/** 是否值得花一次模型调用：只有走到模板兜底时才值得 */
export function needsModelPlanning(_text, local) {
    return local.strategy === 'template';
}
export const PLANNER_INSTRUCTION = [
    '你是任务拆解器。把用户任务拆成可独立执行的子任务，只输出 JSON：',
    '{"intent":"一句话概括","subtasks":[{"title":"≤20字","goal":"单一目标一句话","inputs":["需要的东西"],"deliverable":"唯一主产物","acceptance":["验收1","验收2"],"quality":["质量要求"],"dependsOn":[序号],"kind":"code|data|doc|analysis|mixed","readOnly":false,"workload":"small|medium|large"}]',
    '规则：',
    '1) 3-6 个；每个只能有一个目标、一个主产物；不许用"并且/同时"塞两件事；',
    '2) dependsOn 用 1 起的序号指向上面的子任务；没有依赖就空数组；',
    '3) deliverable 是文件时 readOnly 必须 false；纯只读调研才 true；',
    '4) workload=large 表示单个子代理做不完，必须拆小；',
    '5) acceptance 写"怎么算过"，必须可核验（文件存在/命令退出码/数字出处）；',
    '6) 任务里已有【用户补充确认】时，不要再拆"确认口径/确认需求"类子任务，直接按已确认内容执行；',
    '7) 不要输出解释，不要 Markdown 代码围栏。',
].join('\n');
const CATCH_ALL = /(所有|全部|一切|整个项目|everything|all the)/i;
function readModelSubtasks(payload) {
    const record = (payload && typeof payload === 'object' ? payload : {});
    const raw = Array.isArray(record.subtasks) ? record.subtasks : [];
    const result = [];
    for (const item of raw.slice(0, 8)) {
        if (!item || typeof item !== 'object')
            continue;
        const value = item;
        const title = typeof value.title === 'string' ? value.title.trim() : '';
        const goal = typeof value.goal === 'string' ? value.goal.trim() : '';
        if (!title || !goal)
            continue;
        const deliverable = typeof value.deliverable === 'string' ? value.deliverable.trim() : '';
        const kind = ['code', 'data', 'doc', 'analysis', 'mixed'].find((candidate) => candidate === value.kind) ?? 'mixed';
        const acceptance = Array.isArray(value.acceptance)
            ? value.acceptance.filter((entry) => typeof entry === 'string' && entry.trim().length > 0)
            : [];
        const quality = Array.isArray(value.quality)
            ? value.quality.filter((entry) => typeof entry === 'string' && entry.trim().length > 0)
            : [];
        const inputs = Array.isArray(value.inputs)
            ? value.inputs.filter((entry) => typeof entry === 'string')
            : [];
        const dependsOn = Array.isArray(value.dependsOn)
            ? value.dependsOn
                .map((entry) => (typeof entry === 'number' ? entry : typeof entry === 'string' ? Number(entry.replace(/^\D+/, '')) : NaN))
                .filter((entry) => Number.isInteger(entry) && entry >= 1)
            : [];
        const workload = ['small', 'medium', 'large'].find((candidate) => candidate === value.workload) ?? 'medium';
        const readOnlyRaw = typeof value.readOnly === 'boolean' ? value.readOnly : false;
        result.push({
            title,
            goal,
            inputs,
            deliverable,
            acceptance: acceptance.length > 0 ? acceptance : [],
            quality,
            dependsOn: [...new Set(dependsOn)],
            kind,
            readOnly: readOnlyRaw,
            workload,
        });
    }
    return result;
}
/** 模型输出规范化：先建序号映射，再发 id，再校验依赖与原子性 */
export function normalizeModelPayload(payload, task) {
    const record = (payload && typeof payload === 'object' ? payload : {});
    const models = readModelSubtasks(record);
    if (models.length === 0)
        return fail(failure('DECOMPOSE_EMPTY', '模型没有给出任何子任务'));
    if (models.some((item) => CATCH_ALL.test(`${item.title}${item.goal}${item.deliverable}`) && item.deliverable.length <= 6)) {
        return fail(failure('DECOMPOSE_EMPTY', '模型输出的是"做全部"这种假拆解'));
    }
    const ids = models.map((_, index) => `T${index + 1}`);
    for (const [index, item] of models.entries()) {
        for (const number of item.dependsOn) {
            if (number < 1 || number > models.length || number === index + 1) {
                return fail(failure('DECOMPOSE_INVALID', `依赖序号越界或自依赖：T${index + 1} → ${number}`));
            }
        }
    }
    const subtasks = models.map((item, index) => {
        const deliverable = item.deliverable || deliverableOf(item.goal, item.kind);
        const readOnly = /(\.(ts|tsx|js|mjs|json|md|csv|xlsx|docx|pdf|html|py)\b|\/)/.test(deliverable)
            ? false
            : item.readOnly;
        return {
            id: ids[index],
            title: shortenPaths(item.title).slice(0, 40),
            goal: item.goal,
            inputs: item.inputs.length > 0 ? item.inputs : [],
            deliverable,
            acceptance: item.acceptance.length > 0
                ? item.acceptance.slice(0, 5).map((text, position) => ({ id: `A${position + 1}`, text }))
                : [{ id: 'A1', text: '完成后给出可核验的证据' }],
            quality: item.quality,
            dependsOn: item.dependsOn
                .map((number) => ids[number - 1])
                .filter((value) => typeof value === 'string' && value !== ids[index]),
            kind: item.kind,
            readOnly,
            nonce: newNonce(),
            workload: item.workload,
        };
    });
    for (const item of subtasks) {
        for (const dependency of item.dependsOn) {
            if (!ids.includes(dependency))
                return fail(failure('DECOMPOSE_INVALID', `依赖序号越界：${item.id} → ${dependency}`));
        }
    }
    const graphProblems = validateDependencies(subtasks);
    if (graphProblems.length > 0) {
        return fail(failure('DECOMPOSE_INVALID', graphProblems.map((item) => item.message).join('；')));
    }
    const atomic = checkSubtasks(subtasks);
    if (!atomic.ok)
        return fail(atomic.error);
    const intentRaw = typeof record.intent === 'string' && record.intent.trim() ? record.intent.trim() : '';
    return ok({ intent: intentRaw || shortenPaths(task).slice(0, 60), subtasks });
}
/** 给模型的拆解提示（供 service 直接拼 prompt） */
export function plannerPrompt(task, previousError) {
    const retry = previousError ? `\n\n上一轮没通过的原因（必须改掉）：${previousError.slice(0, 200)}` : '';
    return `${PLANNER_INSTRUCTION}\n\n用户任务：\n${task.slice(0, 4_000)}${retry}`;
}
/** 覆盖对账：原文里的每个"明确要求"都要落到某个子任务的验收/目标里，否则拒绝 */
export function coverageGaps(task, subtasks) {
    const requirements = normalizeTaskText(task)
        .split(/[。；\n]/)
        .map((line) => line.trim())
        .filter((line) => /(必须|要求|不超过|至少|禁止|不要|格式|字数|口径)/.test(line))
        .slice(0, 8);
    const haystack = subtasks.map((item) => `${item.goal} ${item.acceptance.map((entry) => entry.text).join(' ')}`).join(' ');
    const gaps = [];
    for (const requirement of requirements) {
        const keyword = requirement.replace(/[，。；：、\s]/g, '').slice(0, 8);
        if (keyword.length < 3)
            continue;
        if (!haystack.includes(keyword))
            gaps.push(requirement.slice(0, 60));
    }
    return gaps;
}
/** 原子性检查（导出给 service 复用） */
export function subtaskErrors(subtask, ids) {
    return checkAtomic(subtask, ids)
        .filter((issue) => issue.severity === 'error')
        .map((issue) => issue.message);
}
