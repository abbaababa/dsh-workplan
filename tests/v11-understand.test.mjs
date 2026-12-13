// 11.2.0 阶段一：两阶段 EVI 深度理解、零 token 工作区侦察、语义去重与惰性蓝图单元测试。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  dedupeQuestions,
  detectTemporalFacts,
  reconWorkspace,
} from '../lib/engine/understand.js';
import { assembleHtmlChunks } from '../lib/engine/assemble.js';
import { createPlan10 } from '../lib/engine/plan.js';
import { Ledger10 } from '../lib/engine/ledger.js';
import { runPlan10 } from '../lib/engine/scheduler.js';
import { WorkplanService10 } from '../lib/engine/service.js';
import { fakeCtx, makeAgent, planPayload } from './v11-helpers.mjs';

test('EVI 创新 1：reconWorkspace 零 token 快速扫描目录、package.json 与已有产物并跳过敏感隐藏目录', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp-recon-'));
  try {
    mkdirSync(join(dir, '.git'), { recursive: true });
    mkdirSync(join(dir, 'node_modules/lodash'), { recursive: true });
    mkdirSync(join(dir, 'src'), { recursive: true });
    mkdirSync(join(dir, 'out'), { recursive: true });
    writeFileSync(join(dir, '.secret'), 'hidden', 'utf8');
    writeFileSync(join(dir, 'notes.md'), '已有背景笔记', 'utf8');
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'demo-app', type: 'module', scripts: { test: 'node --test' } }),
      'utf8',
    );
    writeFileSync(join(dir, 'out/old-report.html'), '<html></html>', 'utf8');

    const summary = reconWorkspace(dir, '结合 notes.md 分析数据');
    assert.ok(summary.includes('notes.md'));
    assert.ok(summary.includes('文件预览（notes.md）：已有背景笔记'));
    assert.ok(summary.includes('src/'));
    assert.ok(summary.includes('demo-app'));
    assert.ok(summary.includes('out/ 已有：old-report.html'));
    assert.equal(summary.includes('.git'), false);
    assert.equal(summary.includes('node_modules'), false);
    assert.equal(summary.includes('.secret'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('EVI 创新 2：detectTemporalFacts 仅提供客观时间线索 + dedupeQuestions 语义去重杜绝撞车提问', () => {
  const now = Date.UTC(2026, 11, 13);
  const clues = detectTemporalFacts('分析 002555 从 2026-12-14 到 2026-12-31 的每个交易日走势', now);
  assert.equal(clues.length, 1);
  assert.match(clues[0], /2026-12-14 至 2026-12-31/);
  assert.match(clues[0], /客观时间事实/);

  const deduped = dedupeQuestions([
    {
      id: 'q1',
      question: '12-14至12-31均为未来日期、实际价格不可得，采用哪种预测口径与精细度？',
      whyMatters: '决定输出是三情景区间+概率还是单路径推演',
      options: ['三情景区间+概率（推荐）', '仅最可能情景'],
      default: '三情景区间+概率（推荐）',
    },
    {
      id: 'q2',
      question: '12-14至12-31均为未来日期、实际价格不可得，预测采用哪种口径与精细度？',
      options: ['三情景区间'],
      default: '三情景区间',
    },
    {
      id: 'q3',
      question: '您目前是否已持有该股票，更偏短线操作还是中线防守？',
      whyMatters: '直接决定买卖建议里的仓位与止损文案写法',
      options: ['暂未持仓（推荐）', '已持仓'],
      default: '暂未持仓（推荐）',
    },
  ]);

  assert.equal(deduped.length, 2, '高度重合的两个未来日期题必须被语义合并为一题');
  assert.equal(deduped[0].id, 'q1');
  assert.equal(deduped[1].id, 'q3');
});

test('EVI 创新 3：两阶段惰性蓝图 —— 阶段一有疑问时绝不提前浪费草图 Token，答完后一次画终稿并传 detail', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'wp-lazy-evi-'));
  try {
    writeFileSync(join(cwd, 'existing-data.csv'), 'date,close\n2026-12-11,15.2\n', 'utf8');
    let seenAskRequest = null;

    const ctx = fakeCtx(cwd, {
      understandJson: JSON.stringify({
        intent: '生成三七互娱2026年12月未来交易日iPhone可读分析报告',
        understanding: '用户想用零基础能看懂的语言，了解三七互娱到年底前每个交易日的可能走势与对应操作区间。',
        assumptions: ['按2026-12-11真实收盘为起点'],
        questions: [
          {
            id: 'q1',
            question: '您目前是否已持股、更偏保守还是稳健进取？',
            whyMatters: '这会直接改变报告里买卖参考价和风险提醒的语气与重点。',
            options: ['暂未持股，想找安全买点（推荐）', '已持股，关注止盈止损'],
            default: '暂未持股，想找安全买点（推荐）',
          },
          {
            id: 'q2',
            question: '未来交易日尚未发生，希望怎样展示每天走势与概率？',
            whyMatters: '决定每个交易日只给单一猜想价格，还是给乐观/中性/悲观三档区间与概率。',
            options: ['三情景价格区间+概率+大白话解读（推荐）', '只看最可能的一条路径'],
            default: '三情景价格区间+概率+大白话解读（推荐）',
          },
        ],
      }),
      planJson: planPayload({
        requirements: [
          { id: 'R1', text: '历史数据收集' },
          { id: 'R2', text: '三情景推演HTML报告' },
        ],
        packages: [
          {
            title: '三七互娱报告',
            goal: '生成完整HTML报告',
            deliverable: 'out/report.html',
            readOnly: false,
            taskKind: 'doc',
            workload: 'medium',
            difficulty: 3,
            effort: 'medium',
            effortWhy: '汇总与排版',
            covers: ['R1', 'R2'],
            inputs: [],
            acceptance: [{ text: '报告存在', check: { kind: 'file', path: 'out/report.html', minBytes: 10 } }],
            quality: [],
            steps: ['收集与推演', '汇总报告'],
            dependsOn: [],
            lanes: [
              {
                title: '行情采集',
                goal: '采集历史收盘数据',
                deliverable: 'out/data.json',
                readOnly: true,
                taskKind: 'data',
                workload: 'small',
                difficulty: 1,
                effort: 'low',
                effortWhy: '简单查询',
                covers: ['R1'],
                inputs: [],
                acceptance: [{ text: '数据核对通过' }],
                quality: [],
                steps: ['查收盘'],
              },
              {
                title: 'HTML渲染',
                goal: '输出单文件报告',
                deliverable: 'out/report.html',
                readOnly: false,
                taskKind: 'doc',
                workload: 'medium',
                difficulty: 3,
                effort: 'high',
                effortWhy: '交互排版与通俗解读',
                covers: ['R2'],
                inputs: [],
                acceptance: [{ text: '报告存在', check: { kind: 'file', path: 'out/report.html', minBytes: 10 } }],
                quality: [],
                steps: ['渲染页面'],
              },
            ],
          },
        ],
      }),
      ask: async (request) => {
        seenAskRequest = request;
        return {
          answers: [
            { id: 'q1', selected: ['暂未持股，想找安全买点（推荐）'] },
            { id: 'q2', selected: ['三情景价格区间+概率+大白话解读（推荐）'] },
          ],
        };
      },
    });

    const service = new WorkplanService10(ctx, { autoRun: false }, join(cwd, '.store'));
    const agent = makeAgent(cwd);
    const decision = await service.planTask({
      sessionId: 's-lazy',
      agent,
      task: '分析002555三七互娱2026-12-14到12-31走势并给iPhone报告',
      mode: 'force',
    });

    assert.ok(decision.plan);
    assert.equal(decision.plan.state, 'awaiting-confirm');
    assert.equal(decision.plan.blueprintPending, true, '必须启用惰性蓝图标记');
    assert.ok(decision.plan.deepUnderstanding?.includes('零基础'));
    assert.ok(decision.plan.workspaceRecon?.includes('existing-data.csv'));

    // 关键验证：阶段一提问必须把工作区现状喂给大模型，且此时绝不能提前调用任务规划器画作废草图！
    const understandPrompts = ctx.prompts.filter((p) => p.includes('任务理解与需求澄清专家'));
    const plannerPromptsBeforeAnswer = ctx.prompts.filter((p) => p.includes('任务规划器'));
    assert.equal(understandPrompts.length, 1);
    assert.ok(understandPrompts[0].includes('existing-data.csv'));
    assert.ok(understandPrompts[0].includes('客观时间事实'));
    assert.equal(plannerPromptsBeforeAnswer.length, 0, '答复前绝不能提前浪费 token 画第一版草图');

    // 答复后一次性进入阶段二画出终稿蓝图，并把 whyMatters 注入原生问答卡 detail
    const asked = await service.askClarifications({
      sessionId: 's-lazy',
      planId: decision.plan.planId,
      agent,
      autoRun: false,
    });
    assert.equal(asked.ok, true);
    assert.equal(seenAskRequest.questions[0].detail, '这会直接改变报告里买卖参考价和风险提醒的语气与重点。');

    const plannerPromptsAfterAnswer = ctx.prompts.filter((p) => p.includes('任务规划器'));
    assert.equal(plannerPromptsAfterAnswer.length, 1, '答复后必须只调用一次任务规划器出终稿');
    assert.ok(plannerPromptsAfterAnswer[0].includes('阶段一深度理解'));
    assert.ok(plannerPromptsAfterAnswer[0].includes('existing-data.csv'));

    const saved = service.store.load(decision.plan.planId);
    assert.equal(saved.state, 'ready');
    assert.equal(saved.blueprintPending, false);
    assert.equal(saved.nodes.filter((n) => n.kind === 'lane').length, 2);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('EVI 创新 4：清晰任务默认零打扰直出蓝图；明确要求“先问再开工”时弹深度理解确认卡', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'wp-clear-evi-'));
  try {
    // A) 普通清晰任务 → 0 问题，直接进阶段二出图
    const ctxClear = fakeCtx(cwd, {
      understandJson: JSON.stringify({
        intent: '写北京上海对比报告',
        understanding: '需要收集北京与上海的数据并合并为一份对比报告。',
        assumptions: ['默认输出到 out/final.md'],
        questions: [],
      }),
      planJson: planPayload({
        requirements: [
          { id: 'R1', text: '历史数据收集' },
          { id: 'R2', text: '三情景推演HTML报告' },
        ],
        packages: [
          {
            title: '三七互娱报告',
            goal: '生成完整HTML报告',
            deliverable: 'out/report.html',
            readOnly: false,
            taskKind: 'doc',
            workload: 'medium',
            difficulty: 3,
            effort: 'medium',
            effortWhy: '汇总与排版',
            covers: ['R1', 'R2'],
            inputs: [],
            acceptance: [{ text: '报告存在', check: { kind: 'file', path: 'out/report.html', minBytes: 10 } }],
            quality: [],
            steps: ['收集与推演', '汇总报告'],
            dependsOn: [],
            lanes: [
              {
                title: '行情采集',
                goal: '采集历史收盘数据',
                deliverable: 'out/data.json',
                readOnly: true,
                taskKind: 'data',
                workload: 'small',
                difficulty: 1,
                effort: 'low',
                effortWhy: '简单查询',
                covers: ['R1'],
                inputs: [],
                acceptance: [{ text: '数据核对通过' }],
                quality: [],
                steps: ['查收盘'],
              },
              {
                title: 'HTML渲染',
                goal: '输出单文件报告',
                deliverable: 'out/report.html',
                readOnly: false,
                taskKind: 'doc',
                workload: 'medium',
                difficulty: 3,
                effort: 'high',
                effortWhy: '交互排版与通俗解读',
                covers: ['R2'],
                inputs: [],
                acceptance: [{ text: '报告存在', check: { kind: 'file', path: 'out/report.html', minBytes: 10 } }],
                quality: [],
                steps: ['渲染页面'],
              },
            ],
          },
        ],
      }),
    });
    const svcClear = new WorkplanService10(ctxClear, { autoRun: false }, join(cwd, '.store1'));
    const d1 = await svcClear.planTask({
      sessionId: 's-clear',
      agent: makeAgent(cwd),
      task: '请写一份北京上海对比报告',
      mode: 'force',
    });
    assert.equal(d1.plan.state, 'ready');
    assert.equal(d1.plan.pendingQuestions.length, 0);
    assert.equal(ctxClear.prompts.filter((p) => p.includes('任务规划器')).length, 1);

    // B) 用户明确要求“不清楚必须先问再开始”，模型判定已清晰时 → 弹 1 张含深度理解的确认卡
    const ctxConfirm = fakeCtx(cwd, {
      understandJson: JSON.stringify({
        intent: '写北京上海对比报告',
        understanding: '我会对比北京与上海的核心指标，用大白话写成报告后交给您。',
        assumptions: ['采用最新公开口径对比两城指标'],
        questions: [],
      }),
      planJson: planPayload({
        requirements: [
          { id: 'R1', text: '历史数据收集' },
          { id: 'R2', text: '三情景推演HTML报告' },
        ],
        packages: [
          {
            title: '三七互娱报告',
            goal: '生成完整HTML报告',
            deliverable: 'out/report.html',
            readOnly: false,
            taskKind: 'doc',
            workload: 'medium',
            difficulty: 3,
            effort: 'medium',
            effortWhy: '汇总与排版',
            covers: ['R1', 'R2'],
            inputs: [],
            acceptance: [{ text: '报告存在', check: { kind: 'file', path: 'out/report.html', minBytes: 10 } }],
            quality: [],
            steps: ['收集与推演', '汇总报告'],
            dependsOn: [],
            lanes: [
              {
                title: '行情采集',
                goal: '采集历史收盘数据',
                deliverable: 'out/data.json',
                readOnly: true,
                taskKind: 'data',
                workload: 'small',
                difficulty: 1,
                effort: 'low',
                effortWhy: '简单查询',
                covers: ['R1'],
                inputs: [],
                acceptance: [{ text: '数据核对通过' }],
                quality: [],
                steps: ['查收盘'],
              },
              {
                title: 'HTML渲染',
                goal: '输出单文件报告',
                deliverable: 'out/report.html',
                readOnly: false,
                taskKind: 'doc',
                workload: 'medium',
                difficulty: 3,
                effort: 'high',
                effortWhy: '交互排版与通俗解读',
                covers: ['R2'],
                inputs: [],
                acceptance: [{ text: '报告存在', check: { kind: 'file', path: 'out/report.html', minBytes: 10 } }],
                quality: [],
                steps: ['渲染页面'],
              },
            ],
          },
        ],
      }),
    });
    const svcConfirm = new WorkplanService10(ctxConfirm, { autoRun: false }, join(cwd, '.store2'));
    const d2 = await svcConfirm.planTask({
      sessionId: 's-confirm',
      agent: makeAgent(cwd),
      task: '请写一份北京上海对比报告。如果有不清楚的地方必须先询问用户得到明确答复后才能开始！',
      mode: 'force',
    });
    assert.equal(d2.plan.state, 'awaiting-confirm');
    assert.equal(d2.plan.blueprintPending, true);
    assert.equal(d2.plan.clarification.length, 1);
    assert.equal(d2.plan.clarification[0].id, 'confirm_scope');
    assert.match(d2.plan.clarification[0].question, /用大白话写成报告/);
    assert.ok(d2.plan.clarification[0].whyMatters);
    assert.equal(ctxConfirm.prompts.filter((p) => p.includes('任务规划器')).length, 0);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('EVI 创新 5：用户首轮自定义改向触发最多 1 轮极简追问，之后一次画图并合并两轮回答', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'wp-followup-evi-'));
  try {
    let askCallCount = 0;
    const ctx = fakeCtx(cwd, {
      understandJson: JSON.stringify({
        intent: '制定方案',
        understanding: '需要明确目标输出形态。',
        assumptions: [],
        questions: [
          {
            id: 'q1',
            question: '希望输出什么格式？',
            whyMatters: '决定后续排版与交付方式。',
            options: ['单文件HTML（推荐）', 'Markdown文档'],
            default: '单文件HTML（推荐）',
          },
        ],
      }),
      followupJson: JSON.stringify({
        questions: [
          {
            id: 'f1',
            question: '您补充希望做成微信长图海报，希望重点突出图表还是文字解读？',
            whyMatters: '决定长图排版比例与字号大小。',
            options: ['图表为主、文字精简（推荐）', '文字详细解释为主'],
            default: '图表为主、文字精简（推荐）',
          },
        ],
      }),
      planJson: planPayload({
        requirements: [
          { id: 'R1', text: '历史数据收集' },
          { id: 'R2', text: '三情景推演HTML报告' },
        ],
        packages: [
          {
            title: '三七互娱报告',
            goal: '生成完整HTML报告',
            deliverable: 'out/report.html',
            readOnly: false,
            taskKind: 'doc',
            workload: 'medium',
            difficulty: 3,
            effort: 'medium',
            effortWhy: '汇总与排版',
            covers: ['R1', 'R2'],
            inputs: [],
            acceptance: [{ text: '报告存在', check: { kind: 'file', path: 'out/report.html', minBytes: 10 } }],
            quality: [],
            steps: ['收集与推演', '汇总报告'],
            dependsOn: [],
            lanes: [
              {
                title: '行情采集',
                goal: '采集历史收盘数据',
                deliverable: 'out/data.json',
                readOnly: true,
                taskKind: 'data',
                workload: 'small',
                difficulty: 1,
                effort: 'low',
                effortWhy: '简单查询',
                covers: ['R1'],
                inputs: [],
                acceptance: [{ text: '数据核对通过' }],
                quality: [],
                steps: ['查收盘'],
              },
              {
                title: 'HTML渲染',
                goal: '输出单文件报告',
                deliverable: 'out/report.html',
                readOnly: false,
                taskKind: 'doc',
                workload: 'medium',
                difficulty: 3,
                effort: 'high',
                effortWhy: '交互排版与通俗解读',
                covers: ['R2'],
                inputs: [],
                acceptance: [{ text: '报告存在', check: { kind: 'file', path: 'out/report.html', minBytes: 10 } }],
                quality: [],
                steps: ['渲染页面'],
              },
            ],
          },
        ],
      }),
      ask: async () => {
        askCallCount += 1;
        if (askCallCount === 1) {
          return { answers: [{ id: 'q1', selected: [], custom: '我要改成手机微信长图海报' }] };
        }
        return { answers: [{ id: 'f1', selected: ['图表为主、文字精简（推荐）'] }] };
      },
    });

    const service = new WorkplanService10(ctx, { autoRun: false }, join(cwd, '.store'));
    const agent = makeAgent(cwd);
    const decision = await service.planTask({
      sessionId: 's-followup',
      agent,
      task: '帮我制作一份季度总结方案',
      mode: 'force',
    });

    const asked = await service.askClarifications({
      sessionId: 's-followup',
      planId: decision.plan.planId,
      agent,
      autoRun: false,
    });

    assert.equal(asked.ok, true);
    assert.equal(askCallCount, 2, '自定义新分叉后最多只允许追加 1 轮极简追问');
    assert.equal(ctx.prompts.filter((p) => p.includes('是否引入了')).length, 1);
    assert.equal(ctx.prompts.filter((p) => p.includes('任务规划器')).length, 1);

    const saved = service.store.load(decision.plan.planId);
    assert.equal(saved.state, 'ready');
    assert.equal(saved.clarificationRound, 1);
    assert.equal(saved.answers.length, 2);
    assert.equal(saved.answers[0].answer, '我要改成手机微信长图海报');
    assert.equal(saved.answers[1].answer, '图表为主、文字精简（推荐）');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('EVI 创新 6：assembleHtmlChunks 智能识别完整 HTML 外壳并把片段 style/div/script 安全注入对应槽位', () => {
  const merged = assembleHtmlChunks([
    {
      lane: 'L2.1',
      path: 'out/fragments/report_scenarios.html',
      bytes: 120,
      parsed: false,
      text: '<style>.sc-card{color:#111}</style>\n<div class="sc-card">基准情景内容</div>',
    },
    {
      lane: 'L2.2',
      path: 'out/fragments/report_risks.html',
      bytes: 120,
      parsed: false,
      text: '<style>.rk-item{color:#b91c1c}</style>\n<section class="rk-list">风险清单正文</section>\n<script>console.log("ok")</script>',
    },
    {
      lane: 'L2.4',
      path: 'out/fragments/report_shell.html',
      bytes: 300,
      parsed: false,
      text: [
        '<!DOCTYPE html>',
        '<html lang="zh-CN">',
        '<head><title>报告</title></head>',
        '<body>',
        '<main>',
        '<div id="slot-scenarios"><!-- placeholder --></div>',
        '<div id="slot-risks"><!-- placeholder --></div>',
        '</main>',
        '</body>',
        '</html>',
      ].join('\n'),
    },
  ]);

  assert.match(merged, /^<!DOCTYPE html>/i, '合并结果必须以 <!DOCTYPE html> 开头，绝不能把 style 裸拼在最前');
  const headClose = merged.indexOf('</head>');
  assert.ok(merged.indexOf('.sc-card{color:#111}') < headClose, '片段样式必须注入 </head> 之前');
  assert.ok(merged.indexOf('.rk-item{color:#b91c1c}') < headClose);
  assert.ok(merged.includes('<div id="slot-scenarios">\n<div class="sc-card">基准情景内容</div>\n</div>'));
  assert.ok(merged.includes('<div id="slot-risks">\n<section class="rk-list">风险清单正文</section>\n</div>'));
  const bodyClose = merged.indexOf('</body>');
  assert.ok(merged.indexOf('<script>console.log("ok")</script>') < bodyClose);
});

test('EVI 创新 7：归并节点首次独立评审未通过时，自动触发 1 次修补并复审通过，不再直接判死刑', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp-merge-judge-repair-'));
  try {
    const plan = createPlan10({
      sessionId: 's-judge-repair',
      cwd: dir,
      task: '合并双车道 HTML 报告并通过独立评审',
      intent: '测试归并评审返修',
      requirements: [
        { id: 'R1', text: '章节一', source: 'user' },
        { id: 'R2', text: '章节二', source: 'user' },
      ],
      packages: [
        {
          title: '合并报告',
          goal: '产出 out/final.html',
          inputs: [],
          deliverable: 'out/final.html',
          acceptance: [{ id: 'A1', text: 'out/final.html 存在' }],
          quality: [],
          readOnly: false,
          workload: 'small',
          taskKind: 'doc',
          difficulty: 2,
          effort: 'medium',
          effortReason: 'doc',
          covers: ['R1', 'R2'],
          mergeCovers: [],
          steps: [],
          dependsOn: [],
          dependsOnLanes: [],
          lanes: [
            {
              title: '章节1',
              goal: '写章节1',
              inputs: [],
              deliverable: 'out/p1.html',
              acceptance: [{ id: 'A1', text: '完成1' }],
              quality: [],
              readOnly: false,
              workload: 'small',
              taskKind: 'doc',
              difficulty: 1,
              effort: 'low',
              effortReason: 'low',
              covers: ['R1'],
              steps: [],
              dependsOnLanes: [],
            },
            {
              title: '章节2',
              goal: '写章节2',
              inputs: [],
              deliverable: 'out/p2.html',
              acceptance: [{ id: 'A1', text: '完成2' }],
              quality: [],
              readOnly: false,
              workload: 'small',
              taskKind: 'doc',
              difficulty: 1,
              effort: 'low',
              effortReason: 'low',
              covers: ['R2'],
              steps: [],
              dependsOnLanes: [],
            },
          ],
        },
      ],
      triage: { kind: 'complex', confidence: 0.9, reason: 'test', source: 'rule' },
    });
    plan.state = 'ready';
    plan.qualityMode = 'quality';

    let repairedMergedFile = false;
    let mergeJudgeCalls = 0;

    const summary = await runPlan10(plan, {
      executor: {
        async run(node) {
          if (node.kind === 'lane') {
            return {
              report: {
                status: 'done',
                summary: `${node.id} ok`,
                checks: [{ id: 'A1', criterion: 'ok', result: 'pass', evidence: 'ok' }],
                artifacts: [{ path: node.deliverable, bytes: 20, sha256: null }],
                commands: [],
                openQuestions: [],
                question: null,
                options: [],
              },
              usage: { requests: 1, inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, estimatedTokens: 0 },
            };
          }
          // 归并轻量修补调用：修复终稿缺口
          repairedMergedFile = true;
          writeFileSync(join(dir, 'out/final.html'), '<!DOCTYPE html><html><body>repaired</body></html>', 'utf8');
          return {
            report: {
              status: 'done',
              summary: '归并缺口已修补',
              checks: [{ id: 'M8', criterion: 'ok', result: 'pass', evidence: 'fixed' }],
              artifacts: [{ path: 'out/final.html', bytes: 48, sha256: null }],
              commands: [],
              openQuestions: [],
              question: null,
              options: [],
            },
            usage: { requests: 1, inputTokens: 15, outputTokens: 12, cacheReadTokens: 0, cacheWriteTokens: 0, estimatedTokens: 0 },
          };
        },
      },
      verify: {
        verify: () => ({ passed: true, checks: [{ id: 'A1', criterion: 'ok', result: 'pass', evidence: 'ok' }], gaps: [], evidenceOk: true }),
      },
      judge: {
        async judge(node) {
          if (node.kind !== 'merge') {
            return { passed: true, gaps: [], reason: 'lane ok' };
          }
          mergeJudgeCalls += 1;
          if (mergeJudgeCalls === 1) {
            return { passed: false, gaps: ['需要补齐语义一致性说明'], reason: '首次评审发现归并缺口' };
          }
          return { passed: true, gaps: [], reason: '复审通过' };
        },
      },
      merge: (mergeNode) => {
        mkdirSync(join(dir, 'out'), { recursive: true });
        writeFileSync(join(dir, mergeNode.deliverable), '<!DOCTYPE html><html><body>initial</body></html>', 'utf8');
        return {
          ok: true,
          report: {
            status: 'done',
            summary: '初版归并完成',
            checks: [],
            artifacts: [{ path: mergeNode.deliverable, bytes: 46, sha256: null }],
            commands: [],
            openQuestions: [],
            question: null,
            options: [],
          },
          coverage: [
            { acceptanceId: 'R1', text: '章节一', coveredBy: ['L1.1'], ok: true },
            { acceptanceId: 'R2', text: '章节二', coveredBy: ['L1.2'], ok: true },
          ],
          conflicts: [],
          gaps: [],
        };
      },
      ledger: new Ledger10(plan),
      capacity: 2,
    });

    assert.equal(repairedMergedFile, true, '首次独立评审失败后必须自动拉起归并修补');
    assert.equal(mergeJudgeCalls, 2, '归并节点修补后必须再复审 1 次');
    assert.equal(summary.state, 'done', '复审通过后归并包与整份计划必须成功达到 done');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
