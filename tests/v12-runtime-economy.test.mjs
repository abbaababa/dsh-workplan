import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { ConcurrencyPacer } from '../lib/economy/pacer.js';
import { checkBudgetGate, recordPlanUsage } from '../lib/economy/ledger.js';
import { resolveUnitModel } from '../lib/economy/routing.js';
import { createLedger } from '../lib/cognitive/clarification.js';
import { buildDefaultUniversalFactors } from '../lib/cognitive/factor-discovery.js';
import { compilePlanDraft } from '../lib/cognitive/planner.js';
import { defaultSettings, WorkplanStoreV12 } from '../lib/runtime/store.js';
import { apply } from '../lib/host.js';
import { toolAdmittedFor } from '../lib/service/service.js';

test('v12 单模型优先与可选副手路由（默认关闭，开启后校验目录）', async () => {
  const primary = { provider: 'muse', model: 'qwen4-35b' };
  const offResult = await resolveUnitModel(
    'collect',
    primary,
    { enabled: false, lightModel: { provider: 'openrouter', model: 'free-lite' } },
    { isModelInCatalog: () => true },
  );
  assert.deepEqual(offResult, { provider: 'muse', model: 'qwen4-35b', isSidekick: false });

  const onValid = await resolveUnitModel(
    'collect',
    primary,
    { enabled: true, lightModel: { provider: 'openrouter', model: 'free-lite' } },
    { isModelInCatalog: (p, m) => p === 'openrouter' && m === 'free-lite' },
  );
  assert.deepEqual(onValid, { provider: 'openrouter', model: 'free-lite', isSidekick: true });

  const onMissingFallback = await resolveUnitModel(
    'collect',
    primary,
    { enabled: true, lightModel: { provider: 'openrouter', model: 'non-existent' } },
    { isModelInCatalog: () => false },
  );
  assert.deepEqual(onMissingFallback, { provider: 'muse', model: 'qwen4-35b', isSidekick: false });
});

test('v12 并发节拍器：遇 429 自动降速且恢复，且不暴露技术黑话', () => {
  const pacer = new ConcurrencyPacer(4, false);
  assert.equal(pacer.getLimit(), 4);
  const res = pacer.onUnitFailure(new Error('HTTP 429 rate limit'));
  assert.equal(res.transient, true);
  assert.equal(pacer.getLimit(), 2);
  assert.equal(/429/.test(res.plainNote ?? ''), false);
  pacer.onUnitSuccess();
  pacer.onUnitSuccess();
  assert.equal(pacer.getLimit(), 3);
});

test('v12 预算门禁（默认 80 万）+ 缓存不重复计费 + 根/子工具权限严格隔离', () => {
  const settings = defaultSettings();
  assert.equal(settings.defaultBudgetTokens, 800_000);

  const ledger = createLedger('预算与权限测试任务');
  const factors = buildDefaultUniversalFactors(ledger, ['read', 'write']).factors;
  let plan = compilePlanDraft({
    sessionId: 'root-s1',
    cwd: '/tmp',
    ledger,
    factors,
    availableCapabilities: ['read', 'write'],
    settings,
  });

  // 写入 100 万 cacheRead + 10 万 uncached input -> billedTokens 应仅为 10 万！
  plan = recordPlanUsage(plan, { requests: 1, inputTokens: 80_000, outputTokens: 20_000, cacheReadTokens: 1_000_000 }, 'U1');
  assert.equal(plan.usage.billedTokens, 100_000);
  assert.equal(checkBudgetGate(plan).ok, true);

  plan = recordPlanUsage(plan, { requests: 1, inputTokens: 700_000, outputTokens: 5_000 }, 'U2');
  const over = checkBudgetGate(plan);
  assert.equal(over.ok, false);
  assert.match(over.plainNotice, /token 工作额度/);

  const rootAgent = { id: 'root-s1', session: { id: 'root-s1', header: {} } };
  const childAgent = { id: 'child-1', session: { id: 'child-1', header: { parentSession: 'root-s1', origin: 'subagent' } } };
  assert.equal(toolAdmittedFor('dsh_workplan_plan', rootAgent), true);
  assert.equal(toolAdmittedFor('dsh_workplan_report', rootAgent), false);
  assert.equal(toolAdmittedFor('dsh_workplan_report', childAgent), true);
  assert.equal(toolAdmittedFor('dsh_workplan_plan', childAgent), false);
});

test('v12 完整端到端闭环：无 outputSchema、suppressRuntimeContext、tools.restrict、释放 concludeGuard 后 continueUnit 原地修补并终审通过', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'wp12-e2e-'));
  const workDir = join(rootDir, 'ws');
  const storeDir = join(rootDir, 'store-v12');

  const events = new Map();
  let sawOutputSchema = false;
  let suppressedCount = 0;
  const childRestrictions = [];
  const toolGuardsByAgent = new Map();
  const childrenById = new Map();

  let serviceRef = null;
  const ctx = {
    tools: {
      register: () => () => {},
      listNames: () => ['read_file', 'write_file', 'bash', 'web_search'],
    },
    systemPrompt: {
      section: () => () => {},
      context: () => () => {},
    },
    subagents: {
      async startActivation(spec) {
        if ('outputSchema' in spec && spec.outputSchema !== undefined) {
          sawOutputSchema = true;
        }
        assert.ok(Array.isArray(spec.prompt) && spec.prompt[0]?.type === 'text', 'DSH 0.3.0-rc.1 startActivation prompt 必须是 ContentBlock[]');
        assert.ok(spec.signal && typeof spec.signal.aborted === 'boolean', 'DSH 0.3.0-rc.1 startActivation 必须传有效 AbortSignal');
        assert.equal(spec.maxDepth, 1, 'DSH 0.3.0-rc.1 根(0)->子(1) 必须传 maxDepth: 1 才不报 depth 1 exceeds maxDepth 0');
        const childId = spec.childId;
        let guardFn = null;
        const childCtx = {
          systemPrompt: {
            suppressRuntimeContext() {
              suppressedCount += 1;
              return () => {};
            },
          },
          tools: {
            restrict(rule) {
              childRestrictions.push({ childId, rule });
              return () => {};
            },
            guard(fn) {
              guardFn = fn;
              toolGuardsByAgent.set(childId, fn);
              return () => {
                if (toolGuardsByAgent.get(childId) === fn) toolGuardsByAgent.delete(childId);
              };
            },
          },
        };
        const childAgent = {
          id: childId,
          session: { id: childId, cwd: spec.cwd, header: { parentSession: spec.parent.id, origin: 'subagent' } },
          ctx: childCtx,
        };
        childrenById.set(childId, childAgent);
        for (const fn of events.get('agent/created') ?? []) fn({ agent: childAgent });

        let resolveActivation;
        const resultPromise = new Promise((r) => {
          resolveActivation = r;
        });

        // 模拟子步骤首次写入文件：如果是 U4 交付物，第一次故意漏掉 F2 维度，触发原地热续跑修补！
        setTimeout(() => {
          const runDir = spec.cwd || workDir;
          mkdirSync(join(runDir, 'workplan'), { recursive: true });
          const isDeliverable = spec.label.includes('U4');
          const outFile = isDeliverable ? join(runDir, 'workplan', 'final_deliverable.md') : join(runDir, 'workplan', `${childId}.txt`);
          if (spec.label.includes('U1')) {
            writeFileSync(join(runDir, 'workplan', 'u1_evidence.json'), JSON.stringify({ sources: ['web'], findings: ['ok'], gaps: [] }), 'utf8');
            serviceRef.acceptChildReport(childAgent, { summary: 'U1 ok', files: ['workplan/u1_evidence.json'], facts: ['web ok'], gaps: [], coveredFactorIds: ['F1', 'F2'] });
          } else if (spec.label.includes('U2')) {
            writeFileSync(join(runDir, 'workplan', 'u2_computed.json'), JSON.stringify({ metrics: { v: 1 }, assumptions: ['normal'] }), 'utf8');
            serviceRef.acceptChildReport(childAgent, { summary: 'U2 ok', files: ['workplan/u2_computed.json'], facts: ['calc ok'], gaps: [], coveredFactorIds: ['F3'] });
          } else if (spec.label.includes('U3')) {
            writeFileSync(join(runDir, 'workplan', 'u3_analysis.md'), '深度分析'.repeat(300) + ' F1 F2 F3 F4 F5 ', 'utf8');
            serviceRef.acceptChildReport(childAgent, { summary: 'U3 ok', files: ['workplan/u3_analysis.md'], facts: ['analyzed'], gaps: [], coveredFactorIds: ['F1', 'F2', 'F3', 'F4', 'F5'] });
          } else if (isDeliverable) {
            // 故意写少于 800 字触发第 1 轮确定性校验失败 -> continueUnit 热续跑！
            writeFileSync(outFile, '短草稿', 'utf8');
            serviceRef.acceptChildReport(childAgent, { summary: '初稿', files: ['workplan/final_deliverable.md'], facts: [], gaps: [], coveredFactorIds: ['F1'] });
          }
          resolveActivation({ ok: true });
        }, 10);

        return {
          childId,
          result: resultPromise,
          dispose: async () => {},
        };
      },
      async sendMessage(_parent, targetId, content) {
        const childAgent = childrenById.get(targetId);
        const runDir = childAgent.session.cwd || workDir;
        mkdirSync(join(runDir, 'workplan'), { recursive: true });
        // 关键断言：continueUnit 触发前 concludeGuard 必须已经被释放，否则子代理调工具会被拦截！
        assert.equal(toolGuardsByAgent.has(targetId), false);
        const text = content.map((c) => c.text).join('\n');
        assert.match(text, /原地定向修补单/);

        writeFileSync(
          join(runDir, 'workplan', 'final_deliverable.md'),
          `${'全面深入高质量分析报告内容。'.repeat(120)}\nF1 核心驱动要素与主体机理分析\nF2 外部环境、政策/行业与动态因素\nF3 精确计算、量化校验与数据实证\nF4 反面风险、边界失效与替代情景\nF5 用户定制要求与最终成品交付规范`,
          'utf8',
        );
        serviceRef.acceptChildReport(childAgent, {
          summary: '已原地补齐字数与全部分析维度',
          files: ['workplan/final_deliverable.md'],
          facts: ['全部维度完成'],
          gaps: [],
          coveredFactorIds: ['F1', 'F2', 'F3', 'F4', 'F5'],
        });
      },
    },
    effect: (fn) => fn?.(),
    inject: () => {},
    on(eventName, fn) {
      const arr = events.get(eventName) ?? [];
      arr.push(fn);
      events.set(eventName, arr);
      return () => {};
    },
  };

  try {
    writeFileSync(join(rootDir, '.keep'), '');
  } catch {
    // ignore
  }
  const store = new WorkplanStoreV12(storeDir);
  assert.ok(store.rootDir.endsWith('store-v12'));
  const service = apply(ctx, { storeDir });
  serviceRef = service;

  // 创建工作目录
  const fs = await import('node:fs');
  fs.mkdirSync(join(workDir, 'workplan'), { recursive: true });

  const rootRestrictions = [];
  const rootAgent = {
    id: 'root-e2e',
    session: { id: 'root-e2e', cwd: workDir, header: { cwd: workDir, model: { provider: 'muse', model: 'qwen4-35b' } } },
    ctx: {
      tools: {
        restrict(rule) {
          rootRestrictions.push(rule);
          return () => {};
        },
      },
    },
  };

  try {
    service.onAgentCreated({ agent: rootAgent });
    assert.equal(rootRestrictions.length, 1);
    assert.deepEqual(rootRestrictions[0], { deny: ['dsh_workplan_report'] });

    const plan = await service.createOrRefreshPlan({
      agent: rootAgent,
      taskText: '完成全维度研究分析并产出详尽报告（含程序精确计算）',
    });
    const donePlan = await service.runPlan({ agent: rootAgent, planId: plan.id });

    assert.equal(sawOutputSchema, false, '禁止传 outputSchema 与 dsh_workplan_report 冲突');
    assert.ok(suppressedCount >= 4, '子代理应启用 suppressRuntimeContext');
    assert.ok(childRestrictions.length >= 4, '子代理应精确调用 tools.restrict');
    assert.equal(donePlan.state, 'done');
    assert.equal(donePlan.criticReport?.approved, true);
    const deliv = donePlan.units.find((u) => u.spec.deliverable);
    assert.ok(deliv && deliv.repairRounds >= 1, '应完成一次原地热续跑定向修补');
    assert.ok(readFileSync(join(workDir, 'workplan', 'final_deliverable.md'), 'utf8').length > 800);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});
