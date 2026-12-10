// 任务拆解（9.1.0 第六次全量重写：拆解顺手投"模型票"）。
//
// 四条路径，按"先省钱、后智能"排：
//   ① explicit —— 用户自己给了编号清单：零模型调用，直接拆；
//   ② outline  —— 用户给了大纲/标题：零模型调用，按节拆；
//   ③ single   —— 明显的一趟活：零模型调用，单子任务；
//   ④ template —— 只有模型不可用/拆不动时才用领域模板兜底，并把原因写进 degradation。
//
// 本模块只回答"拆成几个、每个干什么"。定档（light/heavy/critical）仍由 service 统一做，
// 但拆解顺手多了一件事：**模型在拆解的同一次输出里给出 effortHint（难度建议）**，
// 这里负责把这张"模型票"读出来、校验干净、写进 Subtask.effortHint。
// 为什么放在拆解里：模型已经读完整个任务，它顺口说一句"这步是重活"几乎不额外花钱；
// 单独再调一次模型专门定档，既慢又贵，还会多一次失败点。
//
// 这张票只做三件事，绝不多做：
//   - 缺失 → 弃权（本地清单/大纲/单任务/模板路径天然没有票，保持缺省）；
//   - 非法（tier 不认识 / confidence 不是 0..1 的有限数）→ 弃权，绝不猜、绝不"修"成合法值；
//   - 合法 → 原样写进 Subtask.effortHint，由 service 的共识档（规则票 + 模型票 + 风险下限）去用。
// 换句话说：这里**不决定**最终档位，只是把模型的意见如实登记。
//
// 9.0.0 的四个病根，这里从设计上根除（第五、六次重写继续保持）：
//   1) 模型拆解被原子性检查误杀后"静默"退回模板 → 失败把原因交给调用方，
//      调用方据此让模型自纠一次；模板兜底必须带 degradation，界面看得见。
//   2) 依赖序号按"过滤前"的原始列表计，过滤后错位 → 先定最终顺序，建好
//      "旧序号 → 新 id"映射再解析依赖；越界依赖直接报错，绝不猜。
//   3) analysis 一律强制只读、交付物是文件也不许写 → 由"主产物是不是文件"决定读写。
//   4) 超长清单/大纲静默截断丢内容 → 截断写进 notes，并由覆盖对账（coverageGaps）拦住漏项。
//
// 第六次重写把各条路径的"草稿工厂"整理成一组纯函数；拆解结果、提示词、失败文案、
// 模板文字与上一版逐字一致（调用方、界面和测试都按这些文字核对）。
import { failure } from '../core/errors.js';
import { acceptanceId, newNonce, subtaskId } from '../core/ids.js';
import { fail, ok } from '../core/result.js';
import { normalizeTaskText } from '../triage/rules.js';
import { checkAtomic, checkSubtasks, isFileDeliverable, MAX_SUBTASKS } from './atomicity.js';
import { validateDependencies } from './graph.js';
const TASK_KINDS = ['code', 'data', 'doc', 'analysis', 'mixed'];
const WORKLOADS = ['small', 'medium', 'large'];
/** 模型票只认这三档；与 core/types.ts 的 EffortTier 保持一致 */
const EFFORT_TIERS = ['light', 'heavy', 'critical'];
/** 一次本地拆解（清单/大纲）最多收多少项：再多就该交给模型重拆 */
export const MAX_LOCAL_ITEMS = 12;
// ————————————————————— 文本小工具 —————————————————————
/** 压成一行：所有空白折叠成单个空格（标题/路径比较前必须归一） */
function flatten(text) {
    return String(text ?? '')
        .replace(/\s+/g, ' ')
        .trim();
}
/** 一行 + 硬截断（用于提示词与清单里的短标签） */
function oneLineText(text, maxChars) {
    const flat = flatten(text);
    return flat.length <= maxChars ? flat : `${flat.slice(0, Math.max(0, maxChars - 1))}…`;
}
/** 保留原文的多行截断，并显式标注截断量（绝不静默丢内容） */
function truncate(text, maxChars) {
    const value = String(text ?? '');
    return value.length <= maxChars ? value : `${value.slice(0, maxChars)}…（原文较长，已截断 ${value.length - maxChars} 字符）`;
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
/** 取字符串字段：非字符串一律当"没有"，不猜不编 */
function textOf(value) {
    return typeof value === 'string' ? value.trim() : '';
}
/** 取字符串数组：丢掉空串与超量项 */
function textListOf(value, limit) {
    if (!Array.isArray(value))
        return [];
    const result = [];
    for (const item of value) {
        const text = textOf(item);
        if (!text)
            continue;
        result.push(text);
        if (result.length === limit)
            break;
    }
    return result;
}
// ————————————————————— 领域识别 —————————————————————
/**
 * 领域信号词：命中次数最多、且不并列，才算该领域。
 * 并列或全不命中 → mixed（让模型/模板按通用路径处理），绝不硬猜。
 */
const KIND_SIGNALS = [
    {
        kind: 'code',
        pattern: /(代码|函数|模块|重构|缺陷|bug|单元测试|测试用例|接口|编译|部署|脚本|src\/|\.ts\b|\.tsx\b|\.js\b|\.mjs\b|实现|修复|commit|git)/gi,
    },
    { kind: 'data', pattern: /(数据|csv|xlsx|表格|统计|指标|清洗|口径|数据库|sql|图表|汇总|透视|报表)/gi },
    { kind: 'doc', pattern: /(报告|文档|周报|日报|月报|方案书|说明书|readme|ppt|幻灯片|文案|总结|纪要|大纲|手册|简历)/gi },
    { kind: 'analysis', pattern: /(分析|研究|评估|判断|推演|预测|走势|风险|对比|复盘|结论|根因|诊断)/gi },
];
/** 数命中次数：每次都新建正则，避免 /g 的 lastIndex 在多次调用间串味 */
function countMatches(text, pattern) {
    const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
    let count = 0;
    for (const match of text.matchAll(new RegExp(pattern.source, flags))) {
        if (match)
            count += 1;
    }
    return count;
}
export function detectTaskKind(text) {
    const value = String(text ?? '');
    let best = 'mixed';
    let bestScore = 0;
    let tied = false;
    for (const rule of KIND_SIGNALS) {
        const score = countMatches(value, rule.pattern);
        if (score === 0)
            continue;
        if (score > bestScore) {
            best = rule.kind;
            bestScore = score;
            tied = false;
        }
        else if (score === bestScore) {
            tied = true;
        }
    }
    return bestScore === 0 || tied ? 'mixed' : best;
}
// ————————————————————— 路径压缩 —————————————————————
/** 把标题/目标里的长路径压成文件名：给人的标题不需要一整条路径 */
export function shortenPaths(text) {
    return flatten(String(text ?? '')
        .replace(/(?:[A-Za-z]:)?(?:\/[\w.\-]+){2,}\/([\w.\-]+)/g, '$1')
        .replace(/(?:[A-Za-z]:)?(?:\\[\w.\-]+){2,}\\([\w.\-]+)/g, '$1'));
}
// ————————————————————— 显式清单 —————————————————————
/** 编号/项目符号行："要求：1）不超过 500 字"这类约束不算步骤（还要过下面的动作/路径闸门） */
const LIST_LINE = /^\s*(?:\d+[.、)）]|[-*•])\s+(.+)$/;
/** 清单里出现路径：说明这是要动手的具体事项，不是纯口径约束 */
const LIST_PATH = /(\/Users\/|~\/|src\/|\/[\w.\-]+\/|\.(ts|tsx|js|mjs|json|md|csv|xlsx|py|html)\b)/i;
/** 清单里的动作词：至少一项在"做事"，才算步骤清单 */
const LIST_ACTION = /(写|读|改|查|跑|测|算|画|建|拆|移|做|生成|整理|分析|核对|验证|部署|实现|提取|提交|导出|修复|重构|清洗|补|加|删)/;
export function splitExplicitList(text) {
    const items = [];
    for (const line of normalizeTaskText(String(text ?? '')).split('\n')) {
        const value = LIST_LINE.exec(line)?.[1]?.trim();
        if (value)
            items.push(value);
    }
    if (items.length < 2)
        return [];
    const hasAction = items.some((item) => LIST_ACTION.test(item));
    const hasPath = items.some((item) => LIST_PATH.test(item));
    // 整份"清单"既没有动作、也没有路径：它是约束条款，不是执行步骤
    if (!hasAction && !hasPath)
        return [];
    return items;
}
/** 标题行：Markdown 井号 / 一、二、 / 第 N 章 */
const OUTLINE_HEADINGS = [
    /^#{1,6}\s+(.+)$/,
    /^\s*[（(]?([一二三四五六七八九十]+)[）)、.．]\s*(.+)$/,
    /^\s*第[一二三四五六七八九十\d]+[章节部分篇]\s*[:：]?\s*(.+)$/,
];
export function splitOutline(text) {
    const sections = [];
    let current = null;
    for (const line of normalizeTaskText(String(text ?? '')).split('\n')) {
        let headingText;
        for (const pattern of OUTLINE_HEADINGS) {
            const heading = pattern.exec(line);
            if (!heading)
                continue;
            // 中文序号写法把"序号"放在第 1 组、"标题"放在第 2 组；井号/第 N 章只有 1 组
            headingText = (heading[2] ?? heading[1])?.trim();
            break;
        }
        if (headingText) {
            if (current)
                sections.push(current);
            current = { title: headingText, body: '' };
            continue;
        }
        if (current)
            current.body += `${line}\n`;
    }
    if (current)
        sections.push(current);
    return sections.filter((section) => section.title.length > 0);
}
// ————————————————————— 产物路径与交付物 —————————————————————
const FILE_EXT = 'ts|tsx|js|mjs|cjs|json|md|csv|xlsx|docx|pdf|html|py|txt|yml|yaml';
const ABS_PATH = new RegExp(`(?:^|[\\s「『（(“"'])((?:\\/[\\w.\\-]+){2,}\\/[\\w.\\-]+\\.(?:${FILE_EXT}))(?=$|[\\s，。；、,;：:）)」』”"'])`, 'i');
const REL_PATH = new RegExp(`(?:^|[\\s「『（(“"'])((?:[\\w.\\-]+\\/){1,}[\\w.\\-]+\\.(?:${FILE_EXT}))(?=$|[\\s，。；、,;:：）)」』”"'])`, 'i');
const BARE_FILE = new RegExp(`(?:^|[\\s「『（(“"'])([\\w.\\-]+\\.(?:${FILE_EXT}))(?=$|[\\s，。；、,;：:）)」』”"'])`, 'i');
const PATH_PATTERNS = [ABS_PATH, REL_PATH, BARE_FILE];
/** 只要句子里有"产出"动作，路径才算产物；否则路径多半是"要读的输入" */
// 写/执行/改动的通用动词（宁可多列，避免把"会写文件"误判成只读）
const WRITE_MARK = /(写入|写到|写进|写一份|编写|撰写|改写|重写|修改|更新|修订|删除|删掉|移除|移动|复制|创建|新建|生成|制作|保存|存到|输出|导出|打印|运行|执行|跑一下|跑一遍|安装|部署|提交|上传|整理成|转成|提取|落到|放在|改到|补到|补上|追加到|合并|拆分|覆盖)/;
// 只读动词：只有"有只读证据且没有任何写动作"时才判只读
const READ_VERB = /(读取|阅读|查看|查看一下|看一?下|概括|总结|列出|清单|扫描|检查|核对|分析|对比|统计|查找|搜索|检索|梳理|提炼|评审|验收|说明|介绍|解释)/;
/** 只读判定：有产物文件/任何写动作 → 可写；有只读动作且无写动作 → 只读；都没有 → 保守按可写 */
function readOnlyFor(text, hasOutputPath) {
    if (hasOutputPath)
        return false;
    if (WRITE_MARK.test(text))
        return false;
    return READ_VERB.test(text);
}
function pathIn(line) {
    for (const pattern of PATH_PATTERNS) {
        const match = pattern.exec(line);
        if (match?.[1])
            return match[1];
    }
    return null;
}
function outputPathOf(line) {
    if (!WRITE_MARK.test(line))
        return null;
    return pathIn(line);
}
/** 默认主产物（可写任务）：说清楚"交什么" */
const KIND_DELIVERABLE = {
    code: '代码改动（可运行的实现）',
    data: '数据处理结果',
    doc: '文档文件',
    analysis: '分析结论',
    mixed: '交付说明',
};
/** 只读任务的主产物：取证记录，不是文件（写文件就自相矛盾了） */
const KIND_READONLY_DELIVERABLE = {
    code: '问题清单（文件:行号 + 原因）',
    data: '核对记录（数据来源 + 口径）',
    doc: '关键事实清单（每条带出处）',
    analysis: '分析结论（事实与推测分开写）',
    mixed: '材料清单（每条带出处）',
};
/** 标题：压掉长路径并截断；超过 38 字就用省略号（任务书里还要再压） */
function titleOf(line) {
    const clean = shortenPaths(line);
    if (!clean)
        return '';
    return clean.length <= 38 ? clean : `${clean.slice(0, 36)}…`;
}
/**
 * 只读判定：主产物是文件 → 必须可写；句子里没有"产出"动作 → 只读。
 * 不按"analysis 一律只读"这种瞎规矩判（那会把"生成分析报告"锁死成只读）。
 */
function deliverableFor(line) {
    const path = outputPathOf(line);
    if (path)
        return { deliverable: path, readOnly: false };
    const readOnly = readOnlyFor(line, path !== null);
    const kind = detectTaskKind(line);
    return { deliverable: readOnly ? KIND_READONLY_DELIVERABLE[kind] : KIND_DELIVERABLE[kind], readOnly };
}
/** 一行文本 → 一份子任务草稿（清单/大纲路径共用） */
function draftFromLine(line) {
    const text = flatten(line);
    const kind = detectTaskKind(text);
    const { deliverable, readOnly } = deliverableFor(text);
    return {
        title: titleOf(text),
        goal: text,
        inputs: [],
        deliverable,
        acceptance: readOnly
            ? ['给出可核对的取证结果（文件:行号或数据出处）', '事实与结论分开写，没把握的标"待确认"']
            : ['给出可核验的交付证据（文件路径 / 命令退出码 / 关键数字出处）', '结果与原文要求逐条对齐，不许漏项'],
        quality: ['不编造；无法确认的写"待确认"'],
        kind,
        readOnly,
        workload: text.length > 120 ? 'medium' : 'small',
    };
}
// ————————————————————— 草稿 → 子任务 —————————————————————
/** 草稿 → 子任务：id 由最终序号决定（依赖由调用方按 id 解析）；本地路径不写 effortHint */
export function draftToSubtask(draft, index, ids) {
    const position = Math.max(1, Math.floor(index));
    return {
        id: ids[position - 1] ?? subtaskId(position),
        title: draft.title,
        goal: draft.goal,
        inputs: [...draft.inputs],
        deliverable: draft.deliverable,
        acceptance: draft.acceptance.map((text, order) => ({ id: acceptanceId(order + 1), text })),
        quality: [...draft.quality],
        dependsOn: [],
        kind: draft.kind,
        readOnly: draft.readOnly && !WRITE_MARK.test(draft.goal),
        nonce: newNonce(),
        workload: draft.workload,
    };
}
/** 用户显式说"这些步骤互不依赖"时才并行；否则默认串行（前一步产物是后一步输入） */
const PARALLEL_HINT = /(分别|各自|独立|并行|互不依赖|互不影响|可以同时)/;
export function buildSubtasks(drafts, text) {
    const ids = drafts.map((_draft, index) => subtaskId(index + 1));
    const parallel = PARALLEL_HINT.test(text);
    return drafts.map((draft, index) => {
        const subtask = draftToSubtask(draft, index + 1, ids);
        if (!parallel && index > 0) {
            const previous = ids[index - 1];
            if (previous)
                subtask.dependsOn = [previous];
        }
        return subtask;
    });
}
// ————————————————————— 领域模板（兜底） —————————————————————
function cloneDrafts(drafts) {
    return drafts.map((draft) => ({
        ...draft,
        inputs: [...draft.inputs],
        acceptance: [...draft.acceptance],
        quality: [...draft.quality],
    }));
}
/**
 * 领域模板：**只在模型不可用时**兜底。
 * 每条都必须自己通过原子性检查（有目标、有产物、有验收、不 large），否则兜底本身就是坏计划。
 * 模板文字保持不变：兜底计划的质量不能因为"重写"而缩水。
 */
export function templateDrafts(task, kind) {
    const hint = oneLineText(shortenPaths(task), 120);
    const templates = {
        code: [
            {
                title: '定位问题与改动点',
                goal: '读代码找出需要改动的位置，产出可核对的问题清单。',
                inputs: [hint],
                deliverable: '问题清单（文件:行号 + 原因）',
                acceptance: ['列出至少 3 处问题并给出文件与行号', '每处都说明为什么要改'],
                quality: ['只读：不修改、不创建任何文件', '不编造不存在的文件或行号'],
                kind: 'code',
                readOnly: true,
                workload: 'small',
            },
            {
                title: '实施最小改动',
                goal: '按上游清单完成代码改动，把范围压到最小。',
                inputs: ['上游问题清单'],
                deliverable: '代码改动（可运行的实现）',
                acceptance: ['改动范围与上游清单逐条对应', '不引入无关重构'],
                quality: ['保持最小改动', '改完要能复现'],
                kind: 'code',
                readOnly: false,
                workload: 'medium',
            },
            {
                title: '运行测试并收尾',
                goal: '运行测试确认改动可用，记录真实结果。',
                inputs: ['上游代码改动'],
                deliverable: '测试结果记录',
                acceptance: ['测试命令退出码为 0', '失败的用例如实列出'],
                quality: ['不许把失败写成通过'],
                kind: 'code',
                readOnly: false,
                workload: 'small',
            },
        ],
        data: [
            {
                title: '取数与清洗',
                goal: '获取原始数据并清洗成可用格式。',
                inputs: [hint],
                deliverable: '清洗后的数据文件',
                acceptance: ['说明数据来源与清洗规则', '记录清洗前后的行数'],
                quality: ['不编造数据'],
                kind: 'data',
                readOnly: false,
                workload: 'medium',
            },
            {
                title: '计算指标',
                goal: '按已确认口径计算关键指标。',
                inputs: ['上游数据文件'],
                deliverable: '指标结果表',
                acceptance: ['每个指标都写清计算口径', '结果保留原始精度'],
                quality: ['口径写清楚，不模糊'],
                kind: 'data',
                readOnly: false,
                workload: 'medium',
            },
            {
                title: '核对与呈现',
                goal: '抽样核对结果并整理成可读输出。',
                inputs: ['上游指标结果'],
                deliverable: '核对记录',
                acceptance: ['抽样复核至少 2 项', '不一致项写明原因'],
                quality: ['单位与口径一致'],
                kind: 'data',
                readOnly: false,
                workload: 'small',
            },
        ],
        doc: [
            {
                title: '取证与要点',
                goal: '收集完成文档所需的事实与出处，整理成要点清单。',
                inputs: [hint],
                deliverable: '关键事实清单（每条带出处）',
                acceptance: ['每条事实都有出处', '区分事实与推测'],
                quality: ['只读：不编造、不改文件'],
                kind: 'doc',
                readOnly: true,
                workload: 'medium',
            },
            {
                title: '撰写主体',
                goal: '按要点清单写出交付文档。',
                inputs: ['上游事实清单'],
                deliverable: '文档文件',
                acceptance: ['结构完整且覆盖全部要点', '每条要点都有对应段落'],
                quality: ['大白话，少用术语'],
                kind: 'doc',
                readOnly: false,
                workload: 'medium',
            },
            {
                title: '校对与定稿',
                goal: '逐条核对要求并修正问题后定稿。',
                inputs: ['上游文档'],
                deliverable: '定稿说明',
                acceptance: ['逐条回应验收项并给出证据', '未验证项不写成已通过'],
                quality: ['不把没做的事写成做完'],
                kind: 'doc',
                readOnly: false,
                workload: 'small',
            },
        ],
        analysis: [
            {
                title: '明确口径与取证',
                goal: '确认数据来源与口径，收集可用事实。',
                inputs: [hint],
                deliverable: '口径与事实清单',
                acceptance: ['写清数据来源与时间范围', '标注口径不确定之处'],
                quality: ['只读：不编造事实'],
                kind: 'analysis',
                readOnly: true,
                workload: 'medium',
            },
            {
                title: '分析与推演',
                goal: '按已确认口径完成分析并给出结论。',
                inputs: ['上游口径与事实清单'],
                deliverable: '分析结论',
                acceptance: ['每个结论都能追溯到事实', '区分事实与推测'],
                quality: ['不夸大、不臆测'],
                kind: 'analysis',
                readOnly: false,
                workload: 'medium',
            },
            {
                title: '校验与结论',
                goal: '抽查关键数字并形成最终结论。',
                inputs: ['上游分析结论'],
                deliverable: '校验记录',
                acceptance: ['抽查至少 2 个关键数字', '不一致处说明原因'],
                quality: ['数字对不上就如实说明'],
                kind: 'analysis',
                readOnly: false,
                workload: 'small',
            },
        ],
        mixed: [
            {
                title: '拆解与取证',
                goal: '明确任务范围并收集所需材料。',
                inputs: [hint],
                deliverable: '材料清单（每条带出处）',
                acceptance: ['列出关键材料与出处', '标出还缺什么'],
                quality: ['只读：不编造材料'],
                kind: 'mixed',
                readOnly: true,
                workload: 'medium',
            },
            {
                title: '执行主体工作',
                goal: '按材料清单完成主体工作并产出交付物。',
                inputs: ['上游材料清单'],
                deliverable: '交付物',
                acceptance: ['交付物真实存在且可核验', '每项交付物对应一条需求'],
                quality: ['不编造'],
                kind: 'mixed',
                readOnly: false,
                workload: 'medium',
            },
            {
                title: '核对与收尾',
                goal: '逐条核对交付物并给出结论。',
                inputs: ['上游交付物'],
                deliverable: '核对记录',
                acceptance: ['逐条回应验收项', '未通过处如实说明'],
                quality: ['不把未通过写成通过'],
                kind: 'mixed',
                readOnly: false,
                workload: 'small',
            },
        ],
    };
    return cloneDrafts(templates[kind]);
}
// ————————————————————— 单任务判定 —————————————————————
const HEAVY_HINT = /(项目|系统|整体|全面|所有|全部|多个|各类|全套|方案|报告|分析|复杂|研究|评估|设计|规划|梳理|改造|迁移|搭建|部署|手册|说明书)/;
const MULTI_STEP_HINT = /(首先|第一步|第二步|步骤|先.{0,12}再|然后|接着|最后|之后|再.{0,6}再)/;
function isSingleTask(text) {
    if (!text)
        return false;
    if (text.length > 120)
        return false;
    if (HEAVY_HINT.test(text))
        return false;
    if (MULTI_STEP_HINT.test(text))
        return false;
    return true;
}
function singleDraft(text) {
    const kind = detectTaskKind(text);
    // 单任务里只有出现"产出"动作，路径才算主产物；否则路径是输入，不能当交付物
    const path = outputPathOf(text);
    // 只读判定：没有主产物文件、且没有产出动作 → 只读（读取/概括/核对类任务不该被抬成重档）
    const readOnly = readOnlyFor(text, path !== null);
    return {
        title: titleOf(text) || '完成用户要求',
        goal: text,
        inputs: [],
        deliverable: path ?? (readOnly ? KIND_READONLY_DELIVERABLE[kind] : KIND_DELIVERABLE[kind]),
        acceptance: readOnly
            ? ['给出可核对的取证结果（文件:行号或数据出处）', '事实与结论分开写，没把握的标"待确认"']
            : ['给出可核验的交付证据（文件路径 / 命令退出码 / 关键数字出处）', '结果与原文要求逐条对齐'],
        quality: ['不编造；无法确认的写"待确认"'],
        kind,
        readOnly,
        workload: text.length > 120 ? 'medium' : 'small',
    };
}
// ————————————————————— 本地拆解（零模型调用） —————————————————————
/**
 * 本地拆解：清单 → 大纲 → 单任务 → 模板。
 * 返回的 subtasks 已经可用；strategy 是 template 时调用方应该让模型重拆一次（needsModelPlanning）。
 * 这四条路径都**不写** effortHint：本地规则没有"模型票"，留空让 service 按规则票 + 风险下限定档。
 */
export function decomposeLocal(rawText) {
    const text = normalizeTaskText(String(rawText ?? ''));
    const notes = [];
    const list = splitExplicitList(text);
    if (list.length >= 2) {
        const capped = list.slice(0, MAX_LOCAL_ITEMS);
        if (list.length > capped.length) {
            notes.push(`清单共 ${list.length} 项，超过单次上限 ${MAX_LOCAL_ITEMS} 项，只保留前 ${capped.length} 项；剩余项必须由模型重拆或人工补`);
        }
        return { strategy: 'explicit', subtasks: buildSubtasks(capped.map(draftFromLine), text), notes, degradation: null };
    }
    const outline = splitOutline(text);
    if (outline.length >= 2) {
        const capped = outline.slice(0, MAX_LOCAL_ITEMS);
        if (outline.length > capped.length) {
            notes.push(`大纲共 ${outline.length} 节，超过单次上限 ${MAX_LOCAL_ITEMS} 节，只保留前 ${capped.length} 节；剩余节必须由模型重拆或人工补`);
        }
        const drafts = capped.map((section) => draftFromLine(`${section.title}：${section.body.trim() || section.title}`));
        return { strategy: 'outline', subtasks: buildSubtasks(drafts, text), notes, degradation: null };
    }
    if (isSingleTask(text)) {
        return { strategy: 'single', subtasks: buildSubtasks([singleDraft(text)], text), notes, degradation: null };
    }
    const kind = detectTaskKind(text);
    notes.push(`本地模板（${kind}）只是兜底：粒度比模型拆解粗，模型可用时应改用模型拆解`);
    return {
        strategy: 'template',
        subtasks: buildSubtasks(templateDrafts(text, kind), text),
        notes,
        degradation: `模型拆解不可用或未启用，已用本地 ${kind} 模板兜底；本次计划粒度较粗，关键判断仍需人工复核`,
    };
}
/** 只有走到模板兜底时才值得花一次模型调用（清单/大纲/单任务都是零成本路径） */
export function needsModelPlanning(text, local) {
    void text;
    return local.strategy === 'template';
}
// ————————————————————— 拆解器指令 —————————————————————
/**
 * 拆解器指令。要点：
 *   - 只输出 JSON，不许解释、不许 Markdown 围栏；
 *   - 每个子任务单一目标 + 唯一主产物 + 可核验验收；
 *   - 每个子任务顺手给一张"模型票" effortHint（同一次调用，不额外收费）；
 *   - 已有【用户补充确认】时，**不要再拆确认口径类子任务**（用户已经确认过口径）。
 */
export const PLANNER_INSTRUCTION = [
    '你是任务拆解器：把用户任务拆成"每个都能独立执行、独立验收"的子任务。只输出一个 JSON 对象，不要解释，不要 Markdown 代码围栏。',
    'JSON 结构：{"intent":"一句话概括用户真正想要的结果","subtasks":[{"title":"≤20字","goal":"单一目标的一句话","inputs":["执行前需要拿到的东西"],"deliverable":"唯一主产物（文件路径或可核对的产物名）","acceptance":["怎么算过，必须可核验"],"quality":["必须守住的质量要求"],"dependsOn":[1],"kind":"code|data|doc|analysis|mixed","readOnly":false,"workload":"small|medium|large","effortHint":{"tier":"light|heavy|critical","confidence":0.9}}]}',
    '硬规则：',
    '1) 3-6 个子任务；每个只能有一个目标、一个主产物；不许用"并且/同时/再"把两件事塞进一个子任务。',
    '2) dependsOn 用从 1 起的序号指向排在前面的子任务；不能指向自己，也不能指向后面的；没有依赖就写 []。',
    '3) deliverable 是文件路径时 readOnly 必须为 false；只有"只读调研/核对/取证"这类任务才能把 readOnly 设成 true。',
    '4) workload=large 表示单个子代理一趟干不完，必须继续拆小；能一趟做完的写 small 或 medium。',
    '5) acceptance 必须写"怎么算过"：文件存在且非空 / 命令退出码 / 关键数字的出处；不许写"已完成""质量好"这种没法核对的话。',
    '6) 如果用户任务里已经有【用户补充确认】，说明口径用户已经确认过了：不要再拆"确认需求/确认口径/问用户"类子任务，直接按已确认的内容执行。',
    '7) 原文里每一条硬要求（字数、数量、格式、必须包含的内容）都要落进某个子任务的 deliverable 或 acceptance，一条都不能漏。',
    '8) 需要读现有文件才能判断的任务，先拆一个只读"取证/定位"子任务，再拆写文件的子任务，并让后者依赖前者。',
    '9) 每个子任务都要给 effortHint（就写在这一次 JSON 里，不额外收费），它是你对"这步需要多强的推理"的判断：tier=light 表示读一读、整理、简单改写这类一趟就能干完的轻活；tier=heavy 表示要多步分析、写文档、改代码，需要认真推演；tier=critical 表示高风险、强约束、涉及资金/不可逆操作或最终对外交付，错一步代价很大。confidence 是 0 到 1 的数，表示你有多确定；拿不准就给低一点，不要硬给高。这一项只作参考，最终档位由系统的规则票和风险下限共同决定。',
].join('\n');
/** 给模型的拆解提示（service 直接拼成 prompt；previousError 是上一轮没通过的原因） */
export function plannerPrompt(task, previousError) {
    const reason = flatten(previousError ?? '');
    const retry = reason ? `\n\n上一轮没通过的原因（这次必须改掉）：${truncate(reason, 300)}` : '';
    return `${PLANNER_INSTRUCTION}\n\n用户任务：\n${truncate(String(task ?? ''), 4_000)}${retry}`;
}
/** 读模型输出时的上限：超过 MAX_SUBTASKS 会明确报错，绝不静默截断 */
const MODEL_READ_LIMIT = 24;
/** "一件事干完所有"的假拆解：产物是"全部/所有"这类词，标题/目标里也全是"所有" */
const CATCH_ALL = /(所有|全部|一切|整个项目|整体全部|everything|all the)/i;
const CATCH_ALL_DELIVERABLE = /^(?:全部|所有|一切|全部内容|全部东西|everything|all|做完|完成|搞定)$/i;
function dependencyIndexOf(entry) {
    if (typeof entry === 'number')
        return Number.isInteger(entry) && entry >= 1 ? entry : null;
    if (typeof entry === 'string') {
        const match = /^T?(\d+)$/i.exec(entry.trim());
        if (match?.[1] === undefined)
            return null;
        const value = Number(match[1]);
        return Number.isInteger(value) && value >= 1 ? value : null;
    }
    return null;
}
function kindOf(value) {
    return TASK_KINDS.find((candidate) => candidate === value) ?? null;
}
function workloadOf(value) {
    return WORKLOADS.find((candidate) => candidate === value) ?? null;
}
/**
 * 读并校验模型票。只认 `{tier: 'light'|'heavy'|'critical', confidence: 0..1 的有限数}`：
 *   - 整个字段缺失、不是对象、tier 不认识、confidence 缺失/不是有限数/越界 → 一律返回 undefined（弃权）；
 *   - 绝不把 confidence 截断成 0/1、也绝不把陌生 tier 猜成某一档——猜出来的票比没有票更坏。
 */
function effortHintOf(value) {
    if (!isRecord(value))
        return undefined;
    const tier = EFFORT_TIERS.find((candidate) => candidate === value.tier);
    if (!tier)
        return undefined;
    const confidence = value.confidence;
    if (typeof confidence !== 'number' || !Number.isFinite(confidence))
        return undefined;
    if (confidence < 0 || confidence > 1)
        return undefined;
    return { tier, confidence };
}
/** 依赖序号去重（重复指向同一上游只留一条） */
function dependencyIndexesOf(value) {
    const indexes = [];
    if (!Array.isArray(value))
        return indexes;
    for (const entry of value) {
        const index = dependencyIndexOf(entry);
        if (index === null)
            continue;
        if (!indexes.includes(index))
            indexes.push(index);
    }
    return indexes;
}
function readModelSubtasks(payload) {
    const record = isRecord(payload) ? payload : {};
    const raw = Array.isArray(record.subtasks) ? record.subtasks : [];
    const subtasks = [];
    for (const item of raw.slice(0, MODEL_READ_LIMIT)) {
        if (!isRecord(item))
            continue;
        const title = textOf(item.title);
        const goal = textOf(item.goal);
        // 字段缺失/类型不对一律按"没有"处理（不猜、不编）
        if (!title || !goal)
            continue;
        const effortHint = effortHintOf(item.effortHint);
        const model = {
            title,
            goal,
            inputs: textListOf(item.inputs, 6),
            deliverable: textOf(item.deliverable),
            acceptance: textListOf(item.acceptance, 10),
            quality: textListOf(item.quality, 6),
            dependsOnIndexes: dependencyIndexesOf(item.dependsOn),
            kind: kindOf(item.kind) ?? detectTaskKind(`${title} ${goal}`),
            readOnly: item.readOnly === true,
            workload: workloadOf(item.workload) ?? 'medium',
        };
        // exactOptionalPropertyTypes：只有真拿到合法票才写这个键，不写 undefined
        if (effortHint)
            model.effortHint = effortHint;
        subtasks.push(model);
    }
    return subtasks;
}
function isCatchAllDraft(model) {
    const deliverable = model.deliverable.trim();
    if (!CATCH_ALL_DELIVERABLE.test(deliverable))
        return false;
    return CATCH_ALL.test(`${model.title} ${model.goal}`);
}
/**
 * 模型输出规范化：先按最终顺序建"旧序号 → 新 id"映射，再发 id，再校验依赖、原子性与覆盖。
 * 任何一步不通过都返回失败与**可读原因**：调用方拿这个原因让模型自纠一次。
 *
 * 模型票（effortHint）校验后原样带进 Subtask。这张票不参与本模块的任何判断
 * （原子性/依赖/覆盖都只看任务内容），只是登记给 service。
 */
export function normalizeModelPayload(payload, task) {
    const record = isRecord(payload) ? payload : {};
    const models = readModelSubtasks(record);
    if (models.length === 0) {
        return fail(failure('DECOMPOSE_EMPTY', '模型没有给出任何可用子任务（每条至少要同时有非空的 title 与 goal）'));
    }
    if (models.length > MAX_SUBTASKS) {
        return fail(failure('DECOMPOSE_TOO_MANY', `模型给出 ${models.length} 个子任务，超过上限 ${MAX_SUBTASKS}；请合并到 3-6 个再输出`));
    }
    const catchAll = models.find((model) => isCatchAllDraft(model));
    if (catchAll) {
        return fail(failure('DECOMPOSE_EMPTY', `"${flatten(catchAll.title)}" 是"一件事干完所有"的假拆解；必须真的拆成能分别验收的几步`));
    }
    // 旧序号（模型给的 1..N）→ 新 id（T1..TN）：先定顺序，再解析依赖
    const ids = models.map((_model, index) => subtaskId(index + 1));
    const subtasks = [];
    for (const [index, model] of models.entries()) {
        const id = ids[index];
        if (id === undefined) {
            return fail(failure('DECOMPOSE_INVALID', `内部编号错位：第 ${index + 1} 个子任务拿不到 id`));
        }
        // 依赖先做两次显式检查：指向自己、或指向不存在的序号，都直接报错（绝不猜）
        for (const dependency of model.dependsOnIndexes) {
            if (dependency === index + 1) {
                return fail(failure('DECOMPOSE_INVALID', `依赖序号指向自己：T${index + 1} → ${dependency}`));
            }
            if (dependency < 1 || dependency > models.length) {
                return fail(failure('DECOMPOSE_INVALID', `依赖序号越界：T${index + 1} → ${dependency}（本轮共 ${models.length} 个子任务）`));
            }
        }
        const dependsOn = [];
        for (const dependency of model.dependsOnIndexes) {
            const target = ids[dependency - 1];
            if (target !== undefined && target !== id && !dependsOn.includes(target))
                dependsOn.push(target);
        }
        const deliverable = flatten(model.deliverable);
        // 主产物是文件 → 只读必然自相矛盾：按可写处理，并由原子性提示暴露出来
        const readOnly = isFileDeliverable(deliverable) ? false : model.readOnly;
        const subtask = {
            id,
            title: flatten(model.title),
            goal: flatten(model.goal),
            inputs: model.inputs,
            deliverable,
            acceptance: model.acceptance.map((text, order) => ({ id: acceptanceId(order + 1), text })),
            quality: model.quality,
            dependsOn,
            kind: model.kind,
            readOnly,
            nonce: newNonce(),
            workload: model.workload,
        };
        if (model.effortHint)
            subtask.effortHint = { tier: model.effortHint.tier, confidence: model.effortHint.confidence };
        subtasks.push(subtask);
    }
    const graphProblems = validateDependencies(subtasks);
    if (graphProblems.length > 0) {
        return fail(failure('DECOMPOSE_INVALID', graphProblems.map((problem) => problem.message).join('；')));
    }
    const atomic = checkSubtasks(subtasks);
    if (!atomic.ok)
        return fail(atomic.error);
    // 覆盖对账：原文的硬要求必须落到某个子任务上，漏了就退回让模型改（只给一次自纠机会）
    const gaps = coverageGaps(task, subtasks);
    if (gaps.length > 0) {
        return fail(failure('DECOMPOSE_INVALID', `拆解漏了原文的硬要求：${gaps.join('；')}`, { detail: { gaps } }));
    }
    const intent = textOf(record.intent);
    return ok({
        intent: intent ? flatten(intent).slice(0, 80) : oneLineText(shortenPaths(task), 60),
        subtasks,
        warnings: atomic.value.warnings,
    });
}
// ————————————————————— 覆盖对账 —————————————————————
//
// 目的：原文里"必须不超过 500 字""必须包含 3 个图表"这类硬要求，
// 如果没落到任何子任务的主产物或验收里，就是漏项。宁可让模型自纠一次，也不出残计划。
// 判定只用可核对的东西：数字与单位（500 字 / 3 个）、以及内容双字词（图表/格式/口径）。
const REQUIREMENT_MARK = /(必须|务必|要求|不低于|不超过|至少|至多|最多|禁止|不要|不许|不能|需要包含|包含|格式|字数|口径|逐条|每条|一定要)/;
/**
 * 只有"硬性数量/字数限制"才值得逐字核对数字。
 * 否则"写一份周报"里的"一份"会被当成"必须出现 1"，把已覆盖的计划误判成漏项。
 */
const RIGID_FACT = /(不超过|不少于|不低于|至多|至少|最多|不得|恰好|字数|页数|条数|数量|条目|总(?:共|计)|合计|必须(?:包含|有|写|列|覆盖|给出))/;
/** 纯过程性嘱咐：不是可核对的交付要求 */
const PROCESS_ONLY = /(编造|胡编|如实|不要问|别问|不用问|不要重复问|直接做|尽快|一步一步|确认后|不要停)/;
const NUM_WITH_UNIT = /(\d+(?:\.\d+)?)\s*(字|条|项|个|页|张|章|节|列|行|次|份|天|小时|分钟|秒|人|处|篇|版|种|类|步|轮|%|元|块)/g;
const CN_NUM_WITH_UNIT = /([一二两三四五六七八九十百千]+)\s*(字|条|项|个|页|张|章|节|列|行|次|份|天|小时|分钟|秒|人|处|篇|版|种|类|步|轮|%|元)/g;
const CN_DIGITS = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
/** 中文数字 → 阿拉伯数字（只处理 1-9999 的任务量级，够用且不猜） */
function chineseToNumber(text) {
    let section = 0;
    let digit = 0;
    let saw = false;
    for (const char of text) {
        const value = CN_DIGITS[char];
        if (value !== undefined) {
            digit = value;
            saw = true;
            continue;
        }
        if (char === '十') {
            section += (digit === 0 ? 1 : digit) * 10;
            digit = 0;
            saw = true;
            continue;
        }
        if (char === '百') {
            section += (digit === 0 ? 1 : digit) * 100;
            digit = 0;
            saw = true;
            continue;
        }
        if (char === '千') {
            section += (digit === 0 ? 1 : digit) * 1000;
            digit = 0;
            saw = true;
        }
    }
    const total = section + digit;
    return saw && total > 0 ? total : null;
}
/** 阿拉伯数字 2-10 也允许写成中文（"三张图表"与"3 张图表"等价） */
const DIGIT_TO_CN = {
    2: ['二', '两'],
    3: ['三'],
    4: ['四'],
    5: ['五'],
    6: ['六'],
    7: ['七'],
    8: ['八'],
    9: ['九'],
    10: ['十'],
};
function numericFacts(requirement) {
    // 没有硬性数量限制的句子，不做数字核对（避免"一份/一种"这种量词误伤）
    if (!RIGID_FACT.test(requirement))
        return [];
    const facts = [];
    for (const match of requirement.matchAll(NUM_WITH_UNIT)) {
        const value = Number(match[1]);
        // 数量 1 属于口语量词（一份/一个），没有核对价值
        if (Number.isFinite(value) && value > 1)
            facts.push({ value, raw: match[0] });
    }
    for (const match of requirement.matchAll(CN_NUM_WITH_UNIT)) {
        const value = chineseToNumber(match[1] ?? '');
        if (value !== null && value > 1)
            facts.push({ value, raw: match[0] });
    }
    return facts;
}
/** 把要求句拆成"内容双字词"：数字/单位/标点都去掉，只留能被人读懂的实词片段 */
function contentBigrams(requirement) {
    const cleaned = requirement
        .replace(NUM_WITH_UNIT, ' ')
        .replace(CN_NUM_WITH_UNIT, ' ')
        .replace(REQUIREMENT_MARK, ' ')
        .replace(/[0-9A-Za-z]+/g, ' ')
        .replace(/[\s，。；：、,.;:!?！？（）()《》「」【】"'“”‘’]+/g, ' ');
    const grams = new Set();
    for (const token of cleaned.split(' ')) {
        const cjk = token.replace(/[^\u4e00-\u9fff]/g, '');
        if (cjk.length < 2)
            continue;
        for (let index = 0; index + 2 <= cjk.length; index += 1)
            grams.add(cjk.slice(index, index + 2));
    }
    return [...grams];
}
/** 从原文里抽出"硬要求句"：只要句子里有必须/要求/不超过这类字样，且不是纯嘱咐 */
function requirementAtoms(task) {
    const text = normalizeTaskText(String(task ?? ''));
    const atoms = [];
    const seen = new Set();
    for (const raw of text.split(/[。；;！!？?\n]/)) {
        const line = raw.trim().replace(/^[，,、\s]+/, '');
        if (line.length < 3 || line.length > 240)
            continue;
        if (!REQUIREMENT_MARK.test(line))
            continue;
        if (PROCESS_ONLY.test(line))
            continue;
        const key = line.replace(/\s+/g, '');
        if (seen.has(key))
            continue;
        seen.add(key);
        atoms.push(line);
        if (atoms.length >= 8)
            break;
    }
    return atoms;
}
function requirementCovered(requirement, compact) {
    for (const fact of numericFacts(requirement)) {
        const digits = String(fact.value);
        const variants = [digits, fact.raw.replace(/\s+/g, ''), ...(DIGIT_TO_CN[fact.value] ?? [])];
        if (variants.some((variant) => variant.length > 0 && compact.includes(variant)))
            continue;
        return false;
    }
    const grams = contentBigrams(requirement);
    if (grams.length === 0)
        return true;
    return grams.some((gram) => compact.includes(gram));
}
/**
 * 覆盖对账：返回"原文硬要求没有落到任何子任务"的清单；空数组表示全部覆盖。
 * 只做提示与拦截依据，不自动改写计划（自动补的验收往往是假的）。
 */
export function coverageGaps(task, subtasks) {
    const requirements = requirementAtoms(task);
    if (requirements.length === 0 || subtasks.length === 0)
        return [];
    const haystack = subtasks
        .map((subtask) => [subtask.title, subtask.goal, subtask.deliverable, ...subtask.acceptance.map((item) => item.text), ...subtask.inputs, ...subtask.quality].join(' '))
        .join(' ');
    const compact = haystack.replace(/[\s，。；：、,.;:!?！？（）()]/g, '');
    const gaps = [];
    for (const requirement of requirements) {
        if (requirementCovered(requirement, compact))
            continue;
        gaps.push(`原文要求「${oneLineText(requirement, 48)}」没有落到任何子任务的主产物或验收里`);
        if (gaps.length >= 5)
            break;
    }
    return gaps;
}
/**
 * 原子性错误清单（只取 error 级消息，供任务书提醒与返修原因拼接）。
 * warn 不进来：并列词这类提示不该变成返修理由。
 */
export function subtaskErrors(subtask, ids) {
    return checkAtomic(subtask, ids)
        .filter((issue) => issue.severity === 'error')
        .map((issue) => issue.message);
}
