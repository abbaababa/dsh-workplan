/**
 * [3.5.4+openrouter-free] OpenRouter 免费大模型全量适配核心引擎（零循环依赖纯逻辑核）。
 *
 * 目标：让 dsh-workplan 能够稳定、顺畅地运行在 OpenRouter 全部免费模型上，涵盖：
 *  - 带 `:free` 后缀的任意模型（如 qwen/qwen3-235b-a22b:free、deepseek/deepseek-r1:free、
 *    google/gemma-4-31b-it:free、google/gemma-4-26b-a4b-it:free、
 *    nvidia/nemotron-3-ultra-550b-a55b:free、nvidia/nemotron-3.5-super-vl:free、
 *    baidu/ernie-5.5-flash-preview:free、liquid/lfm-3-1.7b:free、
 *    particle-ai/particle-1:free、recursive/flint-v1.0:free 等）；
 *  - `openrouter/free` 自动盲盒路由；
 *  - 无 tool calling（Function Calling）能力的免费模型；
 *  - 拒绝 `role: "system"`（Developer instruction not enabled）的免费节点（如 Gemma 等）；
 *  - 输出带 `<think>...</think>` / `<thought>` / Markdown 代码块包裹的推理模型；
 *  - 全链路进程级 `llm/stream` 节流与 429 冷却（覆盖主规划器及子会话多轮工具调用）；
 *  - 小上下文窗口（8K–32K）与小输出上限（2K–4K）的轻量免费模型，以及大窗口复杂任务的深度分解。
 *
 * 设计红线：
 *  - 非 OpenRouter 免费模型 100% 零行为变化、零额外开销、零 KV 前缀变动；
 *  - `llm/stream` 监听器绝不改写冻结的 `options`（严格遵守 DSH 宿主深度冻结契约）；
 *  - 本模块为叶子纯逻辑层，绝不 import plan.ts / runtime.ts / llm-rules.ts / host.ts，
 *    彻底杜绝循环依赖；
 *  - 所有定时等待均为可被 AbortSignal 即时打断的普通 setTimeout（严格遵守 handle-policy 静态契约）。
 */

export type OpenRouterFreeMode = 'auto' | 'on' | 'off'

export interface OpenRouterFreeProfile {
  /** 是否命中 OpenRouter 免费模型适配模式 */
  active: boolean
  /** 命中原因，供遥测与诊断展示 */
  reason: string
  /** 是否为 `openrouter/free` 随机免费路由器 */
  isFreeRouter: boolean
  /** 是否需要主动把 system 消息合并进首条 user 消息（如 Gemma 等拒绝 system/developer 指令的模型） */
  preferMergedSystem: boolean
  /** 是否倾向于不使用多轮合成 assistant 草稿修复（部分免费上游拒绝或破坏合成 assistant 消息） */
  preferSingleTurnRepair: boolean
  /** 是否已知缺乏或极不稳定支持 Function Calling / 工具调用（可由运行时缓存或 resolveModelInfo 覆盖） */
  likelyNoTools: boolean
  /** 推荐默认子任务并发度（免费模型默认 1 严格串行，防并发瞬间撞穿 RPM 限流） */
  recommendedConcurrency: number
  /** 推荐规划器静默超时下限（毫秒；免费推理模型排队慢，默认抬升到 180s） */
  recommendedPlannerIdleTimeoutMs: number
  /** 推荐上下文背景最大字符数（防小窗口免费模型上下文溢出） */
  recommendedContextChars: number
  /** 请求间最小节流间隔（毫秒，默认 3200ms ≈ ≤18 RPM，避开 OpenRouter 20 RPM 硬限流） */
  minRequestIntervalMs: number
  /** 限流（429）重试退避基准毫秒数（默认 4000ms，指数增长 4s → 8s → 16s → 30s） */
  rateLimitBackoffBaseMs: number
  /** 规划器遇到限流/上游瞬时错误时的最大尝试次数 */
  plannerMaxRateLimitAttempts: number
  /** 子任务遇到限流/上游瞬时错误时的最大额外重试次数 */
  subtaskMaxRateLimitRetries: number
}

export const OPENROUTER_FREE_MODE_ENV = 'DSH_WORKPLAN_OPENROUTER_FREE_MODE'
export const OPENROUTER_FREE_MIN_INTERVAL_ENV = 'DSH_WORKPLAN_OPENROUTER_FREE_MIN_INTERVAL_MS'
export const OPENROUTER_FREE_RATE_LIMIT_BASE_ENV = 'DSH_WORKPLAN_OPENROUTER_RATE_LIMIT_BASE_MS'
export const OPENROUTER_NO_TOOLS_MODE_ENV = 'DSH_WORKPLAN_NO_TOOLS_MODE'
export const SUBTASK_CONCURRENCY_ENV = 'DSH_WORKPLAN_SUBTASK_CONCURRENCY'

const DEFAULT_MIN_REQUEST_INTERVAL_MS = 3200
const DEFAULT_RATE_LIMIT_BACKOFF_BASE_MS = 4000
const MAX_RATE_LIMIT_BACKOFF_MS = 45_000
const CAPABILITY_CACHE_TTL_MS = 30 * 60 * 1000
const CAPABILITY_CACHE_MAX = 128

const SYSTEM_ROLE_ALLERGIC_RE = /(?:^|\/)(?:gemma[-_.]?[1-9]|mistral-7b-instruct|zephyr|openchat|mythomist|toppy|cinematika)/i
const LIKELY_NO_TOOLS_FREE_RE = /(?:^|\/)(?:gemma[-_.]?[1-9](?:n)?-(?:1b|2b|4b|7b|9b|12b|26b|27b|31b)|llama-3\.2-(?:1b|3b)|deepseek-r1(?:-distill)?(?::free|$)|qwq-32b(?::free|$)|lfm-?(?:[1-9](?:\.\d+)?)?-(?:1\.2b|1\.7b|2b|3b)|dolphin-.*:free)/i
const FLAGSHIP_LARGE_FREE_RE = /(?:(?:^|[-_/:.])(?:70|72|100|110|120|123|235|405|480|500|501|550|671)b(?:$|[-_/:.])|(?:^|\/)(?:deepseek-(?:chat|v3|r1(?!-distill))|kimi-k2|qwen3-coder-480b|llama-3\.3-70b|llama-3\.1-405b|nemotron-3-ultra|nemotron-3\.5-super(?:-vl)?))/i

/**
 * 运行期自学习能力缓存（按 `${provider}/${model}`，30 分钟 TTL，上限 128 条）：
 * 即使 OpenRouter 明天上线一个全新的免费模型，只要它在运行时首次返回
 * 「不支持 system role / 不支持 reasoning / 不支持 tools」，本缓存立刻记住，
 * 同会话与后续任务无需再次踩坑。
 */
export interface LearnedModelQuirks {
  noSystemRole?: boolean
  noReasoningEffort?: boolean
  noToolCalling?: boolean
  noMultiTurnSyntheticAssistant?: boolean
  updatedAt: number
}

const learnedQuirksCache = new Map<string, LearnedModelQuirks>()

function quirkKey(provider?: string | null, model?: string | null): string {
  const p = String(provider ?? '').trim().toLowerCase()
  const m = String(model ?? '').trim().toLowerCase()
  if (!m) return ''
  return `${p}/${m}`
}

export function getLearnedModelQuirks(provider?: string | null, model?: string | null): LearnedModelQuirks | null {
  const key = quirkKey(provider, model)
  if (!key) return null
  const entry = learnedQuirksCache.get(key)
  if (!entry) return null
  if (Date.now() - entry.updatedAt >= CAPABILITY_CACHE_TTL_MS) {
    learnedQuirksCache.delete(key)
    return null
  }
  return entry
}

export function recordLearnedModelQuirk(
  provider: string | null | undefined,
  model: string | null | undefined,
  patch: Partial<Omit<LearnedModelQuirks, 'updatedAt'>>,
): void {
  const key = quirkKey(provider, model)
  if (!key) return
  const prev = getLearnedModelQuirks(provider, model)
  if (!prev && learnedQuirksCache.size >= CAPABILITY_CACHE_MAX) {
    const oldest = learnedQuirksCache.keys().next().value
    if (oldest !== undefined) learnedQuirksCache.delete(oldest)
  }
  learnedQuirksCache.set(key, {
    ...(prev ?? {}),
    ...patch,
    updatedAt: Date.now(),
  })
}

export function clearLearnedModelQuirks(): void {
  learnedQuirksCache.clear()
}

function parseNonNegativeIntEnv(name: string, fallback: number): number {
  const raw = process.env[name]
  if (typeof raw !== 'string' || raw.trim() === '') return fallback
  const n = Number(raw.trim())
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback
}

export function resolveOpenRouterFreeMode(envOverride?: string | null): OpenRouterFreeMode {
  const raw = String(envOverride ?? process.env[OPENROUTER_FREE_MODE_ENV] ?? '').trim().toLowerCase()
  if (raw === '0' || raw === 'false' || raw === 'off' || raw === 'no') return 'off'
  if (raw === '1' || raw === 'true' || raw === 'on' || raw === 'yes' || raw === 'force') return 'on'
  return 'auto'
}

/**
 * 精准判断当前 provider/model 是否属于 OpenRouter 免费模型：
 *  - 模型名以 `:free` 结尾（OpenRouter 全量免费模型标准后缀，跨任意自定义 provider 别名也生效）；
 *  - 模型名为 `openrouter/free`（OpenRouter 免费自动路由）；
 *  - provider 含 `openrouter` 且模型名含 `:free` / `/free` / `-free`；
 *  - 或环境变量 `DSH_WORKPLAN_OPENROUTER_FREE_MODE=1` 显式强制开启。
 */
export function isOpenRouterFreeModel(
  provider?: string | null,
  model?: string | null,
  envOverride?: string | null,
): boolean {
  const mode = resolveOpenRouterFreeMode(envOverride)
  if (mode === 'off') return false
  if (mode === 'on') return true
  const p = String(provider ?? '').trim().toLowerCase()
  const m = String(model ?? '').trim().toLowerCase()
  if (!m) return false
  if (m.endsWith(':free') || m.includes(':free') || m.includes('(free)')) return true
  if (m === 'openrouter/free' || m === 'free') return true
  if (p.includes('openrouter') && /(?:^|[\s/:_-])free(?:$|[\s)\]:_-])/i.test(m)) return true
  return false
}

/** 是否为明确的大参数旗舰免费模型（70B+ / nemotron-3-ultra / nemotron-3.5-super / qwen3-235b 等） */
export function isFlagshipFreeModel(model?: string | null): boolean {
  const m = String(model ?? '').trim().toLowerCase()
  if (!m) return false
  return FLAGSHIP_LARGE_FREE_RE.test(m)
}

/**
 * 判断某个 OpenRouter 免费模型是否应被自动视为轻量/弱模型（自动启用 3.5.4 RAT 微协议与防呆护栏）：
 *  - `openrouter/free` 随机路由：必然视为弱模型（随时可能路由到小参数模型）；
 *  - 明确是 70B+ / 旗舰大模型（如 llama-3.3-70b:free / qwen3-235b:free / deepseek-r1:free / nemotron-3-ultra-550b:free / nemotron-3.5-super-vl:free）除外；
 *  - 其余免费中小模型（如 1B–32B、无参数标识的社区/免费预览模型、air/flash/mini/nano）均视为弱模型。
 */
export function isOpenRouterFreeWeakCandidate(model?: string | null): boolean {
  const m = String(model ?? '').trim().toLowerCase()
  if (!m) return false
  if (m === 'openrouter/free' || m === 'free') return true
  if (!m.includes(':free') && !m.includes('(free)')) return false
  if (FLAGSHIP_LARGE_FREE_RE.test(m)) return false
  return true
}

/**
 * 综合静态特征 + 运行期自学习缓存 + 环境变量，解析完整的 OpenRouter 免费模型适配档案。
 * 对非 OpenRouter 免费模型返回 `active: false`，零侵入既有逻辑。
 */
export function resolveOpenRouterFreeProfile(
  provider?: string | null,
  model?: string | null,
  options?: { envMode?: string | null },
): OpenRouterFreeProfile {
  const active = isOpenRouterFreeModel(provider, model, options?.envMode)
  const m = String(model ?? '').trim().toLowerCase()
  const quirks = getLearnedModelQuirks(provider, model)
  if (!active) {
    return {
      active: false,
      reason: 'standard',
      isFreeRouter: false,
      preferMergedSystem: Boolean(quirks?.noSystemRole),
      preferSingleTurnRepair: Boolean(quirks?.noMultiTurnSyntheticAssistant),
      likelyNoTools: Boolean(quirks?.noToolCalling),
      recommendedConcurrency: 5,
      recommendedPlannerIdleTimeoutMs: 90_000,
      recommendedContextChars: 6000,
      minRequestIntervalMs: 0,
      rateLimitBackoffBaseMs: 500,
      plannerMaxRateLimitAttempts: 3,
      subtaskMaxRateLimitRetries: 0,
    }
  }
  const isFreeRouter = m === 'openrouter/free' || m === 'free'
  const preferMergedSystem = Boolean(quirks?.noSystemRole) || SYSTEM_ROLE_ALLERGIC_RE.test(m)
  const preferSingleTurnRepair = Boolean(quirks?.noMultiTurnSyntheticAssistant) || isFreeRouter || preferMergedSystem
  const likelyNoTools = Boolean(quirks?.noToolCalling) || LIKELY_NO_TOOLS_FREE_RE.test(m)
  const reason = resolveOpenRouterFreeMode(options?.envMode) === 'on'
    ? 'env-forced'
    : (isFreeRouter ? 'openrouter-free-router' : 'openrouter-free-suffix')
  return {
    active: true,
    reason,
    isFreeRouter,
    preferMergedSystem,
    preferSingleTurnRepair,
    likelyNoTools,
    recommendedConcurrency: 1,
    recommendedPlannerIdleTimeoutMs: 180_000,
    recommendedContextChars: 2000,
    minRequestIntervalMs: parseNonNegativeIntEnv(OPENROUTER_FREE_MIN_INTERVAL_ENV, DEFAULT_MIN_REQUEST_INTERVAL_MS),
    rateLimitBackoffBaseMs: parseNonNegativeIntEnv(OPENROUTER_FREE_RATE_LIMIT_BASE_ENV, DEFAULT_RATE_LIMIT_BACKOFF_BASE_MS),
    plannerMaxRateLimitAttempts: 5,
    subtaskMaxRateLimitRetries: 3,
  }
}

/**
 * 解析运行期有效子任务并发数：
 *  - 显式 `DSH_WORKPLAN_SUBTASK_CONCURRENCY` 永远优先；
 *  - OpenRouter 免费模型自动收窄为 `1`（严格串行，彻底避免 5 路齐发瞬间撞穿 20 RPM）；
 *  - 常规模型保持 `defaultConcurrency`（默认 5）。
 */
export function resolveEffectiveSubtaskConcurrency(
  provider?: string | null,
  model?: string | null,
  defaultConcurrency = 5,
): number {
  const raw = process.env[SUBTASK_CONCURRENCY_ENV]
  if (typeof raw === 'string' && raw.trim() !== '') {
    const n = Number(raw.trim())
    if (Number.isInteger(n) && n >= 1) return Math.min(20, n)
  }
  if (isOpenRouterFreeModel(provider, model)) return 1
  return Math.max(1, defaultConcurrency)
}

/* ==========================================================================
 * 错误诊断与自适应降级判定（429 限流 / system 角色拒绝 / reasoning 拒绝 / 无工具支持）
 * ========================================================================== */

function errorTextOf(error: unknown): string {
  if (!error) return ''
  if (typeof error === 'string') return error
  const parts: string[] = []
  let cur: any = error
  for (let depth = 0; depth < 5 && cur != null; depth += 1) {
    if (typeof cur.code === 'string' && cur.code) parts.push(cur.code)
    if (typeof cur.details === 'string' && cur.details) parts.push(cur.details)
    if (typeof cur.message === 'string' && cur.message) parts.push(cur.message)
    if (typeof cur.diagnostic === 'string' && cur.diagnostic) parts.push(cur.diagnostic)
    cur = cur.cause
  }
  return parts.join(' | ')
}

/** 是否为 OpenRouter 429 限流或上游免费节点瞬时拥堵/不可用错误 */
export function isRateLimitOrUpstreamTransientError(error: unknown): boolean {
  const text = errorTextOf(error)
  if (!text) return false
  return /\b(?:429|502|503|504|529)\b|RATE_LIMIT|rate[- ]?limit|too many requests|temporarily rate[- ]?limited|upstream.*(?:limit|overload|busy|unavailable|error)|provider returned error|overloaded|capacity|quota.*minute|requests per minute|\brpm\b|try again (?:later|in)/i.test(text)
}

/** 是否为上游拒绝 `role: "system"`（如 Google Gemma 的 Developer instruction is not enabled） */
export function isSystemRoleUnsupportedError(error: unknown): boolean {
  const text = errorTextOf(error)
  if (!text) return false
  return /developer instruction is not enabled|system (?:message|role|instruction|prompt)s? (?:are|is)? ?not (?:supported|enabled|allowed)|unsupported role[:\s"']*system|cannot use system|roles? must alternate/i.test(text)
}

/** 是否为上游拒绝 `reasoningEffort` / `reasoning` 字段 */
export function isReasoningEffortUnsupportedError(error: unknown): boolean {
  const text = errorTextOf(error)
  if (!text) return false
  return /UNSUPPORTED_REASONING_EFFORT|reasoning[_\s-]?effort.*(?:not supported|unsupported|invalid|unknown)|does not support reasoning|reasoning (?:is|parameters? are) not supported|extra inputs are not permitted.*reasoning/i.test(text)
}

/** 是否为模型或 OpenRouter 免费上游节点不支持工具调用（Function Calling） */
export function isToolCallingUnsupportedError(error: unknown): boolean {
  const text = errorTextOf(error)
  if (!text) return false
  return /no endpoints found that support tool use|does not support tool|tools? (?:are|is) not supported|function calling is not supported|tool[_\s-]?use (?:is )?not supported|tool[_\s-]?choice.*not supported|unsupported.*(?:tool|function)|cannot use tools/i.test(text)
}

/**
 * 检查 `llm.resolveModelInfo` 返回的模型元数据是否明确声明不支持工具调用。
 * 返回值：
 *  - `false`：元数据明确声明不支持工具；
 *  - `true`：元数据明确声明支持工具；
 *  - `null`：宿主未返回该字段（未知）。
 */
export function detectToolSupportFromModelInfo(info: any): boolean | null {
  if (!info || typeof info !== 'object') return null
  if (typeof info.supportsTools === 'boolean') return info.supportsTools
  if (typeof info.toolCalling === 'boolean') return info.toolCalling
  if (typeof info.tools === 'boolean') return info.tools
  const caps = info.capabilities
  if (caps && typeof caps === 'object') {
    if (typeof caps.tools === 'boolean') return caps.tools
    if (typeof caps.toolCalling === 'boolean') return caps.toolCalling
    if (typeof caps.functionCalling === 'boolean') return caps.functionCalling
  }
  const supportedParams = info.supported_parameters ?? info.supportedParameters
  if (Array.isArray(supportedParams) && supportedParams.length > 0) {
    const normalized = supportedParams.map((item: any) => String(item).trim().toLowerCase())
    return normalized.includes('tools') || normalized.includes('functions')
  }
  return null
}

/**
 * 解析模型是否应进入「免工具直通模式」（让不支持 Function Calling 的免费模型也能顺利回答并完成任务）：
 *  - `DSH_WORKPLAN_NO_TOOLS_MODE=off|0|false` → 永不跳过工具流；
 *  - `DSH_WORKPLAN_NO_TOOLS_MODE=on|1|true` → 强制启用免工具直通；
 *  - `auto`（默认）：当宿主元数据明确声明无工具能力，或运行期已捕获 `isToolCallingUnsupportedError` 时自动生效。
 *    优先相信宿主 `modelInfo` 与运行期实测缓存，避免误伤支持工具的新版本模型。
 */
export function shouldUseNoToolsDirectMode(input: {
  provider?: string | null
  model?: string | null
  modelInfo?: any
  envOverride?: string | null
}): { enabled: boolean; reason: string } {
  const mode = String(input.envOverride ?? process.env[OPENROUTER_NO_TOOLS_MODE_ENV] ?? '').trim().toLowerCase()
  if (mode === '0' || mode === 'false' || mode === 'off' || mode === 'no') {
    return { enabled: false, reason: 'env-off' }
  }
  if (mode === '1' || mode === 'true' || mode === 'on' || mode === 'yes') {
    return { enabled: true, reason: 'env-forced' }
  }
  const learned = getLearnedModelQuirks(input.provider, input.model)
  if (learned?.noToolCalling) {
    return { enabled: true, reason: 'learned-runtime-no-tools' }
  }
  const metaSupport = detectToolSupportFromModelInfo(input.modelInfo)
  if (metaSupport === false) {
    return { enabled: true, reason: 'model-info-no-tools' }
  }
  if (metaSupport === true) {
    return { enabled: false, reason: 'model-info-supports-tools' }
  }
  return { enabled: false, reason: 'assumed-supported' }
}

/**
 * 从 429 错误文案中解析上游建议的等待时长（毫秒），无提示则返回 null。
 * 支持常见格式：`retry after 12s` / `retry-after: 15` / `try again in 8 seconds` / `wait 5000ms`。
 */
export function parseRetryAfterMs(error: unknown): number | null {
  const text = errorTextOf(error)
  if (!text) return null
  const msMatch = /(?:retry[- ]?after|try again in|wait)\s*[:=]?\s*(\d+(?:\.\d+)?)\s*ms\b/i.exec(text)
  if (msMatch) {
    const val = Math.round(Number(msMatch[1]))
    if (Number.isFinite(val) && val > 0) return Math.min(MAX_RATE_LIMIT_BACKOFF_MS, val)
  }
  const secMatch = /(?:retry[- ]?after|try again in|reset(?:s)? in|wait)\s*[:=]?\s*(\d+(?:\.\d+)?)\s*(?:s|sec|secs|seconds?)?\b/i.exec(text)
  if (secMatch) {
    const val = Math.round(Number(secMatch[1]) * 1000)
    if (Number.isFinite(val) && val > 0) return Math.min(MAX_RATE_LIMIT_BACKOFF_MS, val)
  }
  return null
}

/**
 * 计算 OpenRouter 免费模型限流/瞬时故障的指数退避时长（毫秒）。
 */
export function computeOpenRouterRetryDelayMs(input: {
  attempt: number
  error?: unknown
  baseMs?: number
  maxMs?: number
  jitter?: boolean
}): number {
  const base = Math.max(0, Number.isFinite(Number(input.baseMs)) ? Number(input.baseMs) : DEFAULT_RATE_LIMIT_BACKOFF_BASE_MS)
  const cap = Math.max(base, Number.isFinite(Number(input.maxMs)) ? Number(input.maxMs) : MAX_RATE_LIMIT_BACKOFF_MS)
  const retryAfter = parseRetryAfterMs(input.error)
  const exp = Math.min(cap, base * 2 ** Math.max(0, (input.attempt || 1) - 1))
  const chosen = retryAfter !== null ? Math.min(cap, Math.max(retryAfter, base)) : exp
  if (chosen <= 0) return 0
  if (input.jitter === false) return Math.round(chosen)
  return Math.round(chosen * (0.85 + Math.random() * 0.3))
}

/* ==========================================================================
 * 进程级共享节流闸 + 429 共享冷却窗 + 全链路只读 llm/stream 护航
 * ========================================================================== */

let openRouterLastRequestAt = 0
let openRouterCooldownUntil = 0
let activeStreamObserverCount = 0

function sleepAbortableLocal(signal: any, ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise<void>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | null = null
    const finish = () => {
      if (timer !== null) clearTimeout(timer)
      timer = null
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }
    const onAbort = () => finish()
    if (signal?.aborted) {
      resolve()
      return
    }
    timer = setTimeout(finish, ms)
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

/** 遇到 429 限流时推进全局共享冷却截止时刻，阻止所有后续请求立刻重撞限流墙。 */
export function recordOpenRouterCooldown(delayMs: number, now = Date.now()): void {
  if (!Number.isFinite(delayMs) || delayMs <= 0) return
  openRouterCooldownUntil = Math.max(openRouterCooldownUntil, now + delayMs)
}

/** 当前是否已挂载进程级 `llm/stream` 统一节流观察器。 */
export function isOpenRouterStreamObserverActive(): boolean {
  return activeStreamObserverCount > 0
}

/** 仅用于测试重置共享节流状态 */
export function resetOpenRouterPacingState(): void {
  openRouterLastRequestAt = 0
  openRouterCooldownUntil = 0
}

/**
 * OpenRouter 免费模型请求前节流（原子预约发送槽位，防并发竞态连发）：
 *  - 同时尊重「上次请求后的最小间隔」与「429 共享冷却窗」；
 *  - 非免费模型或 `skipIfStreamObserverActive` 且流观察器已激活时 0ms 放行，避免重复等待；
 *  - 可被 AbortSignal 毫秒级打断。
 */
export async function paceOpenRouterFreeRequest(
  profile: OpenRouterFreeProfile,
  signal?: any,
  opts?: { skipIfStreamObserverActive?: boolean },
): Promise<number> {
  if (!profile.active) return 0
  if (opts?.skipIfStreamObserverActive && activeStreamObserverCount > 0) return 0
  const now = Date.now()
  const baseSlot = Math.max(now, openRouterCooldownUntil)
  const targetAt = profile.minRequestIntervalMs > 0 && openRouterLastRequestAt > 0
    ? Math.max(baseSlot, openRouterLastRequestAt + profile.minRequestIntervalMs)
    : baseSlot
  openRouterLastRequestAt = targetAt
  const waitMs = targetAt - now
  if (waitMs > 0) {
    await sleepAbortableLocal(signal, waitMs)
  }
  return waitMs
}

function observeOpenRouterFailureSignal(
  provider: string | null | undefined,
  model: string | null | undefined,
  profile: OpenRouterFreeProfile,
  errOrFailure: unknown,
): void {
  if (!errOrFailure) return
  if (isRateLimitOrUpstreamTransientError(errOrFailure)) {
    const delayMs = computeOpenRouterRetryDelayMs({
      attempt: 1,
      error: errOrFailure,
      baseMs: profile.rateLimitBackoffBaseMs,
    })
    recordOpenRouterCooldown(delayMs)
  }
  if (isToolCallingUnsupportedError(errOrFailure)) {
    recordLearnedModelQuirk(provider, model, { noToolCalling: true })
  }
  if (isSystemRoleUnsupportedError(errOrFailure)) {
    recordLearnedModelQuirk(provider, model, {
      noSystemRole: true,
      noMultiTurnSyntheticAssistant: true,
    })
  }
  if (isReasoningEffortUnsupportedError(errOrFailure)) {
    recordLearnedModelQuirk(provider, model, { noReasoningEffort: true })
  }
}

/**
 * 进程级全链路 `llm/stream` 只读护航：
 *  - 覆盖主规划器、根会话以及所有子会话内部的每一步工具循环调用（不再只限派发/规划入口）；
 *  - 绝不改写深度冻结的 `options` 对象；
 *  - 对非 OpenRouter 免费模型同步直通 `next()`，0 额外微任务、0 延迟、0 包装；
 *  - 对 OpenRouter 免费模型在流前自动排队节流，并在 `finish.error` / throw 时即时学习 429 冷却与模型怪癖。
 */
export function observeOpenRouterFreeStream(ctx: any): () => void {
  try {
    if (!ctx || typeof ctx.on !== 'function') return () => {}
    activeStreamObserverCount += 1
    let disposed = false
    const dispose = ctx.on('llm/stream', (options: any, next: () => AsyncIterable<any>) => {
      const provider = options?.provider
      const model = options?.model
      if (!isOpenRouterFreeModel(provider, model)) {
        return next()
      }
      const profile = resolveOpenRouterFreeProfile(provider, model)
      const signal = options?.signal
      return (async function* () {
        await paceOpenRouterFreeRequest(profile, signal)
        try {
          const stream = next()
          for await (const chunk of stream) {
            if (chunk && chunk.type === 'finish' && chunk.reason?.kind === 'error') {
              observeOpenRouterFailureSignal(provider, model, profile, chunk.reason.failure ?? chunk.reason)
            }
            yield chunk
          }
        } catch (err) {
          observeOpenRouterFailureSignal(provider, model, profile, err)
          throw err
        }
      })()
    })
    return () => {
      if (!disposed) {
        disposed = true
        activeStreamObserverCount = Math.max(0, activeStreamObserverCount - 1)
      }
      try {
        if (typeof dispose === 'function') dispose()
      } catch {
        /* fail-open: 宿主卸载阶段清理失败不阻断退出 */
      }
    }
  } catch {
    return () => {}
  }
}

/* ==========================================================================
 * 思维链标签剥离 + System-Role 兼容折叠 + 复杂度自适应免费规划提示词
 * ========================================================================== */

const CLOSED_REASONING_TAG_RE = /<(?:think|thought|reasoning|reflection)\b[^>]*>[\s\S]*?<\/(?:think|thought|reasoning|reflection)>/gi

/**
 * 剥离推理模型（DeepSeek R1 / QwQ / Qwen3 / Nemotron 等）在正文中输出的
 * `<think>...</think>` / `<thought>...</thought>` / `<reasoning>...</reasoning>` 块。
 * 安全保底：如果剥离后文本为空（极少数模型把整个答案都写进了 `<think>` 内部），
 * 仅去掉起止标签本身并保留内部文本，确保不丢失真正 JSON。
 */
export function stripReasoningTags(text: string): string {
  if (typeof text !== 'string' || !text) return ''
  if (!/<(?:think|thought|reasoning|reflection)\b/i.test(text)) return text
  const stripped = text.replace(CLOSED_REASONING_TAG_RE, '').trim()
  if (stripped.length > 0) return stripped
  return text
    .replace(/<\/?(?:think|thought|reasoning|reflection)\b[^>]*>/gi, '')
    .trim()
}

/**
 * 剥离证据块正文外层误套的 Markdown 代码围栏（免费模型极常在 WORKPLAN_EVIDENCE 标记里再套一层 ```json ... ```）。
 */
export function unwrapMarkdownJsonFence(text: string): string {
  const trimmed = String(text ?? '').trim()
  if (!trimmed.startsWith('```')) return trimmed
  const closed = /^```(?:json|JSON)?\s*\n?([\s\S]*?)```$/m.exec(trimmed)
  if (closed) return closed[1].trim()
  return trimmed.replace(/^```(?:json|JSON)?\s*\n?/, '').trim()
}

/**
 * 把 `system + user (+ assistant + user)` 消息数组安全折叠为不含 `role: "system"` 的消息数组，
 * 用于兼容 Gemma 等拒绝 `system` / `developer` 指令的 OpenRouter 免费模型。
 */
export function mergeSystemIntoUserMessages(messages: any[]): any[] {
  if (!Array.isArray(messages) || messages.length === 0) return messages
  const systemTexts: string[] = []
  const rest: any[] = []
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue
    if (msg.role === 'system') {
      const txt = Array.isArray(msg.content)
        ? msg.content.map((p: any) => (typeof p?.text === 'string' ? p.text : '')).filter(Boolean).join('\n')
        : (typeof msg.content === 'string' ? msg.content : '')
      if (txt.trim()) systemTexts.push(txt.trim())
    } else {
      rest.push(msg)
    }
  }
  if (systemTexts.length === 0) return messages
  const sysPrefix = `[System Instructions]\n${systemTexts.join('\n\n')}\n\n[Task Request]\n`
  if (rest.length === 0) {
    return [{ role: 'user', content: [{ type: 'text', text: sysPrefix }] }]
  }
  const first = rest[0]
  if (first.role === 'user') {
    const firstText = Array.isArray(first.content)
      ? first.content.map((p: any) => (typeof p?.text === 'string' ? p.text : '')).filter(Boolean).join('\n')
      : (typeof first.content === 'string' ? first.content : '')
    return [
      { ...first, content: [{ type: 'text', text: `${sysPrefix}${firstText}` }] },
      ...rest.slice(1),
    ]
  }
  return [
    { role: 'user', content: [{ type: 'text', text: sysPrefix }] },
    ...rest,
  ]
}

/**
 * OpenRouter 免费模型专用的复杂度 × 输出窗自适应规划器系统提示词：
 *  - `light`：1 阶段 1-2 个子任务，极致省 token；
 *  - `moderate`：1-2 阶段 2-4 个子任务；
 *  - `heavy` + 大输出窗 / 旗舰免费模型（如 nemotron-3-ultra-550b / super-vl / >=16K output）：
 *    放行 2-4 阶段 3-6 个原子子任务（含末阶段独立核验/汇总，确保复杂任务高质量不降维）；
 *  - `heavy` + 小输出窗（<=8192 output 或 openrouter/free 4K 路由）：
 *    2-3 阶段 2-4 个高密度紧凑子任务（<=60 字），防止输出截断。
 */
export function buildCompactFreePlannerSystemPrompt(
  departmentIds: readonly string[],
  options?: {
    complexity?: 'light' | 'moderate' | 'heavy'
    maxOutputTokens?: number | null
    isFlagshipFree?: boolean
    isFreeRouter?: boolean
  },
): string {
  const deptList = departmentIds.join(', ')
  const complexity = options?.complexity ?? 'moderate'
  const maxOut = Number(options?.maxOutputTokens)
  const isTinyOutput = options?.isFreeRouter === true || (Number.isFinite(maxOut) && maxOut > 0 && maxOut <= 8192)
  const isCapableHeavy = complexity === 'heavy' && !isTinyOutput && (
    options?.isFlagshipFree === true
    || (Number.isFinite(maxOut) && maxOut >= 16384)
    || !Number.isFinite(maxOut)
    || maxOut <= 0
  )

  const scaleRule = complexity === 'light'
    ? '2. 简单任务只拆 1 个阶段、总共 1-2 个原子子任务（单任务即可解决绝不多拆；每条字符串 <=80 字）。'
    : complexity === 'heavy'
      ? (isCapableHeavy
        ? '2. 复杂任务按真实依赖拆 2-4 个阶段、总共 3-6 个职责单一的原子子任务（末阶段必须含独立核验/汇总子任务，确保复杂任务高质量闭环；每条字符串 <=100 字，勿冗余堆砌）。'
        : '2. 复杂任务受限于小输出窗口，拆 2-3 个阶段、总共 2-4 个高密度原子子任务（末阶段含独立核验/收尾；每条字符串 <=60 字，严防截断）。')
      : '2. 中等任务拆 1-2 个阶段、总共 2-4 个原子子任务（每条字符串 <=85 字，避免冗长导致输出截断）。'

  return [
    '你是任务分解规划器。只输出一个合法 JSON 对象（严禁 Markdown 围栏、严禁额外解释、严禁 <think> 内容混入 JSON，只用半角符号 , : " { } [ ]）。',
    '',
    '硬性要求（自适应精简模式，适配免费模型与推理模型）：',
    '1. 先输出简短的顶层字段（version、title、taskUnderstanding、contradictions、risks、verification、practiceLoop），最后再输出 stages，彻底避免长嵌套后漏写或截断尾部字段。',
    scaleRule,
    `3. department 必须严格从以下 ID 中选择：${deptList}。`,
    '4. 每个子任务单目标、单主产物、不含并列连词（并且/同时/另外/以及）；method、outputs、acceptance、qualityRequirements 均必须为非空数组且验收可机检（给出文件/命令/数值，禁写“ok/通过”）。',
    '5. dependsOn 只写直接前置子任务 ID（无依赖写 []）；reasoningEffort 写 "low"（复杂关键项写 "high" 或 "medium"）。',
    '6. taskUnderstanding.anchors 保留用户原文中的关键路径/数字/版本/约束；勿输出 originalRequest（平台自动回填）。',
    '',
    '必须严格按此 JSON 结构输出（8 个顶层键缺一不可）：',
    '{',
    '  "version": 1,',
    '  "title": "短标题",',
    '  "taskUnderstanding": {"anchors": ["关键要素"], "deliverable": "交付物", "successCriteria": ["验收标准"], "constraints": ["约束"], "knownFacts": [], "unknowns": [], "assumptions": []},',
    '  "contradictions": {"primary": {"statement": "主要矛盾", "evidence": ["依据"], "whyPrimary": "关键原因"}, "secondary": [], "transformationConditions": []},',
    '  "risks": [{"risk": "关键风险", "likelihood": "low", "impact": "影响", "mitigation": "应对", "trigger": "触发信号"}],',
    '  "verification": [{"item": "验收项", "method": "核查方式", "evidence": "证据形式"}],',
    '  "practiceLoop": {"plan": "规划要点", "do": "执行要点", "check": "检查要点", "act": "收尾修正"},',
    '  "stages": [{"id": "S1", "name": "阶段名", "goal": "阶段目标", "rationale": "原因", "checkpoint": "检查点", "subtasks": [{"id": "T1", "title": "子任务标题", "department": "engineering", "departmentRationale": "部门匹配依据", "role": "领域专家", "objective": "明确目标", "method": ["具体步骤"], "inputs": ["输入"], "outputs": ["产物路径"], "dependsOn": [], "qualityRequirements": ["具体质量要求"], "acceptance": ["具体可验条件"], "risk": "主要风险", "estimateMinutes": 5, "reasoningEffort": "low"}]}]',
    '}',
  ].join('\n')
}

/* ==========================================================================
 * 无损线格式归一（绝不编造缺失业务内容） + 顶层缺失字段增量补丁闭环
 * ========================================================================== */

const FREE_VALID_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max'])

const FREE_EFFORT_ALIASES: Record<string, string> = {
  low: 'low',
  none: 'low',
  minimal: 'low',
  min: 'low',
  off: 'low',
  fast: 'low',
  quick: 'low',
  normal: 'low',
  default: 'low',
  standard: 'low',
  light: 'low',
  简单: 'low',
  低: 'low',
  medium: 'medium',
  med: 'medium',
  moderate: 'medium',
  balanced: 'medium',
  中: 'medium',
  中等: 'medium',
  high: 'high',
  deep: 'high',
  heavy: 'high',
  very_high: 'high',
  veryhigh: 'high',
  ultra: 'high',
  高: 'high',
  xhigh: 'xhigh',
  max: 'max',
  maximum: 'max',
  extreme: 'max',
  最高: 'max',
}

const FREE_DEPARTMENT_ALIASES: Array<{ id: string; pattern: RegExp }> = [
  { id: 'finance', pattern: /(?:^|[\s/_-])(?:finance|financial|fin|quant|investment|investing|trading|etf|stock|fund|macro|economics|accounting)(?:$|[\s/_-])|金融|财务|投资|投研|基金|股票|量化|宏观|经济|财经/i },
  { id: 'research', pattern: /(?:^|[\s/_-])(?:research|researcher|analysis|analyst|investigation|market|strategy|study)(?:$|[\s/_-])|调研|研究|分析|研报|市场|策略|情报/i },
  { id: 'data', pattern: /(?:^|[\s/_-])(?:data|analytics|bi|ml|ai|data-science|scientist|statistics|stat)(?:$|[\s/_-])|数据|统计|算法|建模|指标/i },
  { id: 'writing', pattern: /(?:^|[\s/_-])(?:writing|writer|content|editorial|docs|documentation|copywriting|report)(?:$|[\s/_-])|文案|写作|文档|编辑|报告|内容|撰写/i },
  { id: 'engineering', pattern: /(?:^|[\s/_-])(?:engineering|engineer|eng|dev|developer|development|backend|frontend|fullstack|software|code|coding|tech|architect|architecture)(?:$|[\s/_-])|工程|开发|研发|技术|后端|前端|架构|编程|代码/i },
  { id: 'qa', pattern: /(?:^|[\s/_-])(?:qa|test|testing|quality|sdet|verification|verify)(?:$|[\s/_-])|测试|质检|质量|验收|核验/i },
  { id: 'security', pattern: /(?:^|[\s/_-])(?:security|sec|infosec|appsec|cybersecurity|audit)(?:$|[\s/_-])|安全|渗透|风控审计|漏洞/i },
  { id: 'devops', pattern: /(?:^|[\s/_-])(?:devops|sre|infra|infrastructure|cloud|ci|cd|deploy|deployment|release)(?:$|[\s/_-])|运维|部署|基础设施|发布/i },
  { id: 'product', pattern: /(?:^|[\s/_-])(?:product|pm|prd|requirement)(?:$|[\s/_-])|产品|需求|规划/i },
  { id: 'design', pattern: /(?:^|[\s/_-])(?:design|designer|ui|ux|visual|graphic|creative)(?:$|[\s/_-])|设计|交互|视觉|界面/i },
  { id: 'operations', pattern: /(?:^|[\s/_-])(?:operations|operation|ops|growth|marketing|support|business-ops)(?:$|[\s/_-])|运营|增长|推广|客服|业务/i },
  { id: 'legal', pattern: /(?:^|[\s/_-])(?:legal|law|compliance|policy)(?:$|[\s/_-])|法务|合规|法律/i },
]

function isPlainObj(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function resolveKnownDepartmentAlias(rawDept: unknown, departmentIds: readonly string[]): string | null {
  const rawStr = typeof rawDept === 'string' ? rawDept.trim() : ''
  if (!rawStr) return null
  const allowed = new Set(departmentIds)
  if (allowed.has(rawStr)) return rawStr
  const lower = rawStr.toLowerCase()
  if (allowed.has(lower)) return lower
  for (const rule of FREE_DEPARTMENT_ALIASES) {
    if (allowed.has(rule.id) && rule.pattern.test(rawStr)) return rule.id
  }
  return null
}

/**
 * 严格无损的 OpenRouter 免费模型线格式归一（绝不编造缺失字段！）：
 *  - 只转换「模型已经真实写出来、但数据类型/别名与 Schema 略有偏差」的字段：
 *    1) 中文/英文部门别名（如 `"投研分析"` / `"Research"` → `"finance"` / `"research"`）；
 *    2) 数字字符串 `estimateMinutes: "15"` → `15`；
 *    3) 别名推理档 `reasoningEffort: "normal"` → `"low"`；
 *    4) `practiceLoop.{plan,do,check,act}` 若模型写成字符串数组 → 用 `；` 拼接为字符串；
 *    5) `risks[i].likelihood` 中文/大小写（`"高"` / `"Low"` → `"high"` / `"low"`）；
 *    6) `taskUnderstanding.{constraints,knownFacts,unknowns,assumptions}` / `contradictions.{secondary,transformationConditions}` / `subtask.{inputs,dependsOn}` 显式缺省时设为 `[]`（这些在 validatePlan 中本就是允许为空数组 `min: 0` 的可选列表）。
 *  - 红线：若 `risks`、`verification`、`practiceLoop`、`stages` 等必填业务块真的缺失或为空，
 *    绝不伪造假文案蒙混过关！交回 `runPlanner` 的「顶层字段增量补丁重试」让模型本人补全。
 */
export function coerceOpenRouterFreeWireTypes(
  raw: any,
  options: { departmentIds: readonly string[] },
): { raw: any; notes: string[] } {
  const notes: string[] = []
  if (!isPlainObj(raw)) return { raw, notes }
  const departmentIds = Array.isArray(options?.departmentIds) && options.departmentIds.length > 0
    ? options.departmentIds
    : ['engineering', 'research', 'design', 'product', 'data', 'qa', 'security', 'devops', 'writing', 'operations', 'legal', 'finance']

  const out: Record<string, any> = { ...raw }
  let changed = false

  if (isPlainObj(out.taskUnderstanding)) {
    const tu: Record<string, any> = { ...out.taskUnderstanding }
    let tuChanged = false
    for (const key of ['constraints', 'knownFacts', 'unknowns', 'assumptions'] as const) {
      if (tu[key] === undefined || tu[key] === null) {
        tu[key] = []
        tuChanged = true
      }
    }
    if (tuChanged) {
      out.taskUnderstanding = tu
      changed = true
    }
  }

  if (isPlainObj(out.contradictions)) {
    const c: Record<string, any> = { ...out.contradictions }
    let cChanged = false
    for (const key of ['secondary', 'transformationConditions'] as const) {
      if (c[key] === undefined || c[key] === null) {
        c[key] = []
        cChanged = true
      }
    }
    if (cChanged) {
      out.contradictions = c
      changed = true
    }
  }

  if (isPlainObj(out.practiceLoop)) {
    const lp: Record<string, any> = { ...out.practiceLoop }
    let lpChanged = false
    for (const key of ['plan', 'do', 'check', 'act'] as const) {
      if (Array.isArray(lp[key])) {
        const joined = lp[key].map((item: any) => String(item ?? '').trim()).filter(Boolean).join('；')
        if (joined) {
          lp[key] = joined
          lpChanged = true
          notes.push(`openrouter-free:practiceLoop.${key}: 字符串数组→拼接字符串`)
        }
      }
    }
    if (lpChanged) {
      out.practiceLoop = lp
      changed = true
    }
  }

  if (Array.isArray(out.risks)) {
    let rChanged = false
    const nextRisks = out.risks.map((item: any, idx: number) => {
      if (!isPlainObj(item) || typeof item.likelihood !== 'string') return item
      const low = item.likelihood.trim().toLowerCase()
      const mapped = (low === 'low' || low === '低') ? 'low'
        : (low === 'high' || low === '高') ? 'high'
          : (low === 'medium' || low === '中' || low === '中等') ? 'medium'
            : null
      if (mapped && mapped !== item.likelihood) {
        rChanged = true
        notes.push(`openrouter-free:risks[${idx}].likelihood: ${item.likelihood}→${mapped}`)
        return { ...item, likelihood: mapped }
      }
      return item
    })
    if (rChanged) {
      out.risks = nextRisks
      changed = true
    }
  }

  if (Array.isArray(out.stages)) {
    let stagesChanged = false
    const nextStages = out.stages.map((stage: any) => {
      if (!isPlainObj(stage) || !Array.isArray(stage.subtasks)) return stage
      let stChanged = false
      const nextSubtasks = stage.subtasks.map((st: any) => {
        if (!isPlainObj(st)) return st
        const next: Record<string, any> = { ...st }
        let localChanged = false
        const stId = typeof st.id === 'string' && st.id.trim() ? st.id.trim() : '?'

        if (typeof st.department === 'string' && st.department.trim()) {
          const mappedDept = resolveKnownDepartmentAlias(st.department, departmentIds)
          if (mappedDept && mappedDept !== st.department) {
            next.department = mappedDept
            localChanged = true
            notes.push(`openrouter-free:${stId}.department: ${st.department}→${mappedDept}`)
          }
        }
        if (typeof st.estimateMinutes === 'string' && st.estimateMinutes.trim()) {
          const parsed = Number(st.estimateMinutes.trim().replace(/(?:min|mins|minutes|分钟|分)$/i, '').trim())
          if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 240) {
            next.estimateMinutes = parsed
            localChanged = true
            notes.push(`openrouter-free:${stId}.estimateMinutes: "${st.estimateMinutes}"→${parsed}`)
          }
        }
        if (typeof st.reasoningEffort === 'string' && !FREE_VALID_EFFORTS.has(st.reasoningEffort)) {
          const mappedEff = FREE_EFFORT_ALIASES[st.reasoningEffort.trim().toLowerCase()]
          if (mappedEff) {
            next.reasoningEffort = mappedEff
            localChanged = true
            notes.push(`openrouter-free:${stId}.reasoningEffort: ${st.reasoningEffort}→${mappedEff}`)
          }
        }
        for (const optList of ['inputs', 'dependsOn'] as const) {
          if (next[optList] === undefined || next[optList] === null) {
            next[optList] = []
            localChanged = true
          }
        }
        if (localChanged) stChanged = true
        return localChanged ? next : st
      })
      if (stChanged) {
        stagesChanged = true
        return { ...stage, subtasks: nextSubtasks }
      }
      return stage
    })
    if (stagesChanged) {
      out.stages = nextStages
      changed = true
    }
  }

  return { raw: changed ? out : raw, notes }
}

const PATCHABLE_TOP_LEVEL_KEYS = new Set([
  'version',
  'title',
  'taskUnderstanding',
  'contradictions',
  'risks',
  'verification',
  'practiceLoop',
])

const TOP_LEVEL_PATCH_SCHEMAS: Record<string, string> = {
  version: '"version": 1',
  title: '"title": "简短计划标题"',
  taskUnderstanding: '"taskUnderstanding": {"anchors":["关键要素"],"deliverable":"交付物","successCriteria":["验收标准"],"constraints":[],"knownFacts":[],"unknowns":[],"assumptions":[]}',
  contradictions: '"contradictions": {"primary":{"statement":"主要矛盾","evidence":["依据"],"whyPrimary":"核心原因"},"secondary":[],"transformationConditions":[]}',
  risks: '"risks": [{"risk":"具体风险","likelihood":"low|medium|high","impact":"影响","mitigation":"缓解措施","trigger":"触发信号"}]（无风险可写 []）',
  verification: '"verification": [{"item":"具体验收项","method":"核查方式","evidence":"可复核证据"}]（至少 1 项）',
  practiceLoop: '"practiceLoop": {"plan":"规划要点","do":"执行要点","check":"检查要点","act":"修正收尾"}（4 个键都必须是非空字符串）',
}

/**
 * 判断一组 validatePlan 错误是否**完全局限于顶层非 stages 字段**（如仅缺 risks/verification/practiceLoop）。
 */
export function extractTopLevelPatchKeys(errors: readonly string[]): string[] {
  if (!Array.isArray(errors) || errors.length === 0) return []
  const keys = new Set<string>()
  for (const rawErr of errors) {
    const err = String(rawErr ?? '').trim()
    if (!err) continue
    const match = /^([a-zA-Z]+)(?:[.[\s:：]|$)/.exec(err)
    if (!match) return []
    const rootKey = match[1]
    if (!PATCHABLE_TOP_LEVEL_KEYS.has(rootKey)) return []
    keys.add(rootKey)
  }
  return [...keys]
}

/**
 * 构建极简「顶层字段增量补丁」提示词（仅索要缺失/错误的顶层键，由模型本人写出真实内容，绝不伪造）。
 */
export function buildTopLevelPatchPrompt(keys: readonly string[], errors: readonly string[]): string {
  const schemaLines = keys
    .map((k) => TOP_LEVEL_PATCH_SCHEMAS[k])
    .filter(Boolean)
    .map((line) => `  ${line}`)
  const errorLines = errors.slice(0, 12).map((e) => `- ${e}`)
  return [
    `上一轮计划 JSON 的 stages 阶段拆解已经通过校验，仅以下顶层字段未通过（待修问题）：`,
    ...errorLines,
    '',
    `请【只输出】包含这 ${keys.length} 个顶层字段的精简 JSON 对象（不要重复输出 stages，不要输出解释或代码围栏，系统会自动与上一轮已通过的 stages 合并）：`,
    '{',
    schemaLines.join(',\n'),
    '}',
  ].join('\n')
}

/**
 * 将模型返回的顶层字段补丁安全合并到上一轮已解析对象上：
 *  - 若模型依然返回了完整计划（包含 stages 数组），原样采用新计划，不做合并；
 *  - 否则只采纳 allowedKeys 白名单内、且模型本次真实返回的字段，绝不覆盖 stages。
 */
export function mergeTopLevelPlanPatch(
  baseRaw: Record<string, any>,
  patchRaw: Record<string, any>,
  allowedKeys: readonly string[],
): { merged: Record<string, any>; appliedKeys: string[] } {
  if (!isPlainObj(baseRaw) || !isPlainObj(patchRaw)) {
    return { merged: patchRaw, appliedKeys: [] }
  }
  if (Array.isArray(patchRaw.stages) && patchRaw.stages.length > 0) {
    return { merged: patchRaw, appliedKeys: [] }
  }
  const allowSet = new Set(allowedKeys)
  const merged: Record<string, any> = { ...baseRaw }
  const appliedKeys: string[] = []
  for (const key of Object.keys(patchRaw)) {
    if (allowSet.has(key) && patchRaw[key] !== undefined) {
      merged[key] = patchRaw[key]
      appliedKeys.push(key)
    }
  }
  return { merged: appliedKeys.length > 0 ? merged : patchRaw, appliedKeys }
}
