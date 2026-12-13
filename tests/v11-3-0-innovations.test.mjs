// 11.3.0 七大创新专项回归验收测试：
//   1) 睁眼实证审稿器（真读 HTML/JSON/CSV 硬盘成品摘录喂给裁判）
//   2) 通用跨格式 0-Token 装订机（CSV/TSV/Markdown 自动无损转码合并为合法 JSON）
//   3) 归并返修缺口真清除（修复 assembled.gaps 死锁与 JSON 语法校验）
//   4) 单调增量水位记账（continueChild 热续跑绝不重复计费）
//   5) 0-Token 本地归并永久免预算/请求拦截（99% 处绝不被误杀暂停）
//   6) 起飞前同步安检 + 记忆传承重拆（budget 下限校验 / resume 同步预检 / replan 不重复提问）
//   7) DSH 0.3.0-rc.1 生命周期自动对账（present + turn-stopping 自动结项 / disposed 释放 / 离线清理 & 统一进度）

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

import { apply, PLUGIN_VERSION } from '../lib/host.js';
import { judgeNode } from '../lib/engine/judge.js';
import { analyzeAssemble, planAssemble, writeAssembled } from '../lib/engine/assemble.js';
import { classifyFailure, createSubagentExecutor10 } from '../lib/engine/executor.js';
import { createPlan10, planProgress } from '../lib/engine/plan.js';
import { billed, CACHE_READ_WEIGHT, estimateNodeTokens, Ledger10 } from '../lib/engine/ledger.js';
import { runPlan10 } from '../lib/engine/scheduler.js';
import { WorkplanService10 } from '../lib/engine/service.js';
import { fakeCtx, makeAgent, planPayload } from './v11-helpers.mjs';

function makeNode(overrides = {}) {
  return {
    id: 'M1',
    kind: 'merge',
    parentId: 'P1',
    title: '归并主报告',
    goal: '合成最终报告',
    inputs: ['L1.1', 'L1.2'],
    deliverable: 'out/report.html',
    acceptance: [{ id: 'A1', text: '包含完整分析正文' }],
    quality: [],
    dependsOn: ['L1.1', 'L1.2'],
    readOnly: false,
    workload: 'small',
    taskKind: 'doc',
    steps: [],
    effort: 'low',
    effortReason: '',
    effortSource: 'model',
    budget: { maxTokens: 10_000, reserveTokens: 0, reserved: 0, used: 0, estimated: 0, requests: 0, cacheRead: 0, cacheWrite: 0 },
    state: 'ready',
    attempts: 0,
    repairs: 0,
    startedAt: null,
    finishedAt: null,
    report: null,
    verify: null,
    failure: null,
    nonce: 'NONCE123',
    ...overrides,
  };
}

function makeReport(deliverable, bytes) {
  return {
    status: 'done',
    summary: '归并完成：已合成两路成果',
    checks: [{ id: 'M1', criterion: '所有车道完成', result: 'pass', evidence: 'ok' }],
    artifacts: [{ path: deliverable, bytes, sha256: null }],
    commands: [],
    openQuestions: [],
    question: null,
    options: [],
  };
}

test('11.3.0 创新 1：版本号升级至 11.5.0 且“睁眼裁判”直接读出硬盘 HTML/JSON/CSV 实证内容', async () => {
  assert.equal(PLUGIN_VERSION, '11.5.0');
  const cwd = mkdtempSync(join(tmpdir(), 'wp113-judge-'));
  try {
    mkdirSync(join(cwd, 'out'), { recursive: true });
    const htmlBody = [
      '<!DOCTYPE html><html><head><title>002555 手机专属走势报告</title></head><body>',
      '<h1>核心结论与操作区间</h1><section><h2>三情景推演</h2><p>乐观 17.50 元，中性 16.20 元。</p></section>',
      '<script>console.log("chart")</script></body></html>',
    ].join('');
    writeFileSync(join(cwd, 'out/report.html'), htmlBody, 'utf8');

    const ctx = fakeCtx(cwd);
    const agent = makeAgent(cwd);
    const node = makeNode({ deliverable: 'out/report.html' });
    const report = makeReport('out/report.html', statSync(join(cwd, 'out/report.html')).size);

    const verdict = await judgeNode({ ctx, agent, cwd }, node, report);
    assert.equal(verdict.passed, true);

    const judgePrompts = ctx.prompts.filter((p) => p.includes('你是独立评审'));
    assert.equal(judgePrompts.length, 1);
    const prompt = judgePrompts[0];
    assert.ok(prompt.includes('真实文件内容摘录'), '评审提示必须包含真实文件内容摘录区');
    assert.ok(prompt.includes('002555 手机专属走势报告'), '必须抽出 HTML 真实标题');
    assert.ok(prompt.includes('核心结论与操作区间'), '必须抽出 HTML 大纲标题');
    assert.ok(prompt.includes('乐观 17.50 元'), '必须包含真实正文文本');
    assert.ok(prompt.includes('严禁以“主产物未提供/报告内容未给出/无法核验”为由否决'));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('11.3.0 创新 2：通用跨格式 0-Token 装订机将 CSV（含带引号逗号）+ Markdown 无损合并为合法 JSON', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'wp113-crossfmt-'));
  try {
    mkdirSync(join(cwd, 'data'), { recursive: true });
    writeFileSync(join(cwd, 'data/quotes.csv'), 'date,city,close\n2026-12-11,"Shenzhen, CN",16.05\n2026-12-12,Shanghai,16.40\n', 'utf8');
    writeFileSync(join(cwd, 'data/notes.md'), '# 分析总结\n\n整体稳健。\n', 'utf8');

    const lanes = [
      makeNode({ id: 'L1.1', kind: 'lane', deliverable: 'data/quotes.csv' }),
      makeNode({ id: 'L1.2', kind: 'lane', deliverable: 'data/notes.md' }),
    ];
    const reports = [
      makeReport('data/quotes.csv', statSync(join(cwd, 'data/quotes.csv')).size),
      makeReport('data/notes.md', statSync(join(cwd, 'data/notes.md')).size),
    ];
    const mergeNode = makeNode({
      deliverable: 'out/assembled.json',
      assemble: { mode: 'json' },
    });

    const analysis = analyzeAssemble(mergeNode, lanes, reports, cwd);
    const decision = planAssemble(analysis, 'json');
    assert.equal(decision.mode, 'json');

    const assembled = writeAssembled(analysis, mergeNode, cwd, decision.mode, decision.reason);
    assert.equal(assembled.ok, true, `跨格式 JSON 装订不应失败：${assembled.gaps.join('；')}`);
    assert.ok(assembled.artifact);

    const written = JSON.parse(readFileSync(join(cwd, 'out/assembled.json'), 'utf8'));
    assert.equal(written.schema, 'dsh-workplan/assembled-v1');
    assert.equal(written.laneCount, 2);
    assert.equal(written.lanes['L1.1'].format, 'csv');
    assert.equal(written.lanes['L1.1'].rowCount, 2);
    assert.equal(written.lanes['L1.1'].rows[0].city, 'Shenzhen, CN');
    assert.equal(written.lanes['L1.1'].rows[0].close, 16.05);
    assert.equal(written.lanes['L1.2'].format, 'markdown');
    assert.deepEqual(written.lanes['L1.2'].headings, ['分析总结']);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('11.3.0 创新 3：归并返修成功后彻底清除 assembled.gaps，绝不死循环卡在 blocked', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'wp113-mergerepair-'));
  try {
    const plan = createPlan10({
      task: '并行采样后合成 JSON',
      sessionId: 's-gapfix',
      cwd,
      requirements: [{ id: 'R1', text: '最终 JSON 存在且合法' }],
      packages: [
        {
          title: '合并包',
          goal: '合成合法 JSON',
          inputs: [],
          deliverable: 'out/final.json',
          acceptance: [{ id: 'A1', text: '文件存在', check: { kind: 'file', path: 'out/final.json', minBytes: 2 } }],
          quality: [],
          readOnly: false,
          workload: 'small',
          taskKind: 'data',
          difficulty: 2,
          effort: 'low',
          effortReason: '',
          covers: ['R1'],
          steps: [],
          dependsOn: [],
          mergeCovers: ['R1'],
          dependsOnLanes: [],
          lanes: [
            {
              title: '路1', goal: '1', inputs: [], deliverable: 'out/l1.txt', acceptance: [], quality: [],
              readOnly: false, workload: 'small', taskKind: 'data', difficulty: 1, effort: 'low', effortReason: '',
              covers: ['R1'], steps: [], dependsOnLanes: [],
            },
            {
              title: '路2', goal: '2', inputs: [], deliverable: 'out/l2.txt', acceptance: [], quality: [],
              readOnly: false, workload: 'small', taskKind: 'data', difficulty: 1, effort: 'low', effortReason: '',
              covers: [], steps: [], dependsOnLanes: [],
            },
          ],
        },
      ],
      triage: { kind: 'complex', confidence: 0.9, reason: 'test', source: 'rule' },
    });

    const summary = await runPlan10(plan, {
      executor: {
        async run(node) {
          const abs = join(cwd, node.deliverable);
          mkdirSync(dirname(abs), { recursive: true });
          writeFileSync(abs, node.id === 'M1' ? '{"repaired":true,"lanes":2}' : 'lane content', 'utf8');
          return {
            report: makeReport(node.deliverable, statSync(abs).size),
            usage: { requests: 1, inputTokens: 100, outputTokens: 50 },
          };
        },
      },
      verify: {
        verify: () => ({ passed: true, checks: [], gaps: [], evidenceOk: true }),
      },
      merge: async () => ({
        // 模拟老版 writeAssembled 报出的 assembled.gaps
        ok: false,
        report: { status: 'blocked', summary: '初始装订失败', checks: [], artifacts: [], commands: [], openQuestions: [], question: null, options: [] },
        coverage: [{ acceptanceId: 'R1', text: '最终 JSON 存在且合法', coveredBy: ['L1.1'], ok: true }],
        conflicts: [],
        gaps: ['要求合并成合法 JSON，但车道产物无法解析：L1.1、L1.2'],
      }),
      ledger: new Ledger10(plan),
      capacity: 2,
      maxAttempts: 2,
    });

    assert.equal(summary.state, 'done', '归并返修落盘合法 JSON 后必须清掉旧 assembled.gaps 并置为 done');
    const mergeNode = plan.nodes.find((n) => n.kind === 'merge');
    const pkgNode = plan.nodes.find((n) => n.kind === 'package');
    assert.equal(mergeNode.state, 'done');
    assert.equal(pkgNode.state, 'done');
    assert.deepEqual(mergeNode.verify.gaps, []);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('11.3.0 创新 4：单调增量水位记账 — continueChild 热续跑只扣增量，绝不重复算两遍', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'wp113-watermark-'));
  try {
    mkdirSync(join(cwd, 'out'), { recursive: true });
    writeFileSync(join(cwd, 'out/doc.md'), 'hello world', 'utf8');

    let step = 1;
    let endCb = null;
    const events = [
      { type: 'assistant/message', seq: 1, data: { turn: 1, step: 1, usage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 5000 } } },
    ];

    const ctx = {
      get: (key) => {
        if (key === 'sessions') return { get: () => ({ id: 'child-wm', snapshotEvents: () => events }) };
        if (key === 'subagents') {
          return {
            startActivation: async () => ({
              childId: 'child-wm',
              result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: '{"status":"partial","summary":"need fix","checks":[],"artifacts":[],"commands":[],"openQuestions":[],"nonce":"N1"}' }] }),
              dispose: async () => {},
            }),
            sendMessage: async () => {
              step += 1;
              // 第 2 轮事件流累加：累计变为 1500/350/9000（本轮真实新增 500/150/4000）
              events.push({ type: 'assistant/message', seq: 2, data: { turn: 2, step, usage: { inputTokens: 500, outputTokens: 150, cacheReadTokens: 4000 } } });
              setImmediate(() => {
                endCb?.({
                  id: 'child-wm',
                  stopReason: 'completed',
                  lastAssistantMessage: [{ type: 'text', text: '{"status":"done","summary":"ok","checks":[],"artifacts":[],"commands":[],"openQuestions":[],"nonce":"N1"}' }],
                });
              });
              return 'msg-2';
            },
          };
        }
        return undefined;
      },
      on: (ev, fn) => {
        if (ev === 'subagent/end') endCb = fn;
        return () => {};
      },
      llm: { stream: async function* () {} },
    };

    const executor = createSubagentExecutor10({
      ctx,
      parent: makeAgent(cwd),
      cwd,
      capabilities: {
        subagents: true, capacity: false, outputSchema: false, agentOptions: true, depthLimit: true,
        sendMessage: true, selectModel: false, tokenMeter: false, toolRestrict: false, toolGuard: false,
        userQuestions: false, sandbox: false, workspaceChanges: false, sessions: true, llm: true,
        webServer: false, systemPrompt: false, tools: false,
      },
    });

    const node = makeNode({ id: 'P1', kind: 'package', parentId: null, nonce: 'N1', deliverable: 'out/doc.md' });
    const res1 = await executor.run(node, 'brief');
    assert.equal(res1.usage.inputTokens, 1000);
    assert.equal(res1.usage.outputTokens, 200);
    assert.equal(res1.usage.cacheReadTokens, 5000);
    assert.equal(res1.usage.requests, 1);

    const res2 = await executor.continueChild('child-wm', node, 'fix', 'medium');
    // 关键验证：必须只扣新增差值 500 / 150 / 4000 / 1 req，而不是累计总值 1500 / 350 / 9000 / 2 reqs！
    assert.equal(res2.usage.inputTokens, 500);
    assert.equal(res2.usage.outputTokens, 150);
    assert.equal(res2.usage.cacheReadTokens, 4000);
    assert.equal(res2.usage.requests, 1);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('11.3.0 创新 5：0-Token 本地归并永久免预算与请求上限拦截，99% 处绝不假暂停', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'wp113-zeromerge-'));
  try {
    const plan = createPlan10({
      task: '两路合并',
      sessionId: 's-zerom',
      cwd,
      requirements: [{ id: 'R1', text: '合并完成' }],
      budget: { maxTokens: 5_000, reserveTokens: 500, maxRequests: 2 },
      packages: [
        {
          title: '合包', goal: '合并', inputs: [], deliverable: 'out/all.md',
          acceptance: [{ id: 'A1', text: '存在', check: { kind: 'file', path: 'out/all.md', minBytes: 5 } }],
          quality: [], readOnly: false, workload: 'small', taskKind: 'doc', difficulty: 1, effort: 'low', effortReason: '',
          covers: ['R1'], steps: [], dependsOn: [], mergeCovers: [], dependsOnLanes: [],
          lanes: [
            { title: '1', goal: '1', inputs: [], deliverable: 'out/1.md', acceptance: [], quality: [], readOnly: false, workload: 'small', taskKind: 'doc', difficulty: 1, effort: 'low', effortReason: '', covers: ['R1'], steps: [], dependsOnLanes: [] },
            { title: '2', goal: '2', inputs: [], deliverable: 'out/2.md', acceptance: [], quality: [], readOnly: false, workload: 'small', taskKind: 'doc', difficulty: 1, effort: 'low', effortReason: '', covers: [], steps: [], dependsOnLanes: [] },
          ],
        },
      ],
      triage: { kind: 'complex', confidence: 0.9, reason: 'test', source: 'rule' },
    });

    const mergeNode = plan.nodes.find((n) => n.kind === 'merge');
    assert.equal(estimateNodeTokens(mergeNode), 0, '确定性归并预估必须为 0 tokens');
    assert.equal(CACHE_READ_WEIGHT, 0.02);

    const summary = await runPlan10(plan, {
      executor: {
        async run(node) {
          const abs = join(cwd, node.deliverable);
          mkdirSync(dirname(abs), { recursive: true });
          writeFileSync(abs, `content-${node.id}`, 'utf8');
          // 刻意让两路跑完后消耗 4,450 tokens（剩余仅 50 < 800）且用满 maxRequests=2！
          return {
            report: makeReport(node.deliverable, statSync(abs).size),
            usage: { requests: 1, inputTokens: 2_000, outputTokens: 225, cacheReadTokens: 0 },
          };
        },
      },
      verify: { verify: () => ({ passed: true, checks: [], gaps: [], evidenceOk: true }) },
      merge: async (_m, pkg, lanes, reports) => {
        const abs = join(cwd, pkg.deliverable);
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, 'merged ok content', 'utf8');
        return { ok: true, report: makeReport(pkg.deliverable, statSync(abs).size), coverage: [], conflicts: [], gaps: [] };
      },
      ledger: new Ledger10(plan),
      capacity: 2,
    });

    assert.equal(summary.state, 'done', '哪怕剩余预算<叶子预估且 requests 达上限，0-Token 本地归并仍必须顺利完成');
    assert.equal(summary.done, 3);
    assert.equal(summary.total, 3);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('11.3.0 创新 6：起飞前同步安检 + 重拆记忆传承（budget 校验 / resume 同步预检 / replan 不二次提问）', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'wp113-preflight-'));
  try {
    let askCount = 0;
    const planJson = planPayload({
      questions: [{ id: 'q1', question: '输出风格？', options: ['通俗版'], default: '通俗版' }],
    });
    const ctx = fakeCtx(cwd, {
      understandJson: JSON.stringify({
        intent: '完成任务',
        understanding: '清晰理解',
        assumptions: ['中文'],
        questions: [{ id: 'q1', question: '输出风格？', options: ['通俗版'], default: '通俗版' }],
      }),
      planJson,
      ask: async () => {
        askCount += 1;
        return { answers: [{ id: 'q1', selected: ['通俗版'] }] };
      },
    });
    const liveAgents = new Map([['session-root', makeAgent(cwd)]]);
    const origGet = ctx.get;
    ctx.get = (k) => (k === 'agents' ? { get: (id) => liveAgents.get(id) } : origGet(k));

    const service = new WorkplanService10(ctx, { autoRun: false }, join(cwd, '.store'));
    const agent = liveAgents.get('session-root');

    const d = await service.planTask({ sessionId: 'session-root', agent, task: '测试重拆与预检', mode: 'force' });
    await service.askClarifications({ sessionId: 'session-root', planId: d.plan.planId, agent, autoRun: false });
    assert.equal(askCount, 1);

    // 模拟重度消耗并因预算不足暂停
    const loaded = service.store.load(d.plan.planId);
    loaded.usage.inputTokens = 550_000;
    loaded.budget.maxTokens = 560_000;
    loaded.budget.reserveTokens = 30_000;
    loaded.state = 'paused';
    service.store.save(loaded);

    // 1) budget 改小被拦截
    const badBudget = await service.control({
      sessionId: 'session-root', planId: loaded.planId, agent, action: 'budget', value: 400_000,
    });
    assert.equal(badBudget.ok, false);
    assert.ok(badBudget.recommendedBudget >= 750_000);
    assert.equal(service.store.load(loaded.planId).budget.maxTokens, 560_000);

    // 2) 预算不够时 resume 同步拒绝，不撒谎后台已恢复
    const badResume = await service.control({ sessionId: 'session-root', planId: loaded.planId, agent, action: 'resume' });
    assert.equal(badResume.ok, false);
    assert.match(badResume.note, /预算仍不足/);
    assert.ok(badResume.recommendedBudget >= 750_000);

    // 3) replan 必须继承已回答的 q1，绝不再触发第 2 次弹窗提问
    const replanned = await service.control({ sessionId: 'session-root', planId: loaded.planId, agent, action: 'replan' });
    assert.equal(replanned.ok, true);
    assert.ok(replanned.newPlanId);
    const freshPlan = service.store.load(replanned.newPlanId);
    assert.equal(freshPlan.state, 'ready', 'replan 继承口径后应直接 ready，不得再回到 awaiting-confirm');
    assert.equal(freshPlan.pendingQuestions.length, 0);
    assert.equal(askCount, 1, '绝不二次弹窗提问');
    assert.ok((freshPlan.answers ?? []).some((a) => a.answer === '通俗版'));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('11.3.0 创新 7：DSH 生命周期自动对账 + 幽灵态自愈 + 离线归档 + 前后端统一进度', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'wp113-lifecycle-'));
  try {
    const liveAgents = new Map();
    const handlers = {};
    const baseCtx = fakeCtx(cwd, {
      planJson: JSON.stringify({
        intent: '两路合并HTML',
        requirements: [{ id: 'R1', text: '输出 out/final.html' }],
        packages: [
          {
            title: '总报告',
            goal: '合成 out/final.html',
            deliverable: 'out/final.html',
            readOnly: false,
            taskKind: 'doc',
            workload: 'medium',
            difficulty: 2,
            effort: 'low',
            effortReason: '',
            covers: ['R1'],
            mergeCovers: ['R1'],
            acceptance: [{ text: '文件存在', check: { kind: 'file', path: 'out/final.html', minBytes: 5 } }],
            lanes: [
              { title: 'A', goal: 'A', deliverable: 'out/a.md', covers: [], acceptance: ['A完成'], effort: 'low' },
              { title: 'B', goal: 'B', deliverable: 'out/b.md', covers: [], acceptance: ['B完成'], effort: 'low' },
            ],
          },
        ],
      }),
    });
    const origGet = baseCtx.get;
    baseCtx.get = (k) => (k === 'agents' ? { get: (id) => liveAgents.get(id) } : origGet(k));
    const origOn = baseCtx.on;
    baseCtx.on = (ev, fn) => {
      handlers[ev] = fn;
      return origOn(ev, fn);
    };

    const service = apply(baseCtx, { storeDir: join(cwd, '.store'), autoTrigger: false, autoRun: false });
    const rootAgent = makeAgent(cwd);
    liveAgents.set('session-root', rootAgent);

    const d = await service.planTask({ sessionId: 'session-root', agent: rootAgent, task: '测试对账', mode: 'force' });
    const p = service.store.load(d.plan.planId);

    // 1) 验证统一进度：2 车道 + 1 归并 = 3 个环节
    assert.deepEqual({ done: planProgress(p).done, total: planProgress(p).total }, { done: 0, total: 3 });

    // 模拟 2 车道已完成但计划停在 paused，随后主对话通过 present 交付最终 out/final.html
    for (const n of p.nodes.filter((x) => x.kind === 'lane')) n.state = 'done';
    p.state = 'paused';
    service.store.save(p);

    mkdirSync(join(cwd, 'out'), { recursive: true });
    writeFileSync(join(cwd, 'out/final.html'), '<html><body>主对话补齐的正式报告</body></html>', 'utf8');
    handlers['tools/result']?.({ name: 'present', args: { path: 'out/final.html' }, agent: rootAgent }, { ok: true });
    handlers['agent/turn-stopping']?.({ agent: rootAgent, turn: 1 });

    const reconciled = service.store.load(p.planId);
    assert.equal(reconciled.state, 'done', 'turn-stopping 必须与硬盘成品自动对账结项为 done');
    assert.equal(reconciled.reconciledByHost, true);

    // 2) 幽灵 running 自愈 + 离线列表 + archive & cleanup_stale
    const stalePlan = createPlan10({
      task: '旧会话停滞任务',
      sessionId: 'session-dead',
      cwd,
      requirements: [{ id: 'R1', text: 'done' }],
      packages: [{
        title: '旧包', goal: 'g', inputs: [], deliverable: 'out/old.md', acceptance: [], quality: [],
        readOnly: false, workload: 'small', taskKind: 'doc', difficulty: 1, effort: 'low', effortReason: '',
        covers: ['R1'], steps: [], dependsOn: [], mergeCovers: [], dependsOnLanes: [], lanes: [],
      }],
      triage: { kind: 'complex', confidence: 0.9, reason: 't', source: 'rule' },
    });
    stalePlan.state = 'running'; // 假装上次崩溃遗留在硬盘的幽灵 running
    service.store.save(stalePlan);

    const rows = service.listWithLiveness();
    const row = rows.find((r) => r.planId === stalePlan.planId);
    assert.equal(row.state, 'paused', '无活跃执行器的幽灵 running 必须自动自愈为 paused');
    assert.equal(row.sessionOnline, false);

    // 通过 HTTP 路由测试 archive / cleanup_stale 在会话离线时仍可直接清理
    const controlRoute = baseCtx.routes.find((r) => r.path === '/dsh-workplan/v11/control');
    let resBody = '';
    await controlRoute.handler(
      { method: 'POST', url: `/dsh-workplan/v11/control?action=cleanup_stale` },
      { statusCode: 0, setHeader: () => {}, end: (b) => { resBody = String(b); } },
    );
    const cleaned = JSON.parse(resBody);
    assert.equal(cleaned.ok, true);
    assert.equal(cleaned.archivedCount, 1);
    assert.equal(service.store.load(stalePlan.planId).state, 'cancelled');

    // 3) 验证编译出的 client.js countsOf 与 primaryActionOf（离线时给“归档收走”）
    const clientCode = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
    let loaded = null;
    const sandbox = {
      window: { __ModuleLoader__: { load: (spec) => { loaded = spec; } } },
    };
    vm.runInNewContext(clientCode, sandbox);
    const uiMod = loaded.factory((id) => {
      if (id === 'react') return { createElement: () => null, Component: class {} };
      throw new Error(`unexpected ${id}`);
    });
    const counts = uiMod.internals.countsOf([
      { id: 'P1', kind: 'package', parentId: null, state: 'expanding', laneIds: ['L1.1', 'L1.2'] },
      { id: 'L1.1', kind: 'lane', parentId: 'P1', state: 'done', laneIds: [] },
      { id: 'L1.2', kind: 'lane', parentId: 'P1', state: 'done', laneIds: [] },
      { id: 'M1', kind: 'merge', parentId: 'P1', state: 'ready', laneIds: [] },
    ]);
    assert.equal(counts.total, 3, '前端 countsOf 必须包含归并环节（2+1=3），避免显示 2/2 暂停');
    assert.equal(counts.done, 2);

    const offlineAction = uiMod.internals.primaryActionOf({ state: 'paused', sessionOnline: false });
    assert.equal(offlineAction.action, 'archive');
    assert.equal(offlineAction.label, '归档收走');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('11.3.0 加固 8：402 欠费/鉴权/INACTIVE_EFFECT 立即判为 fatal 止损，绝不盲目热续跑', async () => {
  assert.equal(classifyFailure('402 QUOTA: Insufficient Balance (request_id: 2e6ec354)'), 'fatal');
  assert.equal(classifyFailure('401 Unauthorized: invalid_api_key'), 'fatal');
  assert.equal(classifyFailure('CordisError: cannot create effect on inactive context (INACTIVE_EFFECT)'), 'fatal');
  assert.equal(classifyFailure('429 temporarily rate-limited / quota exceeded'), 'rate_limit');

  const cwd = mkdtempSync(join(tmpdir(), 'wp113-fatal-'));
  try {
    const plan = createPlan10({
      task: '测试欠费即时止损',
      sessionId: 's-fatal',
      cwd,
      requirements: [{ id: 'R1', text: '完成任务' }],
      packages: [
        {
          title: '主包',
          goal: '完成主任务',
          inputs: [],
          deliverable: 'out/result.md',
          acceptance: [{ id: 'A1', text: '生成结果' }],
          quality: [],
          readOnly: false,
          workload: 'small',
          taskKind: 'doc',
          difficulty: 1,
          effort: 'low',
          effortReason: '',
          covers: ['R1'],
          steps: [],
          dependsOn: [],
          mergeCovers: [],
          dependsOnLanes: [],
          lanes: [],
        },
      ],
      triage: { kind: 'complex', confidence: 0.9, reason: 'test', source: 'rule' },
    });

    let runCalls = 0;
    let continueCalls = 0;
    const summary = await runPlan10(plan, {
      executor: {
        async run() {
          runCalls += 1;
          return {
            report: { status: 'blocked', summary: '402 Insufficient Balance', checks: [], artifacts: [], commands: [], openQuestions: [], question: null, options: [] },
            usage: { requests: 1, inputTokens: 20, outputTokens: 0 },
            error: '子代理没有正常完成（error）：402 QUOTA: Insufficient Balance',
            failureKind: 'fatal',
            childId: 'child-402',
            canContinue: true,
          };
        },
        async continueChild() {
          continueCalls += 1;
          return {
            report: makeReport('out/result.md', 10),
            usage: {},
          };
        },
      },
      verify: { verify: () => ({ passed: false, checks: [], gaps: ['缺失产物'], evidenceOk: false }) },
      merge: async () => ({ ok: true, report: makeReport('out/result.md', 10), coverage: [], conflicts: [], gaps: [] }),
      ledger: new Ledger10(plan),
      capacity: 1,
      maxAttempts: 3,
      rateLimitRetries: 3,
    });

    assert.equal(runCalls, 1, 'fatal 错误只尝试 1 次即止损');
    assert.equal(continueCalls, 0, 'fatal 错误绝不进入 continueChild 热续跑');
    assert.equal(summary.state, 'blocked');
    const pkg = plan.nodes.find((n) => n.kind === 'package');
    assert.equal(pkg.state, 'blocked');
    assert.equal(pkg.failure?.kind, 'fatal');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('11.3.0 加固 9：continueChild 优先走常驻 JS 转发器（零动态 Cordis Effect），失活时优雅退场不崩进程', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'wp113-noeffect-'));
  try {
    mkdirSync(join(cwd, 'out'), { recursive: true });
    writeFileSync(join(cwd, 'out/doc.md'), 'ok', 'utf8');

    const childListeners = new Map();
    let ctxOnCalls = 0;
    const ctxWithDeadEffect = {
      get: (key) => {
        if (key === 'sessions') return { get: () => ({ id: 'child-js', snapshotEvents: () => [] }) };
        if (key === 'subagents') {
          return {
            sendMessage: async () => {
              setImmediate(() => {
                const set = childListeners.get('child-js');
                if (set) {
                  for (const fn of [...set]) {
                    fn({
                      id: 'child-js',
                      stopReason: 'completed',
                      lastAssistantMessage: [{ type: 'text', text: '{"status":"done","summary":"通过JS转发器完成","checks":[],"artifacts":[],"commands":[],"openQuestions":[],"nonce":"N2"}' }],
                    });
                  }
                  childListeners.delete('child-js');
                }
              });
              return 'msg-ok';
            },
          };
        }
        return undefined;
      },
      on: () => {
        ctxOnCalls += 1;
        const err = new Error('cannot create effect on inactive context');
        err.code = 'INACTIVE_EFFECT';
        throw err;
      },
      llm: { stream: async function* () {} },
    };

    const node = makeNode({ id: 'P1', kind: 'package', parentId: null, nonce: 'N2', deliverable: 'out/doc.md' });

    // 场景 A：经由 childRegistry.subscribeChildEnd，完全不触发 ctx.on 动态 Effect
    const execViaRelay = createSubagentExecutor10({
      ctx: ctxWithDeadEffect,
      parent: makeAgent(cwd),
      cwd,
      capabilities: {
        subagents: true, capacity: false, outputSchema: false, agentOptions: true, depthLimit: true,
        sendMessage: true, selectModel: false, tokenMeter: false, toolRestrict: false, toolGuard: false,
        userQuestions: false, sandbox: false, workspaceChanges: false, sessions: true, llm: true,
        webServer: false, systemPrompt: false, tools: false,
      },
      childRegistry: {
        preparePending: () => {},
        bindChild: () => {},
        takeAcceptedReport: () => null,
        subscribeChildEnd: (id, fn) => {
          const set = childListeners.get(id) ?? new Set();
          set.add(fn);
          childListeners.set(id, set);
          return () => set.delete(fn);
        },
        releaseChild: () => {},
      },
    });
    const okRes = await execViaRelay.continueChild('child-js', node, '补齐交付', 'medium');
    assert.equal(ctxOnCalls, 0, '注入 subscribeChildEnd 时严禁再调 ctx.on 创建动态 Effect');
    assert.equal(okRes.report.status, 'done');

    // 场景 B：无转发器且 ctx.on 抛出 INACTIVE_EFFECT 时优雅退场，不抛未捕获崩溃
    const execFallback = createSubagentExecutor10({
      ctx: ctxWithDeadEffect,
      parent: makeAgent(cwd),
      cwd,
      capabilities: {
        subagents: true, capacity: false, outputSchema: false, agentOptions: true, depthLimit: true,
        sendMessage: true, selectModel: false, tokenMeter: false, toolRestrict: false, toolGuard: false,
        userQuestions: false, sandbox: false, workspaceChanges: false, sessions: true, llm: true,
        webServer: false, systemPrompt: false, tools: false,
      },
    });
    const failRes = await execFallback.continueChild('child-dead', node, '补齐交付', 'medium');
    assert.equal(ctxOnCalls, 1);
    assert.equal(failRes.failureKind, 'fatal');
    assert.equal(failRes.canContinue, false);
    assert.match(failRes.error ?? '', /热续跑监听失败/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('11.3.0 加固 10：MISSING_CREDENTIAL 即时判 fatal 且 sendMessage 期间信号中止绝不泄漏 UnhandledPromiseRejection', async () => {
  assert.equal(classifyFailure('Subagent failure (code: MISSING_CREDENTIAL)'), 'fatal');
  assert.equal(classifyFailure('llm-pi-ai: no credential for provider route "muse"; apiKeyEnv not set'), 'fatal');

  const cwd = mkdtempSync(join(tmpdir(), 'wp113-raceabort-'));
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const ctx = {
      get: (key) => {
        if (key === 'sessions') return { get: () => undefined };
        if (key === 'subagents') {
          return {
            sendMessage: () => new Promise((resolve) => setTimeout(() => resolve('late-msg'), 25)),
          };
        }
        return undefined;
      },
      on: () => () => {},
      llm: { stream: async function* () {} },
    };

    const exec = createSubagentExecutor10({
      ctx,
      parent: makeAgent(cwd),
      cwd,
      capabilities: {
        subagents: true, capacity: false, outputSchema: false, agentOptions: true, depthLimit: true,
        sendMessage: true, selectModel: false, tokenMeter: false, toolRestrict: false, toolGuard: false,
        userQuestions: false, sandbox: false, workspaceChanges: false, sessions: true, llm: true,
        webServer: false, systemPrompt: false, tools: false,
      },
      childRegistry: {
        preparePending: () => {},
        bindChild: () => {},
        takeAcceptedReport: () => null,
        subscribeChildEnd: () => () => {},
        releaseChild: () => {},
      },
    });

    const node = makeNode({ id: 'P1', kind: 'package', parentId: null, nonce: 'N3', deliverable: 'out/doc.md' });

    // 场景 1：sendMessage 异步等待期间（第 5ms）收到取消信号
    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error('SESSION_DISPOSED')), 5);
    const resMidAbort = await exec.continueChild('child-abort-mid', node, 'fix', 'medium', ac.signal);
    await new Promise((r) => setTimeout(r, 35)); // 等待 sendMessage 原定时落定并刷新微任务队列

    assert.equal(resMidAbort.failureKind, 'fatal');
    assert.equal(resMidAbort.canContinue, false);
    assert.equal(unhandled.length, 0, 'sendMessage 等待期间信号中止绝不能产生 UnhandledPromiseRejection');

    // 场景 2：传入已提前中止的信号
    const preAc = new AbortController();
    preAc.abort(new Error('PRE_ABORTED'));
    const resPreAbort = await exec.continueChild('child-abort-pre', node, 'fix', 'medium', preAc.signal);
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(resPreAbort.failureKind, 'fatal');
    assert.equal(resPreAbort.canContinue, false);
    assert.equal(unhandled.length, 0);
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
    rmSync(cwd, { recursive: true, force: true });
  }
});
