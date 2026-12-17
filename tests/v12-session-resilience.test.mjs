import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { classifyErrorCode, isPaymentOrQuotaError } from '../lib/core/errors.js';
import { ConcurrencyPacer } from '../lib/economy/pacer.js';
import { findBackupFreeModel, isFreeTierModel } from '../lib/economy/routing.js';
import { buildUnitExecutionPrompt } from '../lib/verify/prompt-trim.js';
import { runDeterministicChecks } from '../lib/verify/checks.js';
import { createLedger } from '../lib/cognitive/clarification.js';
import { buildDefaultUniversalFactors } from '../lib/cognitive/factor-discovery.js';
import { compilePlanDraft } from '../lib/cognitive/planner.js';
import { allowedToolsForCapabilities, ChildRunner } from '../lib/runtime/child-runner.js';
import { callLlmText } from '../lib/runtime/llm-adapter.js';
import { executePlanLoop } from '../lib/runtime/scheduler.js';
import { defaultSettings, WorkplanStoreV12 } from '../lib/runtime/store.js';
import { apply } from '../lib/host.js';

function auditReplyFromPrompt(prompt) {
  const ids = [...new Set(String(prompt).match(/\[A\d+\]/g) ?? [])].map((s) => s.slice(1, -1));
  if (ids.length > 0) {
    return {
      approved: true,
      summary: '全部断言已逐条核对',
      gaps: [],
      assertions: ids.map((id) => ({ id, verdict: 'ok', reason: '依据：正文' })),
      auditState: 'semantic_audited',
    };
  }
  return { approved: true, summary: '终审通过', gaps: [] };
}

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

function makeSimplePlan(cwd, units, contractFiles = []) {
  const settings = defaultSettings();
  const ledger = createLedger('分析中国股票 002517 并输出手机网页报告');
  const factors = buildDefaultUniversalFactors(ledger, ['read', 'write', 'web', 'shell']).factors;
  return compilePlanDraft({
    planId: 'wp12-resilience',
    sessionId: 'root-res-1',
    cwd,
    ledger,
    factors,
    availableCapabilities: ['read', 'write', 'web', 'shell'],
    settings,
    parsedUnits: units,
    parsedContract: { sharedFiles: contractFiles, namingRules: [] },
  });
}

test('1. 精准错误分类与免费通道单车道节拍器', () => {
  assert.equal(
    classifyErrorCode('Subagent failure (code: RATE_LIMIT; HTTP status: 429) upstream_provider_shared_pool'),
    'RATE_LIMITED',
  );
  assert.equal(
    classifyErrorCode('Connection error.: Client network socket disconnected before secure TLS connection was established (ECONNRESET) code: TRANSPORT'),
    'NETWORK_TRANSIENT',
  );
  assert.equal(isPaymentOrQuotaError('Error: DeepSeek API error (HTTP 402): Insufficient Balance'), true);

  assert.equal(isFreeTierModel('meta/muse-ember-1.1:free'), true);
  assert.equal(isFreeTierModel('deepseek-reasoner'), false);

  const freePacer = new ConcurrencyPacer(4, true, { freeTierMode: true, baseBackoffMs: 10, maxBackoffMs: 30 });
  assert.equal(freePacer.getLimit(), 1, ':free 免费渠道初始应为单车道并发=1，避免多子代理互相撞限流');
  const rateRes = freePacer.onUnitFailure('upstream_provider_shared_pool 429');
  assert.equal(rateRes.transient, true);
  assert.match(rateRes.plainNote ?? '', /保留/);
});

test('2. DSH 0.3.0-rc.1 真实工具白名单精确收敛：踢出 todo_write/schedule_edit/terminal_read，按权限提示脚本边界', () => {
  const realDshTools = [
    'apply_patch',
    'ask_user_question',
    'bash',
    'cordis_inspect',
    'create_goal',
    'dsh_workplan_control',
    'dsh_workplan_plan',
    'dsh_workplan_report',
    'dsh_workplan_run',
    'dsh_workplan_status',
    'edit',
    'enter_worktree',
    'exit_worktree',
    'glob',
    'grep',
    'job_output',
    'list_agents',
    'modlens_read_image',
    'present',
    'read',
    'read_image',
    'schedule_edit',
    'send_message',
    'skill',
    'subagent',
    'terminal_read',
    'todo_write',
    'user_terminal_read',
    'web_fetch',
    'web_search',
    'workflow',
    'write',
  ];

  const collectAllow = allowedToolsForCapabilities(['read', 'write', 'web'], realDshTools);
  assert.deepEqual(
    collectAllow.sort(),
    ['apply_patch', 'dsh_workplan_report', 'edit', 'glob', 'grep', 'read', 'web_fetch', 'web_search', 'write'].sort(),
  );
  assert.equal(collectAllow.includes('todo_write'), false);
  assert.equal(collectAllow.includes('schedule_edit'), false);
  assert.equal(collectAllow.includes('terminal_read'), false);
  assert.equal(collectAllow.includes('read_image'), false);
  assert.equal(collectAllow.includes('send_message'), false);

  const computeAllow = allowedToolsForCapabilities(['read', 'write', 'shell'], realDshTools);
  assert.equal(computeAllow.includes('bash'), true);
  assert.equal(computeAllow.includes('web_search'), false);

  // 无 shell 权限的步骤，提示词不得逼它“一律写脚本”，并包含 402 自动切 web_fetch 指引
  const plan = makeSimplePlan(tmpdir(), [
    {
      id: 'U1',
      title: '采集行情',
      role: 'collect',
      objective: '采集行情',
      dependsOn: [],
      capabilities: ['read', 'write', 'web'],
      computeToCode: false,
      deliverable: false,
      factorIds: ['F1'],
      clauseIds: ['C1'],
      outputs: ['workplan/facts.json'],
      checks: [],
    },
    {
      id: 'U2',
      title: '输出网页',
      role: 'synthesize',
      objective: '生成HTML',
      dependsOn: ['U1'],
      capabilities: ['read', 'write'],
      computeToCode: false,
      deliverable: true,
      factorIds: ['F2'],
      clauseIds: ['C1'],
      outputs: ['report/out.html'],
      checks: [],
    },
  ]);
  const prompt = buildUnitExecutionPrompt(plan, plan.units[0].spec);
  assert.match(prompt, /不需要写脚本/);
  assert.match(prompt, /402.*web_fetch/);
});

test('3. 契约检查防爆雷：.html/.md 产物绝对不挂载 json_keys，仅 .json 才挂载', () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'wp12-html-'));
  try {
    mkdirSync(join(rootDir, 'workplan'), { recursive: true });
    mkdirSync(join(rootDir, 'report'), { recursive: true });
    writeFileSync(join(rootDir, 'workplan/facts.json'), JSON.stringify({ sources: ['S1'] }), 'utf8');
    writeFileSync(join(rootDir, 'report/out.html'), '<html><body><h1>002517 报告</h1></body></html>', 'utf8');

    const plan = makeSimplePlan(
      rootDir,
      [
        {
          id: 'U1',
          title: '采数',
          role: 'collect',
          objective: '采数',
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
          title: '生成HTML',
          role: 'synthesize',
          objective: '生成网页',
          dependsOn: ['U1'],
          capabilities: ['read', 'write'],
          computeToCode: false,
          deliverable: true,
          factorIds: ['F2'],
          clauseIds: ['C1'],
          outputs: ['report/out.html'],
          // 即使模型误输出了 json_keys 给 html，也要被自动清洗掉！
          checks: [{ kind: 'json_keys', path: 'report/out.html', requiredKeys: ['title', 'dailyCards'] }],
        },
      ],
      [
        { path: 'workplan/facts.json', producer: 'U1', format: 'json', requiredKeys: ['sources'] },
        { path: 'report/out.html', producer: 'U2', format: 'html', requiredKeys: ['title', 'dailyCards'] },
      ],
    );

    const u1Checks = plan.units[0].spec.checks;
    const u2Checks = plan.units[1].spec.checks;
    assert.equal(u1Checks.some((c) => c.kind === 'json_keys'), true, '.json 文件应保留 json_keys');
    assert.equal(u2Checks.some((c) => c.kind === 'json_keys'), false, '.html 绝对不能带 json_keys 导致 JSON.parse 崩盘！');
    assert.equal(u2Checks.some((c) => c.kind === 'no_empty_slots'), true);

    // 即使人工强制传入错标在 html 上的 json_keys，checks.ts 也不会因为拿 JSON.parse 读 HTML 而阻断
    const verify = runDeterministicChecks(rootDir, [
      { kind: 'file_exists', path: 'report/out.html' },
      { kind: 'json_keys', path: 'report/out.html', requiredKeys: ['title'] },
    ]);
    assert.equal(verify.passed, true);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('4. 复现 session-13719296：DSH 休眠 agent/disposed 后热唤醒交卷成功 + 实时累加 assistant/message 用量 + web_search 402 友好提示', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'wp12-wake-'));
  const workDir = join(rootDir, 'ws');
  const storeDir = join(rootDir, 'store');
  mkdirSync(workDir, { recursive: true });

  const hub = createEventHub();
  const restrictions = [];
  const selectModelCalls = [];
  let runEndWaiters = [];

  try {
    let serviceRef;
    const ctx = {
      tools: {
        register: () => () => {},
        listNames: () => ['read', 'write', 'web_search', 'web_fetch', 'bash', 'todo_write', 'schedule_edit', 'dsh_workplan_report'],
      },
      systemPrompt: {
        section: () => () => {},
        context: () => () => {},
      },
      llm: {
        resolveModelInfo: async () => ({
          provider: 'muse',
          id: 'meta/muse-ember-1.1:free',
          reasoning: {
            efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }],
            defaultEffort: 'medium',
          },
        }),
        stream: async function* (req) {
          const prompt = req?.messages?.[0]?.content?.[0]?.text ?? '';
          yield { type: 'text-delta', text: JSON.stringify(auditReplyFromPrompt(prompt)) };
          yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 20 } };
        },
      },
      subagents: {
        async startActivation(spec) {
          const childHub = createEventHub();
          const childId = spec.childId;
          const childAgent1 = {
            id: childId,
            session: { id: childId, cwd: workDir, header: { parentSession: 'root-s1', origin: 'subagent' } },
            ctx: {
              on: childHub.on,
              tools: {
                getAll: () => ctx.tools.listNames().map((n) => ({ name: n })),
                restrict: (rule) => {
                  restrictions.push(rule);
                  return () => {};
                },
                guard: () => () => {},
              },
              systemPrompt: { suppressRuntimeContext: () => () => {} },
            },
          };

          hub.emit('agent/created', { agent: childAgent1 });
          // Turn 1: 触发 web_search 402 + 产生一条 assistant/message 用量 + 然后遇到 429 并触发 DSH 空闲休眠 (agent/disposed)!
          serviceRef.onToolResult(
            { name: 'web_search', agent: childAgent1 },
            { output: 'Error: DeepSeek API error (HTTP 402): Insufficient Balance' },
          );
          childHub.emit('session/event', childAgent1.session, {
            type: 'assistant/message',
            seq: 16,
            data: { usage: { inputTokens: 11000, outputTokens: 200, cacheReadTokens: 10000 } },
          });
          // 去重验证：同一 seq 重放不重复计费
          childHub.emit('session/event', childAgent1.session, {
            type: 'assistant/message',
            seq: 16,
            data: { usage: { inputTokens: 11000, outputTokens: 200, cacheReadTokens: 10000 } },
          });
          hub.emit('agent/disposed', { agent: childAgent1 });

          return {
            childId,
            result: Promise.resolve({
              output: [],
              stopReason: 'error',
              diagnostic: 'Subagent failure (code: RATE_LIMIT; HTTP status: 429)',
            }),
            dispose: async () => {},
          };
        },
        async selectModel(childId, selection) {
          selectModelCalls.push({ childId, selection });
          return selection;
        },
        async sendMessage(_parent, childId, content) {
          const text = content[0]?.text ?? '';
          const childHub = createEventHub();
          const childAgent2 = {
            id: childId,
            session: { id: childId, cwd: workDir, header: { parentSession: 'root-s1', origin: 'subagent' } },
            ctx: {
              on: childHub.on,
              tools: {
                getAll: () => ctx.tools.listNames().map((n) => ({ name: n })),
                restrict: (rule) => {
                  restrictions.push(rule);
                  return () => {};
                },
                guard: () => () => {},
              },
              systemPrompt: { suppressRuntimeContext: () => () => {} },
            },
          };
          // DSH 唤醒同一子代理复工！
          hub.emit('agent/created', { agent: childAgent2 });
          childHub.emit('session/event', childAgent2.session, {
            type: 'assistant/message',
            seq: 107,
            data: { usage: { inputTokens: 5000, outputTokens: 300, cacheReadTokens: 25000 } },
          });

          if (text.includes('保记忆原地复工通知')) {
            // 第 2 轮：写个 2 字不足长度的文件测试后续质量加力，再交卷！必须成功认出工牌！
            mkdirSync(join(workDir, 'report'), { recursive: true });
            writeFileSync(join(workDir, 'report/final.md'), '短', 'utf8');
            const rep = serviceRef.acceptChildReport(childAgent2, {
              summary: '复工写完初稿',
              files: ['report/final.md'],
              facts: ['实测数据'],
              gaps: [],
              coveredFactorIds: ['F1'],
            });
            assert.equal(rep.ok, true, '休眠唤醒后 dsh_workplan_report 必须认出工牌，绝不能报“未找到正在运行的工作单元绑定”！');
            hub.emit('subagent/end', { id: childId, stopReason: 'completed' });
            return;
          }

          if (text.includes('原地定向修补单')) {
            // 质量修补回合：写够字数并交卷
            writeFileSync(join(workDir, 'report/final.md'), '详细充实的分析正文'.repeat(30), 'utf8');
            const rep = serviceRef.acceptChildReport(childAgent2, {
              summary: '已加力补齐正文',
              files: ['report/final.md'],
              facts: ['完整依据'],
              gaps: [],
              coveredFactorIds: ['F1'],
            });
            assert.equal(rep.ok, true);
            hub.emit('subagent/end', { id: childId, stopReason: 'completed' });
          }
        },
        interrupt() {},
      },
      effect: () => () => {},
      inject: () => {},
      on: hub.on,
    };

    const store = new WorkplanStoreV12(storeDir);
    const plan = makeSimplePlan(workDir, [
      {
        id: 'U1',
        title: '采集与成文',
        role: 'collect',
        objective: '采数并写 final.md',
        dependsOn: [],
        capabilities: ['read', 'write', 'web'],
        computeToCode: false,
        deliverable: true,
        factorIds: ['F1'],
        clauseIds: ['C1'],
        outputs: ['report/final.md'],
        checks: [
          { kind: 'file_exists', path: 'report/final.md' },
          { kind: 'chars', path: 'report/final.md', min: 100 },
        ],
      },
      {
        id: 'U2',
        title: '复核',
        role: 'verify',
        objective: '复核',
        dependsOn: ['U1'],
        capabilities: ['read', 'write'],
        computeToCode: false,
        deliverable: false,
        factorIds: ['F1'],
        clauseIds: ['C1'],
        outputs: ['workplan/check.md'],
        checks: [],
      },
    ]);
    // 简化成单步交付方便聚焦唤醒链路
    const singlePlan = { ...plan, units: [plan.units[0]] };
    store.savePlan(singlePlan);

    serviceRef = apply(ctx, { storeDir });
    // 注册事件监听（复用 hub 触发的 onAgentCreated / onAgentDisposed / onSubagentEnd）
    hub.on('agent/created', (p) => serviceRef.onAgentCreated(p));
    hub.on('agent/disposed', (p) => serviceRef.onAgentDisposed(p));
    hub.on('subagent/end', (i) => serviceRef.onSubagentEnd(i));

    const parent = {
      id: 'root-s1',
      session: { id: 'root-s1', cwd: workDir, header: { model: { provider: 'muse', model: 'meta/muse-ember-1.1:free' } } },
    };

    let latest = singlePlan;
    const finished = await executePlanLoop({
      ctx,
      parent,
      initialPlan: singlePlan,
      store,
      childRunner: serviceRef.childRunner,
      getSettings: () => serviceRef.getSettings(),
      getPlanLatest: () => store.loadPlan(singlePlan.id) ?? latest,
      setPlanLatest: (next) => {
        latest = next;
      },
      primaryModel: { provider: 'muse', model: 'meta/muse-ember-1.1:free' },
      pacerOptions: { baseBackoffMs: 5, maxBackoffMs: 10 },
    });

    assert.equal(finished.state, 'done', `计划应顺利完成，实际状态=${finished.state}`);
    assert.equal(restrictions.length >= 2, true, 'Turn 1 与 Turn 2 唤醒后都必须重新挂上精简工具白名单！');
    assert.equal(restrictions.every((r) => Array.isArray(r.allow) && !r.allow.includes('todo_write')), true);
    assert.equal(finished.usage.billedTokens > 15000, true, '必须真实累计两轮 assistant/message 新耗 Token！');
    assert.equal(finished.usage.cacheReadTokens >= 35000, true, '必须真实累计两轮缓存命中！');
    // 第 1 次 429 恢复绝不消耗 repairRounds，只有质量缺口才调 selectModel 加力到 medium
    assert.equal(selectModelCalls.length, 1);
    assert.equal(selectModelCalls[0].selection.reasoningEffort, 'high');
    assert.equal(
      finished.events.some((e) => e.text.includes('402') && e.text.includes('web_fetch') || e.text.includes('网页搜索接口余额不足')),
      true,
      '遇到 402 搜索余额不足时应记录一次通俗提醒事件',
    );
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('5. continueUnit 防死锁：child 报错结束(不交卷) 或 用户取消信号均立即返回/中断', async () => {
  const runner = new ChildRunner();
  const planId = 'wp12-deadlock';
  const binding = runner.reserveBinding({
    planId,
    unitSpec: {
      id: 'U1',
      title: '测试防死锁',
      role: 'collect',
      objective: '测试',
      dependsOn: [],
      capabilities: ['read', 'write'],
      computeToCode: false,
      deliverable: false,
      factorIds: [],
      clauseIds: [],
      outputs: ['workplan/a.json'],
      checks: [],
    },
    model: { provider: 'muse', model: 'meta/muse-ember-1.1:free', isSidekick: false },
  });

  const parent = { id: 'root-d1', session: { id: 'root-d1', header: {} } };
  let interruptedId = null;
  const ctx = {
    tools: { register: () => () => {} },
    systemPrompt: { section: () => () => {}, context: () => () => {} },
    subagents: {
      startActivation: async () => ({ childId: binding.childId, result: Promise.resolve({}), dispose: async () => {} }),
      sendMessage: async () => {},
      interrupt: (id) => {
        interruptedId = id;
      },
    },
    effect: () => () => {},
    inject: () => {},
    on: () => () => {},
  };

  // Case A: subagent/end 带 429 错误结束但不交卷 -> continueUnit 必须立即返回 settled_without_report，绝不永久挂死！
  const pEnd = runner.continueUnit({ ctx, parent, binding, patchPrompt: '继续' });
  runner.onSubagentEnd({ id: binding.childId, stopReason: 'error', diagnostic: 'HTTP 429 RATE_LIMIT' });
  const resEnd = await pEnd;
  assert.equal(resEnd.__outcome?.kind, 'settled_without_report');
  assert.equal(resEnd.__outcome?.stopReason, 'error');

  // Case B: AbortSignal 取消 -> 立即调用 interrupt 并 reject，绝不挂死！
  const ac = new AbortController();
  const pAbort = runner.continueUnit({ ctx, parent, binding, patchPrompt: '继续', signal: ac.signal });
  setTimeout(() => ac.abort(new Error('user cancelled')), 10);
  await assert.rejects(() => pAbort, /user cancelled|aborted/);
  assert.equal(interruptedId, binding.childId);
});

test('6. 仅在用户授权后，:free 通道连续 3 次 429 才切换到备用 :free 模型；无备用/未授权时安全暂停不乱切收费模型', async () => {
  const catalog = {
    listModels: async () => [
      { provider: 'muse', id: 'meta/muse-ember-1.1:free' },
      { provider: 'muse', id: 'deepseek/deepseek-pro:paid' }, // 收费模型，绝不能自动切！
      { provider: 'muse', id: 'qwen/qwen3-coder:free' },
    ],
  };
  const backup = await findBackupFreeModel(
    { provider: 'muse', model: 'meta/muse-ember-1.1:free' },
    new Set(['meta/muse-ember-1.1:free']),
    catalog,
  );
  assert.deepEqual(backup, { provider: 'muse', model: 'qwen/qwen3-coder:free' });

  // 当所有模型都是收费时（或当前已是付费模型），绝不自动切换
  const noneForPaid = await findBackupFreeModel(
    { provider: 'muse', model: 'deepseek/deepseek-pro:paid' },
    new Set(),
    catalog,
  );
  assert.equal(noneForPaid, null);

  // 完整调度：前 3 次尝试用主 :free 连续 429，第 4 次自动 selectModel 切到备用 :free 并完成！
  const rootDir = mkdtempSync(join(tmpdir(), 'wp12-failover-'));
  try {
    mkdirSync(join(rootDir, 'workplan'), { recursive: true });
    const runner = new ChildRunner();
    const store = new WorkplanStoreV12(join(rootDir, 'store'));
    // “模型保留”是硬约束：免费备用自动切换必须用户显式授权；本用例验证授权开启后的切换路径。
    store.saveSettings({
      ...store.loadSettings(),
      foundation: { ...store.loadSettings().foundation, allowFreeBackupSwitch: true },
    });
    let activeModel = 'meta/muse-ember-1.1:free';
    const switchedSelections = [];
    const ctx = {
      tools: { register: () => () => {} },
      systemPrompt: { section: () => () => {}, context: () => () => {} },
      llm: {
        listModels: catalog.listModels,
        stream: async function* (req) {
          const prompt = req?.messages?.[0]?.content?.[0]?.text ?? '';
          yield { type: 'text-delta', text: JSON.stringify(auditReplyFromPrompt(prompt)) };
        },
      },
      subagents: {
        async startActivation() {
          return {
            childId: 'child-fo',
            result: Promise.resolve({
              output: [],
              stopReason: 'error',
              diagnostic: '429 upstream_provider_shared_pool',
            }),
            dispose: async () => {},
          };
        },
        async selectModel(_id, selection) {
          activeModel = selection.model;
          switchedSelections.push(selection.model);
          return selection;
        },
        async sendMessage(_parent, childId) {
          if (activeModel !== 'qwen/qwen3-coder:free') {
            runner.onSubagentEnd({
              id: childId,
              stopReason: 'error',
              diagnostic: '429 upstream_provider_shared_pool',
            });
            return;
          }
          writeFileSync(
            join(rootDir, 'workplan/res.txt'),
            '备用免费模型接力完成：2026 年测试样本共 100 条，复核通过率 100%，所有数字均有来源。',
            'utf8',
          );
          runner.acceptReport(childId, {
            summary: '备用免费模型接力完成',
            files: ['workplan/res.txt'],
            facts: ['接力成功'],
            gaps: [],
            coveredFactorIds: ['F1'],
          });
        },
        interrupt() {},
      },
    };

    const plan = makeSimplePlan(rootDir, [
      {
        id: 'U1',
        title: '唯一任务',
        role: 'collect',
        objective: '写 res.txt',
        dependsOn: [],
        capabilities: ['read', 'write'],
        computeToCode: false,
        deliverable: true,
        factorIds: ['F1'],
        clauseIds: ['C1'],
        outputs: ['workplan/res.txt'],
        checks: [{ kind: 'file_exists', path: 'workplan/res.txt' }],
      },
      {
        id: 'U2',
        title: '验证任务',
        role: 'verify',
        objective: '验证',
        dependsOn: ['U1'],
        capabilities: ['read', 'write'],
        computeToCode: false,
        deliverable: false,
        factorIds: ['F1'],
        clauseIds: ['C1'],
        outputs: ['workplan/ok.txt'],
        checks: [{ kind: 'file_exists', path: 'workplan/ok.txt' }],
      },
    ]);
    const singlePlan = { ...plan, units: [plan.units[0]] };
    store.savePlan(singlePlan);
    // 预设绑定固定 childId 以便测试断言
    const origReserve = runner.reserveBinding.bind(runner);
    runner.reserveBinding = (p) => origReserve({ ...p, childId: 'child-fo' });
    let latestPlan = singlePlan;
    const out = await executePlanLoop({
      ctx,
      parent: { id: 'root-fo', session: { id: 'root-fo', cwd: rootDir, header: {} } },
      initialPlan: singlePlan,
      store,
      childRunner: runner,
      getSettings: () => store.loadSettings(),
      getPlanLatest: () => store.loadPlan(singlePlan.id) ?? latestPlan,
      setPlanLatest: (next) => {
        latestPlan = next;
      },
      primaryModel: { provider: 'muse', model: 'meta/muse-ember-1.1:free' },
      pacerOptions: { baseBackoffMs: 2, maxBackoffMs: 5 },
    });

    assert.equal(out.state, 'done', `expected done, failureMessage=${out.units[0].failureMessage}`);
    assert.deepEqual(switchedSelections, ['qwen/qwen3-coder:free']);
    assert.equal(out.units[0].modelUsed?.model, 'qwen/qwen3-coder:free');

    // 再测：当没有任何备用 :free 模型且主 :free 连续 429 时，绝不死锁或判错 blocked，而是安全暂停 paused_user 且重置该步为 pending
    const runnerNoBackup = new ChildRunner();
    const storeNoBackup = new WorkplanStoreV12(join(rootDir, 'store-nb'));
    const origResNB = runnerNoBackup.reserveBinding.bind(runnerNoBackup);
    runnerNoBackup.reserveBinding = (p) => origResNB({ ...p, childId: 'child-nb' });
    const ctxNoBackup = {
      tools: { register: () => () => {} },
      systemPrompt: { section: () => () => {}, context: () => () => {} },
      llm: { listModels: async () => [{ provider: 'muse', id: 'meta/muse-ember-1.1:free' }] },
      subagents: {
        startActivation: async () => ({
          childId: 'child-nb',
          result: Promise.resolve({ output: [], stopReason: 'error', diagnostic: '429 upstream_provider_shared_pool' }),
          dispose: async () => {},
        }),
        sendMessage: async (_parent, childId) => {
          runnerNoBackup.onSubagentEnd({
            id: childId,
            stopReason: 'error',
            diagnostic: '429 upstream_provider_shared_pool',
          });
        },
        interrupt() {},
      },
    };
    storeNoBackup.savePlan(singlePlan);
    let latestNB = singlePlan;
    const pausedOut = await executePlanLoop({
      ctx: ctxNoBackup,
      parent: { id: 'root-nb', session: { id: 'root-nb', cwd: rootDir, header: {} } },
      initialPlan: singlePlan,
      store: storeNoBackup,
      childRunner: runnerNoBackup,
      getSettings: () => storeNoBackup.loadSettings(),
      getPlanLatest: () => storeNoBackup.loadPlan(singlePlan.id) ?? latestNB,
      setPlanLatest: (next) => {
        latestNB = next;
      },
      primaryModel: { provider: 'muse', model: 'meta/muse-ember-1.1:free' },
      pacerOptions: { baseBackoffMs: 2, maxBackoffMs: 5 },
    });
    assert.equal(pausedOut.state, 'paused_user');
    assert.equal(pausedOut.units[0].state, 'pending');
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('7. callLlmText 遇到 429/ECONNRESET 时自动温和重试并成功返回', async () => {
  let calls = 0;
  const res = await callLlmText(
    {
      async *stream() {
        calls += 1;
        if (calls < 3) {
          yield { type: 'finish', reason: { kind: 'error', failure: { status: 429, message: 'rate limit' } } };
          return;
        }
        yield { type: 'text-delta', text: '重试后成功' };
        yield { type: 'usage', usage: { inputTokens: 12, outputTokens: 5 } };
      },
    },
    {
      provider: 'muse',
      model: 'meta/muse-ember-1.1:free',
      prompt: 'hi',
      maxRetries: 3,
      retryBaseDelayMs: 2,
    },
  );
  assert.equal(calls, 3);
  assert.equal(res.text, '重试后成功');
  assert.equal(res.usage?.outputTokens, 5);
});
