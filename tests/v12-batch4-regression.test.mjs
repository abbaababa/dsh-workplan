import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createLedger } from '../lib/cognitive/clarification.js';
import { buildDefaultUniversalFactors } from '../lib/cognitive/factor-discovery.js';
import { compilePlanDraft } from '../lib/cognitive/planner.js';
import { resolveUnitModel } from '../lib/economy/routing.js';
import { runDeterministicChecks } from '../lib/verify/checks.js';
import { executePlanLoop } from '../lib/runtime/scheduler.js';
import { defaultSettings, WorkplanStoreV12 } from '../lib/runtime/store.js';

function factorFixture() {
  const ledger = createLedger('RT-04 返修预算测试');
  const factors = buildDefaultUniversalFactors(ledger, ['read', 'write', 'shell']).factors;
  return { ledger, factors };
}

test('RT-02 错误主题：字数够、但全篇是旧主题的旧文件不能通过要素覆盖检查', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-rt02-'));
  try {
    const { factors } = factorFixture();
    const oldReport = `# 旧股票报告\n\n${'今天大盘上涨，成交量放大，资金流入明显。'.repeat(80)}\n`;
    writeFileSync(join(dir, 'report.md'), oldReport, 'utf8');
    const wrong = runDeterministicChecks(
      dir,
      [{ kind: 'evidence_coverage', path: 'report.md', requiredFactorIds: factors.map((f) => f.id) }],
      factors,
      new Set(),
    );
    assert.equal(wrong.passed, false, '旧主题文件不应因字数够而通过要素覆盖检查');
    assert.ok(wrong.gaps.some((g) => g.includes('关键分析维度')));

    const goodReport = factors.map((f) => `${f.id} ${f.title}：本主题的实质分析与依据。`).join('\n');
    writeFileSync(join(dir, 'report.md'), goodReport, 'utf8');
    const right = runDeterministicChecks(
      dir,
      [{ kind: 'evidence_coverage', path: 'report.md', requiredFactorIds: factors.map((f) => f.id) }],
      factors,
      new Set(),
    );
    assert.equal(right.passed, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RT-04 返修前预检：已花 + 返修预留超过美元上限时，暂停而不是继续返修花钱', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-rt04-'));
  try {
    const { ledger, factors } = factorFixture();
    const fids = factors.map((f) => f.id);
    const compiled = compilePlanDraft({
      planId: 'wp12-rt04',
      sessionId: 's-rt04',
      cwd: dir,
      ledger,
      factors,
      availableCapabilities: ['read', 'write', 'shell'],
      settings: defaultSettings(),
      parsedUnits: [
        { id: 'U1', title: '资料整理', role: 'collect', dependsOn: [], capabilities: ['read', 'write'], outputs: ['a.md'], factorIds: [fids[0]], clauseIds: ['C1'], effort: 'low' },
        { id: 'U2', title: '交付成品', role: 'synthesize', dependsOn: ['U1'], capabilities: ['read', 'write'], outputs: ['report.md'], factorIds: fids, clauseIds: ['C1'], effort: 'high', deliverable: true },
      ],
    });
    // 未知单价（保守上界约 $0.467/次预留）；上限 $0.50；U1 花 $0.10 后返修预检将超限
    const legacyBudget = { ...compiled.budget, limitTokens: 15_000, autoMilestone: false, usdLimit: 0.5 };
    delete legacyBudget.smartBudget;
    delete legacyBudget.totalLimitTokens;
    const plan = {
      ...compiled,
      // 工作额度只给 1.5 万 token：首次派发时够用，U1 用量入账后就会在返修前触到真实上限。
      budget: legacyBudget,
      foundation: {
        switches: defaultSettings().foundation,
        effortMode: 'adaptive',
        userModelPolicy: {
          provider: 'mystery',
          model: 'mystery-model',
          userSelectedEffort: 'high',
          mainEffort: 'high',
          ceilingEffort: 'high',
          effortSource: 'user-selected',
          capturedAt: Date.now(),
          capturedFrom: 'test',
        },
        subtaskEfforts: [],
        clarificationLog: [],
        artifacts: [],
      },
    };
    const store = new WorkplanStoreV12(join(dir, 'store'));
    store.savePlan(plan);
    let latest = plan;
    let continueCalled = false;
    let measuredOnce = false;
    const runner = {
      reserveBinding: (p) => {
        const binding = {
          childId: 'child-rt04',
          planId: p.planId,
          unitId: p.unitSpec.id,
          unitSpec: p.unitSpec,
          cwd: p.cwd,
          model: p.model,
          inTurnRejectCount: 0,
          postPassZeroGainScore: 0,
          seenPostPassInspections: new Set(),
          countedAssistantSeqs: new Set(),
          cumulativeUsage: { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
          reportedUsage: { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
        return binding;
      },
      measureIncrementalUsage: () => {
        if (measuredOnce) return null;
        measuredOnce = true;
        // 20,000 未命中输入 × $5/M = $0.10
        return { requests: 1, inputTokens: 20_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
      },
      disposeBinding: async () => {},
      async runUnit({ binding }) {
        // 不写 a.md，确定性检查失败 → 进入返修循环
        const report = { summary: '初稿未完成', files: ['a.md'], facts: [], gaps: [], coveredFactorIds: ['F1'] };
        return { receipt: {}, report, outcome: { kind: 'reported', report } };
      },
      async continueUnit() {
        continueCalled = true;
        return { summary: 'x', files: ['a.md'], facts: [], gaps: [], coveredFactorIds: ['F1'] };
      },
    };
    const ctx = {
      tools: { register: () => () => {} },
      systemPrompt: { section: () => () => {}, context: () => () => {} },
      llm: {
        resolveModelInfo: async (provider, id) => ({
          provider,
          id,
          reasoning: { efforts: ['off', 'low', 'medium', 'high', 'xhigh', 'max'].map((e) => ({ id: e })) },
        }),
      },
    };
    const out = await executePlanLoop({
      ctx,
      parent: { id: 'root-rt04', session: { id: 'root-rt04', cwd: dir, header: {} } },
      initialPlan: plan,
      store,
      childRunner: runner,
      getSettings: () => store.loadSettings(),
      getPlanLatest: () => store.loadPlan(plan.id) ?? latest,
      setPlanLatest: (next) => {
        latest = next;
      },
      primaryModel: { provider: 'mystery', model: 'mystery-model' },
      pacerOptions: { baseBackoffMs: 1, maxBackoffMs: 2 },
    });
    assert.equal(out.state, 'paused_budget');
    assert.equal(continueCalled, false, '返修预检不过时不得继续调用模型花钱');
    assert.match(out.budget.pausedReason ?? '', /工作额度|上限/);
    assert.equal(out.budget.usdLimit, 0.5, '旧美元记录保留，但不参与暂停');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RT-10 授权门：未授权智能路由时即使配了副手也只走主模型；授权且有有效目录模型才按角色切换', async () => {
  const primary = { provider: 'deepseek', model: 'deepseek-chat' };
  const sidekick = {
    enabled: true,
    lightModel: { provider: 'deepseek', model: 'deepseek-lite' },
    verifyModel: { provider: 'deepseek', model: 'deepseek-verify' },
  };
  const catalog = {
    isModelInCatalog: (provider, model) => provider === 'deepseek' && ['deepseek-lite', 'deepseek-verify'].includes(model),
  };
  const blocked = await resolveUnitModel('collect', primary, sidekick, catalog, false);
  assert.equal(blocked.isSidekick, false, '未授权时不得因副手配置而换模型');
  assert.equal(blocked.model, 'deepseek-chat');

  const allowedCollect = await resolveUnitModel('collect', primary, sidekick, catalog, true);
  assert.equal(allowedCollect.isSidekick, true);
  assert.equal(allowedCollect.model, 'deepseek-lite');
  const allowedVerify = await resolveUnitModel('verify', primary, sidekick, catalog, true);
  assert.equal(allowedVerify.model, 'deepseek-verify');

  const rejected = await resolveUnitModel(
    'collect',
    primary,
    sidekick,
    { isModelInCatalog: () => false },
    true,
  );
  assert.equal(rejected.isSidekick, false, '目录校验不通过时必须回落主模型');
});
