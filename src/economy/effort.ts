import type {
  Capability,
  EffortPolicy,
  FoundationEffortMode,
  ReasoningEffort,
  UnitRole,
  UnitSpec,
} from '../core/types.js';

/** 统一六级推理梯（从省钱快捷到极限深度思考） */
export const EFFORT_LADDER: readonly ReasoningEffort[] = [
  'off',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
];

const LADDER_RANK: Readonly<Record<string, number>> = {
  off: 0,
  minimal: 0,
  none: 0,
  low: 1,
  medium: 2,
  high: 3,
  xhigh: 4,
  max: 5,
};

export interface ModelReasoningCapabilities {
  /** 是否声明了可选推理档位；false 表示该模型不接受 reasoningEffort 参数 */
  readonly supported: boolean;
  /** 模型真实接受的档位 ID 列表（如 DeepSeek 为 ['off','low','high','max']） */
  readonly efforts: readonly string[];
  /** DSH/接口愿意接收的档位名；与 efforts 不同时，efforts 只保留实际生效档位。 */
  readonly acceptedEfforts?: readonly string[];
  /** 真正产生不同效果的档位集合（可选；查不到时等于 efforts）。 */
  readonly effectiveEfforts?: readonly string[];
  /** 已核实模型能否真正关闭思考。 */
  readonly canDisable?: boolean;
  /** 能力档案的来源与采集日期；未核实不写。 */
  readonly profileSource?: string;
  readonly profileCapturedAt?: string;
  readonly defaultEffort?: string;
}

export interface ComplexityAssessment {
  readonly score: number;
  readonly idealEffort: ReasoningEffort;
  readonly reason: string;
}

export interface EffectiveEffortDecision {
  /** 真正下发给 DSH 的字段值；模型不支持调档时为 undefined，绝不报错 */
  readonly wireEffort?: string;
  /** 用于 UI 展示的档位标识 */
  readonly displayEffort: ReasoningEffort | 'fixed';
  readonly reason: string;
  readonly complexityScore: number;
  readonly escalated: boolean;
  readonly escalatedFrom?: string;
  /** 用户选择的子任务档位上限（来自计划地基记录；没有则不设上限）。 */
  readonly ceiling?: string;
  /** 最终下发档位是否不超过上限（无上限时为 true）。 */
  readonly withinCeiling: boolean;
  /** 档位策略：上限自适应 / 固定档位 / 允许自动超过上限。 */
  readonly mode: FoundationEffortMode;
  /** 按复杂度实际需要更高档，但被上限拦住（不静默越限，留给征询/用户决定）。 */
  readonly needsHigherEffort?: boolean;
  /** ⑥2 映射可见：模型不直接支持所请档位、已就近映射时，记录最初请求的档位。 */
  readonly mappedFrom?: string;
  /** ⑥2 映射可见：映射发生的通俗说明（转接头提示灯亮起，用户看得见映射发生过）。 */
  readonly mappedNote?: string;
}

/**
 * 精准破坏性操作护栏：
 * 只匹配真正的不可逆高风险写动作（删库、强制推送、实盘下单/真实资金扣款），
 * 绝不把“股票交易日”“报告覆盖”“成交量”“数据对比”误伤成最高档。
 */
const DESTRUCTIVE_WRITE_GUARD =
  /(?:rm\s+-[a-z]*[rf][a-z]*\s|drop\s+(?:table|database|schema)\b|truncate\s+table\b|delete\s+from\s|git\s+push\s+(?:-f|--force)\b|mkfs\.|wipe\s+(?:prod|production|database)|清空(?:生产|全部|所有)?(?:数据库|备份|线上数据)|删除(?:生产|线上|全部|所有)?(?:数据库|备份|系统文件)|生产环境(?:发布|部署|上线)|真实(?:下单|转账|打款|付款|买入|卖出)|实盘下单)/i;

const ROLE_BASE_SCORE: Readonly<Record<UnitRole, number>> = {
  collect: 25,
  verify: 38,
  compute: 55,
  analyze: 68,
  synthesize: 76,
};

const ROLE_DEFAULT_EFFORT: Readonly<Record<UnitRole, ReasoningEffort>> = {
  collect: 'low',
  verify: 'medium',
  compute: 'medium',
  analyze: 'high',
  synthesize: 'high',
};

function effortFromScore(score: number): ReasoningEffort {
  if (score >= 92) return 'max';
  if (score >= 82) return 'xhigh';
  if (score >= 62) return 'high';
  if (score >= 38) return 'medium';
  return 'low';
}

function clampLadderIdx(idx: number): number {
  return Math.max(0, Math.min(EFFORT_LADDER.length - 1, idx));
}

function maxEffort(a: ReasoningEffort, b: ReasoningEffort): ReasoningEffort {
  return (LADDER_RANK[a] ?? 2) >= (LADDER_RANK[b] ?? 2) ? a : b;
}

export function normalizeReasoningEffort(raw: unknown, fallback: ReasoningEffort = 'medium'): ReasoningEffort {
  if (typeof raw !== 'string') return fallback;
  const clean = raw.trim().toLowerCase();
  if ((EFFORT_LADDER as readonly string[]).includes(clean)) {
    return clean as ReasoningEffort;
  }
  if (clean === 'minimal' || clean === 'none') return 'off';
  return fallback;
}

/**
 * 结合大模型给出的评估与五维结构信号，算出子步骤综合复杂度与推荐推理档位，
 * 并确保每一步都有通俗易懂的中文选档理由。
 */
export function assessUnitComplexity(
  spec: Pick<
    UnitSpec,
    | 'title'
    | 'role'
    | 'objective'
    | 'dependsOn'
    | 'capabilities'
    | 'computeToCode'
    | 'deliverable'
    | 'factorIds'
    | 'outputs'
    | 'complexityScore'
    | 'effort'
    | 'effortReason'
  >,
): ComplexityAssessment {
  const roleBase = ROLE_BASE_SCORE[spec.role] ?? 50;
  let structural = roleBase;
  if (spec.deliverable) structural += 12;
  if (spec.computeToCode) structural += 5;
  if (spec.dependsOn.length >= 2) structural += 8;
  else if (spec.dependsOn.length === 1) structural += 3;
  if (spec.factorIds.length >= 4) structural += 8;
  else if (spec.factorIds.length >= 2) structural += 4;
  if (spec.outputs.some((p) => p.toLowerCase().endsWith('.html'))) structural += 4;

  const llmScore =
    typeof spec.complexityScore === 'number' && Number.isFinite(spec.complexityScore)
      ? Math.max(5, Math.min(100, Math.round(spec.complexityScore)))
      : undefined;

  // 若规划模型已经给出打分，按 60% 模型判断 + 40% 结构信号融合；否则按结构分 + 投票分融合
  const voteRank = LADDER_RANK[spec.effort] ?? 2;
  const voteScore = [10, 28, 52, 74, 86, 95][voteRank] ?? 52;
  const blended =
    llmScore !== undefined
      ? Math.round(llmScore * 0.6 + structural * 0.4)
      : Math.round(voteScore * 0.5 + structural * 0.5);

  const canModify =
    spec.capabilities.includes('shell') || spec.capabilities.includes('write');
  const textToCheck = `${spec.title} ${spec.objective} ${spec.outputs.join(' ')}`;
  const isDestructive = canModify && DESTRUCTIVE_WRITE_GUARD.test(textToCheck);

  const score = Math.max(5, Math.min(100, isDestructive ? Math.max(blended, 94) : blended));
  const voteEffort = normalizeReasoningEffort(spec.effort, ROLE_DEFAULT_EFFORT[spec.role] ?? 'medium');
  let idealEffort = effortFromScore(score);
  // 若规划模型明确给了比结构略高或略低的档位，在同量级内尊重模型判断，但保住破坏性护栏与成品底线
  if (llmScore === undefined && spec.role === 'collect' && !isDestructive && !spec.deliverable) {
    idealEffort = voteEffort === 'off' ? 'off' : 'low';
  } else if (llmScore !== undefined) {
    idealEffort = voteEffort;
  }
  if (spec.deliverable) {
    idealEffort = maxEffort(idealEffort, 'high');
  }
  if (isDestructive) {
    idealEffort = 'max';
  }

  const cleanReason =
    typeof spec.effortReason === 'string' && spec.effortReason.trim().length > 0
      ? cleanPlainReason(spec.effortReason.trim())
      : buildDefaultPlainReason(spec.role, idealEffort, spec.deliverable, spec.computeToCode, isDestructive);

  return { score, idealEffort, reason: cleanReason };
}

function cleanPlainReason(text: string): string {
  return text
    .replace(/\b429\b/g, '线路忙')
    .replace(/\bKV\s*Cache\b/gi, '上下文记忆')
    .replace(/\bDAG\b/gi, '依赖顺序')
    .replace(/\bAIMD\b/gi, '自动控速')
    .replace(/\bSchema\b/gi, '字段契约')
    .slice(0, 120);
}

function buildDefaultPlainReason(
  role: UnitRole,
  effort: ReasoningEffort,
  deliverable: boolean,
  computeToCode: boolean,
  destructive: boolean,
): string {
  if (destructive) return '涉及高风险写操作，已开启最高档思考护栏避免误操作。';
  if (deliverable) return '最终面向你的成品步骤，开足高档思考把全部细节揉透对齐。';
  if (role === 'collect') {
    return effort === 'low' || effort === 'off'
      ? '只需按要求搜集核实资料并存盘，用轻快省钱档就能稳稳拿下。'
      : '资料来源多且需要严格核对交叉印证，适度抬高思考档位防漏。';
  }
  if (role === 'compute' || computeToCode) {
    return '数值与规律交给本地程序精确算，模型只用中等思考把脚本写准即可。';
  }
  if (role === 'verify') {
    return '主要逐条核对已完成内容，保持中档思考兼顾严谨与省钱。';
  }
  return '需要将多方面依据综合研判、查漏补缺，采用深度思考保证结论质量。';
}

/**
 * 按用户选定的省钱/质量偏好（balanced / ultra_saver / quality_first）调整目标推理档。
 */
export function applyEffortPolicy(
  ideal: ReasoningEffort,
  role: UnitRole,
  deliverable: boolean,
  policy: EffortPolicy = 'balanced',
): ReasoningEffort {
  const rank = LADDER_RANK[ideal] ?? 2;

  if (policy === 'ultra_saver') {
    if (deliverable) return EFFORT_LADDER[Math.min(rank, 3)] ?? 'high';
    if (role === 'collect') return rank <= 0 ? 'off' : 'low';
    return EFFORT_LADDER[clampLadderIdx(Math.min(rank, 3) - 1)] ?? 'low';
  }

  if (policy === 'quality_first') {
    if (deliverable || role === 'analyze' || role === 'synthesize') {
      return EFFORT_LADDER[Math.max(rank, 3)] ?? 'high';
    }
    if (role === 'collect') return EFFORT_LADDER[Math.max(1, Math.min(rank, 2))] ?? 'low';
    return EFFORT_LADDER[Math.max(2, rank)] ?? 'medium';
  }

  // balanced（默认智能平衡省钱档）：搜集类原则上压低省思考链，核心分析与成品给足高档
  if (role === 'collect' && !deliverable && rank < 4) {
    return rank === 0 ? 'off' : 'low';
  }
  if (deliverable) {
    return EFFORT_LADDER[Math.max(3, rank)] ?? 'high';
  }
  return ideal;
}

/**
 * 把理想档位精确映射到当前 DSH 模型真实支持的档位集合，彻底杜绝 UNSUPPORTED_REASONING_EFFORT。
 * 同距离时偏高一档保质量；当模型不支持调档时返回 wireEffort: undefined。
 */
export function mapEffortToModelCapabilities(
  target: ReasoningEffort,
  capabilities?: ModelReasoningCapabilities,
  options?: { readonly allowAutoMax?: boolean },
): { readonly wireEffort?: string; readonly displayEffort: ReasoningEffort | 'fixed' } {
  if (capabilities !== undefined && (!capabilities.supported || capabilities.efforts.length === 0)) {
    return { displayEffort: 'fixed' };
  }

  if (capabilities === undefined || capabilities.efforts.length === 0) {
    return { wireEffort: target, displayEffort: target };
  }

  const exact = capabilities.efforts.find((id) => id.toLowerCase() === target);
  if (exact !== undefined) {
    return { wireEffort: exact, displayEffort: normalizeReasoningEffort(exact, target) };
  }

  const allowAutoMax = Boolean(options?.allowAutoMax) || target === 'max';
  const targetRank = LADDER_RANK[target] ?? 2;
  let best = capabilities.efforts[0]!;
  let bestDist = Infinity;
  let bestRank = -1;

  for (const candidate of capabilities.efforts) {
    const r = LADDER_RANK[candidate.toLowerCase()];
    if (r === undefined) continue;
    const dist = Math.abs(r - targetRank);
    const isCandidateMax = candidate.toLowerCase() === 'max';
    const isBestMax = best.toLowerCase() === 'max';
    if (dist < bestDist) {
      best = candidate;
      bestDist = dist;
      bestRank = r;
    } else if (dist === bestDist) {
      if (!allowAutoMax && isBestMax && !isCandidateMax) {
        best = candidate;
        bestRank = r;
      } else if (!allowAutoMax && isCandidateMax && bestRank >= 0) {
        // 平衡/省钱模式下，xhigh 在 high 与 max 间平局时稳落在 high，防止单步狂吐思考链
        continue;
      } else if (r > bestRank) {
        best = candidate;
        bestRank = r;
      }
    }
  }

  return {
    wireEffort: best,
    displayEffort: normalizeReasoningEffort(best, target),
  };
}

/**
 * 仅在自动核对/终审发现真实质量缺口并返修时，将档位精准升一档（遇限流绝不升档）。
 */
export function escalateEffortOneStep(
  currentWire: string | undefined,
  currentDisplay: ReasoningEffort | 'fixed',
  capabilities?: ModelReasoningCapabilities,
): { readonly wireEffort?: string; readonly displayEffort: ReasoningEffort | 'fixed'; readonly escalated: boolean } {
  if (capabilities !== undefined && (!capabilities.supported || capabilities.efforts.length === 0)) {
    return { displayEffort: 'fixed', escalated: false };
  }

  if (capabilities !== undefined && capabilities.efforts.length > 0) {
    const sorted = [...capabilities.efforts].sort(
      (a, b) => (LADDER_RANK[a.toLowerCase()] ?? 2) - (LADDER_RANK[b.toLowerCase()] ?? 2),
    );
    const curRank = currentWire ? (LADDER_RANK[currentWire.toLowerCase()] ?? 1) : 1;
    const higher = sorted.find((id) => (LADDER_RANK[id.toLowerCase()] ?? -1) > curRank);
    if (!higher) {
      return {
        ...(currentWire !== undefined ? { wireEffort: currentWire } : {}),
        displayEffort: currentDisplay,
        escalated: false,
      };
    }
    return {
      wireEffort: higher,
      displayEffort: normalizeReasoningEffort(higher, 'high'),
      escalated: true,
    };
  }

  if (currentDisplay === 'fixed') {
    return { displayEffort: 'fixed', escalated: false };
  }
  const idx = EFFORT_LADDER.indexOf(currentDisplay);
  if (idx === -1 || idx >= EFFORT_LADDER.length - 1) {
    return {
      ...(currentWire !== undefined ? { wireEffort: currentWire } : {}),
      displayEffort: currentDisplay,
      escalated: false,
    };
  }
  const nextEffort = EFFORT_LADDER[idx + 1]!;
  return {
    wireEffort: nextEffort,
    displayEffort: nextEffort,
    escalated: true,
  };
}

/**
 * 看伤开方（12.3.0 智能经济增补）：修补加力前先按“伤口大小”复评升档幅度。
 * 比喻：医生按病情开药，不是人人加一片——
 * - 缺口 ≥4 条（重伤）：一次加力两档，避免一轮只加一档救得太慢；
 * - 缺口 2~3 条（中伤）：维持每轮加力一档（与既有行为一致）；
 * - 缺口 1 条（轻伤）：本轮先原档定向补（省钱），第二轮仍未过才加力一档；
 * - 无缺口明细：维持每轮加力一档的保守兜底。
 * 纯函数、零模型调用；返回值作为 resolveEffectiveEffort 的 repairRound 升档步数。
 */
export function repairEscalationSteps(gapsCount: number, repairRound: number): number {
  const gaps = Math.max(0, Math.floor(gapsCount));
  const round = Math.max(0, Math.floor(repairRound));
  if (gaps >= 4) return 2;
  if (gaps >= 2) return 1;
  if (gaps === 1) return round >= 2 ? 1 : 0;
  return 1;
}

/**
 * 子任务运行时的一站式推理定档决策：复杂度评估 -> 策略调整 -> 真实模型映射 -> 可选返修升档。
 */
export function resolveEffectiveEffort(params: {
  readonly spec: UnitSpec;
  readonly policy?: EffortPolicy;
  readonly capabilities?: ModelReasoningCapabilities;
  readonly repairRound?: number;
  /** 用户档位上限；未指定或 Auto 时由调用方传入模型最高档或省略。 */
  readonly ceiling?: ReasoningEffort;
  /** 默认 adaptive（上限内按复杂度自适应）；fixed 固定档位；auto_above_ceiling 允许超上限。 */
  readonly mode?: FoundationEffortMode;
}): EffectiveEffortDecision {
  const assessed = assessUnitComplexity(params.spec);
  const policy = params.policy ?? 'balanced';
  const mode: FoundationEffortMode = params.mode ?? 'adaptive';
  let policyTarget = applyEffortPolicy(
    assessed.idealEffort,
    params.spec.role,
    params.spec.deliverable,
    policy,
  );

  const ceilingRank =
    params.ceiling !== undefined ? (LADDER_RANK[params.ceiling.toLowerCase()] ?? undefined) : undefined;
  const targetRank = LADDER_RANK[policyTarget.toLowerCase()] ?? 2;
  const clampsCeiling = mode === 'adaptive' && params.ceiling !== undefined;
  const needsHigherEffort =
    clampsCeiling && ceilingRank !== undefined && targetRank > ceilingRank;

  if (mode === 'fixed' && params.ceiling !== undefined) {
    // 固定档位：所有调用都用用户选的档位，不降不升。
    policyTarget = params.ceiling;
  } else if (clampsCeiling && needsHigherEffort) {
    // 上限自适应：复杂任务最多用到上限，超过的部分不静默越限。
    policyTarget = params.ceiling!;
  }

  const baseMapped = mapEffortToModelCapabilities(policyTarget, params.capabilities, {
    allowAutoMax: policy === 'quality_first' || policyTarget === 'max',
  });

  let wireEffort: string | undefined = baseMapped.wireEffort;
  let displayEffort = baseMapped.displayEffort;
  let escalated = false;
  let escalatedSteps = 0;
  let escalatedFrom: string | undefined;
  let ceilingUnsupportedNote = '';

  // 模型不一定支持用户选的每一个档位：映射到最近档位时可能“向上取整”超过上限，
  // 这里再做一次硬上限回退，确保不向模型下发高于用户上限的档位。
  if (
    params.ceiling !== undefined &&
    mode !== 'auto_above_ceiling' &&
    params.capabilities?.supported &&
    params.capabilities.efforts.length > 0
  ) {
    const capRank = LADDER_RANK[params.ceiling.toLowerCase()] ?? undefined;
    const wireRank = wireEffort !== undefined ? (LADDER_RANK[wireEffort.toLowerCase()] ?? 0) : 0;
    if (capRank !== undefined && wireRank > capRank) {
      const lower = [...params.capabilities.efforts]
        .filter((id) => (LADDER_RANK[id.toLowerCase()] ?? 99) <= capRank)
        .sort((a, b) => (LADDER_RANK[b.toLowerCase()] ?? 0) - (LADDER_RANK[a.toLowerCase()] ?? 0));
      if (lower[0] !== undefined) {
        wireEffort = lower[0];
        displayEffort = normalizeReasoningEffort(lower[0], params.ceiling);
      } else {
        // 模型没有任何 ≤ 上限的档位：宁可不调档，也不下发高于上限的档位。
        wireEffort = undefined;
        displayEffort = 'fixed';
        ceilingUnsupportedNote = `（模型不支持不高于你选的档位上限「${params.ceiling}」的档位，已不下发更高档；如需精确控制请在会话里改选模型支持的档位）`;
      }
    }
  }

  // ⑥2 映射可见：模型不直接支持所请求档位、被就近映射时，记录原始请求档位与说明。
  // 比喻：转接头插上了会有提示灯——映射照常发生，但必须让用户看得见。
  let mappedFrom: string | undefined;
  let mappedNote = '';
  if (
    wireEffort !== undefined &&
    params.capabilities !== undefined &&
    params.capabilities.supported &&
    params.capabilities.efforts.length > 0 &&
    wireEffort.toLowerCase() !== policyTarget.toLowerCase()
  ) {
    mappedFrom = policyTarget;
    mappedNote = `（档位「${policyTarget}」不受支持，已就近映射为「${wireEffort}」）`;
  }

  const rounds = Math.max(0, Math.floor(params.repairRound ?? 0));
  for (let i = 0; i < rounds; i++) {
    if (mode === 'fixed') break;
    if (clampsCeiling && ceilingRank !== undefined) {
      const curRank = LADDER_RANK[(wireEffort ?? String(displayEffort)).toLowerCase()] ?? 0;
      if (curRank >= ceilingRank) break;
    }
    const prev = wireEffort ?? displayEffort;
    const stepped = escalateEffortOneStep(wireEffort, displayEffort, params.capabilities);
    if (!stepped.escalated) break;
    // 升档候选也必须先过用户上限：当前档低于上限，并不代表“再升一档”仍在上限内。
    // 返修越界必须成为硬不变量，不能只在第一次映射或循环开头检查。
    const candidateLabel = stepped.wireEffort ?? String(stepped.displayEffort);
    const candidateRank = LADDER_RANK[candidateLabel.toLowerCase()] ?? 0;
    if (mode !== 'auto_above_ceiling' && ceilingRank !== undefined && candidateRank > ceilingRank) {
      break;
    }
    if (!escalated) escalatedFrom = String(prev);
    escalatedSteps += 1;
    escalated = true;
    wireEffort = stepped.wireEffort;
    displayEffort = stepped.displayEffort;
  }

  // 兜底硬校验：任何映射/返修路径结束后，非 auto_above_ceiling 模式都不得把高于上限的档位交给调度器。
  if (
    wireEffort !== undefined &&
    params.ceiling !== undefined &&
    mode !== 'auto_above_ceiling' &&
    params.capabilities?.supported &&
    params.capabilities.efforts.length > 0
  ) {
    const finalRank = LADDER_RANK[wireEffort.toLowerCase()] ?? 0;
    if (ceilingRank !== undefined && finalRank > ceilingRank) {
      const lower = [...params.capabilities.efforts]
        .filter((id) => (LADDER_RANK[id.toLowerCase()] ?? 99) <= ceilingRank)
        .sort((a, b) => (LADDER_RANK[b.toLowerCase()] ?? 0) - (LADDER_RANK[a.toLowerCase()] ?? 0));
      if (lower[0] !== undefined) {
        wireEffort = lower[0];
        displayEffort = normalizeReasoningEffort(lower[0], params.ceiling);
      } else {
        wireEffort = undefined;
        displayEffort = 'fixed';
        ceilingUnsupportedNote = `（模型不支持不高于你选的档位上限「${params.ceiling}」的档位，已不下发更高档）`;
      }
    }
  }

  const selectedLabel = wireEffort ?? String(displayEffort);
  const selectedRank = LADDER_RANK[selectedLabel.toLowerCase()] ?? 0;
  const withinCeiling = ceilingRank === undefined ? true : selectedRank <= ceilingRank;

  const modeNote =
    mode === 'fixed'
      ? wireEffort === undefined
        ? `（固定档位模式：你选了「${params.ceiling ?? String(displayEffort)}」，本模型没有可用档位，本次未下发）`
        : params.ceiling !== undefined
          ? `（固定档位模式：你选了「${params.ceiling}」，本模型实际下发「${wireEffort}」）`
          : `（固定档位模式：本模型实际下发「${wireEffort}」）`
      : needsHigherEffort
        ? `（按复杂度本可再高一些，但未超过你选的档位上限「${params.ceiling}」；需要更高档时先问你）`
        : '';
  const escalationNote = escalated
    ? escalatedSteps > 1
      ? `（发现缺口返修，缺口较重，已一次加力 ${escalatedSteps} 档补齐）`
      : '（发现缺口返修，已自动加力一档补齐）'
    : '';
  // 把“到底有没有真的下发档位”说清楚：DSH 没有给出档位清单时，绝不能冒充“模型固定档”。
  let deliveryNote = '';
  if (params.capabilities === undefined) {
    deliveryNote = wireEffort === undefined
      ? '（宿主没有返回模型档位清单；未下发推理档位，无法确认模型是否接受）'
      : '（宿主没有返回模型档位清单；档位已按计划发送，但无法确认模型是否接受）';
  } else if (!params.capabilities.supported || params.capabilities.efforts.length === 0) {
    deliveryNote = '（本次未下发推理档位：DSH 没有给这个模型提供可调档位信息；可能是模型不支持，也可能是这条路由没有声明 reasoningEfforts，已按模型默认行为运行）';
  }
  const reason = `${escalated ? `${assessed.reason}${escalationNote}` : assessed.reason}${modeNote}${mappedNote}${ceilingUnsupportedNote}${deliveryNote}`;

  return {
    ...(wireEffort !== undefined ? { wireEffort } : {}),
    displayEffort,
    reason,
    complexityScore: assessed.score,
    escalated,
    ...(escalatedFrom !== undefined ? { escalatedFrom } : {}),
    ...(mappedFrom !== undefined ? { mappedFrom } : {}),
    ...(mappedNote ? { mappedNote } : {}),
    ...(params.ceiling !== undefined ? { ceiling: params.ceiling } : {}),
    withinCeiling,
    mode,
    ...(needsHigherEffort ? { needsHigherEffort: true } : {}),
  };
}

/**
 * 为内部规划 / 终审请求选择安全的推理档位，避免 DeepSeek 等只认 off/low/high/max 的模型因收到 'medium' 报错。
 */
export function pickUtilityCallEffort(
  desired: ReasoningEffort,
  capabilities?: ModelReasoningCapabilities,
): string | undefined {
  return mapEffortToModelCapabilities(desired, capabilities).wireEffort;
}

export function formatEffortChineseLabel(effort: string | undefined): string {
  switch ((effort ?? '').toLowerCase()) {
    case 'off':
    case 'minimal':
    case 'none':
      return '极速直答档';
    case 'low':
      return '轻快省钱档';
    case 'medium':
      return '均衡思考档';
    case 'high':
      return '精深思考档';
    case 'xhigh':
      return '深度攻坚档';
    case 'max':
      return '极限推理档';
    case 'fixed':
      return '档位未下发';
    default:
      return effort || '智能默认档';
  }
}

export type EffortCapabilityList = readonly Capability[];
