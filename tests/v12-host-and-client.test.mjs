import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import { apply, name, PLUGIN_VERSION, PROMPT_SECTION, meta } from '../lib/host.js';

test('v12 宿主插件入口、提示段长度与 v12 HTTP 路由行为', async () => {
  assert.equal(name, 'dsh-workplan');
  // 版本号单一来源：必须与 package.json 一致（治"硬编码漂移"根因，不再写死具体数字）
  const pkgVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  assert.equal(PLUGIN_VERSION, pkgVersion);
  assert.ok(PROMPT_SECTION.includes(`dsh-workplan ${pkgVersion}：`), '常驻提示段应携带当前版本');
  assert.ok(PROMPT_SECTION.length <= 220, `PROMPT_SECTION 过长：${PROMPT_SECTION.length}`);
  assert.deepEqual(meta.routes, [
    '/dsh-workplan/v12/plans',
    '/dsh-workplan/v12/control',
    '/dsh-workplan/v12/artifact',
    '/dsh-workplan/v12/settings',
    '/dsh-workplan/v12/status/stream',
  ]);

  const storeDir = mkdtempSync(join(tmpdir(), 'wp12-host-'));
  const routes = new Map();
  const tools = [];
  const ctx = {
    tools: {
      register: (t) => {
        tools.push(t.name);
        return () => {};
      },
      listNames: () => ['read_file', 'write_file', 'bash', 'web_search'],
    },
    systemPrompt: {
      section: () => () => {},
      context: () => () => {},
    },
    webServer: {
      register(r) {
        routes.set(r.path, r.handler);
        return () => {};
      },
    },
    effect: (fn) => fn?.(),
    inject: (_deps, fn) => fn(ctx),
    on: () => () => {},
  };

  try {
    apply(ctx, { storeDir });
    assert.ok(tools.includes('dsh_workplan_plan'));
    assert.ok(tools.includes('dsh_workplan_run'));
    assert.ok(tools.includes('dsh_workplan_report'));
    assert.equal(routes.size, 5);

    // 验证 /dsh-workplan/v12/settings GET & POST
    const settingsHandler = routes.get('/dsh-workplan/v12/settings');
    let resBody = '';
    const mockRes = {
      statusCode: 0,
      setHeader() {},
      end(b) {
        resBody = String(b || '');
      },
    };
    await settingsHandler({ method: 'GET', url: '/dsh-workplan/v12/settings' }, mockRes);
    assert.equal(mockRes.statusCode, 200);
    const parsedGet = JSON.parse(resBody);
    assert.equal(parsedGet.settings.defaultBudgetTokens, 800_000);
    assert.equal(parsedGet.settings.sidekick.enabled, false);
  } finally {
    rmSync(storeDir, { recursive: true, force: true });
  }
});

test('v12 前端产物 client.js 可被 DSH __ModuleLoader__ 干净加载且零技术黑话', () => {
  const clientCode = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  assert.equal(/Object\.defineProperty\(exports|module\.exports\s*=/.test(clientCode), false, 'client.js 必须是纯净经典脚本');

  let registered = null;
  const fakeWindow = {
    __ModuleLoader__: {
      load(reg) {
        registered = reg;
      },
    },
    localStorage: {
      getItem: () => null,
      setItem: () => {},
    },
  };
  const fakeDoc = {
    getElementById: () => null,
    createElement: () => ({ id: '', textContent: '', remove() {} }),
    head: { appendChild() {} },
  };
  const context = vm.createContext({
    window: fakeWindow,
    document: fakeDoc,
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    setInterval,
    clearInterval,
    console,
  });
  vm.runInContext(clientCode, context);

  assert.ok(registered, 'window.__ModuleLoader__.load 应被调用');
  assert.equal(registered.id, 'dsh-workplan');

  const fakeReact = {
    createElement: (...args) => ({ args }),
    Component: class {},
    useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
  };
  const mod = registered.factory((id) => (id === 'react' ? fakeReact : null));
  assert.deepEqual([...mod.inject], ['slots', 'locale', 'layout']);
  assert.equal(mod.internals.PLANS_ENDPOINT, '/dsh-workplan/v12/plans');
  assert.equal(mod.internals.SETTINGS_ENDPOINT, '/dsh-workplan/v12/settings');

  // 验证前端英文/中文文本与样式不含生涩底层黑话，且包含全视口滚动与暖色可爱主题
  const zhAll = JSON.stringify(mod.locales.zh);
  assert.equal(/\b429\b|\bAIMD\b|KV\s*Cache|\bDAG\b|Token\s*Pressure/i.test(zhAll), false);

  const styleText = mod.internals.STYLE_TEXT;
  assert.match(styleText, /height:\s*100%/);
  assert.match(styleText, /overflow-y:\s*auto/);
  assert.match(styleText, /#fff7ef/);
  assert.equal(/--wp-bg:\s*var\(--dsw-alias-bg-page/.test(styleText), false, '禁止让宿主冷灰变量覆盖暖色背景');

  // 验证分阶段分组、推理档位标签与精细进度计算
  const stages = mod.internals.groupUnitsByStage([
    { spec: { id: 'U1', title: '采证', role: 'collect', dependsOn: [], outputs: ['a.json'] }, state: 'done' },
    { spec: { id: 'U2', title: '精算', role: 'compute', dependsOn: ['U1'], outputs: ['b.json'] }, state: 'running' },
    { spec: { id: 'U3', title: '终稿', role: 'synthesize', dependsOn: ['U2'], outputs: ['c.html'], deliverable: true }, state: 'pending' },
  ]);
  assert.equal(stages.length, 3);
  assert.equal(stages[0].stageIndex, 1);
  assert.equal(stages[2].stageIndex, 3);

  const badge = mod.internals.effortBadgeOf('medium', 'low');
  assert.match(badge.label, /均衡思考档/);
  assert.match(badge.escalatedNote ?? '', /自动加力/);
  const noEffortBadge = mod.internals.effortBadgeOf('fixed');
  assert.equal(noEffortBadge.label, '档位未下发', 'DSH 没给档位信息时不能冒充模型固定档');
  assert.equal(noEffortBadge.tone, 'warn');
  const clientBundleForEffort = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  assert.match(clientBundleForEffort, /计划：/, '界面必须同时标出计划档位，不能只给一个模糊标签');
  assert.match(clientBundleForEffort, /工作量字数/, '界面要显示工作账本的工作量尺子');
  assert.match(clientBundleForEffort, /请求次数/, '界面要显示请求次数尺子');
  assert.match(clientBundleForEffort, /回合\/返修轮/, '界面要显示回合/返修轮尺子');
  assert.match(clientBundleForEffort, /免费模型配额日历/, '免费模型要能看到配额规则与预计天数');

  const prog = mod.internals.computePlanProgress({
    state: 'running',
    units: [
      { spec: { id: 'U1', title: '采证', role: 'collect', dependsOn: [], outputs: [] }, state: 'done' },
      { spec: { id: 'U2', title: '精算', role: 'compute', dependsOn: ['U1'], outputs: [] }, state: 'running' },
    ],
  });
  assert.equal(prog.currentStage, 2);
  assert.equal(prog.totalStages, 2);
  assert.ok(prog.percent >= 70 && prog.percent < 100);
});

test('v12 client.js 在同一窗口多次加载、combo 拼接及未失效重复执行时均零 SyntaxError 崩溃', () => {
  const clientCode = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  const withoutComments = clientCode
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '')
    .replace(/^\s*"use strict";\s*/, '')
    .trim();
  assert.ok(withoutComments.startsWith('(function () {'), 'client.js 必须以 IIFE 闭包包裹全部运行时代码');
  assert.ok(withoutComments.endsWith('})();'), 'client.js 必须以 })(); 结束 IIFE 闭包');

  // 确认最外层不存在裸 let/const/class/function（忽略注释与 "use strict"）
  assert.equal(/^(let|const|class|function)\s+/m.test(withoutComments), false, '不允许在全局词法作用域声明顶层变量或类');

  const registrations = [];
  let mode = 'normal';
  const fakeWindow = {
    __ModuleLoader__: {
      load(reg) {
        if (mode === 'duplicate') {
          throw new Error('client-modules: duplicate factory registration for "dsh-workplan"');
        }
        registrations.push(reg);
      },
    },
    localStorage: {
      getItem: () => null,
      setItem: () => {},
    },
  };
  const fakeDoc = {
    getElementById: () => null,
    createElement: () => ({ id: '', textContent: '', remove() {} }),
    head: { appendChild() {} },
  };
  const context = vm.createContext({
    window: fakeWindow,
    globalThis: undefined,
    self: undefined,
    document: fakeDoc,
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    setInterval,
    clearInterval,
    console,
  });
  context.globalThis = context;
  context.self = context;

  // 第 1 次执行（首次首屏加载）
  vm.runInContext(clientCode, context, { filename: 'client.js#run1' });
  assert.equal(registrations.length, 1);

  // 第 2 次执行（模拟 invalidate() 后的重试/切换/HMR 重载）
  vm.runInContext(clientCode, context, { filename: 'client.js#run2' });
  assert.equal(registrations.length, 2);

  // 第 3 次执行（模拟未经过 invalidate() 的重复脚本求值：应安全吞掉 duplicate factory registration）
  mode = 'duplicate';
  assert.doesNotThrow(() => {
    vm.runInContext(clientCode, context, { filename: 'client.js#run3-duplicate' });
  });

  // 模拟 DSH combo 拼包与兄弟插件已存在全局 ReactImpl/h 的冲突场景
  mode = 'normal';
  const comboScript = `let ReactImpl = 1; const h = 2;\n${clientCode};\n${clientCode}`;
  const comboRegs = [];
  const comboCtx = vm.createContext({
    window: { __ModuleLoader__: { load: (r) => comboRegs.push(r.id) } },
    document: fakeDoc,
    console,
  });
  vm.runInContext(comboScript, comboCtx, { filename: 'plugins-combo.js' });
  assert.deepEqual(comboRegs, ['dsh-workplan', 'dsh-workplan']);
});

test('v12 client.js 可被真实 DSH dsh-client-modules 系统加载、失效重同步并完成 apply 与 ErrorBoundary 渲染', async (t) => {
  const clientCode = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  const explicitModules = process.env.DSH_NODE_MODULES;
  const clientModulesCandidates = [
    explicitModules ? join(explicitModules, 'dsh-client-modules', 'lib', 'client.js') : undefined,
    explicitModules
      ? join(explicitModules, 'node_modules', '@deepseek-ai', 'dsh-client-modules', 'lib', 'client.js')
      : undefined,
    '/Users/open/.nvm/versions/node/v26.13.1/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-modules/lib/client.js',
  ].filter((p) => typeof p === 'string' && p.length > 0);
  const clientModulesBundlePath = clientModulesCandidates.find((p) => existsSync(p));
  // 这是“本机装有真实 DSH”时的集成验收，不应要求 GitHub CI 或其它开发机也装着全局 DSH。
  // 找不到就明确跳过；本机可通过 DSH_NODE_MODULES 指向自己的 DSH node_modules 来运行这条深度检查。
  if (!clientModulesBundlePath) {
    t.skip('未找到真实 DSH client-modules 产物；跳过本机集成验收（可用 DSH_NODE_MODULES 指定路径）');
    return;
  }
  const clientModulesCode = readFileSync(clientModulesBundlePath, 'utf8');

  const registeredSlots = [];
  const registeredLocales = [];
  const styleNodes = new Map();
  const fakeDoc = {
    getElementById: (id) => styleNodes.get(id) ?? null,
    createElement: (tag) => ({
      tag,
      id: '',
      textContent: '',
      remove() {
        styleNodes.delete(this.id);
      },
    }),
    head: {
      appendChild(node) {
        if (node.id) styleNodes.set(node.id, node);
      },
    },
  };

  // 构建与真实 DSH index-inject 完全一致的 window.__ModuleLoader__ 队列与 Live 切换逻辑
  const pendingQueue = [];
  const sandbox = {
    console,
    document: fakeDoc,
    navigator: {},
    location: { href: 'http://127.0.0.1:3081/' },
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    setInterval,
    clearInterval,
    Object,
    Array,
    Map,
    Set,
    Error,
    Promise,
    JSON,
    Reflect,
    Symbol,
    AggregateError,
    encodeURIComponent,
    AbortController,
    window: null,
    globalThis: null,
    self: null,
  };
  sandbox.window = {
    __ModuleLoader__: {
      mode: 'queue',
      pendingQueue,
      load(reg) {
        pendingQueue.push(reg);
      },
      create(options) {
        const idx = pendingQueue.findIndex((r) => r.id === '@deepseek-ai/dsh-client-modules');
        const reg = pendingQueue[idx];
        pendingQueue.splice(idx, 1);
        const exports = reg.factory((spec) => {
          throw new Error(`unexpected bootstrap external: ${spec}`);
        });
        return exports.createClientModuleSystem(this, { id: reg.id, exports }, options);
      },
    },
    localStorage: { getItem: () => null, setItem: () => {} },
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  vm.createContext(sandbox);

  // 先执行真实 DSH bootstrap bundle，再执行真实 createClientModuleSystem
  vm.runInContext(clientModulesCode, sandbox, { filename: 'dsh-client-modules/client.js' });

  class FakeReactComponent {
    constructor(props) {
      this.props = props;
    }
  }
  const fakeReact = {
    Component: FakeReactComponent,
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
  };

  let bundleExecCount = 0;
  const modSys = sandbox.window.__ModuleLoader__.create({
    boot: {
      rev: 'test-boot-rev',
      release: { version: '0.3.0-rc.1' },
      entries: [
        {
          id: 'dsh-workplan',
          url: 'plugins/??dsh-workplan/client.js&rev=rev1',
          rev: 'rev1',
          immediately: true,
        },
      ],
      batches: [
        {
          phase: 'application',
          url: 'plugins/??dsh-workplan/client.js&rev=rev1',
          rev: 'rev1',
          entries: ['dsh-workplan'],
        },
      ],
    },
    staticModules: [
      { id: 'react', factory: () => fakeReact },
    ],
    loadBundle: async (url) => {
      assert.ok(url.includes('dsh-workplan/client.js'), `unexpected bundle url: ${url}`);
      bundleExecCount += 1;
      // 在同一个 browser window VM 中重复执行经典脚本！
      vm.runInContext(clientCode, sandbox, { filename: url });
    },
  });

  // 1. 首次加载并实例化
  const exp1 = await modSys.import('dsh-workplan');
  assert.equal(bundleExecCount, 1);
  assert.equal(exp1.id, 'dsh-workplan');

  // 验证 apply(ctx) 及 ErrorBoundary 在真实 React Component 继承下正常工作
  const cleanups = [];
  exp1.apply({
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === 'function') cleanups.push(cleanup);
    },
    locale: {
      register(ns, lang, dict) {
        registeredLocales.push({ ns, lang, keys: Object.keys(dict).length });
        return () => {};
      },
      bind: () => (k) => k,
    },
    slots: {
      inject(name, factory) {
        registeredSlots.push(name);
        factory();
      },
      register: () => () => {},
    },
    layout: { selectPanel() {} },
  });
  assert.deepEqual(registeredSlots, ['main', 'sidebar.panellist', 'conversation.input.dock']);
  assert.equal(registeredLocales.length, 2);
  assert.ok(styleNodes.has('dsh-workplan-v12-styles'));
  const eb = new exp1.components.ErrorBoundary({ children: 'ok-child' });
  assert.ok(eb instanceof FakeReactComponent);
  assert.equal(eb.render(), 'ok-child');
  const derived = exp1.components.ErrorBoundary.getDerivedStateFromError(new Error('boom'));
  assert.equal(derived.hasError, true);
  assert.equal(derived.message, 'boom');
  for (const fn of cleanups) fn();
  assert.equal(styleNodes.size, 0);

  // 2. 模拟用户在界面点击「重试本页面同步」或关闭再开启插件：invalidate -> 同一窗口再次 import！
  modSys.invalidate('dsh-workplan', 'rev2');
  const exp2 = await modSys.import('dsh-workplan');
  assert.equal(bundleExecCount, 2);
  assert.equal(exp2.id, 'dsh-workplan');
});
