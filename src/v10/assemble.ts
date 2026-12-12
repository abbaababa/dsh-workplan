// 11.0 归并装配：先“看清楚”车道产物到底是什么，再智能决定怎么合并。
//
// 设计原则（用户明确要求：不要靠“强制”，要靠分析/思考后智能化）：
//   1) 绝不凭文件名硬套规则；先真读产物、按内容判断它是 JSON / HTML / 文本；
//   2) 模型在展开车道时给的 assemble.mode 是“候选意见”，不是命令；
//   3) 当模型意见与产物事实冲突时（例如选了“文本拼接”，但 5 个产物都是合法 JSON、
//      最终要交一个 .json），不静默强改，也不盲目照做——把事实交给模型再确认一次；
//      模型确认后照它的选择执行，并记录“为什么这样合并”；
//   4) 全程确定性优先：事实清楚时用规则分析；只有冲突才多花一次很小的模型确认。

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import type { Artifact, NodeReport, WorkNode } from './types.js';

/** 最终落地的装配方式（auto 已在决策阶段被解析掉） */
export type ResolvedAssembleMode = 'json' | 'concat' | 'none';

export interface AssembleOutcome {
  ok: boolean;
  gaps: string[];
  artifact: Artifact | null;
  mode: ResolvedAssembleMode;
  /** 为什么这样合并（写进归并报告，便于复盘） */
  reason: string;
}

/** 一份产物的内容画像 */
export interface ContentChunk {
  lane: string;
  path: string;
  bytes: number;
  text: string;
  parsed: boolean;
  value?: unknown;
}

/** 全部产物的整体画像（供决策用） */
export interface AssembleAnalysis {
  chunks: ContentChunk[];
  gaps: string[];
  /** 所有产物都能解析成 JSON */
  allJson: boolean;
  /** 所有 JSON 都是对象 */
  allObjects: boolean;
  /** 所有 JSON 都是数组 */
  allArrays: boolean;
  /** 有产物看起来像 HTML */
  anyHtml: boolean;
  /** 最终产物扩展名（小写，含点） */
  deliverableExt: string;
  /** 归并目标/验收里是否明确提到 JSON */
  goalMentionsJson: boolean;
}

/** 装配决策 */
export interface AssemblePlan {
  mode: ResolvedAssembleMode;
  reason: string;
  /** 模型意见与产物事实冲突，需要模型再确认一次 */
  conflict: boolean;
  /** 给模型确认时的问题（conflict=true 才有） */
  question: string;
}

/** 是否像文件路径：有目录分隔符或有扩展名 */
function looksLikePath(value: string): boolean {
  return /[\\/]|\.[A-Za-z0-9]{1,8}$/.test(value);
}

function firstFileArtifact(report: NodeReport | null | undefined): Artifact | null {
  for (const artifact of report?.artifacts ?? []) {
    const path = String(artifact.path ?? '').trim();
    if (path && looksLikePath(path)) return { ...artifact, path };
  }
  return null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function deepMergeInto(target: Record<string, unknown>, source: Record<string, unknown>): Record<string, unknown> {
  for (const [key, value] of Object.entries(source)) {
    const current = target[key];
    if (isPlainObject(current) && isPlainObject(value)) deepMergeInto(current, value);
    else if (Array.isArray(current) && Array.isArray(value)) target[key] = [...current, ...value];
    else target[key] = value;
  }
  return target;
}

function mergeJsonValues(values: unknown[]): unknown {
  if (values.length === 0) return {};
  if (values.every(isPlainObject)) {
    const out: Record<string, unknown> = {};
    for (const value of values) deepMergeInto(out, value as Record<string, unknown>);
    return out;
  }
  if (values.every((value) => Array.isArray(value))) return values.flatMap((value) => value as unknown[]);
  return values;
}

function tryParse(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

/** 读一遍全部车道产物，得到“事实画像”；不写任何文件 */
export function analyzeAssemble(
  mergeNode: WorkNode,
  lanes: readonly WorkNode[],
  reports: readonly NodeReport[],
  cwd: string,
): AssembleAnalysis {
  const chunks: ContentChunk[] = [];
  const gaps: string[] = [];
  for (let index = 0; index < lanes.length; index += 1) {
    const lane = lanes[index];
    const artifact = firstFileArtifact(reports[index]);
    if (!artifact) {
      gaps.push(`车道 ${lane?.id ?? index + 1} 没有可拼接的文件产物`);
      continue;
    }
    const absolute = isAbsolute(artifact.path) ? artifact.path : resolve(cwd, artifact.path);
    if (!existsSync(absolute)) {
      gaps.push(`车道 ${lane?.id ?? index + 1} 产物不存在：${artifact.path}`);
      continue;
    }
    try {
      const text = readFileSync(absolute, 'utf8');
      const parsed = tryParse(text);
      chunks.push({
        lane: lane?.id ?? String(index + 1),
        path: artifact.path,
        bytes: statSync(absolute).size,
        text,
        parsed: parsed.ok,
        ...(parsed.ok ? { value: parsed.value } : {}),
      });
    } catch (error) {
      gaps.push(`车道 ${lane?.id ?? index + 1} 产物读取失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const deliverable = String(mergeNode.deliverable ?? '').trim();
  const extMatch = /\.[A-Za-z0-9]{1,8}$/.exec(deliverable);
  const goalText = `${mergeNode.goal} ${mergeNode.acceptance.map((item) => item.text).join(' ')}`;
  const allParsed = chunks.length > 0 && chunks.every((chunk) => chunk.parsed);
  return {
    chunks,
    gaps,
    allJson: allParsed,
    allObjects: allParsed && chunks.every((chunk) => isPlainObject(chunk.value)),
    allArrays: allParsed && chunks.every((chunk) => Array.isArray(chunk.value)),
    anyHtml: chunks.some((chunk) => /<!doctype|<html|<section|<div|<body/i.test(chunk.text.slice(0, 400))),
    deliverableExt: (extMatch?.[0] ?? '').toLowerCase(),
    goalMentionsJson: /json/i.test(goalText),
  };
}

/**
 * 智能决策合并方式：先看事实，再尊重模型意见；只有“事实与意见冲突”时才请求模型确认。
 * 这里不硬改模型的选择，只把冲突摆出来，交给模型做最终判断。
 */
export function planAssemble(analysis: AssembleAnalysis, requested: 'auto' | 'concat' | 'json' | 'none'): AssemblePlan {
  const mode = String(requested ?? 'auto');
  const describe = (): string => {
    const total = analysis.chunks.length;
    const kinds = analysis.allObjects ? '合法 JSON 对象' : analysis.allArrays ? '合法 JSON 数组' : analysis.allJson ? '合法 JSON' : analysis.anyHtml ? 'HTML 文本' : '文本';
    return `${total} 个产物均为${kinds}`;
  };

  if (mode === 'none') {
    return { mode: 'none', reason: '模型明确指定不装配（车道已直接产出最终文件）', conflict: false, question: '' };
  }
  if (analysis.gaps.length > 0) {
    return { mode: mode === 'json' ? 'json' : 'concat', reason: `有车道产物缺失（${analysis.gaps.length} 处），装配会报缺口`, conflict: false, question: '' };
  }
  if (!analysis.allJson) {
    if (mode === 'json') {
      return { mode: 'json', reason: `模型要求合并成 JSON，但${describe()}，无法合并成合法 JSON`, conflict: false, question: '' };
    }
    return { mode: 'concat', reason: `${describe()}，按文本顺序拼接`, conflict: false, question: '' };
  }

  // 全部都是 JSON
  if (mode === 'json') {
    return { mode: 'json', reason: `${describe()}，按 JSON 合并`, conflict: false, question: '' };
  }
  if (mode === 'auto') {
    return { mode: 'json', reason: `${describe()}，自动选择按 JSON 合并`, conflict: false, question: '' };
  }

  // 模型选了 concat，但产物全是 JSON：是否冲突，取决于最终要交什么
  const expectsJsonFile = analysis.deliverableExt === '.json' || analysis.goalMentionsJson;
  if (!expectsJsonFile) {
    return { mode: 'concat', reason: `${describe()}，但最终产物不是 JSON 文件，按模型意见文本拼接`, conflict: false, question: '' };
  }
  return {
    mode: 'json',
    reason: `模型原选“文本拼接”，但${describe()}且最终产物是 JSON（${analysis.deliverableExt || '归并目标提到 JSON'}）：需要确认`,
    conflict: true,
    question: [
      '你是归并装配决策器。先看事实，再决定怎么合并，不要凭文件名猜。',
      `事实：${describe()}，共 ${analysis.chunks.length} 个；最终产物是 ${analysis.deliverableExt || 'JSON'}；计划里原先选的合并方式是“文本首尾拼接”。`,
      '判断：按文本拼接会把多个 JSON 文档粘在一起，得到的不是合法 JSON；按 JSON 合并会得到一份合法 JSON。',
      '只输出 JSON：{"mode":"json|concat","reason":"不超过20字"}。若最终确实需要一个合法 JSON 文件，选 json；只有确实要一份纯文本拼接时才选 concat。',
    ].join('\n'),
  };
}

/** 按已确定的 mode 落地写文件；不调用模型 */
export function writeAssembled(
  analysis: AssembleAnalysis,
  mergeNode: WorkNode,
  cwd: string,
  mode: ResolvedAssembleMode,
  reason: string,
): AssembleOutcome {
  const deliverable = String(mergeNode.deliverable ?? '').trim();
  if (mode === 'none' || !deliverable || !looksLikePath(deliverable)) {
    return { ok: true, gaps: [], artifact: null, mode: 'none', reason };
  }
  if (analysis.gaps.length > 0) {
    return { ok: false, gaps: analysis.gaps, artifact: null, mode: 'none', reason };
  }
  if (analysis.chunks.length === 0) {
    return { ok: false, gaps: ['没有可装配的车道产物'], artifact: null, mode: 'none', reason };
  }

  let body: string;
  if (mode === 'json') {
    if (!analysis.allJson) {
      const bad = analysis.chunks.filter((chunk) => !chunk.parsed).map((chunk) => chunk.lane);
      return { ok: false, gaps: [`要求合并成合法 JSON，但车道产物无法解析：${bad.join('、')}`], artifact: null, mode: 'none', reason };
    }
    body = `${JSON.stringify(mergeJsonValues(analysis.chunks.map((chunk) => chunk.value)), null, 2)}\n`;
  } else {
    const separator = mergeNode.assemble?.separator ?? '\n';
    body = analysis.chunks.map((chunk) => chunk.text).join(separator);
  }

  const outAbs = isAbsolute(deliverable) ? deliverable : resolve(cwd, deliverable);
  try {
    mkdirSync(dirname(outAbs), { recursive: true });
    writeFileSync(outAbs, body, 'utf8');
    return { ok: true, gaps: [], artifact: { path: deliverable, bytes: statSync(outAbs).size, sha256: null }, mode, reason };
  } catch (error) {
    return {
      ok: false,
      gaps: [`归并装配写文件失败：${error instanceof Error ? error.message : String(error)}`],
      artifact: null,
      mode: 'none',
      reason,
    };
  }
}
