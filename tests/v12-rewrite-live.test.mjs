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

test('并发 CAS：旧快照不能覆盖新进度，updatePlan 冲突后重读重试', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-cas-'));
  try {
    const store = new WorkplanStoreV12(join(dir, 'store'));
    const plan = makePlan({ cwd: dir, sessionId: 's-cas', planId: 'wp12-cas' });
    const saved = store.savePlan(plan);
    const staleA = store.loadPlan(plan.id);
    const staleB = store.loadPlan(plan.id);
    assert.ok(staleA?.revision && staleB?.revision);
    store.savePlan({ ...staleA, title: 'A 的新进度' }, { expectedRevision: staleA.revision });
    assert.throws(
      () => store.savePlan({ ...staleB, title: 'B 的旧进度' }, { expectedRevision: staleB.revision }),
      (err) => err instanceof PlanRevisionConflictError,
    );
    assert.equal(store.loadPlan(plan.id)?.title, 'A 的新进度');

    const original = store.savePlan.bind(store);
    let injected = false;
    store.savePlan = (next, options) => {
      if (!injected && options?.expectedRevision !== undefined) {
        injected = true;
        const before = store.loadPlan(next.id);
        original({ ...before, title: '另一个操作刚写入' }, { expectedRevision: options.expectedRevision });
        throw new PlanRevisionConflictError(next.id, options.expectedRevision, store.loadPlan(next.id).revision);
      }
      return original(next, options);
    };
    const final = store.updatePlan(plan.id, (latest) => ({ ...latest, title: '重试后写入' }));
    store.savePlan = original;
    assert.equal(final?.title, '重试后写入');
    assert.ok((final?.revision ?? 0) > (saved.revision ?? 0) + 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function sseHarness() {
  const req = new EventEmitter();
  req.method = 'GET';
  const res = {
    statusCode: 0,
    headers: {},
    chunks: [],
    closeListeners: [],
    writableEnded: false,
    setHeader(name, value) {
      this.headers[String(name).toLowerCase()] = value;
    },
    flushHeaders() {},
    write(chunk) {
      this.chunks.push(String(chunk));
      return true;
    },
    end(chunk) {
      if (chunk) this.chunks.push(String(chunk));
      this.writableEnded = true;
    },
    on(event, fn) {
      if (event === 'close') this.closeListeners.push(fn);
      return this;
    },
    emitClose() {
      for (const fn of this.closeListeners) fn();
    },
  };
  return { req, res };
}

const tick = (ms = 80) => new Promise((resolveTick) => setTimeout(resolveTick, ms));

test('SSE 状态推送：鉴权路由、首帧快照、只推当前会话、增量更新、总览通知且不调用模型', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-sse-'));
  try {
    const registrations = new Map();
    const calls = { complete: 0, stream: 0 };
    const ctx = mockCtx({
      webServer: {
        register(r) {
          registrations.set(r.path, r);
          return () => {};
        },
      },
      llm: {
        complete: async () => {
          calls.complete += 1;
          return { text: '{}' };
        },
        stream: async () => {
          calls.stream += 1;
          return { text: '{}' };
        },
      },
    });
    const service = apply(ctx, { storeDir: join(dir, 'store') });
    const plan = makePlan({ cwd: dir, sessionId: 's-sse-1', planId: 'wp12-sse-1' });
    service.store.savePlan(plan);
    const route = registrations.get('/dsh-workplan/v12/status/stream');
    assert.ok(route, '状态长连接路由必须注册');
    assert.equal(route.auth, 'required', '状态长连接必须沿用 DSH 登录鉴权，不能匿名');
    assert.equal(route.kind, 'exact');

    const one = sseHarness();
    one.req.url = '/dsh-workplan/v12/status/stream?sessionId=s-sse-1';
    route.handler(one.req, one.res);
    await tick(10);
    assert.equal(one.res.statusCode, 200);
    assert.match(String(one.res.headers['content-type']), /text\/event-stream/);
    let text = one.res.chunks.join('');
    assert.match(text, /event: snapshot/);
    assert.match(text, /"sessionId":"s-sse-1"/);
    const firstRevision = service.store.loadPlan(plan.id).revision;

    service.store.savePlan({ ...service.store.loadPlan(plan.id), title: '新标题一' });
    await tick();
    text = one.res.chunks.join('');
    assert.ok(text.split('event: snapshot').length >= 3, '变化后必须推送新的完整快照');
    assert.match(text, /"title":"新标题一"/);
    const secondRevision = service.store.loadPlan(plan.id).revision;
    assert.ok(secondRevision > (firstRevision ?? 0));

    // 只有内存里的“正在等什么”变化时，也必须立刻推一份新快照；不能等计划落盘才更新。
    service.store.savePlan({ ...service.store.loadPlan(plan.id), state: 'running' });
    await tick();
    const runningRevision = service.store.loadPlan(plan.id).revision;
    const now = Date.now();
    service.reportLiveWait(plan.id, 's-sse-1', {
      kind: 'review',
      label: '正在终审核对第 3/28 批',
      detail: '已审 30/406 条',
      startedAt: now - 12_000,
      updatedAt: now - 3_000,
      current: 3,
      total: 28,
    });
    await tick();
    text = one.res.chunks.join('');
    assert.match(text, /"wait":\{"kind":"review"/, '等待进度必须进入会话快照');
    assert.match(text, /正在终审核对第 3\/28 批/);
    assert.match(text, /已审 30\/406 条/);
    assert.equal(service.store.loadPlan(plan.id).revision, runningRevision, '等待进度只进内存，不应虚增计划修订号');
    const live = service.liveStatusForSession('s-sse-1')?.status;
    assert.equal(live?.wait?.label, '正在终审核对第 3/28 批');
    assert.match(live?.latestReason ?? '', /已审 30\/406 条/);
    const chunkCount = one.res.chunks.length;

    const other = makePlan({ cwd: dir, sessionId: 's-sse-other', planId: 'wp12-sse-other' });
    service.store.savePlan(other);
    await tick();
    assert.equal(one.res.chunks.length, chunkCount, '别的会话变化不能串进当前会话的底部条');
    assert.equal(one.res.chunks.join('').includes('s-sse-other'), false);

    const all = sseHarness();
    all.req.url = '/dsh-workplan/v12/status/stream';
    route.handler(all.req, all.res);
    await tick(10);
    assert.match(all.res.chunks.join(''), /event: ready/);
    service.store.savePlan({ ...service.store.loadPlan(other.id), title: '别的会话更新' });
    await tick();
    assert.match(all.res.chunks.join(''), /event: changed/);
    assert.equal(calls.complete + calls.stream, 0, '实时状态推送不调用模型、不产生费用');

    one.req.emit('close');
    all.req.emit('close');
    await tick(10);
    service.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('总览与底部条共用同源状态；旧 done 但未语义核验的状态不能冒充已核验交付', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-status-'));
  try {
    const base = makePlan({ cwd: dir, sessionId: 's-status', planId: 'wp12-status' });
    const unverified = {
      ...base,
      state: 'done',
      criticReport: completedCritic({ approved: true, auditState: 'structure_only', assertionCount: 0 }),
    };
    const service = new WorkplanServiceV12(mockCtx(), { storeDir: join(dir, 'store') });
    service.store.savePlan(unverified);
    const live = service.liveStatus(unverified);
    assert.notEqual(live.phase, 'verified');
    assert.notEqual(live.statusLabel, '已核验交付');
    assert.equal(live.phase, 'partial');
    assert.equal(service.liveStatusForSession('s-status')?.status.revision, service.store.loadPlan(base.id).revision);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test('界面交付：官方输入框上方槽位、无整页轮询、断线说实话', () => {
  const source = readFileSync(new URL('../src/client.ts', import.meta.url), 'utf8');
  const built = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-conversation'));
  for (const text of [source, built]) {
    assert.match(text, /conversation\.input\.dock/, '底部状态条必须挂在官方输入框上方槽位');
    assert.doesNotMatch(text, /暂无进行中的计划/, '没有开工时不得显示常驻空状态条或占位文案');
    assert.match(text, /dockVisible !== true[\s\S]{0,30}return null/, '状态条必须按真实开工状态隐藏，停止/暂停后仍可显示');
    assert.match(text, /grid-template-areas: "dot title reason tail"/, '桌面端状态条必须保持一行紧凑布局');
    assert.match(
      text,
      /grid-template-areas: "dot title tail" "reason reason reason"/,
      '手机端状态条应只占标题行和说明行，不能拆成三行松散排版',
    );
    assert.match(text, /EventSource/, '必须使用服务端主动推送而不是轮询');
    assert.match(text, /连接中断·可能过期/, '断线必须明确说可能过期');
    assert.match(text, /实时连接中断/, '不能假装还在实时');
    assert.equal(/暂无进行中的计划/.test(text), false, '状态条不得包含常驻占位文案');
    assert.match(text, /--dsh-composer-side-clearance/, '状态条左右宽度必须沿用 DSH 官方边距变量');
    assert.match(text, /--dsh-composer-dock-inset/, '状态条左右宽度必须沿用 DSH 官方 dock inset');
    assert.match(text, /--dsh-composer-card-max-width/, '状态条最大宽度必须与官方状态条相同');
    assert.match(text, /上次进展/, '等待中必须显示上次进展，不能只剩一个转圈');
    assert.match(text, /已等 /, '等待中必须显示已等时长');
    assert.match(text, /模型可能卡住/, '长时间没有新回复时必须如实提示可能卡住');
    assert.equal(/\.wp12-live-dock\s*\{[^}]*width:\s*calc\(100%\s*-\s*32px\)/.test(text), false);
    assert.equal(/\.wp12-live-dock\s*\{[^}]*width:\s*calc\(100%\s*-\s*16px\)/.test(text), false);
    assert.equal(
      /setInterval\([\s\S]{0,160}loadAll|loadAll[\s\S]{0,80}5_000/.test(text),
      false,
      '不能再用五秒整页轮询假装实时',
    );
  }
  assert.match(source, /质量校准卡/, '界面必须展示质量卡');
  assert.match(source, /固定任务合同/, '界面必须展示用户可核对的合同');
});

test('动作白名单：已完成计划不能被 resume 或调预算，非法越级动作直接拒绝', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-actions-'));
  try {
    const service = new WorkplanServiceV12(mockCtx(), { storeDir: join(dir, 'store') });
    const done = {
      ...makePlan({ cwd: dir, sessionId: 's-actions', planId: 'wp12-actions' }),
      state: 'done',
      criticReport: completedCritic(),
    };
    service.store.savePlan(done);
    const agent = rootAgent('s-actions', dir);
    for (const action of ['resume', 'budget', 'accept_gaps', 'disable_usd_limit']) {
      const res = await service.control({
        sessionId: agent.session.id,
        planId: done.id,
        agent,
        action,
        ...(action === 'budget' ? { value: 900_000 } : {}),
      });
      assert.equal(res.ok, false, `已完成计划不允许 action=${action}`);
    }
    assert.equal(service.store.loadPlan(done.id)?.state, 'done');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
