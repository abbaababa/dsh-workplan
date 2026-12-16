/**
 * 批次7 测试（12.2.1 智能拆解增补：①大步裂解 ②看伤开方 ③理解回执进对话）
 * 全部使用纯函数与假夹具，零外部付费模型调用。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { repairEscalationSteps } from '../lib/economy/effort.js';
import {
  compilePlanDraft,
  splitBlockedUnitIntoSteps,
} from '../lib/cognitive/planner.js';
import { buildRepairAdvisorMemo } from '../lib/runtime/scheduler.js';
import { createLedger } from '../lib/cognitive/clarification.js';
import { buildDefaultUniversalFactors } from '../lib/cognitive/factor-discovery.js';
import { WorkplanStoreV12 } from '../lib/runtime/store.js';
import { WorkplanServiceV12 } from '../lib/service/service.js';

function makePlanFixture({ cwd, blockedUnitId = 'U3', gaps = [] } = {}) {
  const ledger = createLedger('批次7 裂解夹具：某复杂分析任务');
  const factors = buildDefaultUniversalFactors(ledger, ['read', 'write']).factors;
  const plan = compilePlanDraft({
    sessionId: 'sess-b7',
    cwd,
    parsedUnits: [
      {
        id: 'U1',
        title: '资料采集',
        role: 'collect',
        objective: '收集资料',
        dependsOn: [],
        capabilities: ['read', 'write'],
        computeToCode: false,
        deliverable: false,
        factorIds: ['F1'],
        clauseIds: [],
        outputs: ['workplan/u1_facts.json'],
        checks: [{ kind: 'file_exists', path: 'workplan/u1_facts.json' }],
        effort: 'low',
      },
      {
        id: 'U2',
        title: '深度分析',
        role: 'analyze',
        objective: '多维深析',
        dependsOn: ['U1'],
        capabilities: ['read', 'write'],
        computeToCode: false,
        deliverable: false,
        factorIds: ['F1', 'F2'],
        clauseIds: [],
        outputs: ['workplan/u2_analysis.md'],
        checks: [{ kind: 'file_exists', path: 'workplan/u2_analysis.md' }],
        effort: 'high',
      },
      {
        id: 'U3',
        title: '最终成品装配',
        role: 'synthesize',
        objective: '装配终稿',
        dependsOn: ['U1', 'U2'],
        capabilities: ['read', 'write'],
        computeToCode: false,
        deliverable: true,
        factorIds: ['F1', 'F2'],
        clauseIds: [],
        outputs: ['workplan/final.md'],
        checks: [{ kind: 'file_exists', path: 'workplan/final.md' }],
        effort: 'high',
      },
    ],
    ledger,
    factors,
    availableCapabilities: ['read', 'write'],
    settings: {
      defaultBudgetTokens: 800_000,
      usdLimitPerTask: undefined,
      effortPolicy: 'balanced',
      sidekick: { enabled: false },
      foundation: undefined,
      clarificationMode: 'once_fused',
    },
  });
  // 把 U3 置为 blocked 并携带验收缺口，模拟空转熔断后的状态
  const units = plan.units.map((u) =>
    u.spec.id === blockedUnitId
      ? {
          ...u,
          state: 'blocked',
          repairRounds: 2,
          verifyResult: { passed: false, passedCount: 1, totalCount: 3, gaps, checkedAt: Date.now() },
        }
      : u,
  );
  return { ...plan, units, state: 'blocked' };
}

test('批次7·②看伤开方：缺口轻重决定加力档数（≥4重伤一次两档，2~3中伤一档，1轻伤首轮不升次轮一档）', () => {
  assert.equal(repairEscalationSteps(5, 1), 2);
  assert.equal(repairEscalationSteps(4, 2), 2);
  assert.equal(repairEscalationSteps(3, 1), 1);
  assert.equal(repairEscalationSteps(2, 2), 1);
  assert.equal(repairEscalationSteps(1, 1), 0, '轻伤首轮原档定向补，省思考链');
  assert.equal(repairEscalationSteps(1, 2), 1, '轻伤次轮仍不过才加力一档');
  assert.equal(repairEscalationSteps(0, 1), 1, '无明细缺口时保守兜底一档');
});

test('批次7·②看伤开方：参谋建议书选项2指引大步裂解', () => {
  const memo = buildRepairAdvisorMemo(['缺口甲', '缺口乙'], 2, 2);
  assert.ok(memo.includes('大步裂解'), '建议书应列出裂解选项');
  assert.ok(memo.includes('split_unit'), '建议书应给出裂解调用方式');
  assert.ok(memo.includes('缺口甲'));
});

test('批次7·①大步裂解：缺口<3裂解为2步、链式依赖、收尾步全额继承', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp-b7-'));
  try {
    const plan = makePlanFixture({ cwd: dir, blockedUnitId: 'U3', gaps: ['缺口一'] });
    const split = splitBlockedUnitIntoSteps(plan, 'U3');
    assert.ok(split, '裂解应成功');
    const ids = split.units.map((u) => u.spec.id);
    assert.deepEqual(ids, ['U1', 'U2', 'U3s1', 'U3s2'], '原位替换为两个裂解子步骤');
    const s1 = split.units.find((u) => u.spec.id === 'U3s1');
    const s2 = split.units.find((u) => u.spec.id === 'U3s2');
    assert.deepEqual([...s1.spec.dependsOn].sort(), ['U1', 'U2'], '首段继承原依赖');
    assert.deepEqual(s2.spec.dependsOn, ['U3s1'], '链式依赖指向首段');
    assert.equal(s1.spec.deliverable, false);
    assert.equal(s2.spec.deliverable, true, '成品标记由收尾步继承');
    assert.deepEqual(s2.spec.outputs, ['workplan/final.md'], '产物由收尾步继承');
    const originalU3 = plan.units.find((u) => u.spec.id === 'U3');
    assert.deepEqual(
      [...s2.spec.factorIds].sort(),
      [...originalU3.spec.factorIds].sort(),
      '要素责任全额归收尾步（含规划期兜底补挂的要素）',
    );
    assert.ok(s2.spec.objective.includes('缺口一'), '收尾目标逐条带缺口');
    assert.ok(s1.spec.objective.includes('缺口一'), '首段目标带缺口');
    assert.ok(split.units.every((u) => u.state === 'pending' || u.state === 'done'), '裂解步应从 pending 重跑，已完成步不受影响');
    const evt = split.events[split.events.length - 1];
    assert.equal(evt.kind, 'unit_split', '裂解事件上链');
    assert.ok(evt.text.includes('U3s1') && evt.text.includes('U3s2'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('批次7·①大步裂解：缺口≥3裂解为3步且下游依赖改接、拓扑无环', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp-b7-'));
  try {
    const plan = makePlanFixture({ cwd: dir, blockedUnitId: 'U2', gaps: ['缺口A', '缺口B', '缺口C', '缺口D'] });
    const split = splitBlockedUnitIntoSteps(plan, 'U2');
    assert.ok(split);
    const ids = split.units.map((u) => u.spec.id);
    assert.deepEqual(ids, ['U1', 'U2s1', 'U2s2', 'U2s3', 'U3'], '三段裂解且原位有序');
    const u3 = split.units.find((u) => u.spec.id === 'U3');
    assert.deepEqual([...u3.spec.dependsOn].sort(), ['U1', 'U2s3'], '下游 U2 依赖已改接到收尾步并保留 U1');
    // 拓扑阶段号必须随新链重算且无环
    const stageOf = (id) => split.units.find((u) => u.spec.id === id).spec.stageIndex;
    assert.ok(stageOf('U2s1') < stageOf('U2s2') && stageOf('U2s2') < stageOf('U2s3'), '裂解链阶段递增');
    assert.ok(stageOf('U3') > stageOf('U2s3'), '改接后 U3 仍在收尾步之后');
    const factorOwner = split.factors.map((f) => f.assignedUnits).flat();
    assert.ok(factorOwner.includes('U2s3'), '要素责任改挂到收尾步');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('批次7·①大步裂解：非受阻或不存在步骤拒绝裂解', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp-b7-'));
  try {
    const plan = makePlanFixture({ cwd: dir });
    assert.equal(splitBlockedUnitIntoSteps(plan, 'U9'), null, '不存在的步骤不裂解');
    assert.equal(splitBlockedUnitIntoSteps(plan, 'U1'), null, 'pending 步骤不裂解');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('批次7·①大步裂解：service.control split_unit 端到端裂解并保存，resume 可续跑', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp-b7-'));
  try {
    const store = new WorkplanStoreV12(join(dir, 'store'));
    const blocked = makePlanFixture({ cwd: dir, blockedUnitId: 'U3', gaps: ['缺口一', '缺口二', '缺口三'] });
    if (!store.loadPlan(blocked.id)) store.savePlan(blocked);
    const service = new WorkplanServiceV12(
      {
        tools: { register: () => () => {} },
        systemPrompt: { section: () => () => {}, context: () => () => {} },
      },
      {},
      join(dir, 'store'),
    );
    const out = await service.control({
      sessionId: blocked.sessionId,
      planId: blocked.id,
      agent: { id: 'lead', session: { id: blocked.sessionId, cwd: dir, header: {} } },
      action: 'split_unit',
    });
    assert.equal(out.ok, true, `裂解应成功：${out.note}`);
    const saved = store.loadPlan(blocked.id);
    const ids = saved.units.map((u) => u.spec.id);
    assert.deepEqual(ids, ['U1', 'U2', 'U3s1', 'U3s2', 'U3s3'], '缺口3条裂解为3段');
    assert.ok(out.note.includes('resume'), '提示用户如何继续');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
