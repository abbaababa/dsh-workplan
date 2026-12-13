// 11.2.0 语义级智能选档：每个子任务单独选「最合适的推理等级」，彻底废除误杀关键词正则。
//
// 创新要点：
//   1) 模型按任务本质复杂度定档为主票（low/medium/high/xhigh/max），绝不继承父代理；
//   2) 精准破坏性动作护栏：仅当节点可写（!readOnly）且明确涉及真实不可逆破坏/生产发布/
//      真实资金操作指令时才抬高下限；绝不再把“交易日”“交易量”“分析股票”“报告覆盖”等正常词误判成 max；
//   3) 探测目标模型真实支持的档位列表并精确映射（同距离优先偏高一档保质量）；
//   4) 限流/网络故障绝不调用 escalate() 升档；只有内容质量缺口返修才升档。

import type { EffortLevel, EffortSource, WorkNode } from './types.js';
import { EFFORT_LEVELS } from './types.js';
import type { ModelSelection } from './host-types.js';

const RANK: Readonly<Record<EffortLevel, number>> = {
  low: 0,
  medium: 1,
  high: 2,
  xhigh: 3,
  max: 4,
};

const QWEN_LEVELS: readonly EffortLevel[] = ['low', 'medium', 'xhigh'];
const THREE_LEVELS: readonly EffortLevel[] = ['low', 'high', 'max'];
const FULL_LEVELS: readonly EffortLevel[] = [...EFFORT_LEVELS];

/**
 * 精准破坏性动作护栏：
 * 只匹配真正的不可逆高后果动作（删除生产库/清空备份/强制覆盖生产/真金白银下单支付），
 * 绝不匹配“交易日”“交易数据”“股票走势”“删除多余空行”等常规文本。
 */
const DESTRUCTIVE_EXEC =
  /(?:rm\s+-[a-z]*[rf][a-z]*\s|drop\s+(?:table|database|schema)\b|truncate\s+table\b|delete\s+from\s|git\s+push\s+(?:-f|--force)\b|mkfs\.|wipe\s+(?:prod|production|database)|清空(?:生产|全部|所有)?(?:数据库|备份|线上数据)|删除(?:生产|线上|全部|所有)?(?:数据库|数据|备份|系统文件)|销毁(?:数据|备份|环境)|覆盖生产|生产环境(?:发布|部署|上线)|真实(?:下单|转账|打款|付款|买入|卖出)|执行(?:实盘下单|真实转账|支付扣款))/i;

const HIGH_COMPLEXITY_CODE =
  /(?:重构|架构迁移|核心算法|高并发|分布式|数据库\s*schema|通信协议|加密算法|权限模型|编译器|重写(?:整个)?(?:引擎|核心|代码)|refactor|architect|concurren|cryptograph|compil|migrat(?:e|ion))/i;

export function complexityScore(node: WorkNode): { score: number; signals: string[] } {
  const signals: string[] = [];
  const kindBase: Record<WorkNode['taskKind'], number> = {
    code: 25,
    data: 15,
    analysis: 15,
    doc: 10,
    mixed: 15,
  };
  let score = kindBase[node.taskKind] ?? 15;
  if (node.workload === 'large') score += 25;
  else if (node.workload === 'medium') score += 10;
  if (node.acceptance.length >= 4) score += 10;
  if (node.acceptance.some((item) => item.check)) score += 5;
  if (node.dependsOn.length >= 2) score += 5;
  if (
    /(采集|抓取|下载|检索|搜索|行情|数据源|外部|联网|实时|新闻|财报|公告|collect|crawl|fetch|search|market|dataset|api|news|financial|report)/i.test(
      `${node.title} ${node.goal}`,
    )
  ) {
    score += 10;
    signals.push('需要外部资料');
  }
  if (node.goal.length > 800) {
    score += 5;
    signals.push('目标描述较长');
  }
  if (/[\\/]|\.[A-Za-z0-9]{1,8}$/.test(node.deliverable.trim())) {
    score += 5;
    signals.push('产物是文件');
  }
  return { score: Math.max(0, Math.min(100, score)), signals };
}

export function levelFromScore(score: number): EffortLevel {
  if (score >= 80) return 'max';
  if (score >= 60) return 'xhigh';
  if (score >= 40) return 'high';
  if (score >= 20) return 'medium';
  return 'low';
}

const MECHANICAL_CODE =
  /(?:常量|配置|样例|模板|静态|fixture|config|constant|sample|mock|mechanical|机械)/i;

/**
 * 精准风险下限：只对真正不可逆且可写的破坏性操作抬到 max，复杂代码改动抬到 high；
 * 小体量机械常量/样例/配置类代码与常规调研分析文档保持 low，彻底尊重模型主票。
 */
export function riskFloorOf(node: WorkNode): EffortLevel {
  const actionText = `${node.title} ${node.goal} ${node.deliverable} ${node.steps.join(' ')}`;
  if (!node.readOnly && DESTRUCTIVE_EXEC.test(actionText)) return 'max';
  if (!node.readOnly && HIGH_COMPLEXITY_CODE.test(actionText)) return 'high';
  if (node.taskKind === 'code') {
    if (node.workload === 'small' && MECHANICAL_CODE.test(actionText)) return 'low';
    return 'high';
  }
  return 'low';
}

export function familyLevels(selection: ModelSelection): EffortLevel[] {
  const family = `${selection.provider}/${selection.model}`.toLowerCase();
  if (family.includes('qwen')) return [...QWEN_LEVELS];
  if (/(deepseek|kimi|moonshot|glm|z-ai|ernie|baidu|fireworks|aion|upstage|solar)/.test(family)) {
    return [...THREE_LEVELS];
  }
  if (
    /(openai|gpt|anthropic|claude|google|gemini|meta|llama|minimax|stepfun|grok|x-ai|mistral|particle|thinkingmachines)/.test(
      family,
    )
  ) {
    return [...FULL_LEVELS];
  }
  return [...THREE_LEVELS];
}

function isLevel(value: unknown): value is EffortLevel {
  return typeof value === 'string' && (EFFORT_LEVELS as readonly string[]).includes(value);
}

function normalizeLevels(ids: readonly unknown[]): EffortLevel[] {
  const found = new Set<EffortLevel>();
  for (const id of ids) {
    const clean = String(id ?? '').trim().toLowerCase();
    if (isLevel(clean)) found.add(clean);
    else if (clean === 'minimal') found.add('low');
  }
  return [...found].sort((left, right) => RANK[left] - RANK[right]);
}

const supportCache = new Map<string, Promise<EffortLevel[]>>();

interface ModelInfoLike {
  resolveModelInfo?: (
    provider: string,
    model: string,
    signal?: AbortSignal,
  ) => Promise<{ reasoning?: { efforts?: ReadonlyArray<{ id?: unknown }> } } | undefined>;
}

export function resolveSupportedLevels(
  selection: ModelSelection,
  llm?: ModelInfoLike,
): Promise<EffortLevel[]> {
  const key = `${selection.provider}/${selection.model}`;
  const cached = supportCache.get(key);
  if (cached) return cached;
  const promise = (async (): Promise<EffortLevel[]> => {
    try {
      const info = await llm?.resolveModelInfo?.(selection.provider, selection.model);
      if (info && !info.reasoning) return [];
      const ids = info?.reasoning?.efforts?.map((item) => item.id) ?? [];
      const levels = normalizeLevels(ids);
      if (levels.length > 0) return levels;
    } catch {
      // 探测失败回退家族表，绝不阻断执行
    }
    return familyLevels(selection);
  })();
  supportCache.set(key, promise);
  void promise.catch(() => supportCache.delete(key));
  return promise;
}

export function mapLevel(requested: EffortLevel, supported: readonly EffortLevel[]): EffortLevel {
  if (supported.length === 0) return requested;
  const levels = [...supported].sort((a, b) => RANK[a] - RANK[b]);
  if (levels.includes(requested)) return requested;
  let best = levels[0] ?? 'high';
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const level of levels) {
    const distance = Math.abs(RANK[level] - RANK[requested]);
    if (distance < bestDistance || (distance === bestDistance && RANK[level] > RANK[best])) {
      best = level;
      bestDistance = distance;
    }
  }
  return best;
}

export function escalate(level: EffortLevel, steps = 1): EffortLevel {
  const index = Math.min(EFFORT_LEVELS.length - 1, RANK[level] + Math.max(1, steps));
  return EFFORT_LEVELS[index] ?? 'max';
}

export interface EffortDecision {
  requested: EffortLevel;
  floor: EffortLevel;
  level: EffortLevel;
  source: EffortSource;
  reason: string;
}

export function decideEffort(node: WorkNode, requested?: EffortLevel | null): EffortDecision {
  const fallback = levelFromScore(complexityScore(node).score);
  const modelVote = requested && isLevel(requested) ? requested : fallback;
  const floor = riskFloorOf(node);
  const level = RANK[modelVote] >= RANK[floor] ? modelVote : floor;
  const source: EffortSource = !requested ? 'fallback' : level === modelVote ? 'model' : 'floor';
  const base = node.effortReason.trim() || `模型判断为 ${modelVote}`;
  const reason =
    source === 'floor'
      ? `${base}；风险下限抬到 ${floor}（不可逆/核心变更动作），最终 ${level}`
      : base;
  return { requested: modelVote, floor, level, source, reason };
}

export function applyEffort(node: WorkNode, requested?: EffortLevel | null): EffortDecision {
  const decision = decideEffort(node, requested);
  node.effort = decision.level;
  node.effortSource = decision.source;
  node.effortReason = decision.reason;
  return decision;
}

export function mappedEffort(level: EffortLevel, supported: readonly EffortLevel[]): EffortLevel {
  return mapLevel(level, supported);
}
