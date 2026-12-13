// 11.5.0 八大通用底层加固回归验收测试（同时覆盖研究/HTML 产线与多模块 TypeScript 代码产线）：
//   I1: M1 归并补齐遇 429 崩溃绝不直接放行，AIMD 退避 + continueChild 原地热唤醒收尾；耗尽仍崩溃则严格 blocked
//   I2: runLeaf 遇 429 优先 continueChild 原地唤醒同一 childId，不升档、不扣质量尝试次数、不多派冷子代理
//   I3: DAG 终端车道装配（跳过已被同包下游吸收的中间车道）+ HTML 章节重叠去重护栏（多步网页与 TS 代码通用）
//   I4: 语义事实精化包容（"002555" ⊂ "002555 三七互娱"）不误报，真实矛盾进归并修补通道解死锁并过终审
//   I5: 严格单调自动对账：blocked 后只 present 未改写/损坏文件拒绝洗白；真覆写健康通过后同步校准 verify & report
//   I6: materializeLanes 改名/分配车道路径同步更新 acceptance[].check.path（无缝对接 freshStart 沙盒）
//   I7: detectDeliverableCorruption 精准拦截双份重复 HTML 与坏 JSON，正常长网页零误报
//   I8: continueChild 遇 subagent/end(error) 无 diagnostic 时从子会话 turn/end 还原 429 RATE_LIMIT，绝不误判 quality_gap

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { apply, PLUGIN_VERSION } from '../lib/host.js';
import { createPlan10 } from '../lib/engine/plan.js';
import {
  analyzeAssemble,
  assembleHtmlChunks,
  detectDeliverableCorruption,
  planAssemble,
  writeAssembled,
} from '../lib/engine/assemble.js';
import { mergeLanes } from '../lib/engine/merge.js';
import { runPlan10 } from '../lib/engine/scheduler.js';
import { Ledger10 } from '../lib/engine/ledger.js';
import { ENGINE_VERSION } from '../lib/engine/types.js';
import { probeCapabilities } from '../lib/engine/capabilities.js';
import { createSubagentExecutor10 } from '../lib/engine/executor.js';
import { fakeCtx, makeAgent } from './v11-helpers.mjs';

function pkgDraft(overrides = {}) {
  return {
    title: '默认包',
    goal: '完成目标',
    inputs: [],
    deliverable: 'out/default.txt',
    acceptance: [{ id: '', text: '交付物存在' }],
    quality: [],
    readOnly: false,
    workload: 'medium',
    taskKind: 'mixed',
    difficulty: 3,
    effort: 'medium',
    effortReason: '标准难度',
    covers: [],
    steps: ['执行'],
    dependsOn: [],
    mergeCovers: [],
    lanes: [],
    dependsOnLanes: [],
    ...overrides,
  };
}

function laneDraft(overrides = {}) {
  return {
    title: '默认车道',
    goal: '完成切片',
    inputs: [],
    deliverable: 'out/lane.txt',
    acceptance: [{ id: '', text: '切片存在' }],
    quality: [],
    readOnly: false,
    workload: 'small',
    taskKind: 'mixed',
    difficulty: 2,
    effort: 'low',
    effortReason: '切片',
    covers: [],
    steps: ['处理'],
    dependsOnLanes: [],
    ...overrides,
  };
}

function makeReport(deliverable, bytes, extra = {}) {
  return {
    status: 'done',
    summary: '已完成交卷',
    checks: [{ id: 'A1', criterion: '通过', result: 'pass', evidence: 'ok' }],
    artifacts: deliverable ? [{ path: deliverable, bytes, sha256: null }] : [],
    commands: [],
    openQuestions: [],
    question: null,
    options: [],
    ...extra,
  };
}

test('I1 M1 归并补齐遇 429 中断绝不假通过；支持 continueChild 原地唤醒收尾，耗尽仍崩溃则严判 blocked', async () => {
  assert.equal(ENGINE_VERSION, '11.5.0');
  assert.equal(PLUGIN_VERSION, '11.5.0');

  const cwd = mkdtempSync(join(tmpdir(), 'wp115-i1-'));
  try {
    mkdirSync(join(cwd, 'out'), { recursive: true });

    const buildRepairPlan = () => {
      const plan = createPlan10({
        task: '两路合并并补齐终稿',
        sessionId: 's-i1',
        cwd,
        triage: { complex: true, reason: '并行' },
        requirements: [{ id: 'R1', text: '终稿含目标键' }],
        packages: [
          pkgDraft({
            title: '并发汇总',
            deliverable: 'out/model.json',
            covers: ['R1'],
            mergeCovers: ['R1'],
            lanes: [
              laneDraft({ title: '路1', deliverable: 'out/a.json', covers: ['R1'] }),
              laneDraft({ title: '路2', deliverable: 'out/b.json', covers: ['R1'] }),
            ],
          }),
        ],
      });
      const merge = plan.nodes.find((n) => n.kind === 'merge');
      merge.acceptance = [{ id: 'A1', text: '包含 summary 键', check: { kind: 'json_keys', path: 'out/model.json', keys: ['summary'] } }];
      return { plan, merge };
    };

    // A) 第 1 次修补在改完磁盘后遭遇 429 中断（canContinue: true），绝不跳过崩溃，必须退避后用 continueChild 原地唤醒同一子会话收尾
    const caseA = buildRepairPlan();
    let repairHotChildId = '';
    const summaryA = await runPlan10(caseA.plan, {
      ledger: new Ledger10(caseA.plan),
      capacity: 2,
      rateLimitRetries: 2,
      rateLimitBaseWaitMs: 50,
      deliverableGaps: () => [],
      executor: {
        async run(node) {
          if (node.kind === 'lane') {
            const p = join(cwd, node.deliverable);
            writeFileSync(p, JSON.stringify({ [node.id]: true }), 'utf8');
            return { report: makeReport(node.deliverable, statSync(p).size), usage: { inputTokens: 5, outputTokens: 5 } };
          }
          // 归并修补虽已把文件改对，但交卷前遇 429 崩溃中断
          writeFileSync(join(cwd, 'out/model.json'), JSON.stringify({ summary: '补齐成功' }), 'utf8');
          return {
            childId: 'child-merge-429',
            canContinue: true,
            error: '429: rate limit exceeded',
            failureKind: 'rate_limit',
            stopReason: 'error',
            report: { status: 'blocked', summary: '429中断', checks: [], artifacts: [], commands: [], openQuestions: [], question: null, options: [] },
            usage: { requests: 1, inputTokens: 10, outputTokens: 5 },
          };
        },
        async continueChild(childId, node) {
          repairHotChildId = childId;
          return {
            childId,
            stopReason: 'completed',
            report: makeReport('out/model.json', statSync(join(cwd, 'out/model.json')).size, { summary: '热唤醒自检交卷成功' }),
            usage: { requests: 1, inputTokens: 5, outputTokens: 5 },
          };
        },
      },
      verify: { verify: () => ({ passed: true, checks: [], gaps: [], evidenceOk: true }) },
      merge: async () => {
        writeFileSync(join(cwd, 'out/model.json'), JSON.stringify({ onlyOld: true }), 'utf8');
        return {
          ok: false,
          coverage: [{ id: 'R1', ok: true, evidence: 'ok' }],
          conflicts: [],
          gaps: ['缺少 summary 键'],
          report: makeReport('out/model.json', 20, { summary: '归并没有通过' }),
        };
      },
    });
    assert.equal(summaryA.state, 'done');
    assert.equal(repairHotChildId, 'child-merge-429');
    assert.equal(caseA.merge.state, 'done');

    // B) 耗尽 429 重试后依然错误收尾（即便文件恰好在盘上）：绝不允许假通过，必须严格保留 blocked！
    const caseB = buildRepairPlan();
    const summaryB = await runPlan10(caseB.plan, {
      ledger: new Ledger10(caseB.plan),
      capacity: 2,
      rateLimitRetries: 1,
      rateLimitBaseWaitMs: 50,
      deliverableGaps: () => [],
      executor: {
        async run(node) {
          if (node.kind === 'lane') {
            const p = join(cwd, node.deliverable);
            writeFileSync(p, JSON.stringify({ [node.id]: true }), 'utf8');
            return { report: makeReport(node.deliverable, statSync(p).size), usage: { inputTokens: 5, outputTokens: 5 } };
          }
          writeFileSync(join(cwd, 'out/model.json'), JSON.stringify({ summary: '半途崩溃但盘上恰好对' }), 'utf8');
          return {
            childId: 'child-merge-dead',
            canContinue: false,
            error: '429 persistent error',
            failureKind: 'rate_limit',
            stopReason: 'error',
            report: { status: 'blocked', summary: '失败', checks: [], artifacts: [], commands: [], openQuestions: [], question: null, options: [] },
            usage: { requests: 1, inputTokens: 10, outputTokens: 5 },
          };
        },
      },
      verify: { verify: () => ({ passed: true, checks: [], gaps: [], evidenceOk: true }) },
      merge: async () => {
        writeFileSync(join(cwd, 'out/model.json'), JSON.stringify({ onlyOld: true }), 'utf8');
        return {
          ok: false,
          coverage: [{ id: 'R1', ok: true, evidence: 'ok' }],
          conflicts: [],
          gaps: ['缺少 summary 键'],
          report: makeReport('out/model.json', 20, { summary: '归并没有通过' }),
        };
      },
    });
    assert.equal(summaryB.state, 'blocked');
    assert.equal(caseB.merge.state, 'blocked');
    assert.equal(caseB.merge.verify.passed, false);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('I2 普通节点遇 429 限流优先 continueChild 原地唤醒同一子会话：不升档、不扣质量尝试、不多派冷子代理', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'wp115-i2-'));
  try {
    mkdirSync(join(cwd, 'out'), { recursive: true });
    const plan = createPlan10({
      task: '执行单包任务遇429原地恢复',
      sessionId: 's-i2',
      cwd,
      triage: { complex: true, reason: 'test' },
      requirements: [{ id: 'R1', text: '写入 out/doc.md' }],
      packages: [
        pkgDraft({
          title: '写分析正文',
          deliverable: 'out/doc.md',
          effort: 'high',
          covers: ['R1'],
          acceptance: [{ id: '', text: '文件存在', check: { kind: 'file', path: 'out/doc.md', minBytes: 5 } }],
        }),
      ],
    });
    const p1 = plan.nodes[0];
    let coldRuns = 0;
    let hotResumes = 0;

    const summary = await runPlan10(plan, {
      ledger: new Ledger10(plan),
      capacity: 1,
      rateLimitRetries: 2,
      rateLimitBaseWaitMs: 50,
      deliverableGaps: () => [],
      executor: {
        async run() {
          coldRuns += 1;
          writeFileSync(join(cwd, 'out/doc.md'), '# 初稿\n已完成正文撰写。', 'utf8');
          return {
            childId: 'child-leaf-hot',
            canContinue: true,
            error: '429 rate limited upstream',
            failureKind: 'rate_limit',
            stopReason: 'error',
            report: { status: 'blocked', summary: '429中断', checks: [], artifacts: [], commands: [], openQuestions: [], question: null, options: [] },
            usage: { requests: 2, inputTokens: 100, outputTokens: 40 },
          };
        },
        async continueChild(childId, node, prompt, nextEffort) {
          hotResumes += 1;
          assert.equal(childId, 'child-leaf-hot');
          assert.equal(nextEffort, 'high', '429 唤醒不得误升档');
          assert.ok(prompt.includes('限流') && prompt.includes(node.nonce));
          return {
            childId,
            stopReason: 'completed',
            report: makeReport('out/doc.md', statSync(join(cwd, 'out/doc.md')).size),
            usage: { requests: 1, inputTokens: 20, outputTokens: 15 },
          };
        },
      },
      verify: { verify: () => ({ passed: true, checks: [], gaps: [], evidenceOk: true }) },
      merge: async () => {
        throw new Error('no merge');
      },
    });

    assert.equal(summary.state, 'done');
    assert.equal(coldRuns, 1, '绝不能冷启动第二名新子代理');
    assert.equal(hotResumes, 1, '应调用 continueChild 原地唤醒同一会话');
    assert.equal(p1.effort, 'high');
    assert.equal(p1.repairs, 0, '429 不应计入质量返修次数');
    assert.equal(p1.attempts, 1);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('I3 DAG 终端车道装配（跳过已被同包下游吸收的中间车道）＋ HTML 标题/正文重叠去重护栏（网页与代码通用）', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'wp115-i3-'));
  try {
    mkdirSync(join(cwd, 'out'), { recursive: true });
    mkdirSync(join(cwd, 'src'), { recursive: true });

    // A) 场景复现 L3.1 + L3.2 -> L3.3：L3.3 已内嵌 L3.1 和 L3.2 的内容并写为完整 HTML
    const seg1 = '<section><h2>第一章：逐日价格区间</h2><p>2026-12-14 至 12-31 共 14 日区间全部展示。</p></section>';
    const seg2 = '<section><h2>第二章：大白话解释</h2><p>这是用生活比喻讲明白什么叫区间概率的通俗解释段落内容。</p></section>';
    const fullL33 = `<!DOCTYPE html><html><head><title>完整报告</title></head><body>\n${seg1}\n${seg2}\n</body></html>`;
    writeFileSync(join(cwd, 'out/data.html'), seg1, 'utf8');
    writeFileSync(join(cwd, 'out/text.html'), seg2, 'utf8');
    writeFileSync(join(cwd, 'out/L3.3.html'), fullL33, 'utf8');

    const mNode = {
      id: 'P3.M3', kind: 'merge', parentId: 'P3', title: '归并成品', goal: '输出',
      inputs: ['L3.1', 'L3.2', 'L3.3'], deliverable: 'out/final.html',
      acceptance: [], quality: [], dependsOn: ['L3.1', 'L3.2', 'L3.3'],
      readOnly: false, workload: 'small', taskKind: 'mixed', steps: [],
      effort: 'low', effortReason: '', effortSource: 'model',
      budget: { maxTokens: 0, reserveTokens: 0, reserved: 0, used: 0, estimated: 0, requests: 0, cacheRead: 0, cacheWrite: 0 },
      state: 'ready', attempts: 0, repairs: 0, startedAt: null, finishedAt: null, report: null, verify: null, failure: null, nonce: 'M3',
    };
    const lanes = [
      { ...mNode, id: 'L3.1', kind: 'lane', dependsOn: [], inputs: [], deliverable: 'out/data.html' },
      { ...mNode, id: 'L3.2', kind: 'lane', dependsOn: [], inputs: [], deliverable: 'out/text.html' },
      { ...mNode, id: 'L3.3', kind: 'lane', dependsOn: ['L3.1', 'L3.2'], inputs: ['out/data.html', 'out/text.html'], deliverable: 'out/L3.3.html' },
    ];
    const reports = [
      makeReport('out/data.html', statSync(join(cwd, 'out/data.html')).size),
      makeReport('out/text.html', statSync(join(cwd, 'out/text.html')).size),
      makeReport('out/L3.3.html', statSync(join(cwd, 'out/L3.3.html')).size),
    ];

    const analysis = analyzeAssemble(mNode, lanes, reports, cwd);
    assert.deepEqual(analysis.skippedConsumedLanes, ['L3.1', 'L3.2']);
    assert.equal(analysis.chunks.length, 1);
    assert.equal(analysis.chunks[0].lane, 'L3.3');

    const assembled = writeAssembled(analysis, mNode, cwd, 'concat', 'terminal-only');
    assert.equal(assembled.ok, true);
    const outHtml = readFileSync(join(cwd, 'out/final.html'), 'utf8');
    assert.equal((outHtml.match(/逐日价格区间/g) ?? []).length, 1);
    assert.equal((outHtml.match(/大白话解释/g) ?? []).length, 1);
    assert.equal(detectDeliverableCorruption('out/final.html', outHtml), null);

    // B) 即使没有显式 dependsOn，assembleHtmlChunks 的标题/正文重叠去重护栏仍自动跳过已内嵌的片段
    const dedupedHtml = assembleHtmlChunks([
      { lane: 'L1', path: 'out/data.html', bytes: seg1.length, text: seg1, parsed: false },
      { lane: 'L2', path: 'out/text.html', bytes: seg2.length, text: seg2, parsed: false },
      { lane: 'L3', path: 'out/L3.3.html', bytes: fullL33.length, text: fullL33, parsed: false },
    ]);
    assert.equal((dedupedHtml.match(/逐日价格区间/g) ?? []).length, 1);
    assert.equal((dedupedHtml.match(/大白话解释/g) ?? []).length, 1);

    // C) 通用代码场景验证：L1 输出类型模块 -> L2 输出聚合入口模块，归并只采用终端 L2，不把 types.ts 代码拼进 index.ts 后面
    writeFileSync(join(cwd, 'src/types.ts'), 'export interface Item { id: string; }\n', 'utf8');
    writeFileSync(join(cwd, 'src/index.ts'), "import type { Item } from './types.js';\nexport const makeItem = (id: string): Item => ({ id });\n", 'utf8');
    const tsMerge = { ...mNode, id: 'P1.M1', deliverable: 'src/bundle.ts', taskKind: 'code', inputs: ['L1', 'L2'], dependsOn: ['L1', 'L2'] };
    const tsLanes = [
      { ...tsMerge, id: 'L1', kind: 'lane', dependsOn: [], inputs: [], deliverable: 'src/types.ts' },
      { ...tsMerge, id: 'L2', kind: 'lane', dependsOn: ['L1'], inputs: ['src/types.ts'], deliverable: 'src/index.ts' },
    ];
    const tsReports = [makeReport('src/types.ts', 38), makeReport('src/index.ts', 95)];
    const tsAnalysis = analyzeAssemble(tsMerge, tsLanes, tsReports, cwd);
    assert.deepEqual(tsAnalysis.skippedConsumedLanes, ['L1']);
    assert.equal(tsAnalysis.chunks.length, 1);
    assert.equal(tsAnalysis.chunks[0].lane, 'L2');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('I4 语义精化事实等价（002555 vs 002555 三七互娱）不误报，真实冲突进修补通道解死锁并过终审', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'wp115-i4-'));
  try {
    mkdirSync(join(cwd, 'out'), { recursive: true });
    const dummyPkg = { id: 'P1', deliverable: 'out/final.txt', covers: ['R1'] };
    const l1 = { id: 'L1.1', kind: 'lane', state: 'done', covers: ['R1'] };
    const l2 = { id: 'L1.2', kind: 'lane', state: 'done', covers: ['R1'] };

    // A) 精化包容一致性：002555 vs "002555 三七互娱"，"2026-12-11" vs "2026-12-11 收盘" -> 无冲突
    const okMerge = mergeLanes(
      dummyPkg,
      [l1, l2],
      [
        makeReport('out/a.txt', 10, { facts: { symbol: '002555', asOfDate: '2026-12-11' } }),
        makeReport('out/b.txt', 10, { facts: { symbol: '002555 三七互娱', asOfDate: '2026-12-11 收盘' } }),
      ],
      { requirements: [{ id: 'R1', text: 'ok' }] },
    );
    assert.equal(okMerge.ok, true);
    assert.deepEqual(okMerge.conflicts, []);

    // B) 边界防误判：symbol="S5" vs "S15" 以及 "5 元" vs "15 元" 绝不能误算作子串精化！
    const numConflict = mergeLanes(
      dummyPkg,
      [l1, l2],
      [
        makeReport('out/a.txt', 10, { facts: { symbol: 'S5', unit_price: '5 元' } }),
        makeReport('out/b.txt', 10, { facts: { symbol: 'S15', unit_price: '15 元' } }),
      ],
      { requirements: [{ id: 'R1', text: 'ok' }] },
    );
    assert.equal(numConflict.conflicts.length, 2);

    // C) runPlan10 端到端：真实事实冲突（14.35 vs 16.80）触发 runMergeRepairPass，修补统一后清空 conflicts 并完整经过终审！
    const plan = createPlan10({
      task: '两路冲突后归并修补再终审',
      sessionId: 's-i4',
      cwd,
      qualityMode: 'quality',
      triage: { complex: true, reason: '并行' },
      requirements: [{ id: 'R1', text: '内容一致' }],
      packages: [
        pkgDraft({
          title: '合并核对',
          deliverable: 'out/reconciled.md',
          covers: ['R1'],
          mergeCovers: ['R1'],
          lanes: [
            laneDraft({ title: 'A', deliverable: 'out/l1.md', covers: ['R1'] }),
            laneDraft({ title: 'B', deliverable: 'out/l2.md', covers: ['R1'] }),
          ],
        }),
      ],
    });
    let judgeCalled = false;
    let mergeRepairCalled = false;

    const summary = await runPlan10(plan, {
      ledger: new Ledger10(plan),
      capacity: 2,
      deliverableGaps: () => [],
      executor: {
        async run(node) {
          if (node.kind === 'lane') {
            const p = join(cwd, node.deliverable);
            writeFileSync(p, `lane ${node.id}`, 'utf8');
            return {
              report: makeReport(node.deliverable, 8, { facts: { currency: node.id === 'L1.1' ? 'CNY 人民币' : 'USD 美元' } }),
              usage: { inputTokens: 1, outputTokens: 1 },
            };
          }
          mergeRepairCalled = true;
          writeFileSync(join(cwd, 'out/reconciled.md'), '# 统一结论\n已将两路币种统一为 CNY 人民币。\n', 'utf8');
          return { report: makeReport('out/reconciled.md', 42), usage: { inputTokens: 5, outputTokens: 5 } };
        },
      },
      verify: { verify: () => ({ passed: true, checks: [], gaps: [], evidenceOk: true }) },
      judge: {
        async judge() {
          judgeCalled = true;
          return { passed: true, gaps: [], reason: '已统一口径' };
        },
      },
      merge: async (_m, pkg, lanes, reports) => {
        writeFileSync(join(cwd, 'out/reconciled.md'), '# 冲突初稿\n', 'utf8');
        return mergeLanes(pkg, lanes, reports, { mergeDeliverable: 'out/reconciled.md', requirements: plan.requirements });
      },
    });
    assert.equal(summary.state, 'done');
    assert.equal(mergeRepairCalled, true, '存在事实冲突时必须触发归并修补而不是原地死锁');
    assert.equal(judgeCalled, true, '冲突修通后必须进入终审裁判');
    const merge = plan.nodes.find((n) => n.kind === 'merge');
    const m4 = merge.report.checks.find((c) => c.id === 'M4');
    assert.equal(m4.result, 'pass');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('I5 严格单调自动对账契约：阻断后仅 present 坏/未修文件绝不洗白；真覆写健康文件才同步校准结项', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'wp115-i5-'));
  try {
    const handlers = {};
    const liveAgents = new Map();
    const baseCtx = fakeCtx(cwd, {
      planJson: JSON.stringify({
        intent: '严格对账测试',
        requirements: [{ id: 'R1', text: '无重复且存在' }],
        packages: [
          {
            title: '网页交付',
            goal: '合成 out/final.html',
            deliverable: 'out/final.html',
            readOnly: false,
            taskKind: 'doc',
            workload: 'small',
            difficulty: 2,
            effort: 'low',
            effortReason: '',
            covers: ['R1'],
            mergeCovers: ['R1'],
            acceptance: [{ text: '文件存在', check: { kind: 'file', path: 'out/final.html', minBytes: 20 } }],
            lanes: [
              { title: 'A', goal: 'A', deliverable: 'out/a.html', covers: [], acceptance: ['A好'], effort: 'low' },
              { title: 'B', goal: 'B', deliverable: 'out/b.html', covers: [], acceptance: ['B好'], effort: 'low' },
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

    const dec = await service.planTask({ sessionId: 'session-root', agent: rootAgent, task: '测试严格对账', mode: 'force' });
    const plan = service.store.load(dec.plan.planId);
    const merge = plan.nodes.find((n) => n.kind === 'merge');
    for (const l of plan.nodes.filter((x) => x.kind === 'lane')) l.state = 'done';

    const failTime = Date.now();
    merge.state = 'blocked';
    merge.finishedAt = failTime;
    merge.verify = { passed: false, checks: [{ id: 'M4', criterion: '一致', result: 'fail', evidence: '冲突' }], gaps: ['冲突'], evidenceOk: true };
    merge.report = makeReport('out/final.html', 100, { status: 'blocked', summary: '归并没有通过' });
    plan.state = 'blocked';
    plan.updatedAt = failTime;
    service.store.save(plan);

    mkdirSync(join(cwd, 'out'), { recursive: true });
    // Case A: 盘上是个重复拼接损坏的 HTML，主对话没写只 present -> 必须拒绝洗白
    const doubleHtml = '<!DOCTYPE html><html><body><h2>第一章总结</h2><p>a</p><h2>第二章结论</h2><p>b</p><h2>第一章总结</h2><p>a</p><h2>第二章结论</h2><p>b</p></body></html>';
    writeFileSync(join(cwd, 'out/final.html'), doubleHtml, 'utf8');
    handlers['tools/result']?.({ name: 'present', args: { files: [{ path: 'out/final.html' }] }, agent: rootAgent }, { ok: true });
    handlers['agent/turn-stopping']?.({ agent: rootAgent, turn: 1 });
    assert.equal(service.store.load(plan.planId).state, 'blocked', '损坏文件+未重修绝不能被 present 洗白');

    // Case B: 哪怕盘上文件健康，只要失败后没重新 write/edit（仅把卡住前原文件 present 出来） -> 仍必须拒绝洗白！
    const cleanHtml = '<!DOCTYPE html><html><body><h1>完整报告</h1><h2>核心结论</h2><p>健康正文内容超过二十字节。</p></body></html>';
    writeFileSync(join(cwd, 'out/final.html'), cleanHtml, 'utf8');
    // 人为将 mtimeMs 对齐到 failTime（失败当刻前的文件）且无 host write 记录
    const { utimesSync } = await import('node:fs');
    utimesSync(join(cwd, 'out/final.html'), new Date(failTime - 500), new Date(failTime - 500));
    handlers['agent/turn-stopping']?.({ agent: rootAgent, turn: 2 });
    assert.equal(service.store.load(plan.planId).state, 'blocked', '未在失败后真实改写的文件不得凭 present 洗白');

    // Case C: 主对话真正调 write 重写了健康文件并 present -> 严格验真通过，且同步校准 M1.verify.passed 与 M1.report.status
    writeFileSync(join(cwd, 'out/final.html'), cleanHtml, 'utf8');
    handlers['tools/result']?.({ name: 'write', args: { file_path: 'out/final.html' }, agent: rootAgent }, { ok: true });
    handlers['agent/turn-stopping']?.({ agent: rootAgent, turn: 3 });

    const reconciled = service.store.load(plan.planId);
    const reconciledMerge = reconciled.nodes.find((n) => n.kind === 'merge');
    assert.equal(reconciled.state, 'done');
    assert.equal(reconciled.reconciledByHost, true);
    assert.equal(reconciledMerge.verify.passed, true, '绝不允许出现 state=done 但 verify.passed=false 的精神分裂');
    assert.equal(reconciledMerge.report.status, 'done');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('I6 materializeLanes 改名/分配车道路径同步更新 acceptance[].check.path 并无缝适配 freshStart 沙盒', () => {
  const plan = createPlan10({
    planId: 'wp-i6-sync',
    task: '完全从零开始，最终输出 out/report.html',
    sessionId: 's-i6',
    cwd: '/tmp/wp-i6',
    freshStart: true,
    triage: { complex: true, reason: '多车道' },
    requirements: [{ id: 'R1', text: '图表' }, { id: 'R2', text: '终检' }],
    packages: [
      pkgDraft({
        title: '网页成品',
        deliverable: 'out/report.html',
        covers: ['R1', 'R2'],
        acceptance: [{ id: '', text: '存在', check: { kind: 'file', path: 'out/report.html', minBytes: 100 } }],
        lanes: [
          laneDraft({ title: '图表', deliverable: 'out/chart.html', covers: ['R1'] }),
          laneDraft({
            title: '终端排版',
            deliverable: 'out/report.html', // 故意与父包撞名，触发 dedupeLaneDeliverable 改为 out/report.L1.2.html
            covers: ['R2'],
            acceptance: [{ id: '', text: '终端存在', check: { kind: 'contains', path: 'out/report.html', text: 'viewport' } }],
          }),
        ],
      }),
    ],
  });

  const l2 = plan.nodes.find((n) => n.id === 'L1.2');
  assert.equal(l2.deliverable, '.workplan-runs/wp-i6-sync/out/report.L1.2.html');
  assert.equal(l2.acceptance[0].check.path, '.workplan-runs/wp-i6-sync/out/report.L1.2.html');
});

test('I7 detectDeliverableCorruption 精准抓出双份 HTML 叠装与损坏 JSON，正常多节网页零误报', () => {
  const healthyHtml = [
    '<!DOCTYPE html><html><head><title>报告</title></head><body>',
    '<h1>总览标题</h1>',
    '<section><h2>一、核心数据口径与背景说明</h2><p>内容一</p></section>',
    '<section><h2>二、三情景概率区间测算详情</h2><p>内容二</p></section>',
    '<section><h2>三、风险信号与失效边界表</h2><p>内容三</p></section>',
    '<section><h2>四、十四日逐日走势跟踪卡片</h2><p>内容四</p></section>',
    '</body></html>',
  ].join('\n');
  assert.equal(detectDeliverableCorruption('out/clean.html', healthyHtml), null);

  // 1) 多 <!DOCTYPE>/<html> 外壳
  assert.match(String(detectDeliverableCorruption('out/dup-shell.html', `${healthyHtml}\n${healthyHtml}`)), /重复拼接/);

  // 2) 单 <html> 外壳但内部主体整组 h2 重复拼接两遍（精确复现 60KB wp-lqhj32-ca5b 损坏）
  const doubleBodyHtml = [
    '<!DOCTYPE html><html><body>',
    '<h1>总览标题</h1>',
    '<section><h2>一、先用大白话说清楚怎么回事</h2><p>段落</p></section>',
    '<section><h2>二、逐日价格区间与概率卡片表</h2><p>卡片</p></section>',
    '<section><h2>一、先用大白话说清楚怎么回事</h2><p>段落2</p></section>',
    '<section><h2>二、逐日价格区间与概率卡片表</h2><p>卡片2</p></section>',
    '</body></html>',
  ].join('\n');
  assert.match(String(detectDeliverableCorruption('out/dup-sections.html', doubleBodyHtml)), /重复出现/);

  // 3) 非法 JSON
  assert.match(String(detectDeliverableCorruption('data/bad.json', '{"broken": ')), /JSON 语法损坏/);
  assert.equal(detectDeliverableCorruption('data/ok.json', '{"ok":true}'), null);
});

test('I8 continueChild 从子会话 turn/end 还原 429/RATE_LIMIT 诊断，背靠背限流绝不误判为 quality_gap', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'wp115-i8-'));
  try {
    const childId = 'child-hot-429';
    const endListeners = [];
    const events = [
      {
        type: 'turn/end',
        seq: 20,
        data: {
          turn: 2,
          reason: {
            kind: 'error',
            error: {
              code: 'RATE_LIMIT',
              status: 429,
              message: '429: meta/muse-ember-1.1:free rate-limited upstream',
            },
          },
        },
      },
    ];
    const subagents = {
      async startActivation() {
        throw new Error('不应重新冷启动');
      },
      async sendMessage(_parent, targetId) {
        assert.equal(targetId, childId);
        queueMicrotask(() => {
          for (const cb of [...endListeners]) {
            cb({
              runId: 'run-2',
              provider: 'spawn',
              parentSessionId: 'root',
              id: childId,
              local: true,
              stopReason: 'error',
              lastAssistantMessage: [],
            });
          }
        });
        return 'msg-2';
      },
      getProvider() {
        return { continuable: true, capabilities: { depthLimit: true, outputSchema: false, agentOptions: false } };
      },
    };
    const sessions = { get: (id) => (id === childId ? { id: childId, snapshotEvents: () => events } : undefined) };
    const ctx = {
      get: (key) => {
        if (key === 'subagents') return subagents;
        if (key === 'sessions') return sessions;
        return undefined;
      },
      on(event, cb) {
        if (event === 'subagent/end') endListeners.push(cb);
        return () => {};
      },
    };
    const executor = createSubagentExecutor10({
      ctx,
      parent: makeAgent('root'),
      capabilities: probeCapabilities(ctx),
      timeoutMs: 10_000,
    });
    const outcome = await executor.continueChild(
      childId,
      {
        id: 'L1.1',
        kind: 'lane',
        title: '热续跑遇到第二次 429',
        goal: '写报告',
        deliverable: 'out/a.md',
        inputs: [],
        acceptance: [],
        quality: [],
        readOnly: false,
        workload: 'medium',
        difficulty: 3,
        effort: 'medium',
        effortWhy: '测试',
        covers: ['R1'],
        dependsOn: [],
        state: 'running',
        attempts: 1,
        maxAttempts: 2,
        repairAttempts: 0,
        maxInlineRepairs: 2,
        nonce: 'ABCDEF12',
      },
      '请继续完成刚才中断的任务',
    );
    assert.equal(outcome.failureKind, 'rate_limit');
    assert.equal(outcome.canContinue, true);
    assert.match(outcome.error ?? '', /RATE_LIMIT/);
    assert.match(outcome.error ?? '', /429/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
