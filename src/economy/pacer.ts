import { classifyErrorCode, isTransientErrorCode } from '../core/errors.js';

export interface PacerOptions {
  readonly freeTierMode?: boolean;
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
}

export interface PacerSnapshot {
  readonly currentLimit: number;
  readonly maxConcurrency: number;
  readonly cooldownUntil: number;
  readonly throttledCount: number;
  readonly plainNote?: string;
}

/**
 * 并发节拍器：与 DSH 0.3.0-rc.1 内置 `dsh-llm-retry` 协同工作。
 * 插件层不叠加重试风暴；遇到 `:free` 等免费共享池时默认单车道稳行，
 * 发现拥堵时温和冷却并在原地续跑，保留所有已完成文件与上下文。
 */
export class ConcurrencyPacer {
  private readonly maxConcurrency: number;
  private readonly freeTierMode: boolean;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private currentLimit: number;
  private cleanStreak = 0;
  private throttledCount = 0;
  private cooldownUntil = 0;
  private lastPlainNote: string | undefined;

  constructor(maxConcurrency = 3, conservativeStart = true, options: PacerOptions = {}) {
    this.maxConcurrency = Math.max(1, Math.min(6, Math.floor(maxConcurrency)));
    this.freeTierMode = Boolean(options.freeTierMode);
    this.baseBackoffMs =
      typeof options.baseBackoffMs === 'number' && Number.isFinite(options.baseBackoffMs) && options.baseBackoffMs >= 0
        ? Math.floor(options.baseBackoffMs)
        : this.freeTierMode
          ? 10_000
          : 2_000;
    this.maxBackoffMs =
      typeof options.maxBackoffMs === 'number' && Number.isFinite(options.maxBackoffMs) && options.maxBackoffMs >= this.baseBackoffMs
        ? Math.floor(options.maxBackoffMs)
        : this.freeTierMode
          ? 30_000
          : 12_000;
    this.currentLimit = this.freeTierMode
      ? 1
      : conservativeStart
        ? Math.min(2, this.maxConcurrency)
        : this.maxConcurrency;
  }

  getLimit(): number {
    return this.currentLimit;
  }

  cooldownRemainingMs(now = Date.now()): number {
    return Math.max(0, this.cooldownUntil - now);
  }

  async waitForWindow(signal?: AbortSignal): Promise<void> {
    const ms = this.cooldownRemainingMs();
    if (ms <= 0) return;
    await new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason ?? new Error('aborted'));
        return;
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = (): void => {
        clearTimeout(timer);
        reject(signal?.reason ?? new Error('aborted'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  onUnitSuccess(): void {
    this.cleanStreak += 1;
    if (this.cleanStreak >= 2 && this.currentLimit < this.maxConcurrency) {
      this.currentLimit += 1;
      this.cleanStreak = 0;
    }
    if (this.cleanStreak >= 2) {
      this.lastPlainNote = undefined;
    }
  }

  /**
   * 仅对可恢复的忙/限流/网络抖动信号放慢节奏。
   * 返回是否建议原地等待后继续该单元（true）或直接向上报错（false，如 401 鉴权失败）。
   */
  onUnitFailure(error: unknown, now = Date.now()): {
    readonly transient: boolean;
    readonly plainNote?: string;
  } {
    const code = classifyErrorCode(error);
    if (!isTransientErrorCode(code)) {
      return { transient: false };
    }
    this.cleanStreak = 0;
    this.throttledCount += 1;
    this.currentLimit = Math.max(1, Math.floor(this.currentLimit / 2) || 1);
    const backoffMs = Math.min(
      this.maxBackoffMs,
      Math.round(this.baseBackoffMs * Math.pow(1.6, Math.min(3, this.throttledCount - 1))),
    );
    const waitSeconds = Math.max(1, Math.round(backoffMs / 1000));
    this.cooldownUntil = Math.max(this.cooldownUntil, now + backoffMs);
    this.lastPlainNote =
      code === 'RATE_LIMITED'
        ? `免费/共享通道暂时排队，已降为最多 ${this.currentLimit} 步并休息约 ${waitSeconds} 秒，已查到的资料和对话记忆全部保留。`
        : `网络刚才抖动了一下，已自动缓 ${waitSeconds} 秒原地继续，已查到的资料和记忆不会丢。`;
    return {
      transient: true,
      plainNote: this.lastPlainNote,
    };
  }

  snapshot(): PacerSnapshot {
    return {
      currentLimit: this.currentLimit,
      maxConcurrency: this.maxConcurrency,
      cooldownUntil: this.cooldownUntil,
      throttledCount: this.throttledCount,
      ...(this.lastPlainNote !== undefined ? { plainNote: this.lastPlainNote } : {}),
    };
  }
}
