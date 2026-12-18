// 批次6·智能经济与参谋制：⑥1 微小动作小额预留＋⑥2 映射可见＋⑥3 免费副手默认关
// ＋⑦1 增量终审指纹复用＋⑦3 证据摘要确定性排序＋⑧1 参谋建议书＋⑧2 双采样合议＋⑧3 证据锚定降级＋⑧4 质量账单透出
// 全部夹具均为假模型/假账本，零付费调用。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createLedger } from '../lib/cognitive/clarification.js';
import { buildDefaultUniversalFactors } from '../lib/cognitive/factor-discovery.js';
import { compilePlanDraft } from '../lib/cognitive/planner.js';
import { resolveEffectiveEffort } from '../lib/economy/effort.js';
import { recordObservedUsage } from '../lib/economy/pricing.js';
import { estimateReserveUsd } from '../lib/economy/usd-budget.js';
import { DEFAULT_FOUNDATION_SETTINGS } from '../lib/runtime/foundation.js';
import { defaultSettings, WorkplanStoreV12 } from '../lib/runtime/store.js';
import { executePlanLoop } from '../lib/runtime/scheduler.js';
import {
  auditFileFingerprints,
  auditFingerprintsUnchanged,
  parseAssertionAudit,
  reconcileDualSamples,
} from '../lib/verify/assertions.js';
import { summarizeEvidenceForPrompt } from '../lib/verify/evidence.js';
import { buildHotRepairPrompt } from '../lib/verify/prompt-trim.js';
import { WorkplanServiceV12 } from '../lib/service/service.js';

// ── ⑥1 微小动作小额探针预留：顺手拿瓶水不用预付整箱钱 ─────────────────────────

const FAKE_PLAN = { foundation: {}, usage: {} };

function reserveUsd(modelKey, phase) {
  return estimateReserveUsd(FAKE_PLAN, { provider: 'b6', model: modelKey }, { phase }).usd;
}

test('批次6·⑥1：有实测画像时预留按峰值×1.25 收缩，明显小于整箱预留', () => {
  const key = 'profiled-shrink';
  for (let i = 0; i < 3; i += 1) {
    recordObservedUsage({ provider: 'b6', model: key }, { inputTokens: 8000, outputTokens: 2000 });
  }
  const profiled = reserveUsd(key, 'repair');
  const full = reserveUsd('no-profile-full', 'repair');
  assert.ok(profiled < full, `画像预留(${profiled})必须小于整箱预留(${full})`);
  assert.ok(profiled > 0);
});

test('批次6·⑥1：画像峰值超过整箱时只收缩不放大，封顶为默认整箱预留', () => {
  const key = 'profiled-huge';
  recordObservedUsage(
    { provider: 'b6', model: key },
    { inputTokens: 1_000_000, outputTokens: 200_000 },
  );
  assert.equal(reserveUsd(key, 'repair'), reserveUsd('no-profile-cap', 'repair'));
});

test('批次6·⑥1：终审/热续跑等微小动作无画像时按小额探针预留', () => {
  const probeCritic = reserveUsd('probe-critic', 'critic');
  const probeResume = reserveUsd('probe-resume', 'warm-resume');
  const full = reserveUsd('probe-repair', 'repair');
  assert.ok(probeCritic < full, `终审探针预留(${probeCritic})必须小于整箱(${full})`);
  assert.ok(probeResume < full, `热续跑探针预留(${probeResume})必须小于整箱(${full})`);
});

// ── ⑥2 映射可见：转接头插上会有提示灯 ────────────────────────────────────────

test('批次6·⑥2：档位被就近映射时必须留下 mappedFrom 与通俗说明', () => {
  const spec = {
    id: 'U2',
    title: '交付成品：整理并核对全部资料，输出最终报告与结论（映射可见验证夹具）',
    role: 'synthesize',
    dependsOn: [],
    capabilities: ['read', 'write'],
    outputs: ['report.md'],
    factorIds: ['F1'],
    clauseIds: ['C1'],
    effort: 'high',
    deliverable: true,
  };
  const decision = resolveEffectiveEffort({
    spec,
    capabilities: { supported: true, efforts: ['low', 'medium'] },
  });
  assert.ok(decision.mappedFrom !== undefined, '被映射的原始档位必须被记录');
  assert.ok(
    typeof decision.mappedNote === 'string' && decision.mappedNote.includes('映射'),
    `必须给出用户看得懂的映射说明，实际：${decision.mappedNote}`,
  );
  assert.notEqual(decision.wireEffort, decision.mappedFrom, '下发档位不得等于不可支持的原始档位');
});

test('批次6·⑥2：模型直接支持所请档位时不产生映射痕迹（无提示灯＝没插转接头）', () => {
  const spec = {
    id: 'U1',
    title: '资料整理',
    role: 'collect',
    dependsOn: [],
    capabilities: ['read', 'write'],
    outputs: ['a.md'],
    factorIds: ['F1'],
    clauseIds: ['C1'],
    effort: 'low',
  };
  const decision = resolveEffectiveEffort({
    spec,
    capabilities: { supported: true, efforts: ['low', 'medium', 'high'] },
  });
  assert.equal(decision.mappedFrom, undefined);
  assert.equal(decision.mappedNote, undefined);
});

// ── ⑥3 免费副手默认关：不开会员不偷偷扣费 ───────────────────────────────────

test('批次6·⑥3：限流自动换用备用免费模型默认关闭，须用户明确授权', () => {
  // 顶层默认（⑥3）：不开会员不偷偷扣费
  assert.equal(DEFAULT_FOUNDATION_SETTINGS.allowFreeBackupSwitch, false);
  assert.equal(defaultSettings().foundation?.allowFreeBackupSwitch, false);
});

// ── ⑦1 增量终审指纹：封条没动就不拆箱重验 ───────────────────────────────────

test('批次6·⑦1：内容与路径集合完全一致才算封条未动', () => {
  const files = [
    { path: 'report.md', content: '# 报告\n结论 A' },
    { path: 'data.md', content: '数据 B' },
  ];
  const prev = auditFileFingerprints(files);
  assert.ok(auditFingerprintsUnchanged(prev, auditFileFingerprints(files)));
  // 内容变了 → 封条变了
  assert.equal(
    auditFingerprintsUnchanged(prev, auditFileFingerprints([{ path: 'report.md', content: '# 报告\n结论 A*' }, { path: 'data.md', content: '数据 B' }])),
    false,
  );
  // 路径集合变了 → 封条变了
  assert.equal(
    auditFingerprintsUnchanged(prev, auditFileFingerprints([{ path: 'report.md', content: '# 报告\n结论 A' }])),
    false,
  );
  // 上次没有封条 → 必须重验
  assert.equal(auditFingerprintsUnchanged(undefined, prev), false);
});

// ── ⑦3 证据摘要确定性排序：清单顺序稳定，提示词缓存才能命中 ─────────────────

function fakeLedger(order) {
  const claims = order.map(([id, text]) => ({
    id,
    status: 'supported',
    kind: 'fact',
    evidenceIds: ['E1'],
    claim: text,
  }));
  return { claims };
}

test('批次6·⑦3：主张摘要按 id 确定性排序，与写入顺序无关、逐字节一致', () => {
  const a = summarizeEvidenceForPrompt(fakeLedger([['C3', '丙'], ['C1', '甲'], ['C2', '乙']]));
  const b = summarizeEvidenceForPrompt(fakeLedger([['C1', '甲'], ['C2', '乙'], ['C3', '丙']]));
  assert.equal(a, b, '同一账本无论写入顺序，摘要必须逐字节一致');
  const ids = [...a.matchAll(/\[(C\d+)\]/g)].map((m) => m[1]);
  assert.deepEqual(ids, ['C1', 'C2', 'C3']);
});

// ── ⑧1 参谋建议书：只递条子不夺帅印 ─────────────────────────────────────────

test('批次6·⑧1：修补单携带参谋建议书时逐条列出并标注仅供参考', () => {
  const prompt = buildHotRepairPrompt(['缺口一：缺依据'], ['样本二额外发现缺口：图表缺数据源']);
  assert.ok(prompt.includes('【原地定向修补单'), '原有修补指令必须保留');
  assert.ok(prompt.includes('【参谋建议书（仅供参考，最终如何修补由你决定）】'));
  assert.ok(prompt.includes('· 样本二额外发现缺口：图表缺数据源'));
});

test('批次6·⑧1：无建议时不出现参谋建议书段落（不夺帅印也不塞空条子）', () => {
  const prompt = buildHotRepairPrompt(['缺口一']);
  assert.equal(prompt.includes('参谋建议书'), false);
  const empty = buildHotRepairPrompt(['缺口一'], []);
  assert.equal(empty.includes('参谋建议书'), false);
});

// ── ⑧2 双采样合议：两位医生各自看片再会诊 ───────────────────────────────────

const GAP_A = { issue: '断言缺依据', patchInstruction: '补依据' };
const GAP_B = { issue: '图表缺数据源', patchInstruction: '补数据源' };

test('批次6·⑧2：两位终审都放行且缺口清单一致 → 合议放行、无分歧', () => {
  const merged = reconcileDualSamples(
    { approved: true, gaps: [] },
    { approved: true, gaps: [] },
  );
  assert.equal(merged.approved, true);
  assert.deepEqual(merged.disagreements, []);
});

test('批次6·⑧2：一位放行一位不放行 → 合议不放行并记录分歧', () => {
  const merged = reconcileDualSamples({ approved: true, gaps: [] }, { approved: false, gaps: [GAP_A] });
  assert.equal(merged.approved, false);
  assert.ok(merged.disagreements.some((d) => d.includes('是否放行')));
  assert.deepEqual(merged.gaps, [GAP_A], '谁发现的缺口都不能丢');
});

test('批次6·⑧2：缺口取并集且同一缺口去重，单向缺口记为分歧', () => {
  const merged = reconcileDualSamples(
    { approved: false, gaps: [GAP_A, GAP_B] },
    { approved: false, gaps: [GAP_A] },
  );
  assert.equal(merged.approved, false);
  assert.equal(merged.gaps.length, 2, '同一缺口去重后保留一条');
  assert.deepEqual(merged.gaps.map((g) => g.issue), ['断言缺依据', '图表缺数据源']);
  assert.equal(
    merged.disagreements.filter((d) => d.includes('图表缺数据源')).length,
    1,
    '样本一独有缺口必须记为分歧',
  );
  assert.equal(merged.disagreements.some((d) => d.includes('样本一发现、样本二未复现')), true);
});

// ── ⑧3 证据锚定：结论必须注明出处页码 ───────────────────────────────────────

function auditRaw(approved, rows) {
  return JSON.stringify({
    approved,
    summary: '核对完成',
    gaps: [],
    assertions: rows.map(([id, verdict, reason]) => ({ id, verdict, ...(reason ? { reason } : {}) })),
    auditState: 'semantic_audited',
  });
}

test('批次6·⑧3：判“无依据/错误”却给不出出处 → 降级存疑，硬门禁不绕过', () => {
  const out = parseAssertionAudit(auditRaw(true, [['A1', 'unsupported'], ['A2', 'wrong']]), ['A1', 'A2']);
  assert.equal(out.approved, false, '锚定缺失不得放行');
  assert.deepEqual(out.audit.verdicts.map((v) => v.verdict), ['unclear', 'unclear']);
  for (const v of out.audit.verdicts) {
    assert.ok(v.reason.includes('证据锚定缺失'), `降级理由必须说明锚定缺失，实际：${v.reason}`);
  }
});

test('批次6·⑧3：给出了出处依据的裁定保持原判，不被误降级', () => {
  const out = parseAssertionAudit(
    auditRaw(false, [['A1', 'unsupported', '依据：报告第3段未见该数据']]),
    ['A1'],
  );
  assert.deepEqual(out.audit.verdicts.map((v) => v.verdict), ['unsupported']);
  assert.equal(out.audit.verdicts[0].reason, '依据：报告第3段未见该数据');
  assert.equal(out.approved, false);
});

test('批次6·⑧3：质量账单原始计数只统计预期清单内的裁定', () => {
  const out = parseAssertionAudit(
    auditRaw(true, [
      ['A1', 'ok', '依据：第1段'],
      ['A2', 'unclear', ''],
      ['A9', 'ok', '清单外裁定不计入'],
    ]),
    ['A1', 'A2'],
  );
  assert.deepEqual(out.stats, { audited: 2, passed: 1, anchored: 1 });
});

// ── ⑧4＋⑧1＋⑧2 全链路：双采样通过 → 质量账单与 completed 事件透出 ─────────

function makePlan({ cwd, planId }) {
  const ledger = createLedger('批次6验证夹具');
  const factors = buildDefaultUniversalFactors(ledger, ['read', 'write']).factors;
  const fids = factors.map((f) => f.id);
  const clauseIds = ledger.mandatoryClauses.map((c) => c.id);
  return compilePlanDraft({
    planId,
    sessionId: `s-${planId}`,
    cwd,
    ledger,
    factors,
    availableCapabilities: ['read', 'write'],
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

function makeRunner() {
  const calls = { runUnit: 0, continueUnit: 0, critic: 0 };
  return {
    calls,
    reserveBinding: (p) => ({
      childId: 'child-b6',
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
      calls.runUnit += 1;
      const spec = binding.unitSpec;
      if (spec.id === 'U1') {
        writeFileSync(join(binding.cwd, 'a.md'), '资料整理结果，附核对结论。', 'utf8');
        return {
          receipt: {},
          report: { summary: '资料整理完成', files: ['a.md'], facts: ['已整理'], gaps: [], coveredFactorIds: [...spec.factorIds] },
          outcome: { kind: 'reported', report: { summary: '资料整理完成', files: ['a.md'], facts: ['已整理'], gaps: [], coveredFactorIds: [...spec.factorIds] } },
        };
      }
      writeFileSync(join(binding.cwd, 'report.md'), '# 批次6报告\n\n关键断言：2026 年营收 123456 万元。'.repeat(8), 'utf8');
      return {
        receipt: {},
        report: { summary: '成品已写完', files: ['report.md'], facts: ['已生成'], gaps: [], coveredFactorIds: [...spec.factorIds] },
        outcome: { kind: 'reported', report: { summary: '成品已写完', files: ['report.md'], facts: ['已生成'], gaps: [], coveredFactorIds: [...spec.factorIds] } },
      };
    },
    async continueUnit() {
      calls.continueUnit += 1;
      throw new Error('本夹具不应触发修补');
    },
  };
}

function criticCtx() {
  const counter = { critic: 0 };
  const ctx = {
    criticCount: () => counter.critic,
    tools: { register: () => () => {} },
    systemPrompt: { section: () => () => {}, context: () => () => {} },
    llm: {
      complete: async (req) => {
        if (typeof req.prompt === 'string' && req.prompt.includes('最终成品核对裁判')) {
          counter.critic += 1;
          const ids = [...new Set(req.prompt.match(/\[A\d+\]/g) ?? [])].map((s) => s.slice(1, -1));
          return {
            text: JSON.stringify({
              approved: true,
              summary: '全部断言已逐条核对',
              gaps: [],
              assertions: ids.map((id) => ({ id, verdict: 'ok', reason: '依据：报告正文逐段给出' })),
              auditState: 'semantic_audited',
            }),
          };
        }
        return { text: JSON.stringify({ approved: true, summary: '终审通过', gaps: [] }) };
      },
    },
  };
  return ctx;
}

async function runLoop({ dir, plan, runner, ctx }) {
  const store = new WorkplanStoreV12(join(dir, 'store'));
  // 本文件专门验证“同模型双采样合议”的旧逻辑，因此显式选择严格审核；
  // 默认的智能审核（无独立复核模型时只审一遍）另由新的回归测试覆盖。
  store.saveSettings({ ...store.loadSettings(), auditReviewMode: 'always' });
  store.savePlan(plan);
  let latest = plan;
  return executePlanLoop({
    ctx,
    parent: { id: 'root-b6', session: { id: 'root-b6', cwd: dir, header: {} } },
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

test('批次6·⑧4：双采样通过后质量账单给出三率，completed 事件透出通俗账单', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp-b6-bill-'));
  try {
    const plan = makePlan({ cwd: dir, planId: 'wp-b6-bill' });
    const runner = makeRunner();
    const ctx = criticCtx();
    const out = await runLoop({ dir, plan, runner, ctx });
    assert.equal(out.state, 'done');
    assert.equal(out.criticReport?.approved, true);
    // ⑧2 双采样：终审裁判至少被采样两次
    assert.ok(ctx.criticCount() >= 2, `双采样必须两次独立看片，实际 ${ctx.criticCount()} 次`);
    // ⑧4 质量账单：审计数>0 时出三率；双方一致放行时无分歧计数
    const bill = out.criticReport?.qualityBill;
    assert.ok(bill, '必须产出质量账单');
    assert.equal(Math.round((bill.assertionPassRate ?? 0) * 100), 100);
    assert.equal(Math.round((bill.evidenceAnchorRate ?? 0) * 100), 100);
    assert.equal(bill.reviewerDisagreements ?? 0, 0, '双方一致放行时分歧计数为 0');
    // 无分歧时不递条子
    assert.equal(out.criticReport?.reviewerAdvice, undefined);
    // completed 事件透出通俗账单（体检报告出诊室时口头告知）
    const doneEvent = out.events.find((e) => e.text.includes('终审完成'));
    assert.ok(doneEvent, '必须有 completed 事件');
    assert.ok(doneEvent.text.includes('质量账单：'), `completed 事件必须透出质量账单，实际：${doneEvent.text}`);
    assert.ok(doneEvent.text.includes('断言通过率 100%'));
    assert.ok(doneEvent.text.includes('证据锚定率 100%'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('批次6·⑧1：合议出现分歧时结论附参谋建议书条目，completed 事件附带分歧计数', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp-b6-advice-'));
  try {
    const plan = makePlan({ cwd: dir, planId: 'wp-b6-advice' });
    const runner = makeRunner();
    const ctx = criticCtx();
    const baseComplete = ctx.llm.complete.bind(ctx);
    let criticCalls = 0;
    ctx.llm.complete = async (req) => {
      if (typeof req.prompt === 'string' && req.prompt.includes('最终成品核对裁判')) {
        criticCalls += 1;
        if (criticCalls === 2) {
          // 样本二不放行且发现样本一没发现的缺口 → 合议不放行并产生分歧条子
          const ids = [...new Set(req.prompt.match(/\[A\d+\]/g) ?? [])].map((s) => s.slice(1, -1));
          return {
            text: JSON.stringify({
              approved: false,
              summary: '样本二发现独有缺口',
              gaps: [{ issue: '图表缺数据源（样本二独有）', patchInstruction: '补数据源' }],
              assertions: ids.map((id) => ({ id, verdict: 'ok', reason: '依据：正文' })),
              auditState: 'semantic_audited',
            }),
          };
        }
      }
      return baseComplete(req);
    };
    const out = await runLoop({ dir, plan, runner, ctx });
    assert.equal(out.criticReport?.approved, false, '分歧未消不得放行');
    const bill = out.criticReport?.qualityBill;
    assert.ok(bill && (bill.reviewerDisagreements ?? 0) >= 1, '分歧必须计入质量账单');
    // 参谋建议书：分歧条子递进修补单（后续修补调用里可见）
    assert.ok(
      out.events.some((e) => e.text.includes('双采样合议') || e.text.includes('分歧')),
      '合议摘要必须向用户说明分歧',
    );
    // completed 事件不放行时不得宣称通过
    assert.equal(
      out.events.some((e) => e.kind === 'completed' && e.text.includes('终审完成')),
      false,
      '未放行不得发终审完成事件',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('批次6·⑦1＋⑧：通道故障恢复后重审即过，指纹与质量账单齐备', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp-b6-reuse-'));
  try {
    const plan = makePlan({ cwd: dir, planId: 'wp-b6-reuse' });
    const blocked = await runLoop({
      dir,
      plan,
      runner: makeRunner(),
      ctx: {
        ...criticCtx(),
        llm: {
          complete: async (req) =>
            typeof req.prompt === 'string' && req.prompt.includes('最终成品核对裁判')
              ? { text: '抱歉，输出被截断，无法给出结构化结果。' }
              : { text: JSON.stringify({ approved: true, summary: '终审通过', gaps: [] }) },
        },
      },
    });
    assert.equal(blocked.state, 'blocked');
    assert.equal(blocked.criticReport?.auditUnparsable, true);

    const store = new WorkplanStoreV12(join(dir, 'store'));
    if (!store.loadPlan(plan.id)) store.savePlan(blocked);
    const service = new WorkplanServiceV12(criticCtx(), {}, join(dir, 'store'));
    service.childRunner = makeRunner();
    const agent = { id: 'root-b6', session: { id: plan.sessionId, cwd: dir, header: {} } };
    const result = await service.control({
      sessionId: agent.session.id,
      planId: plan.id,
      agent,
      action: 'resume',
    });
    assert.equal(result.ok, true);
    assert.equal(result.plan?.state, 'done');
    // ⑦1：恢复路径记录指纹，供下次增量终审比对封条
    assert.ok(
      result.plan?.criticReport?.auditFingerprints && Object.keys(result.plan.criticReport.auditFingerprints).length > 0,
      '终审报告必须携带成品指纹封条',
    );
    // ⑧4：恢复后的重审同样透出质量账单与 completed 账单文案
    assert.ok(result.plan?.criticReport?.qualityBill, '恢复路径也必须产出质量账单');
    assert.ok(
      result.plan?.events.some((e) => e.text.includes('质量账单：')),
      '恢复通过的 completed 事件同样必须透出质量账单',
    );
    assert.equal(service.childRunner.calls.runUnit, 0, '恢复不得重跑任何单元');
    assert.equal(service.childRunner.calls.continueUnit, 0, '恢复不得下发修补指令');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
