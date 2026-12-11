// 10.0 扇出判定器：先算账，再决定"拆不拆"。
//
// 这段代码只做纯计算，不调用模型、不改计划，因此可以被单测和回放直接复用。
// 判定不是"能并行就并行"，而是同时看四笔账：
//   1) 容量账：宿主此刻能不能同时跑 N 条车道；
//   2) 预算账：拆开后多出来的固定开销会不会超过该包预算的允许比例；
//   3) 时间账：并行墙钟是否能换来足够的加速比；
//   4) 风险账：把长链路切成短链路后，失败重跑的概率是否明显下降。
// 只要时间账、风险账、覆盖账三者都不划算，就维持单车道。

import type { FanoutConfig, FanoutDecision } from './types.js';
import { DEFAULT_FANOUT_CONFIG } from './types.js';

export interface FanoutInput {
  /** 候选车道数 N */
  laneCount: number;
  /** 预估串行步数 L */
  serialSteps: number;
  /** 每步新增 token s */
  stepTokens: number;
  /** 每车道固定开销 B */
  fixedOverhead: number;
  /** 归并成本 M */
  mergeCost: number;
  /** 宿主可用并发 c */
  capacity: number;
  /** 单车道失败概率 p（0..0.99） */
  failureProb: number;
  /** 该包可用预算 */
  packageBudget: number;
  /** 覆盖收益（0..1）；可选，默认 0 */
  coverageGain?: number;
  /** 单步墙钟毫秒；可选 */
  stepMs?: number;
}

/** 一次判定的中间账目，便于理解公式，也方便在调试时逐项核对 */
interface Ledger {
  lanes: number;
  steps: number;
  serialTokens: number;
  parallelTokens: number;
  extraTokens: number;
  conservativeExtra: number;
  speedup: number;
  failureGain: number;
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function whole(value: number, min: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.floor(value));
}

/** 安全幂：底数在 (0,1]，指数再大也不会变成 Infinity；真溢出了就给一个足够大的哨兵值 */
function power(base: number, exponent: number): number {
  const value = Math.pow(base, exponent);
  return Number.isFinite(value) ? value : Number.MAX_SAFE_INTEGER;
}

/** 串行跑完整条链路时，因失败而需要重跑的期望次数：1/(1-p)^L - 1 */
function serialRetryExpectation(failureProb: number, steps: number): number {
  if (failureProb <= 0) return 0;
  const success = 1 - clamp(failureProb, 0, 0.99);
  return Math.max(0, 1 / power(success, steps) - 1);
}

/** 拆成 N 条短链路后，各车道失败重跑次数之和：N * (1/(1-p)^(L/N) - 1) */
function parallelRetryExpectation(failureProb: number, steps: number, lanes: number): number {
  if (failureProb <= 0) return 0;
  const success = 1 - clamp(failureProb, 0, 0.99);
  return lanes * Math.max(0, 1 / power(success, steps / lanes) - 1);
}

function roundedEstimated(ledger: Ledger, wallMs: { serial: number; parallel: number }): FanoutDecision['estimated'] {
  return {
    serialTokens: Math.round(ledger.serialTokens),
    parallelTokens: Math.round(ledger.parallelTokens),
    extraTokens: Math.round(ledger.extraTokens),
    serialWallMs: Math.round(wallMs.serial),
    parallelWallMs: Math.round(wallMs.parallel),
    speedup: Math.round(ledger.speedup * 100) / 100,
    failureGain: Math.round(ledger.failureGain * 1000) / 1000,
  };
}

function verdict(expand: boolean, laneCount: number, reason: string, estimated: FanoutDecision['estimated']): FanoutDecision {
  return { expand, laneCount, reason, estimated };
}

/** 把输入整理成一份不会出现 NaN/负数的账本 */
function accounting(input: FanoutInput, config: FanoutConfig): Ledger & { wall: { serial: number; parallel: number }; laneWallMs: number } {
  const capacity = whole(clamp(input.capacity, 1, 64), 1);
  const requested = whole(clamp(input.laneCount, 1, 64), 1);
  // 自定义配置可能只给了部分字段：maxLanes 不合法时退回请求值，避免出现 NaN 账目
  const maxLanes = Number.isFinite(config.maxLanes) ? whole(config.maxLanes, 1) : requested;
  const lanes = Math.min(requested, capacity, maxLanes);
  const steps = whole(input.serialSteps, 1);
  const stepTokens = Math.max(0, Number.isFinite(input.stepTokens) ? input.stepTokens : 0);
  const overhead = Math.max(0, Number.isFinite(input.fixedOverhead) ? input.fixedOverhead : 0);
  const merge = Math.max(0, Number.isFinite(input.mergeCost) ? input.mergeCost : 0);
  const stepMs = Math.max(1, Number.isFinite(input.stepMs) ? (input.stepMs as number) : config.stepMs);
  const failureProb = clamp(input.failureProb, 0, 0.99);

  // 串行总成本：每一步都要重新付固定开销，且上下文随步数线性增长
  const serialTokens = steps * overhead + (stepTokens * steps * (steps + 1)) / 2;
  // 并行总成本：每条车道各自付固定开销，最后再加归并
  const parallelTokens =
    steps * overhead +
    (stepTokens * steps * (steps / Math.max(1, lanes) + 1)) / 2 +
    lanes * overhead +
    merge;
  const extraTokens = Math.max(0, parallelTokens - serialTokens);
  // 保守额外开销：只数"多开一条车道"的固定成本与归并成本，用来守住预算上限
  const conservativeExtra = (lanes - 1) * overhead + merge;

  const serialWall = steps * stepMs;
  const parallelWall = Math.ceil(Math.max(1, lanes) / capacity) * (steps / Math.max(1, lanes)) * stepMs + stepMs;
  const speedup = serialWall / Math.max(1, parallelWall);

  const serialRetry = serialRetryExpectation(failureProb, steps);
  const parallelRetry = parallelRetryExpectation(failureProb, steps, Math.max(1, lanes));
  const laneCost = parallelTokens / Math.max(1, lanes);
  const serialRetryCost = serialRetry * serialTokens;
  const parallelRetryCost = parallelRetry * laneCost;
  const failureGain = serialRetryCost <= 0 ? 0 : clamp(1 - parallelRetryCost / serialRetryCost, 0, 1);

  return {
    lanes,
    steps,
    serialTokens,
    parallelTokens,
    extraTokens,
    conservativeExtra,
    speedup,
    failureGain,
    wall: { serial: serialWall, parallel: parallelWall },
    laneWallMs: stepMs,
  };
}

/**
 * 判定是否展开。
 * 顺序严格按契约：容量/车道数 → 预算 → 收益；任何一条不满足都返回"不拆"。
 */
export function decideFanout(input: FanoutInput, config: FanoutConfig = DEFAULT_FANOUT_CONFIG): FanoutDecision {
  const book = accounting(input, config);
  const requested = whole(clamp(input.laneCount, 1, 64), 1);
  const budget = Math.max(1, Number.isFinite(input.packageBudget) ? input.packageBudget : 1);
  const coverageGain = clamp(input.coverageGain ?? 0, 0, 1);
  const estimated = roundedEstimated(book, book.wall);

  if (requested < 2 || book.lanes < 2) {
    return verdict(false, 1, '候选车道不足 2 条，或宿主此刻没有至少 2 个并发槽', estimated);
  }
  if (book.conservativeExtra > budget * config.maxOverheadRatio) {
    const allowed = Math.max(0, Math.floor(budget * config.maxOverheadRatio));
    return verdict(
      false,
      1,
      `拆开至少多花 ${Math.round(book.conservativeExtra)} token，超过该包预算可承担的 ${allowed}`,
      estimated,
    );
  }

  const faster = book.speedup >= config.minSpeedup;
  const safer = book.failureGain >= config.minFailureGain;
  const wider = coverageGain >= config.minCoverageGain;
  if (!faster && !safer && !wider) {
    return verdict(
      false,
      1,
      `算账不划算：加速比 ${estimated.speedup}×、失败隔离收益 ${(book.failureGain * 100).toFixed(0)}%、覆盖收益 ${(coverageGain * 100).toFixed(0)}%`,
      estimated,
    );
  }

  const reasons: string[] = [];
  if (faster) reasons.push(`加速比 ${estimated.speedup}×`);
  if (safer) reasons.push(`失败隔离收益 ${(book.failureGain * 100).toFixed(0)}%`);
  if (wider) reasons.push(`覆盖收益 ${(coverageGain * 100).toFixed(0)}%`);
  return verdict(true, book.lanes, `值得拆：${book.lanes} 条车道，${reasons.join('、')}`, estimated);
}

/** 给测试/回放用的纯公式：不判定，只算账 */
export function fanoutMath(input: FanoutInput, config: FanoutConfig = DEFAULT_FANOUT_CONFIG): FanoutDecision['estimated'] {
  const book = accounting(input, config);
  return roundedEstimated(book, book.wall);
}
