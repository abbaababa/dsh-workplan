// 11.4.0 五大通用革新与信息守恒专项回归测试（覆盖文本/报告类与多模块 TypeScript 代码工程类复杂任务）：
//   T1: 数据流自动拓扑编译器（跨包 dependsOn + 包内车道 dependsOnLanes + 终稿孤立成果自动连线，彻底防抢跑）
//   T2: 「从零开始」意图识别、用户显式路径提取与物理隔离沙盒路径原子重写（保留终稿与用户点名文件）
//   T3: DSH tools.guard 单调防偷看门禁（拦截 read/glob/grep/bash 偷看历史旧文件，放行沙盒/点名/新建与非从零任务）
//   T4: 交付物时间戳防陈旧（mtimeMs）与子代理手填 artifact.bytes 自动校准防误杀
//   T5: 0-Token 全链路 ArtifactManifest 提取（HTML/JSON/CSV/Markdown/TypeScript 导出与导入）并自动注入下游与终审
//   T6: 分层整篇抽样去重（Stratified Whole-Doc Digest）＋ 终稿强制跨产物信息守恒审稿与热返修补齐
//   T7: 父包 covers 自动汇总并行车道需求覆盖，消除无意义纯文本空检查倾倒至终稿
//   T8: JSON 归并自动补全 sources / as_of 元数据 ＋ 归并返修成功干净摘要

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { apply, PLUGIN_VERSION } from '../lib/host.js';
import { createPlan10, detectFreshStart, extractUserReferencedPaths } from '../lib/engine/plan.js';
import { readyNodes } from '../lib/engine/graph.js';
import { verifyNode } from '../lib/engine/verify.js';
import { extractArtifactManifest, formatUpstreamManifestBlock, stratifiedDocumentDigest } from '../lib/engine/manifest.js';
import { analyzeAssemble, planAssemble, writeAssembled } from '../lib/engine/assemble.js';
import { runPlan10 } from '../lib/engine/scheduler.js';
import { Ledger10 } from '../lib/engine/ledger.js';
import { judgeNode } from '../lib/engine/judge.js';
import { ENGINE_VERSION } from '../lib/engine/types.js';
import { fakeCtx, makeAgent, planPayload } from './v11-helpers.mjs';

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
    effortReason: '标准中等难度',
    covers: [],
    steps: ['执行', '核验'],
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
    effortReason: '单路切片',
    covers: [],
    steps: ['处理'],
    dependsOnLanes: [],
    ...overrides,
  };
}

function makeReport(deliverable, bytes, extra = {}) {
  return {
    status: 'done',
    summary: '已完成并写出产物',
    checks: [{ id: 'A1', criterion: '产物存在', result: 'pass', evidence: 'verified' }],
    artifacts: deliverable ? [{ path: deliverable, bytes, sha256: null }] : [],
    commands: [],
    openQuestions: [],
    question: null,
    options: [],
    ...extra,
  };
}

test('T1 通用数据流自动拓扑编译器：大模型全留 dependsOn=[] 时自动连线防终稿抢跑（文档产线 + TS 代码产线）', () => {
  // A) 5 阶段多格式研究/报告产线（复现 P5 漏填 dependsOn 导致第 0 秒抢跑根因）
  const reportPlan = createPlan10({
    task: '从零研究数据并写最终网页报告',
    sessionId: 's-t1-a',
    cwd: '/tmp/wp-t1-a',
    triage: { complex: true, reason: '多阶段产线' },
    requirements: [
      { id: 'R1', text: '底稿与事实数据' },
      { id: 'R2', text: '近期新闻事件' },
      { id: 'R3', text: '综合测算' },
      { id: 'R4', text: '通俗文稿' },
      { id: 'R5', text: '最终网页报告' },
    ],
    packages: [
      pkgDraft({ title: '底稿校验', deliverable: 'data/facts.json', covers: ['R1'], dependsOn: [] }),
      pkgDraft({ title: '新闻补充', deliverable: 'data/news.json', covers: ['R2'], dependsOn: [] }),
      pkgDraft({
        title: '三情景测算',
        inputs: ['data/facts.json', 'data/news.json'],
        deliverable: 'data/calc.json',
        covers: ['R3'],
        dependsOn: [],
      }),
      pkgDraft({
        title: '报告文案撰写',
        inputs: ['data/calc.json'],
        deliverable: 'src/copy.md',
        covers: ['R4'],
        dependsOn: [],
      }),
      pkgDraft({
        title: '最终页面组装',
        inputs: ['data/calc.json', 'src/copy.md'],
        deliverable: 'out/final.html',
        covers: ['R5'],
        dependsOn: [],
      }),
    ],
  });

  const p1 = reportPlan.nodes.find((n) => n.title === '底稿校验');
  const p2 = reportPlan.nodes.find((n) => n.title === '新闻补充');
  const p3 = reportPlan.nodes.find((n) => n.title === '三情景测算');
  const p4 = reportPlan.nodes.find((n) => n.title === '报告文案撰写');
  const p5 = reportPlan.nodes.find((n) => n.title === '最终页面组装');

  assert.equal(ENGINE_VERSION, '11.5.0');
  assert.ok(p3.dependsOn.includes(p1.id));
  assert.ok(p3.dependsOn.includes(p2.id));
  assert.ok(p4.dependsOn.includes(p3.id));
  assert.ok(p5.dependsOn.includes(p3.id));
  assert.ok(p5.dependsOn.includes(p4.id));
  // 孤立无下家的 P1/P2 也应经拓扑或汇节点受控；首波只能调度 P1 与 P2，绝不能让 P5 抢跑
  const wave1Ids = readyNodes(reportPlan.nodes).map((n) => n.id).sort();
  assert.deepEqual(wave1Ids, [p1.id, p2.id].sort());
  assert.equal(wave1Ids.includes(p5.id), false);

  // B) 多模块 TypeScript 代码研发产线（验证包内车道 RAW 自动连线 + 跨包连线）
  const codePlan = createPlan10({
    task: '开发缓存模块并编写测试',
    sessionId: 's-t1-b',
    cwd: '/tmp/wp-t1-b',
    triage: { complex: true, reason: '代码模块化研发' },
    requirements: [
      { id: 'R1', text: '类型与核心实现' },
      { id: 'R2', text: '单元测试' },
    ],
    packages: [
      pkgDraft({
        title: '核心代码开发',
        deliverable: 'src/index.ts',
        taskKind: 'code',
        covers: ['R1'],
        dependsOn: [],
        lanes: [
          laneDraft({
            title: '类型定义',
            deliverable: 'src/cache-types.ts',
            taskKind: 'code',
            covers: ['R1'],
            dependsOnLanes: [],
          }),
          laneDraft({
            title: '缓存实现',
            inputs: ['src/cache-types.ts'],
            deliverable: 'src/cache-store.ts',
            taskKind: 'code',
            covers: ['R1'],
            dependsOnLanes: [],
          }),
        ],
      }),
      pkgDraft({
        title: '集成测试套件',
        inputs: ['src/index.ts'],
        deliverable: 'tests/cache.test.ts',
        taskKind: 'verify',
        covers: ['R2'],
        dependsOn: [],
      }),
    ],
  });

  const laneTypes = codePlan.nodes.find((n) => n.kind === 'lane' && n.deliverable === 'src/cache-types.ts');
  const laneImpl = codePlan.nodes.find((n) => n.kind === 'lane' && n.deliverable === 'src/cache-store.ts');
  const pkgCore = codePlan.nodes.find((n) => n.kind === 'package' && n.title === '核心代码开发');
  const pkgTest = codePlan.nodes.find((n) => n.kind === 'package' && n.title === '集成测试套件');
  assert.ok(laneImpl.dependsOn.includes(laneTypes.id));
  assert.ok(pkgTest.dependsOn.includes(pkgCore.id));
});

test('T2 从零开始意图判定（防问题文本误判）+ 路径抽取（过滤纯小数）+ 隔离沙盒路径重写', () => {
  // 1) 问题含“推翻旧版”，用户选择“在旧版基础上继续改” -> 绝不能误触发 freshStart
  const answeredContinue = '编写分析报告\n\n【用户已确认，必须逐条落实】\nA1. 是否推翻旧版完全从零开始？ → 在旧版基础上继续改';
  assert.equal(
    detectFreshStart(answeredContinue, [{ question: '是否推翻旧版完全从零开始？', answer: '在旧版基础上继续改' }]),
    false,
  );

  // 2) 用户回答“完全从零开始，不参考任何旧文件” -> 准确触发 freshStart
  assert.equal(
    detectFreshStart('写个总结', [{ question: '旧文件如何处理？', answer: '完全从零开始，不参考任何历史旧文件' }]),
    true,
  );

  // 3) 抽取用户显式输入路径：保留真实文件，过滤小数 14.35
  const refs = extractUserReferencedPaths('请按 14.35 元参考价，只读取 data/notes.md 和 src/schema.ts，生成 out/final_report.html。');
  assert.deepEqual(refs.sort(), ['data/notes.md', 'out/final_report.html', 'src/schema.ts'].sort());

  // 4) applyFreshStartSandbox：中间产物即便在任务文本里提过，只要有下游消费仍迁入 .workplan-runs/<planId>/，终稿 out/final_report.html 与用户点名可读输入保留原路径
  const sandboxPlan = createPlan10({
    planId: 'wp-sandbox-001',
    task: '完全从零开始，只读 data/notes.md，经 data/calc.json 最终输出 out/final_report.html',
    sessionId: 's-t2',
    cwd: '/tmp/wp-t2',
    freshStart: true,
    userReferencedPaths: ['data/notes.md', 'data/calc.json', 'out/final_report.html'],
    triage: { complex: true, reason: '多步测试' },
    requirements: [
      { id: 'R1', text: '事实抽取' },
      { id: 'R2', text: '终稿渲染' },
    ],
    packages: [
      pkgDraft({
        title: '中间清洗',
        inputs: ['data/notes.md'],
        deliverable: 'data/calc.json',
        covers: ['R1'],
        goal: '读 data/notes.md 生成 data/calc.json（注意勿改 14.35 版本号）',
        acceptance: [{ id: '', text: '生成计算结果', check: { kind: 'file', path: 'data/calc.json', minBytes: 10 } }],
      }),
      pkgDraft({
        title: '终稿渲染',
        inputs: ['data/calc.json'],
        deliverable: 'out/final_report.html',
        covers: ['R2'],
        dependsOn: [1],
        goal: '读取 data/calc.json 产出 out/final_report.html',
        acceptance: [{ id: '', text: '终稿文件存在', check: { kind: 'file', path: 'out/final_report.html', minBytes: 20 } }],
      }),
    ],
  });

  assert.equal(sandboxPlan.runDir, '.workplan-runs/wp-sandbox-001');
  const pMid = sandboxPlan.nodes.find((n) => n.title === '中间清洗');
  const pEnd = sandboxPlan.nodes.find((n) => n.title === '终稿渲染');
  assert.equal(pMid.deliverable, '.workplan-runs/wp-sandbox-001/data/calc.json');
  assert.deepEqual(pMid.inputs, ['data/notes.md']); // 用户显式点名文件保持原样
  assert.equal(pEnd.deliverable, 'out/final_report.html'); // 终稿留在用户期望目录
  assert.deepEqual(pEnd.inputs, ['.workplan-runs/wp-sandbox-001/data/calc.json']);
  assert.ok(pEnd.goal.includes('.workplan-runs/wp-sandbox-001/data/calc.json'));
});

test('T3 DSH tools.guard 单调防偷看门禁：拦截历史旧文件/目录扫描，放行沙盒/点名/新建与非从零任务', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'wp114-guard-'));
  try {
    mkdirSync(join(cwd, 'data'), { recursive: true });
    mkdirSync(join(cwd, 'out'), { recursive: true });
    const oldBaseline = join(cwd, 'data/old_baseline.json');
    const oldReport = join(cwd, 'out/final_report.html');
    const userNote = join(cwd, 'data/notes.md');
    writeFileSync(oldBaseline, '{"trap":999999}\n', 'utf8');
    writeFileSync(oldReport, '<html>OLD_REPORT_999999</html>\n', 'utf8');
    writeFileSync(userNote, '# 用户白名单输入\n最新口径 2026-12-13\n', 'utf8');

    // 将 old_baseline.json 与 old out/final_report.html 设成昨天时间戳
    const yesterday = new Date(Date.now() - 86_400_000);
    utimesSync(oldBaseline, yesterday, yesterday);
    utimesSync(oldReport, yesterday, yesterday);
    utimesSync(userNote, yesterday, yesterday);

    const registeredGuards = [];
    const customPlanJson = planPayload({
      packages: [
        {
          title: '从零直出终稿',
          goal: '读取 data/notes.md 并写出全新 out/final_report.html',
          deliverable: 'out/final_report.html',
          readOnly: false,
          taskKind: 'doc',
          workload: 'medium',
          difficulty: 3,
          effort: 'medium',
          effortWhy: '汇总输出',
          covers: ['R1'],
          mergeCovers: [],
          inputs: ['data/notes.md'],
          acceptance: [{ text: '终稿存在', check: { kind: 'file', path: 'out/final_report.html', minBytes: 10 } }],
          quality: [],
          steps: ['生成终稿'],
          dependsOn: [],
          lanes: [],
        },
      ],
    });

    const guardResults = {};
    let createdPlanId = '';
    const baseCtx = fakeCtx(cwd, { planJson: customPlanJson });
    const runMockGuardSubagent = async (req) => {
      await Promise.resolve();
      const brief = req.prompt?.[0]?.text ?? '';
      const childAgent = {
        id: 'child-1',
        session: { id: 'child-guard-sess-1', header: { cwd, parentSession: 'session-root', origin: 'subagent' } },
      };
      const guardFn = registeredGuards[0];
      assert.equal(typeof guardFn, 'function');

      guardResults.readOldData = guardFn({ name: 'read', arguments: { file_path: 'data/old_baseline.json' }, agent: childAgent });
      guardResults.readOldDeliverableBeforeWrite = guardFn({ name: 'read', arguments: { file_path: 'out/final_report.html' }, agent: childAgent });
      guardResults.globRoot = guardFn({ name: 'glob', arguments: { pattern: '*.json' }, agent: childAgent });
      guardResults.grepOldDir = guardFn({ name: 'grep', arguments: { pattern: '999999', path: 'data' }, agent: childAgent });
      guardResults.bashCatOld = guardFn({ name: 'bash', arguments: { command: 'cat data/old_baseline.json' }, agent: childAgent });
      guardResults.bashLs = guardFn({ name: 'bash', arguments: { command: 'ls -la' }, agent: childAgent });
      guardResults.bashMkdir = guardFn({ name: 'bash', arguments: { command: 'mkdir -p out/sub' }, agent: childAgent });
      guardResults.readUserRef = guardFn({ name: 'read', arguments: { file_path: 'data/notes.md' }, agent: childAgent });

      const sandboxRel = `.workplan-runs/${createdPlanId}/scratch.json`;
      mkdirSync(join(cwd, `.workplan-runs/${createdPlanId}`), { recursive: true });
      writeFileSync(join(cwd, sandboxRel), '{"fresh":true}\n', 'utf8');
      guardResults.readSandbox = guardFn({ name: 'read', arguments: { file_path: sandboxRel }, agent: childAgent });

      // 写出全新终稿后，再读该终稿应当被放行
      const outAbs = join(cwd, 'out/final_report.html');
      writeFileSync(outAbs, '<html>FRESH_NEW_REPORT_2026-12-13</html>\n', 'utf8');
      guardResults.readFreshDeliverableAfterWrite = guardFn({ name: 'read', arguments: { file_path: 'out/final_report.html' }, agent: childAgent });

      const nonce = /"nonce":"([A-F0-9]+)"/.exec(brief)?.[1] ?? /【暗号】([A-F0-9]+)/.exec(brief)?.[1] ?? '';
      return {
        output: [
          {
            type: 'text',
            text: JSON.stringify({
              status: 'done',
              summary: '已从零写出全新报告',
              checks: [{ id: 'A1', result: 'pass', evidence: 'fresh write' }],
              artifacts: [{ path: 'out/final_report.html', bytes: statSync(outAbs).size, sha256: null }],
              commands: [],
              facts: {},
              openQuestions: [],
              nonce,
            }),
          },
        ],
        stopReason: 'completed',
      };
    };

    const ctx = {
      ...baseCtx,
      tools: {
        ...baseCtx.tools,
        guard(fn) {
          registeredGuards.push(fn);
          return () => {};
        },
      },
      get(key) {
        if (key === 'subagents') {
          return {
            async startActivation(req) {
              return {
                childId: 'child-guard-sess-1',
                result: runMockGuardSubagent(req),
                dispose: async () => {},
              };
            },
            capacityOf: () => ({ running: 0, limit: 4 }),
          };
        }
        return baseCtx.get(key);
      },
    };

    const service = apply(ctx, { storeDir: join(cwd, '.store'), judge: false });
    const agent = makeAgent(cwd);
    const planRes = await service.planTask({
      sessionId: 'session-root',
      agent,
      task: '完全从零开始，不参考任何历史旧文件，仅读取 data/notes.md 并生成 out/final_report.html',
      mode: 'force',
    });
    assert.equal(planRes.decision, 'plan');
    assert.equal(planRes.plan.freshStart, true);
    createdPlanId = planRes.plan.planId;

    const runRes = await service.runPlanFor({ sessionId: 'session-root', planId: createdPlanId, agent, mode: 'wait' });
    assert.equal(runRes.state, 'done');

    assert.match(String(guardResults.readOldData), /隔离门禁拦截/);
    assert.match(String(guardResults.readOldDeliverableBeforeWrite), /隔离门禁拦截/);
    assert.match(String(guardResults.globRoot), /隔离门禁拦截/);
    assert.match(String(guardResults.grepOldDir), /隔离门禁拦截/);
    assert.match(String(guardResults.bashCatOld), /隔离门禁拦截/);
    assert.match(String(guardResults.bashLs), /隔离门禁拦截/);
    assert.equal(guardResults.bashMkdir, undefined);
    assert.equal(guardResults.readUserRef, undefined);
    assert.equal(guardResults.readSandbox, undefined);
    assert.equal(guardResults.readFreshDeliverableAfterWrite, undefined);

    // 非从零任务：门禁不应拦截读取 data/old_baseline.json
    const planNormal = await service.planTask({
      sessionId: 'session-normal',
      agent: makeAgent(cwd),
      task: '基于现有文件 data/old_baseline.json 生成一份新版汇总到 out/final_report.html',
      mode: 'force',
    });
    assert.equal(Boolean(planNormal.plan.freshStart), false);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('T4 核验防陈旧与容错：freshStart 拦截未重写的历史旧文件 + 子代理手填错误 bytes 自动校准不误杀', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'wp114-verify-'));
  try {
    mkdirSync(join(cwd, 'out'), { recursive: true });
    const target = join(cwd, 'out/report.html');
    const content = '<html><body><h1>New Fresh Content</h1><p>足以通过最小体积校验的正文内容</p></body></html>';
    writeFileSync(target, content, 'utf8');
    const realBytes = statSync(target).size;

    const planCreatedAt = Date.now();
    const yesterday = new Date(planCreatedAt - 86_400_000);
    utimesSync(target, yesterday, yesterday);

    const node = {
      id: 'P1',
      kind: 'package',
      parentId: null,
      title: '生成终稿',
      goal: '写出终稿',
      inputs: [],
      deliverable: 'out/report.html',
      acceptance: [{ id: 'A1', text: '存在', check: { kind: 'file', path: 'out/report.html', minBytes: 20 } }],
      quality: [],
      dependsOn: [],
      readOnly: false,
      workload: 'medium',
      taskKind: 'doc',
      steps: [],
      effort: 'medium',
      effortReason: '',
      effortSource: 'model',
      budget: { maxTokens: 10_000, reserveTokens: 0, reserved: 0, used: 0, estimated: 0, requests: 0, cacheRead: 0, cacheWrite: 0 },
      state: 'running',
      attempts: 1,
      repairs: 0,
      startedAt: planCreatedAt + 100,
      finishedAt: null,
      report: null,
      verify: null,
      failure: null,
      nonce: 'N1',
    };

    // 1) 未覆盖重写时，mtimeMs 为昨天 -> 被 freshStart 时间戳卡点拒收
    const staleVerdict = verifyNode(node, makeReport('out/report.html', realBytes), {
      cwd,
      freshStart: true,
      planCreatedAt,
    });
    assert.equal(staleVerdict.passed, false);
    assert.ok(staleVerdict.gaps.some((g) => g.includes('历史旧文件')));

    // 2) 新鲜覆写且子代理手填错误 bytes=12 -> 自动校准为磁盘真实字节数并放行
    const nowTime = new Date(planCreatedAt + 500);
    utimesSync(target, nowTime, nowTime);
    const wrongByteReport = makeReport('out/report.html', 12);
    const freshVerdict = verifyNode(node, wrongByteReport, {
      cwd,
      freshStart: true,
      planCreatedAt,
    });
    assert.equal(freshVerdict.passed, true);
    assert.equal(wrongByteReport.artifacts[0].bytes, realBytes);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('T5 0-Token ArtifactManifest 全域提取（HTML/JSON/CSV/Markdown/TypeScript）并自动注入下游 brief 与终审', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'wp114-manifest-'));
  try {
    mkdirSync(join(cwd, 'src'), { recursive: true });
    mkdirSync(join(cwd, 'data'), { recursive: true });
    writeFileSync(
      join(cwd, 'src/cache.ts'),
      [
        "import type { CacheConfig } from './types.js';",
        'export interface CacheEntry { key: string; value: unknown; }',
        'export function createCacheStore(cfg: CacheConfig): Map<string, CacheEntry> { return new Map(); }',
        'export const DEFAULT_TTL = 60_000;',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      join(cwd, 'data/events.json'),
      JSON.stringify({ as_of: '2026-12-13', items: [{ date: '2026-12-10' }, { date: '2026-12-13' }] }),
      'utf8',
    );

    const tsNode = { id: 'P1', kind: 'package', title: '缓存源码', deliverable: 'src/cache.ts', parentId: null, goal: '', inputs: [], acceptance: [], quality: [], dependsOn: [], readOnly: false, workload: 'small', taskKind: 'code', steps: [], effort: 'low', effortReason: '', effortSource: 'model', budget: { maxTokens: 1, reserveTokens: 0, reserved: 0, used: 0, estimated: 0, requests: 0, cacheRead: 0, cacheWrite: 0 }, state: 'done', attempts: 1, repairs: 0, startedAt: 1, finishedAt: 2, report: null, verify: null, failure: null, nonce: 'A' };
    const tsManifest = extractArtifactManifest(tsNode, makeReport('src/cache.ts', 180), cwd);
    assert.equal(tsManifest.kind, 'code');
    assert.ok(tsManifest.headings.some((h) => h.includes('CacheEntry')));
    assert.ok(tsManifest.headings.some((h) => h.includes('createCacheStore')));
    assert.ok(tsManifest.keyMetrics.some((m) => m.includes('代码行=4')));

    const jsonNode = { ...tsNode, id: 'P2', title: '新闻事件表', deliverable: 'data/events.json', taskKind: 'data' };
    const jsonManifest = extractArtifactManifest(jsonNode, makeReport('data/events.json', 80), cwd);
    assert.equal(jsonManifest.kind, 'json');
    assert.deepEqual(jsonManifest.topKeys, ['as_of', 'items']);
    assert.equal(jsonManifest.itemCount, 2);
    assert.ok(jsonManifest.dates.includes('2026-12-13'));

    // 全流程验证：P1 完成后自动提取 manifest，P2（终稿汇节点）的 brief 与 judge prompt 均自动收到上游清单
    const planJson = planPayload({
      requirements: [
        { id: 'R1', text: '生成最新新闻 JSON' },
        { id: 'R2', text: '汇总并引用最新日期' },
      ],
      packages: [
        {
          title: '采集新闻数据',
          goal: '产出 data/news_fresh.json',
          deliverable: 'data/news_fresh.json',
          readOnly: false,
          taskKind: 'data',
          workload: 'small',
          difficulty: 2,
          effort: 'low',
          effortWhy: '单路采集',
          covers: ['R1'],
          mergeCovers: [],
          inputs: [],
          acceptance: [{ text: '文件存在', check: { kind: 'file', path: 'data/news_fresh.json', minBytes: 10 } }],
          quality: [],
          steps: ['写出'],
          dependsOn: [],
          lanes: [],
        },
        {
          title: '终稿合成',
          goal: '合成 out/summary.html',
          deliverable: 'out/summary.html',
          readOnly: false,
          taskKind: 'doc',
          workload: 'medium',
          difficulty: 3,
          effort: 'high',
          effortWhy: '终稿综合',
          covers: ['R2'],
          mergeCovers: [],
          inputs: ['data/news_fresh.json'],
          acceptance: [{ text: '网页存在', check: { kind: 'file', path: 'out/summary.html', minBytes: 10 } }],
          quality: [],
          steps: ['汇总'],
          dependsOn: [1],
          lanes: [],
        },
      ],
    });

    const ctx = fakeCtx(cwd, {
      planJson,
      subagent: async (brief) => {
        const nonce = /"nonce":"([A-F0-9]+)"/.exec(brief)?.[1] ?? /【暗号】([A-F0-9]+)/.exec(brief)?.[1] ?? '';
        if (brief.includes('【你的子任务】P1')) {
          const out = join(cwd, 'data/news_fresh.json');
          writeFileSync(out, JSON.stringify({ as_of: '2026-12-13', events: ['12-10发布', '12-13最新进展'] }), 'utf8');
          return {
            output: [{ type: 'text', text: JSON.stringify({ ...makeReport('data/news_fresh.json', statSync(out).size), nonce }) }],
            stopReason: 'completed',
          };
        }
        const htmlOut = join(cwd, 'out/summary.html');
        mkdirSync(dirname(htmlOut), { recursive: true });
        writeFileSync(htmlOut, '<html><body><h1>汇总</h1><p>覆盖 2026-12-13 最新进展。</p></body></html>', 'utf8');
        return {
          output: [{ type: 'text', text: JSON.stringify({ ...makeReport('out/summary.html', statSync(htmlOut).size), nonce }) }],
          stopReason: 'completed',
        };
      },
    });
    const service = apply(ctx, { storeDir: join(cwd, '.store') });
    const agent = makeAgent(cwd);
    const created = await service.planTask({ sessionId: 'session-root', agent, task: '分步汇总最新进展并产出终稿', mode: 'force' });
    const res = await service.runPlanFor({ sessionId: 'session-root', planId: created.plan.planId, agent, mode: 'wait' });
    assert.equal(res.state, 'done');

    // 下游 P2 的简报含【前置依赖成果清单】，且独立评审提示含【上游新鲜成果总清单】
    assert.equal(ctx.subagentRequests.length, 2);
    const p2Brief = ctx.subagentRequests[1].prompt[0].text;
    assert.ok(p2Brief.includes('【前置依赖成果清单'));
    assert.ok(p2Brief.includes('data/news_fresh.json'));
    assert.ok(p2Brief.includes('2026-12-13'));

    const judgePrompts = ctx.prompts.filter((p) => p.includes('独立评审'));
    assert.ok(judgePrompts.some((p) => p.includes('【上游新鲜成果总清单') && p.includes('2026-12-13')));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('T6 分层整篇抽样去重（保留中段唯一最新章节）＋ 终稿强制信息守恒审稿打回并热返修补齐', async () => {
  // 1) 制造含 80 条重复卡片模块 + 中段唯一最新事件 + 结尾核心结论的超长 HTML (> 6,500 字符)
  const repeatedCards = Array.from({ length: 80 }, (_, i) =>
    `<div class="card"><h3>常规历史记录条目 #${i + 1}</h3><p>结构完全一致的常规巡检说明文本段落内容用于测试模板去重机制。</p></div>`,
  ).join('\n');
  const html = [
    '<!DOCTYPE html><html><body>',
    '<h1>年度综合研究主报告</h1>',
    '<section><h2>第一章：背景与基础设定</h2><p>起始基准设定与前置说明文本。</p></section>',
    repeatedCards,
    '<section><h2>第五章：2026-12-13 突发重大公告复盘</h2><p>独家核心增量事件：2026-12-13 完成关键升级并发布新版指标 18.42%。</p></section>',
    '<section><h2>终章：总体结论与可执行清单</h2><p>综合全篇各章节，最终给出确定性执行结论。</p></section>',
    '</body></html>',
  ].join('\n');
  assert.ok(html.length > 6_500);

  const digest = stratifiedDocumentDigest('out/report.html', html, 6_000);
  assert.ok(digest.length <= 6_000);
  assert.ok(digest.includes('同构序列块'));
  assert.ok(digest.includes('2026-12-13 突发重大公告复盘'));
  assert.ok(digest.includes('总体结论与可执行清单'));

  // 2) runPlan10：终稿汇节点哪怕 effort=low 仍强制走 judge；首次遗漏被裁判打回，第 2 次带着缺口热返修补齐后通过
  const cwd = mkdtempSync(join(tmpdir(), 'wp114-final-repair-'));
  try {
    mkdirSync(join(cwd, 'out'), { recursive: true });
    const plan = createPlan10({
      task: '采集后汇总终稿',
      sessionId: 's-t6',
      cwd,
      qualityMode: 'balanced',
      economyMode: false,
      triage: { complex: true, reason: '测试终稿严审' },
      requirements: [{ id: 'R1', text: '采集' }, { id: 'R2', text: '汇总' }],
      packages: [
        pkgDraft({ title: '采集上游', deliverable: 'out/up.json', covers: ['R1'], effort: 'low' }),
        pkgDraft({
          title: '终稿汇编',
          inputs: ['out/up.json'],
          deliverable: 'out/final.html',
          covers: ['R2'],
          dependsOn: [1],
          effort: 'low',
        }),
      ],
    });

    const p2Node = plan.nodes.find((n) => n.title === '终稿汇编');
    let p2Attempts = 0;
    const judgeCalls = [];

    const summary = await runPlan10(plan, {
      ledger: new Ledger10(plan),
      capacity: 1,
      maxAttempts: 2,
      deliverableGaps: () => [],
      onNodeCompleted: (node) => {
        if (node.report) {
          const m = extractArtifactManifest(node, node.report, cwd);
          if (m) node.manifest = m;
        }
      },
      executor: {
        async run(node, brief) {
          if (node.id === 'P1') {
            const p = join(cwd, 'out/up.json');
            writeFileSync(p, JSON.stringify({ as_of: '2026-12-13', event: '关键升级' }), 'utf8');
            return { report: makeReport('out/up.json', statSync(p).size), usage: { inputTokens: 10, outputTokens: 10 } };
          }
          p2Attempts += 1;
          const p = join(cwd, 'out/final.html');
          if (p2Attempts === 1) {
            writeFileSync(p, '<html><body><h1>终稿 v1（仅包含旧闻内容，未整合最新进展）</h1></body></html>', 'utf8');
          } else {
            assert.ok(brief.includes('2026-12-13'));
            writeFileSync(p, '<html><body><h1>终稿 v2</h1><p>已补齐 2026-12-13 关键升级。</p></body></html>', 'utf8');
          }
          return { report: makeReport('out/final.html', statSync(p).size), usage: { inputTokens: 10, outputTokens: 10 } };
        },
      },
      verify: {
        verify: () => ({ passed: true, checks: [], gaps: [], evidenceOk: true }),
      },
      judge: {
        async judge(node, report, _vp, isFinal) {
          judgeCalls.push({ nodeId: node.id, isFinal });
          const text = readFileSync(join(cwd, node.deliverable), 'utf8');
          if (!text.includes('2026-12-13')) {
            return {
              passed: false,
              gaps: ['遗漏上游 out/up.json 中的 2026-12-13 关键升级事件'],
              reason: '终稿遗漏上游关键新鲜内容',
            };
          }
          return { passed: true, gaps: [], reason: '信息守恒通过' };
        },
      },
      merge: async (_m, pkg) => ({
        ok: true,
        coverage: [],
        conflicts: [],
        gaps: [],
        report: makeReport(pkg.deliverable, 100),
      }),
    });

    assert.equal(summary.state, 'done');
    assert.equal(p2Attempts, 2);
    assert.equal(judgeCalls.some((c) => c.nodeId === p2Node.id && c.isFinal === true), true);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('T7 rollupPackageCovers 自动将并行车道 covers 汇总回父包，不再往终稿包倾倒空检查', () => {
  const plan = createPlan10({
    task: '并行生成 10 份报告并做最终索引',
    sessionId: 's-t7',
    cwd: '/tmp/wp-t7',
    triage: { complex: true, reason: '多路并发' },
    requirements: [
      { id: 'R1', text: '子域一' },
      { id: 'R2', text: '子域二' },
      { id: 'R3', text: '子域三' },
      { id: 'R4', text: '总览索引' },
    ],
    packages: [
      pkgDraft({
        title: '并发子模块',
        deliverable: 'out/modules.md',
        covers: [], // 大模型常把 covers 只写在 lanes 上，父包留空
        dependsOn: [],
        lanes: [
          laneDraft({ title: '模块1', deliverable: 'out/m1.md', covers: ['R1'] }),
          laneDraft({ title: '模块2', deliverable: 'out/m2.md', covers: ['R2'] }),
          laneDraft({ title: '模块3', deliverable: 'out/m3.md', covers: ['R3'] }),
        ],
      }),
      pkgDraft({
        title: '最终汇总索引',
        inputs: ['out/modules.md'],
        deliverable: 'out/index.md',
        covers: ['R4'],
        dependsOn: [1],
      }),
    ],
  });

  const p1 = plan.nodes.find((n) => n.id === 'P1');
  const p2 = plan.nodes.find((n) => n.id === 'P2');
  assert.deepEqual([...p1.covers].sort(), ['R1', 'R2', 'R3']);
  assert.equal(p2.acceptance.some((a) => a.text.includes('已落实：子域')), false);
  assert.equal(plan.notes.some((n) => n.includes('模型漏覆盖')), false);
});

test('T8 0-Token JSON 归并自动补全 sources/as_of 元数据 ＋ 归并返修成功摘要不再残留“归并没有通过”前缀', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'wp114-assemble-'));
  try {
    mkdirSync(join(cwd, 'lanes'), { recursive: true });
    writeFileSync(join(cwd, 'lanes/a.json'), JSON.stringify({ as_of: '2026-12-10', score: 80 }), 'utf8');
    writeFileSync(join(cwd, 'lanes/b.json'), JSON.stringify({ as_of: '2026-12-13', rating: 'A' }), 'utf8');

    const mNode = {
      id: 'P1.M1',
      kind: 'merge',
      parentId: 'P1',
      title: '汇总 JSON',
      goal: '合并结果',
      inputs: ['L1.1', 'L1.2'],
      deliverable: 'out/bundle.json',
      acceptance: [{ id: 'A1', text: '包含元字段', check: { kind: 'json_keys', path: 'out/bundle.json', keys: ['as_of', 'sources', 'score', 'rating'] } }],
      quality: [],
      dependsOn: ['L1.1', 'L1.2'],
      readOnly: false,
      workload: 'small',
      taskKind: 'mixed',
      steps: [],
      effort: 'low',
      effortReason: '',
      effortSource: 'model',
      budget: { maxTokens: 0, reserveTokens: 0, reserved: 0, used: 0, estimated: 0, requests: 0, cacheRead: 0, cacheWrite: 0 },
      state: 'ready',
      attempts: 0,
      repairs: 0,
      startedAt: null,
      finishedAt: null,
      report: null,
      verify: null,
      failure: null,
      nonce: 'M1',
    };
    const lanes = [
      { ...mNode, id: 'L1.1', kind: 'lane', deliverable: 'lanes/a.json' },
      { ...mNode, id: 'L1.2', kind: 'lane', deliverable: 'lanes/b.json' },
    ];
    const reports = new Map([
      ['L1.1', makeReport('lanes/a.json', statSync(join(cwd, 'lanes/a.json')).size)],
      ['L1.2', makeReport('lanes/b.json', statSync(join(cwd, 'lanes/b.json')).size)],
    ]);

    const analysis = analyzeAssemble(mNode, lanes, reports, cwd);
    const plan = planAssemble(analysis, 'auto');
    const assembled = writeAssembled(analysis, mNode, cwd, plan.mode, plan.reason);
    assert.equal(assembled.ok, true);
    const mergedJson = JSON.parse(readFileSync(join(cwd, 'out/bundle.json'), 'utf8'));
    assert.equal(mergedJson.as_of, '2026-12-13');
    assert.deepEqual(mergedJson.sources, ['lanes/a.json', 'lanes/b.json']);

    // 校验 runMergeRepairPass 返修成功后的 summary 不残留 "归并没有通过：" 前缀
    const repairPlan = createPlan10({
      task: '并行后轻量返修汇总',
      sessionId: 's-t8-repair',
      cwd,
      triage: { complex: true, reason: '并发归并' },
      requirements: [{ id: 'R1', text: '汇总存在' }],
      packages: [
        pkgDraft({
          title: '并发任务',
          deliverable: 'out/repaired.md',
          covers: ['R1'],
          mergeCovers: ['R1'],
          lanes: [
            laneDraft({ title: '路A', deliverable: 'lanes/r1.md', covers: ['R1'] }),
            laneDraft({ title: '路B', deliverable: 'lanes/r2.md', covers: ['R1'] }),
          ],
        }),
      ],
    });
    const mergeNode = repairPlan.nodes.find((n) => n.kind === 'merge');
    mergeNode.acceptance = [{ id: 'A1', text: '包含总标题', check: { kind: 'contains', path: 'out/repaired.md', text: '总标题' } }];

    const repairSummary = await runPlan10(repairPlan, {
      ledger: new Ledger10(repairPlan),
      capacity: 2,
      deliverableGaps: () => [],
      executor: {
        async run(node) {
          if (node.kind === 'lane') {
            const p = join(cwd, node.deliverable);
            writeFileSync(p, `片段 ${node.id}\n`, 'utf8');
            return { report: makeReport(node.deliverable, statSync(p).size), usage: { inputTokens: 1, outputTokens: 1 } };
          }
          // 轻量归并返修路径写入修复后终稿
          const mp = join(cwd, mergeNode.deliverable);
          writeFileSync(mp, '# 总标题\n已完成两路片段补齐整合。\n', 'utf8');
          return { report: makeReport(mergeNode.deliverable, statSync(mp).size), usage: { inputTokens: 1, outputTokens: 1 } };
        },
      },
      verify: {
        verify: () => ({ passed: true, checks: [], gaps: [], evidenceOk: true }),
      },
      merge: async () => {
        const mp = join(cwd, mergeNode.deliverable);
        writeFileSync(mp, '缺失标题的初版合并内容\n', 'utf8');
        return {
          ok: false,
          coverage: [{ id: 'R1', ok: true, evidence: 'ok' }],
          conflicts: [],
          gaps: ['A1 包含总标题 未匹配'],
          report: makeReport(mergeNode.deliverable, statSync(mp).size, { summary: '归并没有通过：缺失标题' }),
        };
      },
    });
    assert.equal(repairSummary.state, 'done');
    assert.equal(mergeNode.report.summary.startsWith('归并没有通过'), false);
    assert.ok(mergeNode.report.summary.includes('已补齐并通过全部核验'));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
