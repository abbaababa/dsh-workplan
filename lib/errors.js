const DETAIL_LIMIT = 800

const FAILOVER_ELIGIBLE_KINDS = new Set([
  'rate-limit',
  'unavailable',
  'region',
  'endpoint',
  'tools',
  'daily-quota',
  'auth',
  'empty-response',
])

const NON_COOLDOWN_KINDS = new Set([
  'cancelled',
  'max-tokens',
  'budget',
  'stall',
  'step-limit',
  'timeout',
  'no-free-model',
  'context',
  'invalid-request',
  'unknown',
])

const COOLDOWN_MS_BY_KIND = Object.freeze({
  'daily-quota': 86_400_000,
  region: 86_400_000,
  tools: 86_400_000,
  payment: 3_600_000,
  auth: 3_600_000,
  endpoint: 3_600_000,
  structured: 3_600_000,
  reasoning: 3_600_000,
  unavailable: 60_000,
  'empty-response': 60_000,
})

const PRESERVED_PUBLIC_MESSAGE_KINDS = new Set([
  'budget',
  'stall',
  'step-limit',
  'timeout',
])

const PUBLIC_MESSAGES = Object.freeze({
  'max-tokens': '模型单次输出达到长度上限，内容未能完整生成。',
  budget: '已达到本任务的请求次数或 Token 硬上限，未发送额外请求。',
  stall: '子助手连续多步重复报错且无实质进展，已自动止损停机。',
  'step-limit': '已达到单子任务安全步数上限，未继续发送请求。',
  timeout: '模型响应或诊断等待超时，已主动中止。',
  'no-free-model': '当前没有健康且符合任务能力要求的已配置免费模型，未发送请求。',
  cancelled: '任务或请求已取消。',
  'daily-quota': '当前免费模型今日调用额度已用完，未继续重复请求。',
  payment: '当前模型账户余额或额度不足，未切换到付费计费。',
  'rate-limit': '模型触发了限流保护，请稍作冷却后重试或切换其他可用模型。',
  region: '该模型在当前网络地区不可用，可改用其他已配置的免费模型。',
  auth: '当前模型服务未授权或密钥无效，请检查 DSH 模型密钥配置。',
  endpoint: '该模型当前没有可用的服务节点。',
  context: '输入内容超出模型上下文容量上限，请精简任务描述或历史对话。',
  tools: '该模型或节点不支持工具调用，无法执行当前任务。',
  structured: '该模型或节点不支持所需的结构化输出格式。',
  reasoning: '该模型不支持当前请求的思考推理档位。',
  'invalid-request': '模型拒绝了本次请求参数格式，已停止重复发送相同请求。',
  unavailable: '模型上游服务暂时不可用或网络连接中断。',
  'empty-response': '模型已完成响应，但没有返回可见正文内容。',
  unknown: '任务未能完成，请查看本地诊断记录了解具体原因；已抢救的部分成果可在任务进度面板查看。',
})

function asText(value) {
  if (typeof value === 'string') return value
  if (value === null || value === undefined) return ''
  return String(value)
}

export function failureMessage(error) {
  if (!error) return ''
  if (typeof error === 'string') return error.slice(0, DETAIL_LIMIT)

  const candidates = [
    error.message,
    error.code,
    error.diagnostic,
    error.publicMessage,
    error.failure?.message,
    error.failure?.code,
    error.cause?.message,
    error.cause?.code,
  ]

  const metadata = error.metadata ?? error.failure?.metadata
  if (metadata !== undefined && metadata !== null) {
    try {
      candidates.push(JSON.stringify(metadata))
    } catch {
      // Optional provider metadata may contain non-serializable values.
    }
  }

  const uniqueParts = [...new Set(candidates.map((item) => asText(item).trim()).filter(Boolean))]
  return uniqueParts.join(' | ').slice(0, DETAIL_LIMIT)
}

export function failureStatus(error) {
  const raw = Number(
    error?.status
      ?? error?.statusCode
      ?? error?.failure?.status
      ?? error?.failure?.statusCode
      ?? error?.cause?.status,
  )
  return Number.isInteger(raw) && raw >= 100 && raw <= 599 ? raw : 0
}

export function classifyFailure(error) {
  const status = failureStatus(error)
  const text = failureMessage(error)
  const lower = text.toLowerCase()
  const code = asText(error?.code ?? error?.failure?.code ?? error?.cause?.code).trim().toLowerCase()
  const stop = asText(error?.stopReason ?? error?.reason?.kind ?? error?.kind).trim().toLowerCase()

  if (
    stop === 'max-tokens'
    || stop === 'length'
    || code === 'max-tokens'
    || code === 'length'
    || /output (?:token )?(?:limit|cap)|maximum output tokens/i.test(text)
  ) {
    return 'max-tokens'
  }

  if (
    code === 'workplan_budget_exceeded'
    || lower.includes('workplan_budget_exceeded')
    || /工作计划.*(?:预算|上限)|独立复盘的预留 token|执行阶段 token 份额不足/i.test(text)
    // 7.3.2 新增文案：未绑定账本、交付机会已用尽/已补发一次，都属于预算类失败。
    || /没有绑定工作计划账本|最终答复机会已用(?:完|尽)|交付机会已用尽|已补发一次/i.test(text)
  ) {
    return 'budget'
  }

  if (
    code === 'workplan_child_stall'
    || lower.includes('workplan_child_stall')
    || /连续.*重复报错|无进展.*止损/i.test(text)
  ) {
    return 'stall'
  }

  if (
    code === 'workplan_child_step_limit'
    || lower.includes('workplan_child_step_limit')
    || /单(?:个)?子任务.*步.*上限/i.test(text)
  ) {
    return 'step-limit'
  }

  if (
    code === 'probe_timeout'
    || code === 'workplan_timeout'
    || /\b(?:probe_timeout|workplan_timeout)\b/i.test(text)
  ) {
    return 'timeout'
  }

  if (code === 'no_free_model' || lower.includes('no_free_model')) {
    return 'no-free-model'
  }

  if (
    error?.name === 'AbortError'
    || stop === 'aborted'
    || code === 'workplan_cancelled'
    || code === 'workplan_disposed'
    || code.includes('abort')
    || /\b(?:workplan_cancelled|workplan_disposed|aborted|subtask cancelled|request cancelled)\b/i.test(text)
  ) {
    return 'cancelled'
  }

  if (/free-models-per-day|daily (?:free )?(?:limit|quota)|per[- ]day.*quota/i.test(text)) {
    return 'daily-quota'
  }

  if (status === 402 || /insufficient (?:credits|balance)|credit balance|payment required|quota_exceeded/i.test(text)) {
    return 'payment'
  }

  if (
    status === 429
    || code.includes('rate_limit')
    || /rate[- ]?limit|too many requests|tpm_rate_limit|rpm_rate_limit/i.test(text)
  ) {
    return 'rate-limit'
  }

  if (
    (status === 403 && /region|regional|country|territory|not available in your/i.test(text))
    || /not available in your (?:region|country)/i.test(text)
  ) {
    return 'region'
  }

  if (status === 401 || status === 403 || /invalid (?:api )?key|unauthorized|forbidden|authentication failed/i.test(text)) {
    return 'auth'
  }

  if (status === 404 || /no endpoints found|model.*not found|no available provider/i.test(text)) {
    return 'endpoint'
  }

  if (/context_window_exceeded|context (?:length|window).*exceed|maximum context|prompt is too long|too many input tokens/i.test(text)) {
    return 'context'
  }

  if (/tool(?:s| calling|_choice)?.*(?:not support|unsupported)|requires a non-empty ['"]?tools|only respond with a tool choice/i.test(text)) {
    return 'tools'
  }

  if (/structured_outputs|response_format|json[_ ]schema.*(?:not support|unsupported)/i.test(text)) {
    return 'structured'
  }

  if (/reasoning(?:_effort| effort)?.*(?:not support|unsupported|invalid)/i.test(text)) {
    return 'reasoning'
  }

  if (status === 400 || status === 413 || status === 422) {
    return 'invalid-request'
  }

  if (
    status >= 500
    || /temporarily unavailable|service unavailable|bad gateway|gateway timeout|upstream.*(?:timeout|unavailable|error)|network|fetch failed|econnreset|econnrefused|etimedout|socket hang up/i.test(text)
  ) {
    return 'unavailable'
  }

  if (/empty response|empty content|no visible text|empty child output|没有返回可见(?:正文|结果)/i.test(text)) {
    return 'empty-response'
  }

  return 'unknown'
}

export function isFailoverEligible(kind) {
  const normalized = typeof kind === 'string' ? kind.trim().toLowerCase() : classifyFailure(kind)
  return FAILOVER_ELIGIBLE_KINDS.has(normalized)
}

export function retryDecision(error, attempt = 0) {
  const kind = classifyFailure(error)
  const canRetry = (kind === 'rate-limit' || kind === 'unavailable') && attempt < 1
  if (!canRetry) {
    return { retry: false, kind, delayMs: 0 }
  }
  const hintedMs = Number(error?.providerRetryAfterMs ?? error?.failure?.providerRetryAfterMs)
  const delayMs = Number.isFinite(hintedMs) && hintedMs > 0
    ? Math.max(5_000, Math.min(60_000, Math.floor(hintedMs)))
    : 10_000
  return { retry: true, kind, delayMs }
}

export function cooldownForFailure(error, now = Date.now()) {
  const kind = classifyFailure(error)
  if (NON_COOLDOWN_KINDS.has(kind)) {
    return { kind, until: 0 }
  }

  if (kind === 'rate-limit') {
    const retryAfter = Number(error?.providerRetryAfterMs ?? error?.failure?.providerRetryAfterMs)
    const duration = Number.isFinite(retryAfter) && retryAfter > 0
      ? Math.max(30_000, Math.floor(retryAfter))
      : 60_000
    return { kind, until: now + duration }
  }

  const duration = COOLDOWN_MS_BY_KIND[kind] ?? 0
  return { kind, until: duration > 0 ? now + duration : 0 }
}

export function publicFailure(error) {
  const kind = classifyFailure(error)
  const detail = failureMessage(error)

  let message = PUBLIC_MESSAGES[kind] ?? PUBLIC_MESSAGES.unknown
  if (PRESERVED_PUBLIC_MESSAGE_KINDS.has(kind)) {
    const explicitPublic = typeof error?.publicMessage === 'string' ? error.publicMessage.trim() : ''
    if (explicitPublic) {
      message = String(error.publicMessage)
    } else if (kind === 'budget' && typeof error?.message === 'string' && /工作计划|预留 Token|Token 份额/.test(error.message)) {
      message = error.message.split('\n')[0].trim()
    }
  }

  return { kind, message, detail }
}
