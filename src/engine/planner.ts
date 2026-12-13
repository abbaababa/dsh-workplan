// 11.4.0 自适应规划器：
//   1) 固定静态提示词放最前（最大化大模型 KV Cache 前缀缓存命中，大幅省 token）；
//   2) 通用智能化细化拆解：不针对特定领域，适配代码、科研、数据、文档等任意复杂任务；
//   3) 强化数据流与依赖显式串联，并与底层自动拓扑编译器协同彻底消灭总装抢跑。

import type {
  Acceptance,
  AcceptanceCheck,
  ClarificationQuestion,
  EffortLevel,
  LaneDraft,
  PackageDraft,
  Requirement,
  TaskKind,
  Workload,
} from './types.js';
import { EFFORT_LEVELS, MAX_LANES, MAX_PACKAGES, TASK_KINDS, WORKLOADS, isRecord, numOf, oneOf, textOf } from './types.js';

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

export type ModelCall = (prompt: string, purpose: 'plan') => Promise<ModelCallResult>;

export interface PlanPayload {
  intent: string;
  requirements: Requirement[];
  packages: PackageDraft[];
  assumptions: string[];
  questions: ClarificationQuestion[];
  warnings: string[];
  missingRequirements: string[];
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

const LIMITS = {
  packages: MAX_PACKAGES,
  lanes: MAX_LANES,
  acceptance: 8,
  inputs: 10,
  quality: 6,
  steps: 8,
  covers: 20,
  requirements: 40,
  assumptions: 6,
  questions: 3,
  questionOptions: 5,
  intent: 300,
  questionText: 300,
  effortWhy: 160,
} as const;

const DEFAULT_TASK_KIND: TaskKind = 'mixed';
const FILE_LIKE = /[\\/]|\.[A-Za-z0-9]{1,8}$/;
const UNSAFE_PATH = /^(?:\/|[A-Za-z]:[\\/]|~)|(?:^|[\\/])\.\.(?:[\\/]|$)/;

/* ───────────────────────── JSON 提取 ───────────────────────── */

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
  const explicitlyForecast = /(预测|预判|展望|推演|走势)/.test(source);
  if (!explicitlyForecast) {
    questions.push({
      id: 'preflight_future_route',
      question: `你给的日期里有几天还没到（今天是 ${todayText}，区间 ${start} 至 ${end}），这些天还没有真实数据。你希望怎么处理？`,
      options: ['按预测/推演来做', '只处理已经发生的数据', '两者都要'],
      default: '按预测/推演来做',
    });
  }
  if (explicitlyForecast) {
    questions.push({
      id: 'preflight_forecast_depth',
      question: '如果要预测，每一天想看到多细？',
      options: ['列出多种可能并给概率（推荐）', '只给一条最可能的走势'],
      default: '列出多种可能并给概率（推荐）',
    });
  }
  return questions;
}

/* ───────────────────────── 提示词（静态前缀放最前以命中 KV Cache） ───────────────────────── */

function currentTimeText(): string {
  try {
    return new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'full', timeStyle: 'short' }).format(new Date());
  } catch {
    return new Date().toISOString();
  }
}

export const PLANNER_PROMPT = [
  '你是通用智能任务规划器。先理解任务本质与最终真实交付物，穷举全部硬需求，再按真实依赖与独立产物拆成“高内聚、可独立机器验收、可最大化并行、零官僚废话”的工作单元。只输出一个紧凑 JSON 对象，不要解释，不要 Markdown 围栏。',
  '输出结构（键名固定，不要改）：',
  '{"intent":"一句话说明最终目的","requirements":[{"id":"R1","text":"原文硬要求"}],"assumptions":["不必问的工程默认值"],"questions":[{"id":"q1","question":"答案会改变结果的疑问","options":["选项1","选项2"],"default":"默认值"}],"packages":[{"title":"≤20字","goal":"单一目标","deliverable":"真实产物路径（如 src/a.ts、out/report.md）","readOnly":false,"taskKind":"code|data|doc|analysis|mixed","workload":"small|medium|large","difficulty":1,"effort":"low|medium|high|xhigh|max","effortWhy":"≤25字选档理由","covers":["R1"],"mergeCovers":[],"inputs":["前置输入"],"acceptance":[{"text":"怎么算过","check":{"kind":"file","path":"out/report.md","minBytes":1}}],"quality":["核心质量要求"],"steps":["关键动作1","关键动作2"],"dependsOn":[],"lanes":[]}]}',
  '硬规则：',
  '1) 包直接映射真实交付物或真正必要的前置调研/构建/验收阶段（1-16 个），紧凑精炼。严禁编造任务原文未要求的官僚元文档包（如单独“读需求基线”、“写 workplan.json”、“为每个需求写 req1-evidence.md”），若用户已点名具体目标文件，包与 lane 的 deliverable 必须直接是那些真实文件。',
  '2) 尽可能细化拆解与并行：只要包内存在真正独立、可并行、互不依赖的切片（不同维度/来源/模块/文件/章节/批次/测试集/情景），就拆成 2-8 条 lanes；每条 lane 只负责自己的独立切片，写清 title/goal/deliverable/acceptance/covers/effort（同样保持简短，省 output token）。',
  '3) 每条 lane 只做自己的独立切片产物；父包 deliverable 是最终成品，由归并自动合成或校验。父包需求要么被某条 lane 的 covers 覆盖，要么放进 mergeCovers。',
  '4) requirements 必须完整覆盖原文和用户已确认回答中的每一条硬要求，不能遗漏；不要重复编号或编造原文没提的要求。',
  '5) acceptance 必须尽量写可机器核验的 check（file/contains/absent/chars/words/lines/json_keys），路径相对工作目录，禁止绝对路径和 ..，禁止写 shell 命令；仅纯主观/语义要求才省略 check。',
  '6) 只要节点会写文件，deliverable 必须是相对文件路径且 readOnly=false；只有纯只读调研才能写 readOnly=true（且不得声明写入文件）。',
  '7) effort（五档推理）与 difficulty（1-5）必须严格按真实智力复杂度逐个独立区分，绝不要全部填同一档：',
  '   - difficulty=1-2 → effort="low"：日历核对、单来源查询、格式转换、固定常量/样例数据/配置/目录清单/模板生成、纯机械搬运；这类简单机械子任务必须填 difficulty=1或2 且 effort="low"，绝不能错标 3/medium；',
  '   - difficulty=2-3 → effort="medium"：常规多步整理、一般脚本/文档编写、标准渲染导出、运行常规构建与单测；',
  '   - difficulty=3-4 → effort="high"：多来源交叉核对分析、核心业务逻辑/算法模块编码与边界测试、多约束文案整合；',
  '   - difficulty=4-5 → effort="xhigh"：强不确定性多情景推演、跨领域复杂综合、疑难缺陷排查；',
  '   - difficulty=5 → effort="max"：真正不可逆的高后果动作（生产发布/破坏性迁移/安全审计）或极难复核的核心决策。',
  '8) steps 写 2-4 条简短具体动作（不要长篇大论）；如果一个包没有拆 lanes，steps 里不要出现“汇总 lane”字样。',
  '9) 依赖连线绝不可漏写：只要后面的包或车道消费了前面包产出的文件（或依赖前置结论），必须在 dependsOn / dependsOnLanes 写清前置 1 起序号（如 "dependsOn":[1] 或 [1,2]）；有明确先后流水的任务严禁把所有包全留空 []；若用户要求“完全从零开始、不参考旧文件”，所有上游收集/处理包必须经 inputs 与 dependsOn 串联至最终交付包。禁止环和前向依赖。',
  '10) 仅在答案会实质改变最终内容时提问（最多 3 个）；若任务需求已清晰或适用常规工程默认值，questions 必须输出 []。严禁提出防御性废话问题（如“若构建/测试失败如何处理”“若冲突是否修改代码”“默认语言是什么”“工作目录在哪”）。',
  '11) 英文任务用英文写文字字段，JSON 键名不变。',
].join('\n');

export function plannerPrompt(task: string, previousError?: string): string {
  const timeContext = `【当前时间（Asia/Shanghai）】${currentTimeText()}。请先判断任务日期是否已发生、数据是否可得；未来日期或缺失数据的处理口径若未明确，须放入第一批问题。`;
  const error = String(previousError ?? '').trim();
  const retry = error ? `\n\n【上一轮未通过原因（本次必须修正）】\n${error.slice(0, 600)}` : '';
  // 静态 PLANNER_PROMPT 放最前面，确保每次规划都能命中 KV Cache
  return `${PLANNER_PROMPT}\n\n${timeContext}\n\n用户任务：\n${String(task ?? '').slice(0, 6_000)}${retry}`;
}

/* ───────────────────────── 解析小工具 ───────────────────────── */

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

function effortOf(value: unknown, difficulty: number): EffortLevel {
  if (typeof value === 'string' && (EFFORT_LEVELS as readonly string[]).includes(value)) {
    return value as EffortLevel;
  }
  if (difficulty <= 2) return 'low';
  if (difficulty === 3) return 'medium';
  if (difficulty === 4) return 'high';
  return 'max';
}

function dependencyNumbers(value: unknown): number[] {
  const raw = Array.isArray(value) ? value : [];
  const result: number[] = [];
  for (const item of raw) {
    const number =
      typeof item === 'number'
        ? item
        : typeof item === 'string'
          ? Number(item.trim().replace(/^[PLM]/i, ''))
          : Number.NaN;
    const whole = Number.isFinite(number) ? Math.floor(number) : Number.NaN;
    if (!Number.isInteger(whole) || whole < 1) continue;
    if (!result.includes(whole)) result.push(whole);
  }
  return result;
}

function parseCheck(value: unknown, warnings: string[], where: string): AcceptanceCheck | undefined {
  if (!isRecord(value)) return undefined;
  const kind = textOf(value.kind);
  const path = textOf(value.path);
  if (!path) {
    warnings.push(`${where} 的 check 缺少 path，已降级为人读验收`);
    return undefined;
  }
  if (UNSAFE_PATH.test(path)) {
    warnings.push(`${where} 的 check 路径越界（${path}），已降级为人读验收`);
    return undefined;
  }
  if (kind === 'file') {
    const minBytes =
      typeof value.minBytes === 'number' && Number.isFinite(value.minBytes)
        ? Math.max(0, Math.floor(value.minBytes))
        : 1;
    return { kind, path, minBytes };
  }
  if (kind === 'contains' || kind === 'absent') {
    const text = textOf(value.text);
    if (!text) {
      warnings.push(`${where} 的 ${kind} check 缺少 text，已降级`);
      return undefined;
    }
    return { kind, path, text };
  }
  if (kind === 'chars' || kind === 'words' || kind === 'lines') {
    const min = numOf(value.min, 0, 0, 10_000_000);
    const max = numOf(value.max, min, min, 10_000_000);
    return { kind, path, min, max };
  }
  if (kind === 'json_keys') {
    const keys = textList(value.keys, 20);
    if (keys.length === 0) {
      warnings.push(`${where} 的 json_keys check 没有 keys，已降级`);
      return undefined;
    }
    return { kind, path, keys };
  }
  warnings.push(`${where} 的 check.kind=${kind || '空'} 不认识，已降级为人读验收`);
  return undefined;
}

function parseAcceptance(value: unknown, warnings: string[], where: string): Acceptance[] {
  if (!Array.isArray(value)) return [];
  const result: Acceptance[] = [];
  for (const item of value) {
    if (typeof item === 'string') {
      const text = textOf(item);
      if (text) result.push({ id: '', text });
      continue;
    }
    if (!isRecord(item)) continue;
    const text = textOf(item.text);
    if (!text) continue;
    const check = parseCheck(item.check, warnings, `${where} 验收`);
    result.push({ id: '', text, ...(check ? { check } : {}) });
    if (result.length >= LIMITS.acceptance) break;
  }
  return result;
}

function stripPhantomLaneSteps(steps: string[]): string[] {
  return steps.map((step) => {
    if (/(?:汇总|合并|整合).{0,8}(?:条|各|三|两|多)?\s*(?:lane|车道)/i.test(step)) {
      return step.replace(/(?:汇总|合并|整合).{0,8}(?:条|各|三|两|多)?\s*(?:lane|车道)(?:结果|产物)?/gi, '整理并核对本工作包的全部资料');
    }
    return step;
  });
}

function parseTaskDraft(
  value: unknown,
  index: number,
  requirementIds: ReadonlySet<string>,
  warnings: string[],
  lane: boolean,
  parentCovers: readonly string[] = [],
): LaneDraft | { error: string } {
  if (!isRecord(value)) return { error: `${lane ? 'lane' : 'package'} 第 ${index + 1} 个不是对象` };
  const title = textOf(value.title).slice(0, 60) || (lane ? `切片${index + 1}` : '');
  const goal = textOf(value.goal) || (lane && title ? `完成切片：${title}` : '');
  if (!title) return { error: `${lane ? '车道' : '工作包'} 第 ${index + 1} 个缺少 title` };
  if (!goal) return { error: `${title} 缺少 goal` };

  let deliverable = textOf(value.deliverable);
  if (!deliverable) {
    if (!lane) return { error: `${title} 缺少 deliverable` };
    // 车道自愈：不丢弃缺失产物路径的车道，设为“会话内”交给 plan.ts 自动分配片段路径
    deliverable = '会话内';
    warnings.push(`车道 ${title} 缺少 deliverable，已自动分配片段路径`);
  }

  let acceptance = parseAcceptance(value.acceptance, warnings, `第 ${index + 1} 个${lane ? '车道' : '工作包'}`);
  if (acceptance.length === 0) {
    if (!lane) return { error: `${title} 缺少 acceptance` };
    // 车道自愈：自动补出验收条件（含文件存在校验），绝不静默扔掉并行车道
    acceptance = [
      FILE_LIKE.test(deliverable)
        ? { id: '', text: `切片产物 ${deliverable} 存在且非空`, check: { kind: 'file', path: deliverable, minBytes: 1 } }
        : { id: '', text: `完成切片：${title}` },
    ];
    warnings.push(`车道 ${title} 缺少 acceptance，已自动补全机器验收`);
  }

  const difficulty = numOf(value.difficulty, 3, 1, 5);
  let effort = effortOf(value.effort, difficulty);
  const minByDifficulty: EffortLevel =
    difficulty >= 5 ? 'xhigh' : difficulty === 4 ? 'high' : difficulty === 3 ? 'medium' : 'low';
  if ((EFFORT_LEVELS as readonly string[]).indexOf(effort) < (EFFORT_LEVELS as readonly string[]).indexOf(minByDifficulty)) {
    warnings.push(`${title} 的 difficulty=${difficulty} 与 effort=${effort} 不一致，已抬到 ${minByDifficulty}`);
    effort = minByDifficulty;
  }
  let covers = textList(value.covers, LIMITS.covers).filter((id) => requirementIds.has(id));
  if (lane && covers.length === 0 && parentCovers.length > 0) {
    covers = [parentCovers[index % parentCovers.length]!];
  }
  const steps = textList(value.steps, LIMITS.steps);

  let readOnly = value.readOnly === true;
  const hasPathCheck = acceptance.some((item) => item.check && 'path' in item.check);
  if (readOnly && (FILE_LIKE.test(deliverable) || hasPathCheck)) {
    warnings.push(`${title} 声明只读却要产出文件（${deliverable}），已自动改为可写`);
    readOnly = false;
  }

  return {
    title,
    goal,
    inputs: textList(value.inputs, LIMITS.inputs),
    deliverable,
    acceptance,
    quality: textList(value.quality, LIMITS.quality),
    readOnly,
    workload: oneOf(value.workload, WORKLOADS, 'medium') as Workload,
    taskKind: oneOf(value.taskKind, TASK_KINDS, DEFAULT_TASK_KIND) as TaskKind,
    difficulty,
    effort,
    effortReason: textOf(value.effortWhy).slice(0, LIMITS.effortWhy),
    covers,
    steps,
    dependsOnLanes: lane ? dependencyNumbers(value.dependsOnLanes) : [],
  };
}

function parsePackage(
  value: unknown,
  index: number,
  requirementIds: ReadonlySet<string>,
  warnings: string[],
): { ok: true; value: PackageDraft } | { ok: false; error: string } {
  const base = parseTaskDraft(value, index, requirementIds, warnings, false);
  if ('error' in base) return { ok: false, error: base.error };
  const record = isRecord(value) ? value : {};
  const dependsOn = dependencyNumbers(record.dependsOn);
  const mergeCovers = textList(record.mergeCovers, LIMITS.covers).filter((id) => requirementIds.has(id));
  for (const dep of dependsOn) {
    if (dep > index) return { ok: false, error: `${base.title} 的 dependsOn 只能指向排在前面的包（收到 ${dep}）` };
  }

  const lanes: LaneDraft[] = [];
  if (Array.isArray(record.lanes)) {
    if (record.lanes.length === 1) {
      warnings.push(`${base.title} 只有 1 条 lane，已取消拆分`);
    } else if (record.lanes.length >= 2) {
      // 超过上限时只截断到前 LIMITS.lanes 条，而不是把全部车道直接丢光
      const slice = record.lanes.length > LIMITS.lanes ? record.lanes.slice(0, LIMITS.lanes) : record.lanes;
      if (record.lanes.length > LIMITS.lanes) {
        warnings.push(`${base.title} 的 lane 超过 ${LIMITS.lanes} 条，已截断保留前 ${LIMITS.lanes} 条`);
      }
      for (let laneIndex = 0; laneIndex < slice.length; laneIndex += 1) {
        const parsed = parseTaskDraft(slice[laneIndex], laneIndex, requirementIds, warnings, true, base.covers);
        if ('error' in parsed) {
          warnings.push(`${base.title} 的第 ${laneIndex + 1} 条 lane 解析失败：${parsed.error}`);
          continue;
        }
        lanes.push(parsed);
      }
    }
  }
  if (lanes.length < 2) {
    lanes.length = 0;
    base.steps = stripPhantomLaneSteps(base.steps);
  }

  return {
    ok: true,
    value: { ...base, dependsOn, mergeCovers, lanes },
  };
}

function parseRequirements(value: unknown, warnings: string[]): Requirement[] {
  if (!Array.isArray(value)) return [];
  const result: Requirement[] = [];
  const ids = new Set<string>();
  const seenTexts = new Set<string>();
  for (const item of value) {
    if (!isRecord(item)) continue;
    const text = textOf(item.text);
    if (!text) continue;
    const norm = text.replace(/\s+/g, '');
    if (seenTexts.has(norm)) continue;
    seenTexts.add(norm);
    let id = textOf(item.id).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 20);
    if (!id || ids.has(id)) id = `R${result.length + 1}`;
    while (ids.has(id)) id = `R${result.length + 1 + ids.size}`;
    ids.add(id);
    result.push({ id, text, source: 'user' });
    if (result.length >= LIMITS.requirements) {
      warnings.push(`requirements 超过 ${LIMITS.requirements} 条，已截断`);
      break;
    }
  }
  return result;
}

function parseQuestions(value: unknown): ClarificationQuestion[] {
  if (!Array.isArray(value)) return [];
  const result: ClarificationQuestion[] = [];
  const ids = new Set<string>();
  for (const item of value) {
    if (!isRecord(item)) continue;
    const id = textOf(item.id).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
    const question = textOf(item.question).slice(0, LIMITS.questionText);
    if (!id || !question || ids.has(id)) continue;
    const options = textList(item.options, LIMITS.questionOptions);
    const fallback = textOf(item.default) || options[0] || '按你的建议做';
    ids.add(id);
    result.push({ id, question, options, default: fallback });
    if (result.length >= LIMITS.questions) break;
  }
  return result;
}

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

  const warnings: string[] = [];
  const requirements = parseRequirements(raw.requirements, warnings);
  const requirementIds = new Set(requirements.map((item) => item.id));

  const list = Array.isArray(raw.packages) ? raw.packages : [];
  if (list.length < 1 || list.length > LIMITS.packages) {
    return {
      ok: false,
      error: `package 数量必须在 1-${LIMITS.packages} 之间（收到 ${list.length}）`,
      detail: [],
    };
  }

  const packages: PackageDraft[] = [];
  const detail: string[] = [];
  for (let index = 0; index < list.length; index += 1) {
    const parsed = parsePackage(list[index], index, requirementIds, warnings);
    if (parsed.ok) packages.push(parsed.value);
    else detail.push(parsed.error);
  }
  if (detail.length > 0) return { ok: false, error: detail[0] ?? 'package 解析失败', detail };

  const seen = new Set<string>();
  for (const pkg of packages) {
    const key = pkg.deliverable.trim();
    if (seen.has(key)) return { ok: false, error: `包产物重复：${key}`, detail: [] };
    seen.add(key);
  }

  const covered = new Set<string>();
  for (const pkg of packages) for (const id of pkg.covers) covered.add(id);
  const missingRequirements = requirements.filter((item) => !covered.has(item.id)).map((item) => item.id);

  return {
    ok: true,
    value: {
      intent: textOf(raw.intent).slice(0, LIMITS.intent) || '完成用户任务',
      requirements,
      packages,
      assumptions: textList(raw.assumptions, LIMITS.assumptions),
      questions: parseQuestions(raw.questions),
      warnings,
      missingRequirements,
    },
  };
}

export interface PlanModelOutcome {
  ok: boolean;
  intent: string;
  requirements: Requirement[];
  packages: PackageDraft[];
  assumptions: string[];
  questions: ClarificationQuestion[];
  warnings: string[];
  missingRequirements: string[];
  usage?: ModelCallResult['usage'];
  error?: string;
}

function emptyUsage(): NonNullable<ModelCallResult['usage']> {
  return { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, estimatedTokens: 0 };
}

function addUsage(
  target: NonNullable<ModelCallResult['usage']>,
  source: ModelCallResult['usage'] | undefined,
): void {
  if (!source) return;
  target.requests += source.requests ?? 0;
  target.inputTokens += source.inputTokens ?? 0;
  target.outputTokens += source.outputTokens ?? 0;
  target.cacheReadTokens += source.cacheReadTokens ?? 0;
  target.cacheWriteTokens += source.cacheWriteTokens ?? 0;
  target.estimatedTokens += source.estimatedTokens ?? 0;
}

function toOutcome(parsed: PlanPayload, usage: NonNullable<ModelCallResult['usage']>): PlanModelOutcome {
  return {
    ok: true,
    intent: parsed.intent,
    requirements: parsed.requirements,
    packages: parsed.packages,
    assumptions: parsed.assumptions,
    questions: parsed.questions,
    warnings: parsed.warnings,
    missingRequirements: parsed.missingRequirements,
    usage,
  };
}

export async function planWithModel(task: string, call: ModelCall): Promise<PlanModelOutcome> {
  const usage = emptyUsage();
  const first = await call(plannerPrompt(task), 'plan');
  addUsage(usage, first.usage);
  if (!first.ok) {
    return {
      ok: false,
      intent: '',
      requirements: [],
      packages: [],
      assumptions: [],
      questions: [],
      warnings: [],
      missingRequirements: [],
      usage,
      error: first.error ?? '模型不可用',
    };
  }
  const parsed = parsePlanPayload(first.text);
  if (!parsed.ok) {
    const retry = await call(plannerPrompt(task, parsed.error), 'plan');
    addUsage(usage, retry.usage);
    if (!retry.ok) {
      return {
        ok: false,
        intent: '',
        requirements: [],
        packages: [],
        assumptions: [],
        questions: [],
        warnings: [],
        missingRequirements: [],
        usage,
        error: retry.error ?? parsed.error,
      };
    }
    const second = parsePlanPayload(retry.text);
    if (!second.ok) {
      return {
        ok: false,
        intent: '',
        requirements: [],
        packages: [],
        assumptions: [],
        questions: [],
        warnings: [],
        missingRequirements: [],
        usage,
        error: second.error,
      };
    }
    return toOutcome(second.value, usage);
  }

  return toOutcome(parsed.value, usage);
}
