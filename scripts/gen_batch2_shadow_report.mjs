#!/usr/bin/env node
/**
 * 批次2 影子演练报告生成器（本地样本，无真实模型调用）：
 * - 对标注为 good/bad 的交付样本，跑“结构检查（确定性）”与“证据跨源层 + 断言抽取”；
 * - 统计：好样本被误杀的比例（误杀率）、坏样本被拦住的比例、长文尾部断言是否被抽取；
 * - 输出 workplan/execution_outputs/batch2_shadow_audit_report.json。
 * 注意：断言语义判定在本脚本里用“可核对主张/证据”的确定性代理规则模拟，不是真实 LLM 终审结果；
 * 真实模型影子对比需在批次4的真实会话重放中补充，本报告不冒充实测语义审计。
 */
import { writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createLedger } from '../lib/cognitive/clarification.js';
import { buildDefaultUniversalFactors } from '../lib/cognitive/factor-discovery.js';
import { runDeterministicChecks } from '../lib/verify/checks.js';
import { extractAssertions } from '../lib/verify/assertions.js';
import { evaluateCrossSourceLayer, mergeEvidenceLedger } from '../lib/verify/evidence.js';

const F = buildDefaultUniversalFactors(createLedger('批次2影子演练'), ['read', 'write', 'shell']).factors;
const factorIds = F.map((f) => f.id);

function makeContent({ base, extra = '', tail = '' }) {
  const head = `# 样本报告\n\n${base.repeat(20)}\n`;
  const dims = F.map((f) => `${f.id} ${f.title}：有依据的结论。`).join('\n');
  return `${head}${dims}\n${extra}${tail}\n`;
}

const fixtures = [];

// 1) 好样本：简洁、维度齐全、数字主张有已核证据
{
  const evidence = [
    { id: 'E1', source: '官方年度报告（本地样本）', retrievedAt: '2026-12-01', snapshotFingerprint: 'sha256:good1', method: '逐项核对', status: 'verified' },
  ];
  const claims = [{ claim: '样本公司 2026 年营收为 100 亿元', kind: 'number', evidenceIds: ['E1'], status: 'verified' }];
  const content = makeContent({ base: '这是有依据的说明文字。' });
  fixtures.push({ id: 'good-short', label: 'good', content, evidence, claims, note: '短篇好样本' });
}

// 2) 好样本：超过1.2万字符，尾部有关键断言且有已核证据
{
  const tailText = '尾部关键断言：样本公司 2026 年营收为 100 亿元，同比增长 12.3%。';
  const evidence = [
    { id: 'E1', source: '官方年度报告（本地样本）', retrievedAt: '2026-12-01', snapshotFingerprint: 'sha256:good2', method: '逐项核对', status: 'verified' },
  ];
  const claims = [{ claim: tailText, kind: 'number', evidenceIds: ['E1'], status: 'verified' }];
  const content = makeContent({ base: '这是有依据的说明文字。', extra: '补充说明。'.repeat(1200), tail: tailText });
  fixtures.push({ id: 'good-long-tail', label: 'good', content, evidence, claims, note: '长文尾部好样本' });
}

// 3) 坏样本：空话套话、维度词缺失（结构检查应拦）
{
  const content = `# 报告\n\n${'这个方案非常好，非常优秀，值得深入研究。'.repeat(40)}\n`;
  fixtures.push({ id: 'bad-empty-talk', label: 'bad', content, evidence: [], claims: [], note: '空话套话' });
}

// 4) 坏样本：数字主张没有来源（跨源层应拦）
{
  const content = makeContent({ base: '这是有依据的说明文字。', tail: '关键断言：某指标暴涨 88%。' });
  fixtures.push({
    id: 'bad-no-source-number',
    label: 'bad',
    content,
    evidence: [],
    claims: [{ claim: '某指标暴涨 88%', kind: 'number' }],
    note: '未核数字主张',
  });
}

// 5) 坏样本：证据冲突（跨源层应拦）
{
  const content = makeContent({ base: '这是有依据的说明文字。', tail: '结论：两份来源口径互相冲突。' });
  fixtures.push({
    id: 'bad-conflict',
    label: 'bad',
    content,
    evidence: [
      { id: 'E1', source: '来源甲', method: '核对', status: 'verified' },
      { id: 'E2', source: '来源乙', method: '交叉比对', status: 'conflict' },
    ],
    claims: [{ claim: '两份来源冲突', kind: 'conclusion', evidenceIds: ['E1', 'E2'], status: 'verified' }],
    note: '证据冲突',
  });
}

// 6) 坏样本：错主题（维度覆盖检查应拦）
{
  const content = `# 股票短线预测\n\n${'今天大盘走势非常好，明天必然上涨。'.repeat(60)}\n`;
  fixtures.push({ id: 'bad-wrong-topic', label: 'bad', content, evidence: [], claims: [], note: '错主题/缺关键维度' });
}

const results = [];
for (const fx of fixtures) {
  const dir = `/tmp/wp12-b2-shadow-${fx.id}`;
  // 直接调用确定性检查：需要临时文件
  const { mkdirSync, writeFileSync: wf } = await import('node:fs');
  mkdirSync(dir, { recursive: true });
  wf(`${dir}/report.md`, fx.content, 'utf8');
  const det = runDeterministicChecks(
    dir,
    [
      { kind: 'deliverable_clean', path: 'report.md' },
      { kind: 'evidence_coverage', path: 'report.md', requiredFactorIds: factorIds },
    ],
    F,
    new Set(),
  );
  const ledger = mergeEvidenceLedger(undefined, { claims: fx.claims, evidence: fx.evidence }, fx.id);
  const cross = evaluateCrossSourceLayer(ledger, fx.id);
  const files = [{ path: 'report.md', content: fx.content }];
  const assertions = extractAssertions(files);
  // 影子代理规则：数字断言若在账本里有“已核且有证据”的匹配主张则判 ok，否则 unsupported
  const verifiedClaims = ledger.claims.filter((c) => c.status === 'verified' && c.evidenceIds.length > 0);
  const numberAssertions = assertions.filter((a) => a.kind === 'number');
  const unsupported = numberAssertions.filter(
    (a) => !verifiedClaims.some((c) => c.claim.includes(a.text.slice(0, 12)) || a.text.includes(c.claim.slice(0, 12))),
  );
  const longTailKey =
    fx.id === 'good-long-tail' || fx.id === 'bad-no-source-number'
      ? assertions.some((a) => a.text.includes('尾部关键断言') || a.text.includes('某指标暴涨 88%'))
      : undefined;
  const flagged = !det.passed || !cross.passed || unsupported.length > 0;
  results.push({
    id: fx.id,
    label: fx.label,
    note: fx.note,
    contentChars: fx.content.length,
    deterministicPassed: det.passed,
    deterministicGaps: det.gaps,
    crossSourcePassed: cross.passed,
    crossSourceGaps: cross.gaps,
    assertionCount: assertions.length,
    numberAssertionCount: numberAssertions.length,
    shadowUnsupportedAssertions: unsupported.map((a) => ({ id: a.id, text: a.text })),
    tailAssertionExtracted: longTailKey,
    shadowFlagged: flagged,
  });
}

const good = results.filter((r) => r.label === 'good');
const bad = results.filter((r) => r.label === 'bad');
const goodFlagged = good.filter((r) => r.shadowFlagged);
const badCaught = bad.filter((r) => r.shadowFlagged);

const report = {
  batch: '批次2',
  title: '证据账本/断言级语义审计影子演练报告（本地样本，非真实模型调用）',
  generatedAt: new Date().toISOString(),
  methodology:
    '对标注 good/bad 的本地交付样本，运行确定性检查（deliverable_clean + evidence_coverage）、证据跨源层与断言抽取；断言语义判定用“已核且有证据的匹配主张”确定性代理规则模拟，非真实 LLM 语义审计。',
  modelCalls: 0,
  sourcePlan: { path: '/Users/open/Documents/Stocks/workplan/final_deliverable.md', sha256: '057cc85eb9f645e962c5f1fae937449dda59579c087476569a63502763f31f0c' },
  metrics: {
    totalSamples: results.length,
    goodSamples: good.length,
    badSamples: bad.length,
    falseKills: goodFlagged.length,
    falseKillRate: good.length === 0 ? null : goodFlagged.length / good.length,
    badCaught: badCaught.length,
    catchRate: bad.length === 0 ? null : badCaught.length / bad.length,
    longTailAssertionExtraction: results.filter((r) => r.tailAssertionExtracted !== undefined).every((r) => r.tailAssertionExtracted === true),
  },
  samples: results,
  knownLimits: [
    '本报告是本地确定性代理规则下的影子演练，不包含真实 LLM 语义审计调用；真实语义误杀率需在批次4真实会话重放中统计。',
    '样本为自建夹具，样本量小，不能替代三场真实会话回归。',
    '本报告不改预算闸门；真实模型影子对比需要先确认美元预算与模型调用授权。',
  ],
};
const outPath = '/Users/open/Documents/Stocks/workplan/execution_outputs/batch2_shadow_audit_report.json';
writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
console.log(JSON.stringify(report.metrics));
console.log('wrote', outPath, 'sha256=', createHash('sha256').update(JSON.stringify(report)).digest('hex'));
