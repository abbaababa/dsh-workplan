// 11.2.0 四象限自适应诊断返修路由器：
// 结合 DSH 0.3.0-rc.1 原生上下文压力（tokenMeter.contextPressure）、缺口指纹（检测思维定势）、
// 停止原因（max-tokens）与故障类别（429/网络波动），数学化决定最优返修路径：
//   - 象限 0（外部拥堵）：AIMD 降速退避，绝不升档、不扣质量次数；
//   - 能力申领（capability_grant）：安全补发最小白名单能力后直接继续，不罚升档；
//   - 象限 1（小遗漏 + 脑子清醒 <55% + 可延续）：热上下文原地补改（保留全部已读文件与 KV Cache）；
//   - 象限 2（记忆拥挤 ≥55% 或 重复缺口思维定势 或 不可延续）：干净重启 + 220 字“前人避坑备忘录” + 升档；
//   - 象限 3（输出截断 max-tokens）：升档并精简输出结构，避免再截断。

import { createHash } from 'node:crypto';
import type {
  CapabilityTag,
  Check,
  ContextPressureSnapshot,
  EffortLevel,
  FailureKind,
  RepairRoute,
  WorkNode,
} from './types.js';
import { escalate } from './effort.js';

/** 上下文占用率阈值：超过 55% 即认为原上下文已趋于拥挤，应换人蒸馏重启而非继续堆脏历史 */
export const SATURATION_THRESHOLD = 0.55;

/** 局部低熵缺口上限：缺口不超过 3 条且无思维定势时优先原地热补改 */
export const LOCAL_GAP_LIMIT = 3;

export interface RepairRouterInput {
  node: WorkNode;
  failureKind: FailureKind;
  stopReason?: string;
  gaps: readonly string[];
  previousGapFingerprints: readonly string[];
  passedChecks?: readonly Check[];
  pressure?: ContextPressureSnapshot;
  canContinue: boolean;
  currentEffort: EffortLevel;
  qualityAttempt: number;
  maxAttempts: number;
  capabilityRequest?: readonly CapabilityTag[];
}

export interface RepairDecision {
  route: RepairRoute;
  nextEffort: EffortLevel;
  gapFingerprint: string;
  reason: string;
  /** 热上下文原地补改时发送给同一子代理的极简差量提示 */
  hotPrompt?: string;
  /** 干净重启时交给新子代理的浓缩“前人避坑备忘录”（≤240字） */
  distilledMemo?: string;
  /** 本次批准补发的安全能力标签 */
  grantedCapabilities?: CapabilityTag[];
}

/** 归一化缺口列表生成短指纹，用于数学检测“同一坑踩两次”（思维定势/Fixation） */
export function gapFingerprint(gaps: readonly string[]): string {
  const normalized = gaps
    .map((item) =>
      String(item ?? '')
        .toLowerCase()
        .replace(/\d+/g, '#')
        .replace(/\s+/g, ' ')
        .trim(),
    )
    .filter(Boolean)
    .sort()
    .join('|');
  if (!normalized) return 'empty';
  return createHash('sha256').update(normalized).digest('hex').slice(0, 12);
}

/** 浓缩前人已通过项 + 避坑要点，严格控制在 ~240 字内，零脏历史重传 */
export function distillPitfallMemo(
  node: WorkNode,
  gaps: readonly string[],
  passedChecks: readonly Check[] = [],
): string {
  const passedIds = passedChecks
    .filter((item) => item.result === 'pass')
    .map((item) => item.id)
    .slice(0, 6);
  const pitfalls = gaps
    .slice(0, 3)
    .map((item) => item.replace(/\s+/g, ' ').trim().slice(0, 65))
    .join('；');
  const parts: string[] = [];
  if (passedIds.length > 0) parts.push(`已验证通过：${passedIds.join('/')}`);
  if (pitfalls) parts.push(`前人踩坑（务必避开）：${pitfalls}`);
  if (node.deliverable) parts.push(`目标产物：${node.deliverable}`);
  return parts.join('。').slice(0, 240);
}

/** 热上下文原地补改的极简差量指令（不重发整份任务书，最大化复用 KV Cache） */
export function buildHotRepairPrompt(
  node: WorkNode,
  gaps: readonly string[],
  nextAttempt: number,
): string {
  const gapLines = gaps.slice(0, 5).map((item, index) => `${index + 1}. ${item}`);
  return [
    `【原地补改 · 第 ${nextAttempt} 轮】无需重头做，只需针对以下未通过项原地补齐：`,
    ...gapLines,
    `补齐后请立即调用 dsh_workplan_report(action="done", nonce="${node.nonce}") 重新交卷。`,
  ].join('\n');
}

/** 过滤安全可补发的能力标签：严禁给 readOnly 节点发放 write 权限 */
export function filterSafeCapabilities(
  node: WorkNode,
  requested: readonly CapabilityTag[] | undefined,
): CapabilityTag[] {
  if (!requested || requested.length === 0) return [];
  const existing = new Set<CapabilityTag>(node.capabilities ?? []);
  const granted: CapabilityTag[] = [];
  for (const tag of requested) {
    if (tag === 'write' && node.readOnly) continue;
    if (!existing.has(tag)) {
      existing.add(tag);
      granted.push(tag);
    }
  }
  return granted;
}

/** 四象限自适应诊断返修核心决策函数 */
export function routeRepair(input: RepairRouterInput): RepairDecision {
  const fp = gapFingerprint(input.gaps);

  // 象限 0：外部限流 / 网络波动 —— 绝不升档，交由 AIMD 退避重试
  if (input.failureKind === 'rate_limit' || input.failureKind === 'transient') {
    return {
      route: 'congestion_backoff',
      nextEffort: input.currentEffort,
      gapFingerprint: fp,
      reason:
        input.failureKind === 'rate_limit'
          ? '触发 429 限流：走拥堵退避通道（不升档、不扣质量次数）'
          : '遇到网络/服务瞬时抖动：走拥堵退避通道（不升档、不扣质量次数）',
    };
  }

  // 能力申领通道：子任务明确请求了安全额外能力（如临时需要 web 或 shell）
  const safeGrant = filterSafeCapabilities(input.node, input.capabilityRequest);
  if (safeGrant.length > 0) {
    return {
      route: 'capability_grant',
      nextEffort: input.currentEffort,
      gapFingerprint: fp,
      grantedCapabilities: safeGrant,
      reason: `子任务申领额外能力 [${safeGrant.join(', ')}] 并通过安全核验，补发权限后继续`,
    };
  }

  // 已无剩余质量重试次数
  if (input.qualityAttempt >= input.maxAttempts || input.failureKind === 'fatal') {
    return {
      route: 'stop',
      nextEffort: input.currentEffort,
      gapFingerprint: fp,
      reason:
        input.failureKind === 'fatal'
          ? '遇到不可恢复错误，终止节点'
          : `已达最大质量尝试次数（${input.maxAttempts}），停止返修`,
    };
  }

  const nextAttempt = input.qualityAttempt + 1;
  const escalatedEffort = escalate(input.currentEffort);

  // 象限 3：输出被 max-tokens 截断 —— 升档并要求精炼落盘结构
  if (input.stopReason === 'max-tokens') {
    return {
      route: 'escalate_budget',
      nextEffort: escalatedEffort,
      gapFingerprint: fp,
      distilledMemo: `${distillPitfallMemo(input.node, input.gaps, input.passedChecks)}。上一轮输出被截断，请分步落盘文件并精简回复正文。`,
      reason: `输出触达 max-tokens 截断：干净重启并升级思考档位 ${input.currentEffort}→${escalatedEffort}`,
    };
  }

  const fixated = fp !== 'empty' && input.previousGapFingerprints.includes(fp);
  const pressureRatio = input.pressure?.ratio ?? 0;
  const saturated = pressureRatio >= SATURATION_THRESHOLD;

  // 象限 1：低熵局部缺口 + 记忆清醒（<55%） + 无思维定势 + 子代理在线可延续 → 原地热补改
  if (
    input.canContinue &&
    !fixated &&
    !saturated &&
    input.gaps.length > 0 &&
    input.gaps.length <= LOCAL_GAP_LIMIT
  ) {
    return {
      route: 'inline_hot',
      nextEffort: escalatedEffort,
      gapFingerprint: fp,
      hotPrompt: buildHotRepairPrompt(input.node, input.gaps, nextAttempt),
      reason: `局部缺口（${input.gaps.length} 项）且记忆占用率低（${Math.round(pressureRatio * 100)}% < 55%）：原地热续跑并升档 ${input.currentEffort}→${escalatedEffort}，保留 KV Cache`,
    };
  }

  // 象限 2：记忆拥挤 / 思维定势 / 大面积缺口 / 不可延续 → 干净重启 + 压缩避坑备忘录
  const why = fixated
    ? '检测到重复缺口（思维定势）'
    : saturated
      ? `上下文占用率偏高（${Math.round(pressureRatio * 100)}% ≥ 55%）`
      : !input.canContinue
        ? '原会话已关闭不可延续'
        : `缺口较多（${input.gaps.length} 项）`;
  return {
    route: 'clean_slate_distilled',
    nextEffort: escalatedEffort,
    gapFingerprint: fp,
    distilledMemo: distillPitfallMemo(input.node, input.gaps, input.passedChecks),
    reason: `${why}：蒸馏前人避坑备忘录后换新下属干净重启，升档 ${input.currentEffort}→${escalatedEffort}`,
  };
}
