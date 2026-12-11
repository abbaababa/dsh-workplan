// 10.0 机器核验：只认可复核的事实，不认子代理的自述。
//
// 核验顺序固定：
//   1) 交卷状态必须 done；
//   2) 每条验收必须有 pass + 非空证据；
//   3) 每个声明产物必须存在、非空、字节/指纹一致；
//   4) 主产物必须是真实存在的文件/目录（只读节点不能用文件冒充主产物）；
//   5) 真正执行过的命令不能以非 0 退出（探测类命令除外）；
//   6) 只读节点不许出现未声明写入；
//   7) 用户确认过的字数/数量硬要求必须有对应的输出计数证据。
//
// 任何一条不满足 → passed=false，缺口写清楚；绝不把自述当实测。

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Check, NodeReport, VerifyOutcome, WorkNode } from './types.js';

export interface VerifyContext10 {
  cwd: string;
  startedAt?: number;
  /** 插件自身数据目录：这些路径的变化不算违规 */
  ignorePaths?: readonly string[];
  /** 用户已经确认的硬要求（问题 + 回答），用于补足规划器漏写的验收 */
  requirements?: ReadonlyArray<{ question: string; answer: string }>;
  /** 宿主支持时由服务注入：返回未声明写入的路径列表 */
  auditWrites?: (node: WorkNode, startedAt: number | null, declared: readonly string[]) => string[];
}

const MAX_GAPS = 12;
const SHA256_HEX = /^[a-f0-9]{64}$/i;
const PATH_HINT = /[\\/]|\.[A-Za-z0-9]{1,8}$/;
/** 只读/探测类命令：非 0 退出是"没找到/没匹配"，不是任务失败 */
const PROBE_COMMAND = /^(?:test|if|find|grep|ls|stat|wc|shasum|sha256sum|git\s+(?:status|diff|log))\b/i;

/* ───────────────────────── 路径与文件事实 ───────────────────────── */

/** 去掉引号、首尾空白与开头的 ./，只保留路径主体 */
function cleanRef(value: unknown): string {
  return String(value ?? '')
    .trim()
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/^\.\//, '')
    .trim();
}

function looksLikePath(value: string): boolean {
  return PATH_HINT.test(cleanRef(value));
}

function absoluteOf(cwd: string, ref: string): string {
  const clean = cleanRef(ref);
  return isAbsolute(clean) ? resolve(clean) : resolve(join(cwd, clean));
}

function insideCwd(cwd: string, target: string): boolean {
  const base = resolve(cwd);
  const candidate = resolve(target);
  return candidate === base || candidate.startsWith(base + sep);
}

type Facts = { kind: 'missing' | 'file' | 'dir' | 'other'; bytes: number };

function statOf(path: string): Facts {
  try {
    const stat = statSync(path);
    if (stat.isFile()) return { kind: 'file', bytes: stat.size };
    if (stat.isDirectory()) return { kind: 'dir', bytes: 0 };
    return { kind: 'other', bytes: 0 };
  } catch {
    return { kind: 'missing', bytes: 0 };
  }
}

function sha256Of(path: string): string | null {
  try {
    return createHash('sha256').update(readFileSync(path)).digest('hex');
  } catch {
    return null;
  }
}

/* ───────────────────────── 验收与产物 ───────────────────────── */

/** 每条验收都要有回应：先按 id 找，再按文字找，防止模型换了 id */
function acceptanceGaps(node: WorkNode, report: NodeReport): string[] {
  const gaps: string[] = [];
  for (const criterion of node.acceptance) {
    const check =
      report.checks.find((item) => item.id === criterion.id) ??
      report.checks.find((item) => item.criterion === criterion.text);
    if (!check) {
      gaps.push(`验收 ${criterion.id} 没有回应：${criterion.text}`);
      continue;
    }
    if (check.result !== 'pass') gaps.push(`验收 ${criterion.id} 未通过（${check.result}）`);
    else if (check.evidence.trim().length === 0) gaps.push(`验收 ${criterion.id} 判了 pass 却没写证据`);
  }
  return gaps;
}

/**
 * 相对产物路径的兜底候选：
 * 子代理常按自己的当前目录写 outputs/x.md，而计划 cwd 可能更深或更浅。
 * 所以除了"cwd + 相对路径"，还会尝试节点主产物同名文件，以及主产物目录下的同名文件。
 * 只接受 cwd 内的路径，越界候选直接丢弃。
 */
function artifactCandidates(node: WorkNode, ref: string, cwd: string): string[] {
  const candidates: string[] = [absoluteOf(cwd, ref)];
  const deliverable = cleanRef(node.deliverable);
  if (!deliverable) return candidates;
  const deliverableAbs = absoluteOf(cwd, deliverable);
  const deliverableFact = statOf(deliverableAbs);
  const wantedName = basename(cleanRef(ref));
  const deliverableName = basename(deliverableAbs);
  if (deliverableFact.kind === 'file' && deliverableName === wantedName) {
    candidates.push(deliverableAbs);
  }
  if (deliverableFact.kind === 'dir') {
    // 子代理可能多写了一层目录，也可能只写文件名；两种都试
    candidates.push(resolve(deliverableAbs, ref));
    candidates.push(resolve(deliverableAbs, wantedName));
  }
  return candidates;
}

function artifactGaps(node: WorkNode, report: NodeReport, ctx: VerifyContext10): string[] {
  const gaps: string[] = [];
  for (const artifact of report.artifacts) {
    const ref = cleanRef(artifact.path);
    if (!ref) continue;

    const candidates = artifactCandidates(node, ref, ctx.cwd);
    let absolute = candidates[0]!;
    let facts = statOf(absolute);
    if (facts.kind !== 'file') {
      for (const candidate of candidates.slice(1)) {
        if (!insideCwd(ctx.cwd, candidate)) continue;
        const next = statOf(candidate);
        if (next.kind === 'file') {
          absolute = candidate;
          facts = next;
          break;
        }
      }
    }

    if (!insideCwd(ctx.cwd, absolute)) {
      gaps.push(`产物路径越界：${ref}`);
      continue;
    }
    if (facts.kind === 'missing') {
      gaps.push(`产物不存在：${ref}`);
      continue;
    }
    if (facts.kind !== 'file') {
      gaps.push(`产物不是文件：${ref}`);
      continue;
    }
    if (facts.bytes === 0) gaps.push(`产物是空文件：${ref}`);
    if (artifact.bytes !== null && artifact.bytes !== facts.bytes) {
      gaps.push(`产物大小不符：${ref}（声明 ${artifact.bytes}，实际 ${facts.bytes}）`);
    }
    if (artifact.sha256 !== null) {
      if (!SHA256_HEX.test(artifact.sha256)) {
        gaps.push(`产物指纹格式不对：${ref}`);
      } else {
        const actual = sha256Of(absolute);
        if (actual === null) gaps.push(`产物无法读取：${ref}`);
        else if (actual !== artifact.sha256.toLowerCase()) gaps.push(`产物指纹不一致：${ref}`);
      }
    }
  }
  return gaps;
}

/** 主产物：声明成文件路径就必须真的存在；只读节点不能用文件路径当主产物 */
export function deliverableGaps(node: WorkNode, ctx: VerifyContext10): string[] {
  const ref = cleanRef(node.deliverable);
  if (!ref || !looksLikePath(ref)) return [];
  const absolute = absoluteOf(ctx.cwd, ref);
  if (!insideCwd(ctx.cwd, absolute)) return [`主产物路径越界：${ref}`];
  const facts = statOf(absolute);
  if (facts.kind === 'missing') return [`主产物不存在：${ref}`];
  if (node.readOnly) return [`只读节点的主产物不能是文件路径：${ref}`];
  if (facts.kind === 'file' && facts.bytes === 0) return [`主产物是空文件：${ref}`];
  if (facts.kind === 'other') return [`主产物不是普通文件/目录：${ref}`];
  return [];
}

/* ───────────────────────── 命令与只读审计 ───────────────────────── */

/**
 * 命令证据。
 * 不按 shell 元字符做否决：多行 Python/heredoc（python3 - <<'EOF' ... EOF）
 * 是正常执行证据，按字符黑名单判断只会误杀真实测试。这里只认"真跑过 + 退出码"。
 */
function commandGaps(report: NodeReport): string[] {
  const gaps: string[] = [];
  for (const proof of report.commands) {
    if (proof.source !== 'executed') continue;
    if (proof.exit === null) {
      gaps.push(`命令没有真实退出码：${proof.cmd.slice(0, 80)}`);
      continue;
    }
    if (proof.exit !== 0 && !PROBE_COMMAND.test(proof.cmd)) {
      gaps.push(`命令退出码非 0：${proof.cmd.slice(0, 80)}（${proof.exit}）`);
    }
  }
  return gaps;
}

function readOnlyGaps(node: WorkNode, report: NodeReport, ctx: VerifyContext10): string[] {
  if (!node.readOnly) return [];
  const gaps: string[] = [];
  const declared = new Set(report.artifacts.map((artifact) => cleanRef(artifact.path)).filter((item) => item.length > 0));
  for (const write of node.workspaceWrites ?? []) {
    const clean = cleanRef(write);
    if (clean && !declared.has(clean)) gaps.push(`只读节点出现未声明写入：${clean}`);
  }
  if (ctx.auditWrites) {
    try {
      const writes = ctx.auditWrites(node, ctx.startedAt ?? null, [...declared]);
      for (const path of writes.slice(0, 6)) gaps.push(`只读节点出现未声明写入：${path}`);
    } catch (error) {
      gaps.push(`只读审计失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return gaps;
}

/* ───────────────────────── 字数硬要求 ───────────────────────── */

interface CharRange {
  min: number;
  max: number;
}

/** 只对文档类节点检查字数，避免把代码/数据节点里的数字误当字数要求 */
function charRelevant(node: WorkNode): boolean {
  return /(摘要|总结|正文|字数|字符|汉字|报告)/.test(
    `${node.title}\n${node.goal}\n${node.acceptance.map((item) => item.text).join('\n')}`,
  );
}

/** 从一句话里读"多少字"：支持 200字、200-300个汉字、约200个汉字±10% */
function readCharRange(text: string): CharRange | null {
  const source = String(text ?? '');
  if (!/(字|字符|汉字)/.test(source)) return null;
  const match = /(\d{1,6})\s*(?:(?:-|–|—|~|～|至|到)\s*(\d{1,6}))?\s*(?:个)?\s*(?:中文)?\s*(?:字|字符|汉字)/.exec(source);
  if (!match) return null;
  const base = Number(match[1]);
  let low = base;
  let high = match[2] ? Number(match[2]) : base;
  if (!Number.isFinite(base) || base <= 0) return null;
  if (!Number.isFinite(low) || !Number.isFinite(high) || low <= 0 || high <= 0) return null;
  if (high < low) [low, high] = [high, low];

  const percent = /(?:±|正负|\+\/-)\s*(\d{1,2})\s*%/.exec(source);
  if (percent) {
    const ratio = Math.min(90, Math.max(0, Number(percent[1]))) / 100;
    low = Math.max(1, Math.floor(low * (1 - ratio)));
    // 减去一个极小量，避免 200*1.1 = 220.00000000000003 被进位成 221
    high = Math.ceil(high * (1 + ratio) - 1e-6);
  }
  if (!Number.isFinite(low) || !Number.isFinite(high) || low <= 0 || high < low) return null;
  return { min: low, max: high };
}

/**
 * 收集这个节点的字数要求，按可信度分三档：
 *   1) 用户在问答卡里明确回答的；
 *   2) 规划器写进验收的；
 *   3) 节点目标/标题里自带的。
 * 只采用"第一个能解析出范围的档位"，避免同一节点里不同口径互相打架。
 */
function charRangesFor(node: WorkNode, ctx: VerifyContext10): CharRange[] {
  const tiers: string[][] = [];
  const fromAnswers: string[] = [];
  for (const answer of ctx.requirements ?? []) {
    if (/(字|字符|汉字)/.test(answer.answer)) fromAnswers.push(answer.answer);
  }
  if (fromAnswers.length > 0) tiers.push(fromAnswers);
  tiers.push(node.acceptance.map((item) => item.text).filter((text) => /(字|字符|汉字)/.test(text)));
  tiers.push([node.title, node.goal].filter((text) => /(字|字符|汉字)/.test(text)));

  for (const tier of tiers) {
    const ranges: CharRange[] = [];
    for (const text of tier) {
      const parsed = readCharRange(text);
      if (!parsed) continue;
      if (ranges.some((item) => item.min === parsed.min && item.max === parsed.max)) continue;
      ranges.push(parsed);
    }
    if (ranges.length > 0) return ranges;
  }
  return [];
}

/** 把数字串拆成计数：300300300 这类连写按三位一组拆开，普通数字原样保留 */
function countsIn(value: unknown): number[] {
  const digits = String(value ?? '').match(/\d+/g) ?? [];
  const counts: number[] = [];
  for (const token of digits) {
    if (token.length > 3 && token.length % 3 === 0) {
      for (let index = 0; index < token.length; index += 3) counts.push(Number(token.slice(index, index + 3)));
    } else {
      counts.push(Number(token));
    }
  }
  return counts.filter((item) => Number.isFinite(item) && item > 0);
}

function formatRange(range: CharRange): string {
  return range.min === range.max ? `${range.min}` : `${range.min}–${range.max}`;
}

/**
 * 字数核验：用户明确要求的输出字数，必须由子代理在 facts 里给出实际计数。
 * facts 的键必须像"输出字数"；输入字数、区间本身、shell 元字符计数、上一轮数字都不能算。
 */
function requirementGaps(node: WorkNode, report: NodeReport, ctx: VerifyContext10): string[] {
  if (!charRelevant(node)) return [];
  const ranges = charRangesFor(node, ctx);
  if (ranges.length === 0) return [];

  const facts = report.facts ?? {};
  const keys = Object.keys(facts).filter((key) => {
    if (!/(han|cjk|汉字|字数|中文|正文|char|chars|character)/i.test(key)) return false;
    if (/(shell|command|meta|used|total|byte|bytes|input|输入|源文件|source|original|range|previous|txt|lines|limit|threshold)/i.test(key)) return false;
    return true;
  });
  const gaps: string[] = [];
  if (keys.length === 0) {
    for (const range of ranges) {
      gaps.push(`缺少字数证据：用户要求 ${formatRange(range)} 个中文字符，但交卷没有给出输出字数`);
    }
    return gaps;
  }

  const observed = keys.flatMap((key) => countsIn(facts[key]).map((value) => ({ key, value })));
  if (observed.length === 0) {
    for (const range of ranges) {
      gaps.push(`缺少字数证据：用户要求 ${formatRange(range)} 个中文字符，但计数不可解析`);
    }
    return gaps;
  }

  for (const range of ranges) {
    const bad = observed.filter((item) => item.value < range.min || item.value > range.max);
    if (bad.length > 0) {
      gaps.push(
        `字数不符：用户要求 ${formatRange(range)} 个中文字符，交卷报告为 ${bad
          .map((item) => `${item.key}=${item.value}`)
          .join(' / ')}`,
      );
    }
  }
  return gaps;
}

/* ───────────────────────── 主入口 ───────────────────────── */

/** 核验一个节点的交卷；返回 passed/gaps/checks */
export function verifyNode(node: WorkNode, report: NodeReport | null, ctx: VerifyContext10): VerifyOutcome {
  if (!report) {
    return { passed: false, checks: [], gaps: ['没有交卷'], evidenceOk: false };
  }

  const gaps: string[] = [];
  if (report.status !== 'done') gaps.push(`交卷状态不是 done（${report.status}）`);
  gaps.push(...acceptanceGaps(node, report));
  gaps.push(...artifactGaps(node, report, ctx));
  gaps.push(...deliverableGaps(node, ctx));
  gaps.push(...commandGaps(report));
  gaps.push(...readOnlyGaps(node, report, ctx));
  gaps.push(...requirementGaps(node, report, ctx));

  const unique = [...new Set(gaps)].slice(0, MAX_GAPS);
  return {
    passed: unique.length === 0,
    checks: report.checks,
    gaps: unique,
    evidenceOk: true,
  };
}

/** 只读：把相对路径安全地解析到 cwd 内；越界返回 null */
export function safePath(cwd: string, ref: string): string | null {
  const absolute = absoluteOf(cwd, ref);
  return insideCwd(cwd, absolute) ? absolute : null;
}

/** 只读：相对 cwd 的展示路径；越界时返回绝对路径 */
export function displayPath(cwd: string, absolute: string): string {
  const rel = relative(cwd, absolute);
  return rel && !rel.startsWith('..') ? rel : absolute;
}

export { existsSync };
