// 任务会诊（9.1.0 重写）：用"一次模型调用"同时回答三个问题：
//   1) 这活是简单还是复杂？
//   2) 要不要先问用户？
//   3) 要问哪几个具体问题？
//
// 为什么合并：9.0.0 要调两次（triage + intent），每多一次调用就多一份输入钱，
// 而且两次结论还会互相打架（一个说复杂、一个说信息够）。
//
// 顺序（省钱的硬约束）：
//   规则能定"简单" → 直接结束，0 次模型调用。
//   结构已经清楚（编号步骤 + 产物 + 没有"先问"要求）→ 0 次模型调用。
//   其余 → 1 次模型调用（结果持久缓存，同文本同模型不重复花钱）。
//
// 用户明确写"不清楚先问"是硬闸门：模型只能补充问题，不能把"要问"改成"不用问"。

import type { Failure } from '../core/errors.js'
import type { TriageResult } from '../core/types.js'
import { clampText } from '../core/text.js'
import { parseJsonObject, pickString, readBoolean } from '../adapt/json.js'
import { parseQuestionsPayload } from '../plan/ask.js'
import type { AskQuestion } from '../plan/ask.js'
import type { CachedAssessment, TriageCache } from './cache.js'
import type { IntentResult } from './intent.js'
import { hasClarifyDirective, directExecuteRequested } from '../plan/ambiguity.js'
import { normalizeTaskText, ruleTriage } from './rules.js'

export interface TaskAssessment {
  triage: TriageResult
  intent: IntentResult
  questions: AskQuestion[]
  /** rule=规则定案（0 调用）；model=模型定案；cache=缓存；fallback=模型不可用 */
  source: 'rule' | 'model' | 'cache' | 'fallback'
}

export interface AssessDeps {
  callModel?: (prompt: string) => Promise<{ ok: true; text: string } | { ok: false; error: Failure }>
  cache?: TriageCache
  modelKey?: string
}

export const ASSESS_INSTRUCTION = [
  '你是任务会诊器。读完用户消息，只输出一个 JSON：',
  '{"complex":true,"ask":false,"questions":[{"header":"不超过6字","question":"具体问题","options":["选项1","选项2"],"recommended":0,"multiSelect":false}],"reason":"不超过30字"}',
  'complex：需要多步骤、读写文件、多个产物、专业分析或验证才为 true；一句话能答完、不读写文件为 false。',
  'ask：只有"不问就会做错"时才为 true；用户明确要求"先问再开始"时必须为 true。',
  'questions：ask 为 true 时给 1-3 个问题；每个问题 2-4 个互斥、具体、能直接点选的选项（每个不超过 30 字），推荐项由 recommended 指定；多个选项可同时成立时 multiSelect=true；',
  '禁止问"你要我问什么""哪些地方需要确认"这类空话；任务里已写明的不要问；不要问"是/否"这种废话题。',
].join('\n')

export interface ParsedAssessment {
  complex: boolean | null
  ask: boolean
  questions: AskQuestion[]
  meta: boolean
  reason: string
}

export function parseAssessmentPayload(text: string, task = ''): ParsedAssessment | null {
  const record = parseJsonObject(text)
  if (!record) return null
  const kind = (pickString(record, ['kind'], 20) ?? '').toLowerCase()
  const meta = kind === 'meta'
  const complexRaw = record.complex
  let complex: boolean | null = typeof complexRaw === 'boolean' ? complexRaw : null
  if (complex === null && kind === 'complex') complex = true
  if (complex === null && kind === 'simple') complex = false
  const ask = meta ? false : readBoolean(record.ask, kind === 'ask')
  const questions = parseQuestionsPayload(text, task)
  const reason = (pickString(record, ['reason', 'why'], 60) ?? '模型判定').slice(0, 60)
  return { complex, ask, questions, meta, reason }
}

/** 任务里有没有"要干活"的信号（用于模型不可用时的保守兜底） */
function hasWorkSignal(text: string): boolean {
  return /(实现|修复|重构|开发|部署|编写|撰写|改写|修改|润色|校对|补全|补齐|完善|制作|生成|输出|导出|整理|汇总|梳理|提炼|分析|研究|评估|对比|诊断|审查|复盘|排查|优化|迁移|测试|设计|规划|拆解|搭建|统计|计算|核对|调研|收集|采集|报告|文档|表格|清单|脚本|代码|方案|readme|ppt)/i.test(
    text,
  )
}

/** 结构已经清楚（编号步骤 + 产物），不需要模型也敢直接做 */
function structurallyClear(text: string): boolean {
  const steps = text.split('\n').filter((line) => /^\s*(?:\d+[.、)）]|[-*•])\s+\S/.test(line)).length
  const deliverable = /(报告|文档|表格|清单|脚本|代码|方案|readme|ppt|文件|页面|html)/i.test(text)
  return steps >= 2 && deliverable && !hasClarifyDirective(text)
}

/**
 * 任务会诊：规则 → 缓存 → 一次模型调用。
 * 永不抛异常；模型失败按"有干活信号则复杂但不自动执行"兜底，并如实标注来源。
 */
export async function assessTask(rawText: string, deps: AssessDeps = {}): Promise<TaskAssessment> {
  const text = normalizeTaskText(rawText)
  if (!text) {
    return {
      triage: { kind: 'simple', confidence: 0.99, reason: '空消息', source: 'rule' },
      intent: { kind: 'ignore', questions: [], reason: '空消息', source: 'fallback' },
      questions: [],
      source: 'rule',
    }
  }

  const rule = ruleTriage(text)
  if (rule?.kind === 'simple') {
    return {
      triage: rule,
      intent: { kind: 'ignore', questions: [], reason: '简单任务不参与', source: 'fallback' },
      questions: [],
      source: 'rule',
    }
  }

  const directive = hasClarifyDirective(text) && !directExecuteRequested(text)

  // 结构清楚且没有"先问"要求：0 次模型调用直接判复杂+清楚
  if (!directive && structurallyClear(text)) {
    return {
      triage: { kind: 'complex', confidence: 0.8, reason: '编号步骤 + 明确产物', source: 'rule' },
      intent: { kind: 'clear', questions: [], reason: '结构清楚', source: 'fallback' },
      questions: [],
      source: 'rule',
    }
  }

  const modelKey = deps.modelKey ?? 'unknown'
  const cacheKey = deps.cache ? deps.cache.keyFor(text, modelKey) : null
  if (cacheKey && deps.cache) {
    const cached = deps.cache.get(cacheKey)
    if (cached) {
      const intent = directive ? { ...cached.intent, kind: 'ask' as const } : cached.intent
      return { triage: cached.triage, intent, questions: [], source: 'cache' }
    }
  }

  if (typeof deps.callModel === 'function') {
    const prompt = `${ASSESS_INSTRUCTION}\n\n用户消息：\n${clampText(text, 1_200, '原文较长已截断')}`
    const answer = await deps.callModel(prompt)
    if (answer.ok) {
      const parsed = parseAssessmentPayload(answer.text, text)
      if (parsed) {
        const meta = parsed.meta
        const complex = parsed.complex ?? (rule?.kind === 'complex')
        const questions = parsed.questions
        let ask = parsed.ask
        if (directive) ask = true
        const triage: TriageResult = meta
          ? { kind: 'simple', confidence: 0.9, reason: parsed.reason, source: 'model' }
          : {
              kind: complex ? 'complex' : 'simple',
              confidence: 0.7,
              reason: parsed.reason,
              source: 'model',
            }
        const intent: IntentResult = meta
          ? { kind: 'meta', questions: [], reason: parsed.reason, source: 'model' }
          : ask || directive
            ? { kind: 'ask', questions: questions.map((item) => item.question), reason: parsed.reason, source: 'model' }
            : { kind: 'clear', questions: [], reason: parsed.reason, source: 'model' }
        const assessment: CachedAssessment = { triage, intent }
        if (cacheKey && deps.cache) deps.cache.set(cacheKey, assessment)
        return { triage, intent, questions, source: 'model' }
      }
    }
  }

  // 兜底：拿不准 + 模型不可用。有干活信号 → 复杂但不自动执行；没有 → 简单不插手。
  const work = hasWorkSignal(text)
  const triage: TriageResult = work
    ? { kind: 'complex', confidence: 0.3, reason: '判定模型不可用；按"有干活信号"处理，且不自动执行', source: 'fallback' }
    : { kind: 'simple', confidence: 0.3, reason: '判定模型不可用，按简单处理', source: 'fallback' }
  const intent: IntentResult = {
    kind: work && directive ? 'ask' : work ? 'clear' : 'ignore',
    questions: [],
    reason: '模型不可用',
    source: 'fallback',
  }
  return { triage, intent, questions: [], source: 'fallback' }
}

/** 兼容入口：只要难易结论（供单测/工具复用），内部走同一次会诊 */
export async function classifyTask(rawText: string, deps: AssessDeps = {}): Promise<TriageResult> {
  const assessment = await assessTask(rawText, deps)
  if (assessment.source === 'fallback' && assessment.triage.kind === 'complex') {
    return { ...assessment.triage, kind: 'simple', reason: '判定模型不可用，按简单处理' }
  }
  return assessment.triage
}