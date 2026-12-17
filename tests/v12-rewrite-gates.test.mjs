import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';

import { apply } from '../lib/host.js';
import { buildTaskCharter } from '../lib/core/charter.js';
import { createLedger, mergeClarifications } from '../lib/cognitive/clarification.js';
import { buildDefaultUniversalFactors } from '../lib/cognitive/factor-discovery.js';
import {
  buildJointDiscoveryAndPlanPrompt,
  buildPlannerPrompt,
  compilePlanDraft,
} from '../lib/cognitive/planner.js';
import { buildDeliverableCriticPrompt } from '../lib/cognitive/critic.js';
import { executePlanLoop } from '../lib/runtime/scheduler.js';
import {
  defaultSettings,
  PlanRevisionConflictError,
  WorkplanStoreV12,
} from '../lib/runtime/store.js';
import { WorkplanServiceV12 } from '../lib/service/service.js';
import { createWorkplanToolsV12 } from '../lib/service/tools.js';
import {
  applyQualityCard,
  evaluateQualityCard,
} from '../lib/verify/quality.js';
import { buildAssertionAuditPrompt } from '../lib/verify/assertions.js';
import { buildUnitExecutionPrompt } from '../lib/verify/prompt-trim.js';
import { checkBudgetGate } from '../lib/economy/ledger.js';

function mockCtx(extra = {}) {
  const ctx = {
    tools: {
      register: () => () => {},
      listNames: () => ['read', 'write', 'edit', 'bash', 'web_search', 'web_fetch', 'present'],
    },
    systemPrompt: { section: () => () => {}, context: () => () => {} },
    effect: (fn) => fn?.(),
    inject: () => {},
    on: () => () => {},
    ...extra,
  };
  ctx.inject = (_deps, fn) => fn?.(ctx);
  return ctx;
}

function rootAgent(sessionId, cwd) {
  return {
    id: `root-${sessionId}`,
    session: { id: sessionId, cwd, header: {} },
    model: { current: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) },
  };
}

function makePlan({ cwd, sessionId, planId }) {
  const ledger = createLedger('测试任务：需要多步研究并产出报告');
  const factors = buildDefaultUniversalFactors(ledger, ['read', 'write', 'shell']).factors;
  const fids = factors.map((f) => f.id);
  const clauseIds = ledger.mandatoryClauses.map((c) => c.id);
  return compilePlanDraft({
    planId,
    sessionId,
    cwd,
    ledger,
    factors,
    availableCapabilities: ['read', 'write', 'shell'],
    settings: defaultSettings(),
    parsedUnits: [
      {
        id: 'U1',
        title: '收集与整理',
        role: 'collect',
        dependsOn: [],
        capabilities: ['read', 'write'],
        outputs: ['workplan/notes.md'],
        factorIds: [fids[0]],
        clauseIds,
        effort: 'low',
      },
      {
        id: 'U2',
        title: '最终成品',
        role: 'synthesize',
        dependsOn: ['U1'],
        capabilities: ['read', 'write'],
        outputs: ['report.md'],
        factorIds: fids,
        clauseIds,
        effort: 'high',
        deliverable: true,
      },
    ],
  });
}

function foundationOf() {
  return {
    switches: { ...defaultSettings().foundation },
    effortMode: 'adaptive',
    artifacts: [],
    deliveryPublishLog: [],
  };
}

function completedCritic(overrides = {}) {
  return {
    approved: true,
    summary: '全部断言逐条核对通过',
    deliverableUnitId: 'U2',
    gaps: [],
    checkedAt: Date.now(),
    auditState: 'semantic_audited',
    assertionCount: 3,
    auditedAssertionIds: ['A1', 'A2', 'A3'],
    ...overrides,
  };
}

test('固定任务合同：同题同回答指纹一致，先问一次后合同随回答更新', async () => {
  const task = '请分析这只股票，并写一份网页报告。';
  const a = createLedger(task);
  const b = createLedger(task);
  const answer = {
    id: 'q1',
    source: 'ask_user_question',
    question: '您是否持有该股票？',
    selected: ['是，已持有'],
    topicKey: 'holding',
    capturedAt: 1,
  };
  const a2 = mergeClarifications(a, [answer]);
  const b2 = mergeClarifications(b, [{ ...answer, capturedAt: 999 }]);
  const c1 = buildTaskCharter(a2);
  const c2 = buildTaskCharter(b2);
  assert.equal(c1.fingerprint, c2.fingerprint, '同题、同回答只差记录时间，合同指纹必须一致');
  assert.deepEqual(c1, c2, '同题、同回答生成的整份合同必须逐字一致');
  const c3 = buildTaskCharter(mergeClarifications(a, [{ ...answer, selected: ['否'] }]));
  assert.notEqual(c1.fingerprint, c3.fingerprint, '回答不同，任务合同就必须不同');

  const dir = mkdtempSync(join(tmpdir(), 'wp12-charter-'));
  try {
    const plan = makePlan({ cwd: dir, sessionId: 's-contract', planId: 'wp12-contract' });
    assert.ok(plan.charter?.fingerprint, '计划必须带确定性任务合同');
    assert.match(
      buildJointDiscoveryAndPlanPrompt(plan.ledger, ['read', 'write', 'shell']),
      new RegExp(plan.charter.fingerprint.slice(0, 16)),
      '联合规划提示必须逐字带任务合同',
    );
    assert.match(
      buildPlannerPrompt(plan.ledger, plan.factors, ['read', 'write', 'shell']),
      /固定任务合同/,
      '两段式规划回退也必须带任务合同',
    );
    assert.match(
      buildUnitExecutionPrompt(plan, plan.units[0].spec),
      /模型不能自行改题/,
      '子步骤写作提示必须带任务合同',
    );
    assert.match(
      buildAssertionAuditPrompt({
        plan,
        deliverableUnit: plan.units[1],
        files: [{ path: 'report.md', content: '正文。'.repeat(30) }],
        assertions: [{ id: 'A1', kind: 'fact', file: 'report.md', offset: 0, text: '正文。', excerpt: '正文。', isKey: true }],
      }),
      /固定任务合同/,
      '终审提示必须带同一份任务合同',
    );
    assert.match(
      buildDeliverableCriticPrompt(plan, plan.units[1], { 'report.md': '正文' }),
      /固定任务合同/,
      '旧终审回退路径也必须带任务合同',
    );

    const service = new WorkplanServiceV12(mockCtx(), { storeDir: join(dir, 'store') });
    const agent = rootAgent('s-ask', dir);
    const placeholder = await service.createClarificationPlaceholderPlan({
      agent,
      taskText: task,
    });
    assert.ok(placeholder.charter?.fingerprint, '先问一次的占位草稿也必须带任务合同');
    const before = placeholder.charter.fingerprint;
    service.ingestClarifications('s-ask', [answer]);
    const updated = service.store.loadPlan(placeholder.id);
    assert.equal(updated?.state, 'ready');
    assert.ok(updated?.charter?.fingerprint, '回答后合同不能丢');
    assert.notEqual(updated?.charter?.fingerprint, before, '回答后必须重算合同指纹');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('质量校准：有数据却说没有、定量缺假设、内部编号都阻断；重复只做建议', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-quality-'));
  try {
    const base = makePlan({ cwd: dir, sessionId: 's-q', planId: 'wp12-quality' });
    const plan = {
      ...base,
      evidenceLedger: {
        version: 1,
        updatedAt: Date.now(),
        items: [
          {
            id: 'E1',
            source: '70个交易日K线历史波动数据',
            method: '本地保存并计算',
            status: 'verified',
          },
        ],
        claims: [
          { id: 'C1', claim: '历史波动数据已取得', kind: 'fact', evidenceIds: ['E1'], status: 'verified' },
        ],
        coverage: { totalClaims: 1, backedClaims: 1, verifiedClaims: 1, gapClaims: 0, conflictClaims: 0, unverifiedClaims: 0 },
      },
      blackboard: [],
    };
    const repeated = '同一段解释被反复贴上来重复说明，这会让读者读起来非常累，也显得报告只是堆篇幅。'.repeat(5);
    const file = {
      path: 'report.md',
      content: [
        '# 报告',
        '我们没有历史波动数据，所以只能凭感觉判断。',
        '分析维度 F1–F5 如下。',
        '这里采用蒙特卡洛模拟 2 万条路线。',
        repeated,
        repeated,
        repeated,
        repeated,
      ].join('\n'),
    };
    const card = evaluateQualityCard({
      plan,
      files: [file],
      independentReview: 'same_model',
    });
    assert.equal(card.dataUse, 'contradiction');
    assert.ok(card.blockers.some((x) => x.includes('证据账本') && x.includes('E1')), '必须点出已有证据编号');
    assert.ok(card.blockers.some((x) => x.includes('内部编号')), '内部编号不能交给读者');
    assert.ok(card.blockers.some((x) => x.includes('概率模拟') && x.includes('敏感性')), '定量方法缺前提必须阻断');
    assert.ok(card.repetitionWarnings > 0, '重复说明应被发现');
    assert.ok(card.advisories.some((x) => x.includes('重复')), '重复只降为建议，不冒充内容错误');
    assert.equal(card.independentReview, 'same_model');

    const applied = applyQualityCard(
      { ...completedCritic(), approved: true, gaps: [] },
      card,
    );
    assert.equal(applied.approved, false, '质量红线不能被 approved=true 绕过');
    assert.ok(applied.gaps.some((g) => g.issue.includes('证据账本')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('根代理交付门：计划产物与绕过通道被拦，无关文件/只读/子代理放行', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-guard-'));
  try {
    const service = new WorkplanServiceV12(mockCtx(), { storeDir: join(dir, 'store') });
    const plan = makePlan({ cwd: dir, sessionId: 's-guard', planId: 'wp12-guard' });
    service.store.savePlan(plan);
    const root = rootAgent('s-guard', dir);
    const child = {
      id: 'child-guard',
      session: { id: 'child-guard', cwd: dir, header: { parentSession: root.id, origin: 'subagent' } },
    };
    const blocked = (tool, args = {}) => service.guardToolCall({ name: tool, agent: root, args });
    assert.ok(blocked('write', { path: 'report.md' })?.reason, '根代理不能绕过计划直接写文件');
    assert.ok(blocked('edit', { path: 'report.md' })?.reason);
    assert.ok(blocked('write', { path: 'workplan/notes.md' })?.reason, '计划自己的工作产物也要保护');
    assert.ok(blocked('apply_patch', { patch: '*** Begin Patch' })?.reason);
    assert.equal(blocked('write', { file_path: 'unrelated-project-file.md' }), undefined, '无关文件不应被整个会话写门锁死');
    assert.equal(
      blocked('apply_patch', { input: '*** Begin Patch\n*** Update File: unrelated-project-file.md\n@@\n-a\n+b\n*** End Patch' }),
      undefined,
      '无关文件的补丁也应放行',
    );
    assert.ok(
      blocked('apply_patch', { input: '*** Begin Patch\n*** Update File: report.md\n@@\n-a\n+b\n*** End Patch' })?.reason,
      '哪怕用补丁，也不能碰计划成品',
    );
    assert.ok(blocked('bash', { command: 'echo x > report.md' })?.reason, '写文件的重定向命令必须拦');
    assert.ok(blocked('bash', { command: 'curl -o report.md https://example.com/a' })?.reason, '下载落盘必须拦');
    assert.ok(blocked('bash', { command: 'npm install left-pad' })?.reason, '安装/改依赖必须拦');
    assert.ok(blocked('run_code', { code: 'const fs=require("fs"); fs.writeFileSync("report.md","x")' })?.reason, '通用执行器无法审计，必须拦');
    assert.equal(blocked('bash', { command: 'ls -la' }), undefined, '只读命令要放行');
    assert.equal(
      service.guardToolCall({ name: 'write', agent: child, args: { path: 'report.md' } }),
      undefined,
      '受工牌保护的子步骤照常写文件',
    );
    assert.ok(blocked('present', { files: [{ path: 'report.md' }] })?.reason, '未核验前不能展示半成品');

    const target = resolve(dir, 'report.md');
    writeFileSync(target, '成品', 'utf8');
    const donePlan = {
      ...service.store.loadPlan(plan.id),
      state: 'done',
      criticReport: completedCritic(),
      foundation: {
        ...foundationOf(),
        deliveryPublishLog: [
          {
            at: Date.now(),
            relPath: 'report.md',
            sourcePath: target,
            targetPath: target,
            ok: true,
            conflict: false,
            inPlace: true,
            sourceSha256: 'abc',
            message: '已发布',
          },
        ],
      },
    };
    service.store.savePlan(donePlan);
    assert.equal(
      blocked('present', { files: [{ path: 'report.md' }] }),
      undefined,
      '语义终审通过且已发布的成品允许展示',
    );
    assert.ok(
      blocked('present', { files: [{ path: 'other.html' }] })?.reason,
      '未登记产物不能冒充最终成品展示',
    );
    assert.equal(blocked('write', { path: 'unrelated-after-done.txt' }), undefined, '完成后无关文件应能改');
    assert.ok(blocked('write', { path: 'report.md' })?.reason, '完成后计划成品仍受保护');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('用户确认带缺口交付：只在语义审完且缺口为内容时可用，发布留痕并禁止根代理代签', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-accept-'));
  try {
    const workspace = join(dir, 'workspace');
    const targetDir = join(dir, 'target');
    mkdirSync(workspace, { recursive: true });
    mkdirSync(join(workspace, 'workplan'), { recursive: true });
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(join(workspace, 'workplan/notes.md'), '资料整理结果，有清楚依据。', 'utf8');
    writeFileSync(join(workspace, 'report.md'), '最终成品正文，承认有缺口。', 'utf8');
    const base = makePlan({ cwd: workspace, sessionId: 's-accept', planId: 'wp12-accept' });
    const eligible = {
      ...base,
      state: 'blocked',
      foundation: foundationOf(),
      criticReport: completedCritic({
        approved: false,
        summary: '有一处内容缺口',
        gaps: [{ kind: 'content', issue: '某个结论还缺来源', patchInstruction: '补来源' }],
        qualityCard: {
          checkedAt: Date.now(),
          blockers: [],
          advisories: ['重复说明较多'],
          dataUse: 'consistent',
          repetitionWarnings: 1,
          internalLabelWarnings: 0,
          independentReview: 'not_enabled',
        },
      }),
    };
    const service = new WorkplanServiceV12(mockCtx(), { storeDir: join(dir, 'store') });
    service.store.savePlan(eligible);
    const agent = rootAgent('s-accept', targetDir);

    const byRoot = await service.control({
      sessionId: agent.session.id,
      planId: eligible.id,
      agent,
      action: 'accept_gaps',
      via: 'root_tool',
    });
    assert.equal(byRoot.ok, false, '主模型不能代替用户确认带缺口交付');
    assert.equal(service.store.loadPlan(eligible.id)?.state, 'blocked');

    const tools = createWorkplanToolsV12(service);
    const control = tools.find((t) => t.name === 'dsh_workplan_control');
    assert.equal(control.parameters.properties.action.enum.includes('accept_gaps'), false);
    assert.equal(control.parameters.properties.action.enum.includes('disable_usd_limit'), false);

    const accepted = await service.control({
      sessionId: agent.session.id,
      planId: eligible.id,
      agent,
      action: 'accept_gaps',
      via: 'web_ui',
    });
    assert.equal(accepted.ok, true, accepted.note);
    const after = service.store.loadPlan(eligible.id);
    assert.equal(after.state, 'done_with_gaps');
    assert.equal(after.deliveryDecision?.decidedBy, 'user');
    assert.deepEqual(after.deliveryDecision?.gaps, ['某个结论还缺来源']);
    assert.equal(after.criticReport?.approved, false, '带缺口交付不得改写终审结论');
    assert.ok(after.criticReport?.qualityCard, '质量卡必须保留');
    assert.ok(existsSync(join(targetDir, 'report.md')), '确认后必须按防覆盖规则发布到用户目录');
    assert.equal(readFileSync(join(targetDir, 'report.md'), 'utf8'), '最终成品正文，承认有缺口。');
    assert.ok(after.foundation?.deliveryPublishLog?.some((r) => r.ok && r.relPath === 'report.md'));

    assert.equal(
      service.guardToolCall({ name: 'present', agent, args: { files: [{ path: 'report.md' }] } }),
      undefined,
      '用户明确确认的带缺口成品允许展示',
    );

    const unverified = {
      ...eligible,
      id: 'wp12-accept-unverified',
      state: 'blocked',
      criticReport: completedCritic({
        approved: false,
        auditIncomplete: true,
        gaps: [{ kind: 'coverage', issue: '还有断言没审', patchInstruction: '继续审' }],
      }),
      deliveryDecision: undefined,
    };
    service.store.savePlan(unverified);
    const denied = await service.control({
      sessionId: 's-accept-2',
      planId: unverified.id,
      agent: rootAgent('s-accept-2', targetDir),
      action: 'accept_gaps',
      via: 'web_ui',
    });
    assert.equal(denied.ok, false, '没审完不能带缺口交付');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('子代理收卷后修订：保留绑定、版本号递增、下游退回并清掉旧终审', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-revise-'));
  try {
    mkdirSync(join(dir, 'workplan'), { recursive: true });
    writeFileSync(join(dir, 'workplan/notes.md'), '原始资料笔记，可以核对。', 'utf8');
    const base = makePlan({ cwd: dir, sessionId: 's-revise', planId: 'wp12-revise' });
    const u1 = base.units[0];
    const u2 = base.units[1];
    const report = {
      summary: '初稿',
      files: ['workplan/notes.md'],
      facts: ['已整理'],
      gaps: [],
      coveredFactorIds: [...u1.spec.factorIds],
    };
    const plan = {
      ...base,
      state: 'done',
      criticReport: completedCritic(),
      units: base.units.map((u) =>
        u.spec.id === 'U1'
          ? { ...u, state: 'done', report, reportVersion: 1 }
          : { ...u, state: 'done', reportVersion: 1 },
      ),
    };
    const service = new WorkplanServiceV12(mockCtx(), { storeDir: join(dir, 'store') });
    service.store.savePlan(plan);
    const binding = service.childRunner.reserveBinding({
      planId: plan.id,
      unitSpec: u1.spec,
      model: { provider: 'deepseek', model: 'deepseek-chat', isSidekick: false },
      cwd: dir,
    });
    service.childRunner.retainBinding(binding.childId);
    const child = {
      id: binding.childId,
      session: { id: binding.childId, cwd: dir, header: { parentSession: 'root-revise', origin: 'subagent' } },
    };
    const revised = service.acceptChildReport(child, {
      summary: '修订版',
      files: ['workplan/notes.md'],
      facts: ['补充了核对'],
      gaps: [],
      coveredFactorIds: [...u1.spec.factorIds],
    });
    assert.equal(revised.ok, true, revised.message);
    const after = service.store.loadPlan(plan.id);
    assert.equal(after?.units.find((u) => u.spec.id === 'U1')?.reportVersion, 2);
    assert.equal(after?.units.find((u) => u.spec.id === 'U2')?.state, 'pending', '上游修订后下游必须重做');
    assert.equal(after?.criticReport, undefined, '旧终审必须失效');
    assert.equal(after?.state, 'blocked');
    assert.ok(after?.events.some((e) => e.kind === 'unit_revised'));
    assert.ok(u2.spec.id === 'U2');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('暂停中的计划也能吸收聊天补充：不静默丢，已编译标记保留并提示', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-supplement-'));
  try {
    const plan = makePlan({ cwd: dir, sessionId: 's-supplement', planId: 'wp12-supplement' });
    const paused = {
      ...plan,
      state: 'paused_budget',
      budget: { limitTokens: 800_000, pausedByLimit: true, pausedReason: '已达到 token 工作额度，等您决定' },
    };
    const service = new WorkplanServiceV12(mockCtx(), { storeDir: join(dir, 'store') });
    service.store.savePlan(paused);
    const agent = rootAgent('s-supplement', dir);
    const before = service.store.loadPlan(paused.id);
    assert.ok(before, '测试计划必须已保存');

    const messages = [
      { role: 'user', content: '测试任务：需要多步研究并产出报告' },
      { role: 'user', content: '补充：最终报告必须新增一节结论验证，并把依据写清楚。' },
    ];
    await service.onPreStep({ agent, messages }, async () => ({}));

    const after = service.store.loadPlan(paused.id);
    assert.ok(after, '计划仍应存在');
    assert.equal(after.state, 'paused_budget', '吸收补充不应偷偷改变暂停状态');
    assert.equal(after.ledger.entries.length, 1, '补充要求必须进入需求总账');
    assert.match(after.ledger.entries[0].custom ?? '', /新增一节结论验证/);
    assert.ok(after.events.some((e) => e.text.includes('新的补充')), '必须留下可见的接收记录');
    assert.equal(after.compiledLedgerRevision, before.compiledLedgerRevision, '步骤结构尚未重排，必须显式保留差异');
    assert.ok(after.ledger.revision > before.ledger.revision, '需求版本要递增');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('停用旧美元上限：旧的美元暂停解除为准备中，不假装已自动执行', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-disable-usd-'));
  try {
    const plan = makePlan({ cwd: dir, sessionId: 's-disable-usd', planId: 'wp12-disable-usd' });
    const legacyPaused = {
      ...plan,
      state: 'paused_budget',
      budget: { limitTokens: 800_000, usdLimit: 2, pausedByLimit: true, pausedReason: '旧美元预算达到上限' },
      usage: { ...plan.usage, billedTokens: 1000 },
    };
    const service = new WorkplanServiceV12(mockCtx(), { storeDir: join(dir, 'store') });
    service.store.savePlan(legacyPaused);
    const agent = rootAgent('s-disable-usd', dir);
    const res = await service.control({
      sessionId: 's-disable-usd',
      planId: legacyPaused.id,
      agent,
      action: 'disable_usd_limit',
      via: 'web_ui',
    });
    assert.equal(res.ok, true, res.note);
    const after = service.store.loadPlan(legacyPaused.id);
    assert.equal(after?.state, 'ready', '旧美元暂停解除后回到准备中，而非仍挂着假暂停');
    assert.equal(after?.budget.usdLimit, undefined);
    assert.equal(after?.budget.pausedByLimit, false);
    assert.ok(after?.events.some((e) => e.text.includes('停用旧美元上限')), '停用动作必须留痕');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('工作账本四把尺子：新计划同时有请求次数与回合上限，默认只按旧规则的旧计划不突然被暂停', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-work-limits-'));
  try {
    const plan = makePlan({ cwd: dir, sessionId: 's-work-limits', planId: 'wp12-work-limits' });
    assert.equal(plan.budget.workLimitsVersion, 1);
    assert.ok((plan.budget.limitRequests ?? 0) > 0);
    assert.ok((plan.budget.limitRounds ?? 0) > 0);

    const requestHit = { ...plan, usage: { ...plan.usage, requests: plan.budget.limitRequests } };
    const reqGate = checkBudgetGate(requestHit);
    assert.equal(reqGate.ok, false);
    assert.match(reqGate.plainNotice ?? '', /请求次数工作上限/);
    assert.equal(reqGate.worstRuler, 'requests');

    const roundHit = {
      ...plan,
      units: plan.units.map((u) => ({ ...u, attempts: 8, repairRounds: 6 })),
    };
    const roundGate = checkBudgetGate(roundHit);
    assert.equal(roundGate.ok, false);
    assert.match(roundGate.plainNotice ?? '', /回合\/返修轮数上限/);
    assert.equal(roundGate.worstRuler, 'rounds');

    const legacy = {
      ...plan,
      budget: { limitTokens: plan.budget.limitTokens, pausedByLimit: false },
      usage: { ...plan.usage, requests: 9999 },
    };
    assert.equal(checkBudgetGate(legacy).ok, true, '没有 workLimitsVersion 标记的旧计划不能被新上限突然叫停');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('加工作额度会按比例一起提高请求/回合上限，并在不续跑时停回等您决定', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-budget-scale-'));
  try {
    const plan = makePlan({ cwd: dir, sessionId: 's-budget-scale', planId: 'wp12-budget-scale' });
    const legacyBudget = { ...plan.budget };
    delete legacyBudget.smartBudget;
    delete legacyBudget.totalLimitTokens;
    const before = {
      ...plan,
      state: 'paused_budget',
      budget: { ...legacyBudget, autoMilestone: false, milestoneTokens: undefined },
      usage: { ...plan.usage, requests: plan.budget.limitRequests ?? 1 },
    };
    const service = new WorkplanServiceV12(mockCtx(), { storeDir: join(dir, 'store') });
    service.store.savePlan(before);
    const agent = rootAgent('s-budget-scale', dir);
    const res = await service.control({
      sessionId: 's-budget-scale',
      planId: before.id,
      agent,
      action: 'budget',
      value: plan.budget.limitTokens * 2,
      autoResume: false,
      via: 'web_ui',
    });
    assert.equal(res.ok, true, res.note);
    const after = service.store.loadPlan(before.id);
    assert.equal(after?.budget.limitTokens, plan.budget.limitTokens * 2);
    assert.equal(after?.budget.limitRequests, (plan.budget.limitRequests ?? 0) * 2);
    assert.equal(after?.budget.limitRounds, (plan.budget.limitRounds ?? 0) * 2);
    assert.equal(after?.state, 'paused_user');
    assert.equal(after?.budget.pausedByLimit, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
