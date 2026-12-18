// 批次5·修复①宽容终审＋修复②只重审不重写分叉
// ①：终审模型返回的 JSON 带 markdown 围栏/闲话前后缀/截断/全角标点时，三层网兜底解析。
// ②：全部缺口都是“终审返回无法解析”＝审计通道故障，调度器不改写成品、恢复时不加重写指令。
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createLedger } from '../lib/cognitive/clarification.js';
import { buildDefaultUniversalFactors } from '../lib/cognitive/factor-discovery.js';
import { compilePlanDraft } from '../lib/cognitive/planner.js';
import { executePlanLoop } from '../lib/runtime/scheduler.js';
import { defaultSettings, WorkplanStoreV12 } from '../lib/runtime/store.js';
import { WorkplanServiceV12 } from '../lib/service/service.js';
import { parseAssertionAudit, parseJsonTolerant } from '../lib/verify/assertions.js';

const GOOD_IDS = ['A1', 'A2'];

function auditObject(approved, verdicts = {}) {
  return {
    approved,
    summary: approved ? '全部断言已逐条核对' : '部分断言缺少依据',
    gaps: approved ? [] : [{ issue: '断言缺少依据', patchInstruction: '请补依据' }],
    assertions: GOOD_IDS.map((id) => ({ id, verdict: verdicts[id] ?? 'ok' })),
    auditState: 'semantic_audited',
  };
}

test('批次5·宽容终审①：合法 JSON 直连解析不受影响（回归基线）', () => {
  const raw = JSON.stringify(auditObject(true));
  const parsed = parseJsonTolerant(raw);
  assert.ok(parsed, '合法 JSON 必须直连解析成功');
  const out = parseAssertionAudit(raw, GOOD_IDS);
  assert.equal(out.approved, true);
  assert.equal(out.gaps.length, 0);
  assert.equal(out.audit.allKeyAudited, true);
  assert.deepEqual([...out.audit.auditedIds], GOOD_IDS);
});

test('批次5·宽容终审①：markdown 围栏包裹的终审结果仍能解析', () => {
  const fenced = '```json\n' + JSON.stringify(auditObject(true), null, 2) + '\n```';
  const out = parseAssertionAudit(fenced, GOOD_IDS);
  assert.equal(out.approved, true, '围栏不应导致终审被误判为无法解析');
  assert.equal(out.gaps.length, 0);
});

test('批次5·宽容终审①：前后缀闲话＋尾逗号＋全角标点混合脏文本也能解析', () => {
  const body = JSON.stringify(auditObject(false, { A1: 'unsupported' }))
    .replace('}', ',}') // 制造尾逗号
    .replace('"approved"', '“approved”')
    .replace('部分断言缺少依据', '部分断言缺少依据，请补全。');
  const raw = `好的，以下是我的终审结论：${body}以上就是全部核对结果，请参考。`;
  const out = parseAssertionAudit(raw, GOOD_IDS);
  assert.equal(out.approved, false, '有缺口时不得判通过');
  assert.ok(out.gaps.length > 0);
  assert.notEqual(out.gaps[0].issue, '终审返回无法解析', '脏文本必须被修复解析，而不是当作通道故障');
});

test('批次5·宽容终审①：字符串中途被截断的终审 JSON 能补全解析', () => {
  const full = JSON.stringify(auditObject(true), null, 2);
  const truncated = full.slice(0, Math.floor(full.length * 0.7));
  const parsed = parseJsonTolerant(truncated);
  assert.ok(parsed, '截断 JSON 必须补全后解析成功');
  assert.equal(parsed.approved, true);
});

test('批次5·宽容终审①：闲话里混入诱饵 JSON 时优先取含断言键的真终审对象', () => {
  const decoy = '{"note": "这只是说明示例"}';
  const real = JSON.stringify(auditObject(true));
  const raw = `格式说明示例：${decoy}。真实终审：${real}`;
  const out = parseAssertionAudit(raw, GOOD_IDS);
  assert.equal(out.approved, true);
  assert.equal(out.audit.allKeyAudited, true, '应选中含 assertions 键的真终审对象，而非诱饵示例');
});

test('批次5·宽容终审①：彻底无法解析时仍按原语义判不通过并给出通道故障缺口', () => {
  const out = parseAssertionAudit('抱歉，我刚才的输出被截断了，无法给出结构化结果。', GOOD_IDS);
  assert.equal(out.approved, false);
  assert.equal(out.gaps.length, 1);
  assert.equal(out.gaps[0].issue, '终审返回无法解析', '该字符串是②只重审分叉的识别锚点，必须原样保留');
});

function makePlan({ cwd, planId }) {
  const ledger = createLedger('批次5验证夹具');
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

function deliverableContent(plan) {
  const dims = plan.factors.map((f) => `${f.id} ${f.title}：已逐项给出依据与结论。`).join('\n');
  return (
    '# 批次5验证报告\n\n' +
    '本报告逐条给出核对依据与结论。\n'.repeat(20) +
    dims +
    '\n关键断言：2026 年营收达到 123456 万元，同比增长 8.8%。'
  );
}

function makeRunner({ plan }) {
  const calls = { runUnit: 0, continueUnit: 0 };
  return {
    calls,
    reserveBinding: (p) => ({
      childId: 'child-b5',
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
      writeFileSync(join(binding.cwd, 'report.md'), deliverableContent(plan), 'utf8');
      return {
        receipt: {},
        report: { summary: '成品已写完', files: ['report.md'], facts: ['已生成'], gaps: [], coveredFactorIds: [...spec.factorIds] },
        outcome: { kind: 'reported', report: { summary: '成品已写完', files: ['report.md'], facts: ['已生成'], gaps: [], coveredFactorIds: [...spec.factorIds] } },
      };
    },
    async continueUnit() {
      calls.continueUnit += 1;
      throw new Error('通道故障路径禁止改写成品：continueUnit 不应被调用');
    },
  };
}

function criticCtx({ garbage = false } = {}) {
  return {
    tools: { register: () => () => {} },
    systemPrompt: { section: () => () => {}, context: () => () => {} },
    llm: {
      complete: async (req) => {
        if (typeof req.prompt === 'string' && req.prompt.includes('最终成品核对裁判')) {
          if (garbage) {
            return { text: '抱歉，我刚才的输出被截断了，无法给出结构化结果。' };
          }
          const ids = [...new Set(req.prompt.match(/\[A\d+\]/g) ?? [])].map((s) => s.slice(1, -1));
          const assertions = ids.map((id) => ({ id, verdict: 'ok' }));
          return {
            text: JSON.stringify({
              approved: true,
              summary: '全部断言已逐条核对',
              gaps: [],
              assertions,
              auditState: 'semantic_audited',
            }),
          };
        }
        return { text: JSON.stringify({ approved: true, summary: '终审通过', gaps: [] }) };
      },
    },
  };
}

async function runLoop({ dir, plan, runner, ctx }) {
  const store = new WorkplanStoreV12(join(dir, 'store'));
  store.savePlan(plan);
  let latest = plan;
  return executePlanLoop({
    ctx,
    parent: { id: 'root-b5', session: { id: 'root-b5', cwd: dir, header: {} } },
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

test('批次5·只重审分叉②：终审返回彻底无法解析时不热修补成品、标记通道故障', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp-b5-garbage-'));
  try {
    const plan = makePlan({ cwd: dir, planId: 'wp-b5-garbage' });
    const runner = makeRunner({ plan });
    const out = await runLoop({ dir, plan, runner, ctx: criticCtx({ garbage: true }) });
    assert.equal(out.state, 'blocked');
    assert.equal(out.criticReport?.auditUnparsable, true, '批汇总必须置位 auditUnparsable');
    assert.equal(out.criticReport?.approved, false);
    assert.ok(out.criticReport?.gaps.every((g) => g.issue === '终审返回无法解析'));
    assert.equal(runner.calls.continueUnit, 0, '通道故障不得触发原地热修补改写成品');
    assert.ok(
      out.events.some((e) => e.text.includes('成品保持原样')),
      '阻断事件必须说明成品保持原样、只重审不重写',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('批次5·只重审分叉②：resume 后成品不被重写、仅重新终审即通过', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp-b5-resume-'));
  try {
    const plan = makePlan({ cwd: dir, planId: 'wp-b5-resume' });
    const blocker = makeRunner({ plan });
    const blocked = await runLoop({ dir, plan, runner: blocker, ctx: criticCtx({ garbage: true }) });
    assert.equal(blocked.state, 'blocked');
    assert.equal(blocked.criticReport?.auditUnparsable, true);

    const store = new WorkplanStoreV12(join(dir, 'store'));
    if (!store.loadPlan(plan.id)) store.savePlan(blocked);
    const reportPath = join(dir, 'report.md');
    const before = readFileSync(reportPath, 'utf8');

    const service = new WorkplanServiceV12(criticCtx(), {}, join(dir, 'store'));
    service.childRunner = makeRunner({ plan }); // ②恢复路径：不允许任何单元被重跑/改写
    // 计划属于 s-wp-b5-resume 会话；跨会话 resume 现在必须被拒绝。
    const agent = { id: 'root-b5', session: { id: plan.sessionId, cwd: dir, header: {} } };
    const result = await service.control({ sessionId: agent.session.id, planId: plan.id, agent, action: 'resume' });
    assert.equal(result.ok, true);
    assert.equal(result.plan?.state, 'done', '通道故障恢复后仅重新终审应直接通过');
    assert.equal(result.plan?.criticReport?.approved, true);
    assert.ok(
      result.plan?.events.some((e) => e.text.includes('终审通道故障恢复')),
      '恢复事件必须按②分叉文案说明仅重新终审',
    );
    assert.equal(readFileSync(reportPath, 'utf8'), before, '成品文件必须保持原样');
    assert.equal(service.childRunner.calls.runUnit, 0, '恢复不得重跑任何上游或交付单元');
    assert.equal(service.childRunner.calls.continueUnit, 0, '恢复不得下发修补指令');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
