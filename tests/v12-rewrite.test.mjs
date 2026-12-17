import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { parseCriticResponse } from '../lib/cognitive/critic.js';
import { compilePlanDraft } from '../lib/cognitive/planner.js';
import { createLedger } from '../lib/cognitive/clarification.js';
import { buildDefaultUniversalFactors } from '../lib/cognitive/factor-discovery.js';
import { defaultSettings } from '../lib/runtime/store.js';
import { parseAssertionAudit } from '../lib/verify/assertions.js';
import { WorkplanServiceV12 } from '../lib/service/service.js';

function mockCtx() {
  return {
    tools: { register: () => () => {}, listNames: () => ['read', 'write', 'bash', 'web_search', 'web_fetch'] },
    systemPrompt: { section: () => () => {}, context: () => () => {} },
    effect: (fn) => fn?.(),
    inject: () => {},
    on: () => () => {},
  };
}

function agentFor(sessionId, cwd) {
  return {
    id: 'root-' + sessionId,
    session: { id: sessionId, cwd, header: { model: { provider: 'deepseek', model: 'deepseek-chat' } } },
    model: { current: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) },
  };
}

function makePlan(cwd, sessionId, planId) {
  const ledger = createLedger('任务甲：做一份股票投资分析报告');
  const factors = buildDefaultUniversalFactors(ledger, ['read', 'write', 'shell']).factors;
  return compilePlanDraft({
    planId,
    sessionId,
    cwd,
    ledger,
    factors,
    availableCapabilities: ['read', 'write', 'shell'],
    settings: defaultSettings(),
    parsedUnits: [
      {
        id: 'U1', title: '收集材料', role: 'collect', dependsOn: [], capabilities: ['read'],
        outputs: ['workplan/notes.md'], factorIds: ['F1'], clauseIds: ['C1'], effort: 'low',
      },
      {
        id: 'U2', title: '最终成品', role: 'synthesize', dependsOn: ['U1'], capabilities: ['write', 'shell'],
        deliverable: true, outputs: ['report.md'], factorIds: ['F2', 'F3', 'F4', 'F5'], clauseIds: ['C1'], effort: 'high',
      },
    ],
  });
}

test('重写·新任务默认不再带美元硬上限、影子美元默认关闭', () => {
  const settings = defaultSettings();
  assert.equal(settings.usdLimitPerTask, undefined, '新任务不得再默认带 US$2 硬刹车');
  assert.equal(settings.foundation?.shadowUsdLedger, false, '影子美元账默认关闭，只保留历史/显式启用能力');
});

test('重写·终审无法解析时绝不放行', () => {
  const unit = { spec: { id: 'U1' } };
  const report = parseCriticResponse('Here is my review but no JSON at all', unit);
  assert.equal(report.approved, false, '解析失败只能表示不知道，不能判通过');
  assert.equal(report.auditUnparsable, true);
  assert.equal(report.auditState, 'unverified');
});

test('重写·漏审断言标为覆盖缺口，不冒充内容错误', () => {
  const parsed = parseAssertionAudit(
    JSON.stringify({ approved: true, summary: '只审了一条', gaps: [], assertions: [{ id: 'A1', verdict: 'ok' }] }),
    ['A1', 'A2', 'A3'],
  );
  assert.equal(parsed.approved, false);
  const coverage = parsed.gaps.find((g) => g.kind === 'coverage');
  assert.ok(coverage, '漏审应有独立的覆盖缺口类型');
  assert.deepEqual(parsed.audit.missingIds, ['A2', 'A3']);
});

test('重写·预算动作不再把小于一万的值当成“加 40 万”并删除旧美元记录', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-rewrite-budget-'));
  try {
    const service = new WorkplanServiceV12(mockCtx(), { storeDir: join(dir, 'store') });
    const plan = makePlan(dir, 's-budget', 'wp12-rewrite-budget');
    const legacy = { ...plan, budget: { ...plan.budget, usdLimit: 2, limitTokens: 800_000 } };
    service.store.savePlan(legacy);
    const before = service.store.loadPlan(legacy.id);
    const result = await service.control({
      sessionId: 's-budget',
      planId: legacy.id,
      agent: agentFor('s-budget', dir),
      action: 'budget',
      value: 6,
    });
    assert.equal(result.ok, false, '6 既不是合法的 token 额度，也不能被静默解释成美元');
    const after = service.store.loadPlan(legacy.id);
    assert.equal(after.budget.limitTokens, before.budget.limitTokens, '非法预算动作不得改动额度');
    assert.equal(after.budget.usdLimit, 2, '旧美元记录只能保留，不能因含糊参数被删');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('重写·同一会话的新任务不沿用上一题的题干与需求', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-rewrite-multitask-'));
  try {
    const service = new WorkplanServiceV12(mockCtx(), { storeDir: join(dir, 'store') });
    const agent = agentFor('s-multi', dir);
    const first = await service.createOrRefreshPlan({ agent, taskText: '任务甲：做一份股票投资分析报告' });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = await service.createOrRefreshPlan({ agent, taskText: '任务乙：规划一次家庭旅行方案' });
    assert.notEqual(second.id, first.id, '新任务必须生成新计划');
    assert.match(second.ledger.originalTask, /任务乙/);
    assert.ok(
      second.ledger.mandatoryClauses.every((c) => !c.text.includes('股票投资')),
      '上一题的题干与回答不得进入新任务合同',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
