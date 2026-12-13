// 11.2.0 阶段一：先深悟再画图 —— 零 Token 环境侦察 + 6 维度信息增益（EVI）深度理解与澄清引擎。
//
// 革新要点：
//   1) 零 Token 轻量工作目录侦察（reconWorkspace）：毫秒级读取当前目录顶层结构、项目清单与已有产物，
//      让大模型不再“闭着眼睛盲问”；
//   2) 客观时间/事实线索提取（detectTemporalFacts）：彻底废除机械硬塞重复题，把未来日期等客观事实
//      作为线索交给大模型统一深度思考；
//   3) 6 维度正交信息增益提示词（UNDERSTAND_PROMPT）：让大模型 100% 专注深度理解与提出直击要害的好问题，
//      不画任何作废施工图；每道题自带大白话 whyMatters 解释；
//   4) 语义级去重（dedupeQuestions）：基于字符双元组 Jaccard 相似度自动合并撞车问题；
//   5) 兼容旧测试 mock：若底层模拟调用直接返回了含 packages 的完整规划 JSON，无缝透传不额外调用。
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { isRecord, textOf } from './types.js';
import { extractJson } from './planner.js';
const IGNORED_ENTRIES = new Set([
    '.git',
    'node_modules',
    '.DS_Store',
    'dist',
    'build',
    '.next',
    '.cache',
    '__pycache__',
    '.venv',
    'venv',
]);
const MAX_RECON_CHARS = 1_200;
const MAX_SNIPPET_FILE_BYTES = 4_096;
const MAX_SNIPPET_CHARS = 260;
const PEEK_TEXT_EXT = /\.(?:md|txt|csv|json|ya?ml)$/i;
const MAX_QUESTIONS = 5;
const MAX_FOLLOWUP_QUESTIONS = 2;
/* ───────────────────────── 1. 零 Token 轻量工作目录侦察 ───────────────────────── */
/** 毫秒级只读扫描当前工作目录并预览关键小文件，让大模型提问前先看清现场（绝不消耗额外 LLM token） */
export function reconWorkspace(cwd, taskHint = '') {
    const root = String(cwd ?? '').trim();
    if (!root || !existsSync(root))
        return '';
    try {
        const entries = readdirSync(root, { withFileTypes: true })
            .filter((entry) => !IGNORED_ENTRIES.has(entry.name) && !entry.name.startsWith('.'))
            .sort((a, b) => a.name.localeCompare(b.name, 'en'));
        if (entries.length === 0)
            return '当前工作目录为空目录（尚无现成文件）。';
        const dirs = [];
        const files = [];
        for (const entry of entries.slice(0, 30)) {
            if (entry.isDirectory())
                dirs.push(`${entry.name}/`);
            else if (entry.isFile())
                files.push(entry.name);
        }
        const lines = [];
        if (dirs.length > 0)
            lines.push(`顶层目录：${dirs.slice(0, 12).join('、')}`);
        if (files.length > 0)
            lines.push(`顶层文件：${files.slice(0, 16).join('、')}`);
        if (entries.length > 30)
            lines.push(`（其余 ${entries.length - 30} 项已省略）`);
        // 若存在 package.json，提取项目名、模块类型与脚本名
        const pkgPath = join(root, 'package.json');
        if (existsSync(pkgPath)) {
            try {
                const stat = statSync(pkgPath);
                if (stat.isFile() && stat.size <= 64 * 1024) {
                    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
                    const name = textOf(pkg.name);
                    const type = textOf(pkg.type);
                    const scripts = isRecord(pkg.scripts) ? Object.keys(pkg.scripts).slice(0, 8) : [];
                    const summary = [
                        name ? `name=${name}` : '',
                        type ? `type=${type}` : '',
                        scripts.length > 0 ? `scripts=[${scripts.join(',')}]` : '',
                    ]
                        .filter(Boolean)
                        .join('，');
                    if (summary)
                        lines.push(`package.json：${summary}`);
                }
            }
            catch {
                // 忽略损坏的 package.json
            }
        }
        // 对任务中点名或常见背景小文件（<= 4KB）做有界内容预览，避免大模型对已知本地文件内容反复提问
        const hint = String(taskHint ?? '');
        const peekCandidates = files
            .filter((name) => name !== 'package.json' && PEEK_TEXT_EXT.test(name))
            .sort((a, b) => {
            const aMentioned = hint.includes(a) ? 0 : 1;
            const bMentioned = hint.includes(b) ? 0 : 1;
            if (aMentioned !== bMentioned)
                return aMentioned - bMentioned;
            const aCommon = /^(?:notes\.md|readme\.md|context\.md)$/i.test(a) ? 0 : 1;
            const bCommon = /^(?:notes\.md|readme\.md|context\.md)$/i.test(b) ? 0 : 1;
            return aCommon - bCommon || a.localeCompare(b, 'en');
        })
            .slice(0, 2);
        for (const fileName of peekCandidates) {
            try {
                const filePath = join(root, fileName);
                const stat = statSync(filePath);
                if (!stat.isFile() || stat.size === 0 || stat.size > MAX_SNIPPET_FILE_BYTES)
                    continue;
                const raw = readFileSync(filePath);
                if (raw.includes(0))
                    continue;
                const snippet = raw.toString('utf8').replace(/\s+/g, ' ').trim().slice(0, MAX_SNIPPET_CHARS);
                if (snippet)
                    lines.push(`文件预览（${fileName}）：${snippet}`);
            }
            catch {
                // ignore
            }
        }
        // 若存在 out/、docs/ 或 data/，列出少量已有成果，避免重复造轮子或覆盖冲突
        for (const sub of ['out', 'docs', 'data']) {
            const subPath = join(root, sub);
            if (!existsSync(subPath))
                continue;
            try {
                const subEntries = readdirSync(subPath)
                    .filter((name) => !name.startsWith('.'))
                    .slice(0, 6);
                if (subEntries.length > 0)
                    lines.push(`${sub}/ 已有：${subEntries.join('、')}`);
            }
            catch {
                // ignore
            }
        }
        return lines.join('\n').slice(0, MAX_RECON_CHARS);
    }
    catch {
        return '';
    }
}
/* ───────────────────────── 2. 客观时间与事实线索探测 ───────────────────────── */
function pad2(value) {
    return String(value).padStart(2, '0');
}
function ymd(year, month, day) {
    return `${year}-${pad2(month)}-${pad2(day)}`;
}
function utcDay(year, month, day) {
    return Date.UTC(year, month - 1, day);
}
/** 提取客观时间/未来日期事实线索喂给大模型统一思考（绝不直接硬塞机械模板题） */
export function detectTemporalFacts(task, now = Date.now()) {
    const source = String(task ?? '');
    if (!source.trim())
        return [];
    const today = new Date(now);
    const todayText = ymd(today.getFullYear(), today.getMonth() + 1, today.getDate());
    const todayUtc = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
    const dates = [];
    for (const match of source.matchAll(/(\d{4})\s*[年\-/]\s*(\d{1,2})\s*[月\-/]\s*(\d{1,2})\s*日?/g)) {
        dates.push({ y: Number(match[1]), m: Number(match[2]), d: Number(match[3]) });
    }
    if (dates.length === 0) {
        for (const match of source.matchAll(/(\d{1,2})\s*月\s*(\d{1,2})\s*日/g)) {
            dates.push({ y: today.getFullYear(), m: Number(match[1]), d: Number(match[2]) });
        }
    }
    const valid = dates.filter((item) => item.m >= 1 && item.m <= 12 && item.d >= 1 && item.d <= 31);
    const future = valid.filter((item) => utcDay(item.y, item.m, item.d) > todayUtc);
    const clues = [];
    if (future.length > 0) {
        const sorted = [...future].sort((a, b) => utcDay(a.y, a.m, a.d) - utcDay(b.y, b.m, b.d));
        const first = sorted[0];
        const last = sorted[sorted.length - 1];
        const firstYmd = ymd(first.y, first.m, first.d);
        const lastYmd = ymd(last.y, last.m, last.d);
        const range = firstYmd === lastYmd ? firstYmd : `${firstYmd} 至 ${lastYmd}`;
        clues.push(`客观时间事实：今天是 ${todayText}，任务涉及的未来日期（${range}）尚未发生，没有真实历史成交/结果数据。`);
    }
    return clues;
}
/* ───────────────────────── 3. 语义级去重（杜绝重复提问） ───────────────────────── */
function tokenBigrams(text) {
    const clean = String(text ?? '')
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, '');
    const set = new Set();
    if (clean.length <= 2) {
        if (clean)
            set.add(clean);
        return set;
    }
    for (let i = 0; i < clean.length - 1; i += 1) {
        set.add(clean.slice(i, i + 2));
    }
    return set;
}
/** 计算两道问题的语义重合度（字符双元组 Jaccard 相似度） */
export function questionSimilarity(a, b) {
    const setA = tokenBigrams(a);
    const setB = tokenBigrams(b);
    if (setA.size === 0 || setB.size === 0)
        return 0;
    let intersection = 0;
    for (const item of setA) {
        if (setB.has(item))
            intersection += 1;
    }
    const union = setA.size + setB.size - intersection;
    return union > 0 ? intersection / union : 0;
}
/** 语义去重：自动剔除字面相同或语义高度重合（Jaccard ≥ 0.45）的撞车问题 */
export function dedupeQuestions(questions, limit = MAX_QUESTIONS) {
    const kept = [];
    for (const candidate of questions) {
        const cleanQ = candidate.question.trim();
        if (!cleanQ)
            continue;
        const duplicate = kept.some((existing) => {
            const a = existing.question.trim();
            if (a === cleanQ || a.includes(cleanQ) || cleanQ.includes(a))
                return true;
            return questionSimilarity(a, cleanQ) >= 0.45;
        });
        if (duplicate)
            continue;
        kept.push(candidate);
        if (kept.length >= limit)
            break;
    }
    return kept;
}
/* ───────────────────────── 4. 6 维度信息增益（EVI）深度理解提示词 ───────────────────────── */
function currentTimeText() {
    try {
        return new Intl.DateTimeFormat('zh-CN', {
            timeZone: 'Asia/Shanghai',
            dateStyle: 'full',
            timeStyle: 'short',
        }).format(new Date());
    }
    catch {
        return new Date().toISOString();
    }
}
/** 固定静态前缀放最前，最大化命中大模型 KV Cache */
export const UNDERSTAND_PROMPT = [
    '你是顶级任务理解与需求澄清专家。你此刻【不要拆工作包、不要画施工图】，只专注做一件事：全方位、全面、充分、深入理解用户的真实任务，并运用「预期信息增益（EVI）」原则，只提出真正会实质改变最终成果的关键分叉问题。只输出一个紧凑 JSON 对象，不要解释，不要 Markdown 围栏。',
    '输出结构（键名固定）：',
    '{"intent":"一句话精准概括最终目标","understanding":"2-4句通俗易懂的深度理解（没学过数学和计算机也能看懂）","assumptions":["不需要打扰用户的合理默认做法"],"questions":[{"id":"q1","question":"直击核心分叉的通俗问题（不重叠、不啰嗦）","whyMatters":"一句话大白话说明：选不同选项会怎么改变最终结果","options":["最推荐的默认方案（推荐）","备选方案A","备选方案B"],"default":"最推荐的默认方案（推荐）"}]}',
    '6 维度全方位深度审视清单（只针对存在真实分歧的维度提问，没有分歧的维度绝不硬问）：',
    '1) 事实与时间/数据边界：是否存在未来日期、外部实时数据缺失、口径选择？若有，把口径和细度合并为一道清晰问题，绝不拆成两道重复题。',
    '2) 受众与真实目的：成果给谁看、用来做什么决策？若涉及专业领域（如金融/法律/医疗/架构），是否需要结合用户的个人立场/现状/偏好（如是否已持仓、风险偏好、使用场景）？',
    '3) 核心方法论与取舍分叉：同一任务存在多种截然不同的实现路径或分析框架时，哪一个分叉会最大程度改变最终结论？',
    '4) 边界红线与风险偏好：是否允许给出行动/买卖建议、是否允许修改现有文件、不可逆动作的底线是什么？',
    '5) 最终交付形态与阅读体验：载体、篇幅、结构或设备适配（如手机端/HTML/代码仓库/表格）是否未定？',
    '6) 当前工作区已有资产：结合下方「工作区现状」，是否需要基于已有文件/数据/代码继续，还是全新独立生成？',
    '硬规则：',
    '- 按信息增益从高到低排序，输出 0 到 5 道互不重叠、每道都直击要害的好问题；若任务本身已经非常清晰、适用常规默认值，questions 必须输出 []（零打扰）。',
    '- 严禁提出低价值防御性废话（如“若测试失败怎么处理”“用中文还是英文”“工作目录在哪里”）。',
    '- 严禁重复提问：两个问题不能围绕同一个分叉点换句话再问一遍。',
    '- 每个问题必须提供 2-4 个互斥且通俗易懂的 options（推荐项放第 1 个）以及 1 句大白话 whyMatters。',
    '- 英文任务用英文写文字字段，JSON 键名不变。',
].join('\n');
export const FOLLOWUP_PROMPT = [
    '你是顶级需求澄清专家。用户刚刚回答了第一轮问题，现在请判断：用户的回答是否引入了【全新且会实质改变最终方案的重大分叉】？',
    '规则：绝大多数情况下，第一轮回答已经足够清晰，你应该直接输出 {"questions":[]} 立即进入执行！',
    '仅当用户给出了自定义新方向或相互矛盾的新要求、不确认就会做错方向时，才输出 1-2 道极简补充问题。',
    '只输出紧凑 JSON：{"questions":[{"id":"f1","question":"问题","whyMatters":"为什么这题关键","options":["推荐选项（推荐）","备选"],"default":"推荐选项（推荐）"}]}',
].join('\n');
export function buildUnderstandPrompt(task, recon, temporalClues) {
    const sections = [
        UNDERSTAND_PROMPT,
        `【当前时间（Asia/Shanghai）】${currentTimeText()}`,
    ];
    if (temporalClues.length > 0) {
        sections.push(`【客观事实线索（请融入整体深度思考，切勿重复提问）】\n- ${temporalClues.join('\n- ')}`);
    }
    if (recon.trim()) {
        sections.push(`【当前工作区现状（只读侦察）】\n${recon.trim()}`);
    }
    sections.push(`【用户任务】\n${String(task ?? '').slice(0, 6_000)}`);
    return sections.join('\n\n');
}
export function buildFollowupPrompt(task, understanding, answersText) {
    return [
        FOLLOWUP_PROMPT,
        `【原任务】\n${task.slice(0, 3_000)}`,
        understanding ? `【已有深度理解】\n${understanding.slice(0, 800)}` : '',
        `【用户第一轮回答】\n${answersText.slice(0, 2_000)}`,
    ]
        .filter(Boolean)
        .join('\n\n');
}
function parseQuestionsList(raw, limit) {
    if (!Array.isArray(raw))
        return [];
    const parsed = [];
    for (let i = 0; i < raw.length; i += 1) {
        const item = raw[i];
        if (!isRecord(item))
            continue;
        const question = textOf(item.question).slice(0, 300);
        if (!question)
            continue;
        const id = textOf(item.id) || `q${i + 1}`;
        const whyMatters = textOf(item.whyMatters || item.why || item.detail).slice(0, 220);
        const options = Array.isArray(item.options)
            ? item.options
                .map((opt) => textOf(opt).slice(0, 120))
                .filter(Boolean)
                .slice(0, 5)
            : [];
        const fallbackDefault = options[0] ?? '按推荐方案执行';
        const def = textOf(item.default) || fallbackDefault;
        parsed.push({
            id,
            question,
            ...(whyMatters ? { whyMatters } : {}),
            options: options.length > 0 ? options : [def],
            default: def,
        });
    }
    return dedupeQuestions(parsed, limit);
}
/** 执行阶段一：全方位深度理解 + 预期信息增益（EVI）提问 */
export async function understandWithModel(task, recon, call, now = Date.now()) {
    const clues = detectTemporalFacts(task, now);
    const prompt = buildUnderstandPrompt(task, recon, clues);
    const result = await call(prompt, 'plan');
    if (!result.ok || !result.text.trim()) {
        return {
            ok: false,
            intent: '',
            understanding: '',
            assumptions: [],
            questions: [],
            ...(result.usage ? { usage: result.usage } : {}),
            error: result.error ?? '模型深度理解调用失败',
        };
    }
    const jsonText = extractJson(result.text);
    if (!jsonText) {
        return {
            ok: false,
            intent: '',
            understanding: '',
            assumptions: [],
            questions: [],
            ...(result.usage ? { usage: result.usage } : {}),
            error: '深度理解结果不是合法 JSON',
        };
    }
    let raw;
    try {
        raw = JSON.parse(jsonText);
    }
    catch {
        return {
            ok: false,
            intent: '',
            understanding: '',
            assumptions: [],
            questions: [],
            ...(result.usage ? { usage: result.usage } : {}),
            error: '深度理解 JSON 解析失败',
        };
    }
    if (!isRecord(raw)) {
        return {
            ok: false,
            intent: '',
            understanding: '',
            assumptions: [],
            questions: [],
            ...(result.usage ? { usage: result.usage } : {}),
            error: '深度理解结果不是 JSON 对象',
        };
    }
    const intent = textOf(raw.intent).slice(0, 300);
    const understanding = textOf(raw.understanding || raw.deepUnderstanding || raw.summary).slice(0, 800);
    const assumptions = Array.isArray(raw.assumptions)
        ? raw.assumptions.map((x) => textOf(x).slice(0, 200)).filter(Boolean).slice(0, 8)
        : [];
    const questions = parseQuestionsList(raw.questions, MAX_QUESTIONS);
    const hasEmbeddedPackages = Array.isArray(raw.packages) && raw.packages.length > 0;
    return {
        ok: true,
        intent,
        understanding,
        assumptions,
        questions,
        ...(hasEmbeddedPackages ? { embeddedPlanRaw: result.text } : {}),
        ...(result.usage ? { usage: result.usage } : {}),
    };
}
/** 仅当用户在第 1 轮给出了自定义新方向或修改请求时，检查是否需要最多 1 轮极简追问 */
export async function checkFollowupWithModel(task, understanding, answersText, call) {
    const prompt = buildFollowupPrompt(task, understanding, answersText);
    const result = await call(prompt, 'plan');
    if (!result.ok || !result.text.trim()) {
        return { questions: [], ...(result.usage ? { usage: result.usage } : {}) };
    }
    const jsonText = extractJson(result.text);
    if (!jsonText)
        return { questions: [], ...(result.usage ? { usage: result.usage } : {}) };
    try {
        const raw = JSON.parse(jsonText);
        if (!isRecord(raw))
            return { questions: [], ...(result.usage ? { usage: result.usage } : {}) };
        return {
            questions: parseQuestionsList(raw.questions, MAX_FOLLOWUP_QUESTIONS),
            ...(result.usage ? { usage: result.usage } : {}),
        };
    }
    catch {
        return { questions: [], ...(result.usage ? { usage: result.usage } : {}) };
    }
}
