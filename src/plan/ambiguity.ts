// 歧义评估（9.1.0 重写）。
//
// 分工非常重要：
//   - 这个文件只做"确定性的判断"：用户有没有明确要求先问、任务里有没有明显缺口。
//   - "到底问哪几个问题"由你指定的大模型读完任务后生成（见 plan/ask.ts），
//     这里只保留一组中性兜底问题，仅在模型不可用时使用，并会明确标注。
//
// 9.0.0 的病根：把"这条任务里，哪些地方需要我先向你确认？"写死在代码里，
// 结果等于把"该问什么"又丢回给用户，问题与答案还错位。

export interface AmbiguityAssessment {
  /** 只有这一项为 true 才会真的向用户提问 */
  needsConfirm: boolean
  reasons: string[]
  /** 兜底问题：只在模型不可用时使用 */
  questions: string[]
  /** 不够具体但不足以打断用户的观察，写进计划备注即可 */
  notes: string[]
}

const DIRECT_EXECUTE = /(不用问|无需确认|直接做|直接执行|别问|不必确认|不要问|按你的(建议|判断|想法)直接)/

const DELIVERABLE = /(报告|文档|表格|清单|脚本|方案|ppt|幻灯片|readme|说明书|图表|文件|代码|页面|海报|图片)/i
const PATH = /(\/Users\/|\.(ts|tsx|js|mjs|json|md|csv|xlsx|docx|pdf|py|html|png|jpg)\b)/i
const VAGUE = /(这个|那个|一下|随便|看着办|大概|差不多|优化一下|弄一下|搞一下)/
const ACCEPTANCE = /(要求|验收|必须|不超过|至少|格式|字数|长度|口径)/
const ANALYSIS = /(分析|预测|研究|评估|判断|推演|测算|走势|趋势)/
const DATA_SOURCE = /(数据|来源|口径|基于|依据|财报|行情|k线|K线|历史|样本)/

/** 用户明确要求"不清楚就先问、确认后再开始" */
export function hasClarifyDirective(text: string): boolean {
  for (const sentence of String(text ?? '').split(/[。；\n]/)) {
    const line = sentence.trim()
    if (!line) continue
    if (!/(问|确认|询问)/.test(line)) continue
    // 规则描述句：只有…才 / 不是…都 / 并非…
    if (/(只有|不是|并非)[^。]{0,24}(才|都)/.test(line)) continue
    if (/(先)(问|询问)我|先向我确认|先跟我确认/.test(line)) return true
    if (/(不(清楚|明白|理解|确定)|有疑问|有歧义)/.test(line) && /(问|确认)/.test(line)) return true
    if (/(询问用户|问我)[^。]{0,14}(答复|确认)[^。]{0,10}(才能|再)开始/.test(line)) return true
    if (/(必须先|一定要先|务必先)[^。]{0,10}(问|确认)/.test(line)) return true
  }
  return false
}

/** 用户明确授权"不用问、直接做" */
export function directExecuteRequested(text: string): boolean {
  return DIRECT_EXECUTE.test(String(text ?? ''))
}

export function assessAmbiguity(task: string): AmbiguityAssessment {
  const text = String(task ?? '').trim()
  if (!text) return { needsConfirm: false, reasons: [], questions: [], notes: ['任务为空'] }
  if (directExecuteRequested(text)) return { needsConfirm: false, reasons: [], questions: [], notes: [] }

  const notes: string[] = []
  const reasons: string[] = []
  const questions: string[] = []

  // ① 唯一会真的提问的情况：用户明确要求先问
  if (hasClarifyDirective(text)) {
    reasons.push('任务里明确要求"不清楚先问、确认后再开始"')
    // 兜底问题（模型不可用才用）：仍然必须是"具体、可回答、会改变交付物"的问题
    questions.push('这次最终要交付成什么形式（文件 / 网页 / 表格 / 直接答复）？')
    questions.push('有哪些必须遵守的要求或口径（字数、格式、数据来源、时间范围）？')
  }

  // ② 以下只记录备注，不提问、不拦截
  const hasDeliverable = DELIVERABLE.test(text)
  const hasPath = PATH.test(text)
  if (!hasDeliverable && !hasPath) notes.push('任务没有说明最终交付形式，将按领域模板给出默认产物')
  if (VAGUE.test(text) && !ACCEPTANCE.test(text)) notes.push('任务描述较笼统且没有验收标准，将按最小可行范围执行')
  if (ANALYSIS.test(text) && !DATA_SOURCE.test(text)) notes.push('分析/预测类任务未给数据来源与口径，执行时会显式标注假设')

  return { needsConfirm: reasons.length > 0, reasons, questions, notes }
}

/** 讨论插件自身（而不是要干活的活）的消息：不建计划、不执行 */
export function isMetaAboutPlugin(task: string): boolean {
  const text = String(task ?? '')
  const mentionsPlugin = /(此插件|这个插件|插件本身|插件逻辑|插件的?(源)?代码|重写此插件|自动触发|逻辑混乱)/.test(text)
  if (!mentionsPlugin) return false
  return /(你|我|用户|逻辑|触发|执行|重写|缺陷|问题)/.test(text)
}