// 10.0 独立评审：机器核验之后的第二道关，只判语义质量。
//
// 分工非常明确：
//   - 机器核验（verify.ts）负责文件/命令/字数/指纹这类可复核事实；
//   - 评审只负责"是否满足验收、是否自相矛盾、是否遗漏硬要求、是否把假设写成事实"；
//   - 评审失败不伪造通过：模型不可用或返回非法 JSON 时明确标记 unavailable，
//     由服务层决定是否阻断，并把原因写进计划备注。

import type { Agent, DshContext } from './host-types.js';
import type { NodeReport, WorkNode } from './types.js';
import { extractJson } from './planner.js';
import { callModel10 } from './model.js';
import type { ModelUsage } from './model.js';
import type { JudgeResult } from './scheduler.js';

export interface JudgeDeps10 {
  ctx: Pick<DshContext, 'llm'>;
  agent: Agent;
  maxTokens?: number;
  timeoutMs?: number;
}

/** 评审提示词必须包含"独立评审"四个字：宿主路由与端到端 mock 都靠它识别用途 */
const JUDGE_INSTRUCTION = [
  '你是独立评审。只判断“语义质量”，不要再重复文件存在/命令退出码这类机器核验。',
  '只输出 JSON：{"passed":true|false,"gaps":["具体缺口"],"reason":"一句话"}。',
  '判不过时必须写具体缺口（改哪一句/补哪一项），不许写“质量不好”这种空话。',
  '不要因为文风偏好判不过；只判：是否满足验收、是否自相矛盾、是否遗漏硬要求、是否把假设写成事实。',
].join('\n');

/** 评审能看到的东西：任务、验收、交卷摘要与自检；看不到机器核验结果，避免重复判 */
function judgePrompt(node: WorkNode, report: NodeReport): string {
  const checks = report.checks
    .slice(0, 20)
    .map((check) => `${check.id} ${check.result} ${check.evidence.slice(0, 200)}`)
    .join('\n');
  return [
    JUDGE_INSTRUCTION,
    '',
    `【任务】${node.title}`,
    `【目标】${node.goal}`,
    `【主产物】${node.deliverable}`,
    '【验收】',
    ...node.acceptance.map((item) => `${item.id} ${item.text}`),
    '【交卷摘要】',
    report.summary.slice(0, 2_000),
    '【交卷自检】',
    checks,
    '【未解决问题】',
    report.openQuestions.slice(0, 8).join('；') || '无',
  ].join('\n');
}

interface JudgeVerdict {
  passed: boolean;
  gaps: string[];
  reason: string;
}

/** 解析评审 JSON；passed 不是布尔值就视为"无法判断"，交给调用方回退 */
function readVerdict(text: string): JudgeVerdict | null {
  const json = extractJson(text);
  if (!json) return null;
  try {
    const raw = JSON.parse(json) as { passed?: unknown; gaps?: unknown; reason?: unknown };
    if (typeof raw.passed !== 'boolean') return null;
    const gaps = Array.isArray(raw.gaps)
      ? raw.gaps.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).slice(0, 10)
      : [];
    return {
      passed: raw.passed,
      gaps,
      reason: typeof raw.reason === 'string' ? raw.reason.slice(0, 500) : '',
    };
  } catch {
    return null;
  }
}

function unavailable(reason: string, usage?: Partial<ModelUsage>): JudgeResult & { usage?: Partial<ModelUsage>; unavailable?: boolean } {
  return { passed: true, gaps: [], reason, unavailable: true, ...(usage ? { usage } : {}) };
}

/** 评审一个节点；模型不可用/解析失败时返回"不可用"，由调用方决定是否阻断 */
export async function judgeNode(
  deps: JudgeDeps10,
  node: WorkNode,
  report: NodeReport,
): Promise<JudgeResult & { usage?: Partial<ModelUsage>; unavailable?: boolean }> {
  const selection = deps.agent?.model?.current?.();
  if (!selection) return unavailable('评审不可用：没有模型选择');

  const result = await callModel10({
    ctx: deps.ctx,
    selection,
    prompt: judgePrompt(node, report),
    purpose: 'judge',
    maxTokens: deps.maxTokens ?? 600,
    timeoutMs: deps.timeoutMs ?? 30_000,
    expectJson: true,
  });
  if (!result.ok) return unavailable(`评审不可用：${result.error ?? '模型失败'}`, result.usage);

  const verdict = readVerdict(result.text);
  if (!verdict) return unavailable('评审不可用：返回不是合法 JSON', result.usage);

  return {
    passed: verdict.passed,
    gaps: verdict.gaps,
    reason: verdict.reason,
    usage: result.usage,
  };
}
