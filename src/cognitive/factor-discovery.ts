import type {
  Capability,
  EvidenceMethod,
  FactorAxis,
  FactorItem,
  RequirementLedger,
} from '../core/types.js';
import { makeFactorId } from '../core/ids.js';

/**
 * 探测宿主当前会话真正挂载的工具能力，避免旧版插件那种“明明有联网工具却臆断无实时接口”的幻觉。
 */
export function detectAvailableCapabilities(registeredToolNames: readonly string[]): Capability[] {
  const caps = new Set<Capability>();
  for (const name of registeredToolNames) {
    const lower = name.toLowerCase();
    if (/^(read_file|view_file|grep|glob|ls|find_by_name|list_dir|read|search)$/.test(lower) || lower.includes('read')) {
      caps.add('read');
    }
    if (/^(write_file|edit_file|apply_patch|create_file|replace_file_content|multi_replace_file_content)$/.test(lower) || lower.includes('write') || lower.includes('edit')) {
      caps.add('write');
    }
    if (/^(bash|shell|exec|run_command|run_code|terminal|python|node)$/.test(lower) || lower.includes('bash') || lower.includes('shell')) {
      caps.add('shell');
    }
    if (/^(web_search|web_fetch|fetch|search_web|read_url|browser)/.test(lower) || lower.includes('web')) {
      caps.add('web');
    }
  }
  if (!caps.has('read')) caps.add('read');
  if (!caps.has('write')) caps.add('write');
  return [...caps];
}

/**
 * 通用第一性原理「正交因素发现」提示词：
 * 100% 领域无关，强制从 5 个正交元轴扫出真正决定任务成败的全部维度，
 * 并先注入真实可用工具能力，保证分析既深又全且不瞎编。
 */
export function buildFactorDiscoveryPrompt(
  ledger: RequirementLedger,
  capabilities: readonly Capability[],
): string {
  return [
    '你是顶级方法论与第一性原理分析专家。请基于下方【融合后的完整需求总账】，不要局限于字面输出形式，先做一次领域无关的「正交全维度扫描」。',
    `当前环境真实可用的工具能力：${capabilities.join(', ')}（凡带有 web 能力即可直接联网核验最新信息，严禁臆断“没有实时接口”；凡带有 shell 能力即可编写脚本精确计算与作图）。`,
    '',
    '请从以下 5 个正交维度中提炼 5～9 个最关键、互不重叠、但合起来决定最终高质量交付的核心要素：',
    '- core_drivers：直接决定目标结果的核心内在机理或主变量（如若是研究/分析类任务，必须覆盖全部核心驱动因素，绝不遗漏）',
    '- external_variables：外部环境、生态、政策、竞争、约束或市场情绪/消息面变量',
    '- risks_counterexamples：反例、边界失真场景、假设失效点或潜在风险',
    '- evidence_gaps：必须通过真实查找/实验/计算来验证的关键事实，及查不到时必须诚实披露的缺口',
    '- delivery_quality：用户视角最在乎的呈现方式、可验证性、可读性与验收标准',
    '',
    '严格只输出一个 JSON 对象，格式如下（不要多余解释）：',
    '{"title":"20字以内简明任务标题","factors":[{"axis":"core_drivers","title":"要素短标题","whyItMatters":"为何决定最终质量","evidenceMethod":"web|local|compute|reasoning"}]}',
    '',
    ledger.fusedBrief,
  ].join('\n');
}

const VALID_AXES: ReadonlySet<FactorAxis> = new Set([
  'core_drivers',
  'external_variables',
  'risks_counterexamples',
  'evidence_gaps',
  'delivery_quality',
]);

const VALID_METHODS: ReadonlySet<EvidenceMethod> = new Set([
  'web',
  'local',
  'compute',
  'reasoning',
]);

export function parseFactorDiscoveryJson(
  rawText: string,
  capabilities: readonly Capability[],
): { readonly title: string; readonly factors: FactorItem[] } | null {
  const match = /\{[\s\S]*\}/.exec(rawText);
  if (!match) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(match[0]);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const rec = parsed as Record<string, unknown>;
  const rawFactors = Array.isArray(rec.factors) ? rec.factors : [];
  if (rawFactors.length === 0) return null;

  const hasWeb = capabilities.includes('web');
  const hasShell = capabilities.includes('shell');
  const factors: FactorItem[] = [];

  for (const item of rawFactors) {
    if (!item || typeof item !== 'object') continue;
    const f = item as Record<string, unknown>;
    const title = typeof f.title === 'string' ? f.title.trim() : '';
    const why = typeof f.whyItMatters === 'string' ? f.whyItMatters.trim() : '';
    if (!title) continue;
    const rawAxis = typeof f.axis === 'string' ? f.axis : 'core_drivers';
    const axis: FactorAxis = VALID_AXES.has(rawAxis as FactorAxis)
      ? (rawAxis as FactorAxis)
      : 'core_drivers';
    let method: EvidenceMethod = VALID_METHODS.has(f.evidenceMethod as EvidenceMethod)
      ? (f.evidenceMethod as EvidenceMethod)
      : 'reasoning';
    if (method === 'web' && !hasWeb) method = 'local';
    if (method === 'compute' && !hasShell) method = 'reasoning';
    factors.push({
      id: makeFactorId(factors.length),
      axis,
      title: title.slice(0, 60),
      whyItMatters: (why || title).slice(0, 160),
      evidenceMethod: method,
      assignedUnits: [],
      status: 'pending',
    });
    if (factors.length >= 12) break;
  }

  if (factors.length === 0) return null;
  const title =
    typeof rec.title === 'string' && rec.title.trim().length > 0
      ? rec.title.trim().slice(0, 48)
      : '复杂任务执行计划';
  return { title, factors };
}

/**
 * 确定性通用兜底因子生成器：仅在单测或 LLM 未提供结构化输出时使用（绝不在 401/鉴权失败时持久化）。
 */
export function buildDefaultUniversalFactors(
  ledger: RequirementLedger,
  capabilities: readonly Capability[],
): { readonly title: string; readonly factors: FactorItem[] } {
  const hasWeb = capabilities.includes('web');
  const hasShell = capabilities.includes('shell');
  const briefHead = ledger.originalTask.replace(/\s+/g, ' ').trim().slice(0, 36) || '复杂任务';

  const candidates: Array<{
    axis: FactorAxis;
    title: string;
    whyItMatters: string;
    evidenceMethod: EvidenceMethod;
  }> = [
    {
      axis: 'core_drivers',
      title: '核心驱动要素与主体机理分析',
      whyItMatters: '全面拆解影响目标结果的内部结构、主体状态与直接因果链，避免只看表面现象。',
      evidenceMethod: hasWeb ? 'web' : 'local',
    },
    {
      axis: 'external_variables',
      title: '外部环境、政策/行业与动态因素',
      whyItMatters: '补充资金、消息、情绪、环境约束或关联变量对核心结论的影响与传导路径。',
      evidenceMethod: hasWeb ? 'web' : 'local',
    },
    {
      axis: 'evidence_gaps',
      title: '精确计算、量化校验与数据实证',
      whyItMatters: '凡涉及统计、对比、模拟或结构验证，用程序计算确证，并如实记录来源与缺口。',
      evidenceMethod: hasShell ? 'compute' : 'reasoning',
    },
    {
      axis: 'risks_counterexamples',
      title: '反面风险、边界失效与替代情景',
      whyItMatters: '明确结论成立的前提条件与反例情景，防止单边乐观或盲区误判。',
      evidenceMethod: 'reasoning',
    },
    {
      axis: 'delivery_quality',
      title: '用户定制要求与最终成品交付规范',
      whyItMatters: '逐条落实用户在对话与补充中提出的所有重点要求、格式规范与可读性标准。',
      evidenceMethod: 'reasoning',
    },
  ];

  return {
    title: briefHead,
    factors: candidates.map((c, idx) => ({
      id: makeFactorId(idx),
      axis: c.axis,
      title: c.title,
      whyItMatters: c.whyItMatters,
      evidenceMethod: c.evidenceMethod,
      assignedUnits: [],
      status: 'pending',
    })),
  };
}
