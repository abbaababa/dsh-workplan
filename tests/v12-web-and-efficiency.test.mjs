// 回归：子任务联网工具门禁时序、智能终审排班、已披露缺口不误伤、只读工具不反复哈希。
// 全部使用假模型/假宿主，零付费调用。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createLedger } from '../lib/cognitive/clarification.js';
import { buildDefaultUniversalFactors } from '../lib/cognitive/factor-discovery.js';
import { compilePlanDraft } from '../lib/cognitive/planner.js';
import { executePlanLoop } from '../lib/runtime/scheduler.js';
import { defaultSettings, WorkplanStoreV12 } from '../lib/runtime/store.js';
import {
  allowedToolsForCapabilities,
  ChildRunner,
  toolMayMutateOutputs,
} from '../lib/runtime/child-runner.js';
import { parseAssertionAudit, reconcileDualSamples } from '../lib/verify/assertions.js';
import { isHarnessControlMessage } from '../lib/service/service.js';

function makePlan({ cwd, planId, webCapable = false }) {
  const ledger = createLedger('测试任务：需要多步研究并产出报告');
  const factors = buildDefaultUniversalFactors(ledger, ['read', 'write', 'shell', 'web']).factors;
  const fids = factors.map((f) => f.id);
  const clauseIds = ledger.mandatoryClauses.map((c) => c.id);
  return compilePlanDraft({
    planId,
    sessionId: `s-${planId}`,
    cwd,
    ledger,
    factors,
    availableCapabilities: ['read', 'write', 'shell', 'web'],
    settings: defaultSettings(),
    parsedUnits: [
      {
        id: 'U1',
        title: '联网采集',
        role: 'collect',
        dependsOn: [],
        capabilities: webCapable ? ['read', 'write', 'web'] : ['read', 'write'],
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

function deliverableContent(plan, extra = '') {
  const dims = plan.factors.map((f) => `${f.title}：已逐项给出依据与结论。`).join('\n');
  return [
    '# 测试报告',
    '2026 年营收为 100 亿元，同比增长 12.3%。',
    '样本来自公开年报，口径与时间已登记。',
    dims,
    extra,
    '结论只覆盖已核实范围，没有把推测写成实测。',
  ]
    .filter(Boolean)
    .join('\n');
}

function makeRunner(plan, options = {}) {
  const bindingBase = (p) => ({
    childId: `child-${p.unitSpec.id}`,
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
  });
  return {
    reserveBinding(p) {
      const binding = bindingBase(p);
      options.bindings?.push(binding);
      return binding;
    },
    measureIncrementalUsage: () => null,
    disposeBinding: async () => {},
    async runUnit({ binding, prompt }) {
      options.prompts?.set(binding.unitSpec.id, prompt);
      const spec = binding.unitSpec;
      if (spec.id === 'U1') {
        writeFileSync(join(binding.cwd, 'a.md'), '资料整理结果。', 'utf8');
        const report = {
          summary: '资料整理完成',
          files: ['a.md'],
          facts: ['已整理'],
          gaps: [],
          coveredFactorIds: [...spec.factorIds],
        };
        return { receipt: {}, report, outcome: { kind: 'reported', report } };
      }
      writeFileSync(join(binding.cwd, 'report.md'), deliverableContent(plan, options.extraLine ?? ''), 'utf8');
      const report = {
        summary: '成品已写完',
        files: ['report.md'],
        facts: ['已生成'],
        gaps: options.reportGaps ?? [],
        coveredFactorIds: [...spec.factorIds],
      };
      return { receipt: {}, report, outcome: { kind: 'reported', report } };
    },
    async continueUnit({ binding }) {
      const spec = binding.unitSpec;
      return {
        summary: '按缺口再改了一版',
        files: ['report.md'],
        facts: ['已改写'],
        gaps: options.reportGaps ?? [],
        coveredFactorIds: [...spec.factorIds],
      };
    },
  };
}

function makeCriticCtx({ answer, webReady } = {}) {
  let reviews = 0;
  const prompts = [];
  return {
    get(key) {
      if (key === 'web' && webReady !== undefined) {
        return {
          fetchReady: async () => webReady,
          searchReady: async () => webReady,
        };
      }
      return undefined;
    },
    tools: { register: () => () => {}, getAll: () => [] },
    systemPrompt: { section: () => () => {}, context: () => () => {} },
    llm: {
      complete: async (req) => {
        if (typeof req.prompt === 'string' && req.prompt.includes('最终成品核对裁判')) {
          reviews += 1;
          prompts.push(req.prompt);
          const ids = [...new Set(req.prompt.match(/\[A\d+\]/g) ?? [])].map((s) => s.slice(1, -1));
          return {
            text:
              typeof answer === 'function'
                ? answer({ ids, prompt: req.prompt, reviewIndex: reviews })
                : answer,
          };
        }
        return { text: JSON.stringify({ approved: true, summary: '普通步骤完成', gaps: [] }) };
      },
    },
    reviews: () => reviews,
    prompts,
  };
}

async function run({ dir, plan, runner, ctx, auditReviewMode = 'smart', settingsPatch = {} }) {
  const store = new WorkplanStoreV12(join(dir, 'store'));
  store.saveSettings({ ...store.loadSettings(), auditReviewMode, ...settingsPatch });
  store.savePlan(plan);
  let latest = plan;
  return executePlanLoop({
    ctx,
    parent: { id: 'root-web-eff', session: { id: `s-${plan.id}`, cwd: dir, header: {} } },
    initialPlan: plan,
    store,
    childRunner: runner,
    getSettings: () => store.loadSettings(),
    getPlanLatest: () => store.loadPlan(plan.id) ?? latest,
    setPlanLatest: (next) => {
      latest = next;
    },
    primaryModel: { provider: 'deepseek', model: 'deepseek-chat' },
    pacerOptions: { baseBackoffMs: 1, maxBackoffMs: 2 },
  });
}

test('自动规划只认人类任务：目标完成/目标轮次/计划模式/运行上下文等内部消息不得触发建计划', () => {
  assert.equal(
    isHarnessControlMessage({ role: 'user', text: '<goal_complete>结束本轮</goal_complete>', sourceKind: 'tool-goal' }),
    true,
  );
  assert.equal(isHarnessControlMessage({ role: 'user', text: '<goal_round>继续</goal_round>', sourceKind: 'goal' }), true);
  assert.equal(
    isHarnessControlMessage({ role: 'user', text: 'The user switched this session to plan mode.', sourceKind: 'plan-mode' }),
    true,
  );
  assert.equal(
    isHarnessControlMessage({ role: 'user', text: '<system-reminder>运行上下文</system-reminder>', sourceKind: 'runtime-context' }),
    true,
  );
  // 即使旧记录没有 source，已知控制标签也不能被当成用户任务
  assert.equal(isHarnessControlMessage({ role: 'user', text: '<goal_complete>结束本轮</goal_complete>' }), true);
  assert.equal(isHarnessControlMessage({ role: 'user', text: '请把本会话写入 RAG 文件', sourceKind: 'user' }), false);
  assert.equal(isHarnessControlMessage({ role: 'user', text: '请把本会话写入 RAG 文件' }), false, '旧记录/测试替身没有 source 时仍按人类消息处理');
});

test('联网门禁：父代理能提供 web 时，即使子代理创建瞬间还看不见，白名单也要提前留门', () => {
  const inherited = ['read', 'write', 'dsh_workplan_report'];
  const hostTools = ['read', 'write', 'web_search', 'web_fetch', 'bash', 'dsh_workplan_report'];
  const withWeb = allowedToolsForCapabilities(['read', 'write', 'web'], inherited, hostTools);
  assert.ok(withWeb.includes('web_search'), 'web_search 必须提前进入白名单');
  assert.ok(withWeb.includes('web_fetch'), 'web_fetch 必须提前进入白名单');
  assert.equal(withWeb.includes('bash'), false, '没有 shell 能力时不得顺带放行 bash');

  const withoutWeb = allowedToolsForCapabilities(['read', 'write'], inherited, hostTools);
  assert.equal(withoutWeb.includes('web_search'), false, '没有声明 web 能力的步骤不得看到联网工具');
  assert.equal(withoutWeb.includes('web_fetch'), false);
});

test('联网门禁：ChildRunner.onAgentCreated 用父代理工具清单安装白名单；每个步骤前可补齐新就绪工具', () => {
  const runner = new ChildRunner();
  const unitSpec = {
    id: 'U1',
    title: '采集',
    role: 'collect',
    objective: '采集',
    dependsOn: [],
    capabilities: ['read', 'write', 'web'],
    computeToCode: false,
    deliverable: false,
    factorIds: [],
    clauseIds: [],
    outputs: [],
    checks: [],
    effort: 'low',
  };
  const binding = runner.reserveBinding({
    planId: 'wp12-web-gate',
    unitSpec,
    model: { provider: 'muse', model: 'x' },
    parentAgentId: 'root-web-gate',
    hostToolNames: ['read', 'write', 'dsh_workplan_report'],
  });
  let latestRule;
  const restrictCalls = [];
  const makeTools = (visible) => ({
    getAll: () => visible.map((name) => ({ name })),
    restrict: (rule) => {
      latestRule = rule;
      restrictCalls.push(rule);
      return () => {};
    },
  });
  const agent = {
    id: binding.childId,
    session: { id: binding.childId, header: {} },
    ctx: {
      on: () => () => {},
      systemPrompt: { suppressRuntimeContext: () => () => {} },
      tools: makeTools(['read', 'write', 'dsh_workplan_report']),
    },
  };
  runner.onAgentCreated(agent);
  assert.ok(latestRule?.allow?.includes('read'));
  assert.equal(latestRule?.allow?.includes('web_search'), false, '初始父代理没有 web 时不应凭空放行');

  const parent = {
    id: 'root-web-gate',
    session: { id: 'root-web-gate', header: {} },
    ctx: { tools: makeTools(['read', 'write', 'web_search', 'web_fetch', 'dsh_workplan_report']) },
  };
  const refreshCtx = {
    get(key) {
      return key === 'agents' ? { get: (id) => (id === parent.id ? parent : undefined) } : undefined;
    },
    tools: { register: () => () => {} },
    systemPrompt: { section: () => () => {}, context: () => () => {} },
    on: () => () => {},
    effect: () => {},
    inject: () => {},
  };
  const changed = runner.refreshChildToolGate(agent, refreshCtx);
  assert.equal(changed, true, '父代理新增联网工具后必须刷新门禁');
  assert.ok(latestRule?.allow?.includes('web_search'), '刷新后白名单必须补上 web_search');
  assert.ok(latestRule?.allow?.includes('web_fetch'), '刷新后白名单必须补上 web_fetch');
  assert.ok(restrictCalls.length >= 2, '刷新应当替换而不是叠加重复的门禁层');

  // 没有新变化时不得反复重装门禁
  assert.equal(runner.refreshChildToolGate(agent, refreshCtx), false);
});

test('已披露缺口：只有编号存在且原文摘录真实存在时，才允许不阻断交付', () => {
  const text = '本报告未取得最新财报，已在“缺口说明”中写明，不把它当成已核实数据。';
  const expected = ['A1'];
  const base = {
    approved: false,
    summary: '只有已披露缺口',
    assertions: [{ id: 'A1', verdict: 'ok', reason: '正文有出处' }],
  };
  const disclosed = parseAssertionAudit(
    JSON.stringify({
      ...base,
      gaps: [
        {
          issue: '缺少最新财报',
          patchInstruction: '无需修改',
          disposition: 'disclosed',
          disclosedGapId: 'D1',
          disclosureQuote: '本报告未取得最新财报',
        },
      ],
    }),
    expected,
    Date.now(),
    { knownDisclosedGapIds: ['D1'], deliverableText: text },
  );
  assert.equal(disclosed.approved, true, '已如实披露且没有其他缺陷时应放行，不逼返工');
  assert.equal(disclosed.gaps[0]?.disposition, 'disclosed');
  assert.equal(disclosed.gaps[0]?.disclosedGapId, 'D1');

  const badId = parseAssertionAudit(
    JSON.stringify({
      ...base,
      gaps: [
        {
          issue: '缺少最新财报',
          patchInstruction: '补来源',
          disposition: 'disclosed',
          disclosedGapId: 'D999',
          disclosureQuote: '本报告未取得最新财报',
        },
      ],
    }),
    expected,
    Date.now(),
    { knownDisclosedGapIds: ['D1'], deliverableText: text },
  );
  assert.equal(badId.approved, false, '编号不在登记清单里时不得按已披露放行');
  assert.equal(badId.gaps[0]?.disposition, 'defect');

  const badQuote = parseAssertionAudit(
    JSON.stringify({
      ...base,
      gaps: [
        {
          issue: '缺少最新财报',
          patchInstruction: '补来源',
          disposition: 'disclosed',
          disclosedGapId: 'D1',
          disclosureQuote: '这句话成品里根本没有',
        },
      ],
    }),
    expected,
    Date.now(),
    { knownDisclosedGapIds: ['D1'], deliverableText: text },
  );
  assert.equal(badQuote.approved, false, '摘录不在成品里时不得按已披露放行');
  assert.equal(badQuote.gaps[0]?.disposition, 'defect');
});

test('双采样合议：仅“已披露缺口”不同不算需要修的缺口分歧；真实内容缺口仍阻断', () => {
  const disclosedGap = {
    disposition: 'disclosed',
    issue: '已披露的财务数据缺口',
    patchInstruction: '无需修改',
  };
  const merged = reconcileDualSamples(
    { approved: true, gaps: [] },
    { approved: true, gaps: [disclosedGap] },
  );
  assert.equal(merged.approved, true, '仅披露项不同不应制造假分歧');
  assert.equal(merged.disagreements.length, 0);
  assert.equal(merged.gaps.length, 1, '披露项仍要保留在报告里给用户看');

  const defect = {
    disposition: 'defect',
    issue: '关键数字没有来源',
    patchInstruction: '补来源',
  };
  const blocked = reconcileDualSamples(
    { approved: true, gaps: [] },
    { approved: true, gaps: [defect] },
  );
  assert.equal(blocked.approved, false, '真实内容缺口分歧必须阻断');
});

test('只读工具不反复哈希：通过验收后读文件不再重读成品；会改文件的工具仍会重新核验', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-readonly-hash-'));
  try {
    const output = 'out.txt';
    writeFileSync(join(dir, output), '12345', 'utf8');
    const runner = new ChildRunner();
    const binding = runner.reserveBinding({
      planId: 'wp12-readonly-hash',
      unitSpec: {
        id: 'U1',
        title: '核验',
        role: 'collect',
        objective: '核验',
        dependsOn: [],
        capabilities: ['read', 'write'],
        computeToCode: false,
        deliverable: false,
        factorIds: [],
        clauseIds: [],
        outputs: [output],
        checks: [{ kind: 'chars', path: output, min: 5 }],
        effort: 'low',
      },
      model: { provider: 'muse', model: 'x' },
      cwd: dir,
    });
    assert.equal(toolMayMutateOutputs('read'), false);
    assert.equal(toolMayMutateOutputs('web_fetch'), false);
    assert.equal(toolMayMutateOutputs('write'), true);
    assert.equal(toolMayMutateOutputs('bash'), true);

    runner.recordChildToolActivity({ childId: binding.childId, toolName: 'write', args: { file_path: output } });
    assert.ok(binding.verifiedPassFingerprint, '写文件后应完成本地验收并记录指纹');

    // 外部改动成不满足验收的内容；只读工具返回时不应重读并清掉已验证状态（省掉每次全量哈希）。
    writeFileSync(join(dir, output), 'x', 'utf8');
    runner.recordChildToolActivity({ childId: binding.childId, toolName: 'read', args: { file_path: output } });
    assert.ok(binding.verifiedPassFingerprint, '只读工具不应触发成品全量重读');
    assert.ok(binding.postPassZeroGainScore > 0, '只读工具仍应累计重复自检分数');

    // 真正会改文件的工具必须重新验收；这次内容不满足检查，应清掉通过状态。
    runner.recordChildToolActivity({ childId: binding.childId, toolName: 'write', args: { file_path: output } });
    assert.equal(binding.verifiedPassFingerprint, undefined, '会改文件的工具必须重新核验并发现失败');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('智能终审默认只审一遍；严格模式保留同模型双采样', async () => {
  for (const mode of ['smart', 'always']) {
    const dir = mkdtempSync(join(tmpdir(), `wp12-review-${mode}-`));
    try {
      const plan = makePlan({ cwd: dir, planId: `wp12-review-${mode}` });
      const runner = makeRunner(plan);
      const ctx = makeCriticCtx({
        answer: ({ ids }) =>
          JSON.stringify({
            approved: true,
            summary: '本批通过',
            gaps: [],
            assertions: ids.map((id) => ({ id, verdict: 'ok', reason: '有出处' })),
          }),
      });
      const out = await run({ dir, plan, runner, ctx, auditReviewMode: mode });
      assert.equal(out.state, 'done');
      const batches = Math.ceil((out.criticReport?.assertionCount ?? 0) / 15);
      assert.equal(ctx.reviews(), mode === 'smart' ? batches : batches * 2, `${mode} 模式的复核次数必须符合预期`);
      assert.equal(
        out.criticReport?.qualityBill?.reviewMode,
        mode === 'smart' ? 'single' : 'same_model_recheck',
        '质量账单必须如实说明是否独立复核',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('智能终审：已披露缺口不再触发原地返工，成品保持原样完成', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-disclosed-gap-'));
  try {
    const phrase = '本报告未取得最新财报';
    const plan = makePlan({ cwd: dir, planId: 'wp12-disclosed-gap' });
    const runner = makeRunner(plan, { reportGaps: [phrase], extraLine: phrase });
    const ctx = makeCriticCtx({
      answer: ({ ids }) =>
        JSON.stringify({
          approved: false,
          summary: '只列出了已披露缺口',
          gaps: [
            {
              issue: '缺少最新财报',
              patchInstruction: '无需修改，已披露',
              disposition: 'disclosed',
              disclosedGapId: 'D1',
              disclosureQuote: phrase,
            },
          ],
          assertions: ids.map((id) => ({ id, verdict: 'ok', reason: '正文有出处' })),
        }),
    });
    const out = await run({ dir, plan, runner, ctx });
    assert.equal(out.state, 'done', '只有已如实披露的缺口时不得阻塞交付');
    assert.equal(out.criticReport?.approved, true);
    assert.equal(
      out.units.find((u) => u.spec.id === 'U2')?.repairRounds ?? 0,
      0,
      '已披露缺口不应触发返工',
    );
    assert.ok(
      out.criticReport?.gaps.some((g) => g.disposition === 'disclosed'),
      '披露项仍应在终审报告里保留给用户看',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('联网线路守卫：自动选中的副手线路不能联网时，换回能联网的主线路并留下事件', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-web-route-guard-'));
  try {
    const plan = makePlan({ cwd: dir, planId: 'wp12-web-route-guard', webCapable: true });
    const bindings = [];
    const runner = makeRunner(plan, { bindings });
    const ctx = makeCriticCtx({
      answer: ({ ids }) =>
        JSON.stringify({
          approved: true,
          summary: '本批通过',
          gaps: [],
          assertions: ids.map((id) => ({ id, verdict: 'ok', reason: '有出处' })),
        }),
    });
    ctx.llm.isModelInCatalog = async (provider) => provider === 'side';
    const originalGet = ctx.get.bind(ctx);
    ctx.get = (key) => {
      if (key === 'web') {
        return {
          fetchReady: async (provider) => provider === 'deepseek',
          searchReady: async (provider) => provider === 'deepseek',
        };
      }
      return originalGet(key);
    };
    const out = await run({
      dir,
      plan,
      runner,
      ctx,
      settingsPatch: {
        sidekick: { enabled: true, lightModel: { provider: 'side', model: 'side-model' } },
      },
    });
    assert.equal(out.state, 'done');
    const u1 = bindings.find((b) => b.unitId === 'U1');
    assert.equal(u1?.model?.provider, 'deepseek', '联网步骤必须换回能联网的主线路');
    assert.equal(u1?.model?.model, 'deepseek-chat');
    assert.ok(
      out.events.some((e) => e.kind === 'capability_guard' && e.text.includes('换回能联网的主模型')),
      '自动换线路必须留下可追溯事件',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('联网线路不可用时，子任务提示直接说清，不再让它空跑试工具', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-web-unavailable-'));
  try {
    const plan = makePlan({ cwd: dir, planId: 'wp12-web-unavailable', webCapable: true });
    const prompts = new Map();
    const runner = makeRunner(plan, { prompts });
    const ctx = makeCriticCtx({
      webReady: false,
      answer: ({ ids }) =>
        JSON.stringify({
          approved: true,
          summary: '本批通过',
          gaps: [],
          assertions: ids.map((id) => ({ id, verdict: 'ok', reason: '有出处' })),
        }),
    });
    const out = await run({ dir, plan, runner, ctx });
    assert.equal(out.state, 'done');
    assert.match(
      prompts.get('U1') ?? '',
      /当前模型线路不能使用联网工具/,
      '线路不能联网时必须在提示里说清楚，避免子任务白试工具',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
