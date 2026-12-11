// 旧服务层总服务（10.1.0 全量重写；对外签名与 9.1.0 逐项保持一致）。
//
// 本文件是旧工具层唯一的运行期状态持有者，工具层只做参数整形与格式化。
// 一条任务从进入到落盘，要依次穿过下面十道关口，每一道都只做一件事：
//
//   ① 准入：只认真人消息（source.kind=user），子代理/宿主信封一律不算任务；
//   ② 去重：同一条消息 30 分钟内只处理一次，已处理的消息 id 持久记录；
//   ③ 让位：done/cancelled 的计划不再是"当前计划"，新任务必须能建新计划；
//   ④ 语义：讨论/提问/确认/插件元讨论不建计划（规则闸门 + 模型会诊两道）；
//   ⑤ 先问：用户要求"先问再做"时先发问答卡片，答案按原问题顺序拼回任务原文；
//   ⑥ 拆解：模型优先（失败重试一次），不可用则退回本地规则拆解并如实标注降级；
//   ⑦ 定档：规则票 + 模型票 + 风险下限 → 共识档 → 期望值选档 → 起跑档；
//   ⑧ 落档：七件套写进子任务，难度分布/起跑档/降级/歧义全部写进计划备注；
//   ⑨ 执行：调度器并发派活，机器核验 + 独立评审 + 返修一次，用量记进计划账本；
//   ⑩ 记账：按（任务类型，实际档 − 共识档）记录真实成败，只校准未来计划。
//
// 三条硬约束贯穿全文件：
//   - 预算只决定"跑不跑"，绝不改档；唯一降档途径是用户显式开启的省钱模式；
//   - 终态计划一律让位；中断的在途子任务如实标 skipped，绝不假装还在跑；
//   - 记账/缓存/日志写入失败只告警，绝不改变计划结果。

import type { Agent, DshContext, ModelSelection, UserMessage } from './core/dsh-types.js'
import { extractTextContent } from './core/dsh-types.js'
import type { Failure } from './core/errors.js'
import { classifyError, failure } from './core/errors.js'
import type { Result } from './core/result.js'
import { fail, ok } from './core/result.js'
import { cleanTaskText, taskFingerprint } from './core/task-text.js'
import { oneLine, safeJsonParse } from './core/text.js'
import type {
  EffortMode,
  EffortTier,
  Plan,
  PlanState,
  QualityMode,
  SessionEntry,
  Subtask,
  TriageResult,
} from './core/types.js'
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
import {
  decomposeLocal,
  needsModelPlanning,
  normalizeModelPayload,
  plannerPrompt,
  shortenPaths,
} from './plan/decompose.js'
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
import {
  DEFAULT_QUALITY_MODE,
  addNote,
  addUsage,
  createPlan,
  createRecord,
  isFinished,
  planProgress,
  refreshReady,
  setPlanState,
  summarizePlan,
} from './plan/plan.js'
import { pushNote } from './plan/state.js'
import { askClarification, generateQuestions, spliceAnswers, toAskQuestions } from './plan/ask.js'
import type { AskQuestion } from './plan/ask.js'
import { PlanStore } from './persist/store.js'
import { TriageCache } from './triage/cache.js'
import { assessTask } from './triage/classify.js'
import type { TaskAssessment } from './triage/classify.js'
import { isConfirmationText, isDiscussionOnly } from './triage/rules.js'

/* ── 一、对外类型（构造参数、返回值、看板行的形状一个都不改） ────────── */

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
  /** 按难度分配推理等级（默认 true）；false = 全部按 critical/max，复现旧行为 */
  adaptiveEffort?: boolean
  /** 边界任务是否允许问一次模型定档（默认 true）；false 只走规则，不多花调用 */
  effortSmart?: boolean
  /** 省钱模式（默认 false）：用户显式开启才降一档，关键档不降——唯一合法降档途径 */
  economyMode?: boolean
  /** 质量目标（默认 balanced）：决定"多大把握才敢选便宜档" */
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

/* ── 二、模块级常量与小工具 ────────────────────────────────────────── */

/** 质量目标白名单：写错的值一律当作"没给"，由调用方回落默认 */
export function readQualityMode(value: unknown): QualityMode | null {
  return value === 'quality' || value === 'balanced' || value === 'economy' ? value : null
}

/** 推理等级 → 计费档位（契约固定：low→light、high→heavy、max→critical） */
const EFFORT_TO_TIER: Readonly<Record<string, EffortTier>> = {
  low: 'light',
  high: 'heavy',
  max: 'critical',
}

/** 一次执行实际用了哪一档；非法/缺失返回 null，记账时直接跳过 */
export function tierFromEffortUsed(used: string | null | undefined): EffortTier | null {
  if (!used) return null
  return EFFORT_TO_TIER[used] ?? null
}

/** 评审也分档：轻任务 low 够用，重/关键任务 high 足够（深度靠证据门禁，不靠长空话） */
function judgeEffortFor(subtask: Subtask): ReasoningEffort {
  return tierOf(subtask) === 'light' ? 'low' : 'high'
}

/** 终态：到了这里就没有下一步，必须给新任务让位 */
const TERMINAL_STATES: ReadonlySet<PlanState> = new Set<PlanState>(['done', 'cancelled'])
/** 可恢复状态：重启后要接回"当前计划" */
const RESUMABLE_STATES: ReadonlySet<PlanState> = new Set<PlanState>([
  'draft',
  'awaiting-confirm',
  'ready',
  'running',
  'paused',
  'blocked',
])
/** 在途子任务状态：宿主重启/用户暂停时必须如实标 skipped */
const IN_FLIGHT: ReadonlySet<string> = new Set<string>(['running', 'judging', 'repairing'])

function isInFlight(state: string): boolean {
  return IN_FLIGHT.has(state)
}

/** 状态推进：迁移表拒绝时按"直接置位"兜底（老计划/异常状态不许挡路） */
function forceState(plan: Plan, state: PlanState, note: string): void {
  if (!setPlanState(plan, state, note).ok) plan.state = state
}

/** 档位中文单字：备注与界面统一用这三个字 */
const TIER_CHAR: Readonly<Record<EffortTier, string>> = { light: '轻', heavy: '重', critical: '关键' }

/**
 * 备注里的"起跑档/计划档"：同一种组合只报个数，子任务再多也不刷屏。
 * 起跑档 = 首次派活的档（省 token）；计划档 = 本次允许的最高档（升档不越过它）。
 */
function startTierSummary(subtasks: readonly Subtask[]): string {
  if (subtasks.length === 0) return ''
  const pairs = new Map<string, number>()
  for (const subtask of subtasks) {
    const planned = subtask.effortTier ?? 'heavy'
    const start = subtask.effortStartTier ?? planned
    const key = `${TIER_CHAR[start]}→${TIER_CHAR[planned]}`
    pairs.set(key, (pairs.get(key) ?? 0) + 1)
  }
  const parts = [...pairs.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, count]) => `${key} ${count} 个`)
  return `起跑档/计划档：${parts.join('；')}`
}

/** 模型回答的统一形态：会诊、提问、拆解、补票、评审都按这一个口子收 */
type ModelAnswer = { ok: true; text: string } | { ok: false; error: Failure }

interface ModelRequest {
  purpose: string
  maxTokens?: number
  timeoutMs?: number
  expectJson?: boolean
  signal?: AbortSignal | undefined
  reasoningEffort?: ReasoningEffort
}

/** 触发载荷：与宿主 agent/pre-step 的字段一一对应，公开签名不变 */
interface PreStepTriggerPayload {
  agent?: Agent
  messages?: readonly UserMessage[]
  modelSelection?: Readonly<ModelSelection>
  signal?: AbortSignal
}

/** 过闸之后的一回合：谁、在哪个会话、说了什么（已清洗） */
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

/** 调度器需要的档位依赖：三个可选字段由 service 一次性备齐 */
interface SchedulerEffortDeps {
  effortPolicy: EffortPolicy
  adaptiveEffort: boolean
  effortStats: EffortStats
}

/* ── 三、真人消息挑选与摘要校验 ────────────────────────────────────── */

/** 宿主信封的开头：这些不是用户正文，不能拿来建计划 */
const ENVELOPE_HEAD = /^<(?:goal|system-reminder|available_skills)/i
/** 子代理转发消息：同样不是真人新任务 */
const FORWARDED = /^Agent .* sent a message/i

/**
 * 取最后一条"真人"消息：来源标签必须是 user；缺标签时只接受不像信封的文本。
 * 这是"只认用户"的第一道闸，放在纯函数里便于单测。
 */
export function latestUserMessage(
  messages: readonly UserMessage[] | undefined,
): { id: string | null; text: string } | null {
  if (!Array.isArray(messages)) return null
  for (let cursor = messages.length - 1; cursor >= 0; cursor -= 1) {
    const message = messages[cursor]
    if (!message || message.role !== 'user') continue
    const text = extractTextContent(message.content).trim()
    if (!text) continue
    const source = message.source
    if (source && typeof source.kind === 'string') {
      if (source.kind !== 'user') continue
    } else if (ENVELOPE_HEAD.test(text) || FORWARDED.test(text)) {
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

/** 纯寒暄：短消息里这些不能当成对计划的补充 */
const SMALL_TALK = /^(你好|您好|谢谢|多谢|好的|ok|收到)[\s!！。.]*$/i

/* ── 四、总服务 ────────────────────────────────────────────────────── */

export class WorkplanService {
  private readonly store: PlanStore
  private readonly cache: TriageCache
  /** 内存中的活计划：工具/调度读它，避免反复读盘 */
  private readonly active = new Map<string, Plan>()
  /** 正在执行的计划 → 同一个 promise，重复 run 调用直接复用 */
  private readonly running = new Map<string, Promise<Result<RunResult, Failure>>>()
  /** 每个计划的中止控制器：hold/cancel/dispose 共用 */
  private readonly aborts = new Map<string, AbortController>()
  /** 30 分钟去重窗口：键 = 会话 + 消息 id/文本前缀 */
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

  // ———————————————————— 启动恢复 ————————————————————

  /** 宿主重启/插件重载：在途子任务如实标 skipped，running 退回 paused，绝不假装还在跑 */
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
      if (RESUMABLE_STATES.has(plan.state)) this.active.set(plan.planId, plan)
    }
  }

  // ———————————————————— 会话状态 ————————————————————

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
    const entry =
      state.sessions[sessionId] ?? { handledMessageIds: [], currentPlanId: null, fingerprinedAt: {}, updatedAt: 0 }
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
      if (entry.handledMessageIds.length > 200) {
        entry.handledMessageIds.splice(0, entry.handledMessageIds.length - 200)
      }
    })
  }

  /** 只有"活着"的计划才算当前计划；done/cancelled 必须让位给新任务 */
  private currentPlanFor(sessionId: string): Plan | null {
    const state = this.sessionEntry(sessionId)
    if (state.currentPlanId) {
      const registered = state.currentPlanId
      const inMemory = this.active.get(registered)
      let loaded: Plan | null = inMemory ?? null
      if (!loaded) {
        const onDisk = this.store.load(registered)
        loaded = onDisk.ok ? onDisk.value : null
      }
      if (loaded) {
        if (TERMINAL_STATES.has(loaded.state)) {
          const stale = loaded
          this.mutateSession(sessionId, (entry) => {
            if (entry.currentPlanId === stale.planId) entry.currentPlanId = null
          })
        } else {
          this.active.set(loaded.planId, loaded)
          return loaded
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

  // ———————————————————— 模型调用 ————————————————————

  private selectionOf(agent: Agent | undefined, payloadSelection?: Readonly<ModelSelection>): ModelSelection | null {
    if (payloadSelection && payloadSelection.provider && payloadSelection.model) {
      return payloadSelection as ModelSelection
    }
    return modelSelectionOf(agent)
  }

  private invokeModel(
    selection: ModelSelection,
    prompt: string,
    options: ModelRequest,
  ): Promise<Result<ModelCallResult, Failure>> {
    // reasoningEffort 只改"这次用多深的脑子"，不改用户选的模型：模型选择是用户的账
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

  /** Result → 会诊/提问要的 {ok,text} | {ok:false,error} 形态 */
  private async answerFrom(selection: ModelSelection, prompt: string, options: ModelRequest): Promise<ModelAnswer> {
    const answer = await this.invokeModel(selection, prompt, options)
    return answer.ok ? { ok: true, text: answer.value.text } : { ok: false, error: answer.error }
  }

  /** Result → 只要正文的成功形态（补票模块要 Result<string, Failure>） */
  private async textFrom(selection: ModelSelection, prompt: string, options: ModelRequest): Promise<Result<string, Failure>> {
    const answer = await this.invokeModel(selection, prompt, options)
    return answer.ok ? ok(answer.value.text) : fail(answer.error)
  }

  // ———————————————————— 档位策略 ————————————————————

  /** 计划级策略：uniform 或全局关闭 → 不自适应；省钱模式只降一档且关键档不降 */
  private policyFor(mode: EffortMode, economy: boolean): EffortPolicy {
    return effortPolicyFor(
      this.config.adaptiveEffort !== false && mode !== 'uniform',
      economy,
      this.config.effortSmart !== false,
    )
  }

  /** 执行期读计划里的模式（旧计划没有字段 → 按 adaptive） */
  private planPolicy(plan: Plan): EffortPolicy {
    const mode: EffortMode = plan.effortMode === 'uniform' ? 'uniform' : 'adaptive'
    const economy = plan.economyMode !== undefined ? plan.economyMode === true : this.config.economyMode === true
    return this.policyFor(mode, economy)
  }

  /** 质量目标：入参 > 计划 > 插件配置 > 默认（balanced） */
  private qualityModeOf(value?: QualityMode): QualityMode {
    return readQualityMode(value) ?? readQualityMode(this.config.qualityMode) ?? DEFAULT_QUALITY_MODE
  }

  /**
   * 逐个子任务定档：
   *   hint（拆解模型顺手给的建议）→ 共识档（规则/模型/风险下限向上取整）
   *   → 期望值选档（成功率 ≥ 质量目标且花费最低）→ 起跑档（≥85% 的最低档，不超计划档）
   *   → 写回七件套：计划档、起跑档、共识档、把握、花费、来源、理由。
   *
   * 对照模式（uniform）与全局关自适应时，起跑档必须等于计划档：
   * A/B 对照组要的就是每一步都按最高档跑，不能被历史账单悄悄压低。
   */
  private settleTiers(input: {
    subtasks: readonly Subtask[]
    mode: EffortMode
    qualityMode: QualityMode
    policy: EffortPolicy
    economy: boolean
    stats: EffortStats
  }): void {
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
      const start = uniform ? planned : startTierFor(subtask, input.policy, input.stats, planned)
      const reason =
        !input.policy.enabled && input.mode !== 'uniform' ? '自适应已关闭：统一关键档' : decision.reason

      subtask.effortTier = planned
      subtask.effortStartTier = start
      subtask.effortConsensus = consensus.tier
      subtask.effortConfidence = decision.probability
      subtask.effortCost = decision.cost
      subtask.effortSource = decision.source
      subtask.effortReason = `${consensus.votes}；${reason}`
    }
  }

  // ———————————————————— 难度记账 ————————————————————

  /** 读历史记账：文件不存在 → 空档案；读失败只告警，绝不挡这次执行 */
  private readLedger(): EffortStats {
    try {
      return normalizeEffortStats(this.store.loadEffortStats())
    } catch (error) {
      this.ctx.logger?.warn?.(`[workplan] 难度记账读取失败：${classifyError(error).message}`)
      return emptyEffortStats()
    }
  }

  /** 写回记账（一次执行只写一次）；失败只告警，不许改变计划结果 */
  private writeLedger(stats: EffortStats): void {
    try {
      const saved = this.store.saveEffortStats(stats)
      if (!saved.ok) this.ctx.logger?.warn?.(`[workplan] 难度记账写入失败：${saved.error.publicMessage}`)
    } catch (error) {
      this.ctx.logger?.warn?.(`[workplan] 难度记账写入异常：${classifyError(error).message}`)
    }
  }

  /**
   * 跑完之后记账：只记"这一轮真的派过活、且已判过分"的子任务。
   * 成功 = 机器核验通过 且 评审通过（两条都过才算成功，避免"看起来做了"混进成功率）。
   * 键 = (任务类型, 实际档 − 共识档)，差距由 recordOutcome 夹在 −2..+2。
   * 返回记账条数；0 表示这一轮没有可记的结果，不写盘。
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

  // ———————————————————— 自动触发 ————————————————————

  async onPreStep(payload: PreStepTriggerPayload, next: () => Promise<unknown>): Promise<unknown> {
    try {
      await this.maybeAutoPlan(payload)
    } catch (error) {
      const classified = classifyError(error)
      this.ctx.logger?.warn?.(`[workplan] 自动触发失败：${classified.message}`)
    }
    return next()
  }

  /** 第一道闸：开关、来源会话、父子关系、真人消息——任何一条不满足就什么都不做 */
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

  /** 极短消息：正常跳过；但计划正"待确认"时，短确认语必须当作回答吸收 */
  private absorbShortMessage(turn: AdmittedTurn): void {
    const waiting = this.currentPlanFor(turn.sessionId)
    if (waiting && waiting.state === 'awaiting-confirm' && isConfirmationText(turn.text)) {
      this.harvestConfirmation(waiting, turn.text, turn.agent)
      this.markHandled(turn.sessionId, turn.messageId ?? '')
    }
  }

  /**
   * 第二道闸：讨论/提问/确认不建计划；同一条消息只处理一次；
   * 已有活计划时，这条消息按"对计划的确认/补充"处理。
   * 返回 true 才继续走建计划流程。
   */
  private claimTurn(turn: AdmittedTurn): boolean {
    if (isDiscussionOnly(turn.text)) return false
    const dedupeKey = `${turn.sessionId}::${turn.messageId ?? turn.text.slice(0, 32)}`
    const now = Date.now()
    if (this.seen.has(dedupeKey) && now - (this.seen.get(dedupeKey) ?? 0) < 30 * 60 * 1000) return false
    this.seen.set(dedupeKey, now)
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

    // 语义意图：讨论/确认/插件讨论一律不建计划（模型闸门在规则闸门之上再加一道）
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
        // 问答卡片走不通：照样建计划，但停在待确认，把问题留给对话回答
        const created = await this.planTask({
          sessionId: turn.sessionId,
          agent: turn.agent,
          task: turn.text,
          mode: 'auto',
          assessment: {
            triage: assessment.triage,
            intent: {
              kind: 'ask',
              questions: pendingQuestions,
              reason: assessment.intent.reason,
              source: assessment.intent.source,
            },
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

  /** 语义判定是否拦下这条消息：意图非 task、意图 meta/ignore、或难易判成 simple */
  private blockedByIntent(assessment: TaskAssessment): boolean {
    if (assessment.intentKind && assessment.intentKind !== 'task') return true
    if (assessment.intent.kind === 'meta' || assessment.intent.kind === 'ignore') return true
    return assessment.triage.kind === 'simple'
  }

  /** 会诊：一次 low 档调用；把握落中间带时由 assessTask 自行发起一次 high 档复核 */
  private consult(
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

  /** 问题清单：会诊给的优先；没有让模型生成；再没有用本地歧义分析兜底 */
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

  // ———————————————————— 吸收用户确认 ————————————————————

  /**
   * 活计划存在时，后续真人消息按"确认/补充"处理：
   *   - 待确认：这条就是回答，按原问题顺序拼回任务，清空问题并继续跑；
   *   - 就绪/在跑/暂停：短补充并进任务（后续任务书会用到），不重复提问。
   */
  private harvestConfirmation(plan: Plan, text: string, agent: Agent): void {
    const clean = text.trim()
    if (!clean || clean.length > 400) return
    if (TERMINAL_STATES.has(plan.state)) return
    if (plan.task.includes(clean)) return

    if (plan.pendingQuestions.length > 0) {
      const questions = [...plan.pendingQuestions]
      plan.task = spliceAnswers(plan.task, questions, [clean])
      plan.taskSummary = oneLine(plan.task, 200)
      plan.pendingQuestions = []
      forceState(plan, 'ready', '用户已确认，问题清单清空')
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

    if (clean.length <= 200 && !SMALL_TALK.test(clean)) {
      plan.task = `${plan.task}\n\n【用户补充确认·追加】\n${clean}`
      plan.taskSummary = oneLine(plan.task, 200)
      addNote(plan, `已吸收用户补充：${oneLine(clean, 80)}`)
      this.store.save(plan)
      this.active.set(plan.planId, plan)
    }
  }

  // ———————————————————— 建计划 ————————————————————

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
    /** 本计划的质量目标；缺省用插件配置（默认 balanced） */
    qualityMode?: QualityMode
  }): Promise<Result<PlanDecision, Failure>> {
    const text = cleanTaskText(String(input.task ?? '')).trim()
    if (!text) return fail(failure('CONFIG_INVALID', '任务内容是空的'))
    if (text.length > 8_000) return fail(failure('CONFIG_INVALID', '任务描述超过 8000 字，请精简后再试'))
    const mode = input.mode ?? 'auto'
    const fingerprint = taskFingerprint(text)

    const existing = this.findSameLivePlan(input.sessionId, fingerprint)
    if (existing) return ok(existing)

    // 档位/质量目标/省钱模式在建计划时定死，后续拆解/定档/执行都读这一份；预算永不改档
    const effortMode: EffortMode = input.effortMode === 'uniform' ? 'uniform' : 'adaptive'
    const economyMode = input.economyMode !== undefined ? input.economyMode === true : this.config.economyMode === true
    const qualityMode = this.qualityModeOf(input.qualityMode)
    const policy = this.policyFor(effortMode, economyMode)

    const selection = input.selection ?? this.selectionOf(input.agent)
    const assessment = input.assessment ?? (await this.assessForPlan(text, mode, selection))

    if (mode !== 'force' && assessment.triage.kind === 'simple') {
      return ok({ decision: 'skip', triage: assessment.triage, plan: null, strategy: 'none', note: '简单任务：插件不参与执行' })
    }

    const local = decomposeLocal(text)
    const decomposition = await this.decomposeTask(text, local, selection)

    // 拆解定稿 →（可选）边界补票 → 逐个子任务期望值选档 + 起跑档
    const effortNotes: string[] = []
    if (effortMode !== 'uniform' && policy.enabled && policy.smart && selection) {
      effortNotes.push(...(await this.refineBorderline(decomposition.subtasks, policy, selection)))
    }
    this.settleTiers({
      subtasks: decomposition.subtasks,
      mode: effortMode,
      qualityMode,
      policy,
      economy: economyMode,
      stats: this.readLedger(),
    })
    // 计划花费 = 每个子任务期望值选档给出的花费之和（不另算一套口径）
    const estimatedCost = decomposition.subtasks.reduce((sum, item) => sum + (item.effortCost ?? 0), 0)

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
    const startLine = startTierSummary(decomposition.subtasks)
    if (startLine) addNote(plan, startLine)
    for (const note of effortNotes) addNote(plan, note)
    for (const note of local.notes) addNote(plan, note)
    for (const warning of decomposition.warnings) addNote(plan, warning)
    for (const note of assessAmbiguity(text).notes) addNote(plan, note)
    // 只预警、不降档：钱不够就跑到那一步暂停问用户
    const overBudgetAt = Math.floor(plan.budget.maxTokens * 0.9)
    if (estimatedCost > overBudgetAt) addNote(plan, `预计花费 ${estimatedCost} 超过预算 90%，可能中途暂停`)
    if (plan.pendingQuestions.length > 0) {
      forceState(plan, 'awaiting-confirm', `等待用户确认 ${plan.pendingQuestions.length} 个问题`)
    } else {
      forceState(plan, 'ready', '计划已就绪')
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

  /** 同一任务已有活计划 → 直接复用，不重复建 */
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
  private async assessForPlan(
    text: string,
    mode: 'auto' | 'force',
    selection: ModelSelection | null,
  ): Promise<TaskAssessment> {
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

  /** 拆解定稿：模型优先（失败重试一次），不可用退回本地规则；两条路径的降级说明逐字保留 */
  private async decomposeTask(
    text: string,
    local: DecomposeResult,
    selection: ModelSelection | null,
  ): Promise<Decomposition> {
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
   * 传入的是原对象引用，补票直接写回，不会覆盖拆解已经给出的票。
   */
  private async refineBorderline(
    subtasks: Subtask[],
    policy: EffortPolicy,
    selection: ModelSelection,
  ): Promise<string[]> {
    const needHint = subtasks.filter(
      (item) => !item.effortHint && isBorderline(complexityScore(item).score, policy),
    )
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
    if (!latest) {
      return fail(failure('PLAN_NOT_FOUND', '当前会话还没有计划；请先调用 dsh_workplan_plan 建计划'))
    }
    return this.store.load(latest.planId)
  }

  // ———————————————————— 执行 ————————————————————

  /** 评审闭包：机器核验事实 + 子任务 + 交卷声明进评审，调用用量记进计划账本 */
  private buildJudge(plan: Plan, selection: ModelSelection | null): JudgeFn {
    const ledger = new Ledger(plan)
    return async (subtask, report, verify) => {
      if (!selection) {
        return ok({
          passed: false,
          score: 0,
          gaps: ['没有可用的会话模型，无法独立评审'],
          reason: '模型不可用',
        })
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

  /** 子任务任务书：上游已完成小结 + 本轮缺口（返修时只补缺口） */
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
    const cwd = plan.cwd ?? this.resolveCwd(input.agent)
    const selection = this.selectionOf(input.agent)
    if (!selection) return fail(failure('MODEL_UNAVAILABLE', '当前会话没有可用的模型选择，无法执行计划'))

    // 执行期档位策略：旧计划没有字段按 adaptive；预算从不改档（只决定跑不跑）
    const policy = this.planPolicy(plan)
    const effortDeps: SchedulerEffortDeps = {
      effortPolicy: policy,
      adaptiveEffort: policy.enabled,
      effortStats: this.readLedger(),
    }

    const ledger = new Ledger(plan)
    const executor = createSubagentExecutor({
      ctx: this.ctx,
      parent: input.agent ?? ({ id: input.sessionId } as Agent),
      cwd,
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
    // 记账基线：本轮开跑前每个子任务被派过几次活（区分"这一轮做的"和"上一轮做完的"）
    const beforeAttempts = new Map<string, number>(
      plan.subtasks.map((subtask) => [subtask.id, plan.records[subtask.id]?.attempts ?? 0]),
    )

    const work = this.executePlan(plan, {
      sessionId: input.sessionId,
      agent: input.agent,
      selection,
      effortDeps,
      ledger,
      executor,
      controller,
      cwd,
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
      effortDeps: SchedulerEffortDeps
      ledger: Ledger
      executor: ReturnType<typeof createSubagentExecutor>
      controller: AbortController
      cwd: string
      beforeAttempts: ReadonlyMap<string, number>
    },
  ): Promise<Result<RunResult, Failure>> {
    const outcome = await runPlan(
      plan,
      {
        executor: deps.executor,
        judge: this.buildJudge(plan, deps.selection),
        verifyContext: {
          cwd: deps.cwd,
          signal: deps.controller.signal,
          ignorePaths: [this.store.dir],
        },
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
    // 跑完（含被取消/中止）都按"实际用过的档位 + 真实成败"记一笔，只影响未来计划
    const recorded = this.bookOutcomes(plan, deps.beforeAttempts)
    if (recorded > 0) this.store.appendEvent(plan.planId, { kind: 'effort-recorded', count: recorded })
    if (!outcome.ok) return fail(outcome.error)
    this.store.save(plan)
    this.store.appendEvent(plan.planId, {
      kind: 'run-finished',
      state: outcome.value.state,
      done: outcome.value.done,
      total: outcome.value.total,
    })
    this.mutateSession(deps.sessionId, (entry) => {
      entry.currentPlanId = TERMINAL_STATES.has(plan.state) ? null : plan.planId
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

  // ———————————————————— 查询与控制 ————————————————————

  /** 某个状态的子任务 id：一律看记录，没有记录就当"还没开始" */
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
      return ok({
        planId: plan.planId,
        action: 'hold',
        state: plan.state,
        note: '已暂停；恢复用 control(action:"resume")',
        newPlanId: null,
      })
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
      return ok({
        planId: plan.planId,
        action: 'budget',
        state: plan.state,
        note: `预算已调整为 ${value} tokens`,
        newPlanId: null,
      })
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
        // 重拆沿用原计划的对照/省钱/质量口径：A/B 或省钱的账不能因为重拆被悄悄改掉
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
      if (!isInFlight(record.state)) continue
      record.state = 'skipped'
      record.finishedAt = Date.now()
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

  // ———————————————————— 提示与看板 ————————————————————

  notice(sessionId: string | undefined): string {
    if (!sessionId) return ''
    const plan = this.currentPlanFor(sessionId)
    if (!plan) return ''
    if (TERMINAL_STATES.has(plan.state)) return ''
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
      return plan ? !TERMINAL_STATES.has(plan.state) : false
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

/* ── 五、历史兼容导出 ──────────────────────────────────────────────── */

export const createEmptyRecord = createRecord
export const schemaVersion = SCHEMA_VERSION
export const planStatesAreFinished = isFinished
