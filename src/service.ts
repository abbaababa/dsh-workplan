// 总服务（9.1.0 第六次全量重写）：判定 / 拆解 / 定档 / 起跑档 / 存储 / 执行 / 评审 / 记账，一条线接起来。
//
// 本轮只做"契约 §6"那三处新变化，其余口径与第五次全量重写逐条一致：
//   ① 定档后额外写 effortStartTier = startTierFor(...)：从风险下限往上找"成功率 ≥ 85%"的最低档，
//      且不超过计划档；对照模式（uniform）与全局关自适应时，起跑档必须等于计划档，否则 A/B 就不叫 A/B；
//   ② SchedulerDeps 透传 effortStats（服务侧读一次账单，调度侧要自行算起跑档时有据可依）；
//   ③ 计划备注追加一句"起跑档/计划档"，让界面和用户一眼看懂"先按哪档起跑、最多按哪档花钱"。
//
// 定档链路（一个字都没改）：
//   1. 拆解定稿后逐个子任务取共识档 = 规则票 + 模型票（effortHint）+ 风险下限，向上取整；
//   2. 缺票且落在档位边界带的任务，批量问一次 low 档模型补票；失败只记备注，绝不阻断建计划；
//   3. 期望值选档：成功率 ≥ 质量目标 qualityMode 且花费最低。预算只决定"跑不跑"，绝不降档；
//      唯一允许的降档是用户显式省钱模式，且关键档不降；
//   4. 七件套写回：effortTier / effortStartTier / effortConsensus / effortConfidence / effortCost / effortSource / effortReason；
//   5. estimatedCost = 各子任务 effortCost 之和；超过预算 90% 只在备注里预警；
//   6. 跑完按 (任务类型, 实际档 − 共识档) 记账，只校准未来计划。
//
// 四条硬闸门：
//   ① 只认真人消息（source.kind = 'user'）：message.id 去重 + 同一文案 30 分钟内去重；
//   ② 规则闸门 + 语义闸门（模型判 discussion / confirmation / meta）+ 把握不足，三者任一命中都不建计划；
//   ③ 用户要求"先问再做"时先问；答案按原问题顺序拼回任务原文，明确答复后不再二次提问；
//   ④ 终态让位：done / cancelled 的计划不许再当"当前计划"，否则新任务会被当成补充吞掉。
//
// 本文件是唯一持有运行期状态的地方；工具层只做参数校验与格式化。

import type { Agent, DshContext, ModelSelection, UserMessage } from './core/dsh-types.js'
import { extractTextContent } from './core/dsh-types.js'
import type { Failure } from './core/errors.js'
import { classifyError, failure } from './core/errors.js'
import { fail, ok } from './core/result.js'
import type { Result } from './core/result.js'
import { cleanTaskText, taskFingerprint } from './core/task-text.js'
import { oneLine, safeJsonParse } from './core/text.js'
import type { EffortMode, EffortTier, Plan, PlanState, QualityMode, SessionEntry, Subtask, TriageResult } from './core/types.js'
import { SCHEMA_VERSION } from './core/types.js'
import { callModel, modelSelectionOf } from './adapt/llm.js'
import type { ModelCallResult } from './adapt/llm.js'
import { Ledger } from './economy/usage.js'
import { judgeReport } from './exec/judge.js'
import type { JudgeFn } from './exec/judge.js'
import { runPlan } from './exec/scheduler.js'
import { createSubagentExecutor } from './exec/subagent.js'
import { buildRepairBrief } from './exec/repair.js'
import { buildSessionNotice, buildSubtaskBrief } from './plan/brief.js'
import { decomposeLocal, needsModelPlanning, normalizeModelPayload, plannerPrompt, shortenPaths } from './plan/decompose.js'
import type { DecomposeResult, DecomposeStrategy } from './plan/decompose.js'
import {
  chooseTierByExpectedValue,
  complexityScore,
  consensusTier,
  effortLineForPlan,
  effortPolicyFor,
  emptyEffortStats,
  isBorderline,
  normalizeEffortStats,
  recordOutcome,
  refineEfforts,
  startTierFor,
  tierOf,
} from './plan/effort.js'
import type { EffortPolicy, EffortStats, ReasoningEffort } from './plan/effort.js'
import { assessAmbiguity } from './plan/ambiguity.js'
import { DEFAULT_QUALITY_MODE, addNote, addUsage, createPlan, createRecord, isFinished, planProgress, refreshReady, setPlanState, summarizePlan } from './plan/plan.js'
import { pushNote } from './plan/state.js'
import { askClarification, generateQuestions, spliceAnswers, toAskQuestions } from './plan/ask.js'
import type { AskQuestion } from './plan/ask.js'
import { PlanStore } from './persist/store.js'
import { TriageCache } from './triage/cache.js'
import { assessTask } from './triage/classify.js'
import { isConfirmationText, isDiscussionOnly } from './triage/rules.js'
import type { TaskAssessment } from './triage/classify.js'

/* ── 一、对外类型（导出面与第五次重写逐字一致） ─────────────────────── */

export interface WorkplanConfig {
  autoTrigger?: boolean
  autoRun?: boolean
  cwd?: string
  maxConcurrency?: number
  maxRepairs?: number
  maxTokens?: number
  subtaskTimeoutMs?: number
  plannerTimeoutMs?: number
  storeDir?: string
  cacheFile?: string | null
  /** 按难度分配推理等级（默认 true）；false = 所有子任务都用 critical/max，复现旧行为 */
  adaptiveEffort?: boolean
  /** 边界任务是否允许问一次模型定档（默认 true）；false 只按规则定档，不多花调用 */
  effortSmart?: boolean
  /** 省钱模式（默认 false）：用户显式开启后降一档，关键档不降；这是唯一允许的降档途径 */
  economyMode?: boolean
  /** 质量目标（默认 balanced）：quality 0.95 / balanced 0.90 / economy 0.80，决定"多大把握才敢选便宜档" */
  qualityMode?: QualityMode
}

export interface PlanDecision {
  decision: 'skip' | 'plan'
  triage: TriageResult
  plan: Plan | null
  strategy: string
  note: string
}

export interface RunResult {
  state: PlanState
  done: number
  total: number
  blocked: string[]
  summary: string
  usage: Plan['usage']
}

export interface StatusView {
  planId: string
  state: PlanState
  progress: { done: number; total: number; percent: number; ready: number; blocked: number; waiting: number; skipped: number }
  usage: Plan['usage']
  budget: { maxTokens: number; reserveTokens: number }
  summary: string
  next: string[]
  pendingQuestions: string[]
  degradation: string | null
}

export interface ControlResult {
  planId: string
  action: string
  state: PlanState
  note: string
  newPlanId: string | null
}

export interface UiPlanRow {
  planId: string
  sessionId: string | null
  task: string
  state: PlanState
  done: number
  total: number
  updatedAt: number
  legacy?: boolean
}

/* ── 二、模块级常量与小工具 ──────────────────────────────────────────── */

/** 质量目标只认三个值；写错配置一律回落默认（balanced）由调用方兜底 */
export function readQualityMode(value: unknown): QualityMode | null {
  return value === 'quality' || value === 'balanced' || value === 'economy' ? value : null
}

/**
 * 与调度模块（src/exec/scheduler.ts）的 9.1.0 契约：deps 里带档位策略与难度账单。
 * scheduler 侧全部声明为可选字段，缺省退回 DEFAULT_EFFORT_POLICY / 空账单；
 * 这里用独立接口收拢，避免两个文件并行落地时互相卡编译。
 */
interface SchedulerEffortDeps {
  effortPolicy: EffortPolicy
  adaptiveEffort: boolean
  effortStats: EffortStats
}

/** 记账口径（契约 §1.5 固定）：record.effortUsed（推理等级）→ 这次实际按哪一档花的钱 */
const USED_EFFORT_TO_TIER: Readonly<Record<string, EffortTier>> = {
  low: 'light',
  high: 'heavy',
  max: 'critical',
}

export function tierFromEffortUsed(used: string | null | undefined): EffortTier | null {
  if (!used) return null
  return USED_EFFORT_TO_TIER[used] ?? null
}

/** 契约 §1.7：评审也分档——轻任务 low 够用，重/关键任务 high 足够（深度靠证据门禁，不靠长空话） */
function judgeEffortFor(subtask: Subtask): ReasoningEffort {
  return tierOf(subtask) === 'light' ? 'low' : 'high'
}

/** 计划状态分档：还"活着"的状态（重启后要接回来） vs 终态（必须让位） */
const TERMINAL_PLAN_STATES: ReadonlySet<PlanState> = new Set<PlanState>(['done', 'cancelled'])
const RESUMABLE_PLAN_STATES: ReadonlySet<PlanState> = new Set<PlanState>(['draft', 'awaiting-confirm', 'ready', 'running', 'paused', 'blocked'])
/** 子任务在途状态：宿主重启或用户暂停时，这些必须如实标成 skipped，不能永远挂在"在跑" */
const IN_FLIGHT_SUBTASK_STATES: ReadonlySet<string> = new Set<string>(['running', 'judging', 'repairing'])

function isInFlight(state: string): boolean {
  return IN_FLIGHT_SUBTASK_STATES.has(state)
}

/** 状态推进：迁移表拒绝时按"直接置位"兜底（老计划 / 异常状态不许挡路） */
function forcePlanState(plan: Plan, state: PlanState, note: string): void {
  if (!setPlanState(plan, state, note).ok) plan.state = state
}

/** 档位的中文单字：备注与界面都用这三个字，不再另造一套口径 */
const TIER_LABEL: Readonly<Record<EffortTier, string>> = { light: '轻', heavy: '重', critical: '关键' }

/**
 * 备注里那句"起跑档/计划档"：
 * 起跑档 = 第一次派活用的档（省 token），计划档 = 这次计划允许的最高档（失败可升一档但不超它）。
 * 同一种组合只报一次个数，子任务再多也不会把备注刷成一行行清单。
 */
function startTierLine(subtasks: readonly Subtask[]): string {
  if (subtasks.length === 0) return ''
  const pairs = new Map<string, number>()
  for (const subtask of subtasks) {
    const planned = subtask.effortTier ?? 'heavy'
    const start = subtask.effortStartTier ?? planned
    const key = `${TIER_LABEL[start]}→${TIER_LABEL[planned]}`
    pairs.set(key, (pairs.get(key) ?? 0) + 1)
  }
  const parts = [...pairs.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([key, count]) => `${key} ${count} 个`)
  return `起跑档/计划档：${parts.join('；')}`
}

/** 模型回答的统一适配形态：会诊、提问、拆解、补票、评审都按这一种口子收 */
type ModelAnswer = { ok: true; text: string } | { ok: false; error: Failure }

interface ModelRequestOptions {
  purpose: string
  maxTokens?: number
  timeoutMs?: number
  expectJson?: boolean
  signal?: AbortSignal | undefined
  reasoningEffort?: ReasoningEffort
}

/** 触发载荷（与宿主 agent/pre-step 的字段一一对应，公开签名不变） */
interface PreStepTriggerPayload {
  agent?: Agent
  messages?: readonly UserMessage[]
  modelSelection?: Readonly<ModelSelection>
  signal?: AbortSignal
}

/** 过闸之后的这一回合：谁、在哪个会话、说了什么（清洗后） */
interface AdmittedTurn {
  agent: Agent
  sessionId: string
  messageId: string | null
  text: string
}

/** 一次模型拆解的全部产出（拆解定稿后不再回头改） */
interface Decomposition {
  subtasks: Subtask[]
  strategy: DecomposeStrategy
  intent: string
  warnings: string[]
  degradation: string | null
  planningUsage: ModelCallResult | null
}

/* ── 三、真人消息的挑选与摘要校验 ────────────────────────────────────── */

/** 取最后一条"真人"消息：来源标签必须是 user；缺标签时只接受不像信封的文本 */
export function latestUserMessage(messages: readonly UserMessage[] | undefined): { id: string | null; text: string } | null {
  if (!Array.isArray(messages)) return null
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (!message || message.role !== 'user') continue
    const text = extractTextContent(message.content).trim()
    if (!text) continue
    const source = message.source
    if (source && typeof source.kind === 'string') {
      if (source.kind !== 'user') continue
    } else if (/^<(?:goal|system-reminder|available_skills)/i.test(text) || /^Agent .* sent a message/i.test(text)) {
      continue
    }
    return { id: typeof message.id === 'string' ? message.id : null, text }
  }
  return null
}

/** 校验模型给的一句话概括：出现任务里没有的数字/日期（幻觉）就丢弃，改用任务原文 */
function safeIntent(value: string, task: string): string {
  const clean = value.trim()
  if (!clean) return oneLine(task, 60)
  const tokens = clean.match(/\d{4}\s*年|\d{1,2}\s*月\s*\d{1,2}\s*日|\d+(?:\.\d+)?/g) ?? []
  const flatTask = task.replace(/\s+/g, '')
  const invented = tokens.some((token) => !flatTask.includes(token.replace(/\s+/g, '')))
  return invented ? oneLine(task, 60) : clean.slice(0, 80)
}

/** 短消息里这些只是寒暄，不能当成对计划的补充 */
const PURE_SMALL_TALK = /^(你好|您好|谢谢|多谢|好的|ok|收到)[\s!！。.]*$/i

/* ── 四、总服务 ──────────────────────────────────────────────────────── */

export class WorkplanService {
  private readonly store: PlanStore
  private readonly cache: TriageCache
  private readonly active = new Map<string, Plan>()
  private readonly running = new Map<string, Promise<Result<RunResult, Failure>>>()
  private readonly aborts = new Map<string, AbortController>()
  private readonly seen = new Map<string, number>()
  /** 每个会话最近 3 条用户消息：只作语义判定的语境参考 */
  private readonly recent = new Map<string, string[]>()

  constructor(
    private readonly ctx: DshContext,
    private readonly config: WorkplanConfig = {},
  ) {
    this.store = new PlanStore({ ...(config.storeDir ? { dir: config.storeDir } : {}) })
    this.cache = new TriageCache({ ...(config.cacheFile !== undefined ? { file: config.cacheFile } : {}) })
    this.recoverInterrupted()
  }

  // ————————————————————————— 启动恢复 —————————————————————————

  /** 宿主重启 / 插件重载：在途子任务如实标 skipped，running 计划退回 paused，绝不假装还在跑 */
  private recoverInterrupted(): void {
    for (const row of this.store.list()) {
      if (row.legacy) continue
      const loaded = this.store.load(row.planId)
      if (!loaded.ok) continue
      const plan = loaded.value
      let touched = false
      for (const subtask of plan.subtasks) {
        const record = plan.records[subtask.id]
        if (record && isInFlight(record.state)) {
          record.state = 'skipped'
          record.finishedAt = Date.now()
          touched = true
        }
      }
      if (plan.state === 'running' && setPlanState(plan, 'paused', '宿主重启或插件重载：上次执行被中断，已标记为暂停').ok) {
        touched = true
      }
      if (touched) this.store.save(plan)
      if (RESUMABLE_PLAN_STATES.has(plan.state)) this.active.set(plan.planId, plan)
    }
  }

  // ————————————————————————— 会话状态 —————————————————————————

  private sessionEntry(sessionId: string): SessionEntry {
    const state = this.store.sessionState()
    return (
      state.sessions[sessionId] ?? {
        handledMessageIds: [],
        currentPlanId: null,
        fingerprinedAt: {},
        updatedAt: Date.now(),
      }
    )
  }

  private mutateSession(sessionId: string, patch: (entry: SessionEntry) => void): void {
    const state = this.store.sessionState()
    const entry = state.sessions[sessionId] ?? { handledMessageIds: [], currentPlanId: null, fingerprinedAt: {}, updatedAt: 0 }
    patch(entry)
    entry.updatedAt = Date.now()
    state.sessions[sessionId] = entry
    this.store.saveSessionState(state)
  }

  private hasHandled(sessionId: string, messageId: string): boolean {
    return this.sessionEntry(sessionId).handledMessageIds.includes(messageId)
  }

  /** 已处理消息记账：只留最近 200 条，文件不无限膨胀 */
  private markHandled(sessionId: string, messageId: string): void {
    if (!messageId) return
    this.mutateSession(sessionId, (entry) => {
      entry.handledMessageIds.push(messageId)
      if (entry.handledMessageIds.length > 200) entry.handledMessageIds.splice(0, entry.handledMessageIds.length - 200)
    })
  }

  /** 只有"活着"的计划才算当前计划；done/cancelled 必须让位，否则新任务会被当成"补充"吞掉 */
  private currentPlanFor(sessionId: string): Plan | null {
    const state = this.sessionEntry(sessionId)
    if (state.currentPlanId) {
      const registered = state.currentPlanId
      const inMemory = this.active.get(registered)
      let candidate: Plan | null = inMemory ?? null
      if (!candidate) {
        const loaded = this.store.load(registered)
        candidate = loaded.ok ? loaded.value : null
      }
      if (candidate) {
        if (TERMINAL_PLAN_STATES.has(candidate.state)) {
          const stale = candidate
          this.mutateSession(sessionId, (entry) => {
            if (entry.currentPlanId === stale.planId) entry.currentPlanId = null
          })
        } else {
          this.active.set(candidate.planId, candidate)
          return candidate
        }
      }
    }
    const live = this.store.liveForSession(sessionId).find((row) => row.state !== 'draft')
    if (!live) return null
    const loaded = this.store.load(live.planId)
    if (!loaded.ok) return null
    this.active.set(loaded.value.planId, loaded.value)
    return loaded.value
  }

  // ————————————————————————— 模型调用 —————————————————————————

  private selectionOf(agent: Agent | undefined, payloadSelection?: Readonly<ModelSelection>): ModelSelection | null {
    if (payloadSelection && payloadSelection.provider && payloadSelection.model) return payloadSelection as ModelSelection
    return modelSelectionOf(agent)
  }

  /**
   * 一次文本调用。reasoningEffort 只改"这次用多深的脑子"，不改用户选的模型：
   * 模型选择是用户的账，推理等级是本插件按任务难度省的钱。
   */
  private async invokeModel(
    selection: ModelSelection,
    prompt: string,
    options: ModelRequestOptions,
  ): Promise<Result<ModelCallResult, Failure>> {
    const target: ModelSelection = options.reasoningEffort
      ? { ...selection, reasoningEffort: options.reasoningEffort }
      : { ...selection }
    return callModel({
      ctx: this.ctx,
      selection: target,
      prompt,
      maxTokens: options.maxTokens ?? 800,
      timeoutMs: options.timeoutMs ?? 30_000,
      expectJson: options.expectJson ?? false,
      purpose: options.purpose,
      ...(options.signal ? { signal: options.signal } : {}),
    })
  }

  /** Result → 会诊/提问模块要的 {ok,text} | {ok:false,error} 形态 */
  private async answerFrom(selection: ModelSelection, prompt: string, options: ModelRequestOptions): Promise<ModelAnswer> {
    const answer = await this.invokeModel(selection, prompt, options)
    return answer.ok ? { ok: true, text: answer.value.text } : { ok: false, error: answer.error }
  }

  /** Result → 只要正文的成功形态（补票模块要的是 Result<string, Failure>） */
  private async textFrom(selection: ModelSelection, prompt: string, options: ModelRequestOptions): Promise<Result<string, Failure>> {
    const answer = await this.invokeModel(selection, prompt, options)
    return answer.ok ? ok(answer.value.text) : fail(answer.error)
  }

  // ————————————————————————— 档位策略 —————————————————————————

  /** 计划级策略：uniform 或全局关闭 → 不自适应；省钱模式只降一档且关键档不降 */
  private effortPolicyFor(mode: EffortMode, economy: boolean): EffortPolicy {
    return effortPolicyFor(this.config.adaptiveEffort !== false && mode !== 'uniform', economy, this.config.effortSmart !== false)
  }

  /** 执行期读计划里的模式（旧计划没有字段 → 按 adaptive，契约 §2） */
  private effortPolicyOfPlan(plan: Plan): EffortPolicy {
    const mode: EffortMode = plan.effortMode === 'uniform' ? 'uniform' : 'adaptive'
    const economy = plan.economyMode !== undefined ? plan.economyMode === true : this.config.economyMode === true
    return this.effortPolicyFor(mode, economy)
  }

  /** 质量目标：入参 > 计划 > 插件配置 > 默认（balanced） */
  private qualityModeOf(value?: QualityMode): QualityMode {
    return readQualityMode(value) ?? readQualityMode(this.config.qualityMode) ?? DEFAULT_QUALITY_MODE
  }

  /**
   * 逐个子任务定档（本版核心，口径只在"起跑档"这一点上新增）：
   *   hint = 拆解模型顺手给的建议 → 共识档（规则 / 模型 / 风险下限向上取整）
   *   → 期望值选档（成功率 ≥ 质量目标且花费最低）
   *   → 起跑档：从风险下限往上找"成功率 ≥ 85%"的最低档，且不超过计划档（契约 §4）
   *   → 写回七件套：计划档、起跑档、共识档、把握、花费、来源、理由。
   *
   * 起跑档为什么单独算：模型可以"先按便宜档跑"，跑不动再由调度按失败分型升一档；
   * 计划档仍是这次允许的最高档，升档不会越过它（钱的上限不变，只把首跑变便宜）。
   * 对照模式（uniform）与全局关自适应时，起跑档必须 = 计划档：A/B 对照组要的就是"每步都按最高档跑"，
   * 若起跑档被历史账单压低，对照组就退化成实验组，历史样本一多结论就会歪。
   */
  private settleTiers(input: {
    subtasks: readonly Subtask[]
    mode: EffortMode
    qualityMode: QualityMode
    policy: EffortPolicy
    economy: boolean
    stats: EffortStats
  }): void {
    // uniform（A/B 对照）或全局关闭自适应：统一关键档，跳过期望值（契约 §1.3 最后一条）
    const uniform = input.mode === 'uniform' || !input.policy.enabled
    for (const subtask of input.subtasks) {
      const consensus = consensusTier(subtask, subtask.effortHint ?? null, input.policy)
      const decision = chooseTierByExpectedValue({
        subtask,
        consensus: consensus.tier,
        qualityMode: input.qualityMode,
        stats: input.stats,
        economy: input.economy,
        uniform,
      })
      const planned = decision.tier
      const startTier = uniform ? planned : startTierFor(subtask, input.policy, input.stats, planned)
      const reason = !input.policy.enabled && input.mode !== 'uniform' ? '自适应已关闭：统一关键档' : decision.reason

      subtask.effortTier = planned
      subtask.effortStartTier = startTier
      subtask.effortConsensus = consensus.tier
      subtask.effortConfidence = decision.probability
      subtask.effortCost = decision.cost
      subtask.effortSource = decision.source
      subtask.effortReason = `${consensus.votes}；${reason}`
    }
  }

  // ————————————————————————— 难度记账 —————————————————————————

  /** 读历史记账（文件不存在 → 空档案）：校准只影响未来计划，不影响这次已经发生的事 */
  private readLedger(): EffortStats {
    try {
      return normalizeEffortStats(this.store.loadEffortStats())
    } catch (error) {
      // 读档失败按"没有历史"处理：历史只影响未来计划，绝不挡这次的活
      this.ctx.logger?.warn?.(`[workplan] 难度记账读取失败：${classifyError(error).message}`)
      return emptyEffortStats()
    }
  }

  /** 写回记账档案（一次执行只写一次）；失败只告警：不许因为记账写不进去改变计划结果 */
  private writeLedger(stats: EffortStats): void {
    try {
      const saved = this.store.saveEffortStats(stats)
      if (!saved.ok) this.ctx.logger?.warn?.(`[workplan] 难度记账写入失败：${saved.error.publicMessage}`)
    } catch (error) {
      this.ctx.logger?.warn?.(`[workplan] 难度记账写入异常：${classifyError(error).message}`)
    }
  }

  /**
   * 跑完之后记账：每个"这一轮真的执行过"的子任务记一笔。
   * 只认本轮派过活的（attempts 比开跑前多）——暂停再续跑时，上一轮已经做完的子任务
   * 结果还留在记录里，不能重复记账，否则历史成功率会被同一件事反复加权。
   * 只认判过分的（done/blocked）——用户取消/暂停导致的中断不是"难度档失败"，
   * 记进去会把账算歪（契约 §1.5 的本意是"真实成败"，不是"没跑完"）。
   * success = 机器核验通过 且 评审通过（两条都过才算成功，避免"看起来做了"混进成功率）。
   * 键 = (任务类型, 实际档 − 共识档)，差距向上/向下都夹在 −2..+2。
   * 返回记账条数（0 表示这一轮没有可记的结果，就不写盘）。
   */
  private bookOutcomes(plan: Plan, beforeAttempts: ReadonlyMap<string, number>): number {
    let stats = this.readLedger()
    let recorded = 0
    for (const subtask of plan.subtasks) {
      const record = plan.records[subtask.id]
      if (!record?.effortUsed) continue
      if (record.attempts <= (beforeAttempts.get(subtask.id) ?? 0)) continue
      if (record.state !== 'done' && record.state !== 'blocked') continue
      const usedTier = tierFromEffortUsed(record.effortUsed)
      if (!usedTier) continue
      const success = record.verify?.passed === true && record.judge?.passed === true
      const consensus = subtask.effortConsensus ?? subtask.effortTier ?? 'heavy'
      stats = recordOutcome(stats, subtask.kind, consensus, usedTier, success)
      recorded += 1
    }
    if (recorded > 0) this.writeLedger(stats)
    return recorded
  }

  // ————————————————————————— 自动触发 —————————————————————————

  async onPreStep(payload: PreStepTriggerPayload, next: () => Promise<unknown>): Promise<unknown> {
    try {
      await this.maybeAutoPlan(payload)
    } catch (error) {
      const classified = classifyError(error)
      this.ctx.logger?.warn?.(`[workplan] 自动触发失败：${classified.message}`)
    }
    return next()
  }

  /** 第一道闸：自动触发开关、来源会话、父子关系、真人消息 —— 任何一条不满足就什么都不做 */
  private admitTurn(payload: PreStepTriggerPayload): AdmittedTurn | null {
    if (this.config.autoTrigger === false) return null
    const agent = payload.agent
    const sessionId = agent?.session?.id
    if (!agent || !sessionId) return null
    if (agent.session?.header?.parentSession || agent.session?.header?.origin === 'subagent') return null
    const message = latestUserMessage(payload.messages)
    if (!message?.text) return null
    return { agent, sessionId, messageId: message.id, text: cleanTaskText(message.text).trim() }
  }

  /** 极短消息：正常跳过；但计划正"待确认"时，短确认语（同意/好的）必须当作回答吸收 */
  private absorbShortMessage(turn: AdmittedTurn): void {
    const waiting = this.currentPlanFor(turn.sessionId)
    if (waiting && waiting.state === 'awaiting-confirm' && isConfirmationText(turn.text)) {
      this.harvestConfirmation(waiting, turn.text, turn.agent)
      this.markHandled(turn.sessionId, turn.messageId ?? '')
    }
  }

  /**
   * 第二道闸：讨论/提问/确认的消息不建计划；同一条消息只处理一次；
   * 已有活计划时，这条消息按"对计划的确认/补充"处理。
   * 返回 true 表示可以继续走建计划流程。
   */
  private claimTurn(turn: AdmittedTurn): boolean {
    if (isDiscussionOnly(turn.text)) return false
    const seenKey = `${turn.sessionId}::${turn.messageId ?? turn.text.slice(0, 32)}`
    const now = Date.now()
    if (this.seen.has(seenKey) && now - (this.seen.get(seenKey) ?? 0) < 30 * 60 * 1000) return false
    this.seen.set(seenKey, now)
    if (turn.messageId && this.hasHandled(turn.sessionId, turn.messageId)) return false
    const livePlan = this.currentPlanFor(turn.sessionId)
    if (!livePlan) return true
    this.harvestConfirmation(livePlan, turn.text, turn.agent)
    this.markHandled(turn.sessionId, turn.messageId ?? '')
    return false
  }

  private async maybeAutoPlan(payload: PreStepTriggerPayload): Promise<void> {
    const turn = this.admitTurn(payload)
    if (!turn) return
    if (turn.text.length < 4) {
      this.absorbShortMessage(turn)
      return
    }
    if (!this.claimTurn(turn)) return

    const selection = this.selectionOf(turn.agent, payload.modelSelection)
    if (!selection) return

    const context = (this.recent.get(turn.sessionId) ?? []).slice(-3).join('\n---\n')
    this.pushRecent(turn.sessionId, turn.text)
    const assessment = await this.consult(turn.text, context, selection, payload.signal)
    this.cache.persist()

    // 语义意图：讨论/确认/插件讨论一律不建计划（模型判定，规则闸门之上再加一道）
    if (this.blockedByIntent(assessment)) {
      this.markHandled(turn.sessionId, turn.messageId ?? '')
      return
    }

    let pendingQuestions: string[] = []
    let finalText = turn.text
    if (assessment.intent.kind === 'ask') {
      const questions = await this.collectQuestions(turn.text, assessment, selection, payload.signal)
      pendingQuestions = questions.map((item) => item.question)

      const asked = await askClarification({
        ctx: this.ctx,
        agent: turn.agent,
        questions,
        ...(payload.signal ? { signal: payload.signal } : {}),
      })
      if (!asked.ok) {
        // 提问卡片这条路走不通：照样建计划，但停在待确认，把问题留给对话回答
        const created = await this.planTask({
          sessionId: turn.sessionId,
          agent: turn.agent,
          task: turn.text,
          mode: 'auto',
          assessment: {
            triage: assessment.triage,
            intent: { kind: 'ask', questions: pendingQuestions, reason: assessment.intent.reason, source: assessment.intent.source },
            questions,
            source: assessment.source,
          },
          pendingQuestions,
          sourceMessageId: turn.messageId,
          selection,
        })
        if (created.ok && created.value.plan) this.markHandled(turn.sessionId, turn.messageId ?? '')
        return
      }
      finalText = spliceAnswers(turn.text, questions, asked.answers)
      pendingQuestions = []
    }

    const created = await this.planTask({
      sessionId: turn.sessionId,
      agent: turn.agent,
      task: finalText,
      mode: 'auto',
      assessment: {
        triage: assessment.triage,
        intent: { kind: 'clear', questions: [], reason: assessment.intent.reason, source: assessment.intent.source },
        questions: [],
        source: assessment.source,
      },
      pendingQuestions,
      sourceMessageId: turn.messageId,
      selection,
    })
    this.markHandled(turn.sessionId, turn.messageId ?? '')
    if (!created.ok || !created.value.plan) return

    const plan = created.value.plan
    if (this.config.autoRun === false || assessment.source === 'fallback' || pendingQuestions.length > 0) {
      addNote(plan, pendingQuestions.length > 0 ? '等待用户确认，未自动执行' : '已建计划，未自动执行（模型不可用或自动执行被关闭）')
      this.store.save(plan)
      return
    }
    addNote(plan, '已自动开始执行（可用 dsh_workplan_control hold 暂停）')
    this.store.save(plan)
    void this.runPlanFor({ sessionId: turn.sessionId, planId: plan.planId, agent: turn.agent, mode: 'async' })
  }

  /** 语义判定是否会拦下这条消息：模型说不是任务、意图是 meta/ignore、或难易判成 simple */
  private blockedByIntent(assessment: TaskAssessment): boolean {
    if (assessment.intentKind && assessment.intentKind !== 'task') return true
    if (assessment.intent.kind === 'meta' || assessment.intent.kind === 'ignore') return true
    return assessment.triage.kind === 'simple'
  }

  /** 会诊：一次 low 档调用；把握不足时由 assessTask 自己发起 callModelHigh 二次研判（高档） */
  private async consult(
    text: string,
    context: string,
    selection: ModelSelection,
    signal: AbortSignal | undefined,
  ): Promise<TaskAssessment> {
    return assessTask(text, {
      cache: this.cache,
      modelKey: `${selection.provider}/${selection.model}`,
      ...(context ? { context } : {}),
      callModelHigh: (prompt) =>
        this.answerFrom(selection, prompt, {
          maxTokens: 4_096,
          timeoutMs: 40_000,
          expectJson: true,
          purpose: 'assess-second',
          reasoningEffort: 'high',
          signal,
        }),
      callModel: (prompt) =>
        this.answerFrom(selection, prompt, {
          maxTokens: 4_096,
          timeoutMs: 40_000,
          expectJson: true,
          purpose: 'assess',
          reasoningEffort: 'low',
          signal,
        }),
    })
  }

  /** 问题清单：优先用会诊给的；没有就让模型生成；再没有就用本地歧义分析兜底 */
  private async collectQuestions(
    text: string,
    assessment: TaskAssessment,
    selection: ModelSelection,
    signal: AbortSignal | undefined,
  ): Promise<AskQuestion[]> {
    if (assessment.questions.length > 0) return assessment.questions
    const generated = await generateQuestions({
      task: text,
      callModel: (prompt) =>
        this.answerFrom(selection, prompt, {
          maxTokens: 3_072,
          timeoutMs: 40_000,
          expectJson: true,
          purpose: 'questions',
          reasoningEffort: 'low',
          signal,
        }),
    })
    if (generated.questions.length > 0) return generated.questions
    return toAskQuestions(assessAmbiguity(text).questions)
  }

  // ————————————————————————— 吸收用户确认 —————————————————————————

  /**
   * 已有活计划时，后续真人消息按"对计划的确认/补充"处理：
   *   - 计划在"待确认"：这条消息就是回答，按原问题顺序拼回任务，清空问题并继续跑；
   *   - 计划已就绪/在跑/暂停：把短的补充并进任务（后续任务书会用到），不重复提问。
   */
  private harvestConfirmation(plan: Plan, text: string, agent: Agent): void {
    const clean = text.trim()
    if (!clean || clean.length > 400) return
    if (TERMINAL_PLAN_STATES.has(plan.state)) return
    if (plan.task.includes(clean)) return

    if (plan.pendingQuestions.length > 0) {
      const questions = [...plan.pendingQuestions]
      plan.task = spliceAnswers(plan.task, questions, [clean])
      plan.taskSummary = oneLine(plan.task, 200)
      plan.pendingQuestions = []
      forcePlanState(plan, 'ready', '用户已确认，问题清单清空')
      refreshReady(plan)
      addNote(plan, `已吸收用户确认：${oneLine(clean, 80)}`)
      this.store.save(plan)
      this.active.set(plan.planId, plan)
      if (this.config.autoRun !== false && plan.triage.source !== 'fallback') {
        void this.runPlanFor({
          sessionId: plan.sessionId ?? agent.session?.id ?? '',
          planId: plan.planId,
          agent,
          mode: 'async',
        })
      }
      return
    }

    if (clean.length <= 200 && !PURE_SMALL_TALK.test(clean)) {
      plan.task = `${plan.task}\n\n【用户补充确认·追加】\n${clean}`
      plan.taskSummary = oneLine(plan.task, 200)
      addNote(plan, `已吸收用户补充：${oneLine(clean, 80)}`)
      this.store.save(plan)
      this.active.set(plan.planId, plan)
    }
  }

  // ————————————————————————— 建计划 —————————————————————————

  async planTask(input: {
    sessionId: string
    agent?: Agent
    task: string
    mode?: 'auto' | 'force'
    assessment?: TaskAssessment
    pendingQuestions?: string[]
    sourceMessageId?: string | null
    selection?: ModelSelection | null
    /** 对照模式：uniform=全部 critical（复现旧行为，用于 A/B）；默认 adaptive */
    effortMode?: EffortMode
    /** 本计划是否开启省钱模式（用户显式要求）；缺省用插件配置 */
    economyMode?: boolean
    /** 本计划的质量目标（quality/balanced/economy）；缺省用插件配置（默认 balanced） */
    qualityMode?: QualityMode
  }): Promise<Result<PlanDecision, Failure>> {
    const text = cleanTaskText(String(input.task ?? '')).trim()
    if (!text) return fail(failure('CONFIG_INVALID', '任务内容是空的'))
    if (text.length > 8_000) return fail(failure('CONFIG_INVALID', '任务描述超过 8000 字，请精简后再试'))
    const mode = input.mode ?? 'auto'
    const fingerprint = taskFingerprint(text)

    const existing = this.findSameLivePlan(input.sessionId, fingerprint)
    if (existing) return ok(existing)

    // 档位/质量目标/省钱模式在建计划时定死，后面拆解/定档/执行都读这一份（预算永远不改档）
    const effortMode: EffortMode = input.effortMode === 'uniform' ? 'uniform' : 'adaptive'
    const economyMode = input.economyMode !== undefined ? input.economyMode === true : this.config.economyMode === true
    const qualityMode = this.qualityModeOf(input.qualityMode)
    const effortPolicy = this.effortPolicyFor(effortMode, economyMode)

    const selection = input.selection ?? this.selectionOf(input.agent)
    const assessment = input.assessment ?? (await this.assessForPlan(text, mode, selection))

    if (mode !== 'force' && assessment.triage.kind === 'simple') {
      return ok({ decision: 'skip', triage: assessment.triage, plan: null, strategy: 'none', note: '简单任务：插件不参与执行' })
    }

    const local = decomposeLocal(text)
    const decomposition = await this.decomposeTask(text, local, selection)

    // 拆解定稿 → （可选）边界任务补模型票 → 逐个子任务期望值选档 + 起跑档
    const effortNotes: string[] = []
    if (effortMode !== 'uniform' && effortPolicy.enabled && effortPolicy.smart && selection) {
      effortNotes.push(...(await this.refineBorderline(decomposition.subtasks, effortPolicy, selection)))
    }
    this.settleTiers({
      subtasks: decomposition.subtasks,
      mode: effortMode,
      qualityMode,
      policy: effortPolicy,
      economy: economyMode,
      stats: this.readLedger(),
    })
    // 计划花费 = 每个子任务期望值选档给出的花费之和（不另算一套口径）
    const estimatedCost = decomposition.subtasks.reduce((sum, item) => sum + (item.effortCost ?? 0), 0)

    // 档位模式、质量目标与预估花费随计划一起落档（createPlan 负责默认值与校验，单一事实来源）
    const plan = createPlan({
      task: text,
      intent: decomposition.intent,
      taskSummary: oneLine(cleanTaskText(text), 200),
      subtasks: decomposition.subtasks,
      triage: assessment.triage,
      sessionId: input.sessionId,
      sourceMessageId: input.sourceMessageId ?? null,
      fingerprint,
      cwd: this.resolveCwd(input.agent),
      pendingQuestions: input.pendingQuestions ?? [],
      degradation: decomposition.degradation,
      effortMode,
      qualityMode,
      economyMode,
      estimatedCost,
      ...(this.config.maxTokens ? { budget: { maxTokens: Math.max(2_000, this.config.maxTokens) } } : {}),
    })

    if (decomposition.planningUsage) {
      addUsage(plan, {
        requests: decomposition.planningUsage.requests,
        inputTokens: decomposition.planningUsage.usage.inputTokens,
        outputTokens: decomposition.planningUsage.usage.outputTokens,
        cacheReadTokens: decomposition.planningUsage.usage.cacheReadTokens,
        cacheWriteTokens: decomposition.planningUsage.usage.cacheWriteTokens,
      })
    }
    addNote(plan, `拆解策略：${decomposition.strategy}；子任务 ${decomposition.subtasks.length} 个`)
    addNote(plan, effortLineForPlan(decomposition.subtasks))
    const startLine = startTierLine(decomposition.subtasks)
    if (startLine) addNote(plan, startLine)
    for (const note of effortNotes) addNote(plan, note)
    for (const note of local.notes) addNote(plan, note)
    for (const warning of decomposition.warnings) addNote(plan, warning)
    for (const note of assessAmbiguity(text).notes) addNote(plan, note)
    // 只预警、不降档：钱不够就跑到那一步暂停问用户（契约 §1.7）
    const overBudgetAt = Math.floor(plan.budget.maxTokens * 0.9)
    if (estimatedCost > overBudgetAt) {
      addNote(plan, `预计花费 ${estimatedCost} 超过预算 90%，可能中途暂停`)
    }
    if (plan.pendingQuestions.length > 0) {
      forcePlanState(plan, 'awaiting-confirm', `等待用户确认 ${plan.pendingQuestions.length} 个问题`)
    } else {
      forcePlanState(plan, 'ready', '计划已就绪')
    }
    this.store.save(plan)
    this.active.set(plan.planId, plan)
    this.mutateSession(input.sessionId, (entry) => {
      entry.currentPlanId = plan.planId
    })
    this.store.appendEvent(plan.planId, {
      kind: 'plan-created',
      strategy: decomposition.strategy,
      triage: assessment.triage.kind,
      degradation: decomposition.degradation,
      effortMode,
      economyMode,
      qualityMode,
      estimatedCost,
    })

    return ok({
      decision: 'plan',
      triage: assessment.triage,
      plan,
      strategy: decomposition.strategy,
      note: `已建计划 ${plan.planId}，共 ${plan.subtasks.length} 个子任务`,
    })
  }

  /** 同一任务已有活计划 → 直接复用，不重复建（返回的 decision 交给调用方原样回传） */
  private findSameLivePlan(sessionId: string, fingerprint: string): PlanDecision | null {
    for (const row of this.store.liveForSession(sessionId)) {
      const loaded = this.store.load(row.planId)
      if (!loaded.ok) continue
      if (loaded.value.fingerprint !== fingerprint) continue
      this.active.set(loaded.value.planId, loaded.value)
      return {
        decision: 'plan',
        triage: loaded.value.triage,
        plan: loaded.value,
        strategy: 'existing',
        note: `同一任务已有活计划 ${loaded.value.planId}，不重复建`,
      }
    }
    return null
  }

  /** 会诊兜底：force 模式不花调用直接给"复杂"；其余模式走规则+模型会诊 */
  private async assessForPlan(text: string, mode: 'auto' | 'force', selection: ModelSelection | null): Promise<TaskAssessment> {
    if (mode === 'force') {
      return {
        triage: { kind: 'complex', confidence: 1, reason: '用户要求直接建计划', source: 'explicit' },
        intent: { kind: 'clear', questions: [], reason: '强制建计划', source: 'fallback' },
        questions: [],
        source: 'rule',
      }
    }
    return assessTask(text, {
      cache: this.cache,
      modelKey: selection ? `${selection.provider}/${selection.model}` : 'unknown',
      ...(selection
        ? {
            callModel: (prompt: string) =>
              this.answerFrom(selection, prompt, {
                maxTokens: 4_096,
                timeoutMs: 40_000,
                expectJson: true,
                purpose: 'assess',
                reasoningEffort: 'low',
              }),
          }
        : {}),
    })
  }

  /** 拆解定稿：模型优先（一次重试），失败退回本地规则；两种路径的降级说明逐字保留 */
  private async decomposeTask(text: string, local: DecomposeResult, selection: ModelSelection | null): Promise<Decomposition> {
    let subtasks: Subtask[] = [...local.subtasks]
    let strategy: DecomposeStrategy = local.strategy
    let intent = shortenPaths(text.replace(/\s+/g, ' ')).slice(0, 60)
    let degradation: string | null = null
    let warnings: string[] = []
    let planningUsage: ModelCallResult | null = null

    if (selection && needsModelPlanning(text, local)) {
      const answer = await this.invokeModel(selection, plannerPrompt(text), {
        maxTokens: 6_144,
        timeoutMs: this.config.plannerTimeoutMs ?? 60_000,
        expectJson: true,
        purpose: 'decompose',
        reasoningEffort: 'high',
      })
      if (answer.ok) {
        planningUsage = answer.value
        let normalized = normalizeModelPayload(safeJsonParse(answer.value.text), text)
        if (!normalized.ok) {
          const retry = await this.invokeModel(selection, plannerPrompt(text, normalized.error.message), {
            maxTokens: 6_144,
            timeoutMs: this.config.plannerTimeoutMs ?? 60_000,
            expectJson: true,
            purpose: 'decompose-retry',
            reasoningEffort: 'high',
          })
          if (retry.ok) normalized = normalizeModelPayload(safeJsonParse(retry.value.text), text)
        }
        if (normalized.ok) {
          subtasks = [...normalized.value.subtasks]
          strategy = 'model'
          intent = safeIntent(normalized.value.intent, text)
          warnings = normalized.value.warnings
          degradation = null
        } else {
          degradation = `模型拆解未通过（${normalized.error.publicMessage}），已退回本地规则拆解`
        }
      } else {
        degradation = `模型拆解不可用（${answer.error.publicMessage}），已退回本地规则拆解`
      }
    }

    if (strategy !== 'model' && degradation === null) degradation = local.degradation
    return { subtasks, strategy, intent, warnings, degradation, planningUsage }
  }

  /**
   * 边界补票：只补"没有模型票、且落在档位边界带"的任务；一次调用、low 档，失败只记备注。
   * 传的是同一批子任务对象（只是筛掉已有票的），所以补票直接写回原对象，不会覆盖拆解给的票。
   */
  private async refineBorderline(subtasks: Subtask[], policy: EffortPolicy, selection: ModelSelection): Promise<string[]> {
    const needHint = subtasks.filter((item) => !item.effortHint && isBorderline(complexityScore(item).score, policy))
    if (needHint.length === 0) return []
    const refined = await refineEfforts(needHint, {
      policy,
      callModel: (prompt: string) =>
        this.textFrom(selection, prompt, {
          maxTokens: 1_024,
          timeoutMs: 20_000,
          expectJson: true,
          purpose: 'refine-effort',
          reasoningEffort: 'low',
        }),
    })
    if (refined.error) return [`边界定档未生效（${refined.error.publicMessage}），已保持规则档`]
    if (refined.refined > 0) return [`边界任务由模型定档 ${refined.refined} 个`]
    return []
  }

  private pushRecent(sessionId: string, text: string): void {
    const list = this.recent.get(sessionId) ?? []
    list.push(text.slice(0, 200))
    if (list.length > 3) list.splice(0, list.length - 3)
    this.recent.set(sessionId, list)
  }

  private resolveCwd(agent: Agent | undefined): string {
    const session = agent?.session
    if (session) {
      try {
        const service = this.ctx.get('workingDirectory')
        const value = service?.get?.(session)
        if (typeof value === 'string' && value.trim()) return value.trim()
      } catch {
        // 继续用会话头兜底
      }
      const headerCwd = session.header?.cwd
      if (typeof headerCwd === 'string' && headerCwd.trim()) return headerCwd.trim()
    }
    return this.config.cwd ?? process.cwd()
  }

  private resolvePlan(sessionId: string, planId?: string): Result<Plan, Failure> {
    if (planId) {
      const inMemory = this.active.get(planId)
      if (inMemory) return ok(inMemory)
      const loaded = this.store.load(planId)
      if (loaded.ok) this.active.set(planId, loaded.value)
      return loaded
    }
    const current = this.currentPlanFor(sessionId)
    if (current) return ok(current)
    const latest = this.store.latestForSession(sessionId)
    if (!latest) return fail(failure('PLAN_NOT_FOUND', '当前会话还没有计划；请先调用 dsh_workplan_plan 建计划'))
    return this.store.load(latest.planId)
  }

  // ————————————————————————— 执行 —————————————————————————

  /** 评审闭包：机器核验事实 + 子任务 + 交卷声明进评审，调用用量记进计划账本 */
  private buildJudge(plan: Plan, selection: ModelSelection | null): JudgeFn {
    const ledger = new Ledger(plan)
    return async (subtask, report, verify) => {
      if (!selection) {
        return ok({ passed: false, score: 0, gaps: ['没有可用的会话模型，无法独立评审'], reason: '模型不可用' })
      }
      const effort = judgeEffortFor(subtask)
      return judgeReport(
        async (prompt) => {
          const answer = await this.invokeModel(selection, prompt, {
            maxTokens: 4_096,
            timeoutMs: 60_000,
            expectJson: true,
            purpose: 'judge',
            reasoningEffort: effort,
          })
          if (!answer.ok) return fail(answer.error)
          ledger.add({
            requests: answer.value.requests,
            inputTokens: answer.value.usage.inputTokens,
            outputTokens: answer.value.usage.outputTokens,
            cacheReadTokens: answer.value.usage.cacheReadTokens,
            cacheWriteTokens: answer.value.usage.cacheWriteTokens,
            estimatedTokens: 0,
          })
          return ok(answer.value.text)
        },
        { task: plan.task, subtask, report, verify },
      )
    }
  }

  /** 子任务任务书：上游已完成的小结 + 本轮缺口（返修时只补缺口） */
  private buildBrief(plan: Plan): (subtask: Subtask, gaps: readonly string[]) => string {
    return (subtask, gaps) => {
      const upstream = plan.subtasks
        .filter((item) => subtask.dependsOn.includes(item.id))
        .map((item) => `${item.id} ${item.title}：${oneLine(plan.records[item.id]?.report?.summary ?? '已完成', 120)}`)
      const brief = buildSubtaskBrief(subtask, {
        task: plan.task,
        taskSummary: plan.taskSummary,
        upstream,
        maxTokens: 900,
      })
      return gaps.length > 0 ? buildRepairBrief(brief, gaps) : brief
    }
  }

  async runPlanFor(input: {
    sessionId: string
    agent?: Agent
    planId?: string
    mode?: 'wait' | 'async'
    signal?: AbortSignal
  }): Promise<Result<RunResult, Failure>> {
    const resolved = this.resolvePlan(input.sessionId, input.planId)
    if (!resolved.ok) return fail(resolved.error)
    const plan = resolved.value

    if (plan.state === 'cancelled') return fail(failure('PLAN_STATE_INVALID', '计划已取消'))
    if (plan.state === 'awaiting-confirm') {
      return fail(failure('PLAN_NOT_READY', '计划还在等待用户确认', { detail: { questions: plan.pendingQuestions } }))
    }
    if (plan.state === 'done') return ok(this.doneResult(plan))
    const inFlight = this.running.get(plan.planId)
    if (inFlight) return inFlight

    if (!plan.cwd) {
      plan.cwd = this.resolveCwd(input.agent)
      this.store.save(plan)
    }
    const selection = this.selectionOf(input.agent)
    if (!selection) return fail(failure('MODEL_UNAVAILABLE', '当前会话没有可用的模型选择，无法执行计划'))

    // 执行期档位策略：旧计划没有字段按 adaptive；预算从不改档（只决定跑不跑）
    // effortStats 透传给调度：调度侧若要自行算"起跑档"（旧计划没有 effortStartTier），用的是这份账单
    const effortPolicy = this.effortPolicyOfPlan(plan)
    const effortDeps: SchedulerEffortDeps = {
      effortPolicy,
      adaptiveEffort: effortPolicy.enabled,
      effortStats: this.readLedger(),
    }

    const ledger = new Ledger(plan)
    const executor = createSubagentExecutor({
      ctx: this.ctx,
      parent: input.agent ?? ({ id: input.sessionId } as Agent),
      cwd: plan.cwd,
      ...(this.config.subtaskTimeoutMs !== undefined ? { timeoutMs: this.config.subtaskTimeoutMs } : {}),
    })

    const controller = new AbortController()
    this.aborts.set(plan.planId, controller)
    if (input.signal) {
      if (input.signal.aborted) controller.abort(input.signal.reason)
      else input.signal.addEventListener('abort', () => controller.abort(input.signal?.reason), { once: true })
    }

    if (plan.pendingQuestions.length > 0) {
      plan.pendingQuestions = []
      setPlanState(plan, 'ready', '用户已确认，问题清单清空')
      this.store.save(plan)
    }
    refreshReady(plan)
    // 记账基线：本轮开跑前每个子任务被派过几次活（用来区分"这一轮做的"和"上一轮做完的"）
    const beforeAttempts = new Map<string, number>(plan.subtasks.map((subtask) => [subtask.id, plan.records[subtask.id]?.attempts ?? 0]))

    const work = this.executePlan(plan, {
      sessionId: input.sessionId,
      agent: input.agent,
      selection,
      effortPolicy,
      effortDeps,
      ledger,
      executor,
      controller,
      beforeAttempts,
    })

    this.running.set(plan.planId, work)
    const mode = input.mode ?? 'wait'
    try {
      if (mode === 'async') {
        work.finally(() => this.running.delete(plan.planId))
        return ok({
          state: 'running',
          done: planProgress(plan).done,
          total: plan.subtasks.length,
          blocked: [],
          summary: '已在后台开始执行；用 dsh_workplan_status 查看进度',
          usage: plan.usage,
        })
      }
      return await work
    } finally {
      if (mode !== 'async') this.running.delete(plan.planId)
      if (this.aborts.get(plan.planId) === controller) this.aborts.delete(plan.planId)
    }
  }

  /** 一轮执行：调度 → 记账 → 落盘 → 事件 → 会话当前计划归位 */
  private async executePlan(
    plan: Plan,
    deps: {
      sessionId: string
      agent: Agent | undefined
      selection: ModelSelection
      effortPolicy: EffortPolicy
      effortDeps: SchedulerEffortDeps
      ledger: Ledger
      executor: ReturnType<typeof createSubagentExecutor>
      controller: AbortController
      beforeAttempts: ReadonlyMap<string, number>
    },
  ): Promise<Result<RunResult, Failure>> {
    const outcome = await runPlan(
      plan,
      {
        executor: deps.executor,
        judge: this.buildJudge(plan, deps.selection),
        verifyContext: { cwd: plan.cwd ?? this.resolveCwd(deps.agent), signal: deps.controller.signal, ignorePaths: [this.store.dir] },
        persist: (item) => {
          this.store.save(item)
        },
        ledger: deps.ledger,
        concurrency: this.config.maxConcurrency ?? 2,
        maxRepairs: this.config.maxRepairs ?? 1,
        buildBrief: this.buildBrief(plan),
        ...deps.effortDeps,
      },
      { signal: deps.controller.signal },
    )
    // 记账：跑完（含被取消/中止）都按"实际用过的档位 + 真实成败"记一笔，只影响未来计划
    const recorded = this.bookOutcomes(plan, deps.beforeAttempts)
    if (recorded > 0) {
      this.store.appendEvent(plan.planId, { kind: 'effort-recorded', count: recorded })
    }
    if (!outcome.ok) return fail(outcome.error)
    this.store.save(plan)
    this.store.appendEvent(plan.planId, {
      kind: 'run-finished',
      state: outcome.value.state,
      done: outcome.value.done,
      total: outcome.value.total,
    })
    this.mutateSession(deps.sessionId, (entry) => {
      entry.currentPlanId = TERMINAL_PLAN_STATES.has(plan.state) ? null : plan.planId
    })
    return ok({
      state: outcome.value.state,
      done: outcome.value.done,
      total: outcome.value.total,
      blocked: outcome.value.blocked,
      summary: outcome.value.summary,
      usage: plan.usage,
    })
  }

  /** 已完成的计划再调用：只回结果，不重跑（也不重复记账） */
  private doneResult(plan: Plan): RunResult {
    const progress = planProgress(plan)
    return {
      state: plan.state,
      done: progress.done,
      total: progress.total,
      blocked: [],
      summary: summarizePlan(plan),
      usage: plan.usage,
    }
  }

  // ————————————————————————— 查询与控制 —————————————————————————

  /** 某个状态的子任务 id（状态一律看记录；没有记录就当"还没开始"） */
  private idsInState(plan: Plan, state: string): string[] {
    return plan.subtasks.filter((item) => plan.records[item.id]?.state === state).map((item) => item.id)
  }

  status(sessionId: string, planId?: string): Result<StatusView, Failure> {
    const resolved = this.resolvePlan(sessionId, planId)
    if (!resolved.ok) return fail(resolved.error)
    const plan = resolved.value
    const progress = planProgress(plan)
    return ok({
      planId: plan.planId,
      state: plan.state,
      progress: {
        done: progress.done,
        total: progress.total,
        percent: progress.percent,
        ready: progress.ready,
        blocked: progress.blocked,
        waiting: progress.waiting,
        skipped: progress.skipped,
      },
      usage: plan.usage,
      budget: { maxTokens: plan.budget.maxTokens, reserveTokens: plan.budget.reserveTokens },
      summary: summarizePlan(plan),
      next: this.idsInState(plan, 'ready'),
      pendingQuestions: [...plan.pendingQuestions],
      degradation: plan.degradation,
    })
  }

  async control(input: {
    sessionId: string
    planId?: string
    action: 'hold' | 'resume' | 'cancel' | 'budget' | 'replan'
    value?: number
    agent?: Agent
  }): Promise<Result<ControlResult, Failure>> {
    const resolved = this.resolvePlan(input.sessionId, input.planId)
    if (!resolved.ok) return fail(resolved.error)
    const plan = resolved.value

    if (input.action === 'hold') {
      this.aborts.get(plan.planId)?.abort(new Error('HELD_BY_USER'))
      this.interruptChildren(plan, input.agent)
      this.markInFlightSkipped(plan)
      if (plan.state === 'running') setPlanState(plan, 'paused', '用户暂停了计划')
      else addNote(plan, '用户要求暂停（当前不在执行中）')
      this.store.save(plan)
      return ok({ planId: plan.planId, action: 'hold', state: plan.state, note: '已暂停；恢复用 control(action:"resume")', newPlanId: null })
    }

    if (input.action === 'cancel') {
      this.aborts.get(plan.planId)?.abort(new Error('CANCELLED_BY_USER'))
      this.interruptChildren(plan, input.agent)
      this.markInFlightSkipped(plan)
      if (plan.state !== 'cancelled' && plan.state !== 'done') setPlanState(plan, 'cancelled', '用户取消了计划')
      this.store.save(plan)
      this.mutateSession(input.sessionId, (entry) => {
        if (entry.currentPlanId === plan.planId) entry.currentPlanId = null
      })
      return ok({ planId: plan.planId, action: 'cancel', state: plan.state, note: '已取消', newPlanId: null })
    }

    if (input.action === 'budget') {
      const value = Math.floor(Number(input.value ?? 0))
      if (!Number.isFinite(value) || value < 2_000) return fail(failure('CONFIG_INVALID', '预算至少 2000 tokens'))
      plan.budget.maxTokens = value
      plan.budget.reserveTokens = Math.min(plan.budget.reserveTokens, Math.floor(value * 0.15))
      addNote(plan, `预算调整为 ${value}`)
      this.store.save(plan)
      return ok({ planId: plan.planId, action: 'budget', state: plan.state, note: `预算已调整为 ${value} tokens`, newPlanId: null })
    }

    if (input.action === 'replan') {
      if (plan.state !== 'cancelled' && plan.state !== 'done') setPlanState(plan, 'cancelled', '计划被重新拆解取代')
      this.store.save(plan)
      const decision = await this.planTask({
        sessionId: input.sessionId,
        ...(input.agent ? { agent: input.agent } : {}),
        task: plan.task,
        mode: 'force',
        selection: this.selectionOf(input.agent),
        // 重拆沿用原计划的对照/省钱/质量口径：A/B 或省钱的账不能因为重拆就被悄悄改掉
        effortMode: plan.effortMode === 'uniform' ? 'uniform' : 'adaptive',
        economyMode: plan.economyMode !== undefined ? plan.economyMode === true : this.config.economyMode === true,
        qualityMode: this.qualityModeOf(plan.qualityMode),
      })
      if (!decision.ok) return fail(decision.error)
      const newPlanId = decision.value.plan?.planId ?? plan.planId
      return ok({ planId: newPlanId, action: 'replan', state: 'draft', note: '已按原任务重新拆解，旧计划取消', newPlanId })
    }

    if (plan.state !== 'running') {
      const moved = setPlanState(plan, 'running', '用户要求继续执行')
      if (!moved.ok) return fail(moved.error)
      this.store.save(plan)
    }
    const resumed = await this.runPlanFor({
      sessionId: input.sessionId,
      planId: plan.planId,
      ...(input.agent ? { agent: input.agent } : {}),
    })
    if (!resumed.ok) return fail(resumed.error)
    return ok({ planId: plan.planId, action: 'resume', state: resumed.value.state, note: resumed.value.summary, newPlanId: null })
  }

  /** 在途子任务如实标 skipped：暂停/取消后不能永远挂在"在跑" */
  private markInFlightSkipped(plan: Plan): void {
    for (const subtask of plan.subtasks) {
      const record = plan.records[subtask.id]
      if (!record) continue
      if (isInFlight(record.state)) {
        record.state = 'skipped'
        record.finishedAt = Date.now()
      }
    }
  }

  /** 打断真的在跑的子代理（宿主没有该能力时安静跳过） */
  private interruptChildren(plan: Plan, agent: Agent | undefined): void {
    const service = this.ctx.get('subagents')
    if (!agent || !service || typeof service.interrupt !== 'function') return
    for (const subtask of plan.subtasks) {
      const record = plan.records[subtask.id]
      if (!record?.childId) continue
      if (!isInFlight(record.state)) continue
      try {
        service.interrupt(record.childId, { kind: 'ancestor', agent })
      } catch {
        // 子代理已结束
      }
    }
  }

  // ————————————————————————— 提示与看板 —————————————————————————

  notice(sessionId: string | undefined): string {
    if (!sessionId) return ''
    const plan = this.currentPlanFor(sessionId)
    if (!plan) return ''
    if (TERMINAL_PLAN_STATES.has(plan.state)) return ''
    const progress = planProgress(plan)
    const noAsk = plan.task.includes('【用户补充确认') ? '（用户已确认，不要再问用户）' : ''

    if (plan.state === 'awaiting-confirm') {
      const questions = plan.pendingQuestions.slice(0, 2).join('；') || '有信息需要确认'
      return `【工作计划】${plan.planId} 需要先向你确认：${questions}。得到明确答复后再用 dsh_workplan_run 执行。`
    }
    if (plan.state === 'blocked') {
      const blockedIds = this.idsInState(plan, 'blocked')
      const waitingIds = this.idsInState(plan, 'waiting')
      if (blockedIds.length > 0) {
        return `【工作计划】${plan.planId} 卡住了（${blockedIds.join('、')}${waitingIds.length > 0 ? `，${waitingIds.length} 个在等上游` : ''}）${noAsk}；用 dsh_workplan_status 看原因，用 control resume 重试或 control cancel 取消。`
      }
      return `【工作计划】${plan.planId} 在等上游（${waitingIds.join('、') || '无'}）${noAsk}；用 control resume 重试。`
    }
    if (plan.state === 'paused') {
      return `【工作计划】${plan.planId} 已暂停，进度 ${progress.done}/${progress.total}${noAsk}；用 control(action:"resume") 继续。`
    }
    if (plan.state === 'running') {
      return `【工作计划】${plan.planId} 正在执行，进度 ${progress.done}/${progress.total}${noAsk}；用 dsh_workplan_run(mode:"wait") 等结果，不要重复做同样的活。`
    }
    const next = this.idsInState(plan, 'ready')
    return (
      buildSessionNotice({
        planId: plan.planId,
        state: plan.state,
        next,
        done: progress.done,
        total: progress.total,
        ...(progress.blocked > 0 ? { blocked: this.idsInState(plan, 'blocked') } : {}),
      }) + noAsk
    )
  }

  lessons(limit = 8): string[] {
    const lessons: string[] = []
    const ceiling = Math.max(1, Math.min(20, limit))
    for (const row of this.store.list().slice(0, 12)) {
      if (row.legacy) continue
      const loaded = this.store.load(row.planId)
      if (!loaded.ok) continue
      for (const subtask of loaded.value.subtasks) {
        const record = loaded.value.records[subtask.id]
        const gaps = record?.judge?.gaps ?? record?.verify?.gaps ?? (record?.failure ? [record.failure.publicMessage] : [])
        if (!gaps || gaps.length === 0) continue
        lessons.push(`${row.planId}/${subtask.id} ${subtask.title}：${gaps[0] ?? ''}`.slice(0, 200))
        if (lessons.length >= ceiling) return lessons
      }
    }
    return lessons
  }

  noteForSession(sessionId: string, note: string): void {
    const plan = this.currentPlanFor(sessionId)
    if (!plan) return
    pushNote(plan, note)
    this.store.appendEvent(plan.planId, { kind: 'note', note: oneLine(note, 200) })
    this.store.save(plan)
  }

  payload(): { version: string; updatedAt: number; plans: UiPlanRow[]; active: UiPlanRow[] } {
    const rows: UiPlanRow[] = this.store.list().map((item) => ({
      planId: item.planId,
      sessionId: item.sessionId,
      task: item.task,
      state: item.state,
      done: item.done,
      total: item.total,
      updatedAt: item.updatedAt,
      ...(item.legacy ? { legacy: true } : {}),
    }))
    const active = rows.filter((row) => {
      const plan = this.active.get(row.planId)
      return plan ? !TERMINAL_PLAN_STATES.has(plan.state) : false
    })
    return { version: '9.1.0', updatedAt: Date.now(), plans: rows, active }
  }

  planDetail(planId: string): Plan | null {
    const loaded = this.store.load(planId)
    return loaded.ok ? loaded.value : null
  }

  dispose(): void {
    for (const controller of this.aborts.values()) {
      try {
        controller.abort(new Error('PLUGIN_DISPOSED'))
      } catch {
        // 已中断
      }
    }
    this.aborts.clear()
    this.cache.persist()
    this.running.clear()
  }
}

export const createEmptyRecord = createRecord
export const schemaVersion = SCHEMA_VERSION
export const planStatesAreFinished = isFinished
