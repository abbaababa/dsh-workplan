// 10.0 规划器：一次粗排（3-6 个工作包）+ 运行时按需展开（2-6 条车道）。
//
// 设计要点：
//   1) 规划阶段不写细；细粒度留在 JIT 展开，避免为"可能用不上的细节"付费；
//   2) 解析失败不猜：结构性错误直接报错；可选字段缺失才用默认值；
//   3) 提示词不出现任何领域词（股票/报告/HTML），只用通用并行轴；
//   4) 中英任务都能读；JSON 键固定，不随语言变化；
//   5) 用户写着"必须先问清楚"时，问题和假设必须由同一次规划产出，不能退化成兜底单包。

import type { ClarificationQuestion, EffortTier, TaskKind, WorkNode } from './types.js';
import { AXES, EFFORT_TIERS, TASK_KINDS, WORKLOADS, isRecord, numOf, oneOf, textOf } from './types.js';
import type { LaneDraft, MergeDraft, PackageDraft } from './plan.js';

export interface ModelCallResult {
  ok: boolean;
  text: string;
  error?: string;
  usage?: {
    requests: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    estimatedTokens: number;
  };
}

export type ModelCall = (prompt: string, purpose: 'plan' | 'lanes') => Promise<ModelCallResult>;

export interface PlanPayload {
  intent: string;
  packages: PackageDraft[];
  assumptions: string[];
  questions: ClarificationQuestion[];
}

export interface LanePayload {
  lanes: LaneDraft[];
  merge: MergeDraft;
}

export interface ParseFailure {
  ok: false;
  error: string;
  detail: string[];
}

export interface ParseSuccess<T> {
  ok: true;
  value: T;
}

export type ParseResult<T> = ParseSuccess<T> | ParseFailure;

/** 规划/车道的结构约束：契约写死在这里，解析与提示词共用 */
const PLAN_LIMITS = {
  packagesMin: 3,
  packagesMax: 6,
  lanesMin: 2,
  lanesMax: 6,
  acceptance: 6,
  inputs: 12,
  quality: 8,
  laneHints: 6,
  assumptions: 5,
  questions: 5,
  questionOptions: 6,
  covers: 12,
  intent: 300,
  questionText: 300,
} as const;

const DEFAULT_TASK_KIND: TaskKind = 'mixed';
/** 看起来像"文件路径/目录/带扩展名"的产物，只读节点不能声明 */
const FILE_LIKE = /[\\/]|\.[A-Za-z0-9]{1,8}$/;

/* ───────────────────────── JSON 提取 ───────────────────────── */

/**
 * 取最后一个"括号平衡"的 JSON 对象/数组。
 * 模型常在 JSON 前后写解释或 Markdown 围栏；这里只认结构，不认围栏。
 * 字符串里的括号与转义不做结构判断。
 */
export function extractJson(text: string): string | null {
  const source = String(text ?? '');
  let bestStart = -1;
  let bestEnd = -1;

  for (let start = 0; start < source.length; start += 1) {
    const opener = source[start];
    if (opener !== '{' && opener !== '[') continue;
    const closers: string[] = [opener === '{' ? '}' : ']'];
    let inString = false;
    let escaped = false;

    for (let index = start + 1; index < source.length; index += 1) {
      const char = source[index]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === '"') inString = false;
        continue;
      }
      if (char === '"') {
        inString = true;
        continue;
      }
      if (char === '{') {
        closers.push('}');
        continue;
      }
      if (char === '[') {
        closers.push(']');
        continue;
      }
      if (char === '}' || char === ']') {
        if (closers[closers.length - 1] !== char) break;
        closers.pop();
        if (closers.length === 0) {
          if (index > bestEnd) {
            bestStart = start;
            bestEnd = index;
          }
          break;
        }
      }
    }
  }
  return bestEnd >= 0 ? source.slice(bestStart, bestEnd + 1) : null;
}

/* ───────────────────────── 执行前预检 ───────────────────────── */

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function ymd(year: number, month: number, day: number): string {
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

function utcDay(year: number, month: number, day: number): number {
  return Date.UTC(year, month - 1, day);
}

function mentionsOf(source: string, fallbackYear: number): Array<{ y: number; m: number; d: number }> {
  const dates: Array<{ y: number; m: number; d: number }> = [];
  const full = /(\d{4})\s*[年\-/]\s*(\d{1,2})\s*[月\-/]\s*(\d{1,2})\s*日?/g;
  for (const match of source.matchAll(full)) {
    dates.push({ y: Number(match[1]), m: Number(match[2]), d: Number(match[3]) });
  }
  if (dates.length > 0) return dates;
  const short = /(\d{1,2})\s*月\s*(\d{1,2})\s*日/g;
  for (const match of source.matchAll(short)) {
    dates.push({ y: fallbackYear, m: Number(match[1]), d: Number(match[2]) });
  }
  return dates;
}

/**
 * 确定性的执行前预检：只查"任务日期是否已经发生"这类硬事实。
 * 命中的问题必须进入第一批问答卡，避免执行到 P1 才发现"未来无数据"再问第二次。
 * 不查数据源/文件路径：那些属于执行器自己该做的调查，不能推回给用户。
 */
export function preflightQuestions(task: string, now = Date.now()): ClarificationQuestion[] {
  const source = String(task ?? '');
  if (!source.trim()) return [];

  const today = new Date(now);
  const todayText = ymd(today.getFullYear(), today.getMonth() + 1, today.getDate());
  const todayUtc = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
  const rawDates = mentionsOf(source, today.getFullYear());
  const valid = rawDates.filter((item) => item.m >= 1 && item.m <= 12 && item.d >= 1 && item.d <= 31);
  if (valid.length === 0) return [];

  const future = valid.filter((item) => utcDay(item.y, item.m, item.d) > todayUtc);
  if (future.length === 0) return [];
  if (/(已发生|已收盘|真实数据|不要预测|无需预测)/.test(source)) return [];

  const sorted = [...valid].sort((left, right) => utcDay(left.y, left.m, left.d) - utcDay(right.y, right.m, right.d));
  const first = sorted[0]!;
  const last = sorted[sorted.length - 1]!;
  const start = ymd(first.y, first.m, first.d);
  const end = ymd(last.y, last.m, last.d);

  const questions: ClarificationQuestion[] = [];
  const explicitlyForecast = /(预测|预判|展望|推演)/.test(source);
  if (!explicitlyForecast) {
    questions.push({
      id: 'preflight_future_route',
      question: `你问的日期里有几天还没到（今天是 ${todayText}），还没有真实价格。你希望怎么做？`,
      options: ['按“预测”来做', '只看已经发生的真实数据', '两者都要'],
      default: '按“预测”来做',
    });
  }
  questions.push({
    id: 'preflight_forecast_depth',
    question: '如果要预测，每天想看到多细？',
    options: ['三种可能都列，并给出概率（推荐）', '只给一条最可能的走势'],
    default: '三种可能都列，并给出概率（推荐）',
  });
  return questions;
}

/* ───────────────────────── 提示词 ───────────────────────── */

function currentTimeText(): string {
  try {
    return new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'full', timeStyle: 'short' }).format(new Date());
  } catch {
    return new Date().toISOString();
  }
}

export const PLANNER_PROMPT = [
  '你是任务规划器。把用户任务拆成 3-6 个「工作包」（package）。只输出一个 JSON 对象，不要解释，不要 Markdown 围栏。',
  '工作包是“可独立验收的粗粒度工作”，不是最细步骤；包内部如果需要并行，执行时再展开。',
  'JSON 结构：',
  '{"intent":"一句话概括用户真正想要的结果","assumptions":["已经能确定、不用问的默认值"],"questions":[{"id":"唯一英文短id","question":"只问不答就会做错的事","options":["选项1","选项2"],"default":"用户不答时采用的选项"}],"packages":[{"title":"≤20字","goal":"单一目标","inputs":["执行前需要拿到的东西"],"deliverable":"唯一主产物（文件路径或可核对产物名）","acceptance":["怎么算过，必须可机器核验"],"quality":["质量要求"],"dependsOn":[1],"readOnly":false,"workload":"small|medium|large","taskKind":"code|data|doc|analysis|mixed","axis":"source|component|section|scenario|dataset|question|batch|none","expandPolicy":"never|auto|always","laneHints":["2-6 条候选车道，可为空"],"effort":"light|heavy|critical","effortHint":{"tier":"light|heavy|critical","confidence":0.9}}]}',
  '硬规则：',
  '1) 3-6 个工作包；每个只能有一个目标、一个主产物；不许用“并且/同时/再”把两件事塞进一个包。',
  '2) dependsOn 用从 1 起的序号，只能指向排在前面的包；不能指向自己或后面的包；没有依赖写 []。',
  '3) 只有“只读调研/核对/取证”才能 readOnly=true；deliverable 是文件路径时 readOnly 必须为 false。',
  '4) workload=large 表示一个子代理一趟干不完，必须继续拆小；能一趟做完的写 small 或 medium。',
  '5) acceptance 必须写“怎么算过”：文件存在且非空 / 命令退出码 / 关键数字的出处 / 包含或不包含某段文字；不许写“已完成”“质量好”。acceptance 里的命令必须是单条、不含 shell 元字符（禁止 | ; && || > < 反引号等）；需要多步就拆成多条验收，不要在一个验收里写管道或重定向。',
  '6) 如果任务里有多个来源、模块、章节、情景、数据集、研究问题或批次，把 axis 设为对应值，并在 laneHints 写 2-6 个候选车道；否则 axis="none"。',
  '7) 原文里每一条硬要求（字数、数量、格式、必须包含的内容）都要落进某个包的 deliverable 或 acceptance，一条都不能漏。字数/数量要求必须写成可机器核验的计数，例如“正文汉字数在 200-300 之间”“正文约 200 个汉字，允许 ±10%”；并要求子代理在交卷 facts 里给出实际输出字数（例如 a_summary_chars=实际值）。不要用输入字数、区间本身或 shell 计数冒充输出字数。',
  '8) effortHint 只作参考；最终档位由系统的规则票和风险下限决定。',
  '9) 如果任务用英文写，JSON 里的文字也用英文；键名不变。',
  '10) 只在“答案会改变执行结果”时提问；最多 3 个，能合并就合并；能从任务/上下文推断的写进 assumptions，不要问。任务明确要求“先问清楚”时，必须给出问题或明确写出无需再问的理由。每个问题必须有 options 或 default。',
  '11) 不要问用户“源码/日志/文件在哪里”这类环境事实；这些应在当前工作目录自己查找。问题只能是用户的产品决策或口径选择，不能是把调查工作推回给用户。',
  '12) 执行前只允许一轮澄清：把所有会改变产物的不确定点一次问完（最多 5 个，合并成一次提问）；不要留到执行中再问。任务日期在未来、数据可能不存在时，必须把“做预测 / 改成已收盘区间 / 等真实数据”以及预测细度放进第一批问题。',
  '13) 校验/验收步骤必须依赖它要检查的产物节点，不能把“运行校验脚本扫描全部输出”放在生成产物之前；只读节点不能声明要写出的文件，若验收节点要落盘校验报告，readOnly 必须为 false。',
].join('\n');

export function plannerPrompt(task: string, previousError?: string): string {
  const timeContext = `【当前时间（Asia/Shanghai）】${currentTimeText()}。先判断任务日期是否已发生、数据是否可得；未来日期或缺失数据的处理口径，必须在第一批问题里问清楚。`;
  const error = String(previousError ?? '').trim();
  const retry = error ? `\n\n上一轮没通过的原因（这次必须改掉）：${error.slice(0, 300)}` : '';
  return `${timeContext}\n\n${PLANNER_PROMPT}\n\n用户任务：\n${String(task ?? '').slice(0, 4_000)}${retry}`;
}

export function lanePlannerPrompt(pkg: WorkNode, contextPackPath: string, previousError?: string): string {
  const hints = pkg.laneHints.length > 0 ? pkg.laneHints.join('、') : '（无，按任务内容自行判断）';
  const error = String(previousError ?? '').trim();
  const retry = error ? `\n\n上一轮没通过的原因（这次必须改掉）：${error.slice(0, 300)}` : '';
  return [
    '你是车道规划器。把一个工作包展开成 2-6 条可以并行执行、互不依赖的车道，外加 1 个归并节点。只输出 JSON，不要解释。',
    'JSON 结构：',
    '{"lanes":[{"title":"≤20字","goal":"单一目标","inputs":["本车道需要的输入"],"deliverable":"本车道唯一产物","acceptance":["可机器核验"],"quality":[],"dependsOnLanes":[],"covers":["父包验收id"],"readOnly":false,"workload":"small|medium|large","taskKind":"code|data|doc|analysis|mixed","effort":"light|heavy|critical"}],"merge":{"title":"归并","goal":"怎么合并","deliverable":"合并产物（最终文件路径）","acceptance":["覆盖矩阵无缺口","所有车道产物存在且非空"],"quality":[],"assemble":{"mode":"concat|none","separator":"可选，默认换行"},"constants":{"共享事实键":"必须统一的值"}}}',
    '硬规则：',
    '1) 2-6 条车道；每条车道一个目标、一个产物；产物路径不能重复。',
    '2) 车道之间默认互不依赖；只有真正需要前一条结果时才写 dependsOnLanes（用 1 起序号）。',
    '3) 只读车道不能声明文件产物；需要落盘的车道 readOnly=false。',
    '4) 归并节点默认做确定性检查（覆盖矩阵、产物存在、共享常量一致），不要写“再分析一遍”。',
    '5) 所有车道合起来必须覆盖父包的全部验收项；覆盖不了的不要硬写，留给归并标记缺口。',
    '6) 验收里的命令必须是单条、不含 shell 元字符（禁止 | ; && || > < 反引号等）；需要多步就拆成多条验收。',
    '7) 共享上下文在文件里，车道不要重复抄写；inputs 里写文件路径即可。',
    '8) 父包验收里的字数/数量要求必须原样落到相关车道的 acceptance，并在交卷 facts 里报实际计数。',
    '9) 各车道产出的是“片段”，最终要拼成一个整体文件时，用 merge 的 assemble.mode 给出你的判断：最终要交一个合法 JSON 就写 json（把各车道 JSON 真正合并成一个，不是把几个 JSON 文档粘在一起）；最终要交 HTML/Markdown/纯文本就写 concat；车道已直接产出最终文件、归并只做校验就写 none；拿不准就写 auto，归并会读取真实产物后智能判断，必要时再向你确认。',
    '10) 多条车道会共同提到的事实（日期、标的代码、单位、情景标签、概率口径等）必须写进 merge 的 constants，让归并能统一口径、发现冲突时能精确指出哪一条车道用词不一致。',
    retry,
    '',
    `父包：${pkg.title}`,
    `包目标：${pkg.goal}`,
    `包产物：${pkg.deliverable}`,
    `包验收：${pkg.acceptance.map((item) => item.text).join('；')}`,
    `候选车道：${hints}`,
    `共享上下文文件：${contextPackPath}`,
  ].join('\n');
}

/* ───────────────────────── 公共解析小工具 ───────────────────────── */

function textList(value: unknown, limit: number): string[] {
  if (!Array.isArray(value)) return [];
  const result: string[] = [];
  for (const item of value) {
    const text = textOf(item);
    if (!text) continue;
    result.push(text);
    if (result.length >= limit) break;
  }
  return result;
}

function effortOf(value: unknown): EffortTier {
  return oneOf(value, EFFORT_TIERS, 'heavy');
}

function effortHintOf(value: unknown): { tier: EffortTier; confidence: number } | undefined {
  if (!isRecord(value)) return undefined;
  const tier = value.tier;
  if (typeof tier !== 'string' || !(EFFORT_TIERS as readonly string[]).includes(tier)) return undefined;
  const confidence =
    typeof value.confidence === 'number' && Number.isFinite(value.confidence)
      ? Math.min(1, Math.max(0, value.confidence))
      : 0.5;
  return { tier: tier as EffortTier, confidence };
}

function packageDependency(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'string') return Number(value.trim().replace(/^P/i, ''));
  return NaN;
}

function laneDependency(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'string') return Number(value.replace(/^L?\d+\./i, ''));
  return NaN;
}

/* ───────────────────────── 解析：计划包 ───────────────────────── */

function parsePackage(value: unknown, index: number): { ok: true; value: PackageDraft } | { ok: false; error: string } {
  if (!isRecord(value)) return { ok: false, error: `第 ${index + 1} 个 package 不是对象` };

  const title = textOf(value.title).slice(0, 60);
  const goal = textOf(value.goal);
  const deliverable = textOf(value.deliverable);
  const acceptance = textList(value.acceptance, PLAN_LIMITS.acceptance);
  if (!title) return { ok: false, error: `第 ${index + 1} 个 package 缺少 title` };
  if (!goal) return { ok: false, error: `package ${title} 缺少 goal` };
  if (!deliverable) return { ok: false, error: `package ${title} 缺少 deliverable` };
  if (acceptance.length === 0) return { ok: false, error: `package ${title} 缺少 acceptance` };

  const deps: number[] = [];
  const rawDeps = Array.isArray(value.dependsOn) ? value.dependsOn : [];
  for (const raw of rawDeps) {
    const number = packageDependency(raw);
    if (!Number.isInteger(number) || number < 1 || number >= index + 1) {
      return { ok: false, error: `package ${title} 的 dependsOn 只能是 1..${index}，收到 ${String(raw)}` };
    }
    if (!deps.includes(number)) deps.push(number);
  }

  const readOnly = value.readOnly === true;
  if (readOnly && FILE_LIKE.test(deliverable)) {
    return { ok: false, error: `package ${title} 是只读任务却声明文件产物：${deliverable}` };
  }

  const axis = oneOf(value.axis, AXES, 'none');
  const expandPolicy = value.expandPolicy === 'always' ? 'always' : value.expandPolicy === 'auto' ? 'auto' : 'never';
  const effortHint = effortHintOf(value.effortHint);

  return {
    ok: true,
    value: {
      title,
      goal,
      inputs: textList(value.inputs, PLAN_LIMITS.inputs),
      deliverable,
      acceptance,
      quality: textList(value.quality, PLAN_LIMITS.quality),
      dependsOn: deps,
      readOnly,
      workload: oneOf(value.workload, WORKLOADS, 'medium'),
      taskKind: oneOf(value.taskKind, TASK_KINDS, DEFAULT_TASK_KIND),
      axis,
      expandPolicy: axis === 'none' ? 'never' : expandPolicy,
      laneHints: textList(value.laneHints, PLAN_LIMITS.laneHints),
      effort: effortOf(value.effort),
      effortSource: 'model',
      ...(effortHint ? { effortHint } : {}),
    },
  };
}

/** 解析规划器给的问题；没有选项就至少留一个默认答案，防止问答卡无法渲染 */
function parseQuestions(value: unknown): ClarificationQuestion[] {
  if (!Array.isArray(value)) return [];
  const result: ClarificationQuestion[] = [];
  const ids = new Set<string>();
  for (const item of value) {
    if (!isRecord(item)) continue;
    const id = textOf(item.id).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
    const question = textOf(item.question).slice(0, PLAN_LIMITS.questionText);
    if (!id || !question || ids.has(id)) continue;
    const options = textList(item.options, PLAN_LIMITS.questionOptions);
    const fallback = textOf(item.default) || options[0] || '按你的建议做';
    ids.add(id);
    result.push({ id, question, options, default: fallback });
    if (result.length >= PLAN_LIMITS.questions) break;
  }
  return result;
}

/** 解析规划 JSON；结构性错误直接报错，可选字段缺失用默认值 */
export function parsePlanPayload(text: string): ParseResult<PlanPayload> {
  const json = extractJson(text);
  if (!json) return { ok: false, error: '没有找到 JSON 对象', detail: [] };

  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (error) {
    return { ok: false, error: `JSON 解析失败：${error instanceof Error ? error.message : String(error)}`, detail: [] };
  }
  if (!isRecord(raw)) return { ok: false, error: 'JSON 根必须是对象', detail: [] };

  const list = Array.isArray(raw.packages) ? raw.packages : [];
  if (list.length < PLAN_LIMITS.packagesMin || list.length > PLAN_LIMITS.packagesMax) {
    return {
      ok: false,
      error: `package 数量必须在 ${PLAN_LIMITS.packagesMin}-${PLAN_LIMITS.packagesMax} 之间（收到 ${list.length}）`,
      detail: [],
    };
  }

  const packages: PackageDraft[] = [];
  const detail: string[] = [];
  for (let index = 0; index < list.length; index += 1) {
    const parsed = parsePackage(list[index], index);
    if (parsed.ok) packages.push(parsed.value);
    else detail.push(parsed.error);
  }
  if (detail.length > 0) return { ok: false, error: detail[0] ?? 'package 解析失败', detail };

  return {
    ok: true,
    value: {
      intent: textOf(raw.intent).slice(0, PLAN_LIMITS.intent) || '完成用户任务',
      packages,
      assumptions: textList(raw.assumptions, PLAN_LIMITS.assumptions),
      questions: parseQuestions(raw.questions),
    },
  };
}

/* ───────────────────────── 解析：车道 ───────────────────────── */

function parseLane(value: unknown, index: number, total: number): { ok: true; value: LaneDraft } | { ok: false; error: string } {
  if (!isRecord(value)) return { ok: false, error: `第 ${index + 1} 条车道不是对象` };

  const title = textOf(value.title).slice(0, 60);
  const goal = textOf(value.goal);
  const deliverable = textOf(value.deliverable);
  const acceptance = textList(value.acceptance, PLAN_LIMITS.acceptance);
  if (!title) return { ok: false, error: `第 ${index + 1} 条车道缺少 title` };
  if (!goal) return { ok: false, error: `车道 ${title} 缺少 goal` };
  if (!deliverable) return { ok: false, error: `车道 ${title} 缺少 deliverable` };
  if (acceptance.length === 0) return { ok: false, error: `车道 ${title} 缺少 acceptance` };

  const readOnly = value.readOnly === true;
  if (readOnly && FILE_LIKE.test(deliverable)) {
    return { ok: false, error: `车道 ${title} 是只读任务却声明文件产物：${deliverable}` };
  }

  const deps: number[] = [];
  const rawDeps = Array.isArray(value.dependsOnLanes) ? value.dependsOnLanes : [];
  for (const raw of rawDeps) {
    const number = laneDependency(raw);
    if (!Number.isInteger(number) || number < 1 || number > total || number === index + 1) {
      return { ok: false, error: `车道 ${title} 的 dependsOnLanes 不合法：${String(raw)}` };
    }
    if (!deps.includes(number)) deps.push(number);
  }

  return {
    ok: true,
    value: {
      title,
      goal,
      inputs: textList(value.inputs, PLAN_LIMITS.inputs),
      deliverable,
      acceptance,
      quality: textList(value.quality, PLAN_LIMITS.quality),
      dependsOnLanes: deps,
      covers: textList(value.covers, PLAN_LIMITS.covers),
      readOnly,
      workload: oneOf(value.workload, WORKLOADS, 'small'),
      taskKind: oneOf(value.taskKind, TASK_KINDS, DEFAULT_TASK_KIND),
      effort: effortOf(value.effort),
    },
  };
}

function parseMerge(value: unknown, pkg: WorkNode): MergeDraft {
  const record = isRecord(value) ? value : {};
  const acceptance = textList(record.acceptance, PLAN_LIMITS.acceptance);
  const rawAssemble = isRecord(record.assemble) ? record.assemble : null;
  const rawMode = typeof rawAssemble?.mode === 'string' ? rawAssemble.mode : 'auto';
  const assemble: MergeDraft['assemble'] | undefined = rawAssemble
    ? {
        mode: rawMode === 'none' || rawMode === 'concat' || rawMode === 'json' ? rawMode : 'auto',
        ...(typeof rawAssemble.separator === 'string' && rawAssemble.separator.length > 0
          ? { separator: rawAssemble.separator.slice(0, 20) }
          : {}),
      }
    : undefined;
  const constants: Record<string, string> = {};
  if (isRecord(record.constants)) {
    for (const [key, raw] of Object.entries(record.constants)) {
      if (typeof raw !== 'string' && typeof raw !== 'number') continue;
      const value = String(raw).trim();
      if (key.trim() && value) constants[key.trim().slice(0, 40)] = value.slice(0, 100);
      if (Object.keys(constants).length >= 20) break;
    }
  }
  return {
    title: textOf(record.title) || `归并 ${pkg.title}`,
    goal: textOf(record.goal) || '把车道产物合并成可验收的结论',
    deliverable: textOf(record.deliverable) || `${pkg.deliverable}.merged`,
    acceptance: acceptance.length > 0 ? acceptance : ['覆盖矩阵无缺口', '所有车道产物存在且非空', '跨车道共享常量一致'],
    quality: textList(record.quality, PLAN_LIMITS.quality),
    ...(assemble ? { assemble } : {}),
    ...(Object.keys(constants).length > 0 ? { constants } : {}),
  };
}

/** 解析车道 JSON：2-6 条、产物不重复、归并存在 */
export function parseLanePayload(text: string, pkg: WorkNode): ParseResult<LanePayload> {
  const json = extractJson(text);
  if (!json) return { ok: false, error: '没有找到 JSON 对象', detail: [] };

  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (error) {
    return { ok: false, error: `JSON 解析失败：${error instanceof Error ? error.message : String(error)}`, detail: [] };
  }
  if (!isRecord(raw)) return { ok: false, error: 'JSON 根必须是对象', detail: [] };

  const list = Array.isArray(raw.lanes) ? raw.lanes : [];
  if (list.length < PLAN_LIMITS.lanesMin || list.length > PLAN_LIMITS.lanesMax) {
    return {
      ok: false,
      error: `车道数量必须在 ${PLAN_LIMITS.lanesMin}-${PLAN_LIMITS.lanesMax} 之间（收到 ${list.length}）`,
      detail: [],
    };
  }

  const lanes: LaneDraft[] = [];
  const detail: string[] = [];
  for (let index = 0; index < list.length; index += 1) {
    const parsed = parseLane(list[index], index, list.length);
    if (parsed.ok) lanes.push(parsed.value);
    else detail.push(parsed.error);
  }
  if (detail.length > 0) return { ok: false, error: detail[0] ?? '车道解析失败', detail };

  const seen = new Set<string>();
  for (const lane of lanes) {
    if (seen.has(lane.deliverable)) {
      return { ok: false, error: `车道产物重复：${lane.deliverable}`, detail: [] };
    }
    seen.add(lane.deliverable);
  }
  return { ok: true, value: { lanes, merge: parseMerge(raw.merge, pkg) } };
}

/* ───────────────────────── 带模型调用的封装 ───────────────────────── */

export interface PlanModelOutcome {
  assumptions?: string[];
  questions?: ClarificationQuestion[];
  ok: boolean;
  intent: string;
  packages: PackageDraft[];
  usage: ModelCallResult['usage'];
  error?: string;
}

export async function planWithModel(task: string, call: ModelCall): Promise<PlanModelOutcome> {
  const first = await call(plannerPrompt(task), 'plan');
  if (!first.ok) {
    return { ok: false, intent: '', packages: [], usage: first.usage, error: first.error ?? '模型不可用' };
  }
  const parsed = parsePlanPayload(first.text);
  if (parsed.ok) {
    return {
      ok: true,
      intent: parsed.value.intent,
      packages: parsed.value.packages,
      assumptions: parsed.value.assumptions,
      questions: parsed.value.questions,
      usage: first.usage,
    };
  }

  const retry = await call(plannerPrompt(task, parsed.error), 'plan');
  if (!retry.ok) {
    return { ok: false, intent: '', packages: [], usage: retry.usage, error: retry.error ?? parsed.error };
  }
  const second = parsePlanPayload(retry.text);
  if (second.ok) {
    return {
      ok: true,
      intent: second.value.intent,
      packages: second.value.packages,
      assumptions: second.value.assumptions,
      questions: second.value.questions,
      usage: retry.usage,
    };
  }
  return { ok: false, intent: '', packages: [], usage: retry.usage, error: second.error };
}

export interface LaneModelOutcome {
  ok: boolean;
  payload: LanePayload | null;
  usage: ModelCallResult['usage'];
  error?: string;
}

export async function expandWithModel(pkg: WorkNode, contextPackPath: string, call: ModelCall): Promise<LaneModelOutcome> {
  const first = await call(lanePlannerPrompt(pkg, contextPackPath), 'lanes');
  if (!first.ok) {
    return { ok: false, payload: null, usage: first.usage, error: first.error ?? '模型不可用' };
  }
  const parsed = parseLanePayload(first.text, pkg);
  if (parsed.ok) return { ok: true, payload: parsed.value, usage: first.usage };

  const retry = await call(lanePlannerPrompt(pkg, contextPackPath, parsed.error), 'lanes');
  if (!retry.ok) {
    return { ok: false, payload: null, usage: retry.usage, error: retry.error ?? parsed.error };
  }
  const second = parseLanePayload(retry.text, pkg);
  if (second.ok) return { ok: true, payload: second.value, usage: retry.usage };
  return { ok: false, payload: null, usage: retry.usage, error: second.error };
}

/* ───────────────────────── 小工具 ───────────────────────── */

/** 从任务文字猜一个并行轴：只做保守提示，最终由模型决定 */
export function guessAxis(text: string): WorkNode['axis'] {
  const source = String(text ?? '');
  if (/(来源|数据源|网站|网页|不同网站|sources?|websites?|URL)/i.test(source)) return 'source';
  if (/(模块|组件|服务|子项目|module|component|service)/i.test(source)) return 'component';
  if (/(章节|部分|段落|section|chapter)/i.test(source)) return 'section';
  if (/(情景|场景|假设|scenario|case)/i.test(source)) return 'scenario';
  if (/(数据集|数据表|指标|dataset|table|metric)/i.test(source)) return 'dataset';
  if (/(问题|命题|假设|question|hypothesis)/i.test(source)) return 'question';
  if (/(批次|分片|时间窗口|batch|shard|window)/i.test(source)) return 'batch';
  return 'none';
}

/** 给测试/服务用的默认包（模型完全不可用时才用，绝不假装是模型拆的） */
export function fallbackPackage(task: string): PackageDraft {
  return {
    title: '完成任务',
    goal: String(task).slice(0, 200) || '完成用户任务',
    inputs: [],
    deliverable: '任务结果（会话内）',
    acceptance: ['结果覆盖原文全部硬要求', '结果中的事实有出处，不编造'],
    quality: ['不遗漏关键细节'],
    dependsOn: [],
    readOnly: false,
    workload: 'medium',
    taskKind: 'mixed',
    axis: 'none',
    expandPolicy: 'never',
    laneHints: [],
    effort: 'heavy',
    effortSource: 'fallback',
  };
}

export function packageCountOk(count: number): boolean {
  return Number.isInteger(count) && count >= PLAN_LIMITS.packagesMin && count <= PLAN_LIMITS.packagesMax;
}

export function laneCountOk(count: number): boolean {
  return Number.isInteger(count) && count >= PLAN_LIMITS.lanesMin && count <= PLAN_LIMITS.lanesMax;
}

export function acceptCount(list: unknown): number {
  return Array.isArray(list) ? list.filter((item) => textOf(item).length > 0).length : 0;
}

export function clampConfidence(value: unknown): number {
  return Math.min(1, Math.max(0, numOf(value, 0.5, 0, 1)));
}
