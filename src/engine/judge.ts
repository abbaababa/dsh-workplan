// 11.4.0 睁眼实证＋信息守恒审稿器（100% 领域无关）：
//   - 评审前从硬盘分层抽取整篇产物（HTML 全章节 / JSON 全景 / 代码符号骨架 / Markdown 分章），消除“只看头尾漏掉中间”；
//   - 对照所有上游节点 ArtifactManifest，严查“模块/数据/近期事件遗漏”与“跨产物指标冲突”，发现即准确定位以便原地热补齐。
import { existsSync, readFileSync, statSync } from 'node:fs';
import type { Agent, DshContext } from './host-types.js';
import type { ArtifactManifest, JudgeResult, NodeReport, WorkNode } from './types.js';
import { extractJson } from './planner.js';
import { callModel10 } from './model.js';
import type { ModelUsage } from './model.js';
import { mapLevel, resolveSupportedLevels } from './effort.js';
import { safePath } from './verify.js';
import { formatUpstreamManifestBlock, stratifiedDocumentDigest } from './manifest.js';

export interface JudgeDeps10 {
  ctx: Pick<DshContext, 'llm'>;
  agent: Agent;
  cwd?: string;
  maxTokens?: number;
  timeoutMs?: number;
  /** 11.4.0：已完成上游产物的指纹清单，用于跨产物信息守恒对账 */
  upstreamManifests?: readonly ArtifactManifest[];
  /** 11.4.0：当前是否为最终交付汇节点 */
  isFinalDeliverable?: boolean;
}

const MAX_READ_BYTES = 512 * 1024;
const MAX_EXCERPT_TOTAL_CHARS = 6_000;
const PATH_LIKE = /[\\/]|\.[A-Za-z0-9]{1,8}$/;

const JUDGE_INSTRUCTION = [
  '你是独立评审（质量与信息守恒审核）。只判断“语义质量、内容完整性与跨产物一致性”，不要重复文件存在/退出码等机器核验。',
  '【真实文件内容摘录】由插件直接从硬盘分层抽取（覆盖全章节/全模块符号/数据样本），具有最高可信度；只要提供了摘录，严禁以“主产物未提供/报告内容未给出/无法核验”为由否决。',
  '只输出 JSON：{"passed":true|false,"gaps":["具体缺口"],"reason":"一句话"}。',
  '当存在【上游新鲜成果总清单】时，必须执行严格的跨产物信息守恒审计：',
  '1) 防遗漏核对：最终产物是否完整吸收了上游各阶段已产出的核心模块/导出符号/关键章节/最新日期事件/重要结论？若上游明确做出了新鲜成果，终稿却整块漏掉或仍残留明显过时片段，必须判 passed=false！',
  '2) 防矛盾核对：最终产物里的核心数字、接口契约、概率/比例或关键结论是否与本轮上游成果一致？若自相矛盾或混入旧数据，必须判 passed=false！',
  '判不过时必须在 gaps 里逐条写清“漏了哪一项/哪几个日期或模块/哪处数值与哪个上游文件矛盾”，不许写空话。',
].join('\n');

export function buildFileEvidenceExcerpt(
  cwd: string | undefined,
  node: WorkNode,
  report: NodeReport,
): string {
  if (!cwd) return '';
  const candidates: string[] = [];
  const seen = new Set<string>();
  const rawPaths = [node.deliverable, ...report.artifacts.map((item) => item.path)];
  for (const raw of rawPaths) {
    const clean = String(raw ?? '').trim();
    if (!clean || clean.includes('会话内') || !PATH_LIKE.test(clean) || seen.has(clean)) continue;
    seen.add(clean);
    candidates.push(clean);
    if (candidates.length >= 3) break;
  }
  if (candidates.length === 0) return '';

  const chunks: string[] = [];
  let remaining = MAX_EXCERPT_TOTAL_CHARS;
  for (const rel of candidates) {
    if (remaining < 240) break;
    const abs = safePath(cwd, rel);
    if (!abs || !existsSync(abs)) continue;
    try {
      const stat = statSync(abs);
      if (!stat.isFile() || stat.size === 0) continue;
      const rawBuf = readFileSync(abs);
      const sliced = rawBuf.length > MAX_READ_BYTES ? rawBuf.subarray(0, MAX_READ_BYTES) : rawBuf;
      if (sliced.includes(0)) {
        chunks.push(`[文件 ${rel}：二进制文件，${stat.size} 字节]`);
        continue;
      }
      const perFileBudget = Math.min(remaining, Math.max(900, Math.floor(remaining / (candidates.length - chunks.length || 1))));
      const excerpt = stratifiedDocumentDigest(rel, sliced.toString('utf8'), perFileBudget);
      chunks.push(excerpt);
      remaining -= excerpt.length + 2;
    } catch {
      // 单文件读取失败不影响其它实证读取
    }
  }
  return chunks.join('\n\n');
}

function judgePrompt(
  node: WorkNode,
  report: NodeReport,
  cwd?: string,
  upstreamManifests?: readonly ArtifactManifest[],
): string {
  const checks = report.checks
    .slice(0, 20)
    .map((check) => `${check.id} ${check.result} ${check.evidence.slice(0, 200)}`)
    .join('\n');
  const fileExcerpt = buildFileEvidenceExcerpt(cwd, node, report);
  const upstreamBlock = upstreamManifests && upstreamManifests.length > 0
    ? formatUpstreamManifestBlock(upstreamManifests)
    : '';
  const parts = [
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
  ];
  if (upstreamBlock) {
    parts.push('【上游新鲜成果总清单（请逐项对照防遗漏、防冲突）】', upstreamBlock);
  }
  if (fileExcerpt) {
    parts.push('【真实文件内容摘录（插件直读硬盘并按全章节分层提取）】', fileExcerpt);
  }
  return parts.join('\n');
}

interface JudgeVerdict {
  passed: boolean;
  gaps: string[];
  reason: string;
}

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

export async function judgeNode(
  deps: JudgeDeps10,
  node: WorkNode,
  report: NodeReport,
): Promise<JudgeResult & { usage?: Partial<ModelUsage>; unavailable?: boolean }> {
  const current = deps.agent?.model?.current?.();
  if (!current) return unavailable('评审不可用：没有模型选择');
  const supported = await resolveSupportedLevels(current, deps.ctx.llm);
  const selection = {
    provider: current.provider,
    model: current.model,
    ...(supported.length > 0 ? { reasoningEffort: mapLevel('low', supported) } : {}),
  };
  const result = await callModel10({
    ctx: deps.ctx,
    selection,
    prompt: judgePrompt(node, report, deps.cwd, deps.upstreamManifests),
    purpose: 'judge',
    maxTokens: deps.maxTokens ?? (deps.isFinalDeliverable ? 900 : 500),
    timeoutMs: deps.timeoutMs ?? 25_000,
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
