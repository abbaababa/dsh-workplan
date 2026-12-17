import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createLedger } from '../lib/cognitive/clarification.js';
import { buildDefaultUniversalFactors } from '../lib/cognitive/factor-discovery.js';
import { compilePlanDraft } from '../lib/cognitive/planner.js';
import { executePlanLoop } from '../lib/runtime/scheduler.js';
import { defaultSettings, WorkplanStoreV12 } from '../lib/runtime/store.js';

function makePlan({ cwd, planId }) {
  const ledger = createLedger('测试任务：需要多步研究并产出报告');
  const factors = buildDefaultUniversalFactors(ledger, ['read', 'write', 'shell']).factors;
  const fids = factors.map((f) => f.id);
  const clauseIds = ledger.mandatoryClauses.map((c) => c.id);
  return compilePlanDraft({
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
}

function deliverableContent(plan) {
  const dims = plan.factors.map((f) => `${f.title}：已逐项给出依据与结论。`).join('\n');
  return [
    '# 测试报告',
    '2026 年营收为 100 亿元，同比增长 12.3%。',
    '样本来自公开年报，口径与时间已登记。',
    dims,
    '结论只覆盖已核实范围，没有把推测写成实测。',
  ].join('\n');
}

function makeRunner(plan) {
  const bindingBase = (p) => ({
    childId: 'child-scheduler-test',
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
  });
  return {
    reserveBinding: bindingBase,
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
        };
        return { receipt: {}, report, outcome: { kind: 'reported', report } };
      }
      writeFileSync(join(binding.cwd, 'report.md'), deliverableContent(plan), 'utf8');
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
      const report = {
        summary: '按缺口再改了一版',
        files: ['report.md'],
        facts: ['已改写'],
        gaps: [],
        coveredFactorIds: [...spec.factorIds],
      };
      return report;
    },
  };
}

function criticCtx(answer) {
  return {
    tools: { register: () => () => {} },
    systemPrompt: { section: () => () => {}, context: () => () => {} },
    llm: {
      complete: async (req) => {
        if (typeof req.prompt === 'string' && req.prompt.includes('最终成品核对裁判')) {
          const ids = [...new Set(req.prompt.match(/\[A\d+\]/g) ?? [])].map((s) => s.slice(1, -1));
          return { text: answer(ids) };
        }
        return { text: JSON.stringify({ approved: true, summary: '普通步骤完成', gaps: [] }) };
      },
    },
  };
}

async function run({ dir, plan, runner, ctx, hooks }) {
  const store = new WorkplanStoreV12(join(dir, 'store'));
  // 这些调度回归用例验证的是原有的严格双采样行为；显式选择 always，
  // 不把“默认智能审核只审一遍”的新行为混进来。智能审核由新测试单独覆盖。
  store.saveSettings({ ...store.loadSettings(), auditReviewMode: 'always' });
  store.savePlan(plan);
  let latest = plan;
  return executePlanLoop({
    ctx,
    parent: { id: 'root-scheduler', session: { id: `s-${plan.id}`, cwd: dir, header: {} } },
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
    ...(hooks ? { hooks } : {}),
  });
}

test('终审不撒谎：同一缺口连续两轮无减少就自动停，最多只修两轮', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-noprogress-'));
  try {
    const plan = makePlan({ cwd: dir, planId: 'wp12-noprogress' });
    const runner = makeRunner(plan);
    const ctx = criticCtx((ids) =>
      JSON.stringify({
        approved: false,
        summary: '还有一个数字缺少来源',
        gaps: [{ issue: '关键数字缺少来源', patchInstruction: '补来源' }],
        assertions: ids.map((id) => ({ id, verdict: 'ok', reason: '有出处' })),
      }),
    );
    const out = await run({ dir, plan, runner, ctx });
    assert.equal(out.state, 'blocked');
    const u2 = out.units.find((u) => u.spec.id === 'U2');
    assert.equal(u2?.repairRounds, 2, '无进展两轮后必须停止，不能继续烧额度');
    assert.ok(out.events.some((e) => e.text.includes('连续 2 轮没有减少')), '停止原因必须写给用户看');
    assert.equal(out.criticReport?.approved, false);
    assert.equal(out.criticReport?.auditState, 'semantic_audited');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('终审不撒谎：旧格式没逐条审断言时，approved=true 也不能让计划变 done', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-noassertions-'));
  try {
    const plan = makePlan({ cwd: dir, planId: 'wp12-noassertions' });
    const runner = makeRunner(plan);
    const ctx = criticCtx(() => JSON.stringify({ approved: true, summary: '全看过了', gaps: [] }));
    const out = await run({ dir, plan, runner, ctx });
    assert.equal(out.state, 'blocked', '没有逐条审完，不能完成交付');
    assert.equal(out.criticReport?.approved, false);
    assert.equal(out.criticReport?.auditState, 'unverified');
    assert.equal(out.criticReport?.auditIncomplete, true);
    assert.ok(out.criticReport?.gaps.some((g) => g.kind === 'coverage'), '必须标成覆盖缺口，不是内容错误');
    assert.equal(out.units.find((u) => u.spec.id === 'U2')?.repairRounds ?? 0, 0, '只重审，不重写成品');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('调度器：子步骤初始化异常不能打穿主循环，应把该步标为受阻并保留现场', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-initial-crash-'));
  try {
    const plan = makePlan({ cwd: dir, planId: 'wp12-initial-crash' });
    const runner = makeRunner(plan);
    runner.reserveBinding = () => {
      throw new Error('初始化连接失败');
    };
    const out = await run({ dir, plan, runner, ctx: criticCtx(() => '{}') });
    assert.equal(out.state, 'blocked', '单元初始化失败不能让整个调度循环崩掉，而应停在受阻');
    const u1 = out.units.find((u) => u.spec.id === 'U1');
    assert.equal(u1?.state, 'blocked');
    assert.match(u1?.failureMessage ?? '', /初始化连接失败/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('里程碑模式：当前段用完后自动解锁到下一段，并在计划里留下事件', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-milestone-'));
  try {
    const basePlan = makePlan({ cwd: dir, planId: 'wp12-milestone' });
    const plan = {
      ...basePlan,
      budget: {
        ...basePlan.budget,
        limitTokens: 200_000,
        totalLimitTokens: 800_000,
        milestoneTokens: 200_000,
        autoMilestone: true,
      },
      usage: {
        ...basePlan.usage,
        requests: 1,
        inputTokens: 450_000,
        outputTokens: 0,
        billedTokens: 450_000,
      },
    };
    const out = await run({ dir, plan, runner: makeRunner(plan), ctx: criticCtx(() => '{}') });
    assert.ok(
      out.events.some((e) => e.text.includes('里程碑自动解锁下一段工作额度')),
      '达到当前段后必须自动领下一段，而不是让用户再点一次',
    );
    assert.ok((out.budget.limitTokens ?? 0) >= 600_000, '45 万已用应自动解锁到至少 60 万一段');
    assert.equal(out.budget.totalLimitTokens, 800_000, '自动领油不能突破总上限');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('等待可见：子任务在途与终审核对批次都会上报进度，结束后清零', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-wait-progress-'));
  try {
    const plan = makePlan({ cwd: dir, planId: 'wp12-wait-progress' });
    const base = makeRunner(plan);
    const slowRunner = {
      ...base,
      async runUnit(args) {
        await new Promise((resolve) => setTimeout(resolve, 15));
        return base.runUnit(args);
      },
    };
    const ctx = criticCtx((ids) =>
      JSON.stringify({
        approved: true,
        summary: '本批通过',
        gaps: [],
        assertions: ids.map((id) => ({ id, verdict: 'ok', reason: '有出处' })),
      }),
    );
    const waits = [];
    const out = await run({
      dir,
      plan,
      runner: slowRunner,
      ctx,
      hooks: {
        onWait: (wait) => {
          waits.push(wait);
        },
      },
    });
    assert.equal(out.state, 'done', '顺畅路径仍应完成');
    assert.ok(
      waits.some((wait) => wait?.kind === 'subagent' && /等待.*子任务/.test(wait.label)),
      '子任务在途时必须报告等待类型与步骤数',
    );
    assert.ok(
      waits.some(
        (wait) =>
          wait?.kind === 'review' &&
          /终审核对/.test(wait.label) &&
          /已审 \d+\/\d+ 条/.test(wait.detail ?? ''),
      ),
      '终审必须报告第几批、已审多少条',
    );
    assert.equal(waits[waits.length - 1], null, '整个流程结束必须清除等待，不能留下永久转圈');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('等待超时/通道失败：停下并保留已完成成果，不能靠结构核对冒充终审通过', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-wait-channel-'));
  try {
    const plan = makePlan({ cwd: dir, planId: 'wp12-wait-channel' });
    const runner = makeRunner(plan);
    const ctx = criticCtx(() => {
      throw new Error('model unavailable for review');
    });
    const waits = [];
    const out = await run({
      dir,
      plan,
      runner,
      ctx,
      hooks: { onWait: (wait) => waits.push(wait) },
    });
    assert.equal(out.state, 'blocked', '终审通道失败必须停下，不能判完成');
    assert.equal(out.criticReport?.approved, false);
    assert.equal(out.criticReport?.auditState, 'unverified');
    assert.ok(
      out.criticReport?.gaps.some((g) => g.kind === 'channel'),
      '必须把这个批次记为通道缺口，保住已完成批次',
    );
    assert.ok(out.units.find((u) => u.spec.id === 'U2'), '交付步骤结果仍在');
    assert.equal(waits[waits.length - 1], null, '失败后也必须清除等待状态');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('等待缩短：长报告终审只开两路有界并发，不无限铺开且全部覆盖', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-wait-lanes-'));
  try {
    const plan = makePlan({ cwd: dir, planId: 'wp12-wait-lanes' });
    const baseRunner = makeRunner(plan);
    const longRunner = {
      ...baseRunner,
      async runUnit(args) {
        const result = await baseRunner.runUnit(args);
        if (args.binding.unitSpec.id === 'U2') {
          const extra = Array.from(
            { length: 80 },
            (_, i) => `附加结论 ${i + 1}：样本指标预计增长 ${(i % 9) + 1}%。`,
          ).join('\n');
          writeFileSync(join(args.binding.cwd, 'report.md'), `${deliverableContent(plan)}\n${extra}\n`, 'utf8');
        }
        return result;
      },
    };
    const baseCtx = criticCtx((ids) =>
      JSON.stringify({
        approved: true,
        summary: '本批通过',
        gaps: [],
        assertions: ids.map((id) => ({ id, verdict: 'ok', reason: '有出处' })),
      }),
    );
    let active = 0;
    let maxActive = 0;
    let reviewCalls = 0;
    const ctx = {
      ...baseCtx,
      llm: {
        async complete(req) {
          if (typeof req.prompt === 'string' && req.prompt.includes('最终成品核对裁判')) {
            active += 1;
            maxActive = Math.max(maxActive, active);
            reviewCalls += 1;
            try {
              await new Promise((resolve) => setTimeout(resolve, 25));
              const ids = [...new Set(req.prompt.match(/\[A\d+\]/g) ?? [])].map((s) => s.slice(1, -1));
              return {
                text: JSON.stringify({
                  approved: true,
                  summary: '本批通过',
                  gaps: [],
                  assertions: ids.map((id) => ({ id, verdict: 'ok', reason: '有出处' })),
                }),
              };
            } finally {
              active -= 1;
            }
          }
          return baseCtx.llm.complete(req);
        },
      },
    };
    const out = await run({ dir, plan, runner: longRunner, ctx });
    assert.equal(out.state, 'done');
    assert.ok((out.criticReport?.assertionCount ?? 0) > 60, '必须产生足够长的报告来触发多批终审');
    assert.ok(reviewCalls >= 8, `应分多批并做双采样，实际调用 ${reviewCalls} 次`);
    assert.equal(maxActive, 2, '只能有两路有界并发，不能一次把几十批全撒出去');
    assert.equal(out.criticReport?.auditState, 'semantic_audited');
    assert.equal(out.criticReport?.auditedAssertionIds?.length, out.criticReport?.assertionCount);
    assert.ok(out.events.some((event) => event.kind === 'budget_released'), '智能额度在安全点自动放行过，而不是等用户手工加额度');
    assert.equal(out.budget.smartBudget?.reserveReleased, true, '放行结果必须真正保存，不能只写一条事件而额度没变');
    assert.ok(out.budget.limitTokens > plan.budget.limitTokens, '自动放行后的可用额度必须高于开工时的首批额度');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
