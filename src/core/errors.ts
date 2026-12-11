// 失败分类（兼容层源码重写：对外契约与原 9.1 完全一致，内部改为"码表 + 有序匹配规则"）。
//
// 一条失败记录要同时回答四件事：
//   1) 是哪一类（FailureCode，封闭枚举）；
//   2) 能不能自动重试（retryable）；
//   3) 日志里写什么（message，可含原始英文，只给开发看）；
//   4) 给用户看什么（publicMessage，只允许中文人话）。
//
// 设计要点：
//   - "默认可重试"与"用户话术"分成两张表：重试性用集合表达，话术用完整映射表达，
//     构造失败时两者各取所需；任何新增码只要漏了话术，TypeScript 会直接报错。
//   - 归类是一条固定流水线：取消 → HTTP 状态 → 系统错误码 → 文本关键词 → 语法错误 → 兜底。
//     顺序就是规则：同一段文本可能同时像超时又像网络抖动、既带状态码又带系统码，
//     先命中的规则决定用户看到什么、要不要重试，因此顺序不能调换。

/* ───────────── 一、失败码、失败记录与固定话术 ───────────── */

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

/** 一条失败记录：字段只增不减，旧代码只用前五项也完全合法 */
export interface Failure {
  code: FailureCode
  message: string
  publicMessage: string
  retryable: boolean
  retryAfterMs?: number
  detail?: unknown
}

/**
 * 默认可自动重试的失败码。
 * 白名单里的都是"等一会儿或换个参数就有机会成功"的临时故障：
 * 限流、超时、服务暂不可用、输出格式不合规（已自动修复）、额度空响应、网络抖动、判断抖动、存储重试。
 */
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

/**
 * 每个失败码给用户看的中文一句话。
 * 要求：说清"发生了什么 + 后果 + 下一步"，不出现英文、不出现栈信息。
 * 用完整映射而不是可选映射：少写一个码就编译不过。
 */
const PUBLIC_MESSAGES: Readonly<Record<FailureCode, string>> = {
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

/* ───────────── 二、归类用的关键词表 ───────────── */

/** 网络层系统错误码：可重试 */
const NETWORK_ERRNOS: ReadonlySet<string> = new Set(['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE'])
/** 文件层系统错误码：归为存储读写失败，重试通常无意义 */
const FILE_ERRNOS: ReadonlySet<string> = new Set(['ENOENT', 'EACCES', 'EPERM', 'EISDIR', 'ENOSPC', 'EMFILE'])

/** 400 文本里出现这些词，说明是"上下文太长"这类客户端可判定的拒绝 */
const CONTEXT_HINTS: readonly string[] = ['context', 'too long', 'maximum']
/** 400 文本里出现这些词，说明是"某个请求参数不被支持" */
const PARAM_HINTS: readonly string[] = ['parameter', 'unsupported', 'not support']
/** 网络抖动在文本里的常见写法 */
const NETWORK_HINTS: readonly string[] = ['econnreset', 'socket hang up', 'fetch failed']
/** 取消原因在文本里的常见写法（不含 aborted 单词本身，避免把超时当取消） */
const ABORT_HINTS: readonly string[] = ['aborted by', 'cancelled by', 'canceled by']

/* ───────────── 三、对未知输入安全的读取小工具 ───────────── */

/** 从任意异常里取出一段可读文本：字符串原样、Error 取 message、其余尽量 JSON */
function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}

/** 取对象上的字符串字段；不是对象或不是字符串时返回 null */
function stringFieldOf(error: unknown, key: string): string | null {
  if (!error || typeof error !== 'object') return null
  const value = (error as Record<string, unknown>)[key]
  return typeof value === 'string' ? value : null
}

/** 系统错误码（ECONNRESET、ENOENT 之类） */
function systemCodeOf(error: unknown): string | null {
  return stringFieldOf(error, 'code')
}

/** HTTP 状态码：只认 100-599 的数值，字段名 status 或 statusCode */
function httpStatusOf(error: unknown): number | null {
  if (!error || typeof error !== 'object') return null
  const record = error as Record<string, unknown>
  for (const key of ['status', 'statusCode']) {
    const value = record[key]
    if (typeof value === 'number' && value >= 100 && value < 600) return value
  }
  return null
}

/** 429 的 Retry-After：优先响应头（秒），其次错误对象自带的 retryAfterMs */
function retryAfterMsOf(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined
  const record = error as Record<string, unknown>
  const headers = record.headers
  if (headers && typeof headers === 'object') {
    const raw = (headers as Record<string, unknown>)['retry-after']
    const seconds = Number(Array.isArray(raw) ? raw[0] : raw)
    if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000)
  }
  const local = record.retryAfterMs
  return typeof local === 'number' && Number.isFinite(local) ? local : undefined
}

/** 文本里是否出现列表中的任一词 */
function containsAny(text: string, hints: readonly string[]): boolean {
  return hints.some((hint) => text.includes(hint))
}

/* ───────────── 四、HTTP 状态这一层的归因 ───────────── */

/**
 * 按 HTTP 状态归类：
 *   429 限流（可带等待时长）、402 额度耗尽、401/403 不可用、
 *   400 再按文本细分上下文超长 / 参数不支持、5xx 暂时不可用。
 * 其它状态（含"文本对不上"的 400）返回 null，交给后续规则继续判断。
 */
function classifyByStatus(status: number, message: string, lower: string, retryAfterMs: number | undefined): Failure | null {
  switch (status) {
    case 429:
      return retryAfterMs === undefined
        ? failure('MODEL_RATE_LIMITED', message, { retryable: true })
        : failure('MODEL_RATE_LIMITED', message, { retryable: true, retryAfterMs })
    case 402:
      return failure('MODEL_QUOTA_EXCEEDED', message, { retryable: false })
    case 401:
    case 403:
      return failure('MODEL_UNAVAILABLE', message, { retryable: false })
    case 400:
      if (containsAny(lower, CONTEXT_HINTS)) return failure('MODEL_CONTEXT_OVERFLOW', message, { retryable: false })
      if (containsAny(lower, PARAM_HINTS)) return failure('MODEL_UNSUPPORTED_PARAM', message, { retryable: true })
      return null
    default:
      break
  }
  if (status >= 500) return failure('MODEL_UNAVAILABLE', message, { retryable: true })
  return null
}

/* ───────────── 五、对外：归类、构造、判定 ───────────── */

/**
 * 把任意异常归类成一条 Failure。顺序固定，先命中先返回：
 *   1) 取消优先——用户主动停的，绝不能被误判成超时去重试；
 *   2) HTTP 状态——带 Retry-After 的限流要把"等多久"一起带出来；
 *   3) 系统错误码——网络类可重试，文件类归存储失败；
 *   4) 文本关键词——不同供应商把同一件事写在 message 里的说法不一；
 *   5) 语法错误——多半是模型吐了不合法 JSON，交给自动修复流程；
 *   6) 兜底。
 */
export function classifyError(error: unknown): Failure {
  const message = messageOf(error)
  const lower = message.toLowerCase()

  if (isAbortLike(error)) return failure('CANCELLED', message, { retryable: false })

  const status = httpStatusOf(error)
  if (status !== null) {
    const byStatus = classifyByStatus(status, message, lower, retryAfterMsOf(error))
    if (byStatus !== null) return byStatus
  }

  const errno = systemCodeOf(error)
  if (errno !== null) {
    if (NETWORK_ERRNOS.has(errno)) return failure('NETWORK_ERROR', message, { retryable: true })
    if (FILE_ERRNOS.has(errno)) return failure('STORE_IO', message, { retryable: false })
  }

  if (lower.includes('timeout') || lower.includes('timed out')) return failure('MODEL_TIMEOUT', message, { retryable: true })
  if (containsAny(lower, NETWORK_HINTS)) return failure('NETWORK_ERROR', message, { retryable: true })
  if (lower.includes('context') && (lower.includes('overflow') || lower.includes('length'))) {
    return failure('MODEL_CONTEXT_OVERFLOW', message, { retryable: false })
  }

  if (error instanceof SyntaxError) return failure('MODEL_BAD_OUTPUT', message, { retryable: true })

  return failure('UNEXPECTED', message)
}

/**
 * 构造一条失败记录：默认能不能重试来自白名单，调用方可显式覆盖；
 * 可选的 retryAfterMs / detail 只在真的有值时写入，保持 JSON 输出干净。
 */
export function failure(
  code: FailureCode,
  message: string,
  extra: { retryable?: boolean; retryAfterMs?: number; detail?: unknown } = {},
): Failure {
  const record: Failure = {
    code,
    message,
    publicMessage: PUBLIC_MESSAGES[code],
    retryable: extra.retryable ?? RETRYABLE_CODES.has(code),
  }
  if (extra.retryAfterMs !== undefined) record.retryAfterMs = extra.retryAfterMs
  if (extra.detail !== undefined) record.detail = extra.detail
  return record
}

export function isRetryable(value: Failure): boolean {
  return value.retryable
}

/**
 * 取消判定：AbortSignal / AbortError / 宿主取消原因都算取消。
 * 只看对象本身，不递归 cause：宿主封装层的 cause 形态不稳定，递归会把超时误判成取消。
 */
export function isAbortLike(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const record = error as Record<string, unknown>
  if (record.name === 'AbortError') return true
  if (record.code === 'ABORT_ERR' || record.code === 'CANCELLED') return true
  if (typeof record.message !== 'string') return false
  return containsAny(record.message.toLowerCase(), ABORT_HINTS)
}

/** 界面上只显示这一句；日志里用 failure.message */
export function publicText(value: Failure): string {
  return value.publicMessage
}
