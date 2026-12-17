export type WorkplanErrorCode =
  | 'AUTH_FAILED'
  | 'RATE_LIMITED'
  | 'BUDGET_EXCEEDED'
  | 'UNIT_VALIDATION_FAILED'
  | 'SESSION_OFFLINE'
  | 'MODEL_UNAVAILABLE'
  | 'NETWORK_TRANSIENT'
  | 'MODE_DEFERRED'
  | 'INVALID_STATE';

export class WorkplanError extends Error {
  readonly code: WorkplanErrorCode;
  readonly plainMessage: string;

  constructor(code: WorkplanErrorCode, message: string, plainMessage?: string) {
    super(message);
    this.name = 'WorkplanError';
    this.code = code;
    this.plainMessage = plainMessage ?? defaultPlainMessage(code);
  }
}

export function defaultPlainMessage(code: WorkplanErrorCode): string {
  switch (code) {
    case 'AUTH_FAILED':
      return '当前使用的模型账号或密钥没有生效，换一个可用模型后再发一次消息就会自动从头规划。';
    case 'RATE_LIMITED':
      return '对方线路有点忙，已自动放慢一点，等几秒接着干，已完成的内容不会丢。';
    case 'BUDGET_EXCEEDED':
      return '已达到 token 工作额度，先暂停等你确认，绝不会偷偷多用额度。';
    case 'UNIT_VALIDATION_FAILED':
      return '这一步的成品还没达到约定要求，系统会自动指出缺口并原地补齐。';
    case 'SESSION_OFFLINE':
      return '这个计划所在的对话窗口已经关闭，可以直接归档收走，或回到原对话窗口继续。';
    case 'MODEL_UNAVAILABLE':
      return '指定的模型暂时不可用，已切换或回退到你当前的主模型。';
    case 'NETWORK_TRANSIENT':
      return '网络连接临时抖动了一下，稍等几秒会接着完成，不需要从头重来。';
    case 'MODE_DEFERRED':
      return '现在是 DSH 计划模式或目标状态发生了变化；先把计划或目标的事情处理清楚，再继续这份工作计划。';
    case 'INVALID_STATE':
      return '当前状态不允许这样操作，刷新面板后按推荐按钮继续即可。';
  }
}

export function classifyErrorCode(error: unknown): WorkplanErrorCode {
  if (error instanceof WorkplanError) return error.code;
  const raw = error instanceof Error ? `${error.name} ${error.message}` : String(error ?? '');
  const lower = raw.toLowerCase();
  if (/\b401\b|\b403\b|unauthorized|invalid api key|authentication|forbidden|密钥|未授权/.test(lower)) {
    return 'AUTH_FAILED';
  }
  if (/\b429\b|rate[_\s-]?limit|too many requests|upstream_provider_shared_pool|temporarily rate-limited|throttle|并发|限流|queued/.test(lower)) {
    return 'RATE_LIMITED';
  }
  if (
    /\b50[0234]\b|timeout|timed out|econnreset|etimedout|enotfound|fetch failed|socket hang up|socket disconnected|tls connection|\btransport\b|network/.test(
      lower,
    )
  ) {
    return 'NETWORK_TRANSIENT';
  }
  if (/\bquota\b/.test(lower)) {
    return 'RATE_LIMITED';
  }
  if (/model.*not.*found|unknown model|not in catalog|model unavailable/.test(lower)) {
    return 'MODEL_UNAVAILABLE';
  }
  if (/budget|上限|额度/.test(lower)) {
    return 'BUDGET_EXCEEDED';
  }
  return 'INVALID_STATE';
}

export function isTransientErrorCode(code: WorkplanErrorCode): boolean {
  return code === 'RATE_LIMITED' || code === 'NETWORK_TRANSIENT';
}

export function isPaymentOrQuotaError(error: unknown): boolean {
  const raw = error instanceof Error ? `${error.name} ${error.message}` : String(error ?? '');
  const lower = raw.toLowerCase();
  return /\b402\b|insufficient balance|余额不足|payment required/.test(lower);
}

export function isAuthOrSetupErrorCode(code: WorkplanErrorCode): boolean {
  return code === 'AUTH_FAILED' || code === 'MODEL_UNAVAILABLE';
}

/** 将任何底层异常转成小白完全能看懂的大白话，绝不暴露 429/AIMD/Schema/DAG 等黑话。 */
export function toPlainChineseError(error: unknown): string {
  if (error instanceof WorkplanError) return error.plainMessage;
  const code = classifyErrorCode(error);
  if (code !== 'INVALID_STATE') return defaultPlainMessage(code);
  const raw = error instanceof Error ? error.message : String(error ?? '');
  const clean = raw
    .replace(/\bHTTP\s*\d{3}\b/gi, '')
    .replace(/\b429\b/g, '线路繁忙')
    .replace(/\bKV\s*Cache\b/gi, '上下文记忆')
    .replace(/\bSchema\b/gi, '格式约定')
    .replace(/\bDAG\b/gi, '步骤顺序')
    .replace(/\bAIMD\b/gi, '自动控速')
    .trim();
  return clean.length > 0 && clean.length <= 120
    ? clean
    : '执行过程遇到一个小卡点，已完成的结果已保存，点「重试没通过的步骤」即可接着干。';
}
