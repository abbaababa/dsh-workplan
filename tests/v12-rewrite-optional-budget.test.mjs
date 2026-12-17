import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  applyPlanBudgetOptions,
  checkBudgetGate,
  createBudgetState,
} from '../lib/economy/ledger.js';
import { WorkplanServiceV12 } from '../lib/service/service.js';

function mockCtx() {
  const ctx = {
    tools: {
      register: () => () => {},
      listNames: () => ['read', 'write', 'bash'],
    },
    systemPrompt: { section: () => () => {}, context: () => () => {} },
    effect: (fn) => fn?.(),
    inject: () => {},
    on: () => () => {},
  };
  ctx.inject = (_deps, fn) => fn?.(ctx);
  return ctx;
}

function usageWith(overrides = {}) {
  const inputTokens = overrides.inputTokens ?? 0;
  const outputTokens = overrides.outputTokens ?? 0;
  return {
    requests: 1,
    inputTokens,
    outputTokens,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    billedTokens: inputTokens + outputTokens,
    ...overrides,
  };
}

function planWith({ budget, usage, model = 'deepseek-chat', provider = 'deepseek' }) {
  return {
    id: 'wp12-opt-budget',
    schemaVersion: 12,
    state: 'running',
    units: [
      {
        spec: { id: 'U1' },
        attempts: 1,
        repairRounds: 0,
        tokens: usage,
      },
    ],
    usage,
    budget,
    foundation: {
      userModelPolicy: { provider, model },
    },
  };
}

test('可选里程碑：未开启时不分段；开启后当前段用完不硬停，到总上限才停', () => {
  const off = applyPlanBudgetOptions(createBudgetState(800_000, undefined, 4), 4, {});
  assert.equal(off.autoMilestone, undefined, '默认不能悄悄把预算分段');
  assert.equal(off.totalLimitTokens, undefined);

  const on = applyPlanBudgetOptions(createBudgetState(800_000, undefined, 4), 4, { milestoneMode: 'auto' });
  assert.equal(on.autoMilestone, true);
  assert.equal(on.limitTokens, 200_000, '首段是总上限的四分之一');
  assert.equal(on.totalLimitTokens, 800_000);
  assert.equal(on.milestoneTokens, 200_000);

  const afterSegment = planWith({ budget: on, usage: usageWith({ inputTokens: 250_000 }) });
  const gate = checkBudgetGate(afterSegment);
  assert.equal(gate.ok, true, '当前段 20 万已用超，但 80 万总上限没到，里程碑模式不应硬停');
  assert.equal(gate.worstRuler, 'tokens');

  const atTotal = planWith({ budget: on, usage: usageWith({ inputTokens: 850_000 }) });
  const totalGate = checkBudgetGate(atTotal);
  assert.equal(totalGate.ok, false, '到了总上限才暂停');
  assert.match(totalGate.plainNotice ?? '', /token 工作额度/);
});

test('可选钱包护栏：默认关闭；开启且单价已知时估算到线会暂停；未知单价不拿猜测金额叫停', () => {
  const baseOff = applyPlanBudgetOptions(createBudgetState(10_000_000, undefined, 4), 4, {});
  assert.equal(baseOff.walletGuardLimitUsd, undefined, '默认没有钱包护栏');

  const budget = applyPlanBudgetOptions(createBudgetState(10_000_000, undefined, 4), 4, {
    walletGuard: { enabled: true, limitUsd: 0.2 },
  });
  assert.equal(budget.walletGuardLimitUsd, 0.2);

  // DeepSeek 已知价：100 万未命中输入按 0.3 美元/百万计，约为 0.30 美元，超过 0.20 美元上限。
  const known = planWith({
    budget,
    usage: usageWith({ inputTokens: 1_000_000 }),
    model: 'deepseek-chat',
  });
  const knownGate = checkBudgetGate(known);
  assert.equal(knownGate.ok, false);
  assert.equal(knownGate.worstRuler, 'wallet');
  assert.match(knownGate.plainNotice ?? '', /钱包护栏/);

  // 未知价格的模型：不拿保守上界或猜测金额自动暂停。
  const unknown = planWith({
    budget,
    usage: usageWith({ inputTokens: 1_000_000 }),
    model: 'unknown-model',
    provider: 'custom',
  });
  assert.equal(checkBudgetGate(unknown).ok, true, '未知单价只能提示，不能自动停');
});

test('设置保存：里程碑与钱包护栏可以开启并持久化；钱包开启却没有有效上限时不生效', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-opt-settings-'));
  try {
    const service = new WorkplanServiceV12(mockCtx(), { storeDir: join(dir, 'store') });
    const defaults = service.getSettings();
    assert.equal(defaults.milestoneMode, 'auto');
    assert.equal(defaults.walletGuard?.enabled, false);

    const enabled = service.updateSettings({
      milestoneMode: 'auto',
      walletGuard: { enabled: true, limitUsd: 0.75 },
    });
    assert.equal(enabled.milestoneMode, 'auto');
    assert.equal(enabled.walletGuard?.enabled, true);
    assert.equal(enabled.walletGuard?.limitUsd, 0.75);
    const loaded = service.getSettings();
    assert.equal(loaded.milestoneMode, 'auto');
    assert.equal(loaded.walletGuard?.limitUsd, 0.75);

    const blockedNoLimit = service.updateSettings({ walletGuard: { enabled: true } });
    // 已有 .75 上限时开启仍有效；如果从未有过上限，则不生效。这里验证不会丢掉已有上限。
    assert.equal(blockedNoLimit.walletGuard?.enabled, true);
    assert.equal(blockedNoLimit.walletGuard?.limitUsd, 0.75);
    const disabled = service.updateSettings({ walletGuard: { enabled: false } });
    assert.equal(disabled.walletGuard?.enabled, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
