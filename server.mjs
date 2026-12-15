import http from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { apply } from './lib/host.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3120;
const HOST = '127.0.0.1';

// 为预览服务建立隔离的临时工作区与真实 v12 服务路由，供真浏览器端到端操作与验收
const previewRoot = path.join(tmpdir(), `dsh-workplan-v12-preview-${process.pid}`);
const workspaceDir = path.join(previewRoot, 'workspace');
const storeDir = path.join(previewRoot, 'store-v12');
mkdirSync(path.join(workspaceDir, 'workplan'), { recursive: true });
writeFileSync(
  path.join(workspaceDir, 'workplan', 'final_deliverable.md'),
  [
    '# v12 全维度高质量交付示例报告',
    '',
    '## F1 核心驱动要素与主体机理',
    '已结合实时联网核验与结构化拆解，给出核心因果链与验证依据。',
    '',
    '## F2 外部环境与动态因素',
    '已完成资金、消息、政策、市场情绪等全部关联变量分析。',
    '',
    '## F3 程序精确计算结果',
    '所有指标、情景分布与对比表均通过本地脚本计算得出，零文字心算。',
    '',
    '## F4 风险反例与信息缺口说明',
    '已明确列出成立边界与暂缺一手数据的诚实披露。',
  ].join('\n'),
  'utf8',
);

const routes = new Map();
const noop = () => () => {};
const mockCtx = {
  tools: { register: noop, listNames: () => ['read_file', 'write_file', 'bash', 'web_search', 'web_fetch'] },
  systemPrompt: { section: noop, context: noop },
  webServer: {
    register(route) {
      routes.set(route.path, route.handler);
      return () => routes.delete(route.path);
    },
  },
  agents: { get: (id) => (id === 'preview-session-1' ? { id: 'preview-session-1', session: { id: 'preview-session-1', cwd: workspaceDir, header: { cwd: workspaceDir, model: { provider: 'openrouter', model: 'qwen/free' } } } } : undefined) },
  effect(fn) {
    return fn?.();
  },
  inject(_deps, fn) {
    fn(mockCtx);
  },
  on: noop,
};

const service = apply(mockCtx, { storeDir, defaultBudgetTokens: 800_000 });
const sampleAgent = mockCtx.agents.get('preview-session-1');
const demoPlan = await service.createOrRefreshPlan({
  agent: sampleAgent,
  taskText: '完成全面深度行业与个股多维度研究分析报告（要求覆盖资金、消息、情绪、基本面及程序模拟）',
});
service.ingestClarifications('preview-session-1', [
  {
    id: 'ask:pref',
    source: 'ask_user_question',
    question: '希望包含哪些核心维度并输出哪种阅读体验？',
    selected: ['全方位多维度深析 + 移动端易读成品'],
    custom: '数据查不到的地方如实写明缺口，不要编造',
    topicKey: '维度与阅读体验',
    capturedAt: Date.now(),
  },
]);
// 调整演示计划带一些真实用量计数以便面板展示完整状态
const loaded = service.store.loadPlan(demoPlan.id);
if (loaded) {
  service.store.savePlan({
    ...loaded,
    state: 'done',
    usage: {
      requests: 14,
      inputTokens: 162_000,
      outputTokens: 34_000,
      cacheReadTokens: 215_000,
      cacheWriteTokens: 18_000,
      billedTokens: 196_000,
    },
    units: loaded.units.map((u, idx) => ({
      ...u,
      state: 'done',
      ...(idx === loaded.units.length - 1 ? { spec: { ...u.spec, outputs: ['workplan/final_deliverable.md'] } } : {}),
    })),
    factors: loaded.factors.map((f, idx) => ({
      ...f,
      status: idx === loaded.factors.length - 1 ? 'gap_disclosed' : 'covered',
    })),
  });
}

const HOST_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>dsh-workplan v12.0.0 Preview</title>
  <style>body{margin:0;background:#fffaf6;}</style>
</head>
<body>
  <div id="root"></div>
  <script src="/vendor/react.js"></script>
  <script src="/vendor/react-dom.js"></script>
  <script>
    (function () {
      var modFactory = null;
      window.__ModuleLoader__ = {
        load: function (reg) { modFactory = reg.factory; }
      };
      window.__bootV12 = function () {
        var mod = modFactory(function (id) {
          if (id === 'react') return window.React;
          throw new Error('Unknown module ' + id);
        });
        var mainSlot = null;
        var ctx = {
          effect: function (fn) { return fn(); },
          locale: { register: function () {}, bind: function () { return null; } },
          slots: {
            inject: function (_n, f) { f(); },
            register: function (spec, comp) {
              if (spec.name === 'main') mainSlot = { spec: spec, comp: comp };
              return function () {};
            }
          }
        };
        mod.apply(ctx);
        var Comp = mainSlot.comp;
        var props = mainSlot.spec.inject ? mainSlot.spec.inject() : {};
        var rootEl = document.getElementById('root');
        if (window.ReactDOM.createRoot) {
          window.ReactDOM.createRoot(rootEl).render(window.React.createElement(Comp, props));
        } else {
          window.ReactDOM.render(window.React.createElement(Comp, props), rootEl);
        }
      };
    })();
  </script>
  <script src="/client.js" onload="window.__bootV12()"></script>
</body>
</html>`;

async function serveFile(res, filePath, contentType) {
  try {
    const content = await readFile(filePath);
    res.writeHead(200, { 'content-type': contentType, 'cache-control': 'no-store' });
    res.end(content);
  } catch (err) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(String(err));
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  if (url.pathname === '/health') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, version: '12.0.0' }));
    return;
  }
  const routeHandler = routes.get(url.pathname);
  if (routeHandler) {
    await routeHandler(req, res);
    return;
  }
  if (url.pathname === '/client.js') {
    await serveFile(res, path.join(__dirname, 'client.js'), 'application/javascript; charset=utf-8');
    return;
  }
  if (url.pathname === '/vendor/react.js') {
    await serveFile(res, path.join(__dirname, 'node_modules', 'react', 'umd', 'react.production.min.js'), 'application/javascript; charset=utf-8');
    return;
  }
  if (url.pathname === '/vendor/react-dom.js') {
    await serveFile(res, path.join(__dirname, 'node_modules', 'react-dom', 'umd', 'react-dom.production.min.js'), 'application/javascript; charset=utf-8');
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(HOST_HTML);
});

server.listen(PORT, HOST, () => {
  console.log(`dsh-workplan v12.0.0 preview listening on http://${HOST}:${PORT}`);
});
