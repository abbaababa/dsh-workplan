import { randomUUID } from 'node:crypto'
import { truncateStringIdempotent } from './budget.js'
import { compactEvidence } from './quality.js'

export const DEPARTMENTS = Object.freeze({
  engineering: { zh: '工程研发', en: 'Engineering' },
  research: { zh: '研究分析', en: 'Research' },
  quality: { zh: '质量验证', en: 'Quality assurance' },
  documentation: { zh: '文档写作', en: 'Documentation' },
  design: { zh: '设计', en: 'Design' },
  product: { zh: '产品', en: 'Product' },
  data: { zh: '数据', en: 'Data' },
  security: { zh: '安全', en: 'Security' },
  operations: { zh: '运维', en: 'Operations' },
  marketing: { zh: '营销', en: 'Marketing' },
  legal: { zh: '法务合规', en: 'Legal' },
  finance: { zh: '财务', en: 'Finance' },
})

export const EVIDENCE_MARKER_BEGIN = '<!-- WORKPLAN_EVIDENCE:START -->'
export const EVIDENCE_MARKER_END = '<!-- WORKPLAN_EVIDENCE:END -->'

const STOCK_CODE_PHRASE = /(?:股票|证券|基金|A股|港股|美股|深交所|上交所|北交所|创业板|科创板)\s*代码\s*[：:("“（]?\s*[A-Za-z0-9._-]{2,12}[)"”）]?/gi
const BARE_TICKER_CODE = /代码\s*[：:("“（]?\s*(?:\d{6}(?:\.[A-Za-z]{2})?|\d{5}(?:\.HK)?|[A-Z]{1,5}\.[A-Z]{1,4})[)"”）]?/gi
const GENERIC_ASSET_CODE = /股票代码|证券代码|基金代码/gi

const ACTION_VERB = /修改|重写|修复|实现|创建|排查|分析|研究|测试|验证|部署|写|生成|设计|审计|对比|预测|推演|评估|规划|梳理|汇总|统计|计算|整理|撰写|解释|制作|重构|优化|核对|核实|汇报|跟踪|追踪|build|fix|write|create|implement|debug|analy[sz]e|research|test|review|refactor/i
const DOMAIN_QUESTION = /(?:每个交易日|逐日|未来.*交易日).*(?:走势|涨跌|表现|预测)|具体走势如何|(?:股票|A股|港股|基金|财报|营收|净利润|估值|行情).*(?:如何|怎么|走势|多少|前景|原因)|通俗易懂地.*(?:解释|说明|讲)|如何.*(?:走势|规划|解决|实现|评估|重构|排查|设计)|为什么.*(?:报错|失败|崩溃|不生效|没触发|卡死)/i
const EMOTIONAL_WORD = /笨|蠢|白痴|垃圾|逻辑混乱|脑子.*混乱/i
const NEGATED_COMPLAINT = /(?:根本)?(?:没有|没|未|未能|无法|别|不要|不用|几次都没|一直没)\s*(?:能|把|去)?\s*(?:修改|重写|修复|修好|实现|触发|创建|排查|分析|研究|测试|验证|部署|写|生成|设计|审计|对比|解决|搞定)|修了几次都没修好/gi
const PAST_RULE_CLAUSE = /(?:用户说了|之前说了|刚才说了)[^！!。\n]*?(?:应该|必须)[^！!。\n]*/gi

const GREETING_ONLY = /^(?:hi|hello|hey|你好|您好|谢谢|感谢|thanks|thank you|在吗|测试一下|ok|好的|收到)[。！!？?,.， ]*$/i
const SHORT_COMPLAINT_ONLY = /^(?:根本没有修复|没有修复|根本没用|没用|不行|不对|还是不行|还是没好|错的)[。！!？?,.， ]*$/i
const CASUAL_CHAT_ONLY = /^(?:今天天气不错.*随便聊聊|随便聊聊|陪我聊聊|讲个笑话)[。！!？?,.， ]*$/i

const CLARIFY_BEFORE_START = /(?:有任何|存在|若有)?(?:不清楚|不确定|不明白|模糊|有疑问)(?:的地方)?[^。！!\n]{0,36}(?:必须|请|先|务必)?(?:先)?(?:询问|问我|向用户确认|问清楚|请示|提问)|先(?:询问(?:用户|我)|向用户确认|问我|问清楚)[^。！!\n]{0,24}(?:再开始|才能开始|后再开始|再执行|再动手)/i
const CLARIFICATION_ANSWERED = /用户确认答复\s*[：:]|用户补充说明\s*[：:]/i
const CLARIFICATION_CANCEL_TEXT = /^(?:取消|算了|不用了|放弃|cancel|stop)[。！!？? ]*$/i
const CLARIFICATION_CONTROL_TEXT = /^(?:重试|再试一次|再来一次|重新开始|重来|继续|续跑|接着做|接着跑|retry|resume|continue|again|go\s*on|好的|好|是|是的|嗯|行|可以|没问题|ok|okay|yes|yep|sure|取消|算了|不用了|放弃|cancel|stop)[。！!？?.，,、\s]*$/i

const READ_ONLY_RULE = /(?:不要|不得|禁止|不许|切勿|严禁|不)\s*(?:修改|改动|写入|创建|删除|变更)\s*(?:任何|现有|本地)?文件|只做只读|全程只读|仅只读|read[- ]only/i
const SOFTWARE_KEYWORDS = /插件|源代码|源码|代码|函数|模块|脚本|编译|单元测试|回归测试|重构代码|仓库|修复.*(?:bug|报错|异常|逻辑)|bug|plugin|refactor|typescript|javascript|python\s*script|node\s*--test|npm\s+(?:test|run)/i
const DELIVERABLE_KEYWORDS = /(?:生成|输出|制作|导出|编写).*(?:网页|html|文件|报告文件|表格文件|文档文件)|写成.*文件|保存为\s*\S+|(?:方便.*阅读|可视化|交互式|独立|完整)的?\s*(?:html|网页|markdown|md|csv|表格)\s*(?:报告|页面|文件|看板)?|\bhtml\s*报告\b/i
const SCHEDULE_FOLLOWUP_RULE = /每天.*(?:收盘|定时|自动).*(?:报告|汇报|推送)|每个交易日.*收盘后.*报告|定时任务|schedule_create/i

function clean(value, max = 500) {
  return String(value ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim().slice(0, max)
}

function stripAssetCodePhrases(text) {
  return String(text ?? '')
    .replace(STOCK_CODE_PHRASE, ' ')
    .replace(BARE_TICKER_CODE, ' ')
    .replace(GENERIC_ASSET_CODE, ' ')
}

export function isContinuationText(text) {
  return /^(?:继续|续跑|接着做|接着跑|retry|resume|continue|go on)[。！!？?. ]*$/i.test(clean(text, 80))
}

export function isAutomaticTaskEnvelope(text) {
  const task = clean(text, 8000)
  if (!task) return false
  return /<\/?goal_round(?:\s[^>]*)?>/i.test(task)
    || /^\s*<goal_round\b/i.test(task)
    || /^\s*Objective:\s*["“][\s\S]*Round:\s*\d+\/\d+/i.test(task)
    || /^\s*<system-reminder\b[\s\S]*<\/system-reminder>\s*$/i.test(task)
    || /^\s*\[model changed:[^\]]*\]\s*$/i.test(task)
    || /^\s*The user switched this session\b/i.test(task)
    || /^\s*<skill_content\b/i.test(task)
    || /^\s*【工作计划/i.test(task)
}

export function detectTaskDomain(text) {
  const raw = clean(text, 8000)
  const readOnly = READ_ONLY_RULE.test(raw)
  const stripped = stripAssetCodePhrases(raw)
  if (!readOnly && SOFTWARE_KEYWORDS.test(stripped)) {
    return { domain: 'engineering', readOnly: false }
  }
  if (!readOnly && DELIVERABLE_KEYWORDS.test(stripped)) {
    return { domain: 'deliverable', readOnly: false }
  }
  return { domain: 'research', readOnly }
}

export function needsClarificationFirst(text, options = {}) {
  const task = clean(text, 8000)
  if (!task) return false
  // 插件自己拼接的「用户确认答复：」前缀不得抵消闸门：只有调用方显式声明
  // ignoreAnsweredMarker 时才跳过该短路（用于判定「原始请求」是否要求先澄清）。
  if (options.ignoreAnsweredMarker !== true && CLARIFICATION_ANSWERED.test(task)) return false
  return CLARIFY_BEFORE_START.test(task)
}

export function isClarificationCancelText(text) {
  return CLARIFICATION_CANCEL_TEXT.test(clean(text, 4000))
}

// 「重试 / 继续 / 好的 / ok」这类回复不含任何澄清信息，不能被当成用户已答复。
export function isClarificationControlText(text) {
  return CLARIFICATION_CONTROL_TEXT.test(clean(text, 4000))
}

export function isSubstantiveClarificationAnswer(text) {
  const task = clean(text, 4000)
  if (!task) return false
  if (isClarificationControlText(task) || isContinuationText(task)) return false
  if (isAutomaticTaskEnvelope(task)) return false
  const meaningful = task.replace(/[\s\p{P}\p{S}]/gu, '')
  if (meaningful.length >= 4) return true
  return meaningful.length >= 2 && /[0-9A-Za-z]{2,}/.test(meaningful)
}

function hasSubstantiveIntent(text) {
  return ACTION_VERB.test(text) || DOMAIN_QUESTION.test(text)
}

export function isPureEmotionalFeedback(text) {
  const task = clean(text, 4000)
  if (!EMOTIONAL_WORD.test(task)) return false
  const stripped = task
    .replace(PAST_RULE_CLAUSE, ' ')
    .replace(NEGATED_COMPLAINT, ' ')
  return !hasSubstantiveIntent(stripped)
}

export function hasWorkIntent(text) {
  const task = clean(text, 8000)
  if (isAutomaticTaskEnvelope(task) || task.length < 8) return false
  if (GREETING_ONLY.test(task) || CASUAL_CHAT_ONLY.test(task)) return false
  return hasSubstantiveIntent(task)
}

export function shouldPlanTask(text) {
  const task = clean(text, 4000)
  if (isAutomaticTaskEnvelope(task) || task.length < 8) return false
  if (GREETING_ONLY.test(task) || SHORT_COMPLAINT_ONLY.test(task) || CASUAL_CHAT_ONLY.test(task)) return false
  if (isPureEmotionalFeedback(task)) return false
  return hasSubstantiveIntent(task)
}

export function classifyTask(value, requested = 'auto') {
  if (['simple', 'standard', 'complex'].includes(requested)) return requested
  const task = clean(value, 8000)
  if (/重写|重构|彻底|全面|全方位|根因|跨模块|多模块|架构|安全审计|复杂|每个交易日|逐日.*走势|三季报.*对比|通俗易懂地.*每一句|refactor|rewrite|root cause|architecture|security audit/i.test(task)) {
    return 'complex'
  }
  const simple = task.length <= 240 && /单文件|单个|一处|一行|简单|错别字|说明文档|使用说明|single file|one file|typo/i.test(task)
  return simple ? 'simple' : 'standard'
}

export function assignSubtaskEffort(kind, complexity = 'standard') {
  switch (kind) {
    case 'collect':
      return 'low'
    case 'execute':
      return complexity === 'complex' ? 'max' : complexity === 'simple' ? 'low' : 'high'
    case 'format':
      return 'high'
    case 'review':
      return 'high'
    case 'repair':
      return 'max'
    case 'recheck':
      return 'low'
    default:
      return complexity === 'simple' ? 'low' : 'high'
  }
}

function departmentFor(task, domain = 'engineering') {
  const stripped = stripAssetCodePhrases(task)
  if (domain === 'research') {
    if (/财报|估值|营收|净利润|股票|基金|行情/i.test(task)) return 'research'
    if (/数据|统计|口径|表格/i.test(task)) return 'data'
    return 'research'
  }
  if (domain === 'deliverable') {
    if (/设计|界面|网页|html|ui|样式/i.test(stripped)) return 'design'
    return 'documentation'
  }
  if (/文档|说明|readme|报告|document/i.test(stripped) && !/修复|重写|重构|函数|模块|插件/i.test(stripped)) return 'documentation'
  if (/研究|调研|资料|对比|预测|走势|research|compare/i.test(stripped) && !/修复|重写|重构|函数|模块|插件/i.test(stripped)) return 'research'
  if (/测试|验证|审计|test|verify|audit/i.test(stripped) && !/修复|重写|实现|代码|插件|fix|implement/i.test(stripped)) return 'quality'
  if (/安全|漏洞|权限|security/i.test(stripped) && !/修复|重写|实现/i.test(stripped)) return 'security'
  if (/设计|界面|ui|design/i.test(stripped) && !/插件|底层|引擎/i.test(stripped)) return 'design'
  return 'engineering'
}

function roleLabelFor(department, kind) {
  if (kind === 'review' || kind === 'recheck') return '独立复盘专家'
  if (kind === 'collect') return '数据采集专员'
  if (kind === 'format') return '通俗表达与排版专家'
  if (kind === 'repair') return `${DEPARTMENTS[department]?.zh ?? '工程研发'}修复专家`
  return `${DEPARTMENTS[department]?.zh ?? '执行'}专家`
}

function makeSubtask(id, title, department, objective, dependsOn = [], effort = 'high', kind = 'execute', extra = {}) {
  const safeDept = DEPARTMENTS[department] ? department : 'engineering'
  const readOnly = extra.readOnly === true || kind === 'review' || kind === 'recheck'
  const qualityRequirements = [
    '不得编造事实或结果；失败须如实说明原因',
    readOnly ? '全程只读核验，严禁创建或修改任何文件' : '先核对真实证据，再执行最小必要步骤',
  ]
  return {
    id,
    title: clean(title, 100) || `子任务 ${id}`,
    department: safeDept,
    kind,
    role: extra.role || roleLabelFor(safeDept, kind),
    objective: truncateStringIdempotent(clean(objective, 6000), 2400) || clean(title, 300),
    method: readOnly
      ? ['只读核对原始要求、上游结论与真实工具记录', '列出明确证据或具体缺口']
      : ['先核对真实上下文与证据，再执行最小必要动作', '记录真实工具输出与未覆盖边界'],
    inputs: Array.isArray(extra.inputs) ? extra.inputs : [],
    outputs: Array.isArray(extra.outputs) ? extra.outputs : [],
    dependsOn: Array.isArray(dependsOn) ? dependsOn : [],
    acceptance: Array.isArray(extra.acceptance) && extra.acceptance.length
      ? extra.acceptance.map((item) => clean(item, 400)).filter(Boolean)
      : [`${clean(objective, 360)}，并给出可复核的真实证据`],
    qualityRequirements,
    estimateMinutes: kind === 'collect' || kind === 'recheck' ? 5 : 10,
    reasoningEffort: effort,
    ...(readOnly ? { readOnly: true } : {}),
    ...(extra.reviewSubtaskId ? { reviewSubtaskId: extra.reviewSubtaskId } : {}),
  }
}

function classifyStepKind(title, detail, index, total) {
  const head = clean(title, 200)
  const full = `${head} ${clean(detail, 400)}`.trim()
  const hasMutateWord = /修改|重写|重构|实现|修复|开发|编写代码|生成文件/i.test(head)
  if (!hasMutateWord && (/独立复核|复盘|逐项验收|质量核验|独立验证|review|audit/i.test(head) || (index === total - 1 && /复核|复盘|验收|核验|验证结果|review|verify/i.test(head)))) {
    return 'review'
  }
  if (!hasMutateWord && /收集|采集|核实.*(?:行情|公告|财报|数据|资料|现状)|查询|检索|调研|盘点|读取|拉取|collect|gather|fetch/i.test(head)) {
    return 'collect'
  }
  if (!hasMutateWord && /排版|格式化|润色|通俗.*(?:改写|解释|汇总)|整理成.*(?:报告|文档|表格)|format|polish/i.test(head)) {
    return 'format'
  }
  if (index === 0 && total >= 3 && !hasMutateWord && /行情|公告|数据|资料|现状/i.test(full) && /核实|梳理|整理|检查/i.test(head)) {
    return 'collect'
  }
  return 'execute'
}

function parseMarkdownSteps(planMarkdown) {
  const lines = String(planMarkdown ?? '').replace(/\r\n/g, '\n').split('\n')
  const numbered = []
  let current = null
  let inFence = false

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (trimmed.startsWith('```')) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const match = rawLine.match(/^\s*(?:([1-6])[.)、]|第([一二三四五六1-6])[步阶段章节][：:、.\s])\s*(.+)$/)
    if (match) {
      const title = clean(match[3].replace(/\*\*|`/g, ''), 120)
      if (title) {
        current = { title, bullets: [] }
        numbered.push(current)
      }
      continue
    }
    if (current && /^\s*[-*+]\s+(.+)$/.test(rawLine) && current.bullets.length < 4) {
      current.bullets.push(clean(rawLine.replace(/^\s*[-*+]\s+/, '').replace(/\*\*|`/g, ''), 160))
    } else if (/^\s*#{1,3}\s+/.test(rawLine)) {
      current = null
    }
  }

  if (numbered.length >= 2 && numbered.length <= 5) return numbered

  const sections = []
  current = null
  inFence = false
  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (trimmed.startsWith('```')) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const heading = rawLine.match(/^\s*#{2,3}\s*(?:(?:Step|Stage|阶段|步骤)\s*[一二三四五六1-6]|[1-6][.)、:：]|第[一二三四五六1-6][步阶段章节])\s*[-：:.\s]*(.+)$/i)
    if (heading) {
      const title = clean(heading[1].replace(/\*\*|`/g, ''), 120)
      if (title) {
        current = { title, bullets: [] }
        sections.push(current)
      }
      continue
    }
    if (current && trimmed && !trimmed.startsWith('#') && current.bullets.length < 4) {
      current.bullets.push(clean(trimmed.replace(/^[-*+]\s+/, '').replace(/\*\*|`/g, ''), 160))
    }
  }

  return sections.length >= 2 && sections.length <= 5 ? sections : []
}

export function extractApprovedPlanSubtasks(planMarkdown, originalRequest = '', complexity = 'auto') {
  const anchor = clean(originalRequest, 6000)
  const markdown = clean(planMarkdown, 8000)
  const combined = [anchor, markdown].filter(Boolean).join('\n\n')
  const resolvedComplexity = classifyTask(combined, complexity)
  const { domain, readOnly } = detectTaskDomain(anchor || combined)
  const steps = parseMarkdownSteps(markdown)

  if (steps.length < 2 || steps.length > 5) {
    return buildDeterministicPlan({
      sessionId: 'approved-fallback',
      taskText: combined || markdown || anchor || '执行已批准方案',
      complexity: resolvedComplexity,
    }).stages[0].subtasks
  }

  const roSuffix = readOnly ? '（全程只读，严禁创建或修改任何文件）' : ''
  const subtasks = steps.map((step, index) => {
    const id = `T${index + 1}`
    const detail = step.bullets.join('；')
    const kind = classifyStepKind(step.title, detail, index, steps.length)
    const dept = kind === 'review' ? 'quality' : departmentFor(`${step.title} ${detail}`, domain)
    const effort = assignSubtaskEffort(kind, resolvedComplexity)
    const dependsOn = index === 0 ? [] : [`T${index}`]
    const baseObjective = kind === 'review'
      ? `只读核对原始要求、上游结果与真实工具证据（重点：${step.title}${detail ? `；${detail}` : ''}）；发现遗漏或错误则明确列出，不得修改文件`
      : `${step.title}${detail ? `：${detail}` : ''}${roSuffix}`
    return makeSubtask(id, step.title, dept, baseObjective, dependsOn, effort, kind, { readOnly })
  })

  const last = subtasks[subtasks.length - 1]
  if (resolvedComplexity === 'complex' && last?.kind !== 'review' && subtasks.length < 6) {
    const reviewId = `T${subtasks.length + 1}`
    subtasks.push(makeSubtask(
      reviewId,
      '独立复核需求与真实证据',
      'quality',
      '只读核对原始要求、全部上游结果与真实工具证据；发现遗漏、数据无依据或解释不清则明确列出，不得修改文件',
      [last.id],
      assignSubtaskEffort('review', resolvedComplexity),
      'review',
      { readOnly: true },
    ))
  }

  return subtasks
}

export function buildLightweightPlannerPrompt(taskText, options = {}) {
  const task = clean(taskText, 2400)
  const { domain, readOnly } = detectTaskDomain(task)
  const complexity = classifyTask(task, options.complexity)
  return [
    '将用户任务拆解为 2-4 个单层串行子任务，只输出严格 JSON，不要解释：',
    '{"subtasks":[{"title":"简短标题","kind":"collect|execute|format|review","department":"engineering|research|quality|documentation|design|data","objective":"明确可执行目标","acceptance":["可核验标准"]}]}',
    `领域=${domain}；复杂度=${complexity}；只读=${readOnly ? '是（严禁任何写文件步骤）' : '否'}。复杂任务末项须为 review。`,
    `任务：\n${task}`,
  ].join('\n')
}

export function parsePlannerSubtasks(rawText, originalRequest = '', complexity = 'complex') {
  const raw = clean(rawText, 8000)
  if (!raw) return null
  const stripped = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim()
  const firstBrace = stripped.indexOf('{')
  const firstBracket = stripped.indexOf('[')
  let candidate = stripped
  if (firstBrace >= 0 && (firstBracket < 0 || firstBrace < firstBracket)) {
    const end = stripped.lastIndexOf('}')
    if (end > firstBrace) candidate = stripped.slice(firstBrace, end + 1)
  } else if (firstBracket >= 0) {
    const end = stripped.lastIndexOf(']')
    if (end > firstBracket) candidate = stripped.slice(firstBracket, end + 1)
  }
  let parsed
  try {
    parsed = JSON.parse(candidate)
  } catch {
    return null
  }
  const items = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.subtasks) ? parsed.subtasks : null
  if (!items || items.length < 1 || items.length > 6) return null

  const { domain, readOnly } = detectTaskDomain(originalRequest || raw)
  const resolvedComplexity = classifyTask(originalRequest || raw, complexity)
  const validKinds = new Set(['collect', 'execute', 'format', 'review'])

  const built = []
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]
    if (!item || typeof item !== 'object') return null
    const id = `T${index + 1}`
    const title = clean(item.title, 100)
    const objective = clean(item.objective || item.title, 700)
    if (!title || !objective) return null
    const kind = validKinds.has(item.kind) ? item.kind : classifyStepKind(title, objective, index, items.length)
    const dept = kind === 'review' ? 'quality' : (DEPARTMENTS[item.department] ? item.department : departmentFor(objective, domain))
    const dependsOn = index === 0 ? [] : [`T${index}`]
    const effort = assignSubtaskEffort(kind, resolvedComplexity)
    const normalizedObj = kind === 'review' && !/只读核对/.test(objective)
      ? `只读核对原始要求与真实证据：${objective}（不得修改文件）`
      : objective
    built.push(makeSubtask(id, title, dept, normalizedObj, dependsOn, effort, kind, {
      readOnly,
      acceptance: Array.isArray(item.acceptance) ? item.acceptance : undefined,
    }))
  }
  return built
}

export function buildDeterministicPlan(input = {}) {
  const task = clean(input.taskText, 8000)
  const anchorText = clean(input.originalAnchor || task, 8000)
  const complexity = classifyTask(task, input.complexity)
  const { domain, readOnly } = detectTaskDomain(anchorText || task)
  const roGuard = readOnly ? '（全程只读，严禁创建或修改任何文件）' : ''
  const clarificationIdx = task.indexOf('用户确认答复：')
  const clarificationNote = clarificationIdx >= 0
    ? clean(task.slice(clarificationIdx).replace(/\s+/g, ' '), 1000)
    : ''
  const needsHostSchedule = SCHEDULE_FOLLOWUP_RULE.test(anchorText || task)
  const clarSuffix = clarificationNote ? `；已确认口径：${clarificationNote}` : ''
  const schedSuffix = needsHostSchedule
    ? '（注：子代理仅负责核实截至当前的真实数据并完成分析/报告交付；每日定时任务 schedule_create 与 present 由主代理在收尾阶段直接完成，子代理切勿因无法创建定时任务而自判受阻）'
    : ''

  let tasks
  if (Array.isArray(input.subtasks) && input.subtasks.length >= 1 && input.subtasks.length <= 6) {
    tasks = input.subtasks
  } else if (input.approvedPlan) {
    tasks = extractApprovedPlanSubtasks(input.approvedPlan, anchorText, complexity)
  } else if (complexity === 'complex') {
    if (domain === 'engineering' && !readOnly) {
      tasks = [
        makeSubtask(
          'T1',
          '实现并完成真实验证',
          'engineering',
          `核对现状和根因，完成必要修改，运行真实测试并逐项提交验收证据${clarSuffix}${schedSuffix}`,
          [],
          assignSubtaskEffort('execute', 'complex'),
          'execute',
        ),
        makeSubtask(
          'T2',
          '独立复核需求与证据',
          'quality',
          `只读核对原始要求、实际改动与真实工具证据；发现问题则明确列出，不得修改文件${schedSuffix}`,
          ['T1'],
          assignSubtaskEffort('review', 'complex'),
          'review',
          { readOnly: true },
        ),
      ]
    } else if (domain === 'deliverable' && !readOnly) {
      const execDept = departmentFor(anchorText || task, 'deliverable')
      tasks = [
        makeSubtask(
          'T1',
          '采集核实数据并生成目标产物',
          execDept,
          `核实真实权威依据，按用户要求的格式与通俗度完成产物制作并确认文件有效非空${clarSuffix}${schedSuffix}`,
          [],
          assignSubtaskEffort('execute', 'complex'),
          'execute',
        ),
        makeSubtask(
          'T2',
          '独立复核产物与原始要求',
          'quality',
          `只读核对原始要求、生成产物与真实工具证据；发现遗漏、数据偏差或表述晦涩则明确列出，不得修改文件${schedSuffix}`,
          ['T1'],
          assignSubtaskEffort('review', 'complex'),
          'review',
          { readOnly: true },
        ),
      ]
    } else {
      tasks = [
        makeSubtask(
          'T1',
          '核实权威数据并完成深度分析',
          'research',
          `核实真实数据与事实依据，按用户全部要求完成深度分析与通俗解释${roGuard}${clarSuffix}${schedSuffix}`,
          [],
          assignSubtaskEffort('execute', 'complex'),
          'execute',
          { readOnly },
        ),
        makeSubtask(
          'T2',
          '独立复核结论与证据完整性',
          'quality',
          `只读核对原始要求、分析结论与真实工具证据；发现遗漏、无依据推断或解释不到位则明确列出，不得修改文件${schedSuffix}`,
          ['T1'],
          assignSubtaskEffort('review', 'complex'),
          'review',
          { readOnly: true },
        ),
      ]
    }
  } else {
    const dept = departmentFor(anchorText || task, domain)
    const titleSource = (anchorText || task).split(/[\n。！？!?]/)[0]
    tasks = [
      makeSubtask(
        'T1',
        clean(titleSource, 80) || '执行用户任务',
        dept,
        `${clean(task, 2400)}${roGuard}${schedSuffix}`,
        [],
        assignSubtaskEffort('execute', complexity),
        'execute',
        { readOnly },
      ),
    ]
  }

  const titleLine = clean((input.title || anchorText || task).replace(/^#+\s*/, '').split(/[\n。！？!?]/)[0], 80) || '任务计划'
  return {
    version: 2,
    planId: `wp-${randomUUID()}`,
    title: titleLine,
    originalRequest: task,
    complexity,
    domain,
    readOnly,
    sessionId: input.sessionId,
    cwd: clean(input.cwd, 500),
    createdAt: input.now ?? Date.now(),
    createdTurn: input.turn ?? null,
    stages: [{
      id: 'S1',
      name: domain === 'research' ? '调研与核验' : domain === 'deliverable' ? '制作与核验' : '执行与验证',
      goal: readOnly ? '全程只读核实真实证据并完成交付' : '以最少模型请求完成真实任务并核验证据',
      rationale: '确定性规划，避免规划器失败和额外调用',
      checkpoint: readOnly ? '真实只读工具证据与逐项核验' : '真实工具证据与逐项验收',
      subtasks: tasks,
    }],
  }
}

export function appendRepairTask(record, reviewSummary, options = {}) {
  if (!record?.plan || (record.repairCount ?? 0) >= 1) return null
  const existing = allSubtasks(record.plan)
  if (existing.length >= 6 || existing.some((item) => item.kind === 'repair')) return null

  const id = `T${existing.length + 1}`
  if (existing.some((item) => item.id === id)) return null

  const reviewRow = [...(record.statuses ?? [])].reverse().find((row) => {
    const sub = existing.find((item) => item.id === row.subtaskId)
    return sub?.kind === 'review' && row.status === 'blocked'
  }) ?? record.statuses?.find((row) => row.subtaskId === 'T2')

  const completedExecIds = existing
    .filter((item) => item.kind !== 'review' && item.kind !== 'recheck')
    .map((item) => item.id)
    .filter((subId) => record.statuses?.find((row) => row.subtaskId === subId)?.status === 'done')

  const dependsOn = completedExecIds.length ? completedExecIds : (existing[0] ? [existing[0].id] : [])
  const readOnly = record.plan.readOnly === true
  const domain = record.plan.domain ?? 'engineering'
  const dept = readOnly || domain === 'research'
    ? 'research'
    : domain === 'deliverable'
      ? departmentFor(record.plan.originalRequest, 'deliverable')
      : 'engineering'

  const actionNote = readOnly
    ? `全程只读补充核实并修正复盘指出的缺口（严禁修改文件）：${clean(reviewSummary, 700)}`
    : domain === 'engineering'
      ? `只修复复盘指出的问题并重新运行真实测试：${clean(reviewSummary, 700)}`
      : `针对复盘指出的问题完成定点修正与核实：${clean(reviewSummary, 700)}`

  const task = makeSubtask(
    id,
    '按复盘问题完成一次修复',
    dept,
    actionNote,
    dependsOn,
    assignSubtaskEffort('repair', record.plan.complexity ?? 'complex'),
    'repair',
    { readOnly, reviewSubtaskId: reviewRow?.subtaskId ?? 'T2' },
  )

  record.plan.stages[0].subtasks.push(task)
  const status = createStatuses({ stages: [{ id: 'S1', subtasks: [task] }] })[0]
  record.statuses.push(status)

  let recheck = null
  if (options.recheckWithModel === true && allSubtasks(record.plan).length < 6) {
    const recheckId = `T${allSubtasks(record.plan).length + 1}`
    const recheckTask = makeSubtask(
      recheckId,
      '独立复检返修结果',
      'quality',
      '只读核对返修结果与工具证据是否已彻底解决复盘指出的全部问题，不得修改文件',
      [task.id],
      assignSubtaskEffort('recheck', 'complex'),
      'recheck',
      { readOnly: true, reviewSubtaskId: reviewRow?.subtaskId ?? 'T2' },
    )
    record.plan.stages[0].subtasks.push(recheckTask)
    const recheckStatus = createStatuses({ stages: [{ id: 'S1', subtasks: [recheckTask] }] })[0]
    record.statuses.push(recheckStatus)
    recheck = { task: recheckTask, status: recheckStatus }
  }

  record.repairCount = (record.repairCount ?? 0) + 1
  record.revision = (record.revision ?? 0) + 1
  return { task, status, recheck }
}

// 「是不是同一个任务」的唯一实现：引擎与工具路径都走它，避免两处口径不同
// 造成同一个请求既可能重复建计划、也可能被误判成已有计划。
// 续跑额度的唯一口径：看板、派发闸门、执行器三处共用同一个常量，避免各写各的。
export const RESUME_LIMIT = 1

export function canResume(record) {
  return (record?.resumeCount ?? 0) < RESUME_LIMIT
}

export function isSameTask(record, text) {
  const current = String(record?.plan?.originalRequest ?? '').trim()
  const candidate = String(text ?? '').trim()
  if (!current || !candidate) return false
  return current === candidate
}

export function allSubtasks(plan) {
  return (plan?.stages ?? []).flatMap((stage) =>
    (stage.subtasks ?? []).map((item) => ({ ...item, stageId: stage.id })),
  )
}

export function createStatuses(plan) {
  return allSubtasks(plan).map((item) => ({
    subtaskId: item.id,
    stageId: item.stageId,
    title: item.title,
    department: item.department,
    kind: item.kind ?? 'execute',
    role: item.role,
    status: 'pending',
    closure: 'pending',
    progress: 0,
    summary: '',
    report: '',
    error: null,
    startedAt: null,
    finishedAt: null,
    childId: null,
    artifacts: [],
    acceptance: [],
    revision: 0,
    effortOverride: item.reasoningEffort,
    routedModel: '',
    qualityStatus: 'pending',
    verification: 'unverified',
    outputRetryCount: 0,
  }))
}

export function validatePlan(plan) {
  const errors = []
  const rows = allSubtasks(plan)
  if (!plan || !Array.isArray(plan.stages) || plan.stages.length === 0) errors.push('计划至少包含一个阶段')
  if (rows.length < 1 || rows.length > 6) errors.push('子任务数量必须为 1–6')
  const ids = new Set()
  for (const row of rows) {
    if (!row.id || ids.has(row.id)) errors.push(`子任务 ID 缺失或重复：${row.id || 'unknown'}`)
    ids.add(row.id)
    if (!DEPARTMENTS[row.department]) errors.push(`${row.id} 部门无效`)
    if (!row.objective || !Array.isArray(row.acceptance) || row.acceptance.length === 0) {
      errors.push(`${row.id} 缺少目标或验收标准`)
    }
    for (const dependency of row.dependsOn ?? []) {
      if (!rows.some((item) => item.id === dependency)) errors.push(`${row.id} 依赖不存在：${dependency}`)
    }
  }
  const visiting = new Set()
  const visited = new Set()
  function visit(id) {
    if (visiting.has(id)) {
      errors.push('依赖成环')
      return
    }
    if (visited.has(id)) return
    visiting.add(id)
    const row = rows.find((item) => item.id === id)
    for (const dependency of row?.dependsOn ?? []) visit(dependency)
    visiting.delete(id)
    visited.add(id)
  }
  rows.forEach((row) => visit(row.id))
  return { ok: errors.length === 0, errors: [...new Set(errors)] }
}

export function planSnapshot(record) {
  const statuses = record?.statuses ?? []
  // 「因上游未完成而从未启动」的行单独计数：如实区分「真受阻」与「没轮到它」。
  const dependencyBlocked = statuses.filter((row) => row.status === 'blocked' && row.blockedKind === 'dependency').length
  const stats = {
    total: statuses.length,
    done: statuses.filter((row) => row.status === 'done').length,
    inProgress: statuses.filter((row) => row.status === 'in_progress').length,
    blocked: statuses.filter((row) => row.status === 'blocked').length,
    dependencyBlocked,
    pending: statuses.filter((row) => row.status === 'pending' || row.status === 'paused').length,
  }
  const activeBonus = statuses
    .filter((row) => row.status === 'in_progress')
    .reduce((sum, row) => sum + Math.min(85, Math.max(0, Number(row.progress) || 0)) / 100, 0)
  stats.progress = stats.total
    ? Math.min(100, Math.round(((stats.done + activeBonus) / stats.total) * 100))
    : 0
  return { statuses, stats }
}

export function serializeRecord(record) {
  const { statuses, stats } = planSnapshot(record)
  const verified = stats.total > 0 && stats.done === stats.total && statuses.every((row) => row.closure === 'verified')
  const phase = record.cancelled ? 'cancelled'
    : verified ? 'done'
      : record.running ? 'executing'
        : stats.blocked > 0 ? 'blocked'
          : stats.done === stats.total && stats.total > 0 ? 'blocked'
            : record.dispatchedAt ? 'paused' : 'pending'
  return {
    sessionId: record.sessionId,
    planId: record.plan.planId,
    title: record.plan.title,
    phase,
    degraded: false,
    error: record.error ?? null,
    errors: (record.errors ?? []).slice(-10),
    createdAt: record.plan.createdAt,
    updatedAt: record.updatedAt ?? record.plan.createdAt,
    createdTurn: record.plan.createdTurn,
    statuses,
    stats,
    complexity: record.plan.complexity ?? 'standard',
    domain: record.plan.domain ?? 'engineering',
    readOnly: record.plan.readOnly === true,
    usage: record.usage ?? null,
    budget: record.budget ?? null,
    quality: record.quality ?? null,
    deliveryReady: verified,
    deliveryBlockers: statuses
      .filter((row) => row.status !== 'done' || row.closure !== 'verified')
      .map((row) => `${row.subtaskId}:${row.closure === 'verified' ? row.status : 'unverified'}`),
    deliveryRemaining: statuses.filter((row) => row.status !== 'done').map((row) => row.subtaskId),
    planRevision: record.revision ?? 0,
    resumeCount: record.resumeCount ?? 0,
    resumeLimit: RESUME_LIMIT,
    resumeAvailable: !record.running && stats.done < stats.total && canResume(record),
    dispatchHold: record.hold ?? null,
    stages: record.plan.stages,
    requestPolicy: record.requestPolicy ?? null,
    history: Array.isArray(record.history) ? record.history.slice(-5) : [],
  }
}

export function buildChildPrompt(record, subtask) {
  const review = subtask.kind === 'review' || subtask.kind === 'recheck'
  const repair = subtask.kind === 'repair'
  const readOnly = record.plan?.readOnly === true || subtask.readOnly === true || review

  const staticPrefix = [
    `工作目录：${record.plan?.cwd || '未知'}`,
    '全局硬约束：你是单层工作计划子代理，严禁再拆分或创建子代理，也严禁调用 send_message 向父代理发消息；避免重复报错的工具调用；失败如实写 BLOCKED，禁止伪造成功。',
    `交卷格式：请直接在最终回复正文中写出完整详细成果，在末尾输出严格 JSON 证据块：\n${EVIDENCE_MARKER_BEGIN}\n{"status":"done","summary":"实际结果简述","artifacts":[],"acceptance":[{"criterion":"逐项验收原文","result":"pass","evidence":"真实工具结果、退出码或文件依据"}]}\n${EVIDENCE_MARKER_END}`,
    '产物要求：artifacts 只填本次子任务真实写出或更新过的文件路径；只读核对类任务没有新产物就留空数组。',
    '预算规则：一旦系统提示你的执行额度即将用尽，立即停止继续取数与调用工具，只用已收集的真实证据写出最终结论与证据块——中途被掐断等于全部成果丢失。',
    `用户原始要求（只读锚点）：\n${truncateStringIdempotent(String(record.plan?.originalRequest ?? ''), 1500)}`,
    // 证据外置：原始输出写进文件，正文只引用路径与关键行号（只读子任务不写文件，故不提示）。
    ...(readOnly ? [] : [`证据外置：工具原始输出请写入 ${record.plan?.cwd || '.'}/.wp-evidence/${subtask.id}.md，最终答复只引用该文件路径与关键行号，不要把整段原始输出贴进正文。`]),
  ].join('\n\n')

  const dependencies = (subtask.dependsOn ?? [])
    .map((id) => record.statuses?.find((row) => row.subtaskId === id))
    .filter(Boolean)
    .map((row) => {
      const body = row.report || row.summary || row.error || row.status
      // 上游报告必须完整传给下游（既有断言钉死「3500 字报告要能交接」）：
      // 这里保持 4500 字上限，不再压缩；省 token 改由原始要求与证据块承担。
      return `${row.subtaskId}: ${truncateStringIdempotent(body, 4500)}`
    })
    .join('\n\n')

  const allRows = allSubtasks(record.plan)
  const priorExecIds = allRows
    .filter((item) => item.id !== subtask.id && item.kind !== 'review' && item.kind !== 'recheck')
    .map((item) => item.id)

  const reviewFindings = repair
    ? (record.statuses ?? [])
      .filter((row) => {
        const def = allRows.find((item) => item.id === row.subtaskId)
        return def?.kind === 'review' || row.subtaskId === subtask.reviewSubtaskId
      })
      .map((row) => `${row.subtaskId} 复盘结论：${truncateStringIdempotent([row.summary, row.error].filter(Boolean).join('｜'), 900)}`)
      .filter(Boolean)
      .join('\n')
    : ''

  const toolEvidenceIds = repair
    ? [...new Set([...priorExecIds, subtask.reviewSubtaskId].filter(Boolean))]
    : review
      ? (priorExecIds.length ? priorExecIds : ['T1'])
      : (subtask.dependsOn ?? [])

  const evidenceBlock = toolEvidenceIds.length ? compactEvidence(record, toolEvidenceIds) : ''

  const roleInstruction = review
    ? '当前角色：独立复盘子代理。只读核对原始要求、实际结果与真实工具证据；发现遗漏或错误明确列出，不得修改文件。'
    : repair
      ? `当前角色：定点返修子代理。结合上游执行工具记录与复盘问题一次修通${readOnly ? '（全程只读，严禁修改文件）' : ''}。`
      : readOnly
        ? '当前角色：只读调研分析子代理。全程只读核实真实数据与证据，严禁创建或修改任何文件。'
        : '当前角色：直接执行子代理。直接完成下述子任务并核验真实结果。'

  const dynamicTail = [
    roleInstruction,
    `子任务：${subtask.id} ${subtask.title}`,
    `目标：${subtask.objective}`,
    `验收：${(subtask.acceptance ?? []).join('；')}`,
    `质量：${(subtask.qualityRequirements ?? []).join('；')}`,
    dependencies ? `上游结果：\n${dependencies}` : '',
    reviewFindings ? `待修复盘问题：\n${reviewFindings}` : '',
    evidenceBlock ? `${review ? '真实执行证据' : '关联工具证据'}：\n${evidenceBlock}` : '',
  ].filter(Boolean).join('\n\n')

  return `${staticPrefix}\n\n${dynamicTail}`
}

// 截断后的「续写」提示词：不再从零重跑整个子任务（那会把全部上下文再付一次费），
// 只让同一个子任务把结论与证据块补完。
export function buildContinuationPrompt(record, subtask) {
  const review = subtask.kind === 'review' || subtask.kind === 'recheck'
  const readOnly = record.plan?.readOnly === true || subtask.readOnly === true || review
  const allRows = allSubtasks(record.plan)
  const evidenceIds = review
    ? allRows
      .filter((item) => item.id !== subtask.id && item.kind !== 'review' && item.kind !== 'recheck')
      .map((item) => item.id)
    : (subtask.dependsOn ?? [])
  const evidenceBlock = evidenceIds.length ? compactEvidence(record, evidenceIds) : ''

  return [
    `工作目录：${record.plan?.cwd || '未知'}`,
    '续写模式：上一次回复在输出长度上限处被截断。本次只补写「最终结论 + 证据块」，不要重述已经写过的内容，也不要重新执行已经完成的取数或命令。',
    `交卷格式：请在本条回复正文里写出最终结论，并在末尾输出严格 JSON 证据块：\n${EVIDENCE_MARKER_BEGIN}\n{"status":"done","summary":"实际结果简述","artifacts":[],"acceptance":[{"criterion":"逐项验收原文","result":"pass","evidence":"真实工具结果、退出码或文件依据"}]}\n${EVIDENCE_MARKER_END}`,
    review
      ? '当前角色：独立复盘子代理。只读核对原始要求、实际结果与真实工具证据；发现遗漏或错误明确列出，不得修改文件。'
      : readOnly
        ? '当前角色：只读调研分析子代理。全程只读核实真实数据与证据，严禁创建或修改任何文件。'
        : '当前角色：直接执行子代理。直接完成下述子任务并核验真实结果。',
    `子任务：${subtask.id} ${subtask.title}`,
    `目标：${subtask.objective}`,
    `验收：${(subtask.acceptance ?? []).join('；')}`,
    evidenceBlock ? `真实工具证据：\n${evidenceBlock}` : '',
  ].filter(Boolean).join('\n\n')
}

export function outputText(output) {
  if (!Array.isArray(output)) return clean(output, 30000)
  return output
    .filter((item) => item?.type === 'text')
    .map((item) => item.text ?? '')
    .join('\n')
    .trim()
}

export function parseEvidence(result, options = {}) {
  const text = outputText(result?.output)
  const failureText = clean(options.failureText, 800)
  const start = text.indexOf(EVIDENCE_MARKER_BEGIN)
  let evidence = null
  let malformed = false
  let truncatedEvidence = false

  if (start >= 0) {
    const bodyStart = start + EVIDENCE_MARKER_BEGIN.length
    const end = text.indexOf(EVIDENCE_MARKER_END, bodyStart)
    if (end < 0) {
      malformed = true
      truncatedEvidence = result?.stopReason === 'max-tokens' || result?.stopReason === 'length'
    } else {
      const rawJson = text.slice(bodyStart, end).trim()
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim()
      try {
        const parsed = JSON.parse(rawJson)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          evidence = parsed
        } else {
          malformed = true
        }
      } catch {
        malformed = true
      }
    }
  }

  if (malformed) {
    const partialBody = start >= 0 ? text.slice(0, start).trim() : text
    const errorReason = truncatedEvidence
      ? '子代理输出在末尾验收证据块处达到长度上限被截断，未能闭合 JSON 证据块'
      : '提交的验收证据 JSON 格式损坏'
    return {
      blocked: true,
      malformed: true,
      truncatedEvidence,
      summary: clean(partialBody, 2000) || errorReason,
      errorReason,
      report: clean(partialBody, 24000),
      artifacts: [],
      acceptance: [],
      empty: !partialBody,
    }
  }

  const strippedText = text.replace(/<!-- WORKPLAN_EVIDENCE:[\s\S]*?-->/g, '').trim()
  const report = clean(strippedText || evidence?.summary || '', 24000)
  const summary = clean(evidence?.summary || strippedText, 2000)
  const blocked = evidence?.status === 'blocked'
    || /^BLOCKED\b/i.test(summary)
    || /^BLOCKED\b/i.test(strippedText)
    || result?.stopReason !== 'completed'

  return {
    blocked,
    malformed: false,
    truncatedEvidence: false,
    summary: summary || clean(result?.diagnostic, 800) || failureText || '子代理没有返回可见结果',
    errorReason: null,
    report: report || summary || '',
    artifacts: Array.isArray(evidence?.artifacts) ? evidence.artifacts.slice(0, 20) : [],
    acceptance: Array.isArray(evidence?.acceptance) ? evidence.acceptance.slice(0, 20) : [],
    empty: !text,
  }
}

export function durableMessage(kind, summary, durable, text = '') {
  return {
    role: 'user',
    content: [{ type: 'text', text: text || `【工作计划】${summary}` }],
    source: { kind, durable: { ...durable, summary: clean(summary, 1000) } },
  }
}
