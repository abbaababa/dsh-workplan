import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import type { ContextPackingRecord, PlanV12 } from '../core/types.js';

/**
 * 批次3 稳定前缀与引用式上下文：
 * - 静态执行纪律保持在最前面（稳定前缀，利于宿主前缀缓存复用）；
 * - 很长的「总目标与用户全部要求」不再每个子步骤重复内联，改为：
 *   全文写入计划专用目录的 requirements.md + 提示里给出指纹、路径与要求索引；
 * - 短需求保持内联（小任务不额外多一次读文件）；
 * - 压缩只动动态层（重复全文→引用），不改静态前缀；只允许在计划专用目录（隔离模式）落文件，避免污染用户目录。
 */

export const REQUIREMENTS_REFERENCE_PATH = 'requirements.md';
const INLINE_THRESHOLD_CHARS = 1500;

export interface PackedRequirements {
  readonly mode: 'inline' | 'reference';
  readonly fingerprint: string;
  readonly text: string;
  readonly fullText: string;
  readonly referencePath?: string;
  readonly originalChars: number;
  readonly packedChars: number;
  readonly savedChars: number;
  readonly cacheImpact: string;
}

export function requirementsFingerprint(fusedBrief: string): string {
  return createHash('sha256').update(fusedBrief, 'utf8').digest('hex');
}

function buildRequirementIndex(plan: PlanV12): string[] {
  const lines: string[] = [];
  const entries = plan.ledger.entries ?? [];
  for (const e of entries.slice(0, 12)) {
    const answer = [...e.selected, ...(e.custom ? [e.custom] : [])].join('、') || e.question;
    lines.push(`- 回答条目「${e.topicKey}」：${answer.slice(0, 80)}${answer.length > 80 ? '…' : ''}`);
  }
  if (entries.length > 12) lines.push(`- …其余 ${entries.length - 12} 条已融合回答见 requirements.md 全文`);
  for (const c of plan.ledger.mandatoryClauses.slice(0, 8)) {
    lines.push(`- 条款 ${c.id}：${c.text.slice(0, 80)}${c.text.length > 80 ? '…' : ''}`);
  }
  if (plan.ledger.answeredTopics && plan.ledger.answeredTopics.length > 0) {
    lines.push(`- 已回答过的话题：${plan.ledger.answeredTopics.join('、')}`);
  }
  if (lines.length === 0) {
    lines.push('- 原始任务：' + plan.ledger.originalTask.slice(0, 120));
  }
  return lines;
}

export function packRequirements(plan: PlanV12): PackedRequirements {
  const fullText = plan.ledger.fusedBrief && plan.ledger.fusedBrief.trim().length > 0
    ? plan.ledger.fusedBrief
    : plan.ledger.originalTask;
  const fingerprint = requirementsFingerprint(fullText);
  const index = buildRequirementIndex(plan);
  const isolated = Boolean(
    plan.foundation?.workspaceDir && plan.cwd === plan.foundation.workspaceDir,
  );
  const originalChars = fullText.length;

  if (!isolated || originalChars <= INLINE_THRESHOLD_CHARS) {
    const text = `【总目标与用户全部要求（全文内联；指纹 sha256:${fingerprint.slice(0, 16)}…）】\n${fullText}`;
    return {
      mode: 'inline',
      fingerprint,
      text,
      fullText,
      originalChars,
      packedChars: text.length,
      savedChars: 0,
      cacheImpact: '未压缩：静态公共前缀保持不变；需求全文仍内联（短需求或非隔离模式不额外落文件）。',
    };
  }

  const refPath = REQUIREMENTS_REFERENCE_PATH;
  const absRef = isAbsolute(refPath) ? refPath : join(plan.cwd, refPath);
  const header = [
    `【总目标与用户全部要求（引用式上下文；完整需求指纹 sha256:${fingerprint}）】`,
    `- 全文已写入本计划工作目录的 \`${refPath}\`（${originalChars} 字符）；请先用 read 工具读取该文件，再执行本步骤。`,
    '- 要求索引（先看索引定位，再读全文核对细节）：',
    ...index,
  ].join('\n');
  return {
    mode: 'reference',
    fingerprint,
    text: header,
    fullText,
    referencePath: refPath,
    originalChars,
    packedChars: header.length,
    savedChars: Math.max(0, originalChars - header.length),
    cacheImpact: `动态层压缩：每步骤重复内联 ${originalChars} 字符改为引用（约省 ${Math.max(0, originalChars - header.length)} 字符/步骤）；静态公共前缀未动，不破坏原有前缀缓存；需求全文仍可读、无信息丢失。绝对路径：${absRef}`,
  };
}

/**
 * 把很长的需求全文落到计划专用目录，并返回压缩记录；短需求/非隔离模式返回 undefined（保持内联）。
 * 只在已经存在的计划专用目录（plan.cwd === foundation.workspaceDir）落盘，不污染用户目录。
 */
export function materializeRequirementsReference(
  plan: PlanV12,
  now = Date.now(),
): ContextPackingRecord | undefined {
  const packed = packRequirements(plan);
  if (packed.mode !== 'reference' || !packed.referencePath) return undefined;
  const abs = isAbsolute(packed.referencePath)
    ? packed.referencePath
    : join(plan.cwd, packed.referencePath);
  try {
    mkdirSync(dirname(abs), { recursive: true });
    if (!existsSync(abs)) {
      writeFileSync(abs, packed.fullText, 'utf8');
    }
  } catch {
    // 落盘失败时不启用引用（构建提示时会自动回退为内联）
  }
  if (!existsSync(abs)) return undefined;
  return {
    at: now,
    mode: 'reference',
    requirementsFingerprint: packed.fingerprint,
    referencePath: packed.referencePath,
    originalChars: packed.originalChars,
    packedChars: packed.packedChars,
    savedChars: packed.savedChars,
    cacheImpact: packed.cacheImpact,
  };
}

/**
 * 供提示构建器使用：只有引用文件确实已落盘时才使用引用式文本，否则回退内联，避免让子代理去读不存在的文件。
 */
export function requirementsPromptBlock(plan: PlanV12): string {
  const packed = packRequirements(plan);
  if (packed.mode === 'reference' && packed.referencePath) {
    const abs = isAbsolute(packed.referencePath)
      ? packed.referencePath
      : join(plan.cwd, packed.referencePath);
    if (existsSync(abs)) return packed.text;
    return `【总目标与用户全部要求（全文内联；引用文件未就绪已回退；指纹 sha256:${packed.fingerprint.slice(0, 16)}…）】\n${packed.fullText}`;
  }
  return packed.text;
}
