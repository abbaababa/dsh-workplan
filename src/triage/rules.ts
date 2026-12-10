// 零成本难易规则（9.1.0 第五次全量重写）。
//
// 这一层只回答两个极端：**明显不用插件管**、**明显是正经活**。
// 中间地带一律返回 null —— null 不是失败，而是"规则不敢猜"，
// 把唯一一次模型判定机会（花钱的一次）留给上层。
//
// 四条纪律（与上一版逐字一致，只换了内部组织方式）：
//   1. 可解释：每个非 null 结论都配一句人能看懂的理由，界面据此说明"为什么这么做"；
//   2. 长度只是弱信号：没有任何干活迹象时，长聊天绝不能因为"长"被推成复杂；
//   3. 问号 ≠ 简单：先排除动作词/产物/路径/编号步骤，剩下的纯提问才降级为简单
//      （否则"能帮我补齐全部测试吗？"这类真活会被误杀）；
//   4. 零成本：不读文件、不联网、不调用模型，纯字符串判断。
//
// 第五次的组织方式：一张词表 → 一次"数事实" → 一张打分表 → 一条判定流水线。
//   ── 词表 SIGNALS：正则全部集中在这里，改信号只改一处；
//   ── 事实 measure：一段文本只扫一次，把全部计数与布尔事实一次取齐；
//   ── 打分 SCORING：命中即加分的表，表内顺序不影响总分；
//   ── 判定 decideTriage：按"先排除、再分长度、最后看结构"的顺序走。
// 结论集合、阈值、理由文字与上一版完全相同，任何一项都没动。

import type { TriageResult } from '../core/types.js'

/* ── 一、词表：所有正则的唯一定义处 ────────────────────────────────── */

/** 干活动作：出现即说明用户要"做东西"，不是聊天 */
const WORK_VERB =
  /(实现|修复|重构|开发|部署|编写|撰写|改写|修改|润色|校对|补全|补齐|完善|写一份|写一篇|写个|做一个|做一份|制作|生成|输出|导出|整理|汇总|梳理|提炼|分析|研究|评估|对比|诊断|审查|复盘|排查|优化|迁移|测试|设计|规划|拆解|搭建|统计|计算|核对|调研|收集|采集|绘制|画一?张|翻译|总结|落地|接入|联调|压测|打包)/

/** 交付物名词：出现即说明用户心里有"要交什么" */
const WORK_NOUN =
  /(报告|周报|日报|月报|纪要|文档|表格|清单|脚本|代码|方案|计划书|计划|ppt|幻灯片|readme|说明书|接口|页面|图表|总结|大纲|简历|测试用例|单元测试|网页|网站|html|数据表|数据集|看板|仪表盘)/i

/** 文件路径/扩展名/网址：具体到"东西在哪"，几乎不可能是寒暄 */
const PATH_OR_URL =
  /(\/Users\/|\/home\/|[A-Za-z]:\\|\.(ts|tsx|js|mjs|cjs|json|md|csv|xlsx|xls|docx|pdf|yaml|yml|py|html|xml|sql|sh|png|jpg|jpeg|svg|txt)\b|https?:\/\/)/i

/** 编号/项目符号行：用户自己已经把步骤列出来了 */
const BULLET_LINE = /^\s*(?:\d+[.、)）]|[-*•])\s+\S/

/** 多步语气 */
const SEQUENCE = /(首先|第一步|第二步|第三|步骤\s*\d|先.{0,12}再|然后|接着|最后|之后)/

/** 并列语气：一件事不够，要同时做几件 */
const PARALLEL_TONE = /(并且|同时|另外|还要|以及|分别|顺便|顺便再)/

/** 硬性要求：出现两个以上基本就是有验收口径的正式任务 */
const HARD_REQUIREMENT = /(必须|要求|验收|不允许|严禁|逐条|每一条|每一个|全部|不超过|至少|务必)/g

/** 纯寒暄/应答：不构成任务，零成本直接判简单 */
const GREETING = /^(你好|您好|hi|hello|hey|谢谢|多谢|早|晚安|在吗|ok|好的|收到|嗯+|哦+)[\s!！。.~，,?？]*$/i
const CHITCHAT = /(^哈哈|笑死|好无聊|随便聊聊|讲个笑话|今天天气)/
const ACK_ONLY = /^(?:好|行|可以|没问题|对的|是的|不是|不要|不用|不需要|继续|停|取消|暂停)[\s!！。.~，,]*$/i

/** 一句话问句的两种收尾：问号，或"吗/呢"后带可选句末标点 */
const TRAILING_QUESTION = /[？?]\s*$/
const TRAILING_PARTICLE = /(吗|呢)\s*[。.!！]?\s*$/

/** 讨论闸门词表（见文件末尾"讨论/提问 vs 任务"） */
const CONFIRM_ONLY =
  /^(?:已开启|已重载|已重启|已启用|同意|好的|可以|行|没问题|继续|收到|明白|谢谢|多谢)(?:[\s+＋]*[A-Za-z0-9一二三四五六七八九十]*)?[\s!！。.]*$/
const QUESTION_OPEN =
  /^(?:为什么|怎么|如何|是否|能否|会不会|可不可以|请问|你觉得|你认为|是不是|有没有|多少|哪些|哪个|什么|什么时候|谁)/
const QUESTION_TAIL = /[？?]\s*$|(?:吗|呢)\s*[。！!]?\s*$/
const ASK_HOW = /^(?:为什么|怎么|如何|是否|能否|会不会|可不可以|请问|你觉得|你认为|是不是|有没有)/
const STRONG_REQUEST = /(帮我|请|麻烦|给我|替我|需要你|开始|执行|跑一下|做一下|写一下|生成|创建|新建|整理|修改|修复|重写|导出|保存|输出|制作)/
const LEADING_ACTION = /^(?:分析|检查|排查|定位|测试|删除|移动|复制|合并|拆分|汇总|总结|对比|评估|翻译|画|安装|部署|实现|开发|搭建)/
const QUESTION_TAIL_EN = /\?\s*$/
const ASK_HOW_EN = /^(?:how|why|what|which|where|when|who|is|are|was|were|do|does|did|can|could|should|would|will|may)\b/i
const REQUEST_EN =
  /\b(?:can you|could you|would you|please|help me|fix|write|create|generate|build|run|update|refactor|implement|deploy|install|test|add|remove|delete|move|copy|export|save|summari[sz]e|translate|analy[sz]e|check|review)\b/i
const ASKS_ME_EN = /\b(?:can you|could you|would you|please|help me)\b/i

/* ── 二、归一化与计数 ──────────────────────────────────────────────── */

/** 归一顺序固定：先统一换行，再压行内空白，再压空行，最后去首尾空白 */
const NORMALIZE_STEPS: readonly (readonly [RegExp, string])[] = [
  [/\r\n/g, '\n'],
  [/\r/g, '\n'],
  [/[ \t]+/g, ' '],
  [/\n{3,}/g, '\n\n'],
]

/** 统一换行与空白：规则匹配前必须先归一，否则 CRLF 会让行首编号匹配失败 */
export function normalizeTaskText(text: string): string {
  let output = String(text ?? '')
  for (const [pattern, replacement] of NORMALIZE_STEPS) output = output.replace(pattern, replacement)
  return output.trim()
}

/** 重新构造带 g 的正则：正则字面量的 lastIndex 不会跨调用污染计数 */
function countMatches(text: string, pattern: RegExp): number {
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`
  return [...text.matchAll(new RegExp(pattern.source, flags))].length
}

/** 一段文本的"结构事实"：只数一次，后面所有判断复用 */
interface TextFacts {
  verbs: number
  deliverables: number
  hasPath: boolean
  bullets: number
  multiStep: boolean
  parallel: boolean
  requirements: number
  length: number
}

function measure(text: string): TextFacts {
  let bullets = 0
  for (const line of text.split('\n')) if (BULLET_LINE.test(line)) bullets += 1
  return {
    verbs: countMatches(text, WORK_VERB),
    deliverables: countMatches(text, WORK_NOUN),
    hasPath: PATH_OR_URL.test(text),
    bullets,
    multiStep: SEQUENCE.test(text),
    parallel: PARALLEL_TONE.test(text),
    requirements: countMatches(text, HARD_REQUIREMENT),
    length: text.length,
  }
}

/**
 * 有没有"干活信号"：动作词 / 产物名词 / 路径网址 / 两条以上编号步骤 / 多步语气。
 * 只看有没有，不判断难度——难度由 ruleTriage 的形状打分负责。
 */
function signalsWork(facts: TextFacts): boolean {
  return facts.verbs > 0 || facts.deliverables > 0 || facts.hasPath || facts.bullets >= 2 || facts.multiStep
}

export function hasWorkSignal(rawText: string): boolean {
  const text = normalizeTaskText(rawText)
  if (!text) return false
  return signalsWork(measure(text))
}

/**
 * 纯提问句：以问号或"吗/呢"收尾，并且**没有任何干活信号**。
 * 用途：不要把"今天几号？"这种一句话问题派给子代理去执行。
 */
export function isQuestionOnly(rawText: string): boolean {
  const text = normalizeTaskText(rawText)
  if (!text) return false
  if (!TRAILING_QUESTION.test(text) && !TRAILING_PARTICLE.test(text)) return false
  return !signalsWork(measure(text))
}

/* ── 三、形状打分 ──────────────────────────────────────────────────── */

/**
 * 打分表：命中即加分，顺序与组合不影响结论。
 * 只用来区分"明显复杂"，不是精确刻度；任何一项分值变化都不改变"中间地带返回 null"的纪律。
 */
interface ShapeRule {
  readonly name: string
  readonly points: number
  readonly hit: (facts: TextFacts) => boolean
}

const SHAPE_RULES: readonly ShapeRule[] = [
  { name: '编号步骤≥2', points: 2, hit: (facts) => facts.bullets >= 2 },
  { name: '单条编号', points: 1, hit: (facts) => facts.bullets === 1 },
  { name: '有交付物', points: 1, hit: (facts) => facts.deliverables > 0 },
  { name: '有路径/网址', points: 1, hit: (facts) => facts.hasPath },
  { name: '多步语气', points: 1, hit: (facts) => facts.multiStep },
  { name: '并列语气', points: 1, hit: (facts) => facts.parallel },
  { name: '硬要求≥2', points: 1, hit: (facts) => facts.requirements >= 2 },
  { name: '动作词≥2', points: 1, hit: (facts) => facts.verbs >= 2 },
  { name: '长文本', points: 1, hit: (facts) => facts.length >= 140 },
]

function scoreShape(facts: TextFacts): number {
  return SHAPE_RULES.reduce((total, rule) => (rule.hit(facts) ? total + rule.points : total), 0)
}

/** "有很硬的干活底子"：动作/产物/路径/编号步骤任一成立（多步语气不算底子） */
function strongEvidence(facts: TextFacts): boolean {
  return facts.verbs > 0 || facts.deliverables > 0 || facts.hasPath || facts.bullets >= 2
}

/** 结构足够清楚才敢不花模型钱直接定"复杂"；否则交回模型（null 路径） */
function clearlyComplex(facts: TextFacts, score: number): boolean {
  if (!strongEvidence(facts)) return false
  if (score >= 2) return true
  if (facts.bullets >= 2) return true
  if (facts.requirements >= 2 && facts.length >= 100) return true
  return facts.verbs >= 2 && facts.deliverables > 0
}

function verdict(kind: 'simple' | 'complex', confidence: number, reason: string): TriageResult {
  return { kind, confidence, reason, source: 'rule' }
}

/**
 * 规则判定：simple / complex / null（拿不准）。
 * 任何返回值都带 source:'rule' 与一句人话理由，方便界面解释"为什么这么做"。
 */
export function ruleTriage(rawText: string): TriageResult | null {
  const text = normalizeTaskText(rawText)

  // ① 一眼就不需要插件：空、寒暄、应答、闲聊、纯提问
  if (!text) return verdict('simple', 0.99, '空消息：没有可执行内容')
  if (GREETING.test(text)) return verdict('simple', 0.97, '问候/寒暄，不是任务')
  if (ACK_ONLY.test(text)) return verdict('simple', 0.96, '应答词，不是任务')
  if (CHITCHAT.test(text) && !hasWorkSignal(text)) return verdict('simple', 0.9, '闲聊，没有动作要求')
  if (isQuestionOnly(text) && text.length < 120) {
    return verdict('simple', 0.85, '纯提问句：没有动作、产物或文件路径')
  }

  // ② 没有任何干活信号：短句判简单；长句交给模型（长度本身不足以判复杂）
  if (!hasWorkSignal(text)) {
    if (text.length <= 60) return verdict('simple', 0.8, '短句且无动作要求')
    return null
  }

  // ③ 有活儿：结构足够清楚才敢直接判复杂，否则原样交回给模型
  const facts = measure(text)
  const score = scoreShape(facts)
  if (!clearlyComplex(facts, score)) return null
  return verdict(
    'complex',
    Math.min(0.95, 0.6 + score * 0.05),
    `动作/产物信号明确，结构分 ${score}（步骤 ${facts.bullets}、产物 ${facts.deliverables}、硬要求 ${facts.requirements}）`,
  )
}

/* ── 四、讨论/提问 vs 任务 ──────────────────────────────────────────── */
//
// 真机缺陷：用户问"期望值部件具体实现逻辑是什么？""五个部件如何协作？"这类
// 讨论插件本身的问题，被误判成任务，弹确认卡片甚至自动建计划。
// 这里用零成本规则挡在会诊之前：**纯提问、且没有明确"要你做东西"的请求**，一律不建计划。
// 不误杀真任务：出现"帮我/请/给我/开始/执行"或句首动作词，仍然照常走会诊。

/** 确认语（已开启/同意/好的…）：既用于讨论闸门，也用于"待确认计划"的短回答 */
export function isConfirmationText(rawText: string): boolean {
  return CONFIRM_ONLY.test(normalizeTaskText(rawText))
}

/** 四种"像在提问"的收尾/开头；任一成立即先按问句看待 */
function looksLikeQuestion(text: string): boolean {
  return QUESTION_OPEN.test(text) || QUESTION_TAIL.test(text) || QUESTION_TAIL_EN.test(text) || ASK_HOW_EN.test(text)
}

/** "先问清怎么做"的语气：以为什么/怎么/如何开头（中英文都算） */
function asksHowToDo(text: string): boolean {
  return ASK_HOW.test(text) || ASK_HOW_EN.test(text)
}

/** "直接点名让助手做"的请求语气（中英文都算） */
function asksAssistant(text: string): boolean {
  return /(帮我|请|麻烦|给我|替我|需要你)/.test(text) || ASKS_ME_EN.test(text)
}

/** 明确的执行请求：出现即说明不只是讨论 */
function hasExecutionRequest(text: string): boolean {
  return STRONG_REQUEST.test(text) || LEADING_ACTION.test(text) || REQUEST_EN.test(text)
}

/**
 * 是不是"只是在讨论/提问/确认"，不是要插件执行任务。
 * 判定顺序：确认语 → 非问句 → 问句里有没有明确请求 → 以"为什么/怎么/如何"开头且没"帮我" → 视为讨论。
 */
export function isDiscussionOnly(rawText: string): boolean {
  const text = normalizeTaskText(rawText)
  if (!text) return true
  if (CONFIRM_ONLY.test(text)) return true
  if (text.length > 800) return false
  if (!looksLikeQuestion(text)) return false
  if (asksHowToDo(text) && !asksAssistant(text)) return true
  return !hasExecutionRequest(text)
}