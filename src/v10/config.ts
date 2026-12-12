// 11.0.0 配置层：宽进严出。
//
// 规则：认不出的值一律回落到默认值，绝不因为一个笔误把整张计划跑偏；
// 所有阈值集中在这里，服务层与调度器不再各自写死数字。
//
// 与 9.1.0 的差别：
//   - maxConcurrency 支持 'auto'（按宿主容量自适应）；
//   - fanout 分三档：auto / off / aggressive；
//   - 新增 domainPack / language / judge 等开关；
//   - 质量目标只影响预算与评审策略，不改变任务难度档。

import type { FanoutConfig, ParallelAxis, Plan10 } from './types.js';
import { DEFAULT_FANOUT_CONFIG, boolOf, numOf, oneOf, textOf } from './types.js';

export type QualityMode = 'quality' | 'balanced' | 'economy';
export type FanoutMode = 'auto' | 'off' | 'aggressive';
export type LanguageMode = 'auto' | 'zh' | 'en';

/** 用户可传的原始配置：全部可选，缺省即默认 */
export interface WorkplanConfig10 {
  autoTrigger?: boolean;
  autoRun?: boolean;
  maxConcurrency?: number | 'auto';
  maxAttempts?: number;
  maxTokens?: number;
  reserveTokens?: number;
  qualityMode?: QualityMode;
  economyMode?: boolean;
  fanout?: FanoutMode;
  domainPack?: string;
  language?: LanguageMode;
  judge?: boolean;
  subtaskTimeoutMs?: number;
  plannerTimeoutMs?: number;
  /** 仅测试/自定义部署用：计划存储目录 */
  storeDir?: string;
}

/** 解析后的配置：所有字段都有确定值，调用方不需要再判空 */
export interface ResolvedConfig10 {
  autoTrigger: boolean;
  autoRun: boolean;
  maxConcurrency: number | 'auto';
  maxAttempts: number;
  maxTokens: number;
  reserveTokens: number;
  qualityMode: QualityMode;
  economyMode: boolean;
  fanout: FanoutMode;
  domainPack: string;
  language: LanguageMode;
  judge: boolean;
  subtaskTimeoutMs: number;
  plannerTimeoutMs: number;
  fanoutConfig: FanoutConfig;
}

export const DEFAULT_CONFIG: Readonly<ResolvedConfig10> = {
  autoTrigger: true,
  autoRun: true,
  maxConcurrency: 'auto',
  maxAttempts: 2,
  maxTokens: 120_000,
  reserveTokens: 18_000,
  qualityMode: 'balanced',
  economyMode: false,
  fanout: 'auto',
  domainPack: 'auto',
  language: 'auto',
  judge: true,
  subtaskTimeoutMs: 600_000,
  plannerTimeoutMs: 180_000,
  fanoutConfig: DEFAULT_FANOUT_CONFIG,
};

const QUALITY_MODES: readonly QualityMode[] = ['quality', 'balanced', 'economy'];
const FANOUT_MODES: readonly FanoutMode[] = ['auto', 'off', 'aggressive'];
const LANGUAGE_MODES: readonly LanguageMode[] = ['auto', 'zh', 'en'];

function qualityOf(value: unknown): QualityMode {
  return oneOf(textOf(value).toLowerCase(), QUALITY_MODES, 'balanced');
}

function fanoutOf(value: unknown): FanoutMode {
  return oneOf(textOf(value).toLowerCase(), FANOUT_MODES, 'auto');
}

function languageOf(value: unknown): LanguageMode {
  return oneOf(textOf(value).toLowerCase(), LANGUAGE_MODES, 'auto');
}

/** 并发：'auto' 交给宿主容量；数字限制 1..8；其它回 auto */
function concurrencyOf(value: unknown): number | 'auto' {
  if (textOf(value).toLowerCase() === 'auto') return 'auto';
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'auto';
  const parsed = Math.floor(value);
  return parsed >= 1 ? Math.min(8, parsed) : 'auto';
}

/** 扇出阈值：off 永不拆（minSpeedup=∞），aggressive 更愿意拆 */
export function fanoutConfigOf(mode: FanoutMode): FanoutConfig {
  if (mode === 'off') {
    return { ...DEFAULT_FANOUT_CONFIG, minSpeedup: Number.POSITIVE_INFINITY };
  }
  if (mode === 'aggressive') {
    return { ...DEFAULT_FANOUT_CONFIG, minSpeedup: 1.15, minFailureGain: 0.2, maxOverheadRatio: 0.5 };
  }
  return { ...DEFAULT_FANOUT_CONFIG };
}

/** 把任意输入归一成完整配置；不抛错，不因为坏值改变默认行为 */
export function resolveConfig(raw: WorkplanConfig10 | undefined): ResolvedConfig10 {
  const config: WorkplanConfig10 = raw ?? {};
  const maxTokens = numOf(config.maxTokens, DEFAULT_CONFIG.maxTokens, 2_000, 10_000_000);
  // 预留不能超过总预算，否则计划一开局就“没钱可用”
  const reserve = Math.min(
    numOf(config.reserveTokens, DEFAULT_CONFIG.reserveTokens, 0, maxTokens),
    maxTokens,
  );
  const fanout = fanoutOf(config.fanout);
  return {
    autoTrigger: boolOf(config.autoTrigger, DEFAULT_CONFIG.autoTrigger),
    autoRun: boolOf(config.autoRun, DEFAULT_CONFIG.autoRun),
    maxConcurrency: concurrencyOf(config.maxConcurrency),
    maxAttempts: numOf(config.maxAttempts, DEFAULT_CONFIG.maxAttempts, 1, 5),
    maxTokens,
    reserveTokens: reserve,
    qualityMode: qualityOf(config.qualityMode),
    economyMode: boolOf(config.economyMode, DEFAULT_CONFIG.economyMode),
    fanout,
    domainPack: textOf(config.domainPack) || DEFAULT_CONFIG.domainPack,
    language: languageOf(config.language),
    judge: boolOf(config.judge, DEFAULT_CONFIG.judge),
    subtaskTimeoutMs: numOf(config.subtaskTimeoutMs, DEFAULT_CONFIG.subtaskTimeoutMs, 30_000, 1_800_000),
    plannerTimeoutMs: numOf(config.plannerTimeoutMs, DEFAULT_CONFIG.plannerTimeoutMs, 5_000, 300_000),
    fanoutConfig: fanoutConfigOf(fanout),
  };
}

/** 质量目标 → 评审与返修策略；只调策略，不替用户升/降任务档位 */
export function qualityPolicy(mode: QualityMode): {
  judgeRequired: boolean;
  fanoutCoverageGain: number;
  maxAttempts: number;
  reserveRatio: number;
} {
  switch (mode) {
    case 'quality':
      return { judgeRequired: true, fanoutCoverageGain: 0.2, maxAttempts: 3, reserveRatio: 0.2 };
    case 'economy':
      return { judgeRequired: false, fanoutCoverageGain: 0.02, maxAttempts: 1, reserveRatio: 0.1 };
    default:
      return { judgeRequired: true, fanoutCoverageGain: 0.1, maxAttempts: 2, reserveRatio: 0.15 };
  }
}

/** 把配置快照写进计划：执行期只读计划里的值，保证计划可回放 */
export function configSnapshotForPlan(plan: Plan10, config: ResolvedConfig10): void {
  plan.qualityMode = config.qualityMode;
  plan.economyMode = config.economyMode;
  plan.effortMode = 'adaptive';
}

/** 猜任务语言：只影响提示词选择，不影响 JSON 键 */
export function guessLanguage(text: string, mode: LanguageMode): 'zh' | 'en' {
  if (mode === 'zh' || mode === 'en') return mode;
  const source = String(text ?? '');
  const cjk = (source.match(/[\u4e00-\u9fff]/g) ?? []).length;
  // 中文字符占比达到阈值才判中文；短句里出现两个汉字就够
  return cjk >= Math.max(2, source.length / 20) ? 'zh' : 'en';
}

/** 并行轴的默认展开策略：none 永不拆；economy 更保守 */
export function defaultExpandPolicy(
  axis: ParallelAxis,
  quality: QualityMode,
): 'never' | 'auto' | 'always' {
  if (axis === 'none') return 'never';
  return quality === 'economy' ? 'never' : 'auto';
}

/** 只读/可写归一：配置里没有单独的只读开关，由任务书决定；这里是枚举兜底 */
export function oneOfText<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return oneOf(value, allowed, fallback);
}
