import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { createLedger } from '../lib/cognitive/clarification.js';
import { buildDefaultUniversalFactors } from '../lib/cognitive/factor-discovery.js';
import { compilePlanDraft } from '../lib/cognitive/planner.js';
import { recordPlanUsage } from '../lib/economy/ledger.js';
import { createFoundationState, foundationBuildInfo, mirrorPlanArtifacts } from '../lib/runtime/foundation.js';
import { executePlanLoop } from '../lib/runtime/scheduler.js';
import { defaultSettings, WorkplanStoreV12 } from '../lib/runtime/store.js';
import { WorkplanServiceV12 } from '../lib/service/service.js';

/** 批次0·反例回归夹具：把 §6.1 中可通过代码行为验证的反例变成可执行断言。 */

function makeDeliverablePlan({ cwd, planId, checks }) {
  const ledger = createLedger('反例回归夹具');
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
  const units = compiled.units.map((unit, idx) => {
    if (idx !== compiled.units.length - 1) return unit;
    return {
      ...unit,
      spec: {
        ...unit.spec,
        deliverable: true,
        effort: 'high',
        complexityScore: 80,
        ...(checks ? { checks } : {}),
      },
    };
  });
  return { ...compiled, units };
}

function passingReport(plan, unitSpec) {
  return {
    summary: '成品已写完',
    files: unitSpec ? [...unitSpec.outputs] : ['report.md'],
    facts: ['已生成'],
    gaps: [],
    coveredFactorIds: unitSpec ? [...unitSpec.factorIds] : plan.factors.map((f) => f.id),
  };
}

function realContentFor(plan) {
  const dims = plan.factors.map((f) => `${f.id} ${f.title}：已逐项给出依据与结论。`).join('\n');
  return `# 反例回归用成品\n\n${'这是一段用于验证内容语义终审与结构检查分离的普通文字。'.repeat(20)}\n\n${dims}\n`;
}

function makeRunner({ dir, plan, claimApproved = false }) {
  const runner = {
    reserveBinding: (p) => ({
      childId: 'child-ce',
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
      for (const out of spec.outputs) {
        const abs = join(binding.cwd, out);
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, spec.deliverable ? realContentFor(plan) : '资料整理完成，作为成品依据。', 'utf8');
      }
      const rep = passingReport(plan, spec);
      const report = claimApproved
        ? { ...rep, summary: '主会话自评：已通过终审，内容全部正确' }
        : rep;
      return { receipt: {}, report, outcome: { kind: 'reported', report } };
    },
    async continueUnit() {
      return passingReport(plan, plan.units.at(-1).spec);
    },
  };
  return runner;
}

function criticCtx(approved) {
  return {
    tools: { register: () => () => {} },
    systemPrompt: { section: () => () => {}, context: () => () => {} },
    llm: {
      complete: async (req) => {
        if (typeof req.prompt === 'string' && req.prompt.includes('最终成品核对裁判')) {
          return {
            text: JSON.stringify({
              approved,
              summary: approved ? '语义通过' : '结构检查通过，但事实与结论的语义依据未验证',
              gaps: approved
                ? []
                : [{ factorId: 'F1', clauseId: 'C1', issue: '只有形式检查，缺少事实核对', patchInstruction: '补事实依据' }],
            }),
          };
        }
        return { text: '{}' };
      },
    },
  };
}

async function runScenario({ dir, plan, runner, ctx }) {
  const store = new WorkplanStoreV12(join(dir, 'store'));
  store.savePlan(plan);
  let latest = plan;
  return executePlanLoop({
    ctx,
    parent: { id: 'root-ce', session: { id: 'root-ce', cwd: dir, header: {} } },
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

test('CE-02：结构检查全部通过但终审发现语义缺口时，不得把计划判为完成', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-ce02-'));
  try {
    const plan = makeDeliverablePlan({ cwd: dir, planId: 'wp12-ce02' });
    const runner = makeRunner({ dir, plan });
    const out = await runScenario({ dir, plan, runner, ctx: criticCtx(false) });
    assert.equal(out.units[0].verifyResult?.passed, true, '结构检查应通过');
    assert.equal(out.criticReport?.approved, false, '语义终审应记录不通过');
    assert.equal(out.state, 'blocked', '结构全过但语义缺口未补齐时不得判完成');
    assert.ok(out.events.some((e) => e.kind === 'critic_checked'), '应留下终审核对记录');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CE-03：形式检查（存在/字数/要素词）通过，不等于内容事实正确', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-ce03-'));
  try {
    // 只给形式检查：文件存在 + 最小字数 + 关键词覆盖；不校验事实真假
    const plan = makeDeliverablePlan({
      cwd: dir,
      planId: 'wp12-ce03',
      checks: [
        { kind: 'file_exists', path: 'report.md' },
        { kind: 'chars', path: 'report.md', min: 100 },
      ],
    });
    const runner = makeRunner({ dir, plan });
    const out = await runScenario({ dir, plan, runner, ctx: criticCtx(false) });
    assert.equal(out.units[0].verifyResult?.passed, true, '形式检查通过');
    assert.equal(out.criticReport?.approved, false, '形式通过不能代替语义核对');
    assert.equal(out.state, 'blocked');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CE-04：预算暂停导致没有终审记录时，是“未验收”，不得判成子任务失败', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-ce04-'));
  try {
    const base = makeDeliverablePlan({ cwd: dir, planId: 'wp12-ce04' });
    const plan = {
      ...base,
      // 旧计划没有美元上限时，token 预算仍是硬闸门（CE-04 验证“未验收≠失败”）。
      budget: { limitTokens: 10_000, pausedByLimit: false },
      usage: { ...base.usage, billedTokens: 20_000 },
    };
    const runner = makeRunner({ dir, plan });
    const out = await runScenario({ dir, plan, runner, ctx: criticCtx(true) });
    assert.equal(out.state, 'paused_budget', '预算不足应暂停等待决定');
    assert.equal(out.criticReport, undefined, '尚未进入终审就不应有“终审通过/失败”记录');
    assert.equal(out.units[0].state, 'pending', '未执行的子任务应保持待执行，而非标成失败');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CE-06/CE-15：预算 token 与美元是两套口径；token 归一口径必须标假设', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-ce06-'));
  try {
    const ledger = createLedger('反例预算口径');
    const base = makeDeliverablePlan({ cwd: dir, planId: 'wp12-ce06' });
    const foundation = createFoundationState({
      settings: { ...defaultSettings().foundation, shadowUsdLedger: true },
      storeRootDir: join(dir, 'store'),
      planId: base.id,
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
    });
    let plan = { ...base, foundation };
    assert.ok(ledger);
    plan = recordPlanUsage(plan, {
      requests: 1,
      inputTokens: 500_000,
      outputTokens: 50_000,
      cacheReadTokens: 2_000_000,
      cacheWriteTokens: 0,
    });
    // CE-06：旧的 80 万是 token 额度；美元影子账是单独口径，必须能算出美元
    assert.equal(plan.usage.billedTokens, 550_000, '旧预算单位仍是 token');
    const shadow = plan.foundation?.shadowLedger;
    assert.ok(shadow);
    assert.equal(shadow.currency, 'USD');
    assert.equal(shadow.reconciliation.oldLedgerUnit, 'tokens');
    assert.equal(shadow.cumulative.totalUsd, 0.222, '美元应按公开单价单独换算');
    // CE-15：输入+输出与缓存读取的口径是假设，必须写清楚，不得声称已核对原始账单
    assert.equal(shadow.reconciliation.oldBilledFormula, 'inputTokens + outputTokens');
    assert.equal(shadow.reconciliation.cacheReadTokensNotInOldBilled, 2_000_000);
    assert.match(shadow.reconciliation.internalReasoning, /not independently verified/);
    assert.ok(shadow.reconciliation.explanations.some((x) => x.includes('假设') || x.includes('估算')));

    // 未知单价不得冒充 0 或已知金额
    const unknownFoundation = createFoundationState({
      settings: { ...defaultSettings().foundation, shadowUsdLedger: true },
      storeRootDir: join(dir, 'store'),
      planId: 'wp12-ce06-unknown',
      userModelPolicy: {
        provider: 'mystery',
        model: 'mystery-model',
        effortSource: 'unknown',
        capturedAt: Date.now(),
        capturedFrom: 'test',
      },
    });
    let unknownPlan = recordPlanUsage(
      { ...base, foundation: unknownFoundation },
      { requests: 1, inputTokens: 1000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 },
    );
    assert.equal(unknownPlan.foundation?.shadowLedger?.cumulative.totalUsd, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CE-11：同一版本号不等于同一构建，必须记录提交与 DSH 版本，缺信息时不编造', () => {
  const saved = {
    head: process.env.DSH_WORKPLAN_GIT_HEAD,
    dirty: process.env.DSH_WORKPLAN_DIRTY,
    dsh: process.env.DSH_VERSION,
  };
  try {
    delete process.env.DSH_WORKPLAN_GIT_HEAD;
    delete process.env.DSH_WORKPLAN_DIRTY;
    delete process.env.DSH_VERSION;
    const bare = foundationBuildInfo();
    const pkgVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
    assert.equal(bare.pluginVersion, pkgVersion);
    assert.equal('pluginGitHead' in bare, false, '没有环境信息时不得编造提交号');
    assert.equal('dshVersion' in bare, false, '没有环境信息时不得编造 DSH 版本');

    process.env.DSH_WORKPLAN_GIT_HEAD = 'deadbeefcafe';
    process.env.DSH_WORKPLAN_DIRTY = 'true';
    process.env.DSH_VERSION = '0.3.0-rc.2';
    const withEnv = foundationBuildInfo();
    assert.equal(withEnv.pluginGitHead, 'deadbeefcafe');
    assert.equal(withEnv.pluginWorktreeDirty, true);
    assert.equal(withEnv.dshVersion, '0.3.0-rc.2');
  } finally {
    if (saved.head === undefined) delete process.env.DSH_WORKPLAN_GIT_HEAD;
    else process.env.DSH_WORKPLAN_GIT_HEAD = saved.head;
    if (saved.dirty === undefined) delete process.env.DSH_WORKPLAN_DIRTY;
    else process.env.DSH_WORKPLAN_DIRTY = saved.dirty;
    if (saved.dsh === undefined) delete process.env.DSH_VERSION;
    else process.env.DSH_VERSION = saved.dsh;
  }
});

test('CE-12：同名文件存在且字数够，不等于属于本计划；必须带计划编号与内容指纹', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-ce12-'));
  try {
    const plan = makeDeliverablePlan({ cwd: dir, planId: 'wp12-ce12-a' });
    const foundation = createFoundationState({
      settings: { ...defaultSettings().foundation, planIsolation: 'isolated' },
      storeRootDir: join(dir, 'store'),
      planId: plan.id,
    });
    const withFoundation = { ...plan, cwd: foundation.workspaceDir, foundation };
    const content = '别的计划绝不能冒充的成品内容 A';
    writeFileSync(join(foundation.workspaceDir, 'report.md'), content, 'utf8');
    const mirrored = mirrorPlanArtifacts(withFoundation, ['report.md'], 'agent:test', 'unit:U1');
    const artifactA = mirrored.foundation?.artifacts.find((a) => a.relPath === 'report.md');
    assert.ok(artifactA);
    assert.equal(artifactA.planId, plan.id, '来源记录必须带计划编号');
    assert.equal(
      artifactA.sha256,
      createHash('sha256').update(content, 'utf8').digest('hex'),
      '必须记录内容指纹',
    );
    assert.ok(existsSync(artifactA.versionPath));

    const otherPlan = makeDeliverablePlan({ cwd: dir, planId: 'wp12-ce12-b' });
    const otherFoundation = createFoundationState({
      settings: { ...defaultSettings().foundation, planIsolation: 'isolated' },
      storeRootDir: join(dir, 'store'),
      planId: otherPlan.id,
    });
    const otherContent = '另一个计划自己的成品内容 B';
    writeFileSync(join(otherFoundation.workspaceDir, 'report.md'), otherContent, 'utf8');
    const mirroredB = mirrorPlanArtifacts(
      { ...otherPlan, cwd: otherFoundation.workspaceDir, foundation: otherFoundation },
      ['report.md'],
      'agent:test',
      'unit:U1',
    );
    const artifactB = mirroredB.foundation?.artifacts.find((a) => a.relPath === 'report.md');
    assert.ok(artifactB);
    assert.equal(artifactB.planId, otherPlan.id);
    assert.notEqual(artifactA.sha256, artifactB.sha256);
    assert.notEqual(foundation.workspaceDir, otherFoundation.workspaceDir, '不同计划使用不同专用目录');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CE-13：主会话自评“通过终审”不能代替插件终审记录', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-ce13-'));
  try {
    const plan = makeDeliverablePlan({ cwd: dir, planId: 'wp12-ce13' });
    const runner = makeRunner({ dir, plan, claimApproved: true });
    const out = await runScenario({ dir, plan, runner, ctx: criticCtx(false) });
    assert.equal(out.criticReport?.approved, false, '插件终审只认自己的核对结果，不采信子任务自评');
    assert.equal(out.state, 'blocked');
    assert.equal(out.units[0].report?.summary.includes('自评'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CE-14：取消事件只记录行为事实（操作者与原因），不推断用户动机', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-ce14-'));
  try {
    const plan = makeDeliverablePlan({ cwd: dir, planId: 'wp12-ce14' });
    const storeDir = join(dir, 'store');
    const store = new WorkplanStoreV12(storeDir);
    store.savePlan(plan);
    const ctx = {
      tools: { register: () => () => {}, listNames: () => ['read', 'write'] },
      systemPrompt: { section: () => () => {}, context: () => () => {} },
      effect: () => {},
      inject: () => {},
      on: () => () => {},
    };
    const service = new WorkplanServiceV12(ctx, { storeDir });
    const res = await service.control({
      sessionId: plan.sessionId,
      planId: plan.id,
      agent: { id: 'root-ce14', session: { id: plan.sessionId, header: {} } },
      action: 'cancel',
    });
    assert.equal(res.ok, true);
    assert.equal(res.plan?.state, 'cancelled');
    const cancelEvent = res.plan?.events.at(-1);
    assert.equal(cancelEvent?.kind, 'cancelled');
    assert.equal(cancelEvent?.operator, 'user');
    assert.equal(cancelEvent?.reason, '用户取消');
    assert.equal(cancelEvent?.text.includes('不满意'), false, '取消行为不得被写成用户满意度结论');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('终审未过后恢复：只重派发交付步骤并携带终审缺口与自身失败原因，不重做上游步骤', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-resume-repair-'));
  try {
    const base = makeDeliverablePlan({ cwd: dir, planId: 'wp12-resume-repair' });
    const plan = {
      ...base,
      state: 'blocked',
      units: base.units.map((u) =>
        u.spec.id === 'U2'
          ? { ...u, state: 'blocked', failureMessage: '引用了不存在的证据编号 E-U4-1' }
          : { ...u, state: 'done' },
      ),
      criticReport: {
        approved: false,
        summary: '仍有缺口',
        deliverableUnitId: 'U2',
        gaps: [{ issue: '来源缺失', patchInstruction: '补来源或改为明确假设' }],
        checkedAt: Date.now(),
        auditState: 'unverified',
        assertionCount: 1,
        auditedAssertionIds: [],
      },
    };
    const storeDir = join(dir, 'store');
    const store = new WorkplanStoreV12(storeDir);
    store.savePlan(plan);
    const ctx = {
      tools: { register: () => () => {}, listNames: () => ['read', 'write'] },
      systemPrompt: { section: () => () => {}, context: () => () => {} },
      effect: () => {},
      inject: () => {},
      on: () => () => {},
    };
    const service = new WorkplanServiceV12(ctx, { storeDir });
    let seenBeforeRun;
    service.runPlan = async ({ planId }) => {
      seenBeforeRun = store.loadPlan(planId);
      return seenBeforeRun;
    };
    const res = await service.control({
      sessionId: plan.sessionId,
      planId: plan.id,
      agent: { id: 'root-resume-repair', session: { id: plan.sessionId, header: {} } },
      action: 'resume',
    });
    assert.equal(res.ok, true);
    const saved = store.loadPlan(plan.id);
    const upstream = saved.units.find((u) => u.spec.id === 'U1');
    const deliverable = saved.units.find((u) => u.spec.id === 'U2');
    assert.equal(upstream.state, 'done', '上游步骤不重做');
    assert.equal(deliverable.state, 'pending', '只重派发交付步骤');
    assert.match(deliverable.repairInstruction ?? '', /来源缺失/);
    assert.match(deliverable.repairInstruction ?? '', /不存在的证据编号/, '交付步骤自身的失败原因也要带进修补指令');
    assert.match(seenBeforeRun.units.find((u) => u.spec.id === 'U2').repairInstruction ?? '', /来源缺失/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CE-10：通用任务不得套用股票专用模板；默认拆解只依赖通用原语', () => {
  const ledger = createLedger('为社区咖啡店写一份开店成本与可行性分析');
  const factors = buildDefaultUniversalFactors(ledger, ['read', 'write', 'shell']).factors;
  const plan = compilePlanDraft({
    planId: 'wp12-ce10',
    sessionId: 's-ce10',
    cwd: '/tmp',
    ledger,
    factors,
    availableCapabilities: ['read', 'write', 'shell'],
    settings: defaultSettings(),
  });
  assert.ok(plan.units.length >= 2);
  const planText = JSON.stringify({
    title: plan.title,
    units: plan.units.map((u) => ({ title: u.spec.title, objective: u.spec.objective, outputs: u.spec.outputs })),
    factors: factors.map((f) => f.title),
  });
  assert.equal(planText.includes('股票'), false, '非股票任务不得被硬塞股票专用词或股票模板');
  assert.equal(planText.includes('行情'), false, '非股票任务不得被硬塞行情模板');
  assert.ok(plan.factors.length >= 2, '要素应来自通用维度拆解，而不是按关键词套模板');
  assert.ok(
    plan.factors.some((f) => /核心驱动|外部环境|风险|交付|计算/.test(f.title)),
    '要素应覆盖通用维度',
  );
});
