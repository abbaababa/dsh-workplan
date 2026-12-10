// 失败分类（9.1.0 第三次全量重写）。
// 一条失败记录必须能回答四件事：属于哪类、能不能重试、日志里写什么、给用户看什么。
// 给用户的话（publicMessage）与给日志的话（message）严格分开，界面绝不显示英文栈信息。

/** 失败码：覆盖模型、拆解、状态机、核验、存储、配置六类 */
export type FailureCode =
  | 'MODEL_RATE_LIMITED'
  | 'MODEL_QUOTA_EXCEEDED'
  | 'MODEL_TIMEOUT'
  | 'MODEL_CONTEXT_OVERFLOW'
  | 'MODEL_UNSUPPORTED_PARAM'
  | 'MODEL_UNAVAILABLE'
  | 'MODEL_BAD_OUTPUT'
  | 'MODEL_EMPTY_OUTPUT'
  | 'CANCELLED'
  | 'NETWORK_ERROR'
  | 'TRIAGE_FAILED'
  | 'DECOMPOSE_EMPTY'
  | 'DECOMPOSE_TOO_MANY'
  | 'DECOMPOSE_NOT_ATOMIC'
  | 'DECOMPOSE_INVALID'
  | 'PLAN_NOT_FOUND'
  | 'PLAN_STATE_INVALID'
  | 'PLAN_BUDGET_EXCEEDED'
  | 'PLAN_SUBTASK_EXCEEDED'
  | 'PLAN_NOT_READY'
  | 'SUBTASK_FAILED'
  | 'SUBTASK_BLOCKED'
  | 'SUBTASK_WAITING'
  | 'SUBTASK_TIMEOUT'
  | 'SUBTASK_PARTIAL'
  | 'VERIFY_FAILED'
  | 'JUDGE_FAILED'
  | 'EVIDENCE_MISSING'
  | 'EVIDENCE_INVALID'
  | 'STORE_IO'
  | 'STORE_CORRUPT'
  | 'CONFIG_INVALID'
  | 'NOT_AUTHORIZED'
  | 'UNEXPECTED'

export interface Failure {
  code: FailureCode
  message: string
  publicMessage: string
  retryable: boolean
  retryAfterMs?: number
  detail?: unknown
}

/** 默认可重试的失败码：限流、超时、暂时不可用、格式不合规（已自动修复）、网络抖动、存储重试 */
const RETRYABLE_CODES: ReadonlySet<FailureCode> = new Set<FailureCode>([
  'MODEL_RATE_LIMITED',
  'MODEL_TIMEOUT',
  'MODEL_UNAVAILABLE',
  'MODEL_BAD_OUTPUT',
  'MODEL_EMPTY_OUTPUT',
  'NETWORK_ERROR',
  'TRIAGE_FAILED',
  'STORE_IO',
])

/** 每类失败给用户看的一句话：必须是中文、人话、说清后果与下一步 */
const PUBLIC_MESSAGES: Record<FailureCode, string> = {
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
  SUBTASK_WAITING: '等待上游完成，不是自身失败',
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

/** 网络层错误码：可重试 */
const NETWORK_ERROR_CODES: ReadonlySet<string> = new Set(['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE'])
/** 文件层错误码：可归类为存储读写失败，重试通常无意义 */
const FS_ERROR_CODES: ReadonlySet<string> = new Set(['ENOENT', 'EACCES', 'EPERM', 'EISDIR', 'ENOSPC', 'EMFILE'])

/** 构造一条失败：默认重试性来自码表，可显式覆盖 */
export function failure(
  code: FailureCode,
  message: string,
  extra: { retryable?: boolean; retryAfterMs?: number; detail?: unknown } = {},
): Failure {
  const built: Failure = {
    code,
    message,
    publicMessage: PUBLIC_MESSAGES[code],
    retryable: extra.retryable ?? RETRYABLE_CODES.has(code),
  }
  if (extra.retryAfterMs !== undefined) built.retryAfterMs = extra.retryAfterMs
  if (extra.detail !== undefined) built.detail = extra.detail
  return built
}

export function isRetryable(value: Failure): boolean {
  return value.retryable
}

/** 取消判定：AbortSignal/AbortError/宿主取消原因都算取消，绝不当成超时（9.0.0 的病根） */
export function isAbortLike(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const record = error as Record<string, unknown>
  if (record.name === 'AbortError' || record.code === 'ABORT_ERR' || record.code === 'CANCELLED') return true
  const message = typeof record.message === 'string' ? record.message.toLowerCase() : ''
  return message.includes('aborted by') || message.includes('cancelled by') || message.includes('canceled by')
}

/** HTTP 状态码：只接受 100-599 的数值，字段名 status 或 statusCode */
function statusOf(error: unknown): number | null {
  if (!error || typeof error !== 'object') return null
  const record = error as Record<string, unknown>
  for (const key of ['status', 'statusCode']) {
    const raw = record[key]
    if (typeof raw === 'number' && raw >= 100 && raw < 600) return raw
  }
  return null
}

/** 429 的 Retry-After：优先响应头（秒），其次错误对象上的 retryAfterMs */
function retryAfterOf(error: unknown): number | undefined {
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

function errorCodeOf(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null
  const code = (error as Record<string, unknown>).code
  return typeof code === 'string' ? code : null
}

/**
 * 分类顺序（顺序本身就是规则，不可调换）：
 * 取消 → HTTP 状态 → 系统错误码 → 文本关键词 → 语法错误 → 兜底。
 */
export function classifyError(error: unknown): Failure {
  const message = messageOf(error)
  const lower = message.toLowerCase()
  const status = statusOf(error)
  const retryAfterMs = retryAfterOf(error)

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

  const code = errorCodeOf(error)
  if (code !== null) {
    if (NETWORK_ERROR_CODES.has(code)) return failure('NETWORK_ERROR', message, { retryable: true })
    if (FS_ERROR_CODES.has(code)) return failure('STORE_IO', message, { retryable: false })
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

/** 界面上只显示这一句；日志里用 failure.message */
export function publicText(value: Failure): string {
  return value.publicMessage
}
