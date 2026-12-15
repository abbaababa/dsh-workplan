import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createLedger } from '../lib/cognitive/clarification.js';
import { buildDefaultUniversalFactors } from '../lib/cognitive/factor-discovery.js';
import { compilePlanDraft } from '../lib/cognitive/planner.js';
import { createFoundationState } from '../lib/runtime/foundation.js';
import { executePlanLoop } from '../lib/runtime/scheduler.js';
import { defaultSettings, WorkplanStoreV12 } from '../lib/runtime/store.js';
import {
  buildAssertionAuditPrompt,
  extractAssertions,
  parseAssertionAudit,
} from '../lib/verify/assertions.js';
import {
  evaluateCrossSourceLayer,
  mergeEvidenceLedger,
} from '../lib/verify/evidence.js';

function makePlan({ cwd, planId, foundation }) {
  const ledger = createLedger('批次2验证夹具');
  const factors = buildDefaultUniversalFactors(ledger, ['read', 'write', 'shell']).factors;
  const fids = factors.map((f) => f.id);
  const clauseIds = ledger.mandatoryClauses.map((c) => c.id);
  const compiled = compilePlanDraft({
    planId,
    sessionId: `s-${planId}`,
    cwd,
    ledger,
    factors,
    availableCapabilities: ['read', 'write', 'shell'],
    settings: defaultSettings(),
    parsedUnits: [
      {
        id: 'U1',
        title: '资料整理',
        role: 'collect',
        dependsOn: [],
        capabilities: ['read', 'write'],
        outputs: ['a.md'],
        factorIds: [fids[0]],
        clauseIds,
        effort: 'low',
      },
      {
        id: 'U2',
        title: '交付成品',
        role: 'synthesize',
        dependsOn: ['U1'],
        capabilities: ['read', 'write'],
        outputs: ['report.md'],
        factorIds: fids,
        clauseIds,
        effort: 'high',
        deliverable: true,
      },
    ],
  });
  return { ...compiled, ...(foundation ? { foundation } : {}) };
}

function deliverableContent(plan, extra = '') {
  const dims = plan.factors.map((f) => `${f.id} ${f.title}：已逐项给出依据与结论。`).join('\n');
  return (
    '# 批次2验证报告\n\n' +
    '本报告逐条给出核对依据与结论，所有数字都来自已登记证据。\n'.repeat(20) +
    dims +
    '\n' +
    extra
  );
}

function makeRunner({ plan, reportU1 = {}, contentExtra = '' }) {
  return {
    reserveBinding: (p) => ({
      childId: 'child-b2',
      planId: p.planId,
      unitId: p.unitSpec.id,
      unitSpec: p.unitSpec,
      cwd: p.cwd,
      model: p.model,
      ...(p.wireEffort !== undefined ? { wireEffort: p.wireEffort } : {}),
      inTurnRejectCount: 0,
      postPassZeroGainScore: 0,
      seenPostPassInspections: new Set(),
      countedAssistantSeqs: new Set(),
      cumulativeUsage: { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      reportedUsage: { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    }),
    measureIncrementalUsage: () => null,
    disposeBinding: async () => {},
    async runUnit({ binding }) {
      const spec = binding.unitSpec;
      if (spec.id === 'U1') {
        writeFileSync(join(binding.cwd, 'a.md'), '资料整理结果，附核对结论。', 'utf8');
        const report = {
          summary: '资料整理完成',
          files: ['a.md'],
          facts: ['已整理'],
          gaps: [],
          coveredFactorIds: [...spec.factorIds],
          ...reportU1,
        };
        return { receipt: {}, report, outcome: { kind: 'reported', report } };
      }
      writeFileSync(join(binding.cwd, 'report.md'), deliverableContent(plan, contentExtra), 'utf8');
      const report = {
        summary: '成品已写完',
        files: ['report.md'],
        facts: ['已生成'],
        gaps: [],
        coveredFactorIds: [...spec.factorIds],
      };
      return { receipt: {}, report, outcome: { kind: 'reported', report } };
    },
    async continueUnit({ binding }) {
      const spec = binding.unitSpec;
      if (spec.id === 'U1') {
        const report = {
          summary: '资料整理完成',
          files: ['a.md'],
          facts: ['已整理'],
          gaps: [],
          coveredFactorIds: [...spec.factorIds],
          ...reportU1,
        };
        return report;
      }
      const report = {
        summary: '成品已写完',
        files: ['report.md'],
        facts: ['已生成'],
        gaps: [],
        coveredFactorIds: [...spec.factorIds],
      };
      return report;
    },
  };
}

function auditCriticCtx({ capture, verdictFor }) {
  return {
    tools: { register: () => () => {} },
    systemPrompt: { section: () => () => {}, context: () => () => {} },
    llm: {
      complete: async (req) => {
        if (typeof req.prompt === 'string' && req.prompt.includes('最终成品核对裁判')) {
          if (capture) capture.prompt = req.prompt;
          const ids = [...new Set(req.prompt.match(/\[A\d+\]/g) ?? [])].map((s) => s.slice(1, -1));
          const assertions = ids.map((id) => ({ id, verdict: verdictFor ? verdictFor(id) : 'ok' }));
          const approved = assertions.every((a) => a.verdict === 'ok');
          return {
            text: JSON.stringify({
              approved,
              summary: approved ? '全部断言已逐条核对' : '部分断言缺少依据',
              gaps: approved ? [] : [{ issue: '断言缺少依据', patchInstruction: '请补依据' }],
              assertions,
              auditState: 'semantic_audited',
            }),
          };
        }
        return { text: JSON.stringify({ approved: true, summary: '终审通过', gaps: [] }) };
      },
    },
  };
}

async function run({ dir, plan, runner, ctx }) {
  const store = new WorkplanStoreV12(join(dir, 'store'));
  store.savePlan(plan);
  let latest = plan;
  return executePlanLoop({
    ctx,
    parent: { id: 'root-b2', session: { id: 'root-b2', cwd: dir, header: {} } },
    initialPlan: plan,
    store,
    childRunner: runner,
    getSettings: () => store.loadSettings(),
    getPlanLatest: () => store.loadPlan(plan.id) ?? latest,
    setPlanLatest: (next) => {
      latest = next;
    },
    primaryModel: { provider: 'muse', model: 'x-model' },
    pacerOptions: { baseBackoffMs: 1, maxBackoffMs: 2 },
  });
}

test('批次2·断言级终审：超过1.2万字符的长文尾部关键断言也进入审核，且三态可判定', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-b2-long-'));
  try {
    const plan = makePlan({ cwd: dir, planId: 'wp12-b2-long' });
    const tail = '尾部关键断言：2026 年营收达到 987654 万元，同比增长 12.3%。';
    const runner = makeRunner({ plan, contentExtra: `\n${'补充说明文字。'.repeat(700)}\n${tail}\n` });
    const capture = {};
    const out = await run({ dir, plan, runner, ctx: auditCriticCtx({ capture }) });
    assert.match(capture.prompt ?? '', /987654/, '长文尾部的关键断言必须出现在终审提示中');
    assert.match(capture.prompt ?? '', /关键断言索引/);
    assert.equal(out.state, 'done');
    assert.equal(out.criticReport?.auditState, 'semantic_audited');
    assert.ok((out.criticReport?.assertionCount ?? 0) > 0);
    assert.equal(
      out.criticReport?.auditedAssertionIds?.length,
      out.criticReport?.assertionCount,
      '全部关键断言都应逐条核对',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('批次2·断言缺审/有错误结论时不得判通过', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-b2-reject-'));
  try {
    const plan = makePlan({ cwd: dir, planId: 'wp12-b2-reject' });
    const runner = makeRunner({ plan, contentExtra: '\n关键结论：市场份额必然达到 99%。\n' });
    const capture = {};
    const out = await run({
      dir,
      plan,
      runner,
      ctx: auditCriticCtx({ capture, verdictFor: (id) => (id === 'A1' ? 'unsupported' : 'ok') }),
    });
    assert.equal(out.criticReport?.approved, false);
    assert.equal(out.state, 'blocked');
    assert.ok(out.criticReport?.gaps.length > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('批次2·断言解析：缺审编号被记为缺口；旧格式（无 assertions 数组）保持兼容', () => {
  const expected = ['A1', 'A2'];
  const partial = parseAssertionAudit(
    JSON.stringify({ approved: true, summary: '部分', gaps: [], assertions: [{ id: 'A1', verdict: 'ok' }] }),
    expected,
  );
  assert.equal(partial.approved, false, '有断言未被核对时不得通过');
  assert.deepEqual(partial.audit.missingIds, ['A2']);
  assert.equal(partial.audit.allKeyAudited, false);
  assert.ok(partial.gaps.some((g) => g.issue.includes('A2')));

  const legacy = parseAssertionAudit(JSON.stringify({ approved: true, summary: '旧格式', gaps: [] }), expected);
  assert.equal(legacy.approved, true, '旧格式响应仍可解析，不因缺少 assertions 字段直接判失败');
  assert.equal(legacy.audit.allKeyAudited, false);
});

test('批次2·证据账本：主张不自证已核；冲突/无证据会被跨源层拦下', () => {
  const ledger = mergeEvidenceLedger(undefined, {
    evidence: [
      {
        id: 'E1',
        source: '官方年报 2026',
        retrievedAt: '2026-12-01',
        snapshotFingerprint: 'sha256:abc123',
        method: '下载原文逐项核对',
        status: 'verified',
      },
      { id: 'E2', source: '另一口径统计', method: '交叉比对', status: 'conflict' },
    ],
    claims: [
      { claim: '营收 100 亿元', kind: 'number', evidenceIds: ['E1'], status: 'verified' },
      { claim: '市场份额 20%', kind: 'number' },
      { claim: '自报已核但无证据', kind: 'fact', status: 'verified' },
      { claim: '两种口径冲突的结论', kind: 'conclusion', evidenceIds: ['E1', 'E2'], status: 'verified' },
      { claim: '引用了不存在的证据', kind: 'fact', evidenceIds: ['E404'] },
    ],
  }, 'U1');
  const byText = (t) => ledger.claims.find((c) => c.claim.includes(t));
  assert.equal(byText('营收 100 亿元').status, 'verified');
  assert.equal(byText('市场份额 20%').status, 'unverified');
  assert.equal(byText('自报已核但无证据').status, 'unverified', '无证据不能自证已核');
  assert.equal(byText('两种口径冲突').status, 'conflict');
  assert.equal(byText('引用了不存在').status, 'unverified');
  assert.equal(ledger.coverage.totalClaims, 5);
  assert.equal(ledger.coverage.verifiedClaims, 1);
  assert.equal(ledger.coverage.conflictClaims, 1);

  const cross = evaluateCrossSourceLayer(ledger, 'U1');
  assert.equal(cross.passed, false);
  assert.ok(cross.gaps.some((g) => g.includes('市场份额 20%')));
  assert.ok(cross.gaps.some((g) => g.includes('冲突')));
  assert.ok(cross.gaps.some((g) => g.includes('E404')));

  // 只有“已核且有证据”的主张时，跨源层通过
  const clean = mergeEvidenceLedger(undefined, {
    evidence: [{ id: 'E9', source: '官网', retrievedAt: '2026-12-15', method: '核对', status: 'verified' }],
    claims: [{ claim: '官网公告日期为 2026-12-15', kind: 'fact', evidenceIds: ['E9'], status: 'verified' }],
  }, 'U1');
  assert.equal(evaluateCrossSourceLayer(clean, 'U1').passed, true);
});

test('批次2·未核数字主张进入子步骤验收缺口并被拦下', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-b2-claim-'));
  try {
    const plan = makePlan({ cwd: dir, planId: 'wp12-b2-claim' });
    const runner = makeRunner({
      plan,
      reportU1: { claims: [{ claim: '据称某指标将暴涨 88%', kind: 'number' }] },
    });
    const out = await run({ dir, plan, runner, ctx: auditCriticCtx({}) });
    assert.equal(out.state, 'blocked');
    const u1 = out.units.find((u) => u.spec.id === 'U1');
    assert.equal(u1?.state, 'blocked');
    assert.ok((u1?.verifyResult?.gaps ?? []).some((g) => g.includes('88%') || g.includes('数字主张')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('批次2·开关关闭可回退旧行为：不做证据跨源拦截、终审退回旧预览提示', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-b2-off-'));
  try {
    const base = makePlan({ cwd: dir, planId: 'wp12-b2-off' });
    const foundation = createFoundationState({
      settings: { ...defaultSettings().foundation, evidenceLedger: false, assertionAudit: false },
      storeRootDir: join(dir, 'store'),
      planId: base.id,
    });
    const plan = { ...base, foundation };
    const runner = makeRunner({
      plan,
      reportU1: { claims: [{ claim: '未核数字也应放行（开关关闭）', kind: 'number' }] },
    });
    const capture = {};
    const out = await run({ dir, plan, runner, ctx: auditCriticCtx({ capture }) });
    assert.equal(out.state, 'done', '关闭证据账本/断言终审后应回落旧行为');
    assert.equal(out.units.find((u) => u.spec.id === 'U1')?.state, 'done');
    assert.equal((capture.prompt ?? '').includes('关键断言索引'), false, '关闭后应使用旧的头部预览终审提示');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('批次2·断言级终审分批：长成品超过 30 条断言时分批审阅，全部断言都能被覆盖', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-b2-batch-'));
  try {
    const plan = makePlan({ cwd: dir, planId: 'wp12-b2-batch' });
    const lines = Array.from({ length: 45 }, (_, i) => `关键结论：第 ${i + 1} 项指标预计增长 ${(i % 9) + 1}%。`);
    const runner = makeRunner({ plan, contentExtra: `\n${lines.join('\n')}\n` });
    let calls = 0;
    const ctx = {
      tools: { register: () => () => {} },
      systemPrompt: { section: () => () => {}, context: () => () => {} },
      llm: {
        complete: async (req) => {
          if (typeof req.prompt === 'string' && req.prompt.includes('最终成品核对裁判')) {
            calls += 1;
            const ids = [...new Set(req.prompt.match(/\[A\d+\]/g) ?? [])].map((x) => x.slice(1, -1));
            return {
              text: JSON.stringify({
                approved: true,
                summary: '本批断言已逐条核对',
                gaps: [],
                assertions: ids.map((id) => ({ id, verdict: 'ok' })),
                auditState: 'semantic_audited',
              }),
            };
          }
          return { text: '{}' };
        },
      },
    };
    const out = await run({ dir, plan, runner, ctx });
    assert.equal(out.state, 'done');
    assert.ok(calls >= 2, `断言较多时应分批调用终审，实际调用 ${calls} 次`);
    assert.ok((out.criticReport?.assertionCount ?? 0) > 30);
    assert.equal(out.criticReport?.auditState, 'semantic_audited');
    assert.equal(out.criticReport?.auditedAssertionIds?.length, out.criticReport?.assertionCount);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('批次2·断言抽取忽略 HTML 样式/脚本与标签，只审读者可见文本（避免数百条 CSS 断言）', async () => {
  const html = [
    '<!doctype html><html><head><style>.x{color:#fff;font-size:13px;margin:0}</style></head>',
    '<body><script>const a = 1.25; console.log(a);</script>',
    '<h1>2026 年 12 月 16 日报告</h1>',
    '<p>根据官方公告，收盘价为 15.18 元，预计下周上涨 12%。</p>',
    '<p>风险提示：本报告不是投资建议。</p></body></html>',
  ].join('\n');
  const assertions = extractAssertions([{ path: 'report.html', content: html }]);
  assert.ok(assertions.length > 0 && assertions.length < 12, `HTML 断言应大幅减少，实际 ${assertions.length}`);
  assert.ok(!assertions.some((a) => /color:|font-size|margin:|const a/.test(a.text)), 'CSS/脚本不得进入断言');
  assert.ok(assertions.some((a) => a.text.includes('15.18')), '读者可见的关键数字断言仍需保留');
});

test('批次2·终审提示带系统当前日期，避免把已公布数据误判成未来数据', () => {
  const prompt = buildAssertionAuditPrompt({
    plan: { factors: [], ledger: { mandatoryClauses: [] } },
    deliverableUnit: { spec: { id: 'U1', title: '说明' } },
    files: [{ path: 'report.md', content: '正文' }],
    assertions: [],
    today: '2026-12-15',
  });
  assert.match(prompt, /今天是 2026-12-15/);
  assert.match(prompt, /不要用你的训练截止日期/);
});

test('批次2·终审分批中每批前检查美元预算：第一批把余额花穿后不再发后续批次，计划暂停', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-b2-batch-budget-'));
  try {
    const plan = makePlan({ cwd: dir, planId: 'wp12-b2-batch-budget' });
    const lines = Array.from({ length: 20 }, (_, i) => `关键结论：第 ${i + 1} 项指标预计增长 ${(i % 9) + 1}%。`);
    const runner = makeRunner({ plan, contentExtra: `\n${lines.join('\n')}\n` });
    let calls = 0;
    const base = auditCriticCtx({});
    const ctx = {
      ...base,
      llm: {
        complete: async (req) => {
          if (typeof req.prompt === 'string' && req.prompt.includes('最终成品核对裁判')) {
            calls += 1;
            const ids = [...new Set(req.prompt.match(/\[A\d+\]/g) ?? [])].map((s) => s.slice(1, -1));
            return {
              text: JSON.stringify({
                approved: true,
                summary: '本批通过',
                gaps: [],
                assertions: ids.map((id) => ({ id, verdict: 'ok' })),
                auditState: 'semantic_audited',
              }),
              // $1.7M 输出 token ≈ US$2.04，第一批判完就已超过 US$2 上限
              usage: { inputTokens: 1000, outputTokens: 1_700_000, cacheReadTokens: 0, cacheWriteTokens: 0 },
            };
          }
          return base.llm.complete(req);
        },
      },
    };
    const out = await run({ dir, plan, runner, ctx });
    assert.equal(out.state, 'paused_budget', '第一批花穿后应暂停等待预算决定');
    assert.equal(calls, 1, '超预算后不得再发下一批终审');
    assert.equal(out.criticReport?.pausedByBudget, true);
    assert.equal(out.budget?.pausedByLimit, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('批次2·终审单个批次返回无法解析时自动拆半重试，不因一次坏返回卡死整次终审', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-b2-retry-'));
  try {
    const plan = makePlan({ cwd: dir, planId: 'wp12-b2-retry' });
    const lines = Array.from({ length: 20 }, (_, i) => `关键结论：第 ${i + 1} 项指标预计增长 ${(i % 9) + 1}%。`);
    const runner = makeRunner({ plan, contentExtra: `\n${lines.join('\n')}\n` });
    let calls = 0;
    let capture;
    const base = auditCriticCtx({ capture: { get prompt() { return capture; }, set prompt(v) { capture = v; } } });
    const ctx = {
      ...base,
      llm: {
        complete: async (req) => {
          if (typeof req.prompt === 'string' && req.prompt.includes('最终成品核对裁判')) {
            calls += 1;
            if (calls === 1) return { text: '模型这次没有返回 JSON，只有一段说明。' };
            const ids = [...new Set(req.prompt.match(/\[A\d+\]/g) ?? [])].map((s) => s.slice(1, -1));
            return {
              text: JSON.stringify({
                approved: true,
                summary: '拆分后逐条核对通过',
                gaps: [],
                assertions: ids.map((id) => ({ id, verdict: 'ok' })),
                auditState: 'semantic_audited',
              }),
            };
          }
          return base.llm.complete(req);
        },
      },
    };
    const out = await run({ dir, plan, runner, ctx });
    assert.equal(out.state, 'done');
    assert.equal(out.criticReport?.auditState, 'semantic_audited');
    assert.equal(out.criticReport?.auditedAssertionIds?.length, out.criticReport?.assertionCount);
    assert.ok(calls >= 4, '首批应拆半重试并继续其余批次');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
