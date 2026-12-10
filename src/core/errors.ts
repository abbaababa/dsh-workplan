// 失败分类（9.1.0 第六次全量重写）。
// 一条失败记录要同时回答四件事：是哪一类、能不能重试、日志里写什么、给用户看什么。
// 对外话术（publicMessage）与内部诊断（message）严格分开：界面绝不出现英文栈信息。
// 本版仍用"一张总表"同时承载"默认可重试性 + 用户话术"，构造与归类都从表里取，
// 杜绝"码表"和"话术表"两处口径漂移；归类顺序按固定流水线执行，顺序即规则。
//
// 为什么顺序不能动：同一段文本可能同时像超时又像网络抖动、既带状态码又带系统码，
// 先命中的规则决定用户看到什么、要不要自动重试，所以顺序是与行为绑定的契约。

/* ── 一、失败码与总表 ───────────────────────────────────────────────── */

/** 失败码：模型、拆解、状态机、核验、存储、配置六类全覆盖 */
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

/** 一个失败码的固定属性：默认能否重试、给用户看的中文一句话 */
interface FailureSpec {
  retryable: boolean
  publicMessage: string
}

/**
 * 失败码总表：话术必须是中文人话，并说清后果与下一步。
 * 默认可重试 = 限流、超时、暂时不可用、格式不合规（已自动修复）、网络抖动、存储重试。
 */
const FAILURE_SPECS: Readonly<Record<FailureCode, FailureSpec>> = {
  MODEL_RATE_LIMITED: { retryable: true, publicMessage: '模型被限流了，稍等会自动重试；仍不行会换备用模型' },
  MODEL_QUOTA_EXCEEDED: { retryable: false, publicMessage: '模型额度用完了，需要换模型或等额度恢复' },
  MODEL_TIMEOUT: { retryable: true, publicMessage: '模型响应超时了，已中止这次请求' },
  MODEL_CONTEXT_OVERFLOW: { retryable: false, publicMessage: '内容太长，超过模型能一次处理的长度' },
  MODEL_UNSUPPORTED_PARAM: { retryable: false, publicMessage: '这个模型不支持某个请求参数，已自动去掉重试' },
  MODEL_UNAVAILABLE: { retryable: true, publicMessage: '模型暂时不可用' },
  MODEL_BAD_OUTPUT: { retryable: true, publicMessage: '模型返回的内容格式不合规，已尝试自动修复' },
  MODEL_EMPTY_OUTPUT: { retryable: true, publicMessage: '模型没有返回正文（额度可能被思考耗尽），已自动加大额度重试' },
  CANCELLED: { retryable: false, publicMessage: '已按你的要求取消' },
  NETWORK_ERROR: { retryable: true, publicMessage: '网络连接不稳定，稍后自动重试' },
  TRIAGE_FAILED: { retryable: true, publicMessage: '判断任务难易时出错' },
  DECOMPOSE_EMPTY: { retryable: false, publicMessage: '没能把任务拆成可执行的子任务' },
  DECOMPOSE_TOO_MANY: { retryable: false, publicMessage: '拆出的子任务超过上限' },
  DECOMPOSE_NOT_ATOMIC: { retryable: false, publicMessage: '拆出的子任务还不够单一' },
  DECOMPOSE_INVALID: { retryable: false, publicMessage: '拆解结果结构不合法，已要求模型重出一遍' },
  PLAN_NOT_FOUND: { retryable: false, publicMessage: '找不到这个计划' },
  PLAN_STATE_INVALID: { retryable: false, publicMessage: '当前计划状态不允许这个操作' },
  PLAN_BUDGET_EXCEEDED: { retryable: false, publicMessage: '计划预算用完了，已暂停以免继续花钱' },
  PLAN_SUBTASK_EXCEEDED: { retryable: false, publicMessage: '计划子任务数量超过上限' },
  PLAN_NOT_READY: { retryable: false, publicMessage: '计划还没准备好执行（可能在等待你的确认）' },
  SUBTASK_FAILED: { retryable: false, publicMessage: '子任务没有完成' },
  SUBTASK_BLOCKED: { retryable: false, publicMessage: '子任务卡住了，需要你决定' },
  SUBTASK_WAITING: { retryable: false, publicMessage: '等待上游完成，不是自身失败' },
  SUBTASK_TIMEOUT: { retryable: false, publicMessage: '子任务超时' },
  SUBTASK_PARTIAL: { retryable: false, publicMessage: '子任务只交了一部分，按未完成处理' },
  VERIFY_FAILED: { retryable: false, publicMessage: '机器核验没通过' },
  JUDGE_FAILED: { retryable: false, publicMessage: '独立评审没通过' },
  EVIDENCE_MISSING: { retryable: false, publicMessage: '交卷没有带证据块' },
  EVIDENCE_INVALID: { retryable: false, publicMessage: '交卷的证据块格式不对或暗号不匹配' },
  STORE_IO: { retryable: true, publicMessage: '读写计划文件失败' },
  STORE_CORRUPT: { retryable: false, publicMessage: '计划文件内容损坏' },
  CONFIG_INVALID: { retryable: false, publicMessage: '插件配置不合法' },
  NOT_AUTHORIZED: { retryable: false, publicMessage: '当前会话无权执行这个操作' },
  UNEXPECTED: { retryable: false, publicMessage: '发生了未预期的错误' },
}

/* ── 二、归类素材：码集与关键词 ─────────────────────────────────────── */

/** 网络层错误码：可重试 */
const NETWORK_CODES: ReadonlySet<string> = new Set(['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE'])
/** 文件层错误码：归为存储读写失败；重试通常无意义 */
const FILE_CODES: ReadonlySet<string> = new Set(['ENOENT', 'EACCES', 'EPERM', 'EISDIR', 'ENOSPC', 'EMFILE'])
/** 文本里出现这些词，说明是"上下文太长"这类客户端可判定的拒绝 */
const CONTEXT_MARKERS = ['context', 'too long', 'maximum'] as const
/** 文本里出现这些词，说明是"某个请求参数不被支持" */
const PARAM_MARKERS = ['parameter', 'unsupported', 'not support'] as const
/** 网络抖动在文本里的常见说法 */
const NETWORK_MARKERS = ['econnreset', 'socket hang up', 'fetch failed'] as const
/** 取消原因在文本里的常见说法 */
const CANCEL_MARKERS = ['aborted by', 'cancelled by', 'canceled by'] as const

/* ── 三、取值小工具（全部对未知输入安全） ───────────────────────────── */

function includesAny(haystack: string, needles: readonly string[]): boolean {
  return needles.some((needle) => haystack.includes(needle))
}

/** 任何形态的异常都取出一段可读文本：字符串原样、Error 取 message、其余尽量 JSON */
function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}

/** 系统错误码（ECONNRESET、ENOENT 之类），没有就返回 null */
function systemCodeOf(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null
  const code = (error as Record<string, unknown>).code
  return typeof code === 'string' ? code : null
}

/** 错误对象上的 HTTP 状态码：只认 100-599 的数值，字段名 status 或 statusCode */
function httpStatusOf(error: unknown): number | null {
  if (!error || typeof error !== 'object') return null
  const record = error as Record<string, unknown>
  for (const key of ['status', 'statusCode']) {
    const raw = record[key]
    if (typeof raw === 'number' && raw >= 100 && raw < 600) return raw
  }
  return null
}

/** 429 的 Retry-After：优先响应头（秒），其次错误对象自带的 retryAfterMs */
function retryAfterMsOf(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined
  const record = error as Record<string, unknown>
  const headers = record.headers
  if (headers && typeof headers === 'object') {
    const header = (headers as Record<string, unknown>)['retry-after']
    const seconds = Number(Array.isArray(header) ? header[0] : header)
    if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000)
  }
  const raw = record.retryAfterMs
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined
}

/* ── 四、归类流水线：顺序即规则 ─────────────────────────────────────── */

/**
 * HTTP 状态这一层的归类：429/402/401/403/400（内容或参数）/5xx；
 * 其它状态（含 400 但文本对不上）返回 null，交给后续规则继续判断。
 */
function classifyStatus(status: number, message: string, lower: string, retryAfter: number | undefined): Failure | null {
  if (status === 429) {
    return retryAfter === undefined
      ? failure('MODEL_RATE_LIMITED', message, { retryable: true })
      : failure('MODEL_RATE_LIMITED', message, { retryable: true, retryAfterMs: retryAfter })
  }
  if (status === 402) return failure('MODEL_QUOTA_EXCEEDED', message, { retryable: false })
  if (status === 401 || status === 403) return failure('MODEL_UNAVAILABLE', message, { retryable: false })
  if (status === 400) {
    if (includesAny(lower, CONTEXT_MARKERS)) return failure('MODEL_CONTEXT_OVERFLOW', message, { retryable: false })
    if (includesAny(lower, PARAM_MARKERS)) return failure('MODEL_UNSUPPORTED_PARAM', message, { retryable: true })
    return null
  }
  if (status >= 500) return failure('MODEL_UNAVAILABLE', message, { retryable: true })
  return null
}

/**
 * 分类顺序（顺序本身就是规则，不可调换）：
 * 取消 → HTTP 状态 → 系统错误码 → 文本关键词 → 语法错误 → 兜底。
 */
export function classifyError(error: unknown): Failure {
  const message = messageOf(error)
  const lower = message.toLowerCase()

  // 1) 取消优先：用户主动停的，绝不能误判成超时去重试
  if (isAbortLike(error)) return failure('CANCELLED', message, { retryable: false })

  // 2) HTTP 状态：带 Retry-After 的限流要把"等多久"一起带出来
  const status = httpStatusOf(error)
  if (status !== null) {
    const byStatus = classifyStatus(status, message, lower, retryAfterMsOf(error))
    if (byStatus !== null) return byStatus
  }

  // 3) 系统错误码：网络类可重试，文件类归存储失败（重试无意义）
  const code = systemCodeOf(error)
  if (code !== null) {
    if (NETWORK_CODES.has(code)) return failure('NETWORK_ERROR', message, { retryable: true })
    if (FILE_CODES.has(code)) return failure('STORE_IO', message, { retryable: false })
  }

  // 4) 文本关键词：不同供应商把同一件事写在 message 里的说法不一
  if (lower.includes('timeout') || lower.includes('timed out')) {
    return failure('MODEL_TIMEOUT', message, { retryable: true })
  }
  if (includesAny(lower, NETWORK_MARKERS)) return failure('NETWORK_ERROR', message, { retryable: true })
  if (lower.includes('context') && (lower.includes('overflow') || lower.includes('length'))) {
    return failure('MODEL_CONTEXT_OVERFLOW', message, { retryable: false })
  }

  // 5) 语法错误：多半是模型吐了不合法 JSON，交给自动修复流程
  if (error instanceof SyntaxError) return failure('MODEL_BAD_OUTPUT', message, { retryable: true })

  // 6) 兜底
  return failure('UNEXPECTED', message)
}

/* ── 五、对外构造与判定 ─────────────────────────────────────────────── */

/** 构造一条失败：默认重试性来自总表，可被调用方显式覆盖 */
export function failure(
  code: FailureCode,
  message: string,
  extra: { retryable?: boolean; retryAfterMs?: number; detail?: unknown } = {},
): Failure {
  const spec = FAILURE_SPECS[code]
  return {
    code,
    message,
    publicMessage: spec.publicMessage,
    retryable: extra.retryable ?? spec.retryable,
    ...(extra.retryAfterMs !== undefined ? { retryAfterMs: extra.retryAfterMs } : {}),
    ...(extra.detail !== undefined ? { detail: extra.detail } : {}),
  }
}

export function isRetryable(value: Failure): boolean {
  return value.retryable
}

/** 取消判定：AbortSignal / AbortError / 宿主取消原因都算取消，绝不当成超时（9.0.0 的病根） */
export function isAbortLike(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const record = error as Record<string, unknown>
  if (record.name === 'AbortError' || record.code === 'ABORT_ERR' || record.code === 'CANCELLED') return true
  if (typeof record.message !== 'string') return false
  const message = record.message.toLowerCase()
  return CANCEL_MARKERS.some((marker) => message.includes(marker))
}

/** 界面上只显示这一句；日志里用 failure.message */
export function publicText(value: Failure): string {
  return value.publicMessage
}
