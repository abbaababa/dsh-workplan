// 失败分类（9.1.0 重写）。
// 设计原则：
//   1. 每种失败都必须能回答两个问题：能不能重试、要不要让用户看到。
//   2. "用户/宿主主动取消"必须与"网络超时"分开——混在一起会导致取消后还在重试、继续烧钱。
//   3. 网络类错误必须可重试；文件系统类错误不得重试；未知错误不得伪装成可重试。
//   4. 给日志的 message 与给用户看的一句话严格分离，内部路径/参数不得进入 publicMessage。

export type FailureCode =
  // —— 模型调用 ——
  | 'MODEL_RATE_LIMITED'
  | 'MODEL_QUOTA_EXCEEDED'
  | 'MODEL_TIMEOUT'
  | 'MODEL_CONTEXT_OVERFLOW'
  | 'MODEL_UNSUPPORTED_PARAM'
  | 'MODEL_UNAVAILABLE'
  | 'MODEL_BAD_OUTPUT'
  | 'MODEL_EMPTY_OUTPUT'
  // —— 中止与网络 ——
  | 'CANCELLED'
  | 'NETWORK_ERROR'
  // —— 判定与拆解 ——
  | 'TRIAGE_FAILED'
  | 'DECOMPOSE_EMPTY'
  | 'DECOMPOSE_TOO_MANY'
  | 'DECOMPOSE_NOT_ATOMIC'
  | 'DECOMPOSE_INVALID'
  // —— 计划与子任务 ——
  | 'PLAN_NOT_FOUND'
  | 'PLAN_STATE_INVALID'
  | 'PLAN_BUDGET_EXCEEDED'
  | 'PLAN_SUBTASK_EXCEEDED'
  | 'PLAN_NOT_READY'
  | 'SUBTASK_FAILED'
  | 'SUBTASK_BLOCKED'
  | 'SUBTASK_TIMEOUT'
  | 'SUBTASK_PARTIAL'
  // —— 质检 ——
  | 'VERIFY_FAILED'
  | 'JUDGE_FAILED'
  | 'EVIDENCE_MISSING'
  | 'EVIDENCE_INVALID'
  // —— 基础设施 ——
  | 'STORE_IO'
  | 'STORE_CORRUPT'
  | 'CONFIG_INVALID'
  | 'NOT_AUTHORIZED'
  | 'UNEXPECTED'

export interface Failure {
  code: FailureCode
  /** 只给日志/排查用的原始描述（可能含内部细节） */
  message: string
  /** 只给用户看的一句话（中文、不含路径与参数） */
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
  'MODEL_EMPTY_OUTPUT',
  'NETWORK_ERROR',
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
  MODEL_EMPTY_OUTPUT: '模型没有返回正文（额度可能被思考耗尽），已自动加大额度重试',
  CANCELLED: '已按你的要求取消',
  NETWORK_ERROR: '网络连接不稳定，稍后自动重试',
  TRIAGE_FAILED: '判断任务难易时出错',
  DECOMPOSE_EMPTY: '没能把任务拆成可执行的子任务',
  DECOMPOSE_TOO_MANY: '拆出的子任务超过上限',
  DECOMPOSE_NOT_ATOMIC: '拆出的子任务还不够单一',
  DECOMPOSE_INVALID: '拆解结果结构不合法，已要求模型重出一遍',
  PLAN_NOT_FOUND: '找不到这个计划',
  PLAN_STATE_INVALID: '当前计划状态不允许这个操作',
  PLAN_BUDGET_EXCEEDED: '计划预算用完了，已暂停以免继续花钱',
  PLAN_SUBTASK_EXCEEDED: '计划子任务数量超过上限',
  PLAN_NOT_READY: '计划还没准备好执行（可能在等待你的确认）',
  SUBTASK_FAILED: '子任务没有完成',
  SUBTASK_BLOCKED: '子任务卡住了，需要你决定',
  SUBTASK_TIMEOUT: '子任务超时',
  SUBTASK_PARTIAL: '子任务只交了一部分，按未完成处理',
  VERIFY_FAILED: '机器核验没通过',
  JUDGE_FAILED: '独立评审没通过',
  EVIDENCE_MISSING: '交卷没有带证据块',
  EVIDENCE_INVALID: '交卷的证据块格式不对或暗号不匹配',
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

/** 统一的中止判定：AbortSignal、AbortError、宿主取消原因都算取消，不算超时 */
export function isAbortLike(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const record = error as Record<string, unknown>
  if (record.name === 'AbortError') return true
  if (record.code === 'ABORT_ERR' || record.code === 'CANCELLED') return true
  const message = typeof record.message === 'string' ? record.message.toLowerCase() : ''
  return message.includes('aborted by') || message.includes('cancelled by') || message.includes('canceled by')
}

function readStatus(error: unknown): number | null {
  if (!error || typeof error !== 'object') return null
  const record = error as Record<string, unknown>
  for (const key of ['status', 'statusCode']) {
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

const NETWORK_CODES = new Set(['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE'])
const FS_CODES = new Set(['ENOENT', 'EACCES', 'EPERM', 'EISDIR', 'ENOSPC', 'EMFILE'])

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}

/**
 * 把任意异常翻译成失败分类。
 * 顺序很重要：先判"取消"，再判 HTTP 状态，再判错误码，最后才看文本关键词。
 */
export function classifyError(error: unknown): Failure {
  const message = messageOf(error)
  const lower = message.toLowerCase()
  const status = readStatus(error)
  const retryAfterMs = readRetryAfter(error)

  if (isAbortLike(error)) return failure('CANCELLED', message, { retryable: false })

  if (status === 429) {
    return failure('MODEL_RATE_LIMITED', message, {
      retryable: true,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    })
  }
  if (status === 402) return failure('MODEL_QUOTA_EXCEEDED', message, { retryable: false })
  if (status === 401 || status === 403) return failure('MODEL_UNAVAILABLE', message, { retryable: false })
  if (status === 400 && (lower.includes('context') || lower.includes('too long') || lower.includes('maximum'))) {
    return failure('MODEL_CONTEXT_OVERFLOW', message, { retryable: false })
  }
  if (status === 400 && (lower.includes('parameter') || lower.includes('unsupported') || lower.includes('not support'))) {
    return failure('MODEL_UNSUPPORTED_PARAM', message, { retryable: true })
  }
  if (status !== null && status >= 500) return failure('MODEL_UNAVAILABLE', message, { retryable: true })

  if (typeof error === 'object' && error !== null) {
    const code = (error as Record<string, unknown>).code
    if (typeof code === 'string') {
      if (NETWORK_CODES.has(code)) return failure('NETWORK_ERROR', message, { retryable: true })
      if (FS_CODES.has(code)) return failure('STORE_IO', message, { retryable: false })
    }
  }

  if (lower.includes('timeout') || lower.includes('timed out')) return failure('MODEL_TIMEOUT', message, { retryable: true })
  if (lower.includes('econnreset') || lower.includes('socket hang up') || lower.includes('fetch failed')) {
    return failure('NETWORK_ERROR', message, { retryable: true })
  }
  if (lower.includes('context') && (lower.includes('overflow') || lower.includes('length'))) {
    return failure('MODEL_CONTEXT_OVERFLOW', message, { retryable: false })
  }
  if (error instanceof SyntaxError) return failure('MODEL_BAD_OUTPUT', message, { retryable: true })
  return failure('UNEXPECTED', message)
}

export function publicText(value: Failure): string {
  return value.publicMessage
}