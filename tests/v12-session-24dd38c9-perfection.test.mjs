import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { mapEffortToModelCapabilities, resolveEffectiveEffort } from '../lib/economy/effort.js';
import { inspectArtifactSchemaDigest, renderBlackboardDigest } from '../lib/verify/blackboard.js';
import { checkDeliverableCleanliness, runDeterministicChecks } from '../lib/verify/checks.js';
import { createLedger } from '../lib/cognitive/clarification.js';
import { buildDefaultUniversalFactors } from '../lib/cognitive/factor-discovery.js';
import { compilePlanDraft } from '../lib/cognitive/planner.js';
import { executePlanLoop } from '../lib/runtime/scheduler.js';
import { defaultSettings, WorkplanStoreV12 } from '../lib/runtime/store.js';
import { apply } from '../lib/host.js';

function createEventHub() {
  const listeners = new Map();
  return {
    on(event, fn) {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
      return () => {
        const cur = listeners.get(event) ?? [];
        listeners.set(event, cur.filter((x) => x !== fn));
      };
    },
    emit(event, ...args) {
      for (const fn of listeners.get(event) ?? []) fn(...args);
    },
  };
}

test('1. 防误冲 max 极限档：four-level 模型上 xhigh 在平衡/省钱档稳落 high，质量优先或返修才上 max', () => {
  const glmCaps = { supported: true, efforts: ['off', 'low', 'high', 'max'], defaultEffort: 'high' };
  // 默认平衡与极致省钱模式下，xhigh 绝不平局向上跳 max！
  const balancedDirect = mapEffortToModelCapabilities('xhigh', glmCaps, { allowAutoMax: false });
  assert.equal(balancedDirect.wireEffort, 'high');

  const delivSpec = {
    id: 'U6',
    title: 'iPhone网页终稿',
    role: 'analyze',
    objective: '组装HTML',
    dependsOn: ['U5'],
    capabilities: ['read', 'write', 'shell'],
    computeToCode: true,
    deliverable: true,
    factorIds: ['F8'],
    clauseIds: ['C1', 'C4'],
    outputs: ['report/out.html'],
    checks: [],
    effort: 'xhigh',
    complexityScore: 90,
  };

  const balRes = resolveEffectiveEffort({ spec: delivSpec, policy: 'balanced', capabilities: glmCaps, repairRound: 0 });
  assert.equal(balRes.wireEffort, 'high');

  // 质量优先允许 auto-max
  const qualRes = resolveEffectiveEffort({ spec: delivSpec, policy: 'quality_first', capabilities: glmCaps, repairRound: 0 });
  assert.equal(qualRes.wireEffort, 'max');

  // 真实返修加力仍可升到 max
  const repairRes = resolveEffectiveEffort({ spec: delivSpec, policy: 'balanced', capabilities: glmCaps, repairRound: 1 });
  assert.equal(repairRes.wireEffort, 'max');
  assert.equal(repairRes.escalated, true);
});

test('2. 0 额度面向读者终稿洁净度校验（deliverable_clean）+ JSON 套层精准提醒', () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'wp12-clean-'));
  try {
    mkdirSync(join(rootDir, 'workplan'), { recursive: true });
    mkdirSync(join(rootDir, 'report'), { recursive: true });

    // A) JSON 套层误包在 contract 子对象内时，给出直指要害的顶层提升提示
    writeFileSync(
      join(rootDir, 'workplan/quant_output.json'),
      JSON.stringify({ contract: { trading_days: ['2026-12-15'], per_day_probability_up: [0.49] } }),
      'utf8',
    );
    const jsonRes = runDeterministicChecks(rootDir, [
      { kind: 'json_keys', path: 'workplan/quant_output.json', requiredKeys: ['trading_days', 'per_day_probability_up'] },
    ]);
    assert.equal(jsonRes.passed, false);
    assert.match(jsonRes.gaps[0], /检测到被误包在 "contract" 子对象内，请直接提升到 JSON 最外层顶层/);

    // B) 复现 002517_daily_outlook.html 的两类真实瑕疵：1. 工程代号混入正文；2. class="visually-hidden" 漏写 CSS 定义
    const dirtyHtml = [
      '<!DOCTYPE html><html><head><style>body{color:#fff}</style></head><body>',
      '<header>方法：U3蒙特卡洛量化区间(GBM, seed=20261215) × U4事件日历</header>',
      '<h1 class="visually-hidden">逐日卡片</h1>',
      '<footer>来源：workplan/quant_output.json，详见 adjustment_notes</footer>',
      '</body></html>',
    ].join('\n');
    const dirtyIssues = checkDeliverableCleanliness('report/002517_daily_outlook.html', dirtyHtml);
    assert.equal(dirtyIssues.length, 2);
    assert.match(dirtyIssues[0], /内部工程代号/);
    assert.match(dirtyIssues[1], /visually-hidden/);

    // 改干净并补齐 .visually-hidden 后 100% 通过！
    const cleanHtml = [
      '<!DOCTYPE html><html><head><style>body{color:#fff}.visually-hidden{position:absolute;clip:rect(0,0,0,0);width:1px;height:1px;overflow:hidden}</style></head><body>',
      '<header>方法：结合过去一年真实日线波动与未来事件日历测算</header>',
      '<h1 class="visually-hidden">逐日卡片</h1>',
      '<footer>来源：公开行情与公司公告整理</footer>',
      '</body></html>',
    ].join('\n');
    assert.deepEqual(checkDeliverableCleanliness('report/002517_daily_outlook.html', cleanHtml), []);

    // compilePlanDraft 自动给 HTML/MD 交付步挂载 deliverable_clean
    const ledger = createLedger('分析股票并生成手机网页报告');
    const factors = buildDefaultUniversalFactors(ledger, ['read', 'write']).factors;
    const plan = compilePlanDraft({
      sessionId: 's-clean',
      cwd: rootDir,
      ledger,
      factors,
      availableCapabilities: ['read', 'write'],
      settings: defaultSettings(),
      parsedUnits: [
        {
          id: 'U1',
          title: '收集',
          role: 'collect',
          objective: '收集',
          dependsOn: [],
          capabilities: ['read', 'write'],
          computeToCode: false,
          deliverable: false,
          factorIds: ['F1'],
          clauseIds: ['C1'],
          outputs: ['workplan/facts.json'],
          checks: [],
        },
        {
          id: 'U2',
          title: 'HTML终稿',
          role: 'synthesize',
          objective: '生成网页',
          dependsOn: ['U1'],
          capabilities: ['read', 'write'],
          computeToCode: false,
          deliverable: true,
          factorIds: ['F2'],
          clauseIds: ['C1'],
          outputs: ['report/out.html'],
          checks: [],
        },
      ],
    });
    assert.equal(plan.units[1].spec.checks.some((c) => c.kind === 'deliverable_clean'), true);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('3. 大文件 0 额度结构透视镜：下游任务单自动获取顶层字段与数组维度，无需全文 read', () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'wp12-lens-'));
  try {
    mkdirSync(join(rootDir, 'workplan'), { recursive: true });
    const bars = Array.from({ length: 252 }, (_, i) => ({
      date: `2026-01-${String((i % 28) + 1).padStart(2, '0')}`,
      close: 15.34,
      vol: 492604,
    }));
    writeFileSync(
      join(rootDir, 'workplan/market_data.json'),
      JSON.stringify({ daily_bars: bars, volatility_annualized: 0.479, atr_14: 0.619, gaps: [] }),
      'utf8',
    );
    const schemaLine = inspectArtifactSchemaDigest(rootDir, 'workplan/market_data.json');
    assert.ok(schemaLine);
    assert.match(schemaLine, /daily_bars: array\[252\]\{date,close,vol\}/);
    assert.match(schemaLine, /atr_14: number/);

    const ledger = createLedger('测试透视');
    const factors = buildDefaultUniversalFactors(ledger, ['read', 'write']).factors;
    const plan = compilePlanDraft({
      sessionId: 's-lens',
      cwd: rootDir,
      ledger,
      factors,
      availableCapabilities: ['read', 'write'],
      settings: defaultSettings(),
    });
    const withBb = {
      ...plan,
      blackboard: [
        {
          unitId: 'U1',
          summary: '抓完252日行情',
          files: ['workplan/market_data.json'],
          facts: ['ok'],
          gaps: [],
          coveredFactorIds: ['F1'],
          updatedAt: Date.now(),
        },
      ],
    };
    const digest = renderBlackboardDigest(withBb, ['U1']);
    assert.match(digest, /结构透视/);
    assert.match(digest, /array\[252\]/);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('4. 交卷内置 0 额度预检门（当场退回热缓存补齐）+ 零新信息智能通行证（真排错不拦、空转立发证）', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'wp12-gate-'));
  const workDir = join(rootDir, 'ws');
  const storeDir = join(rootDir, 'store');
  mkdirSync(join(workDir, 'workplan'), { recursive: true });
  mkdirSync(join(workDir, 'report'), { recursive: true });

  const registeredTools = new Map();
  let serviceRef;
  const hub = createEventHub();
  const ctx = {
    tools: {
      register: (t) => {
        registeredTools.set(t.name, t);
        return () => {};
      },
      listNames: () => ['read', 'write', 'edit', 'bash', 'dsh_workplan_report'],
    },
    systemPrompt: { section: () => () => {}, context: () => () => {} },
    llm: {
      resolveModelInfo: async () => ({
        provider: 'openrouter',
        id: 'z-ai/glm-5.3-flash:tee',
        reasoning: { efforts: [{ id: 'off' }, { id: 'low' }, { id: 'high' }, { id: 'max' }] },
      }),
      stream: async function* () {
        yield { type: 'text-delta', text: JSON.stringify({ approved: true, summary: '终审通过', gaps: [] }) };
      },
    },
    subagents: {},
    effect: (fn) => fn?.(),
    inject: () => {},
    on: hub.on,
  };

  try {
    serviceRef = apply(ctx, { storeDir });
    const runner = serviceRef.childRunner;
    const ledger = createLedger('测试交卷内置秒检与智能通行证');
    const factors = buildDefaultUniversalFactors(ledger, ['read', 'write', 'shell']).factors;
    const plan = compilePlanDraft({
      planId: 'wp12-gate',
      sessionId: 'root-gate',
      cwd: workDir,
      ledger,
      factors,
      availableCapabilities: ['read', 'write', 'shell'],
      settings: defaultSettings(),
      parsedUnits: [
        {
          id: 'U1',
          title: 'JSON步骤',
          role: 'compute',
          objective: '产出顶层字段',
          dependsOn: [],
          capabilities: ['read', 'write', 'shell'],
          computeToCode: true,
          deliverable: false,
          factorIds: ['F1'],
          clauseIds: ['C1'],
          outputs: ['workplan/quant.json'],
          checks: [
            { kind: 'file_exists', path: 'workplan/quant.json' },
            { kind: 'json_keys', path: 'workplan/quant.json', requiredKeys: ['trading_days'] },
          ],
        },
        {
          id: 'U2',
          title: 'HTML终稿',
          role: 'synthesize',
          objective: '生成网页',
          dependsOn: ['U1'],
          capabilities: ['read', 'write', 'shell'],
          computeToCode: true,
          deliverable: true,
          // 覆盖全部 5 个要素，避免触发“自动补齐缺失要素并追加 evidence_coverage 检查”的夹具偶发耦合；
          // 本测试只隔离验证交卷预检门与 0 额度验真通行证。
          factorIds: ['F1', 'F2', 'F3', 'F4', 'F5'],
          clauseIds: ['C1'],
          outputs: ['report/out.html'],
          checks: [
            { kind: 'file_exists', path: 'report/out.html' },
            { kind: 'deliverable_clean', path: 'report/out.html' },
          ],
        },
      ],
    });
    serviceRef.store.savePlan(plan);

    const reportTool = registeredTools.get('dsh_workplan_report');
    assert.ok(reportTool);

    // 场景 A：U1 误把 trading_days 包进 contract -> dsh_workplan_report 当场拦截退回（0次冷重开！）
    const b1 = runner.reserveBinding({
      planId: plan.id,
      unitSpec: plan.units[0].spec,
      model: { provider: 'openrouter', model: 'z-ai/glm-5.3-flash:tee', isSidekick: false },
      cwd: workDir,
      planFactors: plan.factors,
    });
    const activeGuards1 = [];
    const childAgent1 = {
      id: b1.childId,
      session: { id: b1.childId, cwd: workDir, header: { parentSession: 'root-gate', origin: 'subagent' } },
      ctx: {
        tools: {
          guard: (fn) => {
            activeGuards1.push(fn);
            return () => {
              const i = activeGuards1.indexOf(fn);
              if (i >= 0) activeGuards1.splice(i, 1);
            };
          },
          restrict: () => () => {},
        },
      },
    };
    runner.onAgentCreated(childAgent1);

    writeFileSync(join(workDir, 'workplan/quant.json'), JSON.stringify({ contract: { trading_days: [1, 2] } }), 'utf8');
    let concluded1 = 0;
    const rejectRes = await reportTool.execute(
      { summary: '初稿', files: ['workplan/quant.json'], facts: [], gaps: [], coveredFactorIds: ['F1'] },
      { name: 'dsh_workplan_report', agent: childAgent1, concludeTurn: () => (concluded1 += 1) },
    );
    assert.equal(rejectRes.ok, false, '套错层级应在当场回合被秒检退回');
    assert.equal(concluded1, 0, '退回时绝不能结束子代理回合，要保留热缓存顺手修补！');
    assert.match(rejectRes.message, /被误包在 "contract" 子对象内/);

    // 同一回合内立刻修复写回顶层再点交卷 -> 直接通过！
    writeFileSync(join(workDir, 'workplan/quant.json'), JSON.stringify({ trading_days: [1, 2] }), 'utf8');
    const passRes = await reportTool.execute(
      { summary: '已提至顶层', files: ['workplan/quant.json'], facts: ['ok'], gaps: [], coveredFactorIds: ['F1'] },
      { name: 'dsh_workplan_report', agent: childAgent1, concludeTurn: () => (concluded1 += 1) },
    );
    assert.equal(passRes.ok, true);
    assert.equal(concluded1, 1);

    // 场景 B：U2 验证「零新信息智能通行证」——真报错绝不拦，空转自读立刻发证
    const b2 = runner.reserveBinding({
      planId: plan.id,
      unitSpec: plan.units[1].spec,
      model: { provider: 'openrouter', model: 'z-ai/glm-5.3-flash:tee', isSidekick: false },
      cwd: workDir,
      planFactors: plan.factors,
    });
    const activeGuards2 = [];
    const childAgent2 = {
      id: b2.childId,
      session: { id: b2.childId, cwd: workDir, header: { parentSession: 'root-gate', origin: 'subagent' } },
      ctx: {
        tools: {
          guard: (fn) => {
            activeGuards2.push(fn);
            return () => {
              const i = activeGuards2.indexOf(fn);
              if (i >= 0) activeGuards2.splice(i, 1);
            };
          },
          restrict: () => () => {},
        },
      },
    };
    runner.onAgentCreated(childAgent2);
    writeFileSync(
      join(workDir, 'report/out.html'),
      '<!DOCTYPE html><html><head><style>body{color:#fff}</style></head><body>纯大白话报告</body></html>',
      'utf8',
    );
    // 1) 刚写完文件 -> 进入已验真指纹，无拦阻
    serviceRef.onToolResult({ name: 'write', agent: childAgent2, args: { file_path: 'report/out.html' } }, { output: 'Created' });
    assert.equal(activeGuards2.length, 0);

    // 2) 如果此时执行自检脚本遇到真实报错 -> 允许连续排错 6 次也不会触发通行证误拦！
    for (let i = 0; i < 6; i++) {
      serviceRef.onToolResult(
        { name: 'bash', agent: childAgent2, args: { command: 'python3 verify.py' } },
        { isError: false, output: `FAIL: tag check\n[exit code: 1]` },
      );
      assert.equal(activeGuards2.length, 0, '遇到脚本报错真排错时绝对不能拦');
    }

    // 3) 接下来产物一字未改：首先一次自检 PASS（重建 verifiedPassFingerprint），随后连续 2 次重读自己的成品网页（得分 1.5+1.5=3.0）-> 自动签发《宿主 0 额度验真通行证》
    serviceRef.onToolResult(
      { name: 'bash', agent: childAgent2, args: { command: 'python3 verify.py' } },
      { isError: false, output: 'RESULT: PASS' },
    );
    serviceRef.onToolResult(
      { name: 'read', agent: childAgent2, args: { file_path: 'report/out.html', offset: 1 } },
      { output: '<html>...' },
    );
    serviceRef.onToolResult(
      { name: 'read', agent: childAgent2, args: { file_path: 'report/out.html', offset: 200 } },
      { output: '...</body>' },
    );
    assert.equal(activeGuards2.length, 1, '连续无报错重读已验真成品后应签发《宿主 0 额度验真通行证》');
    const guardFn = activeGuards2[0];
    assert.match(guardFn({ name: 'read' }).reason, /宿主 0 额度验真通行证/);
    assert.equal(guardFn({ name: 'dsh_workplan_report' }), undefined, '交卷工具永远放行');
    assert.equal(guardFn({ name: 'edit' }), undefined, '真想修改文件时放行并自动解除通行证');
    assert.equal(activeGuards2.length, 0);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('5. 超预算时语义终审不执行并暂停等决定（不自动判通过）+ 无 aborted + 无 __outcome 冗余落盘', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'wp12-finish-'));
  const workDir = join(rootDir, 'ws');
  const storeDir = join(rootDir, 'store');
  mkdirSync(join(workDir, 'report'), { recursive: true });

  const registeredTools = new Map();
  let criticLlmCalled = false;
  let abortedToolCalls = 0;
  let disposedChildDuringToolExec = false;
  const hub = createEventHub();

  try {
    let serviceRef;
    const ctx = {
      tools: {
        register: (t) => {
          registeredTools.set(t.name, t);
          return () => {};
        },
        listNames: () => ['read', 'write', 'edit', 'bash', 'dsh_workplan_report'],
      },
      systemPrompt: { section: () => () => {}, context: () => () => {} },
      llm: {
        stream: async function* () {
          criticLlmCalled = true;
          yield { type: 'text-delta', text: JSON.stringify({ approved: true, summary: '不应花费 LLM 终审', gaps: [] }) };
        },
      },
      subagents: {
        async startActivation(spec) {
          const childHub = createEventHub();
          const childId = spec.childId;
          let disposed = false;
          const childAgent = {
            id: childId,
            session: { id: childId, cwd: workDir, header: { parentSession: 'root-fin', origin: 'subagent' } },
            ctx: { on: childHub.on, tools: { restrict: () => () => {}, guard: () => () => {} } },
          };
          hub.emit('agent/created', { agent: childAgent });

          setTimeout(async () => {
            writeFileSync(
              join(workDir, 'report/final.html'),
              '<!DOCTYPE html><html><head><style>body{color:#222}</style></head><body><p>F1 核心要素说明：全部用大白话写清楚</p></body></html>',
              'utf8',
            );
            // 先产生一笔 920,000（已超过 800,000 默认预算上限）的实际消耗！
            childHub.emit('session/event', childAgent.session, {
              type: 'assistant/message',
              seq: 1,
              data: { usage: { inputTokens: 900_000, outputTokens: 20_000, cacheReadTokens: 100_000 } },
            });
            const repTool = registeredTools.get('dsh_workplan_report');
            let concluded = false;
            const res = await repTool.execute(
              {
                summary: '唯一交付步已完成全量分析并生成单页网页',
                files: ['report/final.html'],
                facts: ['核心事实 1'],
                gaps: ['公开说明缺口 1'],
                coveredFactorIds: ['F1'],
              },
              {
                name: 'dsh_workplan_report',
                agent: childAgent,
                concludeTurn: () => {
                  concluded = true;
                  // 关键验证：工具 return 前子代理还没被 disposeBinding 强杀（避免 Error: tool call aborted）！
                  if (disposed) abortedToolCalls += 1;
                },
              },
            );
            assert.equal(res.ok, true);
            assert.equal(concluded, true);
            if (disposed) disposedChildDuringToolExec = true;
          }, 10);

          return {
            childId,
            result: new Promise(() => {}),
            dispose: async () => {
              disposed = true;
            },
          };
        },
        interrupt() {},
      },
      effect: (fn) => fn?.(),
      inject: () => {},
      on: hub.on,
    };

    serviceRef = apply(ctx, { storeDir });
    hub.on('agent/created', (p) => serviceRef.onAgentCreated(p));

    const ledger = createLedger('超额完工优先收官测试');
    const factors = [{
      id: 'F1',
      axis: 'core_drivers',
      title: '核心要素说明',
      whyItMatters: '必须写清',
      evidenceMethod: 'reasoning',
      assignedUnits: ['U1'],
      status: 'pending',
    }];
    const basePlan = compilePlanDraft({
      planId: 'wp12-fin',
      sessionId: 'root-fin',
      cwd: workDir,
      ledger,
      factors,
      availableCapabilities: ['read', 'write', 'shell'],
      settings: defaultSettings(),
      parsedUnits: [
        {
          id: 'U1',
          title: 'HTML终稿',
          role: 'synthesize',
          objective: '写网页',
          dependsOn: [],
          capabilities: ['read', 'write', 'shell'],
          computeToCode: true,
          deliverable: true,
          factorIds: ['F1'],
          clauseIds: ['C1'],
          outputs: ['report/final.html'],
          checks: [{ kind: 'file_exists', path: 'report/final.html' }],
        },
        {
          id: 'U2',
          title: '占位',
          role: 'verify',
          objective: '占位',
          dependsOn: ['U1'],
          capabilities: ['read', 'write'],
          computeToCode: false,
          deliverable: false,
          factorIds: ['F1'],
          clauseIds: ['C1'],
          outputs: ['report/x.txt'],
          checks: [],
        },
      ],
    });
    const singlePlan = { ...basePlan, units: [basePlan.units[0]] };
    serviceRef.store.savePlan(singlePlan);

    const runTool = registeredTools.get('dsh_workplan_run');
    const rootAgent = {
      id: 'root-fin',
      session: { id: 'root-fin', cwd: workDir, header: { model: { provider: 'openrouter', model: 'z-ai/glm-5.3-flash:tee' } } },
    };
    const runOut = await runTool.execute({ planId: singlePlan.id }, { name: 'dsh_workplan_run', agent: rootAgent });

    assert.equal(runOut.ok, false, '超预算时不得自动判为通过');
    assert.equal(runOut.state, 'paused_budget', '预算不足且语义终审未执行，应暂停等用户决定');
    assert.equal(criticLlmCalled, false, '超预算时不应额外调用 LLM 做语义终审');
    assert.equal(runOut.deliveryDigest, undefined, '预算未决、语义未验证时不得交付“全部通过”摘要');
    assert.match(runOut.pausedReason ?? '', /未验证|预算/);
    assert.ok(runOut.workStamina && typeof runOut.workStamina.tokensUsed === 'number', '必须返回真实工作体力，而不是美元估算');
    const pausedPlan = serviceRef.store.loadPlan(singlePlan.id);
    assert.equal(pausedPlan?.units[0]?.state, 'done', '已完成的子步骤工作应保留');
    assert.equal(abortedToolCalls, 0);
    assert.equal(disposedChildDuringToolExec, false, '延后一滴答唤醒收尾，绝不打断正在返回结果的 dsh_workplan_report！');

    const diskJsonText = readFileSync(join(storeDir, 'plans', `${singlePlan.id}.json`), 'utf8');
    assert.equal(diskJsonText.includes('"__outcome"'), false, '落盘 JSON 绝不能残留内部属性 __outcome！');
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});
