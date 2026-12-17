import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { appendPlanEvent } from '../lib/core/events.js';
import { createLedger } from '../lib/cognitive/clarification.js';
import { buildDefaultUniversalFactors } from '../lib/cognitive/factor-discovery.js';
import { compilePlanDraft } from '../lib/cognitive/planner.js';
import { recordPlanUsage } from '../lib/economy/ledger.js';
import { createFoundationState } from '../lib/runtime/foundation.js';
import { executePlanLoop } from '../lib/runtime/scheduler.js';
import { defaultSettings, WorkplanStoreV12 } from '../lib/runtime/store.js';
import { WorkplanServiceV12 } from '../lib/service/service.js';

const RANK = { off: 0, low: 1, medium: 2, high: 3, xhigh: 4, max: 5 };
const ALL_EFFORTS = ['off', 'low', 'medium', 'high', 'xhigh', 'max'];

function auditReply(prompt) {
  if (typeof prompt === 'string' && prompt.includes('最终成品核对裁判')) {
    const ids = [...new Set(prompt.match(/\[A\d+\]/g) ?? [])].map((s) => s.slice(1, -1));
    return {
      approved: true,
      summary: '全部断言已逐条核对',
      gaps: [],
      ...(ids.length > 0
        ? { assertions: ids.map((id) => ({ id, verdict: 'ok', reason: '依据：正文' })) }
        : {}),
      auditState: 'semantic_audited',
    };
  }
  return null;
}

function capsMock(model = 'x-model') {
  return {
    resolveModelInfo: async (provider, id) => ({
      provider,
      id,
      reasoning: {
        efforts: ALL_EFFORTS.map((e) => ({ id: e })),
        defaultEffort: 'high',
      },
    }),
    listModels: async () => [
      { provider: 'muse', id: 'meta/muse-ember-1.1:free' },
      { provider: 'muse', id: 'qwen/qwen3-coder:free' },
    ],
    stream: async function* (req) {
      const prompt = req?.messages?.[0]?.content?.[0]?.text ?? '';
      const audit = auditReply(prompt);
      yield { type: 'text-delta', text: JSON.stringify(audit ?? { approved: true, summary: '通过', gaps: [] }) };
    },
    _model: model,
  };
}

function serviceCtx(overrides = {}) {
  return {
    tools: { register: () => () => {}, listNames: () => ['read', 'write', 'bash'] },
    systemPrompt: { section: () => () => {}, context: () => () => {} },
    llm: {
      resolveModelInfo: async (provider, model) => ({
        provider,
        id: model,
        reasoning: { efforts: ALL_EFFORTS.map((id) => ({ id })), defaultEffort: 'high' },
      }),
      complete: async (req) => {
        overrides.seenEfforts?.push(req.reasoningEffort);
        if (typeof req.prompt === 'string' && req.prompt.includes('最终成品核对裁判')) {
          return { text: JSON.stringify(auditReply(req.prompt)) };
        }
        const units = overrides.units ?? [
          {
            id: 'U1', title: '资料整理', role: 'collect', dependsOn: [], capabilities: ['read'], outputs: ['a.md'],
            factorIds: ['F1'], clauseIds: ['C1'], effort: 'low',
          },
          {
            id: 'U2', title: '最终成品', role: 'synthesize', dependsOn: ['U1'], capabilities: ['write'], deliverable: true,
            outputs: ['report.md'], factorIds: ['F2'], clauseIds: ['C1'], effort: 'high',
          },
        ];
        return {
          text: JSON.stringify({
            title: '批次1修复测试计划',
            factors: [
              { axis: 'core_drivers', title: '核心动因', whyItMatters: '决定结论', evidenceMethod: 'reasoning' },
              { axis: 'delivery_quality', title: '交付质量', whyItMatters: '决定可用性', evidenceMethod: 'reasoning' },
            ],
            units,
          }),
        };
      },
    },
    effect: (fn) => fn?.(),
    inject: () => {},
    on: () => () => {},
  };
}

function buildPlan({ cwd, planId, sessionId, unitOverrides, foundation }) {
  const ledger = createLedger('档位上限夹具');
  const factors = buildDefaultUniversalFactors(ledger, ['read', 'write', 'shell']).factors;
  const compiled = compilePlanDraft({
    planId,
    sessionId,
    cwd,
    ledger,
    factors,
    availableCapabilities: ['read', 'write', 'shell'],
    settings: defaultSettings(),
    parsedUnits: [
      {
        id: 'U1',
        title: '分析并写报告',
        role: 'analyze',
        dependsOn: [],
        capabilities: ['read', 'write'],
        outputs: ['report.md'],
        factorIds: [factors[0].id],
        clauseIds: ['C1'],
        effort: 'high',
      },
    ],
  });
  const unit = compiled.units[0];
  const spec = {
    ...unit.spec,
    effort: unitOverrides.effort ?? 'high',
    complexityScore: unitOverrides.complexityScore ?? 72,
    deliverable: true,
    outputs: ['report.md'],
    checks: [{ kind: 'file_exists', path: 'report.md' }],
  };
  return { ...compiled, units: [{ ...unit, spec }], ...(foundation ? { foundation } : {}) };
}

function makeRunner(report, options = {}) {
  const selections = [];
  const written = { value: false };
  const baseReport = { ...report, files: ['report.md'], coveredFactorIds: report.coveredFactorIds ?? [] };
  const runner = {
    selections,
    written,
    reserveBinding: (p) => ({
      childId: 'child-test',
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
    async runUnit() {
      if (options.firstRun429) {
        return {
          receipt: {},
          report: baseReport,
          outcome: {
            kind: 'settled_without_report',
            stopReason: 'error',
            diagnostic: '429 upstream_provider_shared_pool',
            fallbackReport: baseReport,
          },
        };
      }
      return { receipt: {}, report: baseReport, outcome: { kind: 'reported', report: baseReport } };
    },
    async continueUnit({ nextSelection }) {
      if (nextSelection) selections.push(nextSelection);
      if (options.finishOnSwitch) {
        const switched = selections.some((s) => s.model !== 'meta/muse-ember-1.1:free');
        if (switched) {
          writeFileSync(join(options.dir, 'report.md'), '备用免费模型完成报告', 'utf8');
          written.value = true;
          return baseReport;
        }
      }
      if (options.resumeFails429) {
        return {
          __outcome: {
            kind: 'settled_without_report',
            stopReason: 'error',
            diagnostic: '429 upstream_provider_shared_pool',
            fallbackReport: baseReport,
          },
        };
      }
      return baseReport;
    },
  };
  return runner;
}

function foundationFor(dir, planId, opts = {}) {
  const settings = {
    ...defaultSettings().foundation,
    ...(opts.settings ?? {}),
  };
  return createFoundationState({
    settings,
    storeRootDir: join(dir, 'store-root'),
    planId,
    userModelPolicy: {
      provider: 'muse',
      model: 'x-model',
      userSelectedEffort: opts.ceiling ?? 'high',
      mainEffort: opts.ceiling ?? 'high',
      ceilingEffort: opts.ceiling ?? 'high',
      effortSource: 'user-selected',
      capturedAt: Date.now(),
      capturedFrom: 'test',
    },
  });
}

async function runPlan(plan, store, runner, ctx, options = {}) {
  let latest = plan;
  return executePlanLoop({
    ctx,
    parent: { id: 'root-test', session: { id: 'root-test', cwd: options.cwd ?? plan.cwd, header: {} } },
    initialPlan: plan,
    store,
    childRunner: runner,
    getSettings: () => store.loadSettings(),
    getPlanLatest: () => store.loadPlan(plan.id) ?? latest,
    setPlanLatest: (next) => {
      latest = next;
    },
    primaryModel: { provider: 'muse', model: options.model ?? 'x-model' },
    pacerOptions: { baseBackoffMs: 1, maxBackoffMs: 2 },
  });
}

test('修复·返修升档仍受用户档位上限约束（上限 high 不得升到 xhigh）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-fix-ceil-'));
  try {
    const store = new WorkplanStoreV12(join(dir, 'store'));
    const foundation = foundationFor(dir, 'wp12-fix-ceil', { ceiling: 'high' });
    const plan = buildPlan({
      cwd: dir,
      planId: 'wp12-fix-ceil',
      sessionId: 's-ceil',
      unitOverrides: { effort: 'high', complexityScore: 72 },
      foundation,
    });
    store.savePlan(plan);
    const report = {
      summary: '分析完成但尚未写入报告',
      files: ['report.md'],
      facts: [],
      gaps: [],
      coveredFactorIds: plan.factors.slice(0, 1).map((f) => f.id),
    };
    const runner = makeRunner(report);
    const ctx = {
      tools: { register: () => () => {} },
      systemPrompt: { section: () => () => {}, context: () => () => {} },
      llm: capsMock(),
    };
    const out = await runPlan(plan, store, runner, ctx);

    assert.ok(runner.selections.length >= 1, '确定性检查未通过应触发返修续跑');
    for (const sel of runner.selections) {
      assert.ok(
        (RANK[sel.wireEffort] ?? 0) <= RANK.high,
        `返修下发的档位 ${sel.wireEffort} 不得超过用户上限 high`,
      );
      assert.notEqual(sel.wireEffort, 'xhigh');
    }
    const repairRecord = out.foundation?.subtaskEfforts.find((r) => r.repairRound === 1);
    assert.ok(repairRecord);
    assert.equal(repairRecord.withinCeiling, true);
    assert.ok((RANK[repairRecord.selectedEffort] ?? 0) <= RANK.high);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('修复·未授权时免费模型连续限流绝不自动换模型，安全暂停', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-fix-noswitch-'));
  try {
    const store = new WorkplanStoreV12(join(dir, 'store'));
    // 本用例验证“未授权”分支：显式关闭授权开关（当前用户已授权默认开启）。
    store.saveSettings({
      ...store.loadSettings(),
      foundation: { ...store.loadSettings().foundation, allowFreeBackupSwitch: false },
    });
    const foundation = foundationFor(dir, 'wp12-fix-noswitch', {
      ceiling: 'high',
      settings: { allowFreeBackupSwitch: false },
    });
    const plan = buildPlan({
      cwd: dir,
      planId: 'wp12-fix-noswitch',
      sessionId: 's-noswitch',
      unitOverrides: { effort: 'high', complexityScore: 72 },
      foundation,
    });
    store.savePlan(plan);
    const report = {
      summary: '等待报告',
      files: ['report.md'],
      facts: [],
      gaps: [],
      coveredFactorIds: plan.factors.slice(0, 1).map((f) => f.id),
    };
    const runner = makeRunner(report, { firstRun429: true, resumeFails429: true });
    const ctx = {
      tools: { register: () => () => {} },
      systemPrompt: { section: () => () => {}, context: () => () => {} },
      llm: capsMock(),
    };
    const out = await runPlan(plan, store, runner, ctx, { model: 'meta/muse-ember-1.1:free' });

    assert.equal(out.state, 'paused_user', '未授权时应安全暂停而非换模型');
    assert.equal(runner.selections.some((s) => s.model !== 'meta/muse-ember-1.1:free'), false);
    assert.equal(out.foundation?.modelSwitchLog?.length ?? 0, 0, '未授权不得留下模型切换记录');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('修复·显式授权后才允许切换备用免费模型，并记录授权来源且档位不越上限', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-fix-switch-'));
  try {
    const store = new WorkplanStoreV12(join(dir, 'store'));
    store.saveSettings({
      ...store.loadSettings(),
      foundation: { ...store.loadSettings().foundation, allowFreeBackupSwitch: true },
    });
    const foundation = foundationFor(dir, 'wp12-fix-switch', {
      ceiling: 'high',
      settings: { allowFreeBackupSwitch: true },
    });
    const plan = buildPlan({
      cwd: dir,
      planId: 'wp12-fix-switch',
      sessionId: 's-switch',
      unitOverrides: { effort: 'max', complexityScore: 99 },
      foundation,
    });
    store.savePlan(plan);
    const report = {
      summary: '备用模型接力完成',
      files: ['report.md'],
      facts: ['接力成功'],
      gaps: [],
      coveredFactorIds: plan.factors.slice(0, 1).map((f) => f.id),
    };
    const runner = makeRunner(report, { firstRun429: true, finishOnSwitch: true, resumeFails429: true, dir });
    const ctx = {
      tools: { register: () => () => {} },
      systemPrompt: { section: () => () => {}, context: () => () => {} },
      llm: capsMock(),
    };
    const out = await runPlan(plan, store, runner, ctx, { model: 'meta/muse-ember-1.1:free' });

    const switched = runner.selections.find((s) => s.model !== 'meta/muse-ember-1.1:free');
    assert.ok(switched, '授权后应切换到备用免费模型');
    assert.equal(switched.model, 'qwen/qwen3-coder:free');
    assert.ok((RANK[switched.wireEffort] ?? 0) <= RANK.high, '切换模型后续跑也不得超过上限 high');
    assert.ok(existsSync(join(dir, 'report.md')));
    const log = out.foundation?.modelSwitchLog ?? [];
    assert.equal(log.length, 1);
    assert.equal(log[0].authorized, true);
    assert.match(log[0].authorizationSource, /allowFreeBackupSwitch/);
    assert.equal(out.state, 'done');
    assert.equal(out.units[0].modelUsed?.model, 'qwen/qwen3-coder:free');
    assert.ok((RANK[out.units[0].resolvedEffort] ?? 0) <= RANK.high);
    assert.equal(out.units[0].effortWithinCeiling, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('修复·全部新能力开关关闭时可回落旧行为', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-fix-fallback-'));
  try {
    const seenEfforts = [];
    const ctx = serviceCtx({ seenEfforts });
    const storeDir = join(dir, 'store');
    const service = new WorkplanServiceV12(ctx, { storeDir });
    const base = service.store.loadSettings();
    service.store.saveSettings({
      ...base,
      foundation: {
        ...base.foundation,
        planIsolation: 'off',
        userModelPolicy: false,
        appendOnlyEvents: false,
        shadowUsdLedger: false,
        allowFreeBackupSwitch: false,
      },
    });
    const agent = {
      id: 'root-fb',
      session: { id: 'root-fb', cwd: dir, header: { model: { provider: 'muse', model: 'x' } } },
      model: { current: () => ({ provider: 'muse', model: 'x', reasoningEffort: 'high' }) },
    };
    const plan = await service.createOrRefreshPlan({ agent, taskText: '开关关闭回落测试' });

    assert.equal(plan.foundation?.switches.planIsolation, 'off');
    assert.equal(plan.foundation?.workspaceDir, undefined, 'planIsolation=off 时不建独立目录');
    assert.equal(plan.cwd, dir, 'planIsolation=off 时仍在原工作目录');
    assert.equal(plan.foundation?.userModelPolicy, undefined, 'userModelPolicy=false 时不读取用户模型策略');
    assert.ok(seenEfforts.length > 0 && seenEfforts.every((e) => e === 'medium'), '关闭后主规划回落旧默认档位');

    // appendOnlyEvents=false：严格回落为只留最近 40 条、不加哈希链
    let eventsPlan = plan;
    for (let i = 0; i < 60; i += 1) {
      eventsPlan = appendPlanEvent(eventsPlan, 'unit_done', `第${i}步`);
    }
    assert.equal(eventsPlan.events.length, 40, '关闭后事件只保留最近 40 条');
    assert.equal(eventsPlan.events.some((e) => typeof e.hash === 'string'), false, '关闭后不写哈希链');

    // shadowUsdLedger=false：记录用量后也不生成影子美元账
    const afterUsage = recordPlanUsage(plan, {
      requests: 1,
      inputTokens: 1000,
      outputTokens: 100,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
    assert.equal(afterUsage.foundation?.shadowLedger, undefined, '关闭后不写影子美元账');
    assert.equal(afterUsage.usage.billedTokens, 1100, '旧 token 账保持原样');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('修复·隔离计划的成品交付遇到不同内容文件只报冲突不覆盖，并停在受阻而不是伪装完成', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-fix-publish-'));
  try {
    const deliverableUnits = [
      {
        id: 'U1', title: '资料整理', role: 'collect', dependsOn: [], capabilities: ['read', 'write'], outputs: ['a.md'],
        factorIds: ['F1'], clauseIds: ['C1'], effort: 'low',
      },
      {
        id: 'U2', title: '生成最终成品', role: 'synthesize', dependsOn: ['U1'], capabilities: ['write'], deliverable: true,
        outputs: ['report.md'], factorIds: ['F2'], clauseIds: ['C1'], effort: 'high',
      },
    ];
    const runCase = async (name, existingContent) => {
      const origin = join(dir, name);
      mkdirSync(origin, { recursive: true });
      if (existingContent !== undefined) {
        writeFileSync(join(origin, 'report.md'), existingContent, 'utf8');
      }
      const ctx = serviceCtx({ units: deliverableUnits });
      const service = new WorkplanServiceV12(ctx, { storeDir: join(dir, `${name}-store`) });
      const base = service.store.loadSettings();
      service.store.saveSettings({
        ...base,
        foundation: { ...base.foundation, planIsolation: 'isolated' },
      });
      const agent = {
        id: `root-${name}`,
        session: { id: `root-${name}`, cwd: origin, header: { model: { provider: 'muse', model: 'x-model' } } },
        model: { current: () => ({ provider: 'muse', model: 'x-model', reasoningEffort: 'high' }) },
      };
      const plan = await service.createOrRefreshPlan({ agent, taskText: '生成成品并交付给用户' });
      assert.ok(plan.cwd !== origin, '隔离模式下计划应在带计划编号的专用目录工作');
      const reportContent =
        '这是交付给用户的成品报告，结论完整、可供核对。' +
        '每一步依据都已写入正文，方便读者逐项验证。'.repeat(30) +
        ' 关键维度：F1 核心动因；F2 交付质量。';
      const runner = service.childRunner;
      runner.reserveBinding = (p) => ({
        childId: 'child-pub',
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
      });
      runner.measureIncrementalUsage = () => null;
      runner.disposeBinding = async () => {};
      runner.runUnit = async ({ binding }) => {
        const unitId = binding.unitSpec.id;
        const isDeliverable = binding.unitSpec.deliverable;
        const fileName = isDeliverable ? 'report.md' : 'a.md';
        writeFileSync(
          join(binding.cwd ?? origin, fileName),
          isDeliverable ? reportContent : '资料整理结果',
          'utf8',
        );
        const report = {
          summary: isDeliverable ? '成品已写完' : '资料整理完成',
          files: [fileName],
          facts: ['已生成'],
          gaps: [],
          coveredFactorIds: [isDeliverable ? 'F2' : 'F1'],
        };
        return { receipt: {}, report, outcome: { kind: 'reported', report } };
      };
      runner.continueUnit = async () => {
        throw new Error('本用例不应触发续跑');
      };
      const done = await service.runPlan({ agent, planId: plan.id });
      return { done, origin, reportContent };
    };

    // 情况一：最终位置已有不同内容文件 → 绝不覆盖，记录冲突，且不能显示完成
    const conflictCase = await runCase('conflict', '旧报告内容，不能被静默覆盖');
    assert.equal(conflictCase.done.state, 'blocked', conflictCase.done.units[0]?.failureMessage ?? '');
    assert.ok(
      conflictCase.done.events.some((e) => e.text.includes('交付发布受阻')),
      '必须留下可读的受阻原因，不能只当成功发布手记',
    );
    assert.equal(readFileSync(join(conflictCase.origin, 'report.md'), 'utf8'), '旧报告内容，不能被静默覆盖');
    const conflictLog = conflictCase.done.foundation?.deliveryPublishLog ?? [];
    assert.equal(conflictLog.length, 1);
    assert.equal(conflictLog[0].ok, false);
    assert.equal(conflictLog[0].conflict, true);

    // 情况二：最终位置没有同名文件 → 正常发布并写来源头
    const cleanCase = await runCase('clean', undefined);
    assert.equal(cleanCase.done.state, 'done', cleanCase.done.units[0]?.failureMessage ?? '');
    assert.equal(readFileSync(join(cleanCase.origin, 'report.md'), 'utf8'), cleanCase.reportContent);
    assert.ok(existsSync(join(cleanCase.origin, 'report.md.provenance.json')));
    const cleanLog = cleanCase.done.foundation?.deliveryPublishLog ?? [];
    assert.equal(cleanLog.length, 1);
    assert.equal(cleanLog[0].ok, true);
    assert.equal(cleanLog[0].conflict, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
