import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createLedger } from '../lib/cognitive/clarification.js';
import { buildDefaultUniversalFactors } from '../lib/cognitive/factor-discovery.js';
import { compilePlanDraft } from '../lib/cognitive/planner.js';
import { createFoundationState } from '../lib/runtime/foundation.js';
import { executePlanLoop } from '../lib/runtime/scheduler.js';
import { defaultSettings, WorkplanStoreV12 } from '../lib/runtime/store.js';

function makeIsolatedPlan(dir, planId, marker) {
  const ledger = createLedger(`并发隔离测试 ${planId}`);
  const factors = buildDefaultUniversalFactors(ledger, ['read', 'write', 'shell']).factors;
  const fids = factors.map((f) => f.id);
  const clauseIds = ledger.mandatoryClauses.map((c) => c.id);
  const compiled = compilePlanDraft({
    planId,
    sessionId: `s-${planId}`,
    cwd: join(dir, 'origin'),
    ledger,
    factors,
    availableCapabilities: ['read', 'write', 'shell'],
    settings: defaultSettings(),
    parsedUnits: [
      { id: 'U1', title: '资料整理', role: 'collect', dependsOn: [], capabilities: ['read', 'write'], outputs: ['a.md'], factorIds: [fids[0]], clauseIds, effort: 'low' },
      { id: 'U2', title: '交付成品', role: 'synthesize', dependsOn: ['U1'], capabilities: ['read', 'write'], outputs: ['report.md'], factorIds: fids, clauseIds, effort: 'high', deliverable: true },
    ],
  });
  const foundation = createFoundationState({
    settings: { ...defaultSettings().foundation, planIsolation: 'isolated' },
    storeRootDir: join(dir, 'store'),
    planId,
  });
  const plan = { ...compiled, cwd: foundation.workspaceDir, foundation };
  return { plan, marker };
}

function makeRunner(plan, marker) {
  const runner = {
    reserveBinding: (p) => ({
      childId: `child-${p.unitSpec.id}-${plan.id}`,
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
    measureIncrementalUsage: () => null,
    disposeBinding: async () => {},
    async runUnit({ binding }) {
      const spec = binding.unitSpec;
      const content =
        spec.outputs[0] === 'report.md'
          ? `# ${marker} 成品\n\n${'有依据的说明文字。'.repeat(30)}\n${plan.factors.map((f) => `${f.id} ${f.title}：已给出结论。`).join('\n')}\n`
          : `${marker} 的整理资料`;
      writeFileSync(join(binding.cwd, spec.outputs[0]), content, 'utf8');
      const report = { summary: `${marker} 完成`, files: [...spec.outputs], facts: ['已生成'], gaps: [], coveredFactorIds: [...spec.factorIds] };
      return { receipt: {}, report, outcome: { kind: 'reported', report } };
    },
    async continueUnit({ binding }) {
      const spec = binding.unitSpec;
      return { summary: `${marker} 修补完成`, files: [...spec.outputs], facts: [], gaps: [], coveredFactorIds: [...spec.factorIds] };
    },
  };
  return runner;
}

function ctxFor() {
  return {
    tools: { register: () => () => {} },
    systemPrompt: { section: () => () => {}, context: () => () => {} },
    llm: {
      complete: async (req) => {
        if (typeof req.prompt === 'string' && req.prompt.includes('最终成品核对裁判')) {
          const ids = [...new Set(req.prompt.match(/\[A\d+\]/g) ?? [])].map((s) => s.slice(1, -1));
          return {
            text: JSON.stringify({
              approved: true,
              summary: '全部断言已逐条核对',
              gaps: [],
              assertions: ids.map((id) => ({ id, verdict: 'ok', reason: '依据：正文' })),
              auditState: 'semantic_audited',
            }),
          };
        }
        return { text: '{}' };
      },
    },
  };
}

async function runOne({ dir, plan, marker }) {
  const store = new WorkplanStoreV12(join(dir, 'store', plan.id));
  store.savePlan(plan);
  let latest = plan;
  const out = await executePlanLoop({
    ctx: ctxFor(),
    parent: { id: `root-${plan.id}`, session: { id: `root-${plan.id}`, cwd: plan.cwd, header: {} } },
    initialPlan: plan,
    store,
    childRunner: makeRunner(plan, marker),
    getSettings: () => store.loadSettings(),
    getPlanLatest: () => store.loadPlan(plan.id) ?? latest,
    setPlanLatest: (next) => {
      latest = next;
    },
    primaryModel: { provider: 'muse', model: 'x-model' },
    pacerOptions: { baseBackoffMs: 1, maxBackoffMs: 2 },
  });
  return out;
}

test('RT-03 污染：两个计划并发运行、写同名产物（a.md/report.md）时互不覆盖、各自可查', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-rt03-'));
  try {
    const a = makeIsolatedPlan(dir, 'wp12-rt03-a', '计划甲');
    const b = makeIsolatedPlan(dir, 'wp12-rt03-b', '计划乙');
    assert.notEqual(a.plan.cwd, b.plan.cwd, '两个计划必须使用各自独立工作目录');

    const [outA, outB] = await Promise.all([
      runOne({ dir, plan: a.plan, marker: '计划甲' }),
      runOne({ dir, plan: b.plan, marker: '计划乙' }),
    ]);
    assert.equal(outA.state, 'done');
    assert.equal(outB.state, 'done');

    const reportA = readFileSync(join(a.plan.cwd, 'report.md'), 'utf8');
    const reportB = readFileSync(join(b.plan.cwd, 'report.md'), 'utf8');
    assert.match(reportA, /计划甲/);
    assert.equal(reportA.includes('计划乙'), false, '计划甲产物不得混入计划乙内容');
    assert.match(reportB, /计划乙/);
    assert.equal(reportB.includes('计划甲'), false, '计划乙产物不得混入计划甲内容');

    const artA = outA.foundation?.artifacts.find((x) => x.relPath === 'report.md');
    const artB = outB.foundation?.artifacts.find((x) => x.relPath === 'report.md');
    assert.ok(artA && artB, '每个计划都应留下自己的产物来源记录');
    assert.equal(artA.planId, 'wp12-rt03-a');
    assert.equal(artB.planId, 'wp12-rt03-b');
    assert.notEqual(artA.sha256, artB.sha256);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
