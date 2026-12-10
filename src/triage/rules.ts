// 零成本难易规则（9.1.0 第六次全量重写）。
//
// 这一层只回答两个极端：**明显不用插件管**、**明显是正经活**。
// 中间地带一律返回 null —— null 不是失败，而是"规则不敢猜"，
// 把唯一一次模型判定机会（花钱的一次）留给上层。
//
// 四条纪律（行为与第五次完全一致，只换了内部组织方式）：
//   1. 可解释：每个非 null 结论都配一句人能看懂的理由，界面据此说明"为什么这么做"；
//   2. 长度只是弱信号：没有任何干活迹象时，长聊天绝不能因为"长"被推成复杂；
//   3. 问号 ≠ 简单：先排除动作词/产物/路径/编号步骤，剩下的纯提问才降级为简单
//      （否则"能帮我补齐全部测试吗？"这类真活会被误杀）；
//   4. 零成本：不读文件、不联网、不调用模型，纯字符串判断。
//
// 第六次的组织方式（全部是重排，不是改口径）：
//   ── 一张 REGEX 词表：所有正则集中唯一一处，改信号只改一处；
//   ── 一次扫描 scan：一段文本只扫一遍，把计数与布尔事实一次取齐；
//   ── 一张 SCORING 打分表：命中即加分，表内顺序不影响总分；
//   ── 一条判定链：空/寒暄 → 规则表 → 有无干活信号 → 结构是否清楚。
// 结论集合、阈值、置信度数字与理由文字逐字保持，任何一项都没动。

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

/** 硬性要求：出现两个以上基本就是有验收口径的正式任务（计数用，故带 g） */
const HARD_REQUIREMENT = /(必须|要求|验收|不允许|严禁|逐条|每一条|每一个|全部|不超过|至少|务必)/g

/** 纯寒暄/应答/闲聊：不构成任务，零成本直接判简单 */
const GREETING = /^(你好|您好|hi|hello|hey|谢谢|多谢|早|晚安|在吗|ok|好的|收到|嗯+|哦+)[\s!！。.~，,?？]*$/i
const CHITCHAT = /(^哈哈|笑死|好无聊|随便聊聊|讲个笑话|今天天气)/
const ACK_ONLY = /^(?:好|行|可以|没问题|对的|是的|不是|不要|不用|不需要|继续|停|取消|暂停)[\s!！。.~，,]*$/i

/** 一句话问句的两种收尾：问号，或"吗/呢"后带可选句末标点 */
const TRAILING_QUESTION = /[？?]\s*$/
const TRAILING_PARTICLE = /(吗|呢)\s*[。.!！]?\s*$/

/** 讨论闸门：确认语 / 问句开头 / 问句收尾 / "怎么做" / "请你做" */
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

/** 句首就点名让助手动手的动词（与 STRONG_REQUEST 是两套口径，不能合并） */
const ADDRESS_ME = /(帮我|请|麻烦|给我|替我|需要你)/

/* ── 二、归一化与一次扫描 ──────────────────────────────────────────── */

/** 归一顺序固定：先统一换行，再压行内空白，再压空行，最后由 trim 去首尾空白 */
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

/** 重建带 g 的正则再数：正则字面量的 lastIndex 不会跨调用污染计数 */
function countOf(text: string, pattern: RegExp): number {
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`
  let total = 0
  for (const _match of text.matchAll(new RegExp(pattern.source, flags))) total += 1
  return total
}

/** 一段文本的"结构事实"：只扫一遍，后面所有判断复用同一份结果 */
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

function scan(text: string): TextFacts {
  let bullets = 0
  for (const line of text.split('\n')) if (BULLET_LINE.test(line)) bullets += 1
  return {
    verbs: countOf(text, WORK_VERB),
    deliverables: countOf(text, WORK_NOUN),
    hasPath: PATH_OR_URL.test(text),
    bullets,
    multiStep: SEQUENCE.test(text),
    parallel: PARALLEL_TONE.test(text),
    requirements: countOf(text, HARD_REQUIREMENT),
    length: text.length,
  }
}

/**
 * 有没有"干活信号"：动作词 / 产物名词 / 路径网址 / 两条以上编号步骤 / 多步语气。
 * 只看有没有，不判断难度——难度由打分表负责。
 */
function showsWork(facts: TextFacts): boolean {
  return facts.verbs > 0 || facts.deliverables > 0 || facts.hasPath || facts.bullets >= 2 || facts.multiStep
}

export function hasWorkSignal(rawText: string): boolean {
  const text = normalizeTaskText(rawText)
  if (!text) return false
  return showsWork(scan(text))
}

/**
 * 纯提问句：以问号或"吗/呢"收尾，并且**没有任何干活信号**。
 * 用途：不要把"今天几号？"这种一句话问题派给子代理去执行。
 */
export function isQuestionOnly(rawText: string): boolean {
  const text = normalizeTaskText(rawText)
  if (!text) return false
  if (!TRAILING_QUESTION.test(text) && !TRAILING_PARTICLE.test(text)) return false
  return !showsWork(scan(text))
}

/* ── 三、形状打分 ──────────────────────────────────────────────────── */

/**
 * 打分表：命中即加分，表内顺序与组合不影响结论。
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
  let total = 0
  for (const rule of SHAPE_RULES) if (rule.hit(facts)) total += rule.points
  return total
}

/** "有很硬的干活底子"：动作/产物/路径/编号步骤任一成立（多步语气不算底子） */
function hasHardBase(facts: TextFacts): boolean {
  return facts.verbs > 0 || facts.deliverables > 0 || facts.hasPath || facts.bullets >= 2
}

/** 结构足够清楚才敢不花模型钱直接定"复杂"；否则交回模型（null 路径） */
function clearlyComplex(facts: TextFacts, score: number): boolean {
  if (!hasHardBase(facts)) return false
  if (score >= 2) return true
  if (facts.bullets >= 2) return true
  if (facts.requirements >= 2 && facts.length >= 100) return true
  return facts.verbs >= 2 && facts.deliverables > 0
}

function verdict(kind: 'simple' | 'complex', confidence: number, reason: string): TriageResult {
  return { kind, confidence, reason, source: 'rule' }
}

/* ── 四、一眼就不需要插件的规则表 ──────────────────────────────────── */

/** 每条规则只需"命中即定简单"；顺序即优先级（先命中先算） */
interface TrivialRule {
  readonly confidence: number
  readonly reason: string
  readonly hit: (text: string, work: boolean) => boolean
}

const TRIVIAL_RULES: readonly TrivialRule[] = [
  { confidence: 0.97, reason: '问候/寒暄，不是任务', hit: (text) => GREETING.test(text) },
  { confidence: 0.96, reason: '应答词，不是任务', hit: (text) => ACK_ONLY.test(text) },
  {
    confidence: 0.9,
    reason: '闲聊，没有动作要求',
    hit: (text, work) => CHITCHAT.test(text) && !work,
  },
  {
    confidence: 0.85,
    reason: '纯提问句：没有动作、产物或文件路径',
    hit: (text) => text.length < 120 && isQuestionOnly(text),
  },
]

/**
 * 规则判定：simple / complex / null（拿不准）。
 * 任何返回值都带 source:'rule' 与一句人话理由，方便界面解释"为什么这么做"。
 */
export function ruleTriage(rawText: string): TriageResult | null {
  const text = normalizeTaskText(rawText)

  // ① 一眼就不需要插件：空、寒暄、应答、闲聊、纯提问
  if (!text) return verdict('simple', 0.99, '空消息：没有可执行内容')
  const work = hasWorkSignal(text)
  for (const rule of TRIVIAL_RULES) {
    if (rule.hit(text, work)) return verdict('simple', rule.confidence, rule.reason)
  }

  // ② 没有任何干活信号：短句判简单；长句交给模型（长度本身不足以判复杂）
  if (!work) {
    if (text.length <= 60) return verdict('simple', 0.8, '短句且无动作要求')
    return null
  }

  // ③ 有活儿：结构足够清楚才敢直接判复杂，否则原样交回给模型
  const facts = scan(text)
  const score = scoreShape(facts)
  if (!clearlyComplex(facts, score)) return null
  return verdict(
    'complex',
    Math.min(0.95, 0.6 + score * 0.05),
    `动作/产物信号明确，结构分 ${score}（步骤 ${facts.bullets}、产物 ${facts.deliverables}、硬要求 ${facts.requirements}）`,
  )
}

/* ── 五、讨论/提问 vs 任务 ──────────────────────────────────────────── */
//
// 真机缺陷：用户问"期望值部件具体实现逻辑是什么？""五个部件如何协作？"这类
// 讨论插件本身的问题，被误判成任务，弹确认卡片甚至自动建计划。
// 这里用零成本规则挡在会诊之前：**纯提问、且没有明确"要你做东西"的请求**，一律不建计划。
// 不误杀真任务：出现"帮我/请/给我/开始/执行"或句首动作词，仍然照常走会诊。

/** 四种"像在提问"的收尾/开头；任一成立即先按问句看待 */
const QUESTION_MARKS: readonly RegExp[] = [QUESTION_OPEN, QUESTION_TAIL, QUESTION_TAIL_EN, ASK_HOW_EN]
/** "先问清怎么做"的语气：以为什么/怎么/如何开头（中英文都算） */
const HOW_TO_ASK: readonly RegExp[] = [ASK_HOW, ASK_HOW_EN]
/** "直接点名让助手做"的请求语气（中英文都算） */
const ADDRESS_ASSISTANT: readonly RegExp[] = [ADDRESS_ME, ASKS_ME_EN]
/** 明确的执行请求：出现即说明不只是讨论 */
const EXECUTION_REQUESTS: readonly RegExp[] = [STRONG_REQUEST, LEADING_ACTION, REQUEST_EN]

/** 确认语（已开启/同意/好的…）：既用于讨论闸门，也用于"待确认计划"的短回答 */
export function isConfirmationText(rawText: string): boolean {
  return CONFIRM_ONLY.test(normalizeTaskText(rawText))
}

function anyMatch(patterns: readonly RegExp[], text: string): boolean {
  for (const pattern of patterns) if (pattern.test(text)) return true
  return false
}

/** 是不是"只是在讨论/提问/确认"，不是要插件执行任务 */
export function isDiscussionOnly(rawText: string): boolean {
  const text = normalizeTaskText(rawText)
  if (!text) return true
  if (CONFIRM_ONLY.test(text)) return true
  if (text.length > 800) return false
  if (!anyMatch(QUESTION_MARKS, text)) return false
  // 以"为什么/怎么/如何"开头又没点名让助手做：这是问原理，不是派活
  if (anyMatch(HOW_TO_ASK, text) && !anyMatch(ADDRESS_ASSISTANT, text)) return true
  return !anyMatch(EXECUTION_REQUESTS, text)
}
