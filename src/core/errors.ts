// 失败分类：把「网络错误 / 限流 / 上下文溢出 / 参数不支持 / 输出不合规」区分开，
// 每种失败自带「是否可重试」与「给用户看的一句话」，避免上层用字符串猜原因。

export type FailureCode =
  | 'MODEL_RATE_LIMITED'
  | 'MODEL_QUOTA_EXCEEDED'
  | 'MODEL_TIMEOUT'
  | 'MODEL_CONTEXT_OVERFLOW'
  | 'MODEL_UNSUPPORTED_PARAM'
  | 'MODEL_UNAVAILABLE'
  | 'MODEL_BAD_OUTPUT'
  | 'TRIAGE_FAILED'
  | 'DECOMPOSE_EMPTY'
  | 'DECOMPOSE_TOO_MANY'
  | 'DECOMPOSE_NOT_ATOMIC'
  | 'PLAN_NOT_FOUND'
  | 'PLAN_STATE_INVALID'
  | 'PLAN_BUDGET_EXCEEDED'
  | 'PLAN_SUBTASK_EXCEEDED'
  | 'SUBTASK_FAILED'
  | 'SUBTASK_BLOCKED'
  | 'SUBTASK_TIMEOUT'
  | 'VERIFY_FAILED'
  | 'JUDGE_FAILED'
  | 'STORE_IO'
  | 'STORE_CORRUPT'
  | 'CONFIG_INVALID'
  | 'NOT_AUTHORIZED'
  | 'UNEXPECTED'

export interface Failure {
  code: FailureCode
  /** 给日志看的原始描述 */
  message: string
  /** 给用户看的一句话（中文、不含内部实现细节） */
  publicMessage: string
  retryable: boolean
  /** 服务端要求的等待时间（毫秒），429 时可能提供 */
  retryAfterMs?: number
  detail?: unknown
}

const RETRYABLE = new Set<FailureCode>([
  'MODEL_RATE_LIMITED',
  'MODEL_TIMEOUT',
  'MODEL_UNAVAILABLE',
  'MODEL_BAD_OUTPUT',
  'TRIAGE_FAILED',
  'STORE_IO',
])

const PUBLIC: Record<FailureCode, string> = {
  MODEL_RATE_LIMITED: '模型被限流了，稍等会自动重试；仍不行会换备用模型',
  MODEL_QUOTA_EXCEEDED: '模型额度用完了，需要换模型或等额度恢复',
  MODEL_TIMEOUT: '模型响应超时了，已中止这次请求',
  MODEL_CONTEXT_OVERFLOW: '内容太长，超过模型能一次处理的长度',
  MODEL_UNSUPPORTED_PARAM: '这个模型不支持某个请求参数，已自动去掉重试',
  MODEL_UNAVAILABLE: '模型暂时不可用',
  MODEL_BAD_OUTPUT: '模型返回的内容格式不合规，已尝试自动修复',
  TRIAGE_FAILED: '判断任务难易时出错',
  DECOMPOSE_EMPTY: '没能把任务拆成可执行的子任务',
  DECOMPOSE_TOO_MANY: '拆出的子任务超过上限',
  DECOMPOSE_NOT_ATOMIC: '拆出的子任务还不够小、不够单一',
  PLAN_NOT_FOUND: '找不到这个计划',
  PLAN_STATE_INVALID: '当前计划状态不允许这个操作',
  PLAN_BUDGET_EXCEEDED: '计划预算用完了，已暂停以免继续花钱',
  PLAN_SUBTASK_EXCEEDED: '计划子任务数量超过上限',
  SUBTASK_FAILED: '子任务没有完成',
  SUBTASK_BLOCKED: '子任务卡住了，需要你决定',
  SUBTASK_TIMEOUT: '子任务超时',
  VERIFY_FAILED: '机器核验没通过',
  JUDGE_FAILED: '独立评审没通过',
  STORE_IO: '读写计划文件失败',
  STORE_CORRUPT: '计划文件内容损坏',
  CONFIG_INVALID: '插件配置不合法',
  NOT_AUTHORIZED: '当前会话无权执行这个操作',
  UNEXPECTED: '发生了未预期的错误',
}

export function failure(
  code: FailureCode,
  message: string,
  extra: { retryable?: boolean; retryAfterMs?: number; detail?: unknown } = {},
): Failure {
  const result: Failure = {
    code,
    message,
    publicMessage: PUBLIC[code],
    retryable: extra.retryable ?? RETRYABLE.has(code),
  }
  if (extra.retryAfterMs !== undefined) result.retryAfterMs = extra.retryAfterMs
  if (extra.detail !== undefined) result.detail = extra.detail
  return result
}

export function isRetryable(value: Failure): boolean {
  return value.retryable
}

function readStatus(error: unknown): number | null {
  if (!error || typeof error !== 'object') return null
  const record = error as Record<string, unknown>
  for (const key of ['status', 'statusCode', 'code']) {
    const raw = record[key]
    if (typeof raw === 'number' && raw >= 100 && raw < 600) return raw
  }
  return null
}

function readRetryAfter(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined
  const record = error as Record<string, unknown>
  const headers = record.headers
  if (headers && typeof headers === 'object') {
    const value = (headers as Record<string, unknown>)['retry-after']
    const seconds = Number(Array.isArray(value) ? value[0] : value)
    if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000)
  }
  const raw = record.retryAfterMs
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}

// 把任意异常翻译成失败分类：上层只按 code / retryable 决策，不再猜字符串。
export function classifyError(error: unknown): Failure {
  const message = messageOf(error)
  const lower = message.toLowerCase()
  const status = readStatus(error)
  const retryAfterMs = readRetryAfter(error)

  if (error instanceof Error && (error.name === 'AbortError' || lower.includes('aborted'))) {
    return failure('MODEL_TIMEOUT', message, { retryable: true })
  }
  if (status === 429) return failure('MODEL_RATE_LIMITED', message, { retryable: true, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) })
  if (status === 402) return failure('MODEL_QUOTA_EXCEEDED', message, { retryable: false })
  if (status === 401 || status === 403) return failure('MODEL_UNAVAILABLE', message, { retryable: false })
  if (status === 400 && (lower.includes('context') || lower.includes('too long') || lower.includes('maximum'))) {
    return failure('MODEL_CONTEXT_OVERFLOW', message, { retryable: false })
  }
  if (status === 400 && (lower.includes('parameter') || lower.includes('unsupported') || lower.includes('not support'))) {
    return failure('MODEL_UNSUPPORTED_PARAM', message, { retryable: true })
  }
  if (status !== null && status >= 500) return failure('MODEL_UNAVAILABLE', message, { retryable: true })
  if (lower.includes('timeout') || lower.includes('timed out')) return failure('MODEL_TIMEOUT', message, { retryable: true })
  if (lower.includes('context') && (lower.includes('overflow') || lower.includes('length'))) {
    return failure('MODEL_CONTEXT_OVERFLOW', message, { retryable: false })
  }
  if (error instanceof SyntaxError) return failure('MODEL_BAD_OUTPUT', message, { retryable: true })
  if (typeof error === 'object' && error !== null) {
    const code = (error as Record<string, unknown>).code
    if (code === 'ENOENT' || code === 'EACCES' || code === 'EPERM') return failure('STORE_IO', message, { retryable: false })
  }
  return failure('UNEXPECTED', message)
}

export function publicText(value: Failure): string {
  return value.publicMessage
}
