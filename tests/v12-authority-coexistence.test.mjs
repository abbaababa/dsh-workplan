// 回归：DSH 的 /plan、/goal 与 dsh-workplan 的权威边界。
// 全部用假宿主和本地临时目录，不发真实模型请求。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  authorityContextOf,
  planProtectionSuspended,
  resolveDshAuthority,
} from '../lib/core/authority.js';
import { WorkplanError } from '../lib/core/errors.js';
import { createLedger } from '../lib/cognitive/clarification.js';
import { buildDefaultUniversalFactors } from '../lib/cognitive/factor-discovery.js';
import { compilePlanDraft } from '../lib/cognitive/planner.js';
import { executePlanLoop } from '../lib/runtime/scheduler.js';
import { defaultSettings, WorkplanStoreV12 } from '../lib/runtime/store.js';
import { goalObjectiveFingerprint } from '../lib/service/authority.js';
import { WorkplanServiceV12 } from '../lib/service/service.js';
import { createWorkplanToolsV12 } from '../lib/service/tools.js';

function rootAgent(sessionId, cwd) {
  return {
    id: `root-${sessionId}`,
    session: { id: sessionId, cwd, header: {} },
    model: { current: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) },
  };
}

function makeCtx(options = {}) {
  let planMode = options.planMode;
  let goal = options.goal;
  let scopedPlanMode = options.scopedPlanMode;
  let scopedGoal = options.scopedGoal;
  const agents = new Map();
  const ctx = {
    tools: {
      register: () => () => {},
      listNames: () => ['read', 'write', 'edit', 'bash', 'present'],
      getAll: () => [],
    },
    systemPrompt: { section: () => () => {}, context: () => () => {} },
    effect: (fn) => fn?.(),
    inject: (_deps, fn) => fn?.(ctx),
    on: () => () => {},
    logger: { warn: () => {}, info: () => {} },
    get(key) {
      if (key === 'agents') return { get: (id) => agents.get(id) };
      if (key === 'planMode') {
        return planMode
          ? { get: () => ({ active: planMode.active, ...(planMode.pending !== undefined ? { pending: planMode.pending } : {}) }) }
          : undefined;
      }
      if (key === 'goals') {
        return options.goalService === false ? undefined : { get: () => (goal ? { ...goal } : undefined) };
      }
      if (key === 'agentPresets' && (scopedPlanMode !== undefined || scopedGoal !== undefined)) {
        return {
          serviceFor(_agent, name) {
            if (name === 'planMode' && scopedPlanMode) {
              return {
                get: () => ({
                  active: scopedPlanMode.active,
                  ...(scopedPlanMode.pending !== undefined ? { pending: scopedPlanMode.pending } : {}),
                }),
              };
            }
            if (name === 'goals' && scopedGoal) {
              return { get: () => ({ ...scopedGoal }) };
            }
            return undefined;
          },
        };
      }
      if (key === 'userQuestions') return options.userQuestions;
      return undefined;
    },
    _agents: agents,
    _setPlanMode(next) {
      planMode = next;
    },
    _setGoal(next) {
      goal = next;
    },
    _setScopedPlanMode(next) {
      scopedPlanMode = next;
    },
  };
  return ctx;
}

function makePlan(dir, sessionId, planId, state = 'ready') {
  const ledger = createLedger('测试任务：分析并写一份报告');
  const factors = buildDefaultUniversalFactors(ledger, ['read', 'write']).factors;
  const fids = factors.map((f) => f.id);
  const clauseIds = ledger.mandatoryClauses.map((c) => c.id);
  const base = compilePlanDraft({
    planId,
    sessionId,
    cwd: dir,
    ledger,
    factors,
    availableCapabilities: ['read', 'write'],
    settings: defaultSettings(),
    parsedUnits: [
      {
        id: 'U1',
        title: '交付报告',
        role: 'synthesize',
        dependsOn: [],
        capabilities: ['read', 'write'],
        outputs: ['report.md'],
        factorIds: fids,
        clauseIds,
        effort: 'high',
        deliverable: true,
      },
    ],
  });
  return { ...base, state };
}

function withDir(fn) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wp12-authority-'));
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

test('纯规则：计划模式的 pending 优先于已记录状态，批准退出只释放文件封条不放开自动规划', () => {
  const approved = resolveDshAuthority({
    planMode: {
      installed: true,
      known: true,
      loggedActive: true,
      pending: false,
      effectiveActive: false,
    },
    goal: { installed: false },
  });
  assert.equal(approved.planModeActive, false, '批准后的那一步应当允许 DSH 开始执行正式计划');
  assert.equal(approved.planModeHandoff, true, '批准退出仍要提示旧插件计划需人工确认');
  assert.equal(approved.planModeEngaged, true, '旧计划的成品封条要先释放，避免挡住正式计划');

  const entering = resolveDshAuthority({
    planMode: {
      installed: true,
      known: true,
      loggedActive: false,
      pending: true,
      effectiveActive: true,
    },
    goal: { installed: false },
  });
  assert.equal(entering.planModeActive, true, '刚进入、尚待下一步提交的计划模式也必须立即让路');
  assert.equal(entering.autoPlanAllowed, false);
  assert.equal(entering.executeAllowed, false);

  const unknown = resolveDshAuthority({
    planMode: { installed: true, known: false },
    goal: { installed: false },
  });
  assert.equal(unknown.planModeActive, true, '读不到计划模式时只能安全让路，不能猜成正常模式');

  const unknownGoal = resolveDshAuthority({
    planMode: { installed: true, known: true, loggedActive: false, effectiveActive: false },
    goal: { installed: true, known: false },
  });
  assert.equal(unknownGoal.executeAllowed, false, '读不到目标状态时也不能当作“没有目标”继续执行');
  assert.equal(unknownGoal.goalStateUnknown, true);

  const both = resolveDshAuthority({
    planMode: { installed: true, known: true, loggedActive: true, effectiveActive: true },
    goal: {
      installed: true,
      known: true,
      current: { id: 'g1', objectiveFingerprint: 'x', phase: 'active', roundsStarted: 2, maxGoalRounds: 5 },
    },
  });
  assert.equal(both.mode, 'plan+goal');
  assert.equal(both.goalLifecycleExternal, true);

  const plan = { state: 'done', collaboration: undefined };
  assert.equal(planProtectionSuspended(plan, authorityContextOf(both)), true);
  assert.equal(planProtectionSuspended(plan, authorityContextOf(entering)), true);
  assert.equal(
    planProtectionSuspended({ state: 'done' }, authorityContextOf(resolveDshAuthority({
      planMode: { installed: false },
      goal: { installed: false },
    }))),
    false,
    '正常模式下现有成品保护不能放宽',
  );
});

test('计划模式：不自动建计划、插件工具不让跑、旧计划冻结并释放文件封条；人工确认后才恢复', withDir(async (dir) => {
  const sessionId = 's-plan';
  const agent = rootAgent(sessionId, dir);
  const ctx = makeCtx({ planMode: { active: true } });
  ctx._agents.set(sessionId, agent);
  const service = new WorkplanServiceV12(ctx, { storeDir: join(dir, 'store') });
  const plan = makePlan(dir, sessionId, 'wp12-plan-mode');
  service.store.savePlan(plan);
  const before = service.store.loadPlan(plan.id);
  const protectedPath = before.units[0].spec.outputs[0];

  // 先观察一次：真实 DSH 会先注入计划模式通知，插件要在这时把旧计划冻结。
  await service.onPreStep(
    { agent, messages: [] },
    async () => ({ action: 'continue' }),
  );
  const held = service.store.loadPlan(plan.id);
  assert.equal(held.collaboration?.hold?.kind, 'plan-mode');
  assert.equal(held.collaboration?.protectionReleased, true);
  assert.notEqual(held.state, 'cancelled', '让路不是取消，旧进度不能丢');

  const planTools = createWorkplanToolsV12(service);
  const planTool = planTools.find((tool) => tool.name === 'dsh_workplan_plan');
  const planRes = await planTool.execute({ task: '再建一份计划' }, { agent });
  assert.equal(planRes.ok, false);
  assert.match(planRes.error, /计划模式/);
  const runTool = planTools.find((tool) => tool.name === 'dsh_workplan_run');
  const runRes = await runTool.execute({}, { agent });
  assert.equal(runRes.ok, false);
  assert.match(runRes.error, /计划模式/);

  assert.ok(
    service.guardToolCall({ name: 'dsh_workplan_run', agent, args: {} }),
    '计划模式下模型不能自行启动工作计划',
  );
  assert.ok(
    service.guardToolCall({ name: 'dsh_workplan_plan', agent, args: { task: 'x' } }),
    '计划模式下模型不能另建工作计划',
  );
  assert.equal(
    service.guardToolCall({ name: 'write', agent, args: { path: protectedPath } }),
    undefined,
    '旧计划的文件封条必须先让给 DSH 的正式计划，否则批准后会被卡住',
  );

  const runTip = await service.control({
    sessionId, planId: plan.id, agent, action: 'run', via: 'web_ui',
  });
  assert.equal(runTip.ok, false);
  assert.match(runTip.note, /计划模式/);
  assert.equal(service.store.loadPlan(plan.id).state, before.state, '被计划模式拒绝时不能偷偷改计划状态');

  // DSH 离开计划模式；旧计划仍然冻结，必须由人重新确认。
  ctx._setPlanMode({ active: false });
  const rootRefusal = await service.authorizeExecution(agent, plan.id, 'root_tool');
  assert.match(rootRefusal, /确认/);
  assert.equal(service.store.loadPlan(plan.id).collaboration?.hold?.kind, 'plan-mode');

  const webAllowed = await service.authorizeExecution(agent, plan.id, 'web_ui');
  assert.equal(webAllowed, undefined, '用户自己点界面继续，算明确确认');
  assert.equal(service.store.loadPlan(plan.id).collaboration?.hold, undefined);
  assert.ok(
    service.guardToolCall({ name: 'write', agent, args: { path: protectedPath } }),
    '人身确认后旧封条要恢复，不能永久失去交付门保护',
  );
}));

test('目标模式：目标轮次不自动建计划，改目标冻结旧计划，确认后重新绑定，暂停目标不能绕过', withDir(async (dir) => {
  const sessionId = 's-goal';
  const agent = rootAgent(sessionId, dir);
  const goal = {
    id: 'goal-1',
    objective: '完成研究报告',
    phase: 'active',
    roundsStarted: 1,
    maxGoalRounds: 5,
  };
  const ctx = makeCtx({ planMode: { active: false }, goal });
  ctx._agents.set(sessionId, agent);
  const service = new WorkplanServiceV12(ctx, { storeDir: join(dir, 'store') });

  // 目标驱动的机器轮次即使很长，也不是新用户任务；不能每轮造一份孤儿计划。
  await service.onPreStep(
    {
      agent,
      messages: [{
        role: 'user',
        content: '<goal_round>请继续推进这个复杂目标</goal_round>',
        source: { kind: 'goal' },
      }],
    },
    async () => ({ action: 'continue' }),
  );
  assert.equal(service.store.listPlans().length, 0, '目标轮次不得触发插件自动规划');

  const plan = makePlan(dir, sessionId, 'wp12-goal-plan');
  const bound = {
    ...plan,
    collaboration: {
      goal: { id: goal.id, objectiveFingerprint: goalObjectiveFingerprint(goal.objective), linkedAt: 1 },
    },
  };
  service.store.savePlan(bound);

  // 目标在计划执行中被 /goal edit 改了：旧计划必须冻结，不能带旧方向自动续跑。
  ctx._setGoal({ ...goal, objective: '改做全新方向', roundsStarted: 2 });
  await service.onPreStep({ agent, messages: [] }, async () => ({ action: 'continue' }));
  const held = service.store.loadPlan(plan.id);
  assert.equal(held.collaboration?.hold?.kind, 'goal-changed');
  assert.match(held.collaboration?.hold?.message ?? '', /目标/);

  const refused = await service.authorizeExecution(agent, plan.id, 'root_tool');
  assert.match(refused, /确认/);
  assert.equal(service.store.loadPlan(plan.id).collaboration?.hold?.kind, 'goal-changed');

  const replanRefused = await service.control({
    sessionId, planId: plan.id, agent, action: 'replan', via: 'root_tool',
  });
  assert.equal(replanRefused.ok, false, '重新规划也不能绕过目标变化后的人工确认');
  assert.equal(service.store.loadPlan(plan.id).id, plan.id, '被拒绝的重规划不能丢掉旧计划');

  const allowed = await service.authorizeExecution(agent, plan.id, 'web_ui');
  assert.equal(allowed, undefined);
  const rebound = service.store.loadPlan(plan.id);
  assert.equal(rebound.collaboration?.hold, undefined);
  assert.equal(
    rebound.collaboration?.goal?.objectiveFingerprint,
    goalObjectiveFingerprint('改做全新方向'),
    '确认继续时要把绑定更新到最新目标指纹，不能继续拿旧目标授权',
  );

  // 目标暂停时，即使直接调用执行入口也必须被挡住；不调用模型、不乱花钱。
  ctx._setGoal({ ...goal, objective: '改做全新方向', phase: 'paused', roundsStarted: 2 });
  await assert.rejects(
    () => service.runPlan({ agent, planId: plan.id }),
    (error) => error instanceof WorkplanError && error.code === 'MODE_DEFERRED',
  );
}));

test('目标仍推进时，已完成计划不锁死文件；半成品展示门仍然保留', withDir(async (dir) => {
  const sessionId = 's-goal-done';
  const agent = rootAgent(sessionId, dir);
  const goal = {
    id: 'goal-done', objective: '目标还在继续', phase: 'active', roundsStarted: 3, maxGoalRounds: 5,
  };
  const ctx = makeCtx({ planMode: { active: false }, goal });
  const service = new WorkplanServiceV12(ctx, { storeDir: join(dir, 'store') });
  const plan = makePlan(dir, sessionId, 'wp12-goal-done');
  service.store.savePlan({
    ...plan,
    state: 'done',
    collaboration: {
      goal: { id: goal.id, objectiveFingerprint: goalObjectiveFingerprint(goal.objective), linkedAt: 1 },
    },
  });
  const protectedPath = plan.units[0].spec.outputs[0];

  assert.equal(
    service.guardToolCall({ name: 'write', agent, args: { path: protectedPath } }),
    undefined,
    '目标下一轮需要继续改同一批文件时，旧完成计划不能当永久封条',
  );
  assert.ok(
    service.guardToolCall({ name: 'present', agent, args: { files: [{ path: protectedPath }] } }),
    '释放文件封条不等于放宽未核验成品的展示门',
  );
}));

test('计划模式里 /plan 附带的普通用户任务文字也不能触发插件自动规划', withDir(async (dir) => {
  const sessionId = 's-plan-task';
  const agent = rootAgent(sessionId, dir);
  const ctx = makeCtx({ planMode: { active: true } });
  const service = new WorkplanServiceV12(ctx, { storeDir: join(dir, 'store') });
  await service.onPreStep(
    {
      agent,
      messages: [{
        role: 'user',
        content: '请深入研究这个问题，并写一份完整的架构设计与实施方案报告',
        source: { kind: 'user' },
      }],
    },
    async () => ({ action: 'continue' }),
  );
  assert.equal(service.store.listPlans().length, 0, '/plan 的任务文字不能被插件当成自己的新任务');
}));

test('作用域隔离：计划模式只在当前 Agent 预设里时，插件也必须看见并让路', withDir(async (dir) => {
  const sessionId = 's-scoped-plan';
  const agent = rootAgent(sessionId, dir);
  // 模拟真实结构：根作用域有一个未生效实例，真正生效的是当前 Agent 预设里的隔离实例。
  const ctx = makeCtx({
    planMode: { active: false },
    scopedPlanMode: { active: true },
  });
  ctx._agents.set(sessionId, agent);
  const service = new WorkplanServiceV12(ctx, { storeDir: join(dir, 'store') });

  await service.onPreStep(
    {
      agent,
      messages: [{
        role: 'user',
        content: '请深入分析这个问题，并写一份完整的实施方案报告',
        source: { kind: 'user' },
      }],
    },
    async () => ({ action: 'continue' }),
  );
  assert.equal(service.store.listPlans().length, 0, '预设内计划模式生效时不能自动建计划');

  const guard = service.guardToolCall({
    name: 'dsh_workplan_control',
    agent,
    args: { planId: '不存在', action: 'run' },
  });
  assert.ok(guard && typeof guard === 'object', '计划模式守卫必须拦住控制入口');
  assert.match(guard.reason, /计划模式/);

  const controlRes = await service.control({
    sessionId, planId: 'missing-plan', agent, action: 'run', via: 'web_ui',
  });
  assert.equal(controlRes.ok, false);
  assert.match(controlRes.note, /计划模式/, '服务入口也要先看模式，不能因为查不到计划就当作正常模式');

  assert.match(
    service.notice(sessionId),
    /计划模式.*让路|已自动让路/,
    '提示词必须反映当前 Agent 预设里的生效计划模式',
  );
}));

test('取消与让路：DSH 取消信号使运行保存为可继续暂停；外部接管在步骤边界暂停而不是判成完成', withDir(async (dir) => {
  const plan = makePlan(dir, 's-cancel', 'wp12-cancel');
  const store = new WorkplanStoreV12(join(dir, 'store'));
  store.savePlan(plan);
  let latest = plan;
  const controller = new AbortController();
  let startedResolve;
  const started = new Promise((resolve) => { startedResolve = resolve; });
  const runner = {
    reserveBinding(input) {
      return {
        childId: 'child-cancel',
        planId: input.planId,
        unitId: input.unitSpec.id,
        unitSpec: input.unitSpec,
        cwd: input.cwd,
        model: input.model,
        planFactors: input.planFactors,
        inTurnRejectCount: 0,
        postPassZeroGainScore: 0,
        seenPostPassInspections: new Set(),
        countedAssistantSeqs: new Set(),
        cumulativeUsage: { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        reportedUsage: { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    },
    measureIncrementalUsage: () => null,
    async disposeBinding() {},
    async runUnit({ signal }) {
      startedResolve();
      await new Promise((_resolve, reject) => {
        if (signal?.aborted) return reject(new Error('aborted'));
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    },
  };
  const ctx = {
    tools: { register: () => () => {}, getAll: () => [] },
    systemPrompt: { section: () => () => {}, context: () => () => {} },
    effect: (fn) => fn?.(),
    inject: () => {},
    on: () => () => {},
  };
  const running = executePlanLoop({
    ctx,
    parent: rootAgent('s-cancel', dir),
    initialPlan: plan,
    store,
    childRunner: runner,
    getSettings: () => store.loadSettings(),
    getPlanLatest: () => store.loadPlan(plan.id) ?? latest,
    setPlanLatest: (next) => { latest = next; },
    primaryModel: { provider: 'deepseek', model: 'deepseek-chat' },
    signal: controller.signal,
    pacerOptions: { baseBackoffMs: 1, maxBackoffMs: 2 },
  });
  await started;
  controller.abort();
  const stopped = await running;
  assert.equal(stopped.state, 'paused_user', '外部取消应保存为可继续的暂停，不能误判 blocked 或 done');
  assert.match(stopped.events.at(-1)?.text ?? '', /DSH 取消|取消/);
  assert.equal(stopped.units[0].state === 'blocked', false, '取消不能把正在跑的步骤判成执行失败');

  // 第二个计划用外部接管钩子：未派发新步骤前就停。
  const plan2 = makePlan(dir, 's-hold', 'wp12-hold');
  store.savePlan(plan2);
  let latest2 = plan2;
  const held = await executePlanLoop({
    ctx,
    parent: rootAgent('s-hold', dir),
    initialPlan: plan2,
    store,
    childRunner: runner,
    getSettings: () => store.loadSettings(),
    getPlanLatest: () => store.loadPlan(plan2.id) ?? latest2,
    setPlanLatest: (next) => { latest2 = next; },
    primaryModel: { provider: 'deepseek', model: 'deepseek-chat' },
    hooks: { getExternalHold: () => 'DSH 计划模式接管' },
    pacerOptions: { baseBackoffMs: 1, maxBackoffMs: 2 },
  });
  assert.equal(held.state, 'paused_user');
  assert.match(held.events.at(-1)?.text ?? '', /DSH/);
}));

test('运行工具把本轮取消信号传给工作计划，且没有计划模式的旧宿主仍照常工作', withDir(async (dir) => {
  const sessionId = 's-signal';
  const agent = rootAgent(sessionId, dir);
  const ctx = makeCtx({ planMode: { active: false } });
  const service = new WorkplanServiceV12(ctx, { storeDir: join(dir, 'store') });
  const plan = makePlan(dir, sessionId, 'wp12-signal');
  service.store.savePlan(plan);
  let captured;
  service.runPlan = async (params) => {
    captured = params;
    return plan;
  };
  const tools = createWorkplanToolsV12(service);
  const runTool = tools.find((tool) => tool.name === 'dsh_workplan_run');
  const signal = new AbortController().signal;
  await runTool.execute({}, { agent, signal });
  assert.equal(captured?.signal, signal, 'dsh_workplan_run 必须把 DSH 的取消信号送进调度器');
}));
