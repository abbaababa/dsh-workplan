// 歧义评估（9.1.0 第六次全量重写）。
//
// 分工（非常关键）：
//   这个文件只做**确定性判断**：用户有没有明确要求"不清楚先问"、任务里有哪些可记录的口径缺口。
//   "到底问哪几个问题"由会话模型读完任务后生成（见 plan/ask.ts）；
//   这里保留一组中性的**兜底问题**，每个都带 2-4 个可点选选项、推荐项与 multiSelect，
//   只在模型不可用或模型没给出合格问题时使用，并在返回值里如实标注。
//
// 硬闸门（契约 1.2）：用户写了"不清楚先问、确认后再开始"，就必须问；
// 模型只能补充问题，不能把"要问"改成"不用问"。反过来，"不用问，直接做"不算要求提问——
// 除非同一句里又出现明确的"先问我"，此时以"先问"为准（宁可多问一次，不可跑偏）。
//
// 第六次的组织方式：判断被拆成三条互不相干的流水线，与第五次一一对应：
//   ① 提问闸门：剔除"不用问" → 按句读切句 → 排除描述句 → 逐句跑提问指令探测器；
//   ② 备注表：事实只读一次，NOTE_RULES 的"条件 + 固定文案"按既定顺序过滤；
//   ③ 兜底题库：常量只读，每次返回深拷贝。
// 探测器正则与文字理由逐字保持，结论与第五次完全一致。

import type { AskQuestion } from './ask.js'

export interface AmbiguityAssessment {
  /** 只有这一项为 true 才会真的向用户提问 */
  needsConfirm: boolean
  reasons: string[]
  /** 兜底问题原文（供 plan.pendingQuestions 展示；带选项的完整对象见 askQuestions） */
  questions: string[]
  /** 兜底问题的完整形态：每个都带 2-4 个可点选选项 + recommended + multiSelect */
  askQuestions: AskQuestion[]
  /** 不够具体但不足以打断用户的观察，写进计划备注即可 */
  notes: string[]
}

/* ── 一、指令探测用的词表 ──────────────────────────────────────────── */

/** 把"不用问/别确认"这类直接执行指令抹掉，避免被当成"要问" */
const DIRECT_MASK = /(?:不用|无需|不必|不要|别)(?:再)?(?:问我|问|询问|确认)[^，,。；;！!\n]{0,12}/g

/** 明确的"直接做"授权（仍以 hasClarifyDirective 优先） */
const DIRECT_EXECUTE =
  /(不用问|无需确认|无需询问|不需要确认|直接做|直接执行|直接开始|别问|不必确认|不要问|不要确认|按你的(?:建议|判断|想法)直接|看着办|你自己决定)/

/** 规则描述 / 举例句：不是在给本次任务下指令 */
const RULE_DESCRIPTION = /(只有|不是|并非|无论|凡是)[\s\S]{0,120}(才|都|就)/
const NEGATED_UNIVERSAL = /(不是|并非)(?:任何|所有|每个|每)[^。；;\n]{0,20}(都|要|需要)/
const EXAMPLE_PREFIX = /^\s*(?:例如|比如|举例|示例|像这样的)/

/** 不是指令的句子：命中任一就整句跳过（举例子、讲规则、说"并非所有都") */
const NON_DIRECTIVE_LINES: readonly RegExp[] = [EXAMPLE_PREFIX, RULE_DESCRIPTION, NEGATED_UNIVERSAL]

/** 任务本身的信息信号：只用来决定"要不要写进备注"，不拦截用户 */
const DELIVERABLE = /(报告|文档|表格|清单|脚本|方案|ppt|幻灯片|readme|说明书|图表|文件|代码|页面|海报|图片|数据表)/i
const PATH = /(\/Users\/|\/home\/|\.(ts|tsx|js|mjs|json|md|csv|xlsx|docx|pdf|py|html|png|jpg)\b|https?:\/\/)/i
const VAGUE = /(这个|那个|一下|随便|看着办|大概|差不多|优化一下|弄一下|搞一下)/
const ACCEPTANCE = /(要求|验收|必须|不超过|至少|格式|字数|长度|口径|标准)/
const ANALYSIS = /(分析|预测|研究|评估|判断|推演|测算|走势|趋势|复盘)/
const DATA_SOURCE = /(数据|来源|口径|基于|依据|财报|行情|k线|K线|历史|样本|材料)/

/** 句读：这些字符都视为一句的边界（与第五次完全一致） */
const SENTENCE_BREAK = /[。；;！!\n]/

/* ── 二、兜底问题库（每个都必须能点选） ────────────────────────────── */

/** 兜底问题库：每个都有 2-4 个互斥、具体、可点选的选项（模型不可用时用） */
const FALLBACK_QUESTIONS: readonly AskQuestion[] = [
  {
    question: '这次最终要交付成什么形式？',
    header: '交付形式',
    options: ['Markdown 文件', '数据表格（csv/xlsx）', '网页或图表', '直接在对话里答复'],
    recommended: 0,
    multiSelect: false,
  },
  {
    question: '有哪些必须遵守的硬性要求或口径？',
    header: '硬性要求',
    options: ['字数 / 篇幅有硬要求', '格式或模板有硬要求', '数据来源与时间范围有硬要求', '没有特别要求，按你的判断来'],
    recommended: 3,
    multiSelect: true,
  },
  {
    question: '你希望以什么节奏交付？',
    header: '交付节奏',
    options: ['先用最小可行方案尽快给出', '做到完整细致再交付', '先给一版框架，再逐步细化'],
    recommended: 0,
    multiSelect: false,
  },
]

/** 每次返回新副本，避免调用方改到共享常量 */
export function fallbackQuestions(): AskQuestion[] {
  return FALLBACK_QUESTIONS.map((item) => ({ ...item, options: [...item.options] }))
}

/* ── 三、"先问我"的探测器 ──────────────────────────────────────────── */

/**
 * 单条"先问我"写法：任何一条命中，这句话就是在要求先提问。
 * 全部保留第五次的正则，顺序不影响结论（任一命中即为 true）。
 */
const ASK_FIRST_PATTERNS: readonly RegExp[] = [
  // 英文写法：ask me first / ask the user before ...
  /\bask\s+(?:me|the user)\b[^.\n]{0,40}\b(?:first|before)\b/i,
  // "请先问我""必须先询问我""向我确认"：第一人称宾语是关键
  /(?:先|首先|必须|务必|一定|需要|请)[^，,]{0,12}(?:向我|跟我|问我|询问我|问一下我|跟我确认)/,
  // "先询问用户/先问用户"
  /(?:先|首先)[^，,。]{0,10}(?:询问|问)(?:用户|对方|客户)/,
  // "先问清楚再开始/问明白再动手"
  /(?:先|提前)[^，,。]{0,10}(?:问|询问|确认)[^，,。]{0,12}(?:再|然后|才)(?:开始|动手|执行|做)/,
  // 短句直说："不清楚先问" / "拿不准先问"
  /(?:不清楚|不明白|拿不准|不确定)[^，,。]{0,10}(?:就)?先(?:问|询问|确认)/,
]

/** "有不清楚的地方"这类不确定表述 */
const UNCLEAR_FEEL = /(不清楚|不明白|不明确|不理解|有疑问|有歧义|不确定|不懂)/
/** "问我/向我确认/询问用户"这类动作 */
const ASK_ME_ACTION = /(问我|向我确认|向我询问|先问我|询问用户|问一下我)/
/** "询问用户……得到答复……才能开始"里的后半句 */
const ANSWER_THEN_START = /(?:答复|回答|确认)[^，,]{0,20}(?:才能|再|然后)(?:开始|动手|执行)/

/** 这一句是不是在要求"先问再开始" */
function lineRequestsAsking(line: string): boolean {
  if (ASK_FIRST_PATTERNS.some((pattern) => pattern.test(line))) return true
  // "有不清楚/不明白的地方，请先确认 / 请问我"
  if (UNCLEAR_FEEL.test(line) && ASK_ME_ACTION.test(line)) return true
  // "询问用户……得到答复……才能开始"
  if (ASK_ME_ACTION.test(line) && ANSWER_THEN_START.test(line)) return true
  return false
}

/** 整句是否属于"描述规则/举例"，不属于本次指令 */
function isDescriptiveLine(line: string): boolean {
  return NON_DIRECTIVE_LINES.some((pattern) => pattern.test(line))
}

/**
 * 用户明确要求"不清楚就先问、确认后再开始"。
 * 这是硬闸门：只要为 true，上层就必须提问（模型无权否决）。
 * 注意排除"描述规则/抱怨插件"的句子与"不用问"这类反向指令。
 */
export function hasClarifyDirective(text: string): boolean {
  const source = String(text ?? '')
  if (!source.trim()) return false
  // "不用问""无需确认"先抹掉，免得被当成"要问"；句读统一换成句号再切句
  const masked = source.replace(DIRECT_MASK, '。')
  for (const chunk of masked.split(SENTENCE_BREAK)) {
    const line = chunk.trim()
    if (!line) continue
    if (isDescriptiveLine(line)) continue
    if (lineRequestsAsking(line)) return true
  }
  return false
}

/**
 * 用户明确授权"不用问、直接做"。
 * 若同一段里又写了"先问我"（硬闸门），以"先问"为准 → 这里返回 false。
 */
export function directExecuteRequested(text: string): boolean {
  const source = String(text ?? '')
  if (!source.trim()) return false
  if (!DIRECT_EXECUTE.test(source)) return false
  return !hasClarifyDirective(source)
}

/* ── 四、备注规则表 ────────────────────────────────────────────────── */

/** 一次评估里要用到的事实：只读一次，规则表复用 */
interface TaskFacts {
  deliverable: boolean
  path: boolean
  vague: boolean
  acceptance: boolean
  analysis: boolean
  dataSource: boolean
  length: number
}

interface NoteRule {
  readonly when: (facts: TaskFacts) => boolean
  readonly text: (facts: TaskFacts) => string
}

const NOTE_RULES: readonly NoteRule[] = [
  {
    when: (facts) => !facts.deliverable && !facts.path,
    text: () => '任务没有说明最终交付形式，将按领域模板给出默认产物',
  },
  {
    when: (facts) => facts.vague && !facts.acceptance,
    text: () => '任务描述较笼统且没有验收标准，将按最小可行范围执行',
  },
  {
    when: (facts) => facts.analysis && !facts.dataSource,
    text: () => '分析/预测类任务未给数据来源与口径，执行时会显式标注假设',
  },
  {
    when: (facts) => !facts.acceptance && facts.deliverable,
    text: () => '任务没有写验收口径，将按"产物存在且内容完整"作为最低验收',
  },
  {
    when: (facts) => facts.length > 4_000,
    text: (facts) => `任务原文较长（${facts.length} 字），拆解会优先保留硬性要求与验收口径`,
  },
]

function readFacts(text: string): TaskFacts {
  return {
    deliverable: DELIVERABLE.test(text),
    path: PATH.test(text),
    vague: VAGUE.test(text),
    acceptance: ACCEPTANCE.test(text),
    analysis: ANALYSIS.test(text),
    dataSource: DATA_SOURCE.test(text),
    length: text.length,
  }
}

/* ── 五、评估 ──────────────────────────────────────────────────────── */

/** 任务为空时的固定结论：不建计划、不问、不问也不拦 */
function emptyAssessment(): AmbiguityAssessment {
  return { needsConfirm: false, reasons: [], questions: [], askQuestions: [], notes: ['任务为空，不建计划'] }
}

export function assessAmbiguity(task: string): AmbiguityAssessment {
  const text = String(task ?? '').trim()
  if (!text) return emptyAssessment()

  // ① 唯一会真正提问的情况：用户明确要求先问（硬闸门，不受"直接做"覆盖）
  const askQuestions = hasClarifyDirective(text) ? fallbackQuestions() : []
  const reasons =
    askQuestions.length > 0 ? ['任务里明确要求"不清楚先问、确认后再开始"（硬闸门：必须问，模型只能补充）'] : []

  // ② 以下只记录备注，不提问、不拦截（顺序由 NOTE_RULES 固定）
  const facts = readFacts(text)
  const notes = NOTE_RULES.filter((rule) => rule.when(facts)).map((rule) => rule.text(facts))

  return {
    needsConfirm: askQuestions.length > 0,
    reasons,
    questions: askQuestions.map((item) => item.question),
    askQuestions,
    notes,
  }
}

/**
 * 讨论插件自身（而不是要干活的活）的消息：不建计划、不执行。
 * 只认"提到插件 + 抱怨/讨论语气"两条同时成立；单纯的"帮我写插件说明"不算。
 */
const PLUGIN_MENTION =
  /(此插件|这个插件|该插件|插件本身|插件逻辑|插件的?(?:源)?代码|自动触发|重写此插件|workplan 插件|wp 插件)/i
const COMPLAINT_TONE = /(自说自话|逻辑混乱|乱问|不该问|老是|总是|怎么回?事|为什么|是不是|缺陷|毛病|问题|被你|搞得)/

export function isMetaAboutPlugin(task: string): boolean {
  const text = String(task ?? '')
  if (!PLUGIN_MENTION.test(text)) return false
  return COMPLAINT_TONE.test(text)
}
