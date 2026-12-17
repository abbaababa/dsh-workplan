import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { appendPlanEvent, verifyEventChain } from '../lib/core/events.js';
import { createLedger } from '../lib/cognitive/clarification.js';
import { buildDefaultUniversalFactors } from '../lib/cognitive/factor-discovery.js';
import { compilePlanDraft } from '../lib/cognitive/planner.js';
import { resolveEffectiveEffort } from '../lib/economy/effort.js';
import { checkBudgetGate, recordPlanUsage } from '../lib/economy/ledger.js';
import {
  createFoundationState,
  mirrorPlanArtifacts,
  publishArtifactNoOverwrite,
  recordClarificationDecision,
  recordSubtaskEffort,
} from '../lib/runtime/foundation.js';
import { defaultSettings, WorkplanStoreV12 } from '../lib/runtime/store.js';
import { WorkplanServiceV12 } from '../lib/service/service.js';

function mockCtx(overrides = {}) {
  const seenEfforts = [];
  const ctx = {
    tools: { register: () => () => {}, listNames: () => ['read', 'write', 'bash'] },
    systemPrompt: { section: () => () => {}, context: () => () => {} },
    llm: {
      resolveModelInfo: async (provider, model) => ({
        provider,
        id: model,
        reasoning: { efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }, { id: 'max' }], defaultEffort: 'medium' },
      }),
      complete: async (req) => {
        seenEfforts.push(req.reasoningEffort);
        return {
          text: JSON.stringify({
            title: '批次1地基测试计划',
            factors: [
              { axis: 'core_drivers', title: '核心动因', whyItMatters: '决定结论', evidenceMethod: 'reasoning' },
              { axis: 'delivery_quality', title: '交付质量', whyItMatters: '决定可用性', evidenceMethod: 'reasoning' },
            ],
            units: [
              {
                id: 'U1', title: '资料整理', role: 'collect', dependsOn: [], capabilities: ['read'], outputs: ['a.md'],
                factorIds: ['F1'], clauseIds: ['C1'], effort: 'low',
              },
              {
                id: 'U2', title: '最终成品', role: 'synthesize', dependsOn: ['U1'], capabilities: ['write'], deliverable: true,
                outputs: ['report.md'], factorIds: ['F2'], clauseIds: ['C1'], effort: 'high',
              },
            ],
          }),
        };
      },
    },
    userQuestions: overrides.userQuestions,
    effect: (fn) => fn?.(),
    inject: () => {},
    on: () => () => {},
  };
  return { ctx, seenEfforts };
}

function makePlan(ledger, cwd, foundation) {
  const factors = buildDefaultUniversalFactors(ledger, ['read', 'write', 'shell']).factors;
  return compilePlanDraft({
    planId: 'wp12-b1',
    sessionId: 's-b1',
    cwd,
    ledger,
    factors,
    availableCapabilities: ['read', 'write', 'shell'],
    settings: defaultSettings(),
    parsedUnits: [
      {
        id: 'U1', title: '收集', role: 'collect', dependsOn: [], capabilities: ['read'], outputs: ['a.md'],
        factorIds: ['F1'], clauseIds: ['C1'], effort: 'low',
      },
      {
        id: 'U2', title: '成品', role: 'synthesize', dependsOn: ['U1'], capabilities: ['write', 'shell'], deliverable: true,
        outputs: ['report.md'], factorIds: ['F2', 'F3', 'F4', 'F5'], clauseIds: ['C1'], effort: 'high',
      },
    ],
  });
}

test('批次1·用户模型与档位上限：读取用户选择、主规划用用户档位、子任务上限内自适应且不越限', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-b1-policy-'));
  try {
    const { ctx, seenEfforts } = mockCtx();
    const storeDir = join(dir, 'store');
    const service = new WorkplanServiceV12(ctx, { storeDir });
    const agent = {
      id: 'root-b1',
      session: { id: 'root-b1', cwd: dir, header: { model: { provider: 'openrouter', model: 'x-model' } } },
      model: { current: () => ({ provider: 'openrouter', model: 'x-model', reasoningEffort: 'high' }) },
    };
    const plan = await service.createOrRefreshPlan({ agent, taskText: '做一次需要分步骤的研究并产出报告' });
    const policy = plan.foundation?.userModelPolicy;
    assert.equal(policy?.provider, 'openrouter');
    assert.equal(policy?.model, 'x-model');
    assert.equal(policy?.userSelectedEffort, 'high');
    assert.equal(policy?.mainEffort, 'high');
    assert.equal(policy?.ceilingEffort, 'high');
    assert.equal(policy?.effortSource, 'user-selected');
    assert.equal(plan.foundation?.switches.allowFreeBackupSwitch, false, '⑥3：免费副手默认降为可选，默认关闭自动换备用模型');
    assert.equal(plan.foundation?.modelSwitchLog?.length ?? 0, 0, '只读规划不应发生任何模型切换');
    assert.ok(seenEfforts.length > 0 && seenEfforts.every((e) => e === 'high'), '主规划请求应使用用户选的 high 档');

    const caps = { supported: true, efforts: ['off', 'low', 'medium', 'high', 'xhigh', 'max'] };
    const complexSpec = {
      ...plan.units[1].spec,
      effort: 'max',
      complexityScore: 99,
      factorIds: ['F1', 'F2', 'F3', 'F4'],
    };
    const adaptive = resolveEffectiveEffort({ spec: complexSpec, policy: 'balanced', capabilities: caps, ceiling: 'high', mode: 'adaptive' });
    assert.equal(adaptive.wireEffort, 'high');
    assert.equal(adaptive.withinCeiling, true);
    assert.equal(adaptive.needsHigherEffort, true, '被上限拦住的更高档需求必须可见，不能静默越限');
    const simpleSpec = plan.units[0].spec;
    const simple = resolveEffectiveEffort({ spec: simpleSpec, policy: 'balanced', capabilities: caps, ceiling: 'high', mode: 'adaptive' });
    assert.equal(simple.wireEffort, 'low', '简单子任务在上限内可降档并有理由');
    assert.ok(simple.reason.includes('上限') || simple.reason.length > 0);
    assert.equal(simple.withinCeiling, true);
    const fixed = resolveEffectiveEffort({ spec: complexSpec, policy: 'balanced', capabilities: caps, ceiling: 'medium', mode: 'fixed' });
    assert.equal(fixed.wireEffort, 'medium', '固定档位模式不擅自降档/升档');
    assert.ok(fixed.reason.includes('固定档位'));

    // 模型不支持用户上限档（DeepSeek 只有 off/low/high/max，上限选 medium）时，绝不能向上映射成 high 越限
    const deepseekCaps = { supported: true, efforts: ['off', 'low', 'high', 'max'] };
    const capped = resolveEffectiveEffort({
      spec: complexSpec,
      policy: 'balanced',
      capabilities: deepseekCaps,
      ceiling: 'medium',
      mode: 'adaptive',
    });
    assert.equal(capped.wireEffort, 'low', '上限 medium 在四档模型上必须落到 low，而不是 high');
    assert.equal(capped.withinCeiling, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('批次1·只追加事件与哈希链：不再只留40条、可验链、旧事件仍可读', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-b1-events-'));
  try {
    const ledger = createLedger('事件链测试');
    let plan = makePlan(ledger, dir, undefined);
    const original = plan.events.length;
    for (let i = 0; i < 60; i += 1) {
      plan = appendPlanEvent(plan, 'unit_done', `第${i}步完成`, { operator: 'plugin', reason: '测试' });
    }
    assert.equal(plan.events.length, original + 60, '事件不应被截断为40条');
    assert.equal(verifyEventChain(plan.events).ok, true);
    const tampered = plan.events.map((e, i) => (i === plan.events.length - 1 ? { ...e, text: '被改写' } : e));
    const broken = verifyEventChain(tampered);
    assert.equal(broken.ok, false);
    assert.match(broken.reason ?? '', /哈希|改写/);

    // 旧计划：事件没有 hash 也能读；新追加事件从其前缀起链
    const legacy = { ...plan, events: [{ timestamp: 1, kind: 'created', text: '旧事件' }] };
    const next = appendPlanEvent(legacy, 'started', '新事件');
    assert.equal(next.events.length, 2);
    assert.ok(next.events.every((e) => typeof e.timestamp === 'number'));
    assert.equal(verifyEventChain(next.events).ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('批次1·美元影子账：与旧token账并行、差异可解释、未知单价不编造', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-b1-shadow-'));
  try {
    const ledger = createLedger('影子账测试');
    let plan = makePlan(ledger, dir, undefined);
    const foundation = createFoundationState({
      settings: { ...defaultSettings().foundation, shadowUsdLedger: true },
      storeRootDir: join(dir, 'store'),
      planId: plan.id,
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
    plan = { ...plan, foundation };
    plan = recordPlanUsage(plan, {
      requests: 1,
      inputTokens: 500_000,
      outputTokens: 50_000,
      cacheReadTokens: 2_000_000,
      cacheWriteTokens: 0,
    });
    const shadow = plan.foundation?.shadowLedger;
    assert.ok(shadow);
    // 峰值保守价：0.5M 未命中输入 $0.15 + 0.05M 输出 $0.06 + 2M 缓存读取 $0.012 = $0.222
    assert.equal(shadow.cumulative.inputMissUsd, 0.15);
    assert.equal(shadow.cumulative.outputUsd, 0.06);
    assert.equal(shadow.cumulative.cacheReadUsd, 0.012);
    assert.equal(shadow.cumulative.totalUsd, 0.222);
    assert.equal(shadow.reconciliation.oldBilledTokens, 550_000);
    assert.equal(shadow.reconciliation.cacheReadTokensNotInOldBilled, 2_000_000);
    assert.ok(shadow.reconciliation.explanations.some((x) => x.includes('缓存读取')));
    assert.ok(shadow.reconciliation.explanations.some((x) => x.includes('主会话')));
    // 不改变旧预算闸门：仍只按 token 判断，缓存读取不抬高旧 billedTokens
    assert.equal(plan.usage.billedTokens, 550_000);
    assert.equal(checkBudgetGate({ ...plan, budget: { ...plan.budget, limitTokens: 1_000_000 } }).ok, true);

    // 未知模型：美元金额必须为 null，而不是假装 0
    const unknown = createFoundationState({
      settings: { ...defaultSettings().foundation, shadowUsdLedger: true },
      storeRootDir: join(dir, 'store'),
      planId: 'wp12-b1-u',
      userModelPolicy: {
        provider: 'mystery',
        model: 'mystery-model',
        effortSource: 'unknown',
        capturedAt: Date.now(),
        capturedFrom: 'test',
      },
    });
    let unknownPlan = { ...makePlan(ledger, dir, undefined), foundation: unknown };
    unknownPlan = recordPlanUsage(unknownPlan, { requests: 1, inputTokens: 1000, outputTokens: 100 });
    assert.equal(unknownPlan.foundation.shadowLedger.cumulative.priceKnown, false);
    assert.equal(unknownPlan.foundation.shadowLedger.cumulative.totalUsd, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('批次1·计划隔离/来源头/版本只追加/交付不静默覆盖/旧计划可读', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-b1-workspace-'));
  try {
    // 1) isolated 开关：新计划在带计划编号的专用目录工作
    const { ctx } = mockCtx();
    const storeDir = join(dir, 'store');
    const service = new WorkplanServiceV12(ctx, { storeDir });
    service.store.saveSettings({
      ...service.store.loadSettings(),
      foundation: { ...service.store.loadSettings().foundation, planIsolation: 'isolated' },
    });
    const agent = {
      id: 'root-iso',
      session: { id: 'root-iso', cwd: dir, header: { model: { provider: 'muse', model: 'x' } } },
      model: { current: () => ({ provider: 'muse', model: 'x', reasoningEffort: 'high' }) },
    };
    const plan = await service.createOrRefreshPlan({ agent, taskText: '隔离工作目录测试' });
    assert.ok(plan.foundation?.workspaceDir?.includes(plan.id));
    assert.equal(plan.cwd, plan.foundation.workspaceDir, 'isolated 模式下工作目录必须带计划编号');
    assert.ok(existsSync(plan.cwd));

    // 2) 版本只追加 + 来源头
    const rel = 'report.md';
    writeFileSync(join(plan.cwd, rel), '第一版内容', 'utf8');
    let mirrored = mirrorPlanArtifacts(plan, [rel], 'agent:test', 'test');
    const first = mirrored.foundation.artifacts.find((a) => a.relPath === rel);
    assert.ok(first);
    assert.ok(existsSync(first.versionPath));
    writeFileSync(join(plan.cwd, rel), '第二版内容', 'utf8');
    mirrored = mirrorPlanArtifacts(mirrored, [rel], 'agent:test', 'test');
    const second = mirrored.foundation.artifacts.find((a) => a.relPath === rel);
    assert.ok(second);
    assert.notEqual(first.sha256, second.sha256);
    assert.ok(existsSync(first.versionPath), '旧版本不得删除');
    assert.equal(readFileSync(second.versionPath, 'utf8'), '第二版内容');
    assert.ok(existsSync(join(plan.foundation.workspaceDir, 'artifacts', `${rel}.provenance.json`)));

    // 3) 交付发布不静默覆盖
    const src = join(dir, 'release.md');
    const target = join(dir, 'final', 'report.md');
    mkdirSync(join(dir, 'final'), { recursive: true });
    writeFileSync(src, '新发布内容', 'utf8');
    writeFileSync(target, '已有不同内容', 'utf8');
    const conflict = publishArtifactNoOverwrite({ sourcePath: src, targetPath: target, planId: plan.id, writer: 'test', source: 'test' });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.conflict, true);
    assert.equal(readFileSync(target, 'utf8'), '已有不同内容');
    const ok = publishArtifactNoOverwrite({
      sourcePath: src,
      targetPath: join(dir, 'final', 'new.md'),
      planId: plan.id,
      writer: 'test',
      source: 'test',
    });
    assert.equal(ok.ok, true);
    assert.ok(existsSync(ok.provenancePath));

    // 4) 旧计划文件（无 foundation/无哈希链）仍可读
    const store = new WorkplanStoreV12(storeDir);
    const legacyPlan = {
      ...plan,
      id: 'wp12-legacy',
      events: [{ timestamp: 1, kind: 'created', text: '旧版计划事件' }],
    };
    delete legacyPlan.foundation;
    writeFileSync(join(store.plansDir, 'wp12-legacy.json'), JSON.stringify(legacyPlan, null, 2), 'utf8');
    const loaded = store.loadPlan('wp12-legacy');
    assert.ok(loaded);
    assert.equal(loaded.id, 'wp12-legacy');
    assert.equal(loaded.foundation, undefined);
    assert.equal(loaded.events.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('批次1·理解与征询判定记录：问了/没问/答了都留理由、假设与来源', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-b1-clarify-'));
  try {
    // 没问：默认直接规划，留下 not_asked 理由与两条默认假设
    const noAsk = mockCtx();
    const service = new WorkplanServiceV12(noAsk.ctx, { storeDir: join(dir, 'store-a') });
    const agent = {
      id: 'root-a',
      session: { id: 'root-a', cwd: dir, header: { model: { provider: 'muse', model: 'x' } } },
      model: { current: () => ({ provider: 'muse', model: 'x', reasoningEffort: 'high' }) },
    };
    const planA = await service.createOrRefreshPlan({ agent, taskText: '整理一份清晰的需求清单' });
    const notAsked = planA.foundation?.clarificationLog.find((d) => d.decision === 'not_asked');
    assert.ok(notAsked);
    assert.ok(notAsked.reason.length > 0);
    assert.ok(notAsked.assumptions.length >= 2);
    assert.equal(planA.foundation?.switches.appendOnlyEvents, true);

    // 问了：通过现有 userQuestions 链路提问，回答无损融合并记录 asked → answered
    const asked = mockCtx({
      userQuestions: {
        ask: async () => ({ answers: [{ id: 'q-fmt', selected: ['HTML'] }] }),
      },
    });
    const serviceB = new WorkplanServiceV12(asked.ctx, { storeDir: join(dir, 'store-b') });
    const agentB = {
      id: 'root-b',
      session: { id: 'root-b', cwd: dir, header: { model: { provider: 'muse', model: 'x' } } },
      model: { current: () => ({ provider: 'muse', model: 'x', reasoningEffort: 'high' }) },
    };
    const planB = await serviceB.createOrRefreshPlan({
      agent: agentB,
      taskText: '输出一份报告',
      proposedQuestions: [
        { id: 'q-fmt', header: '格式', topicKey: '输出格式', question: '希望交付什么格式？' },
      ],
    });
    const decisions = planB.foundation?.clarificationLog ?? [];
    assert.ok(decisions.some((d) => d.decision === 'asked'));
    assert.ok(decisions.some((d) => d.decision === 'answered'));
    assert.match(planB.ledger.fusedBrief, /HTML/);

    // 直接把判定写进地基辅助函数也可用（记录不改变是否存在 foundation）
    const base = planA.foundation;
    const withOne = recordClarificationDecision(base, {
      id: 'manual',
      at: Date.now(),
      decision: 'not_asked',
      topics: [],
      reason: '手动记录',
      assumptions: [],
      operator: 'test',
    });
    assert.ok(withOne);
    const record = recordSubtaskEffort(withOne, {
      unitId: 'U1',
      complexityScore: 50,
      idealEffort: 'medium',
      selectedEffort: 'low',
      ceilingEffort: 'high',
      withinCeiling: true,
      mode: 'adaptive',
      reason: '简单步骤降档',
      repairRound: 0,
      recordedAt: Date.now(),
    });
    assert.ok(record);
    assert.equal(record?.subtaskEfforts.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
