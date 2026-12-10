// 用量账本（9.1.0 第三次全量重写）：所有花钱的地方先"占额"，跑完再按实测"结算"。
//
// 只有两个动作，口径唯一：
//   - 派活前：`tryReserve(estimateRunTokens(subtask))`。查与占在同一个同步片段里完成，
//     中间没有 await，所以并发子任务按到达顺序排队，第 N 个一定看得见前 N-1 个的在途占额。
//   - 跑完后：`settle(预留额, 实测用量)`。先退回预留，再按实测入账（实测超预估也如实记）。
//
// 四条不可破坏的规矩：
//   1. 计费口径 = input + output + cacheRead + cacheWrite + estimated（缓存命中也是钱）。
//   2. 估算与实测分开记：估算只进 estimatedTokens，永不冒充 inputTokens。
//   3. 脏值清洗：NaN/负数/小数/Infinity 进不了账；加法溢出截断在安全整数。
//   4. 记账写回同一个 plan.usage 对象，别处持有的引用不会变成过期快照。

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

/** 账本快照：给界面/报告用的一份只读视图（usage 是副本，改了不影响计划） */
export interface LedgerSnapshot {
  used: number
  remaining: number
  reserved: number
  max: number
  reserveTokens: number
  usage: PlanUsage
}

/** 单次子任务执行的估算下限/上限 */
const RUN_TOKENS_FLOOR = 800
const RUN_TOKENS_CEILING = 8_000

/** 任务种类的基础开销：代码类要读文件、跑命令、写更长产出，所以最高 */
const KIND_BASE: Record<TaskKind, number> = {
  analysis: 1_000,
  code: 2_600,
  data: 1_800,
  doc: 1_500,
  mixed: 2_000,
}

/** 工作量系数：large 按契约还要继续拆，但仍按更大的额度占额，避免拆完就超支 */
const WORKLOAD_FACTOR: Record<Workload, number> = {
  small: 0.8,
  medium: 1,
  large: 1.4,
}

/** 每条验收项的证据书写与核验成本（写 "A1: pass | 证据"、跑一次核验都要花 token） */
const ACCEPTANCE_TOKENS = 120

/** 中文大约 2 个字符 ≈ 1 token（任务书每个字都要当一次输入付钱） */
const CHARS_PER_TOKEN = 2

/** 任意输入 → 合法的非负安全整数（宁可少算，也不让脏值毁掉整本账） */
function toCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0
  if (value <= 0) return 0
  if (value >= Number.MAX_SAFE_INTEGER) return Number.MAX_SAFE_INTEGER
  return Math.floor(value)
}

/** 安全加法：超过安全整数就截断，绝不产生 Infinity/NaN */
function safeAdd(left: number, right: number): number {
  const sum = toCount(left) + toCount(right)
  return Number.isSafeInteger(sum) ? sum : Number.MAX_SAFE_INTEGER
}

/** 把磁盘/旧档/脏数据里的用量清洗成合法值（不修改入参对象） */
function cleanUsage(input: Partial<PlanUsage> | null | undefined): PlanUsage {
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

function lengthOf(value: unknown): number {
  return typeof value === 'string' ? value.length : 0
}

/** 从系数表里取值：键不合法就用 fallback（脏 kind/workload 不会算出 NaN） */
function factorOf<T extends string>(table: Record<T, number>, key: unknown, fallback: number): number {
  if (typeof key !== 'string') return fallback
  const value = (table as Record<string, number | undefined>)[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

/**
 * 估算"派一个子任务出去要占多少 token"。
 *
 * 依据全是任务书里能直接算出来的确定量，不拍脑袋：
 *   - 任务书长度（标题/目标/输入/主产物/验收/质量）÷2 ≈ tokens，再乘 2（子代理答复与自检也花一份）；
 *   - 每条验收按 120 tokens（写证据行、跑一次核验）；
 *   - kind 决定基础开销（代码 > 混合 > 数据 > 文档 > 分析）；
 *   - workload 再乘系数（large 1.4，虽然按契约 large 还要继续拆）。
 *
 * 结果永远是 [800, 8000] 的整数；估算只用于派活前占额，跑完由 settle 用实测覆盖。
 */
export function estimateRunTokens(subtask: Subtask): number {
  const inputs = Array.isArray(subtask?.inputs) ? subtask.inputs : []
  const acceptance = Array.isArray(subtask?.acceptance) ? subtask.acceptance : []
  const quality = Array.isArray(subtask?.quality) ? subtask.quality : []

  let briefChars = lengthOf(subtask?.title) + lengthOf(subtask?.goal) + lengthOf(subtask?.deliverable)
  for (const item of inputs) briefChars += lengthOf(item)
  for (const item of acceptance) briefChars += lengthOf(item?.text)
  for (const item of quality) briefChars += lengthOf(item)

  const briefTokens = Math.ceil(briefChars / CHARS_PER_TOKEN)
  const acceptanceCost = acceptance.length * ACCEPTANCE_TOKENS
  const kindBase = factorOf(KIND_BASE, subtask?.kind, KIND_BASE.mixed)
  const workloadFactor = factorOf(WORKLOAD_FACTOR, subtask?.workload, 1)

  const raw = Math.ceil((briefTokens * 2 + acceptanceCost + kindBase) * workloadFactor)
  if (!Number.isFinite(raw)) return RUN_TOKENS_FLOOR
  return Math.min(RUN_TOKENS_CEILING, Math.max(RUN_TOKENS_FLOOR, Math.floor(raw)))
}

/**
 * 用量账本。构造时传入计划对象，账本直接读写 `plan.usage` 与 `plan.budget`，
 * 所以调用方保存计划时拿到的一定是最新账。
 */
export class Ledger {
  private readonly plan: Plan

  /** 已派出去但还没结算的占额（进程内内存；重启归零是安全的，因为重启后没有在途任务） */
  private reservedTokens = 0

  constructor(plan: Plan) {
    this.plan = plan
  }

  /** 计费口径：input + output + cacheRead + cacheWrite + estimated */
  used(): number {
    const usage = cleanUsage(this.plan.usage)
    const actual = safeAdd(
      safeAdd(usage.inputTokens, usage.outputTokens),
      safeAdd(usage.cacheReadTokens, usage.cacheWriteTokens),
    )
    return safeAdd(actual, usage.estimatedTokens)
  }

  /** 预算上限与必须留住的额度（脏数据在这里清洗；预留不会超过总预算） */
  private caps(): { maxTokens: number; reserveTokens: number } {
    const budget = this.plan.budget as Partial<Plan['budget']> | undefined
    const maxTokens = toCount(budget?.maxTokens)
    return { maxTokens, reserveTokens: Math.min(toCount(budget?.reserveTokens), maxTokens) }
  }

  /** 还能用于"派新活"的 token：扣掉已用、在途占额与必须留住的 reserveTokens */
  remaining(): number {
    const { maxTokens, reserveTokens } = this.caps()
    const available = maxTokens - this.used() - this.reservedTokens - reserveTokens
    return Math.max(0, Number.isFinite(available) ? Math.floor(available) : 0)
  }

  /**
   * 只查不占：`used + reserved + n + reserveTokens <= maxTokens`。
   * 查完必须紧接着同步调用 reserve（或直接用 tryReserve），中间不允许 await。
   */
  canAfford(estimateTokens: number): boolean {
    const estimate = toCount(estimateTokens)
    const { maxTokens, reserveTokens } = this.caps()
    const total = safeAdd(safeAdd(this.used(), this.reservedTokens), safeAdd(estimate, reserveTokens))
    return total <= maxTokens
  }

  /** 原子占额（同步操作，不会被 await 打断）；调用方负责先确认付得起 */
  reserve(estimateTokens: number): void {
    const amount = toCount(estimateTokens)
    if (amount === 0) return
    this.reservedTokens = safeAdd(this.reservedTokens, amount)
  }

  /** 原子"查 + 占"：true 表示已占额，可以放心 await 去跑；false 表示一分钱都没占 */
  tryReserve(estimateTokens: number): boolean {
    if (!this.canAfford(estimateTokens)) return false
    this.reserve(estimateTokens)
    return true
  }

  /** 结算：先扣回这段占额（多余预留自动退回），再按实测入账；不会把别人的占额误退 */
  settle(reserved: number, actual: LedgerUsage): void {
    const held = toCount(reserved)
    this.reservedTokens = Math.max(0, this.reservedTokens - held)
    this.add(actual)
  }

  /** 按实际用量累加：实测四项与估算分开加；非法值清洗后入账；原地写回 plan.usage */
  add(usage: LedgerUsage): void {
    const incoming = cleanUsage(usage)
    const current = cleanUsage(this.plan.usage)
    const next: PlanUsage = {
      requests: safeAdd(current.requests, incoming.requests),
      inputTokens: safeAdd(current.inputTokens, incoming.inputTokens),
      outputTokens: safeAdd(current.outputTokens, incoming.outputTokens),
      cacheReadTokens: safeAdd(current.cacheReadTokens, incoming.cacheReadTokens),
      cacheWriteTokens: safeAdd(current.cacheWriteTokens, incoming.cacheWriteTokens),
      estimatedTokens: safeAdd(current.estimatedTokens, incoming.estimatedTokens),
    }
    this.plan.usage.requests = next.requests
    this.plan.usage.inputTokens = next.inputTokens
    this.plan.usage.outputTokens = next.outputTokens
    this.plan.usage.cacheReadTokens = next.cacheReadTokens
    this.plan.usage.cacheWriteTokens = next.cacheWriteTokens
    this.plan.usage.estimatedTokens = next.estimatedTokens
    this.plan.updatedAt = Date.now()
  }

  /** 是否已经一分钱都花不出去（必须留住的 reserveTokens 不算可用） */
  exhausted(): boolean {
    return this.remaining() <= 0
  }

  /** 完整快照：已用、可用、在途占额、总预算、预留额度、明细用量（副本） */
  snapshot(): LedgerSnapshot {
    const { maxTokens, reserveTokens } = this.caps()
    return {
      used: this.used(),
      remaining: this.remaining(),
      reserved: this.reservedTokens,
      max: maxTokens,
      reserveTokens,
      usage: cleanUsage(this.plan.usage),
    }
  }
}
