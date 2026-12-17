import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  createLedger,
  extractChatFollowupEntry,
  isProcessOnlyInstruction,
  isTaskSupplementMessage,
} from '../lib/cognitive/clarification.js';
import { buildDefaultUniversalFactors } from '../lib/cognitive/factor-discovery.js';
import { compilePlanDraft } from '../lib/cognitive/planner.js';
import { defaultSettings, WorkplanStoreV12 } from '../lib/runtime/store.js';
import { WorkplanServiceV12 } from '../lib/service/service.js';

function mockCtx() {
  return {
    tools: { register: () => () => {}, listNames: () => ['read', 'write', 'bash', 'web_search', 'web_fetch'] },
    systemPrompt: { section: () => () => {}, context: () => () => {} },
    effect: (fn) => fn?.(),
    inject: () => {},
    on: () => () => {},
  };
}

function agentFor(sessionId, cwd) {
  return {
    id: 'root-' + sessionId,
    session: { id: sessionId, cwd, header: { cwd, model: { provider: 'deepseek', model: 'deepseek-chat' } } },
    model: { current: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) },
  };
}

function makePlan(cwd, sessionId, planId, settings = defaultSettings()) {
  const ledger = createLedger('任务甲：做一份股票投资分析报告');
  const factors = buildDefaultUniversalFactors(ledger, ['read', 'write', 'shell']).factors;
  return compilePlanDraft({
    planId,
    sessionId,
    cwd,
    ledger,
    factors,
    availableCapabilities: ['read', 'write', 'shell'],
    settings,
    parsedUnits: [
      {
        id: 'U1',
        title: '收集材料',
        role: 'collect',
        dependsOn: [],
        capabilities: ['read'],
        outputs: ['workplan/notes.md'],
        factorIds: ['F1'],
        clauseIds: ['C1'],
        effort: 'low',
      },
      {
        id: 'U2',
        title: '最终成品',
        role: 'synthesize',
        dependsOn: ['U1'],
        capabilities: ['write', 'shell'],
        deliverable: true,
        outputs: ['report.md'],
        factorIds: ['F2', 'F3', 'F4', 'F5'],
        clauseIds: ['C1'],
        effort: 'high',
      },
    ],
  });
}

test('过程指令识别：继续/压缩/重启等不进入任务补充，真实任务要求不受影响', () => {
  for (const text of ['继续', '先高质量压缩，再继续', '重启完成', '允许启用并继续验收', '先压缩再继续']) {
    assert.equal(isProcessOnlyInstruction(text), true, `应为过程指令：${text}`);
    assert.equal(extractChatFollowupEntry(text, 'tag'), null, `不得捕获为任务补充：${text}`);
  }
  for (const text of ['请继续分析第三季度财报', '先压缩数据文件再继续分析', '重启后重新生成报告']) {
    assert.equal(isProcessOnlyInstruction(text), false, `不应误判为纯过程指令：${text}`);
  }
  assert.equal(isTaskSupplementMessage('先高质量压缩，再继续'), false);
  assert.equal(isTaskSupplementMessage('补充要求：报告用中文写'), true);
  assert.equal(isTaskSupplementMessage('另外，请把风险清单单独列出来'), true);
});

test('已有执行方案时，“先高质量压缩，再继续”不改写任务合同；明确补充才融合', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-followup-'));
  try {
    const service = new WorkplanServiceV12(mockCtx(), { storeDir: join(dir, 'store') });
    const agent = agentFor('s-followup', dir);
    const plan = makePlan(dir, 's-followup', 'wp12-followup');
    service.store.savePlan(plan);
    const messages = [
      { role: 'user', content: plan.ledger.originalTask },
      { role: 'assistant', content: '已完成规划，等待执行。' },
    ];

    await service.onPreStep(
      { agent, messages: [...messages, { role: 'user', content: '先高质量压缩，再继续' }] },
      async () => ({ action: 'continue' }),
    );
    const afterProcess = service.store.loadPlan(plan.id);
    assert.equal(afterProcess.ledger.revision, plan.ledger.revision, '过程指令不得推进需求总账修订');
    assert.equal(afterProcess.charter.fingerprint, plan.charter.fingerprint, '过程指令不得改变任务合同指纹');
    assert.equal(afterProcess.ledger.entries.length, 0);

    await service.onPreStep(
      { agent, messages: [...messages, { role: 'user', content: '补充要求：报告用中文写' }] },
      async () => ({ action: 'continue' }),
    );
    const afterSupplement = service.store.loadPlan(plan.id);
    assert.equal(afterSupplement.ledger.revision, plan.ledger.revision + 1);
    assert.match(afterSupplement.ledger.fusedBrief, /报告用中文写/);
    assert.notEqual(afterSupplement.charter.fingerprint, plan.charter.fingerprint);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('等待用户回答时，聊天回答仍会被融合进需求总账并解除待澄清', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-followup-await-'));
  try {
    const service = new WorkplanServiceV12(mockCtx(), { storeDir: join(dir, 'store') });
    const agent = agentFor('s-await', dir);
    const plan = makePlan(dir, 's-await', 'wp12-await');
    service.store.savePlan({ ...plan, state: 'awaiting_clarification', units: [], pendingQuestions: [] });
    const messages = [
      { role: 'user', content: plan.ledger.originalTask },
      { role: 'user', content: '用 iPhone 手机看，优先看结论' },
    ];
    await service.onPreStep({ agent, messages }, async () => ({ action: 'continue' }));
    const after = service.store.loadPlan(plan.id);
    assert.equal(after.state, 'ready');
    assert.match(after.ledger.fusedBrief, /用 iPhone 手机看/);
    assert.ok(after.ledger.entries.some((e) => e.source === 'chat_followup'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('旧设置升级：历史默认影子美元不再进入新设置，明确开启后仍可生效', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-settings-migrate-'));
  try {
    const storeDir = join(dir, 'store');
    mkdirSync(storeDir, { recursive: true });
    const legacy = {
      ...defaultSettings(),
      defaultsVersion: undefined,
      usdLimitPerTask: 2,
      foundation: { ...defaultSettings().foundation, shadowUsdLedger: true, allowFreeBackupSwitch: true },
    };
    delete legacy.defaultsVersion;
    writeFileSync(join(storeDir, 'settings.json'), JSON.stringify(legacy, null, 2));

    const store = new WorkplanStoreV12(storeDir);
    const loaded = store.loadSettings();
    assert.equal(loaded.foundation.shadowUsdLedger, false, '旧默认产生的影子美元开关必须迁到新默认');
    assert.equal(loaded.foundation.allowFreeBackupSwitch, true, '旧默认关闭、用户显式开启的免费备用授权必须保留');
    assert.equal(loaded.usdLimitPerTask, 2, '旧设置值不得被删除');
    assert.equal(loaded.defaultsVersion, 3);

    // 新计划（含 0 额度占位草稿）不再继承旧设置中的美元上限。
    const legacySettings = { ...loaded, usdLimitPerTask: 2 };
    const drafted = makePlan(dir, 's-settings', 'wp12-settings', legacySettings);
    assert.equal(drafted.budget.usdLimit, undefined, '新计划不得带旧设置美元上限');

    const service = new WorkplanServiceV12(mockCtx(), { storeDir });
    const agent = agentFor('s-settings', dir);
    const placeholder = await service.createClarificationPlaceholderPlan({
      agent,
      taskText: '请先问清楚再开始：做一个股票研究计划',
    });
    assert.equal(placeholder.budget.usdLimit, undefined, '先问后做的占位计划也不得带旧美元上限');

    // 用户明确开启影子美元后，写回设置版本号并生效。
    const enabled = service.updateSettings({
      foundation: { ...loaded.foundation, shadowUsdLedger: true },
    });
    assert.equal(enabled.foundation.shadowUsdLedger, true);
    assert.equal(service.store.loadSettings().foundation.shadowUsdLedger, true, '显式开启必须持久生效');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
