// 用量账本（兼容层源码重写；口径与对外契约完全不变）。
//
// 只有两个动作、一套口径：
//   - 派活前：`tryReserve(estimateRunTokens(subtask))`。查与占在同一个同步片段里完成，
//     中间没有 await，因此并发子任务按到达顺序排队，第 N 个一定看得见前 N-1 个的在途占额。
//   - 跑完后：`settle(预留额, 实测用量)`。先退回预留，再按实测入账（实测超预估也如实记）。
//
// 四条不可破坏的规矩：
//   1. 计费口径 = input + output + cacheRead + cacheWrite + estimated（缓存命中也是钱）；
//   2. 估算与实测分开记：估算只进 estimatedTokens，永不冒充 inputTokens；
//   3. 脏值清洗：NaN/负数/小数/Infinity 进不了账；加法溢出截断在安全整数；
//   4. 记账写回同一个 plan.usage 对象，别处持有的引用不会变成过期快照。
//
// 重写版把"清洗、求和、系数查表"收成三个纯函数，账本只保留在途占额一个可变字段，
// 其余状态全部以 plan 对象为唯一事实来源。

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

/* ── 一、估算表：全部是可解释的确定量 ─────────────────────────────── */

/** 单次子任务执行的估算下限/上限 */
const RUN_FLOOR = 800
const RUN_CEILING = 8_000

/** 任务种类的基础开销：代码类要读文件、跑命令、写更长产出，所以最高 */
const KIND_COST: Readonly<Record<TaskKind, number>> = {
  analysis: 1_000,
  code: 2_600,
  data: 1_800,
  doc: 1_500,
  mixed: 2_000,
}

/** 工作量系数：large 按契约还要继续拆，但仍按更大额度占额，避免拆完就超支 */
const WORKLOAD_FACTOR: Readonly<Record<Workload, number>> = {
  small: 0.8,
  medium: 1,
  large: 1.4,
}

/** 每条验收项的证据书写与核验成本（写 "A1: pass | 证据"、跑一次核验都要花 token） */
const ACCEPTANCE_COST = 120

/** 中文大约 2 个字符 ≈ 1 token（任务书每个字都要当一次输入付钱） */
const CHARS_PER_TOKEN = 2

/** 任务书自检与答复也要再花一份：任务书 token 数的倍数 */
const BRIEF_MULTIPLIER = 2

/** 六项用量字段：清洗与求和都走同一张字段表，避免漏掉某一项 */
const USAGE_KEYS = [
  'requests',
  'inputTokens',
  'outputTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'estimatedTokens',
] as const

/* ── 二、清洗与求和 ───────────────────────────────────────────────── */

/** 任意输入 → 合法非负安全整数（宁可少算，也不让脏值毁掉整本账） */
function count(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0
  if (value <= 0) return 0
  if (value >= Number.MAX_SAFE_INTEGER) return Number.MAX_SAFE_INTEGER
  return Math.floor(value)
}

/** 安全加法：超过安全整数就截断，绝不产生 Infinity/NaN */
function sum(left: unknown, right: unknown): number {
  const total = count(left) + count(right)
  return Number.isSafeInteger(total) ? total : Number.MAX_SAFE_INTEGER
}

/** 把磁盘/旧档/脏数据里的用量清洗成合法值（不修改入参对象） */
function cleanUsage(input: Partial<PlanUsage> | null | undefined): PlanUsage {
  const source: Partial<PlanUsage> = input ?? {}
  return {
    requests: count(source.requests),
    inputTokens: count(source.inputTokens),
    outputTokens: count(source.outputTokens),
    cacheReadTokens: count(source.cacheReadTokens),
    cacheWriteTokens: count(source.cacheWriteTokens),
    estimatedTokens: count(source.estimatedTokens),
  }
}

/** 字符串长度；非字符串按 0（调用方只关心"有多少可计费的字符"） */
function charCount(value: unknown): number {
  return typeof value === 'string' ? value.length : 0
}

/** 数组兜底：非数组一律当空集合，绝不因脏字段抛错 */
function arrayOf<T>(value: T[] | undefined | null): readonly T[] {
  return Array.isArray(value) ? value : []
}

/** 从系数表取值：键不合法就用 fallback（脏 kind/workload 不会算出 NaN） */
function coefficient<T extends string>(table: Readonly<Record<T, number>>, key: unknown, fallback: number): number {
  if (typeof key !== 'string') return fallback
  const picked = (table as Readonly<Record<string, number | undefined>>)[key]
  return typeof picked === 'number' && Number.isFinite(picked) ? picked : fallback
}

/** 任务书正文的总字符数（标题/目标/输入/主产物/验收/质量逐项相加） */
function briefChars(subtask: Subtask): number {
  let total = charCount(subtask?.title) + charCount(subtask?.goal) + charCount(subtask?.deliverable)
  for (const item of arrayOf(subtask?.inputs)) total += charCount(item)
  for (const item of arrayOf(subtask?.acceptance)) total += charCount(item?.text)
  for (const item of arrayOf(subtask?.quality)) total += charCount(item)
  return total
}

/* ── 三、估算：派一个子任务出去要占多少 token ─────────────────────── */

/**
 * 估算依据全是任务书里能直接算出来的确定量，不拍脑袋：
 *   - 任务书长度（标题/目标/输入/主产物/验收/质量）÷2 ≈ tokens，再乘 2（子代理答复与自检也花一份）；
 *   - 每条验收按 120 tokens（写证据行、跑一次核验）；
 *   - kind 决定基础开销（代码 > 混合 > 数据 > 文档 > 分析）；
 *   - workload 再乘系数（large 1.4，虽然按契约 large 还要继续拆）。
 *
 * 结果永远是 [800, 8000] 的整数；估算只用于派活前占额，跑完由 settle 用实测覆盖。
 */
export function estimateRunTokens(subtask: Subtask): number {
  const acceptanceCount = arrayOf(subtask?.acceptance).length
  const briefTokens = Math.ceil(briefChars(subtask) / CHARS_PER_TOKEN)
  const acceptanceCost = acceptanceCount * ACCEPTANCE_COST
  const kindCost = coefficient(KIND_COST, subtask?.kind, KIND_COST.mixed)
  const loadFactor = coefficient(WORKLOAD_FACTOR, subtask?.workload, 1)

  const raw = Math.ceil((briefTokens * BRIEF_MULTIPLIER + acceptanceCost + kindCost) * loadFactor)
  if (!Number.isFinite(raw)) return RUN_FLOOR
  return Math.min(RUN_CEILING, Math.max(RUN_FLOOR, Math.floor(raw)))
}

/* ── 四、账本 ─────────────────────────────────────────────────────── */

interface BudgetLimits {
  maxTokens: number
  reserveTokens: number
}

/**
 * 用量账本。构造时传入计划对象，账本直接读写 `plan.usage` 与 `plan.budget`，
 * 所以调用方保存计划时拿到的一定是最新账。
 */
export class Ledger {
  private readonly plan: Plan

  /** 已派出去但还没结算的占额（进程内内存；重启归零是安全的，因为重启后没有在途任务） */
  private heldTokens = 0

  constructor(plan: Plan) {
    this.plan = plan
  }

  /** 预算上限与必须留住的额度（脏数据在这里清洗；预留不会超过总预算） */
  private limits(): BudgetLimits {
    const budget = this.plan.budget as Partial<Plan['budget']> | undefined
    const maxTokens = count(budget?.maxTokens)
    return { maxTokens, reserveTokens: Math.min(count(budget?.reserveTokens), maxTokens) }
  }

  /** 计费口径：input + output + cacheRead + cacheWrite + estimated */
  used(): number {
    const usage = cleanUsage(this.plan.usage)
    const measured = sum(sum(usage.inputTokens, usage.outputTokens), sum(usage.cacheReadTokens, usage.cacheWriteTokens))
    return sum(measured, usage.estimatedTokens)
  }

  /** 还能用于"派新活"的 token：扣掉已用、在途占额与必须留住的 reserveTokens */
  remaining(): number {
    const { maxTokens, reserveTokens } = this.limits()
    const left = maxTokens - this.used() - this.heldTokens - reserveTokens
    return Math.max(0, Number.isFinite(left) ? Math.floor(left) : 0)
  }

  /**
   * 只查不占：`used + held + n + reserveTokens <= maxTokens`。
   * 查完必须紧接着同步调用 reserve（或直接用 tryReserve），中间不允许 await。
   */
  canAfford(estimateTokens: number): boolean {
    const estimate = count(estimateTokens)
    const { maxTokens, reserveTokens } = this.limits()
    const total = sum(sum(this.used(), this.heldTokens), sum(estimate, reserveTokens))
    return total <= maxTokens
  }

  /** 原子占额（同步操作，不会被 await 打断）；调用方负责先确认付得起 */
  reserve(estimateTokens: number): void {
    const amount = count(estimateTokens)
    if (amount === 0) return
    this.heldTokens = sum(this.heldTokens, amount)
  }

  /** 原子"查 + 占"：true 表示已占额，可以放心 await 去跑；false 表示一分钱都没占 */
  tryReserve(estimateTokens: number): boolean {
    if (!this.canAfford(estimateTokens)) return false
    this.reserve(estimateTokens)
    return true
  }

  /** 结算：先扣回这段占额（多余预留自动退回），再按实测入账；不会把别人的占额误退 */
  settle(reserved: number, actual: LedgerUsage): void {
    this.heldTokens = Math.max(0, this.heldTokens - count(reserved))
    this.add(actual)
  }

  /** 按实际用量累加：实测四项与估算分开加；非法值清洗后入账；原地写回 plan.usage */
  add(usage: LedgerUsage): void {
    const current = cleanUsage(this.plan.usage)
    const incoming = cleanUsage(usage)
    const next: PlanUsage = {
      requests: sum(current.requests, incoming.requests),
      inputTokens: sum(current.inputTokens, incoming.inputTokens),
      outputTokens: sum(current.outputTokens, incoming.outputTokens),
      cacheReadTokens: sum(current.cacheReadTokens, incoming.cacheReadTokens),
      cacheWriteTokens: sum(current.cacheWriteTokens, incoming.cacheWriteTokens),
      estimatedTokens: sum(current.estimatedTokens, incoming.estimatedTokens),
    }
    // 原地写回：别处拿着的 plan.usage 引用不会变成过期快照
    for (const key of USAGE_KEYS) this.plan.usage[key] = next[key]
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
      reserved: this.heldTokens,
      max: maxTokens,
      reserveTokens,
      usage: cleanUsage(this.plan.usage),
    }
  }
}
