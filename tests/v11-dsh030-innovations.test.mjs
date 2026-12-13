// 11.2.0 DSH 0.3.0-rc.1 原生深度创新专项验收测试：
//   1) 零尾轮闭环：exec.concludeTurn() + tools.guard()；
//   2) 动态最小能力白名单（allowlist + ToolGuidance 隐藏）+ 安全能力申领（防只读越权）；
//   3) 四象限自适应诊断返修路由器（拥堵/热续跑/记忆拥挤/思维定势/max-tokens/能力申领）；
//   4) 原生热续跑（continueChild + selectModel + sendMessage）；
//   5) 连续流式事件驱动 Work-Stealing DAG 池（消除波次木桶效应）；
//   6) DSH 0.3.0-rc.1 原生契约（host:'independent' / isConcurrencySafe / maxDepth:0 / tokenMeter）。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  computeChildAllowlist,
  createSubagentExecutor10,
  readChildPressure,
  restrictChildTools,
} from '../lib/engine/executor.js';
import { gapFingerprint, routeRepair } from '../lib/engine/repair-router.js';
import { runPlan10 } from '../lib/engine/scheduler.js';
import { Ledger10 } from '../lib/engine/ledger.js';
import { createPlan10 } from '../lib/engine/plan.js';
import { WorkplanService10 } from '../lib/engine/service.js';
import { createWorkplanTools10 } from '../lib/engine/tools.js';

function makeNode(overrides = {}) {
  return {
    id: 'P1',
    kind: 'package',
    parentId: null,
    title: '撰写说明文档',
    goal: '把接口文档写入 out/doc.md',
    inputs: [],
    deliverable: 'out/doc.md',
    acceptance: [{ id: 'A1', text: 'out/doc.md 存在', check: { kind: 'file', path: 'out/doc.md', minBytes: 1 } }],
    quality: [],
    dependsOn: [],
    readOnly: false,
    workload: 'small',
    taskKind: 'doc',
    steps: ['整理要点', '落盘文档'],
    effort: 'low',
    effortReason: '文档任务',
    effortSource: 'model',
    budget: { maxTokens: 20000, reserveTokens: 2000, reserved: 0, used: 0, estimated: 0, requests: 0, cacheRead: 0, cacheWrite: 0 },
    state: 'ready',
    attempts: 0,
    repairs: 0,
    startedAt: null,
    finishedAt: null,
    report: null,
    verify: null,
    failure: null,
    nonce: 'nonce-test-123',
    ...overrides,
  };
}

test('DSH 0.3.0-rc.1 创新 1：dsh_workplan_report 核验通过立即 concludeTurn() + 挂单调 guard', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp-conclude-'));
  try {
    writeFileSync(join(dir, 'ok.txt'), 'verified content', 'utf8');
    const ctx = {
      get: () => undefined,
      effect: () => () => {},
      inject: () => {},
      on: () => () => {},
      systemPrompt: { section: () => () => {}, context: () => () => {} },
      tools: { register: () => () => {} },
      llm: { stream: async function* () {} },
    };
    const service = new WorkplanService10(ctx, { storeDir: join(dir, 'store') }, join(dir, 'store'));
    const tools = createWorkplanTools10(service);

    // 验证所有工具声明 host: 'independent'，只读工具声明 isConcurrencySafe
    for (const tool of tools) {
      assert.equal(tool.host, 'independent', `${tool.name} 必须声明 host: 'independent'`);
    }
    const statusTool = tools.find((t) => t.name === 'dsh_workplan_status');
    const learnTool = tools.find((t) => t.name === 'dsh_workplan_learn');
    assert.equal(statusTool.isConcurrencySafe({}), true);
    assert.equal(learnTool.isConcurrencySafe({}), true);

    const reportTool = tools.find((t) => t.name === 'dsh_workplan_report');
    const node = makeNode({
      deliverable: 'ok.txt',
      acceptance: [{ id: 'A1', text: 'ok.txt 存在', check: { kind: 'file', path: 'ok.txt', minBytes: 5 } }],
      nonce: 'nonce-ok',
    });
    const plan = {
      planId: 'wp-test',
      sessionId: 'parent-1',
      cwd: dir,
      notes: [],
    };
    service.activeChildren.set('child-1', {
      plan,
      node,
      verifyContext: { cwd: dir, requirements: [] },
      inlineRepairs: 0,
      maxInlineRepairs: 2,
      acceptedReport: null,
    });

    let concluded = false;
    let installedGuard = null;
    const childAgent = {
      id: 'child-1',
      session: { id: 'child-1', header: { parentSession: 'parent-1', origin: 'subagent' } },
      ctx: {
        tools: {
          register: () => () => {},
          guard: (fn) => {
            installedGuard = fn;
            return () => {};
          },
        },
      },
    };

    const res = await reportTool.execute(
      { action: 'done', nonce: 'nonce-ok', summary: '已完成', artifacts: [{ path: 'ok.txt', bytes: 16 }] },
      {
        agent: childAgent,
        concludeTurn: () => {
          concluded = true;
        },
      },
    );

    assert.equal(res.ok, true);
    assert.equal(res.accepted, true);
    assert.equal(concluded, true, '核验通过必须立即调用 exec.concludeTurn() 省掉尾轮');
    assert.equal(typeof installedGuard, 'function', '核验通过必须安装单调 guard');
    assert.match(installedGuard({ name: 'bash' }), /已验收结项/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DSH 0.3.0-rc.1 创新 2：动态最小能力白名单（含跳过 run_code、只读隔离与 escalate 安全申领）', () => {
  const hostUniverse = [
    'read',
    'write',
    'edit',
    'bash',
    'web_search',
    'web_fetch',
    'dsh_workplan_report',
    'dsh_workplan_plan',
    'agent_team_create',
    'ralph',
    'send_message',
    'run_code',
  ];

  // 1) 纯文档写作节点：只放行 read/write/edit/dsh_workplan_report，不给 bash/web/agent_team/run_code
  const docNode = makeNode({ taskKind: 'doc', readOnly: false });
  const docAllow = computeChildAllowlist(docNode, hostUniverse);
  assert.deepEqual(docAllow, ['dsh_workplan_report', 'edit', 'read', 'write']);

  // 2) 只读联网调研节点：放行 read/web_search/web_fetch/dsh_workplan_report，物理剥离 write/edit/bash
  const researchNode = makeNode({
    taskKind: 'analysis',
    readOnly: true,
    title: '联网检索最新财报',
    goal: '搜索官网最新公告并整理摘要',
    deliverable: '调研摘要',
  });
  const researchAllow = computeChildAllowlist(researchNode, hostUniverse);
  assert.deepEqual(researchAllow, ['dsh_workplan_report', 'read', 'web_fetch', 'web_search']);

  // 3) restrictChildTools 优先调用 tools.restrict({ allow })
  let capturedPolicy = null;
  const mockAgent = {
    id: 'child-allow',
    ctx: {
      tools: {
        getAll: () => hostUniverse.map((name) => ({ name })),
        restrict: (policy) => {
          capturedPolicy = policy;
          return () => {};
        },
      },
    },
  };
  assert.equal(restrictChildTools(mockAgent, docNode), true);
  assert.deepEqual(capturedPolicy, { allow: ['dsh_workplan_report', 'edit', 'read', 'write'] });
});

test('DSH 0.3.0-rc.1 创新 3：四象限自适应诊断返修路由器覆盖全部 6 条路由路径', () => {
  const node = makeNode({ readOnly: true });

  // 象限 0：429 限流 → congestion_backoff，不升档
  const r0 = routeRepair({
    node,
    failureKind: 'rate_limit',
    gaps: ['429 too many requests'],
    previousGapFingerprints: [],
    canContinue: true,
    currentEffort: 'low',
    qualityAttempt: 1,
    maxAttempts: 3,
  });
  assert.equal(r0.route, 'congestion_backoff');
  assert.equal(r0.nextEffort, 'low');

  // 能力申领：只读节点申请 web+write → 仅批准 web，拒绝 write，且不升档
  const rCap = routeRepair({
    node,
    failureKind: 'quality_gap',
    gaps: ['需要联网'],
    previousGapFingerprints: [],
    canContinue: false,
    currentEffort: 'low',
    qualityAttempt: 1,
    maxAttempts: 3,
    capabilityRequest: ['web', 'write'],
  });
  assert.equal(rCap.route, 'capability_grant');
  assert.deepEqual(rCap.grantedCapabilities, ['web']);
  assert.equal(rCap.nextEffort, 'low');

  // 象限 1：局部缺口 + 记忆占用率 28% (<55%) + 可延续 → inline_hot
  const r1 = routeRepair({
    node,
    failureKind: 'quality_gap',
    gaps: ['缺少关键字段 summary'],
    previousGapFingerprints: [],
    pressure: { pressureTokens: 28_000, contextWindow: 100_000, ratio: 0.28 },
    canContinue: true,
    currentEffort: 'low',
    qualityAttempt: 1,
    maxAttempts: 3,
  });
  assert.equal(r1.route, 'inline_hot');
  assert.equal(r1.nextEffort, 'medium');
  assert.ok(r1.hotPrompt?.includes('原地补改'));

  // 象限 2a：记忆占用率 68% (≥55%) → clean_slate_distilled（蒸馏避坑备忘录重启）
  const r2a = routeRepair({
    node,
    failureKind: 'quality_gap',
    gaps: ['缺少关键字段 summary'],
    previousGapFingerprints: [],
    pressure: { pressureTokens: 68_000, contextWindow: 100_000, ratio: 0.68 },
    canContinue: true,
    currentEffort: 'low',
    qualityAttempt: 1,
    maxAttempts: 3,
  });
  assert.equal(r2a.route, 'clean_slate_distilled');
  assert.ok(r2a.distilledMemo?.includes('前人踩坑'));

  // 象限 2b：同一缺口指纹重复出现（思维定势）→ 即使记忆占用率低也强制 clean_slate_distilled
  const fp = gapFingerprint(['缺少关键字段 summary']);
  const r2b = routeRepair({
    node,
    failureKind: 'quality_gap',
    gaps: ['缺少关键字段 summary'],
    previousGapFingerprints: [fp],
    pressure: { pressureTokens: 15_000, contextWindow: 100_000, ratio: 0.15 },
    canContinue: true,
    currentEffort: 'medium',
    qualityAttempt: 2,
    maxAttempts: 3,
  });
  assert.equal(r2b.route, 'clean_slate_distilled');
  assert.match(r2b.reason, /思维定势/);

  // 象限 3：max-tokens 截断 → escalate_budget
  const r3 = routeRepair({
    node,
    failureKind: 'quality_gap',
    stopReason: 'max-tokens',
    gaps: ['输出截断'],
    previousGapFingerprints: [],
    canContinue: true,
    currentEffort: 'medium',
    qualityAttempt: 1,
    maxAttempts: 3,
  });
  assert.equal(r3.route, 'escalate_budget');
  assert.equal(r3.nextEffort, 'high');
});

test('DSH 0.3.0-rc.1 创新 4：连续流式 Work-Stealing 调度消除木桶效应 + 热续跑端到端闭环', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp-stream-'));
  try {
    const plan = createPlan10({
      sessionId: 's-stream',
      cwd: dir,
      task: '并行执行 A/B，C 依赖 A',
      intent: '验证 Work-Stealing 连续流式调度',
      requirements: [
        { id: 'R1', text: '完成 A', source: 'user' },
        { id: 'R2', text: '完成 B', source: 'user' },
        { id: 'R3', text: '完成 C', source: 'user' },
      ],
      packages: [
        {
          title: '任务A',
          goal: '快任务 A',
          inputs: [],
          deliverable: 'a.txt',
          acceptance: [{ id: 'A1', text: '完成 A' }],
          quality: [],
          readOnly: false,
          workload: 'small',
          taskKind: 'doc',
          difficulty: 1,
          effort: 'low',
          effortReason: '快任务',
          covers: ['R1'],
          steps: [],
          dependsOn: [],
          mergeCovers: [],
          lanes: [],
          dependsOnLanes: [],
        },
        {
          title: '任务B',
          goal: '慢任务 B',
          inputs: [],
          deliverable: 'b.txt',
          acceptance: [{ id: 'A1', text: '完成 B' }],
          quality: [],
          readOnly: false,
          workload: 'small',
          taskKind: 'doc',
          difficulty: 1,
          effort: 'low',
          effortReason: '慢任务',
          covers: ['R2'],
          steps: [],
          dependsOn: [],
          mergeCovers: [],
          lanes: [],
          dependsOnLanes: [],
        },
        {
          title: '任务C',
          goal: '依赖 A 的快任务 C',
          inputs: ['a.txt'],
          deliverable: 'c.txt',
          acceptance: [{ id: 'A1', text: '完成 C' }],
          quality: [],
          readOnly: false,
          workload: 'small',
          taskKind: 'doc',
          difficulty: 1,
          effort: 'low',
          effortReason: '下游快任务',
          covers: ['R3'],
          steps: [],
          dependsOn: [0],
          mergeCovers: [],
          lanes: [],
          dependsOnLanes: [],
        },
      ],
      triage: { kind: 'complex', confidence: 0.9, reason: 'test', source: 'rule' },
    });
    plan.state = 'ready';

    const timeline = [];
    let hotContinueCalled = false;

    const executor = {
      async run(node) {
        timeline.push(`start:${node.id}`);
        if (node.id === 'P1') {
          await new Promise((r) => setTimeout(r, 15));
          timeline.push(`end:${node.id}`);
          return {
            childId: 'child-p1',
            canContinue: true,
            pressure: { pressureTokens: 10_000, contextWindow: 100_000, ratio: 0.1 },
            report: {
              status: 'partial',
              summary: '缺一条',
              checks: [],
              artifacts: [],
              commands: [],
              openQuestions: [],
              question: null,
              options: [],
            },
            usage: { requests: 1, inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, estimatedTokens: 0 },
          };
        }
        if (node.id === 'P2') {
          await new Promise((r) => setTimeout(r, 140));
          timeline.push(`end:${node.id}`);
          return {
            report: { status: 'done', summary: 'B完成', checks: [{ id: 'A1', criterion: '完成 B', result: 'pass', evidence: 'ok' }], artifacts: [], commands: [], openQuestions: [], question: null, options: [] },
            usage: { requests: 1, inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, estimatedTokens: 0 },
          };
        }
        await new Promise((r) => setTimeout(r, 15));
        timeline.push(`end:${node.id}`);
        return {
          report: { status: 'done', summary: 'C完成', checks: [{ id: 'A1', criterion: '完成 C', result: 'pass', evidence: 'ok' }], artifacts: [], commands: [], openQuestions: [], question: null, options: [] },
          usage: { requests: 1, inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, estimatedTokens: 0 },
        };
      },
      async continueChild(childId, node, repairPrompt, nextEffort) {
        hotContinueCalled = true;
        assert.equal(childId, 'child-p1');
        assert.equal(node.id, 'P1');
        assert.equal(nextEffort, 'medium');
        assert.ok(repairPrompt.includes('原地补改'));
        return {
          childId,
          report: { status: 'done', summary: 'A热补改完成', checks: [{ id: 'A1', criterion: '完成 A', result: 'pass', evidence: 'ok' }], artifacts: [], commands: [], openQuestions: [], question: null, options: [] },
          usage: { requests: 1, inputTokens: 50, outputTokens: 30, cacheReadTokens: 80, cacheWriteTokens: 0, estimatedTokens: 0 },
        };
      },
    };

    const summary = await runPlan10(plan, {
      executor,
      verify: {
        verify: (_node, report) =>
          report.status === 'done'
            ? { passed: true, checks: report.checks, gaps: [], evidenceOk: true }
            : { passed: false, checks: [], gaps: ['缺少关键摘要'], evidenceOk: false },
      },
      merge: () => {
        throw new Error('no merge expected');
      },
      ledger: new Ledger10(plan),
      capacity: 2,
      maxAttempts: 2,
    });

    assert.equal(summary.state, 'done');
    assert.equal(hotContinueCalled, true, 'P1 应走原地热续跑而非重新派活');
    const cStart = timeline.indexOf('start:P3');
    const bEnd = timeline.indexOf('end:P2');
    assert.ok(cStart >= 0 && bEnd >= 0 && cStart < bEnd, `Work-Stealing 应让 P3 在慢任务 P2 结束前启动：${timeline.join(' -> ')}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DSH 0.3.0-rc.1 创新 5：startActivation 显式传 maxDepth:0 防套娃 + tokenMeter 压力读取', async () => {
  let capturedSpec = null;
  const mockSession = { id: 'child-depth', snapshotEvents: () => [] };
  const ctx = {
    get: (key) => {
      if (key === 'subagents') {
        return {
          startActivation: async (spec) => {
            capturedSpec = spec;
            return {
              childId: 'child-depth',
              result: Promise.resolve({
                stopReason: 'completed',
                output: [{ type: 'text', text: '{"status":"done","summary":"ok","nonce":"n-1","checks":[],"artifacts":[],"commands":[],"openQuestions":[],"question":null,"options":[]}' }],
              }),
              dispose: async () => {},
            };
          },
        };
      }
      if (key === 'tokenMeter') {
        return {
          contextPressure: () => ({ pressureTokens: 40_000, contextWindow: 128_000 }),
        };
      }
      if (key === 'sessions') {
        return { get: () => mockSession };
      }
      return undefined;
    },
    llm: { stream: async function* () {} },
  };

  const pressure = readChildPressure(ctx, mockSession);
  assert.equal(pressure.pressureTokens, 40_000);
  assert.equal(pressure.contextWindow, 128_000);
  assert.ok(Math.abs(pressure.ratio - 40_000 / 128_000) < 1e-6);

  const executor = createSubagentExecutor10({
    ctx,
    parent: { id: 'root-1', session: { id: 'root-1', header: {} } },
    cwd: tmpdir(),
    capabilities: {
      subagents: true,
      capacity: true,
      outputSchema: false,
      agentOptions: true,
      depthLimit: true,
      sendMessage: true,
      selectModel: true,
      tokenMeter: true,
      toolRestrict: true,
      toolGuard: true,
      userQuestions: false,
      sandbox: false,
      workspaceChanges: false,
      sessions: true,
      llm: true,
      webServer: false,
      systemPrompt: true,
      tools: true,
    },
  });

  const res = await executor.run(makeNode({ nonce: 'n-1' }), 'brief');
  assert.equal(capturedSpec.maxDepth, 0, '支持 depthLimit 时必须传 maxDepth: 0 从内核物理防套娃');
  assert.equal(res.pressure?.pressureTokens, 40_000);
});
