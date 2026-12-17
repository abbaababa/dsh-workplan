import assert from 'node:assert/strict';
import test from 'node:test';

import { ChildRunner } from '../lib/runtime/child-runner.js';
import { callLlmText } from '../lib/runtime/llm-adapter.js';
import { deriveLivePlanStatus } from '../lib/runtime/status.js';
import { createWorkplanToolsV12 } from '../lib/service/tools.js';

test('等待超时：单次模型调用不会无限等，超时后自动重试并成功', async () => {
  let calls = 0;
  const llm = {
    async complete() {
      calls += 1;
      if (calls === 1) return await new Promise(() => {});
      return { text: '第二次成功', usage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 } };
    },
  };
  const startedAt = Date.now();
  const result = await callLlmText(llm, {
    provider: 'test',
    model: 'test-model',
    prompt: '测试超时重试',
    maxRetries: 1,
    retryBaseDelayMs: 1,
    attemptTimeoutMs: 20,
  });
  assert.equal(result.text, '第二次成功');
  assert.equal(calls, 2, '第一次超时后应自动再试一次');
  assert.ok(Date.now() - startedAt < 1000, '不能在超时后继续无限等待');
});

test('等待超时：重试仍无回应就明确失败，并留下可读的超时原因', async () => {
  const llm = {
    async complete() {
      return await new Promise(() => {});
    },
  };
  const startedAt = Date.now();
  await assert.rejects(
    () =>
      callLlmText(llm, {
        provider: 'test',
        model: 'test-model',
        prompt: '测试彻底超时',
        maxRetries: 0,
        attemptTimeoutMs: 25,
      }),
    /timeout/i,
  );
  assert.ok(Date.now() - startedAt < 1000, '超时后必须立刻退出，不能挂着');
});

test('子任务续跑超时：不会永久等待，会中断子代理并返回可读错误', async () => {
  const runner = new ChildRunner();
  const binding = runner.reserveBinding({
    planId: 'wp12-child-timeout',
    unitSpec: {
      id: 'U1',
      title: '测试子任务超时',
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
  let interrupted = null;
  const ctx = {
    tools: { register: () => () => {} },
    systemPrompt: { section: () => () => {}, context: () => () => {} },
    subagents: {
      sendMessage: async () => {},
      interrupt: (id) => {
        interrupted = id;
      },
    },
  };
  const parent = { id: 'root-wait-timeout', session: { id: 'root-wait-timeout', header: {} } };
  await assert.rejects(
    () =>
      runner.continueUnit({
        ctx,
        parent,
        binding,
        patchPrompt: '继续',
        turnTimeoutMs: 30,
      }),
    /没有完成收尾/,
  );
  assert.equal(interrupted, binding.childId, '超时后必须尝试中断子代理，不能留它在后台偷偷跑');
});

test('状态快照：暂停时仍能说清在途子任务，等待清掉后恢复真实暂停原因', () => {
  const plan = {
    schemaVersion: 12,
    id: 'wp12-wait-status',
    sessionId: 's-wait-status',
    cwd: '/tmp',
    title: '等待状态测试',
    state: 'paused_budget',
    decompositionRationale: '',
    charter: { completionRule: '', mustNot: [] },
    availableCapabilities: [],
    ledger: {
      originalTask: '等待状态测试',
      entries: [],
      fusedBrief: '',
      mandatoryClauses: [],
      answeredTopics: [],
      revision: 1,
      updatedAt: 1,
    },
    factors: [],
    contract: { sharedFiles: [], namingRules: [] },
    blackboard: [],
    units: [],
    budget: { limitTokens: 10_000, pausedByLimit: true, pausedReason: '达到工作额度，等您决定' },
    usage: { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, billedTokens: 0 },
    pendingQuestions: [],
    events: [],
    createdAt: 1,
    updatedAt: 1,
    archived: false,
    revision: 1,
  };
  const wait = {
    kind: 'subagent',
    label: '等待子任务返回',
    detail: '「收尾」仍在执行',
    startedAt: Date.now() - 5000,
    updatedAt: Date.now() - 1000,
    current: 1,
  };
  const withWait = deriveLivePlanStatus(plan, undefined, Date.now(), wait);
  assert.equal(withWait.phase, 'paused');
  assert.equal(withWait.statusLabel, '已暂停');
  assert.equal(withWait.wait?.label, '等待子任务返回');
  assert.match(withWait.latestReason, /等待子任务返回.*「收尾」仍在执行/);

  const withoutWait = deriveLivePlanStatus(plan, undefined, Date.now());
  assert.equal(withoutWait.wait, undefined);
  assert.match(withoutWait.latestReason, /达到工作额度/);
});

test('控制工具：加额度默认自动续跑，也允许明确只改额度', async () => {
  const captured = [];
  const stubService = {
    async control(params) {
      captured.push(params);
      return { ok: true, plan: { state: 'running' } };
    },
  };
  const tools = createWorkplanToolsV12(stubService);
  const control = tools.find((t) => t.name === 'dsh_workplan_control');
  assert.equal(control.parameters.properties.autoResume.type, 'boolean');
  const exec = { agent: { id: 'root-control', session: { id: 's-control', header: {} } } };

  await control.execute({ planId: 'p1', action: 'budget', value: 2_000_000 }, exec);
  assert.equal(captured[0].autoResume, true, '用户点加额度后不应再停一次等第二次点继续');

  await control.execute(
    { planId: 'p1', action: 'budget', value: 2_000_000, autoResume: false },
    exec,
  );
  assert.equal(captured[1].autoResume, undefined, '明确只要改额度时应尊重调用方选择');
});

test('规划工具：已有未归档计划时沿用现有计划，不再为了同一个会话重复新建', async () => {
  let created = 0;
  const plan = {
    id: 'wp12-reuse-plan',
    title: '已有计划',
    state: 'paused_budget',
    decompositionRationale: '已有拆解',
    availableCapabilities: ['read', 'write'],
    charter: {
      fingerprint: 'fp',
      deliverable: { kind: 'text', audience: '读者', openWith: '按原文' },
      completionRule: '全部落地',
    },
    ledger: {
      originalTask: '已有复杂任务',
      entries: [],
      fusedBrief: '',
      mandatoryClauses: [],
      answeredTopics: [],
      revision: 1,
      updatedAt: 1,
    },
    foundation: { clarificationLog: [], subtaskEfforts: [], artifacts: [], switches: {}, effortMode: 'adaptive' },
    units: [],
    factors: [],
  };
  const stubService = {
    latestPlanForSession: () => plan,
    async createOrRefreshPlan() {
      created += 1;
      throw new Error('有未归档计划时不应再新建第二份');
    },
  };
  const tools = createWorkplanToolsV12(stubService);
  const planTool = tools.find((t) => t.name === 'dsh_workplan_plan');
  assert.ok(planTool);
  const result = await planTool.execute(
    { task: '再来一份新计划' },
    { agent: { id: 'root-reuse', session: { id: 's-reuse', header: {} } } },
  );
  assert.equal(result.ok, true);
  assert.equal(result.reused, true);
  assert.equal(result.planId, 'wp12-reuse-plan');
  assert.equal(created, 0, '工具入口不能和自动入口各建一份孤儿计划');
  assert.match(result.note, /沿用现有计划/);
});

test('子任务轨迹标签：实际档位必须可见；没下发时直说档位未下发', async () => {
  const make = async (wireEffort) => {
    const runner = new ChildRunner();
    const binding = runner.reserveBinding({
      planId: 'wp12-label',
      unitSpec: {
        id: 'U7', title: '标签测试', role: 'analyze', objective: '测试', dependsOn: [], capabilities: ['read'],
        computeToCode: false, deliverable: false, factorIds: [], clauseIds: [], outputs: ['x.md'], checks: [],
      },
      model: { provider: 'muse', model: 'test-model', isSidekick: false },
      ...(wireEffort !== undefined ? { wireEffort } : {}),
    });
    let label = '';
    const ctx = {
      subagents: {
        async startActivation(spec) {
          label = spec.label;
          return { childId: spec.childId, result: Promise.resolve({ stopReason: 'completed' }), dispose: async () => {} };
        },
      },
      tools: { register: () => () => {} },
      systemPrompt: { section: () => () => {}, context: () => () => {} },
    };
    await runner.runUnit({
      ctx,
      parent: { id: 'root-label', session: { id: 'root-label', header: {} } },
      binding,
      prompt: '测试',
    });
    return label;
  };
  assert.match(await make(undefined), /档位未下发/, '没下发时必须写明，不能让人误以为用了某个档');
  assert.match(await make('high'), /实际档：精深思考档/, '下发了实际档位就要在轨迹标签里看得到');
});
