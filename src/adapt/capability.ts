// 能力画像：把"这个模型能干什么"变成结构化数据。
// 两个来源：① 宿主运行时信息 ctx.llm.resolveModelInfo；② OpenRouter 公开目录。
// 都没有时给保守默认值（不假设它支持工具/结构化输出），避免"发一个注定失败的请求"。

import type { Effort } from '../core/types.js'

export interface RuntimeInfo {
  context?: { contextWindow?: number }
  reasoning?: { efforts?: ReadonlyArray<{ id?: string } | string> }
  [key: string]: unknown
}

export interface ModelCapability {
  provider: string
  model: string
  /** 上下文窗口（token）；0 表示未知 */
  contextWindow: number
  /** 单次最大输出（token）；0 表示未知 */
  maxOutputTokens: number
  supportsTools: boolean
  supportsStructuredOutput: boolean
  supportsReasoning: boolean
  reasoningEfforts: string[]
  supportsSystemRole: boolean
  supportsMaxTokens: boolean
  isFree: boolean
  source: 'runtime' | 'catalog' | 'default'
  updatedAt: number
}

const EFFORT_LADDER: readonly Effort[] = ['low', 'medium', 'high', 'xhigh', 'max']

function positiveInt(value: unknown): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0
}

export function defaultCapability(provider: string, model: string, now = Date.now()): ModelCapability {
  return {
    provider,
    model,
    contextWindow: 8192,
    maxOutputTokens: 2048,
    supportsTools: false,
    supportsStructuredOutput: false,
    supportsReasoning: false,
    reasoningEfforts: [],
    supportsSystemRole: true,
    supportsMaxTokens: true,
    isFree: false,
    source: 'default',
    updatedAt: now,
  }
}

export function fromRuntime(
  provider: string,
  model: string,
  info: RuntimeInfo | null | undefined,
  options: { isFree?: boolean; now?: number } = {},
): ModelCapability {
  const now = options.now ?? Date.now()
  const contextWindow = positiveInt(info?.context?.contextWindow) || 0
  const efforts = Array.isArray(info?.reasoning?.efforts)
    ? [...new Set(info.reasoning.efforts.map((item) => String(typeof item === 'string' ? item : item?.id ?? '').trim().toLowerCase()).filter(Boolean))]
    : []
  return {
    provider,
    model,
    contextWindow: contextWindow || 8192,
    maxOutputTokens: 0,
    // 会话模型既然已被宿主选中并用于带工具的对话，就按"支持工具"处理；
    // 真正失败时由 runner 依据错误码学习修正（不靠猜）。
    supportsTools: true,
    supportsStructuredOutput: true,
    supportsReasoning: efforts.length > 0,
    reasoningEfforts: efforts,
    supportsSystemRole: true,
    supportsMaxTokens: true,
    isFree: options.isFree === true,
    source: 'runtime',
    updatedAt: now,
  }
}

export interface CatalogEntry {
  id: string
  isFree: boolean
  contextWindow: number
  maxOutputTokens: number
  inputModalities: string[]
  supportedParameters: string[]
  reasoningEfforts: string[]
}

export function fromCatalog(
  provider: string,
  model: string,
  entry: CatalogEntry,
  now = Date.now(),
): ModelCapability {
  const params = new Set(entry.supportedParameters)
  return {
    provider,
    model,
    contextWindow: entry.contextWindow || 8192,
    maxOutputTokens: entry.maxOutputTokens,
    supportsTools: params.has('tools'),
    supportsStructuredOutput: params.has('structured_outputs') || params.has('response_format'),
    supportsReasoning: params.has('reasoning') || params.has('reasoning_effort') || entry.reasoningEfforts.length > 0,
    reasoningEfforts: entry.reasoningEfforts,
    supportsSystemRole: true,
    supportsMaxTokens: params.has('max_tokens') || params.has('max_completion_tokens'),
    isFree: entry.isFree,
    source: 'catalog',
    updatedAt: now,
  }
}

/** 请求里要用的参数名 → 能力字段 */
export function supportsParameter(capability: ModelCapability, parameter: string): boolean {
  switch (parameter) {
    case 'tools':
    case 'tool_choice':
    case 'tool_history':
      return capability.supportsTools
    case 'max_tokens':
    case 'max_completion_tokens':
      return capability.supportsMaxTokens
    case 'reasoning':
    case 'reasoning_effort':
      return capability.supportsReasoning
    case 'structured_outputs':
    case 'response_format':
      return capability.supportsStructuredOutput
    default:
      return true
  }
}

function normalizeEffort(value: string): Effort | null {
  const normalized = value.trim().toLowerCase()
  return (EFFORT_LADDER as readonly string[]).includes(normalized) ? (normalized as Effort) : null
}

/**
 * 选择推理等级：
 * - 模型不支持推理参数 → 返回 undefined（由适配层改为提示词引导）；
 * - 模型声明了可选等级 → 按阶梯就近降级（例如 max 不被支持时退到 xhigh/high）；
 * - 否则原样返回用户指定的等级。
 */
export function chooseEffort(capability: ModelCapability, requested: string | undefined): string | undefined {
  if (!requested) return undefined
  // 能力未知（default）时不要替用户"降智"：先把用户指定的等级原样发出去，
  // 真被服务端拒绝时由 runner 学一条"该模型不认推理参数"的记录再自动去掉。
  if (!capability.supportsReasoning && capability.source !== 'default') return undefined
  const wanted = normalizeEffort(requested)
  if (!wanted) return undefined
  const allowed = capability.reasoningEfforts.map((item) => normalizeEffort(item)).filter((item): item is Effort => item !== null)
  if (allowed.length === 0) return wanted
  if (allowed.includes(wanted)) return wanted
  const wantedIndex = EFFORT_LADDER.indexOf(wanted)
  for (let offset = 1; offset < EFFORT_LADDER.length; offset += 1) {
    const lower = EFFORT_LADDER[wantedIndex - offset]
    if (lower && allowed.includes(lower)) return lower
  }
  for (let offset = 1; offset < EFFORT_LADDER.length; offset += 1) {
    const higher = EFFORT_LADDER[wantedIndex + offset]
    if (higher && allowed.includes(higher)) return higher
  }
  return allowed[0]
}

/** 估算留多少输出额度：模型已知上限时取下限，未知时给保守值 */
export function suggestMaxTokens(capability: ModelCapability, desired: number, estimatedInputTokens: number): number {
  const safeDesired = Math.max(64, Math.floor(desired))
  const byWindow = capability.contextWindow > 0 ? Math.max(64, capability.contextWindow - estimatedInputTokens - 256) : safeDesired
  const byOutput = capability.maxOutputTokens > 0 ? capability.maxOutputTokens : safeDesired
  return Math.max(64, Math.min(safeDesired, byWindow, byOutput))
}
