// 10.1 智能选档：把“模型票 + 规则票 + 风险下限”合成每个节点的最终推理档位。
//
// 背景（已发生的真机问题）：10.1.0 直接用了模型随口报的 effort，还把来源硬标成 rule，
// 提示词又承诺“最终由规则票和风险下限决定”，三者互相矛盾。老目录里那套成熟的
// 复杂度评分/风险下限算法从没接进 v10。
//
// 这里按 WorkNode 重写同样算法并接上：
//   1) 复杂度评分（规则票）——只回答“需要多聪明”，不掺风险；
//   2) 风险下限——只读→light，会写文件/写代码→heavy，资金/不可逆/对外交付→critical；
//   3) 共识档 = 三票取最高（规则票、模型票、风险下限），宁可贵一点也不让高风险活按轻档跑。
//
// 推理档位 light/heavy/critical 到宿主推理等级的映射仍在 model.ts 的 effortForTier。

import type { EffortTier, WorkNode } from './types.js';

/** 任务类型的复杂度起点分 */
const KIND_POINTS: Readonly<Record<WorkNode['taskKind'], number>> = {
  code: 25,
  data: 15,
  analysis: 15,
  doc: 10,
  mixed: 15,
};

/** 需要外部资料的信号 */
const EXTERNAL = /采集|抓取|下载|检索|搜索|行情|数据源|外部|联网|实时|新闻|财报|公告/;
/** 硬指标信号：出现数字或“必须/至少/格式”等强约束 */
const STRICT = /\d|必须|不得|不超过|至少|格式|字数|条数|口径/;
/** 高风险信号：不可逆、动钱、对外交付 */
const CRITICAL_RISK = /删除|删掉|覆盖|清空|rm\s|drop\s|truncate|不可逆|转账|买入|卖出|投资建议|对外发布|最终交付|交付给用户/;
/** 写操作信号：会改文件就是重档起步 */
const WRITE_RISK = /写入|保存|修改|更新|生成文件|落盘|创建文件/;

const TIERS: readonly EffortTier[] = ['light', 'heavy', 'critical'];
const DEFAULT_THRESHOLDS = { heavy: 30, critical: 60 } as const;

function tierIndex(tier: EffortTier): number {
  return TIERS.indexOf(tier);
}

/** 产物是否指向文件：有目录分隔符或有扩展名 */
function isFileLike(ref: string): boolean {
  return /[\\/]/.test(ref) || /\.[a-z0-9]{1,8}$/i.test(ref);
}

/** 复杂度评分：只回答“需要多聪明”，不掺风险 */
export function complexityScore(node: WorkNode): { score: number; signals: string[] } {
  const signals: string[] = [];
  let score = KIND_POINTS[node.taskKind] ?? KIND_POINTS.mixed;
  signals.push(`${node.taskKind} 类任务 +${KIND_POINTS[node.taskKind] ?? KIND_POINTS.mixed}`);

  if (node.workload === 'large') {
    score += 25;
    signals.push('工作量大 +25');
  } else if (node.workload === 'medium') {
    score += 10;
    signals.push('工作量中 +10');
  }
  if (node.acceptance.length >= 4) {
    score += 10;
    signals.push(`验收 ${node.acceptance.length} 条 +10`);
  }
  if (node.acceptance.some((item) => STRICT.test(item.text))) {
    score += 5;
    signals.push('验收含硬指标 +5');
  }
  if (node.dependsOn.length >= 2) {
    score += 5;
    signals.push('依赖 ≥2 个上游 +5');
  }
  if (EXTERNAL.test(`${node.title} ${node.goal} ${node.inputs.join(' ')}`)) {
    score += 10;
    signals.push('需要外部资料 +10');
  }
  if (node.goal.length > 800) {
    score += 5;
    signals.push('目标描述较长 +5');
  }
  if (isFileLike(node.deliverable)) {
    score += 5;
    signals.push('产物是文件 +5');
  }
  return { score: Math.max(0, Math.min(100, score)), signals };
}

/** 分数 → 档位 */
export function tierFromScore(score: number, thresholds = DEFAULT_THRESHOLDS): EffortTier {
  if (score >= thresholds.critical) return 'critical';
  if (score >= thresholds.heavy) return 'heavy';
  return 'light';
}

/** 风险下限：只读→light；会写/改文件或写代码→heavy；资金/不可逆/对外交付→critical */
export function riskFloorOf(node: WorkNode): EffortTier {
  const text = `${node.title} ${node.goal} ${node.deliverable} ${node.inputs.join(' ')}`;
  if (CRITICAL_RISK.test(text)) return 'critical';
  const fileDeliverable = isFileLike(node.deliverable);
  if (!node.readOnly || node.taskKind === 'code' || fileDeliverable || WRITE_RISK.test(text)) return 'heavy';
  return 'light';
}

export interface Consensus {
  tier: EffortTier;
  score: number;
  riskFloor: EffortTier;
  votes: string;
  source: 'rule' | 'model';
}

/**
 * 共识档：规则票、模型票、风险下限三票取最高。
 * 模型票缺失/非法按最低档处理；宁可贵一点，也不让高风险活按轻档跑。
 */
export function consensusTier(
  node: WorkNode,
  hintTier: EffortTier | null | undefined,
  thresholds = DEFAULT_THRESHOLDS,
): Consensus {
  const { score, signals } = complexityScore(node);
  const rule = tierFromScore(score, thresholds);
  const model = hintTier && TIERS.includes(hintTier) ? hintTier : null;
  const riskFloor = riskFloorOf(node);
  const highest = Math.max(tierIndex(rule), model ? tierIndex(model) : 0, tierIndex(riskFloor));
  const tier = TIERS[highest] ?? 'heavy';
  // 来源如实：最终档是模型票（且模型票不低于其它两票）时标 model，否则是规则/风险下限定的
  const modelWins = model !== null && tierIndex(model) >= Math.max(tierIndex(rule), tierIndex(riskFloor));
  return {
    tier,
    score,
    riskFloor,
    votes: `规则 ${rule}${model ? ` / 模型 ${model}` : ''} / 风险下限 ${riskFloor}${signals.length > 0 ? `（${signals.slice(0, 3).join('；')}）` : ''}`,
    source: modelWins ? 'model' : 'rule',
  };
}

/** 对包/车道统一应用共识档：覆盖模型票，并如实标注来源 */
export function applyConsensusEffort(
  node: WorkNode,
  hintTier: EffortTier | null | undefined,
  thresholds = DEFAULT_THRESHOLDS,
): Consensus {
  const consensus = consensusTier(node, hintTier, thresholds);
  node.effort = consensus.tier;
  node.effortSource = consensus.source;
  return consensus;
}
