import { estimateMessagesTokens } from './budget.js'

export const TASK_BUDGETS = Object.freeze({
  simple: Object.freeze({ maxRequests: 24, maxTotalTokens: 64_000, maxOutputTokens: 4096, effort: 'low' }),
  standard: Object.freeze({ maxRequests: 48, maxTotalTokens: 240_000, maxOutputTokens: 12288, effort: 'high' }),
  complex: Object.freeze({ maxRequests: 96, maxTotalTokens: 500_000, maxOutputTokens: 16384, effort: 'max' }),
})

const CACHE_READ_BILLING_WEIGHT = 0.15
// 「最后一次交付」的机会最多归还一次：保证「总共只放行一次」的语义不被绕过。
const MAX_FINAL_ANSWER_REFUNDS = 1
// 7.3.2：「被放行、产生了用量、但没写出任何可见正文」时允许有界补发一次。
// 这是独立于上面归还通道的新旁路（finalAnswerRearms），封顶 1 次，绝不放松总硬上限。
const MAX_FINAL_ANSWER_REARMS = 1
// 在途票据超过这个时长仍未结算（宿主丢弃了迭代器、finally 没跑）：按「已花掉」保守结算，
// 只清零在途登记、绝不归还额度，避免插件重载后超发。
const TICKET_TTL_MS = 10 * 60 * 1000
// 交付请求的输出额度区间：给模型足够的纸笔把结论写完，又不让它把最后一次机会拿去长篇取数。
export const DELIVERY_OUTPUT_MIN = 1024
export const DELIVERY_OUTPUT_MAX = 4096
// 普通请求至少要有这么多输出额度才值得发；不足时改走交付通道，交付也付不起就直接拒绝。
export const MIN_NORMAL_OUTPUT = 512
// 缓存/估算统计的时间窗：超过它就重新累计，避免很久以前的一次异常把系数永久带偏。
const PRICE_WINDOW_MS = 30 * 60 * 1000

// 执行份额按子任务分配：单个子任务有独立份额与下限，避免一个子代理吃光全计划的执行池。
// 口径：执行池 / 执行类子任务数，且任何单个子任务都不得被压到执行池的一半以下（避免切得过碎）。
// 只在带 subtaskId 时生效；不带时保持原有的计划级语义（既有断言依赖它）。
export function subtaskShareFor(record, subtaskId) {
  const budget = record?.budget
  if (!budget || !subtaskId) return { limit: 0, used: 0, remaining: 0, count: 1 }
  const pool = Math.max(0, (Number(budget.maxTotalTokens) || 0)
    - (Number(budget.rootReserveTokens) || 0)
    - activeReviewReserve(budget))
  const subtasks = record?.plan?.stages?.[0]?.subtasks
  const count = Array.isArray(subtasks)
    ? Math.max(1, subtasks.filter((item) => item?.kind !== 'review' && item?.kind !== 'recheck').length)
    : 1
  const limit = Math.max(Math.floor(pool / count), Math.floor(pool * 0.5))
  const used = Number(record?.usage?.subtaskUsage?.[subtaskId]?.billedTokens ?? 0) || 0
  return { limit, used, remaining: Math.max(0, limit - used), count }
}

// 复盘预留的动态值：复盘行确实跑不起来时（依赖失败、从未启动），
// 这部分额度对谁都没有意义，应当还给执行者；引擎用 activeReviewReserveTokens 控制。
export function activeReviewReserve(budget) {
  const nominal = Number(budget?.reviewReserveTokens ?? 0) || 0
  const active = Number(budget?.activeReviewReserveTokens)
  if (!Number.isFinite(active)) return nominal
  return Math.max(0, Math.min(nominal, active))
}

// 「这个角色还能用多少」的唯一口径：
// 引擎算输出上限、账本算闸门、看板算可用额度都走它，避免同一笔账在两处算出不同答案。
export function remainingFor(record, role = 'root') {
  const budget = record?.budget
  if (!budget) return undefined
  const total = Number(budget.maxTotalTokens) || 0
  const used = Number(record?.usage?.billedTokens ?? record?.usage?.totalTokens ?? 0) || 0
  const rootReserve = Number(budget.rootReserveTokens ?? 0) || 0
  const normalized = String(role ?? 'root').toLowerCase()
  const roleUsed = (name) => Number(
    record?.usage?.roleBilledTokens?.[name] ?? record?.usage?.roleTokens?.[name] ?? 0,
  ) || 0
  const planRemaining = Math.max(0, total - used)
  if (normalized === 'executor' || normalized === 'execute' || normalized === 'repair') {
    // 取「计划总额度」与「本角色份额」中更紧的那个：两道闸门（硬上限、执行份额）都会拒绝请求。
    const share = Math.max(0, total - rootReserve - activeReviewReserve(budget) - roleUsed('executor'))
    return Math.max(0, Math.min(planRemaining, share))
  }
  if (normalized === 'review' || normalized === 'verifier' || normalized === 'recheck') {
    const nominal = Number(budget.reviewReserveTokens ?? 0) || 0
    const share = Math.max(0, nominal - roleUsed('review'))
    return Math.max(0, Math.min(planRemaining, share))
  }
  return planRemaining
}

function boundedInt(value, fallback, minimum) {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= minimum ? Math.floor(parsed) : fallback
}

function nonNegativeInt(value) {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0
}

function normalizeRole(role) {
  const raw = String(role ?? 'root').trim().toLowerCase()
  if (raw === 'verifier' || raw === 'recheck') return 'review'
  return raw || 'root'
}

// 交付预留：从「执行份额」里先留出「够交一次卷」的钱，让普通请求永远侵占不到它。
// 口径（待真实任务校准）：2 ×（下一次输入成本估算 + 交付输出下限）与执行份额 5% 取大者。
// 注意：账本闸门（#evaluate）不因预留而收紧——既有断言钉死「份额恰好用尽必须放行」；
// 预留只用于引擎提前进入收尾模式与限制普通请求的输出上限。
export function deliveryReserveTokens(record, nextInputCost = 0) {
  const budget = record?.budget
  if (!budget) return 0
  const total = Number(budget.maxTotalTokens) || 0
  const executionShare = Math.max(0, total - (Number(budget.rootReserveTokens) || 0) - activeReviewReserve(budget))
  const base = Math.max(0, Number(nextInputCost) || 0) + DELIVERY_OUTPUT_MIN
  return Math.max(Math.ceil(base * 2), Math.floor(executionShare * 0.05))
}

export function budgetFor(complexity = 'standard', overrides = {}) {
  const tier = TASK_BUDGETS[complexity] ? complexity : 'standard'
  const base = TASK_BUDGETS[tier]

  const maxRequests = boundedInt(overrides.maxRequests, base.maxRequests, 1)

  const explicitTotal = overrides.maxTotalTokens ?? overrides.tokenBudget
  let scaledBaseTotal = base.maxTotalTokens
  const subtaskCount = Math.floor(Number(overrides.subtaskCount) || 0)
  if ((explicitTotal === undefined || explicitTotal === null) && subtaskCount > 2) {
    const factor = Math.min(2.5, 1 + (subtaskCount - 2) * 0.25)
    scaledBaseTotal = Math.round(base.maxTotalTokens * factor)
  }

  const maxTotalTokens = boundedInt(explicitTotal, scaledBaseTotal, 1000)
  const maxOutputTokens = boundedInt(overrides.maxOutputTokens, base.maxOutputTokens, 64)

  return {
    complexity,
    maxRequests,
    maxTotalTokens,
    maxOutputTokens,
    effort: base.effort,
    rootReserveTokens: 0,
    reviewReserveTokens: complexity === 'complex' ? Math.floor(maxTotalTokens * 0.2) : 0,
  }
}

export function emptyUsage() {
  return {
    requests: 0,
    actualUsageRequests: 0,
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    billedTokens: 0,
    estimatedTokens: 0,
    roleTokens: {},
    roleBilledTokens: {},
    source: 'none',
    budgetExhausted: false,
    finalAnswerGranted: false,
    finalAnswerRefunds: 0,
    // 7.3.2：交付机会按子任务隔离（避免一个子代理吃掉全计划唯一的机会），
    // 并允许「有用量但零可见正文」时有界补发一次。
    finalAnswerRearms: 0,
    subtaskUsage: {},
    subtaskFinalAnswer: {},
    // 在途预留（尚未结算的票据）总额：泄漏可观测、重载可对账。
    pendingReservations: 0,
    reconciledReservations: 0,
  }
}

export function computeEffectiveTokens(usage) {
  if (!usage || typeof usage !== 'object') return 0

  if (typeof usage.billedTokens === 'number' && Number.isFinite(usage.billedTokens) && usage.billedTokens > 0) {
    return Math.max(0, Math.floor(usage.billedTokens))
  }

  const input = nonNegativeInt(usage.inputTokens)
  const output = nonNegativeInt(usage.outputTokens)
  const cacheRead = nonNegativeInt(usage.cacheReadTokens)
  const cacheWrite = nonNegativeInt(usage.cacheWriteTokens)
  const estimated = nonNegativeInt(usage.estimatedTokens)

  if (input + output + cacheRead + cacheWrite > 0) {
    return input + output + cacheWrite + Math.ceil(cacheRead * CACHE_READ_BILLING_WEIGHT) + estimated
  }

  return nonNegativeInt(usage.totalTokens) + estimated
}

function createBudgetError(message, usage, budget) {
  const error = new Error(message)
  error.code = 'WORKPLAN_BUDGET_EXCEEDED'
  error.publicMessage = message
  error.usage = usage
  error.budget = budget
  return error
}

export class UsageLedger {
  constructor() {
    this.bindings = new Map()
    this.tickets = new Set()
    // 每个模型各自统计缓存命中比例：不同模型的缓存表现差别很大，混在一起会把估算算错。
    this.priceStats = new Map()
    // 每个会话上一次请求的输入估算：引擎算输出上限时用它当基线。
    this.sessionInputs = new Map()
    // 每个会话自上一次请求以来新增的上下文量（助手输出 + 工具结果）：
    // 「上次实际成本 + 本轮增量」才能和账本的判定用同一把尺子。
    this.sessionGrowth = new Map()
    // 根/协调角色的用量只统计、不占额度：用于解释「宿主显示的用量 vs 插件账本」的差口。
    this.rootStats = new Map()
    // 统计分桶按「计划记录 + provider/model」隔离：不同计划的缓存表现互不污染。
    this.recordIds = new WeakMap()
    this.recordSeq = 0
  }

  // 记录一次上下文增长（助手正文、工具调用参数、工具结果）。
  noteContextGrowth(sessionId, tokens) {
    const key = String(sessionId ?? '')
    if (!key) return 0
    const delta = Math.max(0, Math.floor(Number(tokens) || 0))
    if (!delta) return this.sessionGrowth.get(key) ?? 0
    const total = (this.sessionGrowth.get(key) ?? 0) + delta
    this.sessionGrowth.set(key, total)
    return total
  }

  attach(sessionId, record, role = 'root') {
    if (!sessionId || !record) return
    const key = String(sessionId)
    const normalizedRole = normalizeRole(role)
    this.bindings.delete(key)
    this.bindings.set(key, { record, role: normalizedRole, attachedAt: Date.now() })
    // 重载对账：本地已无票据却仍挂着在途预留时，按「已花掉」保守清零（不归还、不超发）。
    this.reconcilePending(record)
    if (this.bindings.size > 500) this.prune(200)
  }

  detach(sessionId) {
    if (sessionId !== null && sessionId !== undefined) {
      this.bindings.delete(String(sessionId))
    }
  }

  prune(maxBindings = 200) {
    const cap = Math.max(1, Math.floor(Number(maxBindings) || 200))
    if (this.bindings.size <= cap) return 0

    const activeRecords = new Set()
    for (const ticket of this.tickets) {
      if (ticket?.record) activeRecords.add(ticket.record)
    }

    let removed = 0
    for (const [key, entry] of this.bindings) {
      if (this.bindings.size <= cap) break
      if (entry.record?.running || activeRecords.has(entry.record)) continue
      this.bindings.delete(key)
      removed += 1
    }

    for (const key of this.bindings.keys()) {
      if (this.bindings.size <= cap) break
      this.bindings.delete(key)
      removed += 1
    }

    // 会话级估算表跟着绑定一起清理，避免无界增长。
    for (const map of [this.sessionInputs, this.sessionGrowth]) {
      for (const key of [...map.keys()]) {
        if (!this.bindings.has(key)) map.delete(key)
      }
    }

    return removed
  }

  binding(sessionId) {
    return this.bindings.get(String(sessionId ?? ''))
  }

  profileFor(sessionId) {
    const entry = this.binding(sessionId)
    if (!entry?.record) return null
    return entry.record.budget ?? budgetFor(entry.record.plan?.complexity)
  }

  #priceKey(provider, model, record) {
    const scope = record ? this.#recordScope(record) : 'global'
    return `${scope}|${String(provider ?? '').toLowerCase()}/${String(model ?? '').toLowerCase()}`
  }

  #recordScope(record) {
    let id = this.recordIds.get(record)
    if (!id) {
      this.recordSeq += 1
      id = `r${this.recordSeq}`
      this.recordIds.set(record, id)
    }
    return id
  }

  // 命中缓存的上下文按 0.15 计费：估算必须与实际结算（finish 里的公式）用同一把尺子，
  // 否则会把「已经打过折的历史」和「按全价估算的下一次」相加，提前掐死子代理。
  cacheFactor(provider, model, record) {
    const stats = this.priceStats.get(this.#priceKey(provider, model, record))
    if (!stats) return 1
    const context = stats.inputTokens + stats.cacheReadTokens
    if (context <= 0) return 1
    const ratio = Math.min(1, Math.max(0, stats.cacheReadTokens / context))
    return ratio * CACHE_READ_BILLING_WEIGHT + (1 - ratio)
  }

  estimateInputCost(inputTokens, provider, model, record) {
    const tokens = Math.max(0, Number(inputTokens) || 0)
    const stats = this.priceStats.get(this.#priceKey(provider, model, record))
    const inflation = stats && Number.isFinite(stats.inflation) ? stats.inflation : 1
    return Math.max(0, Math.ceil(tokens * this.cacheFactor(provider, model, record) * inflation))
  }

  #recordPrice(provider, model, usage, estimatedInputTokens = 0, record = null) {
    if (!usage) return
    const key = this.#priceKey(provider, model, record)
    const now = Date.now()
    let stats = this.priceStats.get(key)
    // 超出时间窗就重新累计：旧数据不再影响当前估算。
    if (stats && Number.isFinite(stats.windowStart) && now - stats.windowStart > PRICE_WINDOW_MS) stats = null
    stats ??= { inputTokens: 0, cacheReadTokens: 0, requests: 0, inflation: 1, windowStart: now }
    stats.windowStart ??= now
    stats.inputTokens += nonNegativeInt(usage.inputTokens)
    stats.cacheReadTokens += nonNegativeInt(usage.cacheReadTokens)
    stats.requests += 1
    // 估算校准系数：实际上下文 / 估算上下文，只上浮、封顶 1.6。
    // 估算为 0（拿不到 messages）时不更新：否则一次「估算 0、实际百万」就把系数永久顶到上限。
    const estimated = Math.floor(Number(estimatedInputTokens) || 0)
    if (estimated > 0) {
      const actualContext = nonNegativeInt(usage.inputTokens)
        + nonNegativeInt(usage.cacheReadTokens)
        + nonNegativeInt(usage.cacheWriteTokens)
      if (actualContext > 0) {
        const ratio = Math.min(1.6, Math.max(1, actualContext / estimated))
        stats.inflation = Math.max(Number(stats.inflation) || 1, ratio)
      }
    }
    this.priceStats.set(key, stats)
  }

  // 在拿不到 messages 的地方（宿主 agent/request 事件只带 agent/turn/step）估算下一次输入成本。
  // 口径必须与账本一致：上一次请求的输入估算 + 本轮新增的上下文量，
  // 再按同一套缓存折算系数换算成成本；否则引擎给出的输出上限会把请求顶出剩余份额。
  // 下一次请求的输入规模（未折算）：上一次请求的输入估算 + 本轮新增的上下文量。
  estimateNextInputTokens(sessionId) {
    const key = String(sessionId ?? '')
    if (!key) return 0
    const last = this.sessionInputs.get(key)
    const base = Number(last?.inputTokens) || 0
    const growth = this.sessionGrowth.get(key) ?? 0
    return Math.max(0, base + Math.max(0, Number(growth) || 0))
  }

  estimateNextInputCost(sessionId, provider, model) {
    const key = String(sessionId ?? '')
    if (!key) return 0
    const last = this.sessionInputs.get(key)
    const tokens = this.estimateNextInputTokens(key)
    if (tokens <= 0) return 0
    const record = this.binding(key)?.record ?? null
    return this.estimateInputCost(tokens, provider ?? last?.provider, model ?? last?.model, record)
  }

  // 闸门判定的唯一实现：纯计算，不改任何状态。
  // begin() 用它扣账，preflight() 用它提前预判「这次请求会不会被放行成最终答复」。
  #evaluate(options) {
    const entry = this.binding(options?.sessionId)
    if (!entry) return { allowed: false, code: 'NO_BINDING', message: '当前会话没有绑定工作计划账本' }

    const { record } = entry
    const role = normalizeRole(entry.role)
    if (role === 'root' || role === 'coordinator') {
      return { allowed: true, role, reserved: 0, inputTokens: 0, inputCost: 0, output: 0, finalAnswer: false }
    }

    const usage = record.usage ?? emptyUsage()
    const budget = record.budget ?? budgetFor(record.plan?.complexity)
    const roleTokens = usage.roleTokens ?? {}
    const roleBilledTokens = usage.roleBilledTokens ?? {}

    const subtaskId = typeof options?.subtaskId === 'string' && options.subtaskId.trim()
      ? options.subtaskId.trim()
      : null
    // 调用方（引擎在 agent/pre-step 预判时）拿不到真实 messages，可显式给出输入估算。
    const explicitInput = Number(options?.inputTokens)
    const inputTokens = Number.isFinite(explicitInput) && explicitInput >= 0
      ? Math.floor(explicitInput)
      : estimateMessagesTokens(options?.messages, options?.tools, options?.system)
    // 显式传入的 0 必须按 0 语义处理，而不是当成「没指定」：
    // 否则引擎给 0、账本按 maxOutputTokens 预留，同一笔账在两处算出两个数字。
    const hasExplicitOutput = options?.maxTokens !== undefined && options?.maxTokens !== null
      && Number.isFinite(Number(options.maxTokens))
    const output = hasExplicitOutput
      ? Math.max(1, Math.floor(Number(options.maxTokens)))
      : Math.max(1, Math.floor(Number(budget.maxOutputTokens) || 1))
    const inputCost = this.estimateInputCost(inputTokens, options?.provider, options?.model, record)
    const reserved = inputCost + output

    if (usage.requests + 1 > budget.maxRequests) {
      return {
        allowed: false,
        exhausted: true,
        code: 'REQUESTS_EXHAUSTED',
        message: `工作计划请求上限 ${budget.maxRequests} 次已用完（角色 ${role}），未发送新请求`,
      }
    }

    const currentBilled = Number.isFinite(Number(usage.billedTokens))
      ? Number(usage.billedTokens)
      : computeEffectiveTokens(usage)
    if (currentBilled + reserved > budget.maxTotalTokens) {
      return {
        allowed: false,
        exhausted: true,
        code: 'HARD_CAP',
        message: `工作计划 Token 预算不足（Token 硬上限）：已预留 ${currentBilled}，本次输入估算 ${inputTokens}（按缓存命中折算计 ${inputCost}）+ 输出预留 ${output}，合计 ${currentBilled + reserved} > 总上限 ${budget.maxTotalTokens}（角色 ${role}）；未发送新请求`,
      }
    }

    const roleBilled = roleBilledTokens[role] ?? roleTokens[role] ?? 0
    const reviewReserve = role === 'review' ? (budget.reviewReserveTokens ?? 0) : 0
    if (reviewReserve > 0 && roleBilled + reserved > reviewReserve) {
      return {
        allowed: false,
        code: 'REVIEW_RESERVE',
        message: '工作计划独立复盘的预留 Token 已用完；未发送新请求',
      }
    }

    let finalAnswer = false
    if (role === 'executor') {
      // coordinator 角色在 begin() 里直接返回 null，因此其用量恒为 0；不再叠加这个死项。
      const executionUsed = roleBilledTokens.executor ?? roleTokens.executor ?? 0
      const executionLimit = budget.maxTotalTokens
        - (budget.rootReserveTokens ?? 0)
        - activeReviewReserve(budget)
      // 子任务自己的份额（仅在带 subtaskId 时生效）：一个子代理超额不影响其他子任务。
      const subtaskShare = subtaskId ? subtaskShareFor(record, subtaskId) : null
      const subtaskExceeded = Boolean(subtaskShare && subtaskShare.limit > 0 && subtaskShare.used + reserved > subtaskShare.limit)
      if (executionUsed + reserved > executionLimit || subtaskExceeded) {
        // 「最后一次交付」放行：执行份额已用完、但总硬上限仍够，且子代理已经产出过真实工作
        // （usage.requests > 0）时，恰好放行一次，让它把已收集的成果写成最终答复；
        // 否则这些成果会被整段丢弃。放行后继续拒绝，杜绝循环；总硬上限永不放松。
        const withinHardCap = currentBilled + reserved <= budget.maxTotalTokens
        // 机会下沉到子任务维度：带 subtaskId 时只看这个子任务自己有没有既往工作、
        // 它自己的机会有没有被用掉；不带时保持原有的计划级语义（既有断言依赖它）。
        const subtaskState = subtaskId ? usage.subtaskUsage?.[subtaskId] : null
        const hasPriorWork = subtaskId
          ? (subtaskState ? Number(subtaskState.requests) > 0 : Number(usage.requests) > 0)
          : Number(usage.requests) > 0
        const alreadyGranted = subtaskId
          ? usage.subtaskFinalAnswer?.[subtaskId]?.granted === true
          : usage.finalAnswerGranted === true
        if (withinHardCap && hasPriorWork && !alreadyGranted) {
          finalAnswer = true
        } else {
          const exhaustedNote = alreadyGranted ? '最终答复机会已用完；' : ''
          return {
            allowed: false,
            code: 'EXECUTION_SHARE',
            message: `工作计划执行阶段 Token 份额不足：已预留 ${executionUsed}，本次需要 ${reserved}（输入估算 ${inputTokens}，按缓存命中折算后计 ${inputCost} + 输出预留 ${output}），执行上限 ${executionLimit}（总上限 ${budget.maxTotalTokens}）；${exhaustedNote}未发送新请求`,
          }
        }
      }
    }

    return { allowed: true, role, reserved, inputTokens, inputCost, output, finalAnswer, subtaskId }
  }

  // 预检：不改变任何状态地复算一次闸门判定。
  // 引擎据此把子代理切到「立即收尾」模式，避免放行的最后一次额度又被当成普通请求用掉。
  preflight(options) {
    return this.#evaluate(options)
  }

  begin(options) {
    this.#sweepStaleTickets()
    const entry = this.binding(options?.sessionId)
    if (!entry) return null

    const { record } = entry
    const role = normalizeRole(entry.role)
    if (role === 'root' || role === 'coordinator') {
      return null
    }

    record.usage ??= emptyUsage()
    record.budget ??= budgetFor(record.plan?.complexity)
    const usage = record.usage
    const budget = record.budget

    usage.roleTokens ??= {}
    usage.roleBilledTokens ??= { ...usage.roleTokens }
    if (typeof usage.billedTokens !== 'number' || !Number.isFinite(usage.billedTokens)) {
      usage.billedTokens = computeEffectiveTokens(usage)
    }

    const decision = this.#evaluate(options)
    if (!decision.allowed) {
      if (decision.exhausted === true) usage.budgetExhausted = true
      throw createBudgetError(decision.message, usage, budget)
    }

    const { reserved, finalAnswer, subtaskId } = decision
    const sessionKey = String(options?.sessionId ?? '')
    // 空 sessionId 不再与其它缺键请求共用同一个 '' 桶（那会让所有无会话请求共用一条基线）。
    if (sessionKey) {
      // 记下这次请求的输入估算，作为下一次请求的基线（与账本判定同一把尺子）。
      this.sessionInputs.set(sessionKey, {
        inputTokens: Number(decision.inputTokens) || 0,
        provider: options?.provider,
        model: options?.model,
        at: Date.now(),
      })
      // 基线已更新：自此刻起的新增上下文属于下一次请求。
      this.sessionGrowth.set(sessionKey, 0)
    }
    usage.requests += 1
    usage.totalTokens += reserved
    usage.billedTokens += reserved
    usage.estimatedTokens += reserved
    const roleBilled = usage.roleBilledTokens[role] ?? usage.roleTokens[role] ?? 0
    usage.roleTokens[role] = (usage.roleTokens[role] ?? 0) + reserved
    usage.roleBilledTokens[role] = roleBilled + reserved
    usage.source = usage.actualUsageRequests ? 'mixed' : 'estimated'
    if (finalAnswer) usage.finalAnswerGranted = true
    // 在途预留显式登记：泄漏可观测、重载可对账（结算时在 finish 里扣减）。
    usage.pendingReservations = (Number(usage.pendingReservations) || 0) + reserved

    let subtaskEntry = null
    if (subtaskId) {
      subtaskEntry = this.#subtaskUsage(usage, subtaskId)
      subtaskEntry.requests += 1
      subtaskEntry.reservedTokens += reserved
      subtaskEntry.billedTokens += reserved
      if (finalAnswer) this.#subtaskFinalAnswer(usage, subtaskId).granted = true
    }

    const ticket = {
      record,
      role,
      reserved,
      usage: null,
      settled: false,
      finalAnswer,
      subtaskId: subtaskId ?? null,
      estimatedInputTokens: Number(decision.inputTokens) || 0,
      createdAt: Date.now(),
      sawContent: false,
      shadow: false,
      provider: options?.provider,
      model: options?.model,
    }
    this.tickets.add(ticket)
    return ticket
  }

  // 根/协调角色：只统计、不占额度（绝不写入 record.usage），返回一张「影子票据」。
  beginRootShadow(options) {
    const entry = this.binding(options?.sessionId)
    if (!entry) return null
    const ticket = {
      record: entry.record,
      role: normalizeRole(entry.role),
      reserved: 0,
      usage: null,
      settled: false,
      finalAnswer: false,
      subtaskId: null,
      estimatedInputTokens: 0,
      createdAt: Date.now(),
      sawContent: false,
      shadow: true,
      provider: options?.provider,
      model: options?.model,
    }
    this.tickets.add(ticket)
    return ticket
  }

  #recordRootUsage(ticket) {
    const actual = ticket.usage
    if (!actual) return
    const stats = this.rootStats.get(ticket.record) ?? {
      requests: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0,
      cacheReadTokens: 0, cacheWriteTokens: 0, billedTokens: 0,
    }
    stats.requests += 1
    stats.inputTokens += nonNegativeInt(actual.inputTokens)
    stats.outputTokens += nonNegativeInt(actual.outputTokens)
    stats.reasoningTokens += nonNegativeInt(actual.reasoningTokens)
    stats.cacheReadTokens += nonNegativeInt(actual.cacheReadTokens)
    stats.cacheWriteTokens += nonNegativeInt(actual.cacheWriteTokens)
    stats.billedTokens += nonNegativeInt(actual.inputTokens)
      + Math.max(nonNegativeInt(actual.outputTokens), nonNegativeInt(actual.reasoningTokens))
      + nonNegativeInt(actual.cacheWriteTokens)
      + Math.ceil(nonNegativeInt(actual.cacheReadTokens) * CACHE_READ_BILLING_WEIGHT)
    this.rootStats.set(ticket.record, stats)
  }

  rootUsageFor(record) {
    const stats = this.rootStats.get(record)
    return stats ? { ...stats } : null
  }

  #subtaskUsage(usage, subtaskId) {
    usage.subtaskUsage ??= {}
    const entry = usage.subtaskUsage[subtaskId] ?? { requests: 0, reservedTokens: 0, billedTokens: 0 }
    usage.subtaskUsage[subtaskId] = entry
    return entry
  }

  #subtaskFinalAnswer(usage, subtaskId) {
    usage.subtaskFinalAnswer ??= {}
    const entry = usage.subtaskFinalAnswer[subtaskId] ?? { granted: false, refunds: 0, rearms: 0 }
    usage.subtaskFinalAnswer[subtaskId] = entry
    return entry
  }

  // 「被放行、有用量、但零可见正文」时的有界补发：独立计数（finalAnswerRearms），封顶 1 次。
  // 不触碰既有的归还通道（MAX_FINAL_ANSWER_REFUNDS / 零用量才归还 / finalAnswerGranted 置位清除）。
  rearmFinalAnswer(record, subtaskId = null) {
    const usage = record?.usage
    if (!usage) return { ok: false, reason: 'NO_USAGE' }
    const planRearms = Number(usage.finalAnswerRearms ?? 0)
    if (planRearms >= MAX_FINAL_ANSWER_REARMS) return { ok: false, reason: 'REARM_LIMIT' }
    if (subtaskId) {
      const entry = this.#subtaskFinalAnswer(usage, subtaskId)
      if (Number(entry.rearms ?? 0) >= MAX_FINAL_ANSWER_REARMS) return { ok: false, reason: 'REARM_LIMIT' }
      entry.rearms = Number(entry.rearms ?? 0) + 1
      entry.granted = false
    }
    usage.finalAnswerRearms = planRearms + 1
    return { ok: true, rearms: usage.finalAnswerRearms }
  }

  // 兜底结算：宿主丢弃迭代器时 finally 不会跑，这里把在途票据一次性结清。
  // 有实测用量 → 保留；没有 → 归还（且必须没产出过任何内容）。
  settleAll(options = {}) {
    const refund = options.refund !== false
    let settled = 0
    let refunded = 0
    let tokens = 0
    for (const ticket of [...this.tickets]) {
      if (!ticket || ticket.settled) continue
      const canRefund = refund && !ticket.usage && ticket.sawContent !== true && ticket.shadow !== true
      this.finish(ticket, { refund: canRefund })
      settled += 1
      tokens += Number(ticket.reserved) || 0
      if (canRefund) refunded += 1
    }
    return { settled, refunded, tokens }
  }

  // 重载对账：账本重建后，本地已没有任何票据，却还挂着在途预留 →
  // 按「已经花掉」保守处理（只清零登记、绝不归还），宁可额度偏紧也不超发。
  reconcilePending(record) {
    const usage = record?.usage
    if (!usage) return { reconciled: 0 }
    const pending = Number(usage.pendingReservations) || 0
    if (pending <= 0) return { reconciled: 0 }
    for (const ticket of this.tickets) {
      if (ticket?.record === record && ticket.settled !== true) return { reconciled: 0 }
    }
    usage.pendingReservations = 0
    usage.reconciledReservations = (Number(usage.reconciledReservations) || 0) + pending
    return { reconciled: pending }
  }

  pendingSummary() {
    let count = 0
    let tokens = 0
    for (const ticket of this.tickets) {
      if (ticket?.shadow === true || ticket?.settled === true) continue
      count += 1
      tokens += Number(ticket.reserved) || 0
    }
    return { count, tokens }
  }

  // 陈旧票据清扫：超过 TTL 仍未结算的票据按「已花掉」保守结算，避免无限期占着在途预留。
  #sweepStaleTickets() {
    const now = Date.now()
    for (const ticket of [...this.tickets]) {
      if (!ticket || ticket.settled) continue
      const createdAt = Number(ticket.createdAt) || now
      if (now - createdAt <= TICKET_TTL_MS) continue
      this.finish(ticket, { refund: false })
    }
  }

  observe(ticket, value) {
    if (!ticket || !value || typeof value !== 'object') return
    ticket.usage = {
      inputTokens: nonNegativeInt(value.inputTokens),
      outputTokens: nonNegativeInt(value.outputTokens),
      reasoningTokens: nonNegativeInt(value.reasoningTokens),
      cacheReadTokens: nonNegativeInt(value.cacheReadTokens),
      cacheWriteTokens: nonNegativeInt(value.cacheWriteTokens),
      totalTokens: nonNegativeInt(value.totalTokens),
    }
  }

  finish(ticket, options = {}) {
    if (!ticket || ticket.settled) return
    ticket.settled = true
    this.tickets.delete(ticket)

    // 根/协调角色只统计、不占额度（绝不写入 record.usage）。
    if (ticket.shadow === true) {
      this.#recordRootUsage(ticket)
      return
    }

    const usage = ticket.record?.usage
    const budget = ticket.record?.budget
    if (usage) {
      usage.pendingReservations = Math.max(0, (Number(usage.pendingReservations) || 0) - (Number(ticket.reserved) || 0))
    }
    if (!usage) return

    usage.roleTokens ??= {}
    usage.roleBilledTokens ??= { ...usage.roleTokens }
    const subtaskId = ticket.subtaskId ?? null
    const subtask = subtaskId ? this.#subtaskUsage(usage, subtaskId) : null

    // 归还条件收紧：必须「没有任何 usage 块」且「流在产出任何内容之前就结束」。
    // 只要已经吐出过正文或工具调用，就说明这次请求真的花了钱，不能再当没发生过。
    if (!ticket.usage && options?.refund === true && ticket.sawContent !== true) {
      usage.requests = Math.max(0, usage.requests - 1)
      usage.totalTokens = Math.max(0, usage.totalTokens - ticket.reserved)
      usage.billedTokens = Math.max(0, (usage.billedTokens ?? usage.totalTokens) - ticket.reserved)
      usage.estimatedTokens = Math.max(0, usage.estimatedTokens - ticket.reserved)
      usage.roleTokens[ticket.role] = Math.max(0, (usage.roleTokens[ticket.role] ?? 0) - ticket.reserved)
      usage.roleBilledTokens[ticket.role] = Math.max(0, (usage.roleBilledTokens[ticket.role] ?? 0) - ticket.reserved)
      usage.source = usage.actualUsageRequests
        ? (usage.estimatedTokens ? 'mixed' : 'actual')
        : (usage.estimatedTokens ? 'estimated' : 'none')
      usage.budgetExhausted = Boolean(budget && usage.billedTokens >= budget.maxTotalTokens)
      // 被放行的「最终答复」请求若完全没有产生用量（如上游直接报错），归还这次机会，
      // 让子代理还能再尝试一次交付；一旦产生真实用量就不再归还。
      // 归还次数有上限：否则「上游一直失败」会让同一个机会被无限次放行，白烧额度。
      if (subtask) {
        subtask.requests = Math.max(0, subtask.requests - 1)
        subtask.reservedTokens = Math.max(0, subtask.reservedTokens - ticket.reserved)
        subtask.billedTokens = Math.max(0, subtask.billedTokens - ticket.reserved)
      }
      if (ticket.finalAnswer === true) {
        const refunds = Number(usage.finalAnswerRefunds ?? 0)
        if (refunds < MAX_FINAL_ANSWER_REFUNDS) {
          usage.finalAnswerRefunds = refunds + 1
          usage.finalAnswerGranted = false
        }
        if (subtaskId) {
          const entry = this.#subtaskFinalAnswer(usage, subtaskId)
          const subRefunds = Number(entry.refunds ?? 0)
          if (subRefunds < MAX_FINAL_ANSWER_REFUNDS) {
            entry.refunds = subRefunds + 1
            entry.granted = false
          }
        }
      }
      return
    }

    if (ticket.usage) {
      const actual = ticket.usage
      const componentTotal = actual.inputTokens + actual.outputTokens + actual.cacheReadTokens + actual.cacheWriteTokens
      const exactTotal = actual.totalTokens || componentTotal
      // 推理 token 不得被漏算：多数供应商把它算在 output 里（取较大者即可，不重复计）；
      // 若供应商把它单列且大于 output，也不会低估。系数待真实任务校准。
      const billedOutput = Math.max(actual.outputTokens, actual.reasoningTokens)
      const billedTotal = componentTotal > 0
        ? actual.inputTokens + billedOutput + actual.cacheWriteTokens + Math.ceil(actual.cacheReadTokens * CACHE_READ_BILLING_WEIGHT)
        : exactTotal

      usage.totalTokens = Math.max(0, usage.totalTokens - ticket.reserved + exactTotal)
      usage.billedTokens = Math.max(0, usage.billedTokens - ticket.reserved + billedTotal)
      usage.roleTokens[ticket.role] = Math.max(0, (usage.roleTokens[ticket.role] ?? 0) - ticket.reserved + exactTotal)
      usage.roleBilledTokens[ticket.role] = Math.max(0, (usage.roleBilledTokens[ticket.role] ?? 0) - ticket.reserved + billedTotal)
      usage.estimatedTokens = Math.max(0, usage.estimatedTokens - ticket.reserved)

      usage.inputTokens += actual.inputTokens
      usage.outputTokens += actual.outputTokens
      usage.reasoningTokens += actual.reasoningTokens
      usage.cacheReadTokens += actual.cacheReadTokens
      usage.cacheWriteTokens += actual.cacheWriteTokens
      usage.actualUsageRequests += 1
      usage.source = usage.estimatedTokens ? 'mixed' : 'actual'

      // 记下这个模型真实的缓存命中比例与估算校准系数：下一次估算必须用同一把尺子。
      this.#recordPrice(ticket.provider, ticket.model, actual, ticket.estimatedInputTokens, ticket.record)
      if (subtask) {
        subtask.reservedTokens = Math.max(0, subtask.reservedTokens - ticket.reserved)
        subtask.billedTokens = Math.max(0, subtask.billedTokens - ticket.reserved + billedTotal)
      }
    }

    if (budget) {
      usage.budgetExhausted = usage.billedTokens >= budget.maxTotalTokens
    }
  }
}
