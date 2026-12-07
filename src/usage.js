import { estimateMessagesTokens } from './budget.js'

export const TASK_BUDGETS = Object.freeze({
  simple: Object.freeze({ maxRequests: 24, maxTotalTokens: 64_000, maxOutputTokens: 4096, effort: 'low' }),
  standard: Object.freeze({ maxRequests: 48, maxTotalTokens: 240_000, maxOutputTokens: 12288, effort: 'high' }),
  complex: Object.freeze({ maxRequests: 96, maxTotalTokens: 500_000, maxOutputTokens: 16384, effort: 'max' }),
})

const CACHE_READ_BILLING_WEIGHT = 0.15
// 「最后一次交付」的机会最多归还一次：保证「总共只放行一次」的语义不被绕过。
const MAX_FINAL_ANSWER_REFUNDS = 1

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

  #priceKey(provider, model) {
    return `${String(provider ?? '').toLowerCase()}/${String(model ?? '').toLowerCase()}`
  }

  // 命中缓存的上下文按 0.15 计费：估算必须与实际结算（finish 里的公式）用同一把尺子，
  // 否则会把「已经打过折的历史」和「按全价估算的下一次」相加，提前掐死子代理。
  cacheFactor(provider, model) {
    const stats = this.priceStats.get(this.#priceKey(provider, model))
    if (!stats) return 1
    const context = stats.inputTokens + stats.cacheReadTokens
    if (context <= 0) return 1
    const ratio = Math.min(1, Math.max(0, stats.cacheReadTokens / context))
    return ratio * CACHE_READ_BILLING_WEIGHT + (1 - ratio)
  }

  estimateInputCost(inputTokens, provider, model) {
    const tokens = Math.max(0, Number(inputTokens) || 0)
    return Math.max(0, Math.ceil(tokens * this.cacheFactor(provider, model)))
  }

  #recordPrice(provider, model, usage) {
    if (!usage) return
    const key = this.#priceKey(provider, model)
    const stats = this.priceStats.get(key) ?? { inputTokens: 0, cacheReadTokens: 0, contextTokens: 0, requests: 0 }
    stats.inputTokens += nonNegativeInt(usage.inputTokens)
    stats.cacheReadTokens += nonNegativeInt(usage.cacheReadTokens)
    stats.requests += 1
    // 最近一次请求的上下文规模：下一次请求的输入成本按它估算。
    stats.contextTokens = nonNegativeInt(usage.inputTokens) + nonNegativeInt(usage.cacheReadTokens)
    this.priceStats.set(key, stats)
  }

  // 在拿不到 messages 的地方（宿主 agent/request 事件只带 agent/turn/step）估算下一次输入成本。
  // 口径必须与账本一致：上一次请求的输入估算 + 本轮新增的上下文量，
  // 再按同一套缓存折算系数换算成成本；否则引擎给出的输出上限会把请求顶出剩余份额。
  estimateNextInputCost(sessionId, provider, model) {
    const last = this.sessionInputs.get(String(sessionId ?? ''))
    const base = Number(last?.inputTokens) || 0
    if (base <= 0) return 0
    const growth = this.sessionGrowth.get(String(sessionId ?? '')) ?? 0
    return this.estimateInputCost(
      base + Math.max(0, Number(growth) || 0),
      provider ?? last?.provider,
      model ?? last?.model,
    )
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

    const inputTokens = estimateMessagesTokens(options?.messages, options?.tools, options?.system)
    const output = Math.max(1, Math.floor(Number(options?.maxTokens) || budget.maxOutputTokens))
    const inputCost = this.estimateInputCost(inputTokens, options?.provider, options?.model)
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
      if (executionUsed + reserved > executionLimit) {
        // 「最后一次交付」放行：执行份额已用完、但总硬上限仍够，且子代理已经产出过真实工作
        // （usage.requests > 0）时，恰好放行一次，让它把已收集的成果写成最终答复；
        // 否则这些成果会被整段丢弃。放行后继续拒绝，杜绝循环；总硬上限永不放松。
        const withinHardCap = currentBilled + reserved <= budget.maxTotalTokens
        const hasPriorWork = usage.requests > 0
        if (withinHardCap && hasPriorWork && usage.finalAnswerGranted !== true) {
          finalAnswer = true
        } else {
          const exhaustedNote = usage.finalAnswerGranted === true ? '最终答复机会已用完；' : ''
          return {
            allowed: false,
            code: 'EXECUTION_SHARE',
            message: `工作计划执行阶段 Token 份额不足：已预留 ${executionUsed}，本次需要 ${reserved}（输入估算 ${inputTokens}，按缓存命中折算后计 ${inputCost} + 输出预留 ${output}），执行上限 ${executionLimit}（总上限 ${budget.maxTotalTokens}）；${exhaustedNote}未发送新请求`,
          }
        }
      }
    }

    return { allowed: true, role, reserved, inputTokens, inputCost, output, finalAnswer }
  }

  // 预检：不改变任何状态地复算一次闸门判定。
  // 引擎据此把子代理切到「立即收尾」模式，避免放行的最后一次额度又被当成普通请求用掉。
  preflight(options) {
    return this.#evaluate(options)
  }

  begin(options) {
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

    const { reserved, finalAnswer } = decision
    // 记下这次请求的输入估算，作为下一次请求的基线（与账本判定同一把尺子）。
    this.sessionInputs.set(String(options?.sessionId ?? ''), {
      inputTokens: Number(decision.inputTokens) || 0,
      provider: options?.provider,
      model: options?.model,
      at: Date.now(),
    })
    // 基线已更新：自此刻起的新增上下文属于下一次请求。
    this.sessionGrowth.set(String(options?.sessionId ?? ''), 0)
    usage.requests += 1
    usage.totalTokens += reserved
    usage.billedTokens += reserved
    usage.estimatedTokens += reserved
    const roleBilled = usage.roleBilledTokens[role] ?? usage.roleTokens[role] ?? 0
    usage.roleTokens[role] = (usage.roleTokens[role] ?? 0) + reserved
    usage.roleBilledTokens[role] = roleBilled + reserved
    usage.source = usage.actualUsageRequests ? 'mixed' : 'estimated'
    if (finalAnswer) usage.finalAnswerGranted = true

    const ticket = {
      record,
      role,
      reserved,
      usage: null,
      settled: false,
      finalAnswer,
      provider: options?.provider,
      model: options?.model,
    }
    this.tickets.add(ticket)
    return ticket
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

    const usage = ticket.record?.usage
    const budget = ticket.record?.budget
    if (!usage) return

    usage.roleTokens ??= {}
    usage.roleBilledTokens ??= { ...usage.roleTokens }

    if (!ticket.usage && options?.refund === true) {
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
      if (ticket.finalAnswer === true) {
        const refunds = Number(usage.finalAnswerRefunds ?? 0)
        if (refunds < MAX_FINAL_ANSWER_REFUNDS) {
          usage.finalAnswerRefunds = refunds + 1
          usage.finalAnswerGranted = false
        }
      }
      return
    }

    if (ticket.usage) {
      const actual = ticket.usage
      const componentTotal = actual.inputTokens + actual.outputTokens + actual.cacheReadTokens + actual.cacheWriteTokens
      const exactTotal = actual.totalTokens || componentTotal
      const billedTotal = componentTotal > 0
        ? actual.inputTokens + actual.outputTokens + actual.cacheWriteTokens + Math.ceil(actual.cacheReadTokens * CACHE_READ_BILLING_WEIGHT)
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

      // 记下这个模型真实的缓存命中比例：下一次估算必须用同一把尺子。
      this.#recordPrice(ticket.provider, ticket.model, actual)
    }

    if (budget) {
      usage.budgetExhausted = usage.billedTokens >= budget.maxTotalTokens
    }
  }
}
