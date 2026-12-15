import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  createLedger,
  extractAskUserQuestionAnswers,
  extractPendingQuestionMessage,
  filterQuestionsForAsking,
  mergeClarifications,
} from '../lib/cognitive/clarification.js';
import { detectAvailableCapabilities, buildFactorDiscoveryPrompt } from '../lib/cognitive/factor-discovery.js';
import { compilePlanDraft, computeTopologicalStages } from '../lib/cognitive/planner.js';
import { WorkplanServiceV12 } from '../lib/service/service.js';
import { defaultSettings, normalizeLoadedPlan } from '../lib/runtime/store.js';

function createMockCtx(overrides = {}) {
  const registeredTools = overrides.toolNames ?? ['read_file', 'write_file', 'bash', 'web_search', 'web_fetch'];
  return {
    tools: {
      register: () => () => {},
      listNames: () => registeredTools,
    },
    systemPrompt: {
      section: () => () => {},
      context: () => () => {},
    },
    llm: overrides.llm,
    userQuestions: overrides.userQuestions,
    effect: (fn) => fn?.(),
    inject: () => {},
    on: () => () => {},
  };
}

test('v12 无损融合：同时捕获 ask_user_question + 异步补答 + 对话追问，且绝不重复提问', () => {
  const ledger0 = createLedger('分析中国某上市公司未来14天综合走势并生成报告');

  // 渠道A：主代理 ask_user_question 结果
  const ansA = extractAskUserQuestionAnswers(
    {
      questions: [
        { id: 'q_depth', question: '希望包含哪些核心分析维度？' },
        { id: 'q_device', question: '报告主要在什么设备阅读？' },
      ],
    },
    {
      answers: [
        { id: 'q_depth', selected: ['资金、消息、情绪、基本面全方位'], custom: '查不到的缺口要写清楚' },
        { id: 'q_device', selected: ['iPhone手机端阅读'], custom: '' },
      ],
    },
  );
  assert.equal(ansA.length, 2);

  // 渠道B：超时后异步补答
  const ansB = extractPendingQuestionMessage(
    'answer_to_pending_question {"questions":[{"id":"q_window","question":"是否需要加入情景对比？"}],"answers":[{"id":"q_window","selected":["需要三情景概率对比"]}]}',
  );
  assert.equal(ansB.length, 1);

  const merged = mergeClarifications(ledger0, [...ansA, ...ansB]);
  assert.match(merged.fusedBrief, /资金、消息、情绪、基本面全方位/);
  assert.match(merged.fusedBrief, /iPhone手机端阅读/);
  assert.match(merged.fusedBrief, /需要三情景概率对比/);
  assert.ok(merged.mandatoryClauses.length >= 4);

  // 去重过滤：已经答过的“分析维度”不能再问第二遍；真正没问过的新岔路口才允许保留
  const filtered = filterQuestionsForAsking(
    merged,
    'once_fused',
    [
      { id: 'dup', header: '维度', topicKey: '希望包含哪些核心分析维度', question: '希望包含哪些核心分析维度？' },
      { id: 'new_one', header: '格式', topicKey: '输出文件名偏好', question: '是否有指定输出文件名？' },
    ],
    false,
  );
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].id, 'new_one');

  // 同一个计划最多问一次
  assert.equal(filterQuestionsForAsking(merged, 'once_fused', filtered, true).length, 0);
});

test('v12 工具能力真实感知：不把已挂载 web_search/bash 的环境错判为“无接口/无命令行”', () => {
  const caps = detectAvailableCapabilities(['read_file', 'write_file', 'bash', 'web_search', 'web_fetch']);
  assert.deepEqual(caps.sort(), ['read', 'shell', 'web', 'write']);

  const ledger = createLedger('研究任意行业变化并给出量化预测');
  const prompt = buildFactorDiscoveryPrompt(ledger, caps);
  assert.match(prompt, /web/);
  assert.match(prompt, /shell/);
  assert.match(prompt, /严禁臆断/);
});

test('v12 终审目标纠偏：deliverable 必须标记在真正成品单元而非 verify/qc 日志，且高内聚不超过 8 步', () => {
  const ledger = createLedger('复杂研究与网页交付任务');
  const factors = [
    { id: 'F1', axis: 'core_drivers', title: '核心动因', whyItMatters: 'x', evidenceMethod: 'web', assignedUnits: [], status: 'pending' },
    { id: 'F2', axis: 'delivery_quality', title: '成品交付', whyItMatters: 'x', evidenceMethod: 'compute', assignedUnits: [], status: 'pending' },
  ];
  const badLlmOutput = JSON.stringify({
    title: '测试计划',
    units: [
      { id: 'U1', title: '实证收集', role: 'collect', dependsOn: [], capabilities: ['web'], outputs: ['a.json'], factorIds: ['F1'], clauseIds: ['C1'] },
      { id: 'U2', title: '最终网页成品', role: 'synthesize', dependsOn: ['U1'], capabilities: ['shell'], computeToCode: true, deliverable: false, outputs: ['out/report.html'], factorIds: ['F2'], clauseIds: ['C1'] },
      { id: 'U3', title: '质检记录日志', role: 'verify', dependsOn: ['U2'], capabilities: ['read'], deliverable: true, outputs: ['qc.md'], factorIds: [], clauseIds: [] },
    ],
  });

  const plan = compilePlanDraft({
    sessionId: 's1',
    cwd: '/tmp',
    rawPlannerJson: badLlmOutput,
    ledger,
    factors,
    availableCapabilities: ['read', 'write', 'shell', 'web'],
    settings: defaultSettings(),
  });

  assert.ok(plan.units.length >= 3 && plan.units.length <= 8);
  const delivUnits = plan.units.filter((u) => u.spec.deliverable);
  assert.equal(delivUnits.length, 1);
  // 真正 deliverable 必须是 U2 最终网页成品，而不是 U3 质检日志！
  assert.equal(delivUnits[0].spec.id, 'U2');
  // 任何 HTML 产物自动附加 no_empty_slots
  assert.ok(delivUnits[0].spec.checks.some((c) => c.kind === 'no_empty_slots'));
});

test('v12 防 401 首轮投毒 + ask_user_question 回答同步刷新草稿', async () => {
  const storeDir = mkdtempSync(join(tmpdir(), 'wp12-svc-'));
  let failTurn1 = true;
  try {
    const ctx = createMockCtx({
      llm: {
        async complete(req) {
          if (failTurn1) {
            throw new Error('HTTP 401 unauthorized invalid api key');
          }
          if (req.prompt.includes('正交全维度扫描')) {
            return {
              text: JSON.stringify({
                title: '全维度任务',
                factors: [
                  { axis: 'core_drivers', title: '资金与基本面驱动', whyItMatters: 'core', evidenceMethod: 'web' },
                  { axis: 'external_variables', title: '消息与市场情绪', whyItMatters: 'ext', evidenceMethod: 'web' },
                  { axis: 'evidence_gaps', title: '定量校验', whyItMatters: 'calc', evidenceMethod: 'compute' },
                ],
              }),
            };
          }
          return {
            text: JSON.stringify({
              title: '全维度任务',
              units: [
                { id: 'U1', title: '多源实证', role: 'collect', dependsOn: [], capabilities: ['web'], outputs: ['u1.json'], factorIds: ['F1', 'F2'], clauseIds: ['C1'] },
                { id: 'U2', title: '脚本精算', role: 'compute', dependsOn: ['U1'], capabilities: ['shell'], computeToCode: true, outputs: ['u2.json'], factorIds: ['F3'], clauseIds: ['C1'] },
                { id: 'U3', title: '最终成品', role: 'synthesize', dependsOn: ['U1', 'U2'], capabilities: ['write'], deliverable: true, outputs: ['final.md'], factorIds: ['F1', 'F2', 'F3'], clauseIds: ['C1'] },
              ],
            }),
          };
        },
      },
    });

    const service = new WorkplanServiceV12(ctx, { storeDir });
    const rootAgent = {
      id: 'sess-1',
      session: {
        id: 'sess-1',
        cwd: storeDir,
        header: { cwd: storeDir, model: { provider: 'openrouter', model: 'bad-model' } },
        messages: [{ role: 'user', content: '请帮我做一次全方位深入多维度分析研究并输出可验证的完整HTML报告' }],
      },
    };

    // 第 1 轮 401 报错：绝不能留下残废计划！
    await service.onPreStep({ agent: rootAgent, messages: rootAgent.session.messages }, async () => ({ action: 'continue' }));
    assert.equal(service.store.listPlans(true).length, 0);

    // 第 2 轮换好模型后重跑：完整生成高质量计划
    failTurn1 = false;
    await service.onPreStep({ agent: rootAgent, messages: rootAgent.session.messages }, async () => ({ action: 'continue' }));
    const plans = service.store.listPlans(false);
    assert.equal(plans.length, 1);
    assert.equal(plans[0].factors.length, 3);

    // 主代理 ask_user_question 收到回答：自动融合进同一个计划的 ledger 且保留已发现要素并标记需重规划
    const promptsSeen = [];
    const origComplete = ctx.llm.complete;
    ctx.llm.complete = async (req) => {
      promptsSeen.push(req.prompt);
      return origComplete(req);
    };
    service.onToolResult(
      {
        name: 'ask_user_question',
        args: { questions: [{ id: 'focus', question: '重点关注哪个维度？' }] },
        agent: rootAgent,
      },
      {
        details: { answers: [{ id: 'focus', selected: ['资金流向与风险边界'] }] },
      },
    );
    const refreshed = service.store.loadPlan(plans[0].id);
    assert.match(refreshed.ledger.fusedBrief, /资金流向与风险边界/);
    assert.equal(refreshed.factors.length, 3);
    assert.ok((refreshed.compiledLedgerRevision ?? 0) < refreshed.ledger.revision);

    // 验证 runPlan 会在启动前用融合后的 ledger（原任务 + 资金流向与风险边界）触发 LLM 重新发现与重规划
    await service.runPlan({ agent: rootAgent, planId: plans[0].id }).catch(() => {});
    assert.ok(promptsSeen.some((p) => p.includes('正交全维度扫描') && p.includes('资金流向与风险边界')));
    assert.ok(promptsSeen.some((p) => p.includes('3～8 个高内聚执行单元') && p.includes('资金流向与风险边界')));
  } finally {
    rmSync(storeDir, { recursive: true, force: true });
  }
});

test('v12 “先问我”门禁：用户明确要求先询问后才能开始时，未回答前 notice 催先问；答完立刻切换为 dsh_workplan_run', async () => {
  const storeDir = mkdtempSync(join(tmpdir(), 'wp12-ask-first-'));
  try {
    const ctx = createMockCtx();
    const service = new WorkplanServiceV12(ctx, { storeDir });
    const rootAgent = {
      id: 'sess-ask-first',
      session: {
        id: 'sess-ask-first',
        cwd: storeDir,
        header: { cwd: storeDir, model: { provider: 'muse', model: 'qwen' } },
      },
    };
    const plan = await service.createOrRefreshPlan({
      agent: rootAgent,
      taskText: '完成股票全方位分析报告，对任何不清楚的地方必须先询问用户得到用户明确答复后才能开始！',
    });
    assert.equal(plan.state, 'ready');
    const beforeNotice = service.notice('sess-ask-first');
    assert.match(beforeNotice, /ask_user_question/);

    service.onToolResult(
      {
        name: 'ask_user_question',
        arguments: { questions: [{ id: 'fmt', question: '生成什么格式？' }] },
        agent: rootAgent,
      },
      { output: [{ type: 'text', text: JSON.stringify({ answers: [{ id: 'fmt', selected: ['iPhone HTML 报告'] }] }) }] },
    );

    const afterNotice = service.notice('sess-ask-first');
    assert.match(afterNotice, /dsh_workplan_run/);
    const updatedPlan = service.store.loadPlan(plan.id);
    assert.match(updatedPlan.ledger.fusedBrief, /iPhone HTML 报告/);
  } finally {
    rmSync(storeDir, { recursive: true, force: true });
  }
});

test('v12.1.0 联合单次深度规划 + 先问我 0 浪费门禁 + 自适应(>8)步与契约强校验 + 老计划向后兼容', async () => {
  const storeDir = mkdtempSync(join(tmpdir(), 'wp12-joint-'));
  let llmCalls = 0;
  try {
    const ctx = createMockCtx({
      llm: {
        async complete() {
          llmCalls += 1;
          return {
            text: JSON.stringify({
              title: '全方位跨领域深度调研系统',
              decompositionRationale: '先并行采证再计算校验，最后反例交叉与成品组装，兼顾深度与省额度。',
              factors: [
                { axis: 'core_drivers', title: '核心动因', whyItMatters: '核心决定性机理', evidenceMethod: 'web' },
                { axis: 'external_variables', title: '外部动态变量', whyItMatters: '外部约束与情绪资金面', evidenceMethod: 'web' },
                { axis: 'risks_counterexamples', title: '反例与失效边界', whyItMatters: '防单边乐观', evidenceMethod: 'reasoning' },
                { axis: 'evidence_gaps', title: '精确统计校验', whyItMatters: '拒绝心算', evidenceMethod: 'compute' },
                { axis: 'delivery_quality', title: '小白可读交付', whyItMatters: '大白话对齐', evidenceMethod: 'local' },
              ],
              contract: {
                sharedFiles: [
                  {
                    path: 'workplan/facts.json',
                    producer: 'U1',
                    format: 'json',
                    requiredKeys: ['sources', 'metrics', 'gaps'],
                  },
                ],
                namingRules: ['严格遵守共享字段'],
              },
              units: Array.from({ length: 9 }, (_, i) => ({
                id: `U${i + 1}`,
                title: i === 8 ? '终稿总装HTML' : `深析子任务 ${i + 1}`,
                role: i < 2 ? 'collect' : i === 2 ? 'compute' : i === 8 ? 'synthesize' : 'analyze',
                objective: `认真落实步骤 ${i + 1}`,
                dependsOn: i < 2 ? [] : i === 8 ? ['U8'] : [`U${i}`],
                capabilities: i === 2 ? ['read', 'write', 'shell'] : ['read', 'write', 'web'],
                computeToCode: i === 2,
                deliverable: i === 8,
                factorIds: [`F${(i % 5) + 1}`],
                clauseIds: ['C1'],
                outputs: [i === 0 ? 'workplan/facts.json' : i === 8 ? 'final.html' : `workplan/u${i + 1}.md`],
                complexityScore: i < 2 ? 25 : i === 8 ? 88 : 65,
                effort: i < 2 ? 'low' : i === 8 ? 'xhigh' : 'high',
                effortReason: i < 2 ? '按约定字段搬运实证，用轻快档最省钱。' : '需要跨维度综合推演，匹配高档保证质量。',
              })),
            }),
          };
        },
      },
    });

    const service = new WorkplanServiceV12(ctx, { storeDir });
    const rootAgent = {
      id: 'sess-joint',
      session: {
        id: 'sess-joint',
        cwd: storeDir,
        header: { cwd: storeDir, model: { provider: 'deepseek', model: 'deepseek-chat' } },
        messages: [
          {
            role: 'user',
            content: '请对复杂行业趋势做全方位深入分析并出精美HTML报告，有不清楚的必须先询问我得到明确答复后才能开始！',
          },
        ],
      },
    };

    // 1) 「先问我再开始」首次进场：0 次大模型规划调用（绝不提前浪费额度），且 notice 催问问题
    await service.onPreStep({ agent: rootAgent, messages: rootAgent.session.messages }, async () => ({ action: 'continue' }));
    assert.equal(llmCalls, 0);
    const placeholder = service.latestPlanForSession('sess-joint');
    assert.ok(placeholder);
    assert.equal(placeholder.state, 'awaiting_clarification');
    assert.equal(placeholder.units.length, 0);
    assert.match(service.notice('sess-joint'), /ask_user_question/);

    // 2) 用户回答完毕：直接无损融合并转为 ready，然后调用 runPlan 触发【单次联合深度规划】（只消耗 1 次 LLM 调用！）
    service.onToolResult(
      {
        name: 'ask_user_question',
        args: { questions: [{ id: 'tone', question: '报告风格？' }] },
        agent: rootAgent,
      },
      { details: { answers: [{ id: 'tone', selected: ['通俗易懂且配风险说明'] }] } },
    );
    assert.match(service.notice('sess-joint'), /dsh_workplan_run/);

    // 调用 createOrRefreshPlan（与 runPlan 前置规划同一逻辑）
    const planned = await service.createOrRefreshPlan({
      agent: rootAgent,
      taskText: placeholder.ledger.originalTask,
      existingPlan: service.store.loadPlan(placeholder.id),
    });
    // 核心省 Token 校验：原本需要 2 次规划请求（再算上之前白跑一轮就是 4 次），现在全程仅需 1 次！
    assert.equal(llmCalls, 1);
    assert.equal(planned.id, placeholder.id);
    assert.equal(planned.units.length, 9, '支持超过 8 步的自适应合理精细拆分');
    assert.match(planned.decompositionRationale ?? '', /先并行采证/);
    // 验证拓扑阶段计算与共享契约 requiredKeys 自动变成 json_keys 0-Token 检查
    assert.equal(planned.units[0].spec.stageIndex, 1);
    assert.ok(planned.units[planned.units.length - 1].spec.stageIndex >= 3);
    assert.ok(planned.units[0].spec.checks.some((c) => c.kind === 'json_keys' && c.requiredKeys.includes('sources')));
    assert.equal(planned.units[0].spec.effort, 'low');
    assert.match(planned.units[0].spec.effortReason ?? '', /省钱/);

    // 3) 向后兼容旧版无 stageIndex / effortReason / complexityScore 的计划文件
    const legacyStripped = {
      ...planned,
      units: computeTopologicalStages(planned.units.map((u) => u.spec)).map((spec, idx) => ({
        spec: {
          ...spec,
          stageIndex: undefined,
          complexityScore: undefined,
          effortReason: undefined,
        },
        state: idx === 0 ? 'done' : 'pending',
        attempts: 1,
        repairRounds: 0,
        tokens: { requests: 1, inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, billedTokens: 20 },
      })),
    };
    const normalized = normalizeLoadedPlan(legacyStripped);
    assert.equal(normalized.units[0].spec.stageIndex, 1);
    assert.ok(typeof normalized.units[0].spec.complexityScore === 'number');
    assert.ok((normalized.units[0].spec.effortReason ?? '').length > 0);
  } finally {
    rmSync(storeDir, { recursive: true, force: true });
  }
});
