import { createHash } from 'node:crypto';
import type {
  CriticGap,
  CriticReport,
  PlanV12,
  UnitRuntime,
} from '../core/types.js';
import { charterPromptBlock } from '../core/charter.js';

/**
 * 断言级语义审计（批次2）：
 * - 从交付文件全文抽取“数字 / 事实 / 推理 / 结论”类关键断言，记录偏移与上下文；
 * - 终审提示不再只截取开头 1.2 万/6 千字符，而是给全量断言索引 + 抽样原文，超长成品尾部断言同样进入审核；
 * - LLM 返回每条断言核对结果与整体结论；结果三态：semantic_audited / structure_only / unverified。
 */

export type AssertionKind = 'number' | 'fact' | 'reasoning' | 'conclusion' | 'other';

export interface ExtractedAssertion {
  readonly id: string;
  readonly kind: AssertionKind;
  readonly file: string;
  readonly offset: number;
  readonly text: string;
  readonly excerpt: string;
  readonly isKey: boolean;
}

export interface DeliverableFile {
  readonly path: string;
  readonly content: string;
  readonly truncated?: boolean;
}

/**
 * ⑦1 增量终审第一步：给成品文件盖“封条”（sha256 指纹）。
 * 比喻：封条没动就不拆箱重验——下次终审前先比对封条，内容没变就直接复用上次裁定，
 * 省下整轮终审模型费用。纯函数、确定性，便于单测。
 */
export function auditFileFingerprints(files: readonly DeliverableFile[]): Record<string, string> {
  const prints: Record<string, string> = {};
  for (const f of files) {
    if (!f.path || typeof f.content !== 'string') continue;
    prints[f.path] = createHash('sha256').update(f.content).digest('hex');
  }
  return prints;
}

/** ⑦1 比对新旧封条：路径集合与每份内容指纹完全一致，才算“封条没动”。 */
export function auditFingerprintsUnchanged(
  prev: Record<string, string> | undefined,
  curr: Record<string, string>,
): boolean {
  if (!prev) return false;
  const prevKeys = Object.keys(prev);
  if (prevKeys.length === 0 || prevKeys.length !== Object.keys(curr).length) return false;
  return prevKeys.every((k) => curr[k] === prev[k]);
}

/**
 * 哪些缺口必须让交付停在“未通过”：
 * - 预算/覆盖/通道/结构等系统缺口永远阻断；
 * - 内容缺口里，只有 defect 阻断；成品已如实披露的 disclosed 与纯建议 advice 只展示，不逼着返工。
 * 旧版响应没有 disposition 字段时按 defect 处理，保持严格。
 */
export function isBlockingCriticGap(gap: CriticGap): boolean {
  if (gap.kind === 'advice') return false;
  const isContentLike = gap.kind === undefined || gap.kind === 'content';
  if (isContentLike && (gap.disposition === 'disclosed' || gap.disposition === 'advice')) return false;
  return true;
}

/**
 * 多批终审/复核常会重复列出同一项已知情况。这里按“已核验披露编号 > 系统缺口 > 内容缺口 > 建议”
 * 合并同项，避免同一缺口重复计数或同时被叫作“已披露”和“必须修”。
 * 这不会把未通过变成通过：只有带真实编号和原文摘录的 disclosed 才会压过同一项的其它说法。
 */
export function mergeCriticGaps(gaps: readonly CriticGap[]): CriticGap[] {
  const rank = (g: CriticGap): number => {
    if (g.disposition === 'disclosed' && g.disclosedGapId) return 4;
    if (g.kind === 'coverage' || g.kind === 'channel' || g.kind === 'budget' || g.kind === 'structure') return 3;
    if (isBlockingCriticGap(g)) return 2;
    return 1;
  };
  const issueOf = (gap: CriticGap): string => gap.issue.replace(/\s+/g, ' ').trim();
  // 同一问题若已有一份通过“登记编号 + 原文摘录”核验的 disclosed，别批再把它叫
  // defect 只是口径不一致，不能让同一句话既“已披露”又“必须修”。
  const verifiedDisclosedIssues = new Set(
    gaps
      .filter((gap) => gap.disposition === 'disclosed' && gap.disclosedGapId)
      .map(issueOf),
  );
  const merged = new Map<string, CriticGap>();
  for (const gap of gaps) {
    const issue = issueOf(gap);
    if (gap.disposition !== 'disclosed' && verifiedDisclosedIssues.has(issue)) continue;
    const key = gap.disclosedGapId ? `d:${gap.disclosedGapId}` : `i:${issue}`;
    const existing = merged.get(key);
    if (!existing || rank(gap) > rank(existing)) merged.set(key, gap);
  }
  return [...merged.values()];
}

/**
 * ⑧2 双采样合议：两位医生各自独立看片，再会诊裁定。
 * - 只有两位都放行、且需要修的缺口清单完全一致时才放行；任何分歧未消都不放行（approved=false）；
 * - 已如实披露的缺口/纯建议不是“需要修的缺口”，不会制造假分歧；
 * - 缺口取并集：谁发现的缺口都不能丢；
 * - disagreements 逐条说明分歧点，供会诊摘要与质量账单（reviewerDisagreements）使用。
 */
export function reconcileDualSamples(
  first: { approved: boolean; gaps: readonly CriticGap[] },
  second: { approved: boolean; gaps: readonly CriticGap[] },
): { approved: boolean; gaps: CriticGap[]; disagreements: string[] } {
  const disagreements: string[] = [];
  if (first.approved !== second.approved) {
    disagreements.push(
      `两位终审对“是否放行”结论不一致（样本一=${first.approved ? '放行' : '不放行'}，样本二=${second.approved ? '放行' : '不放行'}）`,
    );
  }
  const firstIssues = new Set(first.gaps.filter(isBlockingCriticGap).map((g) => g.issue));
  const secondIssues = new Set(second.gaps.filter(isBlockingCriticGap).map((g) => g.issue));
  for (const issue of secondIssues) {
    if (!firstIssues.has(issue)) disagreements.push(`样本二额外发现缺口：${issue}`);
  }
  for (const issue of firstIssues) {
    if (!secondIssues.has(issue)) disagreements.push(`样本一发现、样本二未复现的缺口：${issue}`);
  }
  const merged: CriticGap[] = [];
  const seen = new Set<string>();
  for (const g of [...first.gaps, ...second.gaps]) {
    if (seen.has(g.issue)) continue;
    seen.add(g.issue);
    merged.push(g);
  }
  return {
    approved: first.approved && second.approved && disagreements.length === 0,
    gaps: merged,
    disagreements,
  };
}

const NUMBER_RE =
  /(?:[¥$€£]\s*\d|\d+(?:[.,]\d+)?\s*(?:%|％|倍|万|亿|元|美元|块|点|个|家|次|人|件|小时|分钟|token|tokens|M\b|B\b|K\b)|\b\d+\.\d+\b|\d+(?:\.\d+)?%)/i;
const CONCLUSION_RE =
  /(结论|因此|所以|预计|预测|建议|必须|证明|表明|等于|意味着|总之|综上|风险|增长|下降|上升|下跌|导致|原因|判断|核心|应当|应该|将会|必然)/;
const FACT_RE = /(根据|据.{0,8}(?:显示|数据|报告)|来源|检索|查询|官方|公告|新闻|发布|财报|年报|数据显示|实测|统计)/;
const REASONING_RE = /(因为|由于|从而|进而|一方面|另一方面|相比|对比|如果|假设|推断|说明)/;
const DELIM_RE = /[。！？!?；;\n]/;

function classify(segment: string): AssertionKind {
  if (NUMBER_RE.test(segment)) return 'number';
  if (CONCLUSION_RE.test(segment)) return 'conclusion';
  if (FACT_RE.test(segment)) return 'fact';
  if (REASONING_RE.test(segment)) return 'reasoning';
  return 'other';
}

function isJunk(segment: string): boolean {
  const t = segment.replace(/[\s#*\-`|>_:]/g, '');
  if (t.length < 6) return true;
  if (/^[\d.,%+\-\s]+$/.test(t)) return true;
  // markdown 表格分隔行 / 链接定义 / 纯代码符号
  if (/^[\-|:.\s]+$/.test(segment.trim())) return true;
  return false;
}

function clip(text: string, max: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
}

/**
 * HTML 成品里大量内容是 <style>/<script>/标签与 CSS 参数，不是读者要核对的事实断言；
 * 真实重放中发现一份 HTML 被抽出 1,285 条断言、其中大量是样式参数与服务端 82 批审阅。
 * 这里先清洗成读者可见文本，再抽断言（Markdown/JSON 不受影响）。
 */
function stripHtmlNoise(content: string): string {
  return content
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

/** 按句/行抽取单个文件的关键断言；偏移基于文本（HTML 为清洗后可见文本），便于回溯。 */
export function extractAssertionsFromContent(file: string, content: string): ExtractedAssertion[] {
  const readable = /\.(?:html?|xhtml)$/i.test(file) ? stripHtmlNoise(content) : content;
  const segments: Array<{ start: number; end: number; text: string }> = [];
  let start = 0;
  for (let i = 0; i < readable.length; i += 1) {
    if (DELIM_RE.test(readable[i] ?? '')) {
      const end = i + 1;
      segments.push({ start, end, text: readable.slice(start, end) });
      start = end;
    }
  }
  if (start < readable.length) {
    segments.push({ start, end: readable.length, text: readable.slice(start) });
  }

  const out: ExtractedAssertion[] = [];
  let seq = 0;
  for (const seg of segments) {
    const text = seg.text.trim();
    if (text.length === 0 || isJunk(text)) continue;
    const kind = classify(text);
    const key = kind !== 'other';
    // 上下文：前后各 60 字符，换行压成空格
    const ctxStart = Math.max(0, seg.start - 60);
    const ctxEnd = Math.min(readable.length, seg.end + 60);
    const excerpt = clip(readable.slice(ctxStart, ctxEnd), 320);
    seq += 1;
    out.push({
      id: `A${seq}`,
      kind,
      file,
      offset: seg.start,
      text: clip(text, 220),
      excerpt: clip(excerpt, 160),
      isKey: key,
    });
  }
  // 若全文没有可分类的“关键断言”，保留前 40 条普通句子，避免完全没有审核对象
  if (!out.some((a) => a.isKey)) {
    return out.slice(0, 40).map((a) => ({ ...a, isKey: true }));
  }
  return out.filter((a) => a.isKey);
}

export function extractAssertions(files: readonly DeliverableFile[]): ExtractedAssertion[] {
  const all: ExtractedAssertion[] = [];
  let seq = 0;
  for (const file of files) {
    const extracted = extractAssertionsFromContent(file.path, file.content);
    for (const item of extracted) {
      seq += 1;
      all.push({ ...item, id: `A${seq}` });
    }
  }
  return all;
}

/** 断言级终审提示：全量断言索引 + 原文抽样，不截断开头；保留原判定标记供既有解析器识别。 */
export function buildAssertionAuditPrompt(params: {
  readonly plan: PlanV12;
  readonly deliverableUnit: UnitRuntime;
  readonly files: readonly DeliverableFile[];
  readonly assertions: readonly ExtractedAssertion[];
  readonly evidenceSummary?: string;
  readonly batchNote?: string;
  /** 系统当前日期（YYYY-MM-DD），用于判断“数据/公告是否已发生”，避免裁判用训练截止日期误判未来。 */
  readonly today?: string;
  /**
   * 计划/步骤报告里已经如实登记的缺口。裁判若认为某个问题只是重复披露这些缺口，
   * 必须引用编号和成品原文摘录，程序会核对原文确实存在；否则仍按真实缺陷处理。
   */
  readonly knownDisclosedGaps?: readonly { readonly id: string; readonly text: string }[];
}): string {
  const {
    plan,
    deliverableUnit,
    files,
    assertions,
    evidenceSummary,
    batchNote,
    today,
    knownDisclosedGaps,
  } = params;
  const disclosedLines = (knownDisclosedGaps ?? []).map((g) => `- ${g.id}: ${g.text}`);
  const disclosedBlock =
    disclosedLines.length > 0
      ? [
          '【已经如实披露的缺口（只是提醒，不是错误）】',
          ...disclosedLines,
          '如果某个问题只是重复上面这些已披露缺口，且成品没有把它冒充成已核实事实，请把该 gap 的 disposition 设为 disclosed，并填 disclosedGapId 和成品里的 disclosureQuote（原文摘录）。',
          '只有真正的内容错误/新发现的无依据数字才设 disposition=defect；可选的改进建议设 advice。只有 defect 会阻断交付。',
          '',
        ]
      : [];
  const factorLines = plan.factors.map((f) => `- ${f.id} (${f.title}) [${f.axis}]`);
  const clauseLines = plan.ledger.mandatoryClauses.map((c) => `- ${c.id}: ${c.text}`);
  const fileBlocks = files.map(
    (f) =>
      `--- 文件：${f.path}（共 ${f.content.length} 字符${f.truncated ? '，超长已截断部分未纳入断言抽取，标为未验证' : ''}）---`,
  );
  const assertionLines =
    assertions.length === 0
      ? ['（未抽取到明确断言：请按全文内容判断是否真实覆盖需求与要素）']
      : assertions.map((a) => {
          const ctx = a.excerpt ? ` | 原文抽样：${a.excerpt}` : '';
          return `[${a.id}][${a.kind}] 偏移=${a.offset} | 断言：${a.text}${ctx}`;
        });

  return [
    '你是最终成品核对裁判。请拿着【用户融合需求】和【全方位要素清单】逐条对照【交付文件全文断言索引】与原文抽样。',
    '评判准则：',
    '1. 所有用户要求条款(C*)是否真实落地（不是空喊口号）？',
    '2. 所有核心分析维度(F*)是否都有实质分析、真实数据/来源或诚实的缺口披露？',
    '3. 是否存在未替换模板占位符、前后自相矛盾、空话套话、无来源的编造数字、或用猜测冒充实测的问题？',
    '4. 必须逐条核对下面列出的每一条关键断言（包括长文尾部），不得只看开头。',
    ...(today
      ? [
          `【核对基准日期】今天是 ${today}（系统时间，Asia/Shanghai）。请以此日期判断数据/公告/事件是否已发生或属于未来；不要用你的训练截止日期判断，也不要因不知道今天日期而把已公布数据当作未来数据。`,
        ]
      : []),
    '',
    '【用户融合需求条款】',
    clauseLines.join('\n'),
    '',
    charterPromptBlock(plan.charter),
    '',
    '【全方位要素清单】',
    factorLines.join('\n'),
    '',
    `【待审真正交付步骤】${deliverableUnit.spec.id} · ${deliverableUnit.spec.title}`,
    ...fileBlocks,
    '',
    ...(batchNote ? [batchNote] : []),
    ...(evidenceSummary ? ['【主张/证据账本摘要】', evidenceSummary, ''] : []),
    ...disclosedBlock,
    `【关键断言索引（共 ${assertions.length} 条）】`,
    ...assertionLines,
    '',
    '严格只输出一个 JSON 对象：',
    '{"approved":true,"summary":"大白话总结核对结果","gaps":[{"factorId":"F1","clauseId":"C1","issue":"缺口说明","patchInstruction":"原地补齐指引","disposition":"defect|disclosed|advice","disclosedGapId":"D1","disclosureQuote":"成品中已写明的原句"}],"assertions":[{"id":"A1","verdict":"ok|unsupported|wrong|unclear","reason":"一句话理由"}],"auditState":"semantic_audited"}',
    '规则：assertions 数组必须覆盖上面列出的每一个 [A*] 编号，每项给出 verdict；若某条断言无依据或错误，approved 必须为 false 并在 gaps 写明。',
    '规则：已如实披露的缺口不是内容错误，不得因为“查不到已写明”就判不通过，也不得把已披露缺口伪装成已证实数据；disclosed 必须给出上面清单里的 disclosedGapId 和成品原文摘录。',
  ].join('\n');
}

export interface AssertionVerdict {
  readonly id: string;
  readonly verdict: 'ok' | 'unsupported' | 'wrong' | 'unclear';
  readonly reason?: string;
}

export interface AssertionAuditSummary {
  readonly expectedIds: readonly string[];
  readonly auditedIds: readonly string[];
  readonly missingIds: readonly string[];
  readonly verdicts: readonly AssertionVerdict[];
  readonly allKeyAudited: boolean;
}

/** 宽容解析辅助：尽力把文本解析成 JSON 对象；失败返回 undefined，绝不抛错。 */
function tryParseObject(text: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(text) as unknown;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {
    // 有意吞掉：宽容解析的失败是正常路径，交由下一层兜底。
  }
  return undefined;
}

/**
 * 平衡花括号扫描：按“是否在字符串里”感知的方式抽出所有顶层 JSON 对象文本。
 * 相比旧的贪心正则 /\{[\s\S]*\}/（首个 { 到最后一个 }），它不会被前后缀散文或
 * 多个对象、尾部多余右括号带偏；输出被截断时的未闭合尾巴也会保留供补全层尝试。
 */
function balancedJsonCandidates(text: string): readonly string[] {
  const out: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
      continue;
    }
    if (ch === '}') {
      if (depth === 0) continue;
      depth -= 1;
      if (depth === 0 && start >= 0) {
        out.push(text.slice(start, i + 1));
        start = -1;
      }
    }
  }
  if (depth > 0 && start >= 0) out.push(text.slice(start));
  return out;
}

/** 终审返回常见的轻度 JSON 病：字符串外注释/尾逗号/全角标点，以及字符串内的裸换行。 */
function repairJsonText(text: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
        out += ch;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        out += ch;
        continue;
      }
      if (ch === '"') {
        inString = false;
        out += ch;
        continue;
      }
      // 字符串里的裸换行是非法 JSON：替换成空格，避免整包解析失败。
      out += ch === '\n' || ch === '\r' ? ' ' : ch;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i += 1;
      continue;
    }
    if (ch === '，') {
      out += ',';
      continue;
    }
    if (ch === '：') {
      out += ':';
      continue;
    }
    if (ch === '“' || ch === '”') {
      out += '"';
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j]!)) j += 1;
      // 尾逗号（下一个有效字符是 } 或 ]）是模型最常犯的非法 JSON，直接丢弃。
      if (text[j] === '}' || text[j] === ']') continue;
      out += ch;
      continue;
    }
    out += ch;
  }
  return out;
}

/** 给被截断的 JSON 补全悬空的字符串与括号，尽量抢救“差一点就完整”的终审返回。 */
function closeUnbalancedJson(text: string): string {
  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{' || ch === '[') stack.push(ch);
    else if (ch === '}' || ch === ']') stack.pop();
  }
  let out = text;
  if (inString) out += '"';
  for (let i = stack.length - 1; i >= 0; i -= 1) out += stack[i] === '{' ? '}' : ']';
  return out;
}

/**
 * 宽容 JSON 解析（①三层网）：
 * 1. 直接 JSON.parse（去 BOM/零宽字符后）；
 * 2. 剥掉 markdown 围栏与前后缀散文，再按平衡花括号扫描抽取候选对象；
 * 3. 对候选做常见病灶修补（注释/尾逗号/全角标点/字符串内裸换行）与截断补全后重试。
 * 含终审关键字段（assertions/approved）的候选优先，避免抓到正文里无关的 JSON 片段。
 */
export function parseJsonTolerant(rawText: string): Record<string, unknown> | undefined {
  if (typeof rawText !== 'string' || rawText.trim().length === 0) return undefined;
  const cleaned = rawText
    .replace(/^\uFEFF/, '')
    .replace(/[\u200b\u200c\u200d\u2060]/g, '')
    .trim();
  const direct = tryParseObject(cleaned);
  if (direct) return direct;
  const unfenced = cleaned.replace(/```[a-zA-Z0-9]*\s*\n?/g, '').replace(/```/g, '');
  const unfencedDirect = tryParseObject(unfenced.trim());
  if (unfencedDirect) return unfencedDirect;
  const candidates = balancedJsonCandidates(unfenced);
  const ranked = [...candidates].sort((a, b) => {
    const score = (s: string) => (s.includes('"assertions"') || s.includes('"approved"') ? 0 : 1);
    return score(a) - score(b) || b.length - a.length;
  });
  for (const candidate of ranked) {
    const parsed = tryParseObject(candidate);
    if (parsed) return parsed;
  }
  for (const candidate of ranked) {
    const parsed = tryParseObject(repairJsonText(candidate));
    if (parsed) return parsed;
  }
  for (const candidate of ranked) {
    const parsed = tryParseObject(closeUnbalancedJson(candidate));
    if (parsed) return parsed;
  }
  for (const candidate of ranked) {
    const parsed = tryParseObject(repairJsonText(closeUnbalancedJson(candidate)));
    if (parsed) return parsed;
    const repaired = tryParseObject(closeUnbalancedJson(repairJsonText(candidate)));
    if (repaired) return repaired;
  }
  return tryParseObject(repairJsonText(unfenced));
}

/** 解析断言级终审返回；同时给出“关键断言是否全部被审”的判定。 */
export function parseAssertionAudit(
  rawText: string,
  expectedIds: readonly string[],
  now = Date.now(),
  options: {
    /** 允许被认定为“已披露”的缺口编号；必须是计划/步骤报告里真实登记过的。 */
    readonly knownDisclosedGapIds?: readonly string[];
    /** 成品正文，用来核对 disclosureQuote 确实写过，避免模型随口说“已披露”。 */
    readonly deliverableText?: string;
  } = {},
): {
  readonly approved: boolean;
  readonly summary: string;
  readonly gaps: readonly CriticGap[];
  readonly stats: { audited: number; passed: number; anchored: number };
  readonly audit: AssertionAuditSummary;
  readonly channelFailure: boolean;
  readonly coverageIncomplete: boolean;
} {
  // ①宽容终审：三层网解析（直连 → 剥壳抽取 → 修补/补全兜底），替代旧的“一次正则+一次 JSON.parse”。
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = parseJsonTolerant(rawText);
  } catch {
    parsed = undefined;
  }
  // 只要返回了任意对象就当作审计结果会把 {"error":"rate limit"} 误认成“内容不通过”，
  // 进而让恢复流程重写本来正确的成品。必须至少带布尔 approved；否则属于通道/格式故障。
  if (parsed && typeof parsed.approved !== 'boolean') parsed = undefined;
  const approved = parsed ? parsed.approved === true : false;
  let summary =
    parsed && typeof parsed.summary === 'string' && parsed.summary.trim()
      ? parsed.summary.trim()
      : parsed
        ? approved
          ? '最终成品已按断言索引完成语义核对。'
          : '终审发现断言或其依据存在缺口。'
        : '终审返回无法解析，按未验证处理。';
  const gaps: CriticGap[] = [];
  const knownDisclosedIds = new Set(options.knownDisclosedGapIds ?? []);
  const deliverableText = (options.deliverableText ?? '').replace(/\s+/g, '');
  if (parsed && Array.isArray(parsed.gaps)) {
    for (const item of parsed.gaps) {
      if (!item || typeof item !== 'object') continue;
      const r = item as Record<string, unknown>;
      const issue = typeof r.issue === 'string' ? r.issue.trim() : '';
      if (!issue) continue;
      const rawDisposition = typeof r.disposition === 'string' ? r.disposition.trim() : '';
      const rawDisclosedGapId = typeof r.disclosedGapId === 'string' ? r.disclosedGapId.trim() : '';
      const rawDisclosureQuote = typeof r.disclosureQuote === 'string' ? r.disclosureQuote.trim() : '';
      let disposition: NonNullable<CriticGap['disposition']> = 'defect';
      let disclosedGapId: string | undefined;
      let disclosureQuote: string | undefined;
      if (rawDisposition === 'advice') {
        disposition = 'advice';
      } else if (rawDisposition === 'disclosed') {
        // 两道程序核验：编号必须确实登记过，摘录必须确实出现在成品里。
        // 只要有一道过不了，就退回 defect，不能让“我说已披露”成为免死金牌。
        const quoteKey = rawDisclosureQuote.replace(/\s+/g, '');
        const quoteFound = quoteKey.length > 0 && deliverableText.includes(quoteKey);
        if (rawDisclosedGapId && knownDisclosedIds.has(rawDisclosedGapId) && quoteFound) {
          disposition = 'disclosed';
          disclosedGapId = rawDisclosedGapId;
          disclosureQuote = rawDisclosureQuote;
        }
      }
      gaps.push({
        ...(typeof r.factorId === 'string'
          ? { factorId: r.factorId as NonNullable<CriticGap['factorId']> }
          : {}),
        ...(typeof r.clauseId === 'string' ? { clauseId: r.clauseId } : {}),
        issue,
        patchInstruction:
          typeof r.patchInstruction === 'string' && r.patchInstruction.trim()
            ? r.patchInstruction.trim()
            : '请在现有成品中补齐该断言的依据或更正表述。',
        disposition,
        ...(disclosedGapId ? { disclosedGapId } : {}),
        ...(disclosureQuote ? { disclosureQuote } : {}),
      });
    }
  }
  const verdicts: AssertionVerdict[] = [];
  const hasAssertionList = Boolean(parsed && Array.isArray(parsed.assertions));
  if (parsed && Array.isArray(parsed.assertions)) {
    for (const item of parsed.assertions) {
      if (!item || typeof item !== 'object') continue;
      const r = item as Record<string, unknown>;
      const id = typeof r.id === 'string' ? r.id.trim() : '';
      if (!id) continue;
      const rawVerdict = typeof r.verdict === 'string' ? r.verdict.trim() : '';
      const rawReason = typeof r.reason === 'string' && r.reason.trim() ? r.reason.trim() : undefined;
      let verdict: AssertionVerdict['verdict'] =
        rawVerdict === 'ok' || rawVerdict === 'unsupported' || rawVerdict === 'wrong' || rawVerdict === 'unclear'
          ? rawVerdict
          : 'unclear';
      // ⑧3 证据锚定：判“无依据/错误”却给不出依据出处 → 降级为存疑（unclear），
      // 结论必须注明出处页码；hasBadVerdict 含 unclear，硬门禁不会被绕过。
      let reason = rawReason;
      if ((verdict === 'unsupported' || verdict === 'wrong') && !reason) {
        verdict = 'unclear';
        reason = '（证据锚定缺失：未给出依据出处，按存疑处理）';
      }
      verdicts.push({
        id,
        verdict,
        ...(reason ? { reason } : {}),
      });
    }
  }
  const auditedSet = new Set(verdicts.map((v) => v.id));
  const expectedSet = new Set(expectedIds);
  const auditedIds = [...auditedSet].filter((id) => expectedSet.has(id));
  const missingIds = expectedIds.filter((id) => !auditedSet.has(id));
  const allKeyAudited = expectedIds.length > 0 ? missingIds.length === 0 : verdicts.length > 0;

  // LLM 标出有问题但未给 approved=false 时，兜底为不通过；缺审断言记为缺口。
  const hasBadVerdict = verdicts.some((v) => v.verdict === 'unsupported' || v.verdict === 'wrong' || v.verdict === 'unclear');
  if (!approved && gaps.length === 0) {
    gaps.push({
      kind: parsed ? 'content' : 'channel',
      issue: parsed ? '终审认为成品断言或其依据存在缺口' : '终审返回无法解析',
      patchInstruction: '请根据终审意见补齐依据或更正结论后再提交。',
    });
  }
  if (hasAssertionList && missingIds.length > 0) {
    gaps.push({
      kind: 'coverage',
      issue: `还有 ${missingIds.length} 条关键断言未被终审核对（${missingIds.slice(0, 8).join('、')}${missingIds.length > 8 ? '…' : ''}）`,
      patchInstruction: '成品保持原样；只重试这些漏审的断言，不得改写成品来掩盖覆盖率不足。',
    });
  }
  const channelFailure = !parsed;
  const coverageIncomplete = hasAssertionList && missingIds.length > 0;
  const blockingGaps = gaps.filter(isBlockingCriticGap);
  const finalApproved = Boolean(
    parsed && !hasBadVerdict && blockingGaps.length === 0 && !coverageIncomplete,
  );
  if (finalApproved && parsed && !approved) {
    summary = `终审只列出了已如实披露的缺口或建议项，没有指出需要修补的内容错误，按通过处理：${summary}`;
  }
  if (!finalApproved && parsed && approved) {
    summary =
      coverageIncomplete
        ? `逐条审阅只覆盖了 ${expectedIds.length - missingIds.length}/${expectedIds.length} 条断言，未审完，不得判通过：${summary}`
        : hasBadVerdict
          ? `终审同时给出了问题断言与“通过”，按未通过处理：${summary}`
          : `终审存在未解决的缺口，按未通过处理：${summary}`;
  }
  // ⑧ 质量账单原始计数：只统计落在预期清单内的裁定，交给上层聚合为比率。
  const inScopeVerdicts = verdicts.filter((v) => expectedSet.has(v.id));
  const stats = {
    audited: inScopeVerdicts.length,
    passed: inScopeVerdicts.filter((v) => v.verdict === 'ok').length,
    anchored: inScopeVerdicts.filter(
      (v) => typeof v.reason === 'string' && v.reason.trim().length > 0,
    ).length,
  };
  return {
    approved: finalApproved,
    summary,
    gaps,
    stats,
    audit: {
      expectedIds,
      auditedIds,
      missingIds,
      verdicts,
      allKeyAudited,
    },
    channelFailure,
    coverageIncomplete,
  };
}

/** 把断言级审计结果并入标准 CriticReport（保留既有字段兼容性）。 */
export function toCriticReport(params: {
  readonly unitId: UnitRuntime['spec']['id'];
  readonly parsed: ReturnType<typeof parseAssertionAudit>;
  readonly assertionCount: number;
  readonly now?: number;
}): CriticReport {
  const { unitId, parsed, assertionCount } = params;
  return {
    approved: parsed.approved,
    summary: parsed.summary,
    deliverableUnitId: unitId,
    gaps: parsed.gaps,
    checkedAt: params.now ?? Date.now(),
    auditState: parsed.audit.allKeyAudited && parsed.audit.expectedIds.length > 0 ? 'semantic_audited' : 'unverified',
    assertionCount,
    auditedAssertionIds: parsed.audit.auditedIds,
    ...(parsed.coverageIncomplete ? { auditIncomplete: true } : {}),
    ...(parsed.channelFailure ? { auditUnparsable: true } : {}),
    auditCoverage: {
      expected: parsed.audit.expectedIds.length,
      audited: parsed.audit.auditedIds.length,
      missing: parsed.audit.missingIds.length,
    },
  };
}

/** 终审三态的中文标签：任何“完成”状态旁都必须带它，避免把仅结构核对说成语义通过。 */
export function auditStateLabel(
  state: 'semantic_audited' | 'structure_only' | 'unverified' | undefined,
): string {
  if (state === 'semantic_audited') return '语义已审（逐条断言核对）';
  if (state === 'structure_only') return '仅结构核对（语义未验证）';
  return '未验证';
}
