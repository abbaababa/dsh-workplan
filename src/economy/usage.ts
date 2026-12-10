// 用量账本（9.1.0 重写）：所有花钱的地方都先在这里"占额"，跑完再按实际"结算"。
//
// 9.0.0 的四个病根与这里的修复：
//   1. "先查后跑"：`guard()` 查完到真正开跑之间隔着 await，并发子任务各自通过闸门，
//      一起越过预算（超支最多 (并发数−1) 倍）。现在改成 `reserve()` 先占额：占额是
//      同进程内的同步操作，不会被 await 打断；下一个子任务再查时已经看得到这笔占额。
//   2. 估算与实账两张皮：调用方随意传 3000，实际入账用另一套估算。现在"派活前的估算"
//      统一由 `estimateRunTokens(subtask)` 产出，"跑完后的实际"由模型 usage 经 `settle`
//      入账；占额与结算用的是同一套口径，账本不会自相矛盾。
//   3. 缓存命中的输入没记账：计费口径 = input + output + cacheRead + cacheWrite，
//      缓存命中也是钱，全部计入 `used()`。
//   4. 估算被冒充实测：估算单独记在 `estimatedTokens`，永远不并进 `inputTokens`；
//      用户看到的是"实测几项 + 估算一项"，而不是假数字。
//
// 并发为什么不会超支（关键不变量）：
//   - 预算公式只有一条：`used + reserved + n + reserveTokens <= maxTokens`。
//     其中 `reserved` 是所有"已派出去、还没结算"的占额之和。
//   - Node/DSH 是单线程事件循环：一段不含 await 的同步代码天然原子。调用方必须把
//     `canAfford(estimate)`（或更推荐的 `tryReserve(estimate)`）与"占额"放在同一个
//     同步片段里，之后才允许 await 去跑子任务。于是 4 个并发子任务按到达顺序排队占额，
//     第 4 个再查时前 3 个的占额已经在 `reserved` 里，闸门直接拒绝。
//   - 结算时先把这段占额从 `reserved` 扣回，再按实测累加，既不重复记账，也不会
//     "占着额却忘了退"。
//
// 记账纪律：
//   - 任何一次记账都写回 `plan.usage`（单一事实来源），并同步 `plan.updatedAt`。
//   - NaN / 负数 / 小数 / 非数字一律清洗为合法计数；加法溢出安全截断在
//     Number.MAX_SAFE_INTEGER，账本里不会出现 NaN、Infinity 或负数。

import type { Plan, PlanUsage, Subtask, TaskKind, Workload } from '../core/types.js'

/** 一次记账的用量：实测四项 + 估算一项（估算与实测永远分开） */
export interface LedgerUsage {
  requests: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  estimatedTokens: number
}

/** 单次子任务执行的估算下限/上限（与契约一致：最小 800、最大 8000） */
const MIN_RUN_TOKENS = 800
const MAX_RUN_TOKENS = 8_000

/** 不同任务种类的基础开销：代码类要读文件、跑命令、写更长产出，因此最高 */
const KIND_BASE: Record<TaskKind, number> = {
  analysis: 1_000,
  code: 2_600,
  data: 1_800,
  doc: 1_500,
  mixed: 2_000,
}

/** 工作量系数：large 必须继续拆，但仍按更大的估算占额，避免拆完还超支 */
const WORKLOAD_FACTOR: Record<Workload, number> = {
  small: 0.8,
  medium: 1,
  large: 1.4,
}

/** 每条验收项的证据书写与核验成本（写 A1: pass | 证据、跑核验都要花 token） */
const ACCEPTANCE_COST = 120

/** 中文约 2 个字符 ≈ 1 token；任务书每个字都要在一次请求里当输入付钱 */
const CHARS_PER_TOKEN = 2

/**
 * 把任意输入清洗成"合法的非负安全整数"。
 * - NaN / Infinity / 非 number → 0（宁可少算，不让脏值毁掉整本账）
 * - 负数 → 0
 * - 小数 → 向下取整
 * - 超过安全整数 → 截断到 Number.MAX_SAFE_INTEGER
 */
function toCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0
  if (value <= 0) return 0
  if (value >= Number.MAX_SAFE_INTEGER) return Number.MAX_SAFE_INTEGER
  return Math.floor(value)
}

/** 安全加法：结果超过安全整数就截断，绝不产生 Infinity/NaN */
function safeAdd(left: number, right: number): number {
  const sum = toCount(left) + toCount(right)
  if (!Number.isSafeInteger(sum)) return Number.MAX_SAFE_INTEGER
  return sum
}

/** 把可能来自磁盘/旧档/脏数据的用量清洗成合法值（不修改入参对象） */
function normalizeUsage(input: Partial<PlanUsage> | null | undefined): PlanUsage {
  const source: Partial<PlanUsage> = input ?? {}
  return {
    requests: toCount(source.requests),
    inputTokens: toCount(source.inputTokens),
    outputTokens: toCount(source.outputTokens),
    cacheReadTokens: toCount(source.cacheReadTokens),
    cacheWriteTokens: toCount(source.cacheWriteTokens),
    estimatedTokens: toCount(source.estimatedTokens),
  }
}

function textLength(value: unknown): number {
  return typeof value === 'string' ? value.length : 0
}

/**
 * 估算"派一个子任务出去要占多少 token"。
 *
 * 估算依据（都是任务书里能直接算出来的确定量，不拍脑袋）：
 *   - 任务书长度：目标、标题、输入、主产物、验收、质量要求加起来的字符数 ÷ 2 ≈ tokens；
 *     任务书要作为输入付一次，子代理的答复/自检大致再花一份，所以乘 2。
 *   - 验收条数：每条要写证据行、跑一次核验，按 120 tokens 计。
 *   - kind：不同任务种类的基础开销不同（代码 > 混合 > 数据 > 文档 > 分析）。
 *   - workload：large 的估算放大 1.4 倍（虽然按契约 large 必须继续拆）。
 *
 * 结果永远是 [800, 8000] 之间的整数；估算只用于派活前占额，跑完由 `settle` 用实测覆盖。
 */
export function estimateRunTokens(subtask: Subtask): number {
  const inputs = Array.isArray(subtask.inputs) ? subtask.inputs : []
  const acceptance = Array.isArray(subtask.acceptance) ? subtask.acceptance : []
  const quality = Array.isArray(subtask.quality) ? subtask.quality : []

  let briefChars = textLength(subtask.title) + textLength(subtask.goal) + textLength(subtask.deliverable)
  for (const item of inputs) briefChars += textLength(item)
  for (const item of acceptance) briefChars += textLength(item?.text)
  for (const item of quality) briefChars += textLength(item)

  const briefTokens = Math.ceil(briefChars / CHARS_PER_TOKEN)
  const acceptanceCost = acceptance.length * ACCEPTANCE_COST
  const kindBase = KIND_BASE[subtask.kind] ?? KIND_BASE.mixed
  const workloadFactor = WORKLOAD_FACTOR[subtask.workload] ?? 1

  const raw = Math.ceil((briefTokens * 2 + acceptanceCost + kindBase) * workloadFactor)
  if (!Number.isFinite(raw)) return MIN_RUN_TOKENS
  return Math.min(MAX_RUN_TOKENS, Math.max(MIN_RUN_TOKENS, Math.floor(raw)))
}

/** 账本快照：给界面/报告用的一份只读视图（usage 是副本，改了也不影响计划） */
export interface LedgerSnapshot {
  used: number
  remaining: number
  reserved: number
  max: number
  reserveTokens: number
  usage: PlanUsage
}

/**
 * 用量账本。构造时传入计划对象，账本直接读写 `plan.usage` 与 `plan.budget`，
 * 因此调用方保存计划时拿到的一定是最新账。
 */
export class Ledger {
  private readonly plan: Plan

  /** 已派出去但还没结算的占额（只在本进程内存里，进程重启后归零是安全的） */
  private reservedTokens = 0

  constructor(plan: Plan) {
    this.plan = plan
  }

  /** 计费口径：input + output + cacheRead + cacheWrite + estimated（缓存命中也是钱） */
  used(): number {
    const usage = normalizeUsage(this.plan.usage)
    const actual = safeAdd(
      safeAdd(usage.inputTokens, usage.outputTokens),
      safeAdd(usage.cacheReadTokens, usage.cacheWriteTokens),
    )
    return safeAdd(actual, usage.estimatedTokens)
  }

  /** 预算上限与必须留住的额度（脏数据在这里被清洗，且预留不会超过总预算） */
  private limits(): { maxTokens: number; reserveTokens: number } {
    const budget: Partial<Plan['budget']> | undefined = this.plan.budget
    const maxTokens = toCount(budget?.maxTokens)
    const reserveTokens = Math.min(toCount(budget?.reserveTokens), maxTokens)
    return { maxTokens, reserveTokens }
  }

  /** 还能用于"派新活"的 token：扣掉已用、在途占额与必须留住的 reserveTokens */
  remaining(): number {
    const { maxTokens, reserveTokens } = this.limits()
    const available = maxTokens - this.used() - this.reservedTokens - reserveTokens
    return Math.max(0, Math.floor(Number.isFinite(available) ? available : 0))
  }

  /**
   * 派活前问"付得起吗"：`used + reserved + n + reserveTokens <= maxTokens`。
   * 注意：本方法只查不占额；查完必须紧接着同步调用 `reserve(n)`（或直接用 `tryReserve`），
   * 中间不允许 await，否则并发下会重新出现"先查后跑"。
   */
  canAfford(estimateTokens: number): boolean {
    const estimate = toCount(estimateTokens)
    const { maxTokens, reserveTokens } = this.limits()
    const total = safeAdd(safeAdd(this.used(), this.reservedTokens), safeAdd(estimate, reserveTokens))
    return total <= maxTokens
  }

  /**
   * 原子占额：把 n 计入在途预留（同步操作，不会被 await 打断）。
   * 调用方必须在同一个同步片段里先 `canAfford(n)` 再 `reserve(n)`；
   * 推荐直接用 `tryReserve(n)`，一次调用完成"查 + 占"。
   */
  reserve(estimateTokens: number): void {
    const amount = toCount(estimateTokens)
    if (amount === 0) return
    this.reservedTokens = safeAdd(this.reservedTokens, amount)
  }

  /**
   * 原子"查 + 占"（契约 API 的便捷封装，等价于 canAfford 后立刻 reserve）：
   * 返回 true 表示已占额，可以放心 await 去跑；false 表示付不起，不要派活。
   */
  tryReserve(estimateTokens: number): boolean {
    if (!this.canAfford(estimateTokens)) return false
    this.reserve(estimateTokens)
    return true
  }

  /**
   * 结算：先扣回这段占额（多余预留自动退回），再按实际用量入账。
   * - 扣回按"实际占了多少"封顶，不会把别的子任务的占额误退掉；
   * - actual 超过估算时如实入账（账本只记录事实，不粉饰超支）。
   */
  settle(reserved: number, actual: LedgerUsage): void {
    const held = toCount(reserved)
    this.reservedTokens = Math.max(0, this.reservedTokens - held)
    this.add(actual)
  }

  /**
   * 按实际用量累加到 `plan.usage` 并同步 `plan.updatedAt`。
   * 实测四项与估算一项分开累加；输入先清洗，NaN/负数/溢出都进不了账。
   */
  add(usage: LedgerUsage): void {
    const incoming = normalizeUsage(usage)
    const current = normalizeUsage(this.plan.usage)
    current.requests = safeAdd(current.requests, incoming.requests)
    current.inputTokens = safeAdd(current.inputTokens, incoming.inputTokens)
    current.outputTokens = safeAdd(current.outputTokens, incoming.outputTokens)
    current.cacheReadTokens = safeAdd(current.cacheReadTokens, incoming.cacheReadTokens)
    current.cacheWriteTokens = safeAdd(current.cacheWriteTokens, incoming.cacheWriteTokens)
    current.estimatedTokens = safeAdd(current.estimatedTokens, incoming.estimatedTokens)
    // 原地写回同一份 plan.usage，避免别处持有的引用变成过期快照
    this.plan.usage.requests = current.requests
    this.plan.usage.inputTokens = current.inputTokens
    this.plan.usage.outputTokens = current.outputTokens
    this.plan.usage.cacheReadTokens = current.cacheReadTokens
    this.plan.usage.cacheWriteTokens = current.cacheWriteTokens
    this.plan.usage.estimatedTokens = current.estimatedTokens
    this.plan.updatedAt = Date.now()
  }

  /** 是否已经一分钱都花不出去（必须留住的 reserveTokens 不算可用） */
  exhausted(): boolean {
    return this.remaining() <= 0
  }

  /** 完整快照：已用、可用、在途占额、总预算、预留额度、明细用量（副本） */
  snapshot(): LedgerSnapshot {
    const { maxTokens, reserveTokens } = this.limits()
    return {
      used: this.used(),
      remaining: this.remaining(),
      reserved: this.reservedTokens,
      max: maxTokens,
      reserveTokens,
      usage: normalizeUsage(this.plan.usage),
    }
  }
}
