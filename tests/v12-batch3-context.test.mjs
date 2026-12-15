import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createLedger } from '../lib/cognitive/clarification.js';
import { buildDefaultUniversalFactors } from '../lib/cognitive/factor-discovery.js';
import { compilePlanDraft } from '../lib/cognitive/planner.js';
import { createFoundationState } from '../lib/runtime/foundation.js';
import { captureCatalogSnapshot } from '../lib/runtime/catalog.js';
import { defaultSettings } from '../lib/runtime/store.js';
import {
  materializeRequirementsReference,
  packRequirements,
  requirementsFingerprint,
} from '../lib/verify/context.js';
import { buildUnitExecutionPrompt } from '../lib/verify/prompt-trim.js';

function makePlan(cwd, planId) {
  const ledger = createLedger('稳定前缀与引用上下文测试');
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
  return { ...compiled, factors };
}

test('批次3·长需求用“引用+索引+指纹”替代重复全文；短需求保持内联；非隔离不落用户目录', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-b3-ctx-'));
  try {
    const base = makePlan(dir, 'wp12-b3-ctx');
    const foundation = createFoundationState({
      settings: defaultSettings().foundation,
      storeRootDir: join(dir, 'store'),
      planId: base.id,
    });
    const longBrief = `用户全部要求：${'需要严谨核对来源并写明缺口。'.repeat(200)}`;
    assert.ok(longBrief.length > 1500);
    const plan = {
      ...base,
      cwd: foundation.workspaceDir,
      foundation,
      ledger: { ...base.ledger, fusedBrief: longBrief },
    };
    const packed = packRequirements(plan);
    assert.equal(packed.mode, 'reference');
    assert.equal(packed.fingerprint, requirementsFingerprint(longBrief));
    assert.ok(packed.savedChars > 0);
    assert.match(packed.text, /引用式上下文/);
    assert.match(packed.text, /requirements\.md/);

    const record = materializeRequirementsReference(plan);
    assert.ok(record);
    assert.equal(record.mode, 'reference');
    assert.equal(record.requirementsFingerprint, packed.fingerprint);
    assert.ok(existsSync(join(plan.cwd, 'requirements.md')));
    assert.equal(readFileSync(join(plan.cwd, 'requirements.md'), 'utf8'), longBrief, '引用文件必须完整无损');
    assert.match(record.cacheImpact, /静态公共前缀未动|动态层/);

    const prompt = buildUnitExecutionPrompt(plan, plan.units[0].spec);
    assert.match(prompt, /requirements\.md/, '长需求提示应给出引用文件');
    assert.match(prompt, new RegExp(packed.fingerprint.slice(0, 16)), '提示必须带需求指纹');
    assert.equal(prompt.includes('需要严谨核对来源并写明缺口。'.repeat(20)), false, '重复全文不应再整段内联');
    // 静态执行纪律仍在最前面（稳定前缀）
    assert.ok(prompt.startsWith('【执行原则（通用高质省额度协议）】'));
    assert.match(prompt, /证据纪律：[\s\S]*evidence id/, '静态前缀必须包含证据编号纪律，避免修补时引用不存在的证据 id');
    const repairPlan = {
      ...plan,
      units: plan.units.map((u, i) =>
        i === 0 ? { ...u, repairInstruction: 'TEST-REPAIR-GAP：只补来源缺口' } : u,
      ),
    };
    assert.match(
      buildUnitExecutionPrompt(repairPlan, repairPlan.units[0].spec),
      /终审缺口定向修补[\s\S]*TEST-REPAIR-GAP/,
      '终审失败后恢复的定向修补指令必须进入子步骤提示',
    );

    // 短需求：内联
    const shortBrief = '简短需求：写一份两百字说明。';
    const shortPacked = packRequirements({ ...plan, ledger: { ...plan.ledger, fusedBrief: shortBrief } });
    assert.equal(shortPacked.mode, 'inline');
    assert.equal(shortPacked.savedChars, 0);
    assert.ok(shortPacked.text.includes(shortBrief));

    // 非隔离模式：不往用户目录落文件，回退内联
    const shadowPlan = {
      ...plan,
      cwd: dir,
      foundation: { ...foundation, workspaceDir: foundation.workspaceDir },
      ledger: { ...plan.ledger, fusedBrief: longBrief + '（非隔离）' },
    };
    const noRecord = materializeRequirementsReference(shadowPlan);
    assert.equal(noRecord, undefined);
    assert.equal(existsSync(join(dir, 'requirements.md')), false, '非隔离模式不得往用户目录写需求文件');
    assert.equal(packRequirements(shadowPlan).mode, 'inline');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('批次3·模型目录/能力指纹：记录抓取来源与时间；接口不可用或失败不编造', async () => {
  const calls = [];
  const llmWithCatalog = {
    listModels: async (provider) => {
      calls.push(provider);
      return [
        { provider: 'muse', id: 'meta/muse-ember-1.1:free', name: 'Muse Free' },
        { provider: 'muse', id: 'qwen/qwen3-coder:free' },
        { provider: 'muse', id: '' },
      ];
    },
    resolveModelInfo: async (provider, model) => ({
      provider,
      id: model,
      reasoning: { efforts: [{ id: 'low' }, { id: 'high' }, { id: 'max' }], defaultEffort: 'high' },
    }),
  };
  const snap = await captureCatalogSnapshot(llmWithCatalog, { provider: 'muse', model: 'meta/muse-ember-1.1:free' });
  assert.equal(snap.available, true);
  assert.equal(snap.source, 'ctx.llm.listModels(provider)');
  assert.equal(snap.modelCount, 2, '空 id 条目应被过滤');
  assert.deepEqual(calls, ['muse']);
  assert.equal(snap.primaryCapabilities?.supported, true);
  assert.deepEqual(snap.primaryCapabilities?.efforts, ['low', 'high', 'max']);
  assert.ok(snap.capturedAt > 0);

  const noApi = await captureCatalogSnapshot({}, { provider: 'muse', model: 'x' });
  assert.equal(noApi.available, false);
  assert.equal(noApi.models, undefined, '接口不可用时不得编造模型目录');

  const failing = await captureCatalogSnapshot(
    {
      listModels: async () => {
        throw new Error('catalog boom');
      },
    },
    { provider: 'muse', model: 'x' },
  );
  assert.equal(failing.available, false);
  assert.match(failing.note ?? '', /catalog boom|失败/);
});
