import type {
  CriticGap,
  CriticReport,
  EvidenceLedger,
  PlanV12,
  QualityCard,
} from '../core/types.js';

const TOPIC_GROUPS: readonly { readonly key: string; readonly label: string; readonly re: RegExp }[] = [
  {
    key: 'price_history',
    label: '历史价格/波动资料',
    re: /(k线|k 线|日k|前复权|历史(?:价格|行情|波动|走势|交易|数据)|波动率|历史波动|日σ|日内振幅)/i,
  },
  {
    key: 'financial',
    label: '财报/财务数据',
    re: /(财报|年报|季报|财务数据|营收|净利润|毛利率|估值)/i,
  },
  {
    key: 'capital_flow',
    label: '资金流/融资数据',
    re: /(资金流|主力资金|融资融券|两融|北向资金)/i,
  },
  {
    key: 'announcement',
    label: '公告/新闻资料',
    re: /(公告|新闻|研报|监管信息|政策文件)/i,
  },
];

function stripHtml(content: string): string {
  return content
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, '\n')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

function normalizeBlock(text: string): string {
  return text.replace(/\s+/g, '').replace(/[。；;，,、.!?！？]/g, '').trim();
}

function readableTexts(files: readonly { readonly path: string; readonly content: string }[]): string[] {
  return files.map((f) => (/\.(?:html?|xhtml)$/i.test(f.path) ? stripHtml(f.content) : f.content));
}

function sentencesOf(text: string): string[] {
  return text
    .split(/[。！？!?；;\n]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function evidenceCorpus(plan: PlanV12): { readonly entries: { readonly id: string; readonly text: string }[]; readonly claims: string[] } {
  const ledger: EvidenceLedger | undefined = plan.evidenceLedger;
  const items = (ledger?.items ?? []).map((item) => ({
    id: item.id,
    text: `${item.source} ${item.method}${item.snapshotFingerprint ? ` ${item.snapshotFingerprint}` : ''}`,
  }));
  const claims = [
    ...(ledger?.claims ?? []).map((c) => c.claim),
    ...plan.blackboard.flatMap((b) => b.facts),
  ];
  return { entries: items, claims };
}

function dataContradictions(plan: PlanV12, texts: readonly string[]): string[] {
  const { entries, claims } = evidenceCorpus(plan);
  const evidenceText = [...entries.map((e) => e.text), ...claims].join('\n');
  const findings: string[] = [];
  const negativeRe =
    /(?:没有|缺少|缺乏|暂无|未提供|未获取|无法获取|拿不到|未获得|无)[^。！？；;\n]{0,50}(?:数据|资料|记录|信息|行情|k线|k 线|波动|财报|公告|资金流)/i;
  for (const text of texts) {
    for (const sentence of sentencesOf(text)) {
      if (!negativeRe.test(sentence)) continue;
      for (const group of TOPIC_GROUPS) {
        if (!group.re.test(sentence) || !group.re.test(evidenceText)) continue;
        const sourceIds = entries.filter((e) => group.re.test(e.text)).map((e) => e.id).slice(0, 3);
        const claimSample = claims.find((c) => group.re.test(c));
        findings.push(
          `终稿声称缺少「${group.label}」，但证据账本已经取到${sourceIds.length ? `（${sourceIds.join('、')}）` : ''}${claimSample ? `：${claimSample.slice(0, 80)}` : ''}。请要么使用它，要么写清楚为何不用。`,
        );
      }
    }
  }
  return [...new Set(findings)];
}

function repetitionCount(texts: readonly string[]): { readonly repeated: number; readonly examples: string[] } {
  const counts = new Map<string, { count: number; sample: string }>();
  for (const text of texts) {
    const blocks = [
      ...text.split(/\n{2,}/),
      ...sentencesOf(text).filter((s) => s.length >= 24),
    ];
    for (const block of blocks) {
      const key = normalizeBlock(block);
      if (key.length < 24) continue;
      const entry = counts.get(key) ?? { count: 0, sample: block.trim().slice(0, 90) };
      entry.count += 1;
      counts.set(key, entry);
    }
  }
  const repeated = [...counts.values()].filter((v) => v.count >= 4);
  return {
    repeated: repeated.reduce((sum, v) => sum + (v.count - 1), 0),
    examples: repeated.slice(0, 3).map((v) => `「${v.sample}」重复 ${v.count} 次`),
  };
}

/** 生成一份诚实、可展示的质量卡；硬阻断只收抵赖账本已有数据的说法。 */
export function evaluateQualityCard(params: {
  readonly plan: PlanV12;
  readonly files: readonly { readonly path: string; readonly content: string }[];
  readonly independentReview: QualityCard['independentReview'];
  readonly now?: number;
}): QualityCard {
  const texts = readableTexts(params.files);
  const blockers = dataContradictions(params.plan, texts);
  const advisories: string[] = [];
  const repetition = repetitionCount(texts);
  if (repetition.repeated > 0) {
    advisories.push(`发现成段重复 ${repetition.repeated} 处：${repetition.examples.join('；')}。建议合并成一处，不靠堆篇幅。`);
  }
  let internalLabelWarnings = 0;
  for (const text of texts) {
    if (/分析维度\s*[：:]?\s*F\d/.test(text) || /F\d\s*[–—~至到-]\s*F\d/.test(text)) {
      internalLabelWarnings += 1;
    }
  }
  if (internalLabelWarnings > 0) {
    blockers.push('面向读者的正文里出现了“分析维度 F1–F5”这类内部编号；必须换成读者能看懂的名称，不能把内部工程编号交给用户。');
  }
  const allText = texts.join('\n');
  if (/(蒙特卡洛|蒙特卡罗|概率模拟)/.test(allText) && !/(假设|敏感性|情景对照|失效条件)/.test(allText)) {
    blockers.push('文中使用了概率模拟，但没有说明样本期、参数、假设和敏感性对照；定量结论缺少这些前提，不能按通过交付。');
  }
  const referenced = new Set(params.plan.evidenceLedger?.claims.flatMap((c) => c.evidenceIds) ?? []);
  const orphanEvidence = (params.plan.evidenceLedger?.items ?? []).filter((e) => !referenced.has(e.id));
  if (orphanEvidence.length > 0) {
    advisories.push(`有 ${orphanEvidence.length} 条已取得证据没有在主张里标明用途：${orphanEvidence.slice(0, 4).map((e) => e.id).join('、')}。请说明它去了哪里。`);
  }
  return {
    checkedAt: params.now ?? Date.now(),
    blockers: [...new Set(blockers)],
    advisories,
    dataUse: blockers.length > 0 ? 'contradiction' : 'consistent',
    repetitionWarnings: repetition.repeated,
    internalLabelWarnings,
    independentReview: params.independentReview,
  };
}

/**
 * 用户确认“带缺口交付”的资格检查。
 * 只有真正做完语义终审、剩下的都是内容/结构缺口时才允许用户做这个决定；
 * 终审通道失败、漏审、预算未审完，都属于“还不知道质量”，不能伪装成已知缺口交付。
 */
export function acceptGapsEligibility(plan: PlanV12): {
  readonly ok: boolean;
  readonly reason?: string;
  readonly gaps: readonly string[];
} {
  const report = plan.criticReport;
  if (!report) {
    return { ok: false, reason: '还没有完成终审，不能跳过质量门交付。', gaps: [] };
  }
  if (report.approved) {
    return { ok: false, reason: '这次终审已经通过，不需要选择带缺口交付。', gaps: [] };
  }
  if (report.auditUnparsable) {
    return { ok: false, reason: '终审没有给出可解析的结论，质量仍未知；请先重新终审。', gaps: [] };
  }
  if (report.pausedByBudget) {
    return { ok: false, reason: '语义终审因工作额度不足没有做完，不能把未审当成已知缺口交付。', gaps: [] };
  }
  if (report.auditState !== 'semantic_audited' || report.auditIncomplete) {
    return { ok: false, reason: '必需断言还没有全部审完，必须先完成核验，不能带缺口交付。', gaps: [] };
  }
  if (report.gaps.some((g) => g.kind === 'coverage' || g.kind === 'channel' || g.kind === 'budget')) {
    return { ok: false, reason: '仍存在审计覆盖、通道或预算缺口，质量尚未核验完成。', gaps: [] };
  }
  const gaps = [...new Set(report.gaps.map((g) => g.issue).filter((s) => s.trim().length > 0))];
  if (gaps.length === 0) {
    return { ok: false, reason: '没有可确认的具体缺口。', gaps: [] };
  }
  if (!plan.units.some((u) => u.spec.deliverable)) {
    return { ok: false, reason: '这份计划没有登记最终成品，无法执行交付确认。', gaps: [] };
  }
  return { ok: true, gaps };
}

/** 把质量卡硬阻断并入终审结果；建议项只作为卡片展示，不再无限追加修复命令。 */
export function applyQualityCard(report: CriticReport, card: QualityCard): CriticReport {
  if (card.blockers.length === 0) {
    return { ...report, qualityCard: card };
  }
  const gaps: CriticGap[] = [
    ...report.gaps,
    ...card.blockers.map((issue) => ({
      kind: 'content' as const,
      issue,
      patchInstruction: '请核对证据账本：要么把已有数据真正用于分析，要么说明为何不用；不得在终稿里说成没有。',
    })),
  ];
  return {
    ...report,
    approved: false,
    gaps,
    qualityCard: card,
    summary: `${report.summary}｜质量校准发现 ${card.blockers.length} 处数据使用矛盾，按未通过处理。`,
  };
}
