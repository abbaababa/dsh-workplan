import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createLedger } from '../lib/cognitive/clarification.js';
import { buildDefaultUniversalFactors } from '../lib/cognitive/factor-discovery.js';
import { compilePlanDraft } from '../lib/cognitive/planner.js';
import { recordPlanUsage } from '../lib/economy/ledger.js';
import {
  computeUsdCost,
  DEEPSEEK_PEAK_PRICE,
  UNKNOWN_PRICE_UPPER_BOUND,
} from '../lib/economy/pricing.js';
import { checkUsdBudgetGate, describeUsdBudget, estimateSpentUsd } from '../lib/economy/usd-budget.js';
import { executePlanLoop } from '../lib/runtime/scheduler.js';
import { defaultSettings, WorkplanStoreV12 } from '../lib/runtime/store.js';

const usage = (over = {}) => ({
  requests: 1,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  billedTokens: 0,
  ...over,
});

test('批次3·价格函数：覆盖未命中/缓存读/缓存写/输出/长上下文阶梯/平台费/固定费，未知价标 estimated', () => {
  const ds = computeUsdCost(
    usage({ inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 1_000_000 }),
    DEEPSEEK_PEAK_PRICE,
  );
  // 0.3 + 1.2 + 0.006 = 1.506
  assert.equal(ds.usd, 1.506);
  assert.equal(ds.known, true);
  assert.equal(ds.estimated, false);
  assert.equal(ds.breakdown.inputMissUsd, 0.3);
  assert.equal(ds.breakdown.cacheReadUsd, 0.006);
  assert.equal(ds.breakdown.outputUsd, 1.2);

  const unknown = computeUsdCost(
    usage({ inputTokens: 100_000, outputTokens: 10_000 }),
    UNKNOWN_PRICE_UPPER_BOUND,
  );
  // 0.5 + 0.15 = 0.65；平台费 5.5% = 0.03575 → 0.68575
  assert.equal(unknown.usd, 0.68575);
  assert.equal(unknown.estimated, true);
  assert.equal(unknown.known, false);

  const tiered = {
    specId: 'synthetic-tiered',
    known: true,
    currency: 'USD',
    priceBasis: 'peak-conservative',
    source: '测试夹具',
    capturedAt: '2026-12-15',
    perMillion: { inputCacheMiss: 1, inputCacheHit: 0.1, output: 2 },
    platformFeeRate: 0.1,
    perRequestUsd: 0.001,
    perToolCallUsd: 0.002,
    perMediaUnitUsd: 0.003,
    longContextTiers: [
      { aboveInputTokens: 1000, inputCacheMiss: 3, inputCacheHit: 0.3, output: 6 },
    ],
  };
  const tier = computeUsdCost(
    usage({ requests: 1, inputTokens: 2000, outputTokens: 1000 }),
    tiered,
    { toolCalls: 2, mediaUnits: 1 },
  );
  // 2000/1e6*3=0.006 + 1000/1e6*6=0.006 → subtotal 0.012；平台费 0.0012；
  // 固定费 0.001 + 2*0.002 + 1*0.003 = 0.008；总 0.0212
  assert.equal(tier.appliedTier, 0);
  assert.equal(tier.usd, 0.0212);
  assert.equal(tier.breakdown.fixedFeesUsd, 0.008);
  assert.equal(tier.breakdown.platformFeeUsd, 0.0012);
});

function planWith(cwd, planId, usdLimit = 2) {
  const ledger = createLedger('批次3预算夹具');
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
      { id: 'U1', title: '资料整理', role: 'collect', dependsOn: [], capabilities: ['read', 'write'], outputs: ['a.md'], factorIds: [fids[0]], clauseIds, effort: 'low' },
      { id: 'U2', title: '交付成品', role: 'synthesize', dependsOn: ['U1'], capabilities: ['read', 'write'], outputs: ['report.md'], factorIds: fids, clauseIds, effort: 'high', deliverable: true },
    ],
  });
  return {
    ...compiled,
    budget: { ...compiled.budget, limitTokens: 10_000_000, usdLimit },
    foundation: {
      switches: defaultSettings().foundation,
      effortMode: 'adaptive',
      userModelPolicy: {
        provider: 'deepseek',
        model: 'deepseek-chat',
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
}

test('批次3·美元预算预检：未知单价用保守上界并标 estimated；超过上限不通过；80% 有提醒', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-b3-gate-'));
  try {
    const base = planWith(dir, 'wp12-b3-gate', 2);
    let plan = base;
    const gate0 = checkUsdBudgetGate(plan, { phase: 'unit-dispatch' });
    assert.equal(gate0.ok, true);
    assert.equal(gate0.estimated, false);

    // DeepSeek 已知价：花到 80% 触发提醒（预留仍在限内）
    plan = recordPlanUsage(base, { requests: 1, inputTokens: 0, outputTokens: 1_500_000, cacheReadTokens: 0, cacheWriteTokens: 0 });
    // 1.5M output * $1.2/M = $1.8；reserve ≈ 64k*0.3/M + 8192*1.2/M ≈ 0.0290；合计 1.829 <= 2
    const gateSpike = checkUsdBudgetGate(plan, { phase: 'unit-dispatch' });
    assert.equal(gateSpike.ok, true);
    assert.ok(gateSpike.spentUsd > 1.79 && gateSpike.spentUsd < 1.81);
    assert.match(gateSpike.spikeNotice ?? '', /80%|已达到/);

    // 再花一点导致超限：不通过并给出暂停说明
    plan = recordPlanUsage(plan, { requests: 1, inputTokens: 0, outputTokens: 300_000, cacheReadTokens: 0, cacheWriteTokens: 0 });
    const gateOver = checkUsdBudgetGate(plan, { phase: 'unit-dispatch' });
    assert.equal(gateOver.ok, false);
    assert.match(gateOver.notice ?? '', /美元预算预检未通过|暂停/);

    // 未知单价模型：用保守上界估算并标 estimated
    const unknownPlan = {
      ...base,
      foundation: {
        ...base.foundation,
        userModelPolicy: { ...base.foundation.userModelPolicy, provider: 'mystery', model: 'mystery-x' },
      },
    };
    const est = estimateSpentUsd(unknownPlan, { provider: 'mystery', model: 'mystery-x' });
    assert.equal(est.estimated, true);
    assert.equal(est.specId, UNKNOWN_PRICE_UPPER_BOUND.specId);
    assert.match(describeUsdBudget(unknownPlan), /未知单价|保守上界/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeRunner(plan, { heavyOnU2 = false } = {}) {
  const bindingByChild = new Map();
  return {
    reserveBinding: (p) => {
      const binding = {
        childId: `child-${p.unitSpec.id}`,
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
      };
      bindingByChild.set(binding.childId, binding);
      return binding;
    },
    measureIncrementalUsage: (_ctx, childId) => {
      if (!heavyOnU2 || childId !== 'child-U2') return null;
      if (bindingByChild.get(childId)?.lastMeasuredUsage) return null;
      const b = bindingByChild.get(childId);
      if (b) b.lastMeasuredUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, requestsRecorded: 1 };
      // 2M output × $1.2/M = $2.4，超过 US$2 上限
      return usage({ requests: 1, outputTokens: 2_000_000, billedTokens: 2_000_000 });
    },
    disposeBinding: async () => {},
    async runUnit({ binding }) {
      const spec = binding.unitSpec;
      const content = spec.outputs[0] === 'report.md'
        ? `# 成品\n\n${'有依据的说明文字。'.repeat(30)}\n${plan.factors.map((f) => `${f.id} ${f.title}：已给出结论。`).join('\n')}\n`
        : '资料整理结果。';
      writeFileSync(join(binding.cwd, spec.outputs[0]), content, 'utf8');
      const report = {
        summary: '完成',
        files: [...spec.outputs],
        facts: ['已生成'],
        gaps: [],
        coveredFactorIds: [...spec.factorIds],
      };
      return { receipt: {}, report, outcome: { kind: 'reported', report } };
    },
    async continueUnit({ binding }) {
      const spec = binding.unitSpec;
      const report = { summary: '完成', files: [...spec.outputs], facts: [], gaps: [], coveredFactorIds: [...spec.factorIds] };
      return report;
    },
  };
}

async function runPlan({ dir, plan, runner, ctx }) {
  const store = new WorkplanStoreV12(join(dir, 'store'));
  store.savePlan(plan);
  let latest = plan;
  return executePlanLoop({
    ctx,
    parent: { id: 'root-b3', session: { id: 'root-b3', cwd: dir, header: {} } },
    initialPlan: plan,
    store,
    childRunner: runner,
    getSettings: () => store.loadSettings(),
    getPlanLatest: () => store.loadPlan(plan.id) ?? latest,
    setPlanLatest: (next) => {
      latest = next;
    },
    primaryModel: { provider: 'deepseek', model: 'deepseek-chat' },
    pacerOptions: { baseBackoffMs: 1, maxBackoffMs: 2 },
  });
}

function baseCtx() {
  return {
    tools: { register: () => () => {} },
    systemPrompt: { section: () => () => {}, context: () => () => {} },
    llm: {
      resolveModelInfo: async (provider, id) => ({
        provider,
        id,
        reasoning: { efforts: ['off', 'low', 'medium', 'high', 'xhigh', 'max'].map((e) => ({ id: e })), defaultEffort: 'high' },
      }),
      complete: async (req) => {
        // 终审本身必须能走通；这里仍守住“派发或预算预检失败时不得乱调模型”。
        if (typeof req.prompt === 'string' && req.prompt.includes('最终成品核对裁判')) {
          const ids = [...new Set(req.prompt.match(/\[A\d+\]/g) ?? [])].map((s) => s.slice(1, -1));
          return {
            text: JSON.stringify({
              approved: true,
              summary: '本批通过',
              gaps: [],
              assertions: ids.map((id) => ({ id, verdict: 'ok', reason: '与证据一致' })),
              auditState: 'semantic_audited',
            }),
          };
        }
        throw new Error('预算预检未通过时不应调用 LLM');
      },
    },
  };
}

test('批次3·派发预检只按 token 工作额度：旧美元记录不再叫停，子步骤照常派发', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-b3-dispatch-'));
  try {
    const plan = planWith(dir, 'wp12-b3-dispatch', 0.01);
    const runner = makeRunner(plan);
    const out = await runPlan({ dir, plan, runner, ctx: baseCtx() });
    assert.equal(out.state, 'done');
    assert.equal(out.budget.usdLimit, 0.01, '旧美元记录必须原样保留，只作为历史展示');
    assert.equal(out.units[0].state, 'done', '旧美元记录不再阻止派发');
    assert.equal(out.events.some((e) => e.kind === 'budget_paused'), false, '不得因美元估价暂停');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('批次3·终审前只按 token 工作额度：旧美元记录不再阻断语义终审', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-b3-critic-'));
  try {
    const base = planWith(dir, 'wp12-b3-critic', 2);
    const legacyBudget = { ...base.budget, usdLimit: 2 };
    delete legacyBudget.smartBudget;
    delete legacyBudget.totalLimitTokens;
    const plan = { ...base, budget: legacyBudget };
    const runner = makeRunner(plan, { heavyOnU2: true });
    const out = await runPlan({ dir, plan, runner, ctx: baseCtx() });
    assert.equal(out.state, 'done');
    assert.equal(out.budget.usdLimit, 2, '旧美元记录仍然保留');
    assert.notEqual(out.criticReport?.pausedByBudget, true, '不得因美元估算阻断终审');
    assert.equal(out.units.find((u) => u.spec.id === 'U1')?.state, 'done');
    assert.equal(out.units.find((u) => u.spec.id === 'U2')?.state, 'done');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('批次3·新计划默认不再带美元上限，显式保留的旧美元上限仍可按兼容规则查看', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-b3-compat-'));
  try {
    const plan = planWith(dir, 'wp12-b3-compat', 2);
    assert.equal(defaultSettings().usdLimitPerTask, undefined);
    assert.equal(plan.budget.usdLimit, 2);
    const legacy = { ...plan, budget: { limitTokens: plan.budget.limitTokens, pausedByLimit: false } };
    const gateLegacy = checkUsdBudgetGate(legacy, { phase: 'unit-dispatch' });
    assert.equal(gateLegacy.ok, true);
    assert.equal(gateLegacy.limitUsd, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('批次3·token 工作额度是唯一硬闸门：旧美元记录不能把超额 token 变成仅提醒', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-b3-soft-'));
  try {
    const base = planWith(dir, 'wp12-b3-soft', 2);
    const legacyBudget = { ...base.budget, limitTokens: 10_000, autoMilestone: false };
    delete legacyBudget.smartBudget;
    delete legacyBudget.totalLimitTokens;
    const plan = {
      ...base,
      budget: legacyBudget,
      usage: {
        ...base.usage,
        requests: 1,
        inputTokens: 10_000,
        outputTokens: 0,
        billedTokens: 10_000,
      },
    };
    const runner = makeRunner(plan);
    const ctx = baseCtx();
    ctx.llm.complete = async (req) => {
      if (typeof req.prompt === 'string' && req.prompt.includes('最终成品核对裁判')) {
        return { text: JSON.stringify({ approved: true, summary: '通过', gaps: [] }) };
      }
      return { text: '{}' };
    };
    const out = await runPlan({ dir, plan, runner, ctx });
    assert.equal(out.state, 'paused_budget', 'token 工作额度已满就必须暂停，不能被旧美元记录放行');
    assert.equal(out.budget.usdLimit, 2, '旧美元记录仍在，但不参与判断');
    assert.match(out.budget.pausedReason ?? '', /工作额度|上限/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('批次3·子步骤运行中实时工作体力监控：中途超出 token 工作额度会中断并暂停，子步骤回到待执行可续跑', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-b3-live-'));
  try {
    const basePlan = planWith(dir, 'wp12-b3-live', 0.5);
    const plan = { ...basePlan, budget: { ...basePlan.budget, limitTokens: 500_000 } };
    let measured = false;
    let interrupted = null;
    const bindingChild = 'child-b3-live';
    const runner = {
      reserveBinding: (p) => ({
        childId: bindingChild,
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
      }),
      measureIncrementalUsage: () => {
        if (measured) return null;
        measured = true;
        // 1M 输出 token × $1.2/M = $1.2 > US$0.5 上限
        return { requests: 1, inputTokens: 0, outputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0 };
      },
      disposeBinding: async () => {},
      async runUnit({ binding }) {
        await new Promise((r) => setTimeout(r, 90));
        const spec = binding.unitSpec;
        const report = { summary: '迟到报告', files: [...spec.outputs], facts: [], gaps: [], coveredFactorIds: [...spec.factorIds] };
        return { receipt: {}, report, outcome: { kind: 'reported', report } };
      },
      async continueUnit() {
        return { summary: '', files: [], facts: [], gaps: [], coveredFactorIds: [] };
      },
    };
    const ctx = baseCtx();
    ctx.subagents = {
      interrupt: (childId) => {
        interrupted = childId;
      },
    };
    const store = new WorkplanStoreV12(join(dir, 'store'));
    store.savePlan(plan);
    let latest = plan;
    const out = await executePlanLoop({
      ctx,
      parent: { id: 'root-b3-live', session: { id: 'root-b3-live', cwd: dir, header: {} } },
      initialPlan: plan,
      store,
      childRunner: runner,
      getSettings: () => store.loadSettings(),
      getPlanLatest: () => store.loadPlan(plan.id) ?? latest,
      setPlanLatest: (next) => {
        latest = next;
      },
      primaryModel: { provider: 'deepseek', model: 'deepseek-chat' },
      pacerOptions: { baseBackoffMs: 1, maxBackoffMs: 2 },
      liveBudgetPollMs: 20,
    });
    assert.equal(out.state, 'paused_budget');
    assert.match(out.budget.pausedReason ?? '', /工作额度|上限/);
    assert.equal(interrupted, bindingChild, '超限时应尝试中断运行中的子步骤');
    assert.equal(out.units[0].state, 'pending', '被中断的子步骤应回到 pending，便于恢复后重跑');
    assert.ok(out.events.some((e) => e.reason === '子步骤运行中达到 token 工作额度上限'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
