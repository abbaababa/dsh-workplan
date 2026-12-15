import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { WorkplanServiceV12 } from '../lib/service/service.js';

function planJson() {
  return JSON.stringify({
    title: '理解征询测试计划',
    factors: [
      { axis: 'core_drivers', title: '核心动因', whyItMatters: '决定结论', evidenceMethod: 'reasoning' },
      { axis: 'delivery_quality', title: '交付质量', whyItMatters: '决定可用性', evidenceMethod: 'reasoning' },
    ],
    units: [
      {
        id: 'U1', title: '资料整理', role: 'collect', dependsOn: [], capabilities: ['read'], outputs: ['a.md'],
        factorIds: ['F1'], clauseIds: ['C1'], effort: 'low',
      },
      {
        id: 'U2', title: '最终成品', role: 'synthesize', dependsOn: ['U1'], capabilities: ['write'], deliverable: true,
        outputs: ['report.md'], factorIds: ['F2'], clauseIds: ['C1'], effort: 'high',
      },
    ],
  });
}

function makeService({ dir, probeResponse, plannerResponse, askImpl }) {
  const calls = [];
  const ctx = {
    tools: { register: () => () => {}, listNames: () => ['read', 'write', 'bash'] },
    systemPrompt: { section: () => () => {}, context: () => () => {} },
    llm: {
      resolveModelInfo: async (provider, model) => ({
        provider,
        id: model,
        reasoning: { efforts: ['off', 'low', 'medium', 'high', 'max'].map((id) => ({ id })), defaultEffort: 'high' },
      }),
      complete: async (req) => {
        calls.push(req);
        if (typeof req.prompt === 'string' && req.prompt.includes('理解与征询判定助手')) {
          return { text: probeResponse };
        }
        return { text: plannerResponse ?? planJson() };
      },
    },
    ...(askImpl ? { userQuestions: { ask: askImpl } } : {}),
    effect: (fn) => fn?.(),
    inject: () => {},
    on: () => () => {},
  };
  const service = new WorkplanServiceV12(ctx, { storeDir: join(dir, 'store') });
  const agent = {
    id: 'root-b4',
    session: { id: 'root-b4', cwd: dir, header: { model: { provider: 'muse', model: 'x-model' } } },
    model: { current: () => ({ provider: 'muse', model: 'x-model', reasoningEffort: 'high' }) },
  };
  return { service, calls, agent };
}

test('批次4·理解与征询：模型判定必须问时先问用户再规划，回答无损融合且判定留痕', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-b4-ask-'));
  try {
    const asked = [];
    const { service, calls, agent } = makeService({
      dir,
      probeResponse: JSON.stringify({
        needsAsk: true,
        reason: '必须先确认交付格式，否则会改变成品形态与验收方式。',
        questions: [
          {
            id: 'q-format',
            header: '交付格式',
            topicKey: '交付格式',
            question: '你希望成品用什么格式交付？',
            options: [{ label: 'HTML', description: '网页成品' }, { label: 'Markdown', description: '文字报告' }],
          },
        ],
        assumptions: [],
      }),
      askImpl: async (req) => {
        asked.push(req);
        return { answers: [{ id: 'q-format', selected: ['HTML'] }] };
      },
    });
    const plan = await service.createOrRefreshPlan({ agent, taskText: '做一份需要分步骤的研究报告' });

    assert.equal(asked.length, 1, '先问再规划：应只问一次');
    assert.equal(asked[0].questions[0].id, 'q-format');
    assert.match(asked[0].questions[0].question, /什么格式/);
    // 顺序：先探询判定（含‘理解与征询判定助手’），再完整规划
    assert.ok(calls.length >= 2);
    assert.match(calls[0].prompt, /理解与征询判定助手/);
    assert.match(calls[1].prompt, /规划|拆解/);
    assert.match(plan.ledger.fusedBrief, /HTML/);
    const log = plan.foundation?.clarificationLog ?? [];
    assert.ok(log.some((d) => d.decision === 'asked' && d.topics.includes('交付格式')));
    assert.ok(log.some((d) => d.decision === 'answered' && d.topics.includes('交付格式')));
    assert.equal(log.some((d) => d.decision === 'not_asked'), false, '已经问过并回答，不该再写“没问”');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('批次4·理解与征询：清晰任务不打扰，记录模型给出的“不需要问”理由与默认假设', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-b4-noask-'));
  try {
    let askCalled = false;
    const { service, agent } = makeService({
      dir,
      probeResponse: JSON.stringify({
        needsAsk: false,
        reason: '任务清晰、范围明确，无需打断用户。',
        questions: [],
        assumptions: [
          { assumption: '按 Markdown 输出', impact: '可随时修改', reversible: true },
          { assumption: '不引入额外付费数据源', impact: '如需可加预算后再补', reversible: true },
        ],
      }),
      askImpl: async () => {
        askCalled = true;
        return { answers: [] };
      },
    });
    const plan = await service.createOrRefreshPlan({ agent, taskText: '整理一份简单的项目周报' });
    assert.equal(askCalled, false, '清晰任务不应弹窗打扰');
    const log = plan.foundation?.clarificationLog ?? [];
    assert.equal(log.length, 1);
    assert.equal(log[0].decision, 'not_asked');
    assert.match(log[0].reason, /无需打断|清晰/);
    assert.ok(log[0].assumptions.length >= 2);
    assert.ok(log[0].assumptions.some((a) => a.assumption.includes('Markdown')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('批次4·理解与征询：模型返回非法判定时不冒充决策，回退默认记录', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-b4-invalid-'));
  try {
    let askCalled = false;
    const { service, agent } = makeService({
      dir,
      probeResponse: '这不是 JSON',
      askImpl: async () => {
        askCalled = true;
        return { answers: [] };
      },
    });
    const plan = await service.createOrRefreshPlan({ agent, taskText: '整理一份简单的项目周报' });
    assert.equal(askCalled, false);
    const log = plan.foundation?.clarificationLog ?? [];
    assert.equal(log.some((d) => d.decision === 'not_asked'), true, '探测失效时仍应保留默认“没问”记录');
    assert.equal(plan.units.length >= 2, true, '探测失效不得阻塞规划');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('批次4·理解与征询：zero_interrupt 模式跳过主动探询（不额外发起判定请求）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-b4-zero-'));
  try {
    const { service, calls, agent } = makeService({
      dir,
      probeResponse: JSON.stringify({ needsAsk: true, reason: 'x', questions: [{ id: 'q1', topicKey: 't', question: '问？' }], assumptions: [] }),
      askImpl: async () => ({ answers: [] }),
    });
    service.updateSettings({ clarificationMode: 'zero_interrupt' });
    await service.createOrRefreshPlan({ agent, taskText: '整理一份简单的项目周报' });
    assert.equal(calls.some((r) => typeof r.prompt === 'string' && r.prompt.includes('理解与征询判定助手')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('批次4·文案与三态：界面/提示不再说“100%核验通过”“缓存省下”，完成必须带终审三态', () => {
  const clientJs = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  for (const banned of ['100%核验通过', '100% 核验通过', '缓存省下', '记忆命中帮省下', '0 额度本地终审', '0额度终审']) {
    assert.equal(clientJs.includes(banned), false, `client.js 不应再包含误导文案「${banned}」`);
  }
  assert.match(clientJs, /终审三态|auditStateLabel/);
  assert.match(clientJs, /终审：/);
  assert.match(clientJs, /未验证/);
});
