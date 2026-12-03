/**
 * [3.1.0] 数量上限的单一真源（ caps = capability caps ）。
 *
 * 为什么要有这个模块：
 *  - 复杂任务分工表人数上限（12 → 25，用户裁决 2026-11-19）与部门汇总 sources
 *    上限（16 → 30）此前分散硬编码在 llm-rules / v3-contract / plan.ts 的存档
 *    消毒里，历史上发生过「改一处漏一处」：3.0.6 的部门汇总死锁（人数 12 但
 *    sources 卡 6）、以及「写 25 读 12」的存读不对称。收口到本模块后，
 *    所有消费方 import 同一常量，物理上不可能再分叉。
 *  - llm-rules.ts 依赖 plan.ts（历史既有），plan.ts 不能反向 import llm-rules，
 *    因此把上限放在这个零依赖叶子模块里，两边都能安全引用，无循环风险。
 *
 * 环境变量（全部可选，默认即用户裁决值，不设则行为与 3.1.0 默认完全一致）：
 *  - DSH_WORKPLAN_MAX_COMPLEX_DELEGATE_MEMBERS：复杂任务专家人数上限，默认 25
 *    （仍强制 ≥ MIN_COMPLEX_DELEGATE_MEMBERS，防止把上限配得比下限低）。
 *  - DSH_WORKPLAN_MAX_SOURCES_ITEMS：部门汇总 sources 条数上限，默认 30
 *    （必须 ≥ 专家人数上限，否则「逐人覆盖」硬要求与条数上限互相矛盾——
 *    3.0.6 死锁的复发条件，故默认值取 25+余量）。
 */

/**
 * [3.2.6][省钱 A 档] 负责人预登记开关（3.2.6 起**默认开**）。
 *
 * 打开后：部门负责人可在分工表每个成员条目里随附 `startPhases`（五步第 1/2/3 步
 * 证据）与 `timeNotice`（开工前预估）；平台替成员登记这两项，成员**免跑 phase-0
 * 评估回合**、直接以分工表档进入执行——每个专家省掉整整一次会话。
 *
 * 为什么默认开：旧默认关，于是每个专家都要先开一个只写开工证据、不产交付物的
 * 评估会话，再另起执行会话。实测（wp-2b766146，2026-11-24）：7 名专家第一波
 * 各跑 7–17 步纯评估（合计 64 步），且这批评估会话在被判「假死」后又被替换成
 * 9 个新会话重跑 393 步。证据内容完全由负责人掌握的计划信息决定，专家单独开
 * 一个会话来「想」一遍既贵又容易与负责人施工图不一致。
 *
 * 关掉它的方式：`DSH_WORKPLAN_LEADER_PRE_REGISTER=0`（或 off/false）。
 * 语义仍 fail-open：负责人没填、填了非法值 ⇒ 该成员照旧走 phase-0，不新增拒因。
 */
export function leaderPreRegisterEnabled(): boolean {
  const raw = String(process.env.DSH_WORKPLAN_LEADER_PRE_REGISTER ?? '').trim().toLowerCase()
  if (raw === '0' || raw === 'false' || raw === 'off') return false
  return true
}

/**
 * [3.4.0][省钱治本] 纯问答/单点解释直通开关（默认开）：
 * 无需规划器与子代理的纯概念解释、只读问答直接交给根会话一次答复，零额外会话开销。
 * `DSH_WORKPLAN_DIRECT_BYPASS=0|false|off` 可关闭。
 */
export function directBypassEnabled(): boolean {
  const raw = String(process.env.DSH_WORKPLAN_DIRECT_BYPASS ?? '').trim().toLowerCase()
  if (raw === '0' || raw === 'false' || raw === 'off' || raw === 'no') return false
  return true
}

/**
 * [3.4.0][省钱治本] 确定性快路径单会话直入开关（默认开）：
 * 命中确定性快路径的 low 档单文件简单任务，由平台在建单时直接写入确定性
 * effortOverride='low' 与精简开工证据，免跑 phase-0 单独会话、直接 1 个子会话完活。
 * `DSH_WORKPLAN_FAST_PATH_SINGLE_SESSION=0|false|off` 可关闭。
 */
export function fastPathSingleSessionEnabled(): boolean {
  const raw = String(process.env.DSH_WORKPLAN_FAST_PATH_SINGLE_SESSION ?? '').trim().toLowerCase()
  if (raw === '0' || raw === 'false' || raw === 'off' || raw === 'no') return false
  return true
}

/**
 * [3.4.0][省钱治本] 负责人已交完整开工证据时自动为未单写 pre-register 的专家继承预登记（默认开）：
 * 消除「leaderPreRegister 默认开但 schema/提示词断链导致每个专家仍白跑一遍 phase-0」的整倍会话开销。
 * `DSH_WORKPLAN_AUTO_INHERIT_EXPERT_PRE_REGISTER=0|false|off` 可关闭。
 */
export function autoInheritExpertPreRegisterEnabled(): boolean {
  const raw = String(process.env.DSH_WORKPLAN_AUTO_INHERIT_EXPERT_PRE_REGISTER ?? '').trim().toLowerCase()
  if (raw === '0' || raw === 'false' || raw === 'off' || raw === 'no') return false
  return true
}

/**
 * [3.4.0][防千万 token 失控] 运行期步数/token 硬上限实时熔断开关（默认开）：
 * 触及软上限发一次收尾提醒；触及硬上限主动中止失控子会话并收编盘上已有产物，
 * 彻底杜绝 124 步 13M token 失控烧钱。`DSH_WORKPLAN_STEP_BUDGET_ENFORCE=0|false|off` 可关闭。
 */
export function stepBudgetEnforceEnabled(): boolean {
  const raw = String(process.env.DSH_WORKPLAN_STEP_BUDGET_ENFORCE ?? '').trim().toLowerCase()
  if (raw === '0' || raw === 'false' || raw === 'off' || raw === 'no') return false
  return true
}

export function envPositiveInt(name: string, fallback: number): number {
  const raw = process.env[name]
  if (typeof raw !== 'string' || raw.trim() === '') return fallback
  const n = Number(raw.trim())
  return Number.isInteger(n) && n > 0 ? n : fallback
}

/**
 * 复杂任务（声明档 medium/high/xhigh/max）分工表人数下限。
 * 默认降为 1：既彻底消除 15 子任务 × 3 人 = 45 > MAX_TOTAL_EXPERTS_PER_PLAN(30) 的数学死锁，
 * 也消除 context-strategy single-expert 推荐与人数下限门禁之间的三方打架，更避免为凑人数
 * 白开多个独立子代理会话烧 token。如需拉高下限仍可用 DSH_WORKPLAN_MIN_COMPLEX_DELEGATE_MEMBERS 覆盖。
 */
export const MIN_COMPLEX_DELEGATE_MEMBERS = Math.max(
  1,
  envPositiveInt('DSH_WORKPLAN_MIN_COMPLEX_DELEGATE_MEMBERS', 1),
)

/**
 * [3.2.4][O6] 全计划专家总数上限（[3.2.6] 40 → 30）。
 * MAX_SUBTASKS(15) × 单任务人数上限 = 数百名专家 ⇒ 约上千个 LLM 回合，
 * 没有任何全局闸时单个失控计划就能烧穿预算。
 * 取 30 而不是更低，是为避免制造死锁：上限之间必须自洽——若把总上限压到 12，
 * 则「5 阶段 × 每阶段 3 人 = 15」这种完全正常的计划会被整单拒绝，而这正是
 * 3.0.6「部门汇总死锁」（人数 12 但 sources 卡 6）同一类错误。40 → 30 只削掉
 * 最失控的一档，不改变正常计划的可行域。
 * 环境变量 `DSH_WORKPLAN_MAX_TOTAL_EXPERTS_PER_PLAN` 可调；超出即整单拒绝。
 */
export const MAX_TOTAL_EXPERTS_PER_PLAN = envPositiveInt('DSH_WORKPLAN_MAX_TOTAL_EXPERTS_PER_PLAN', 30)

/**
 * 复杂任务分工表人数上限（保持 25 不变）。
 *
 * [3.2.6] 只降下限、不动上限的理由：真正制造费用的不是「允许的上限」，而是
 * 「强制的最低人数」——下限 8 会把每一个复杂任务都变成 8 个独立会话，而上限 25
 * 只在负责人主动要多人才生效。降上限会直接拒收原本合法的 7–25 人分工表
 * （把「允许」变成「禁止」），属于另一种形式的破坏；因此本项维持 25。
 */
export const MAX_COMPLEX_DELEGATE_MEMBERS = Math.max(
  MIN_COMPLEX_DELEGATE_MEMBERS,
  envPositiveInt('DSH_WORKPLAN_MAX_COMPLEX_DELEGATE_MEMBERS', 25),
)

/**
 * 部门汇总 sources（「覆盖的专家汇报」）条数上限：3.0.6 为修复 12 人死锁放宽到
 * 16；3.1.0 随专家上限 25 同步放宽到 30（25 + 非专家来源余量 5）。覆盖是诚实
 * 硬要求——本条数必须 ≥ 专家人数上限，否则部门永远交不出合法汇总（死锁）。
 */
export const MAX_SOURCES_ITEMS = envPositiveInt('DSH_WORKPLAN_MAX_SOURCES_ITEMS', 30)

/**
 * [3.4.2][高质极致省 Token 三档模式] `DSH_WORKPLAN_COST_PROFILE`：
 *  - `balanced`（默认）：零质量损失省钱全开 + 自适应规划档 + 按真实难度配子任务档 + 按真花钱权重熔断；
 *  - `ultra-lean`：极穷模式，强制 low 档 + 更紧步数/预算 + 默认关自动续跑；
 *  - `full`：还原 3.4.1 全量三层重型模式（兼容旧别名 `DSH_WORKPLAN_LEAN_MODE=0`）。
 */
export type CostProfile = 'balanced' | 'ultra-lean' | 'full'
export const COST_PROFILE_ENV = 'DSH_WORKPLAN_COST_PROFILE'

function parseExplicitBoolEnv(name: string): boolean | null {
  const raw = String(process.env[name] ?? '').trim().toLowerCase()
  if (raw === '') return null
  if (raw === '0' || raw === 'false' || raw === 'off' || raw === 'no') return false
  if (raw === '1' || raw === 'true' || raw === 'on' || raw === 'yes') return true
  return null
}

export function resolveCostProfile(raw?: string | null): CostProfile {
  const value = String(raw ?? process.env[COST_PROFILE_ENV] ?? '').trim().toLowerCase()
  if (value === 'ultra-lean' || value === 'ultra' || value === 'lean') return 'ultra-lean'
  if (value === 'full' || value === 'heavy' || value === 'legacy' || value === 'off') return 'full'
  if (value === 'balanced' || value === 'default') return 'balanced'
  if (value === '') {
    const legacyLean = parseExplicitBoolEnv('DSH_WORKPLAN_LEAN_MODE')
    if (legacyLean === false) return 'full'
  }
  return 'balanced'
}

/** 跳过负责人 Phase-0 二次建会话：默认 balanced / ultra-lean 开启，full 关闭。 */
export function skipLeaderPhaseZeroEnabled(profile?: CostProfile): boolean {
  const explicit = parseExplicitBoolEnv('DSH_WORKPLAN_SKIP_PHASE_ZERO')
  if (explicit !== null) return explicit
  return (profile ?? resolveCostProfile()) !== 'full'
}

/** 免除子会话开工前 send_message 预估耗时步骤（每子任务省 1–2 步 LLM）：默认 balanced / ultra-lean 开启。 */
export function skipChildTimeNoticeEnabled(profile?: CostProfile): boolean {
  const explicit = parseExplicitBoolEnv('DSH_WORKPLAN_SKIP_CHILD_TIME_NOTICE')
  if (explicit !== null) return explicit
  return (profile ?? resolveCostProfile()) !== 'full'
}

/** 静默 45s 聊天心跳写入（防止垃圾消息膨胀根会话触发 Compaction 炸缓存；侧栏进度不受影响）。 */
export function silentChatHeartbeatEnabled(profile?: CostProfile): boolean {
  const explicit = parseExplicitBoolEnv('DSH_WORKPLAN_SILENT_CHAT_HEARTBEAT')
  if (explicit !== null) return explicit
  return (profile ?? resolveCostProfile()) !== 'full'
}

/** 规划器三阶自适应档位：轻度单域用 low、普通复杂用家族中档（medium/high）、超复杂架构/跨多部门/深度研报自动放行最高档（xhigh/max）。 */
export function adaptivePlannerEffortEnabled(profile?: CostProfile): boolean {
  const explicit = parseExplicitBoolEnv('DSH_WORKPLAN_ADAPTIVE_PLANNER_EFFORT')
  if (explicit !== null) return explicit
  return (profile ?? resolveCostProfile()) !== 'full'
}

/** 运行期有效全计划专家上限（显式环境变量永远优先；balanced=8、ultra-lean=4、full=30）。 */
export function effectivePlanExpertCap(profile?: CostProfile): number {
  const raw = process.env.DSH_WORKPLAN_MAX_TOTAL_EXPERTS_PER_PLAN
  if (typeof raw === 'string' && raw.trim() !== '') return MAX_TOTAL_EXPERTS_PER_PLAN
  const mode = profile ?? resolveCostProfile()
  if (mode === 'ultra-lean') return 4
  if (mode === 'balanced') return 8
  return MAX_TOTAL_EXPERTS_PER_PLAN
}

/** 运行期有效单部门专家上限（显式环境变量永远优先；balanced=4、ultra-lean=2、full=25）。 */
export function effectiveDepartmentExpertCap(profile?: CostProfile): number {
  const raw = process.env.DSH_WORKPLAN_MAX_COMPLEX_DELEGATE_MEMBERS
  if (typeof raw === 'string' && raw.trim() !== '') return MAX_COMPLEX_DELEGATE_MEMBERS
  const mode = profile ?? resolveCostProfile()
  if (mode === 'ultra-lean') return 2
  if (mode === 'balanced') return 4
  return MAX_COMPLEX_DELEGATE_MEMBERS
}

/**
 * [3.5.0] Causal Order / Triplet Prompting + MACoT 引擎总开关：
 * 启用预校验无环因果序自动归位、三元组直接/间接因果剪枝、MACoT 上下游思维链胶囊合成、
 * 因果序优先调度与因果自适应推理档位校准（0 额外模型调用，极省 Token + 高质稳交付）。
 * `DSH_WORKPLAN_CAUSAL_MACOT=0|false|off|no` 可关闭。
 */
export function causalMacotEnabled(profile?: CostProfile): boolean {
  const explicit = parseExplicitBoolEnv('DSH_WORKPLAN_CAUSAL_MACOT')
  if (explicit !== null) return explicit
  void profile
  return true
}

/**
 * [3.5.0] Triplet Prompting 单轮 KV 缓存消歧开关：
 * 仅当因果熵分 ≥ 40（存在跨任务互指/同产物写竞争/断链/无校验汇合等高风险三元组）时，
 * 复用 Attempt 1 KV 前缀做 1 轮轻量化三元组微补丁（{"ok":true} 或迷你边补丁，不重写整份计划）。
 * ultra-lean 默认关闭；`DSH_WORKPLAN_TRIPLET_PROMPTING=0|1|off|on` 可显式覆盖。
 */
export function tripletPromptingEnabled(profile?: CostProfile): boolean {
  const explicit = parseExplicitBoolEnv('DSH_WORKPLAN_TRIPLET_PROMPTING')
  if (explicit !== null) return explicit
  if (!causalMacotEnabled(profile)) return false
  return (profile ?? resolveCostProfile()) !== 'ultra-lean'
}

/**
 * [3.5.4] 弱模型推理增智与测试时扩展总开关（默认开）：
 * 包含校验驱动自适应升档、程序化评分与弱模型有界 Best-of-N、RAT 交替读验短提示、
 * On-Policy 定向纠偏回喂与计划内实时自适配防踩坑机制。
 * `DSH_WORKPLAN_TEST_TIME_BOOST=0|false|off|no` 可整体关闭。
 */
export function testTimeBoostEnabled(profile?: CostProfile): boolean {
  const explicit = parseExplicitBoolEnv('DSH_WORKPLAN_TEST_TIME_BOOST')
  if (explicit !== null) return explicit
  void profile
  return true
}

/**
 * [3.5.4] 校验器耦合的自适应测试时升档（Inference Scaling Allocation）：
 * 仅在 balanced 生产模式下默认开启（首轮被确定性校验器实际拦截失败后自动升 +1 档，
 * 首轮一次过 0 额外开销）；ultra-lean（极穷锁 low）与 full（严格保留 3.5.2 锁档契约）
 * 默认关闭，均支持 `DSH_WORKPLAN_VERIFIER_ESCALATION=0|1|off|on` 显式覆盖。
 */
export function verifierEffortEscalationEnabled(profile?: CostProfile): boolean {
  const explicit = parseExplicitBoolEnv('DSH_WORKPLAN_VERIFIER_ESCALATION')
  if (explicit !== null) return explicit
  if (!testTimeBoostEnabled(profile)) return false
  return (profile ?? resolveCostProfile()) === 'balanced'
}

/**
 * [3.5.4] 规划器程序化打分 + 有界 KV 缓存 Best-of-N 模式：
 *  - `auto`（默认，ultra-lean 下退化为 `off`）：仅当识别到弱/小模型且 Candidate 1 验证分 < 65 时触发第 2 轮精修并单调择优；
 *  - `always`（`DSH_WORKPLAN_BEST_OF_N=2|always|on|true|yes`）：Candidate 1 分数 < 92 时均评估 Candidate 2 并单调择优；
 *  - `off`（`0|false|off|no|1`）：完全不触发多候选生成（只做零开销打分审计）。
 */
export function bestOfNPlanningMode(profile?: CostProfile): 'off' | 'auto' | 'always' {
  const raw = String(process.env.DSH_WORKPLAN_BEST_OF_N ?? '').trim().toLowerCase()
  const mode = profile ?? resolveCostProfile()
  if (raw === '0' || raw === 'false' || raw === 'off' || raw === 'no' || raw === '1') return 'off'
  if (raw === '2' || raw === 'true' || raw === 'on' || raw === 'yes' || raw === 'always') return 'always'
  if (raw === 'auto') return mode === 'ultra-lean' ? 'off' : 'auto'
  if (!testTimeBoostEnabled(mode) || mode === 'ultra-lean') return 'off'
  return 'auto'
}

/**
 * [3.5.4+economy] 直执单会话模式紧凑子任务提示词开关：
 * directMode=true 时子会话不派第三层专家、已跳过 Phase-0 且默认免除开工前 send_message 预告，
 * 剥离约 55–65% 与直执无关的 25 人再分配 / F10 / F11 冗长套话，同时 100% 保留静态优先
 * KV 前缀不变性、原要求锚点、硬约束、A1–An 验收、MACoT 胶囊、Web/UI 真实浏览器与反空洞门禁。
 * balanced / ultra-lean 默认开，full 默认关；`DSH_WORKPLAN_COMPACT_CHILD_PROMPT=0|1` 可覆盖。
 */
export function compactDirectChildPromptEnabled(profile?: CostProfile): boolean {
  const explicit = parseExplicitBoolEnv('DSH_WORKPLAN_COMPACT_CHILD_PROMPT')
  if (explicit !== null) return explicit
  return (profile ?? resolveCostProfile()) !== 'full'
}
