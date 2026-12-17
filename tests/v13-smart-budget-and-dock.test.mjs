import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createLedger } from '../lib/cognitive/clarification.js';
import { buildDefaultUniversalFactors } from '../lib/cognitive/factor-discovery.js';
import { compilePlanDraft } from '../lib/cognitive/planner.js';
import { deriveLivePlanStatus, liveDockVisible } from '../lib/runtime/status.js';
import { defaultSettings, WorkplanStoreV12 } from '../lib/runtime/store.js';
import { applyUserCeiling, budgetHistoryFromPlans, createSmartBudget, reconcileSmartBudget } from '../lib/economy/smart-budget.js';
import { WorkplanServiceV12 } from '../lib/service/service.js';

function makeUnits(high = false) {
  return [
    {
      id: 'U1', title: '资料整理', role: 'collect', dependsOn: [], capabilities: ['read', 'write'],
      outputs: ['a.md'], factorIds: [], clauseIds: [], effort: high ? 'high' : 'low', complexityScore: high ? 90 : 18,
    },
    {
      id: 'U2', title: '交付成品', role: 'synthesize', dependsOn: ['U1'], capabilities: ['read', 'write'],
      outputs: ['report.md'], factorIds: [], clauseIds: [], effort: high ? 'high' : 'low', deliverable: true, complexityScore: high ? 92 : 22,
    },
  ];
}

function makePlan({ high = false, settings = defaultSettings(), planId = 'wp13-dock', sessionId = 's-dock', dir = '/tmp' } = {}) {
  const ledger = createLedger('测试任务：需要多步研究并产出报告');
  const factors = buildDefaultUniversalFactors(ledger, ['read', 'write', 'shell']).factors;
  const fids = factors.map((f) => f.id);
  const clauseIds = ledger.mandatoryClauses.map((c) => c.id);
  return compilePlanDraft({
    planId, sessionId, cwd: dir, ledger, factors,
    availableCapabilities: ['read', 'write', 'shell'], settings,
    parsedUnits: makeUnits(high).map((unit) => ({ ...unit, factorIds: unit.factorIds.length ? unit.factorIds : [fids[0]], clauseIds })),
  });
}

function rootAgent(sessionId, cwd) {
  return { id: `root-${sessionId}`, session: { id: sessionId, cwd, header: {} } };
}

test('状态条只在真正开工后显示；暂停保留，交付/取消/归档隐藏', () => {
  const plan = makePlan();
  assert.equal(liveDockVisible({ ...plan, state: 'ready' }), false, '只是准备好、还没开工，不显示');
  assert.equal(liveDockVisible({ ...plan, state: 'awaiting_clarification' }), false, '等用户补充要求时还没有开工');
  const running = { ...plan, state: 'running', executionStartedAt: 100 };
  assert.equal(liveDockVisible(running), true, '第一步真正开始后显示');
  assert.equal(liveDockVisible({ ...running, state: 'paused_user' }), true, '暂停仍保留，方便看卡在哪里');
  assert.equal(liveDockVisible({ ...running, state: 'paused_budget' }), true);
  assert.equal(liveDockVisible({ ...running, state: 'blocked' }), true);
  assert.equal(liveDockVisible({ ...running, state: 'done' }), false, '交付后收起');
  assert.equal(liveDockVisible({ ...running, state: 'done_with_gaps' }), false);
  assert.equal(liveDockVisible({ ...running, state: 'cancelled' }), false);
  assert.equal(liveDockVisible({ ...running, archived: true }), false);
  assert.equal(deriveLivePlanStatus({ ...plan, state: 'ready' }).dockVisible, false, '服务端快照也要把“未开工”如实带给界面');
  assert.equal(deriveLivePlanStatus(running).dockVisible, true, '服务端快照要在开工后允许界面显示');
});

test('智能额度会随复杂度提高，而且同一计划不与旧里程碑同时自动放款', () => {
  const low = createSmartBudget(makeUnits(false).map((spec) => ({ spec, state: 'pending', tokens: { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, billedTokens: 0 } })), defaultSettings());
  const high = createSmartBudget(makeUnits(true).map((spec) => ({ spec, state: 'pending', tokens: { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, billedTokens: 0 } })), defaultSettings());
  assert.ok(high.smartBudget && high.smartBudget.autoCeilingTokens > low.smartBudget.autoCeilingTokens, '复杂任务应得到更高的自动顶线');
  assert.equal(low.autoMilestone, false);
  assert.equal(low.totalLimitTokens, low.smartBudget.autoCeilingTokens);
  assert.ok(low.limitTokens < low.totalLimitTokens, '先只放行当前这一批，不把全部额度一次塞进去');
  const milestone = createSmartBudget(makeUnits(false).map((spec) => ({ spec, state: 'pending', tokens: { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, billedTokens: 0 } })), { ...defaultSettings(), autoBudgetMode: 'milestone' });
  assert.equal(milestone.smartBudget, undefined, '同一计划不得同时启用两套自动额度');
  assert.equal(milestone.autoMilestone, true);
  const fixed = createSmartBudget(makeUnits(false).map((spec) => ({ spec, state: 'pending', tokens: { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, billedTokens: 0 } })), { ...defaultSettings(), autoBudgetMode: 'fixed' });
  assert.equal(fixed.smartBudget, undefined);
  assert.notEqual(fixed.autoMilestone, true);
});

test('本机历史用量会校正估算；验收专款在生产阶段不可挪用，验收时才放行', () => {
  const units = makeUnits(true).map((spec) => ({ spec, state: 'pending', tokens: { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, billedTokens: 0 } }));
  const noHistory = createSmartBudget(units, defaultSettings());
  const withHistory = createSmartBudget(units, defaultSettings(), [
    { complexityScore: 90, tokens: 5_000_000 },
    { complexityScore: 92, tokens: 6_000_000 },
  ]);
  assert.ok(withHistory.smartBudget.autoCeilingTokens > noHistory.smartBudget.autoCeilingTokens, '历史真实用量高时应提高估算');
  assert.equal(withHistory.smartBudget.historySamples, 2, '应如实记录参考样本数量');
  const plan = { ...makePlan({ high: true }), budget: withHistory, usage: { ...makePlan({ high: true }).usage, billedTokens: withHistory.limitTokens } };
  const released = reconcileSmartBudget(plan, 'dispatch', { nextUnitIds: ['U1', 'U2'] });
  assert.ok(released.plan.budget.smartBudget);
  assert.ok(
    released.plan.budget.limitTokens <= released.plan.budget.smartBudget.autoCeilingTokens - released.plan.budget.smartBudget.qualityReserveTokens,
    '生产中最多只能用到扣除验收专款后的额度',
  );
  assert.equal(released.plan.budget.smartBudget.reserveReleased, false);
  const audit = reconcileSmartBudget(plan, 'audit');
  assert.equal(audit.plan.budget.smartBudget.reserveReleased, true);
  assert.equal(audit.plan.budget.limitTokens, audit.plan.budget.smartBudget.autoCeilingTokens, '验收时才放行整笔专款');
});

test('用户亲手设的上限永远优先，自动机制不能越过；旧计划没有智能额度时完全不变', () => {
  const plan = makePlan({ high: true });
  const capped = applyUserCeiling(plan, 500_000, false);
  assert.equal(capped.budget.smartBudget.userCeilingTokens, 500_000);
  assert.equal(capped.budget.totalLimitTokens, 500_000);
  assert.ok(capped.budget.limitTokens - capped.budget.smartBudget.qualityReserveTokens <= 500_000);
  const grown = reconcileSmartBudget({ ...capped, units: capped.units.map((unit) => ({ ...unit, state: 'done', tokens: { ...unit.tokens, billedTokens: 9_000_000 } })) }, 'dispatch', { allowCeilingGrowth: true });
  assert.equal(grown.plan.budget.smartBudget.userCeilingTokens, 500_000, '账本怎么长都不能越过用户上限');
  const old = { ...plan, budget: { limitTokens: 800_000, pausedByLimit: false } };
  assert.equal(reconcileSmartBudget(old, 'dispatch').changed, false);
  assert.equal(reconcileSmartBudget(old, 'audit').changed, false);
});

test('根代理用量只记到工作计划相关轮次，子任务会话和普通闲聊不重复计费', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp13-root-usage-'));
  try {
    const plan = makePlan({ planId: 'wp13-root', sessionId: 's-root', dir });
    const service = new WorkplanServiceV12({ tools: { register: () => () => {} }, systemPrompt: { section: () => () => {}, context: () => () => {} }, effect: (fn) => fn?.(), inject: () => {}, on: () => () => {} }, { storeDir: join(dir, 'store') });
    service.store.savePlan({ ...plan, rootUsage: { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, billedTokens: 0 }, rootUsageStatus: 'observed' });
    // 普通聊天轮次：没有工作计划工具，不应记账。
    service.onRootSessionEvent('s-root', { type: 'assistant/message', data: { turn: 1, usage: { inputTokens: 1000, outputTokens: 100 } } });
    service.onRootSessionEvent('s-root', { type: 'turn/end', data: { turn: 1 } });
    assert.equal(service.store.loadPlan(plan.id).usage.billedTokens, 0);
    // 工作计划轮次：调用工具那一句话的用量也要补记，后续同轮答复继续记。
    service.onRootSessionEvent('s-root', { type: 'assistant/message', data: { turn: 2, usage: { inputTokens: 100, outputTokens: 50 } } });
    service.onRootSessionEvent('s-root', { type: 'tool/call', data: { turn: 2, name: 'dsh_workplan_run' } });
    service.onRootSessionEvent('s-root', { type: 'assistant/message', data: { turn: 2, usage: { inputTokens: 30, outputTokens: 20 } } });
    service.onRootSessionEvent('s-root', { type: 'turn/end', data: { turn: 2 } });
    // 子任务会话即使发生用量，也不能混进根账本。
    service.onRootSessionEvent('child-session', { type: 'assistant/message', data: { turn: 3, usage: { inputTokens: 5000, outputTokens: 5000 } } });
    service.onRootSessionEvent('child-session', { type: 'tool/call', data: { turn: 3, name: 'dsh_workplan_run' } });
    service.onRootSessionEvent('child-session', { type: 'turn/end', data: { turn: 3 } });
    const saved = service.store.loadPlan(plan.id);
    assert.equal(saved.usage.billedTokens, 200);
    assert.equal(saved.rootUsage.billedTokens, 200);
    assert.equal(saved.rootUsageStatus, 'observed');
    service.dispose?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('旧设置明确关闭自动追加时保留为用户选择；新设置默认智能方式', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp13-settings-'));
  try {
    const store = new WorkplanStoreV12(join(dir, 'store'));
    const base = store.loadSettings();
    assert.equal(base.autoBudgetMode, 'smart');
    store.saveSettings({ ...base, milestoneMode: 'off' });
    assert.equal(store.loadSettings().autoBudgetMode, 'smart');
    const dir2 = mkdtempSync(join(tmpdir(), 'wp13-settings-'));
    try {
      const store2 = new WorkplanStoreV12(join(dir2, 'store'));
      // 模拟旧设置文件：没有 autoBudgetMode，但用户明确关闭过里程碑。
      store2.saveSettings({ ...base, autoBudgetMode: undefined, milestoneMode: 'off' });
      assert.equal(store2.loadSettings().autoBudgetMode, 'fixed');
    } finally {
      rmSync(dir2, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
