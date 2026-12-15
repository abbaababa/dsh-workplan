import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

/**
 * 解析真实 DSH 运行时模块目录：
 * - 默认读取全局已安装的 DSH（当前 0.3.0-rc.2），路径按实际安装结构探测；
 * - 可用环境变量 DSH_NODE_MODULES 指向另一份安装（如 rc.1 临时目录）做双版本兼容测试。
 */
function resolveDshNodeModules() {
  const explicit = process.env.DSH_NODE_MODULES;
  const candidates = [
    explicit,
    explicit ? join(explicit, 'node_modules', '@deepseek-ai') : undefined,
    explicit ? join(explicit, 'dsh', 'node_modules', '@deepseek-ai') : undefined,
    '/Users/open/.nvm/versions/node/v26.13.1/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai',
    '/Users/open/.nvm/versions/node/v26.13.1/lib/node_modules/@deepseek-ai',
  ].filter((p) => typeof p === 'string' && p.length > 0);
  return (
    candidates.find((p) => existsSync(join(p, 'cordis', 'lib', 'index.js'))) ?? candidates[candidates.length - 1]
  );
}

const DSH_NODE_MODULES = resolveDshNodeModules();

test('DSH 真实运行时（默认已安装版本，可用 DSH_NODE_MODULES 指定 rc.1/rc.2）Cordis 激活 + 工具 schema/output 校验 + execute + tools.guard + llm.stream 全链路集成验收', async (t) => {
  if (!existsSync(join(DSH_NODE_MODULES, 'cordis', 'lib', 'index.js'))) {
    t.skip(`找不到可用的 @deepseek-ai/dsh 运行时模块目录：${DSH_NODE_MODULES}`);
    return;
  }

  const { Context, Service } = await import(`${DSH_NODE_MODULES}/cordis/lib/index.js`);
  const { SystemPrompt } = await import(`${DSH_NODE_MODULES}/dsh-system-prompt/lib/index.js`);
  const { ToolsService, projectToolSchema } = await import(`${DSH_NODE_MODULES}/dsh-tools/lib/index.js`);
  const nativeReg = await import(`${DSH_NODE_MODULES}/dsh-tool-registry-native/lib/index.js`);
  const plugin = await import('../lib/host.js');

  const storeDir = mkdtempSync(join(tmpdir(), 'wp12-real-dsh-'));
  const ctx = new Context();

  class StubSessionProjections extends Service {
    constructor(c) {
      super(c, 'sessionProjections');
    }
    register() {
      return () => {};
    }
  }
  class StubLlm extends Service {
    constructor(c) {
      super(c, 'llm');
    }
  }

async function settleFibers(fibers, timeoutMs = 1000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    for (const f of fibers) {
      if (f._error) throw f._error;
    }
    if (fibers.every((f) => f.state === 2)) return;
    await new Promise((r) => setTimeout(r, 10));
  }
}

  try {
    // 1. 挂载真实 DSH 核心服务（按实际安装版本）
    const fProj = ctx.plugin(StubSessionProjections);
    const fLlm = ctx.plugin(StubLlm);
    const fSys = ctx.plugin(SystemPrompt);
    const fTools = ctx.plugin(ToolsService);
    const fNative = ctx.plugin(nativeReg);

    await settleFibers([fProj, fLlm, fSys, fTools, fNative]);

    // 2. 激活真实插件（如果 assertToolDefinition / assertSupportedJsonSchema 不通过，这里会直接抛错，复现截图中的启动失败！）
    const pluginFiber = ctx.plugin(plugin, { storeDir });
    await settleFibers([pluginFiber]);
    assert.equal(pluginFiber._error, undefined, `插件激活不应出错: ${pluginFiber._error}`);
    assert.equal(pluginFiber.state, 2, 'dsh-workplan 插件应进入 Cordis ACTIVE(2) 状态');

    // 3. 验证全部 5 个工具已真实挂载并通过 projectToolSchema
    const allTools = ctx.tools.getAll();
    const names = allTools.map((tool) => tool.name);
    for (const expected of [
      'dsh_workplan_plan',
      'dsh_workplan_run',
      'dsh_workplan_status',
      'dsh_workplan_control',
      'dsh_workplan_report',
    ]) {
      assert.ok(names.includes(expected), `应成功注册工具 ${expected}`);
    }
    for (const def of allTools) {
      if (def.name.startsWith('dsh_workplan_')) {
        const projected = projectToolSchema(def, true);
        assert.equal(projected.name, def.name);
        assert.equal(typeof def.output.render, 'function');
      }
    }

    // 4. 验证 tools.guard 真实协议：根代理调用 dsh_workplan_plan 放行，调用 dsh_workplan_report 被拦截；子代理反之
    const rootAgent = { id: 'root-real', session: { id: 'root-real', header: {} } };
    const childAgent = {
      id: 'child-real',
      session: { id: 'child-real', header: { parentSession: 'root-real', origin: 'subagent' } },
    };
    assert.equal(ctx.tools.checkGuards({ name: 'dsh_workplan_plan', args: { task: 'x' }, agent: rootAgent }), undefined);
    const rootReportDeny = ctx.tools.checkGuards({
      name: 'dsh_workplan_report',
      args: { summary: 'x', files: [] },
      agent: rootAgent,
    });
    assert.ok(rootReportDeny && typeof rootReportDeny.reason === 'string');

    assert.equal(
      ctx.tools.checkGuards({ name: 'dsh_workplan_report', args: { summary: 'x', files: [] }, agent: childAgent }),
      undefined,
    );
    const childPlanDeny = ctx.tools.checkGuards({ name: 'dsh_workplan_plan', args: { task: 'x' }, agent: childAgent });
    assert.ok(childPlanDeny && typeof childPlanDeny.reason === 'string');

    // 5. 通过真实 DSH ToolExecutionPipeline 调用 dsh_workplan_status 并校验 output.render 返回的 ContentBlock[]
    const batch = await ctx.tools.execute({
      agent: rootAgent,
      signal: new AbortController().signal,
      calls: [{ id: 'c1', name: 'dsh_workplan_status', arguments: '{}' }],
    });
    assert.equal(batch.results.length, 1);
    const outcome = batch.results[0].result;
    assert.equal(outcome.isError, false);
    assert.ok(Array.isArray(outcome.content) && outcome.content[0]?.type === 'text');
    const rendered = JSON.parse(outcome.content[0].text);
    assert.equal(rendered.ok, false);
    assert.match(rendered.error, /暂无工作计划/);

    // 6. 验证当计划在无 criticReport 时因故 blocked，真实 DSH 执行 dsh_workplan_run 也绝不报 "value is not lossless JSON"
    const runPlanBatch = await ctx.tools.execute({
      agent: rootAgent,
      signal: new AbortController().signal,
      calls: [{ id: 'c2', name: 'dsh_workplan_run', arguments: '{}' }],
    });
    assert.equal(runPlanBatch.results.length, 1);
    const runOutcome = runPlanBatch.results[0].result;
    assert.equal(runOutcome.isError, false, `不应再触发无损JSON校验报错: ${JSON.stringify(runOutcome)}`);
    const runPayload = JSON.parse(runOutcome.content[0].text);
    assert.equal(runPayload.state, 'blocked');
    assert.equal('critic' in runPayload, false);
  } finally {
    await Promise.resolve(ctx.fiber?.dispose?.()).catch(() => {});
    rmSync(storeDir, { recursive: true, force: true });
  }
});

test('v12 llm-adapter 对接真实 DSH llm.stream 分片与错误处理', async () => {
  const { callLlmText } = await import('../lib/runtime/llm-adapter.js');
  const mockStreamLlm = {
    async *stream(opts) {
      assert.equal(opts.messages[0].content[0].type, 'text');
      yield { type: 'text-delta', text: '{"ok":' };
      yield { type: 'text-delta', text: 'true}' };
      yield { type: 'usage', usage: { inputTokens: 120, outputTokens: 15, cacheReadTokens: 400 } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  };
  const res = await callLlmText(mockStreamLlm, { provider: 'muse', model: 'qwen', prompt: 'hi' });
  assert.equal(res.text, '{"ok":true}');
  assert.equal(res.usage.inputTokens, 120);
  assert.equal(res.usage.cacheReadTokens, 400);

  const authErrorStream = {
    async *stream() {
      yield { type: 'finish', reason: { kind: 'error', failure: { status: 401, code: 'AUTH', message: 'unauthorized' } } };
    },
  };
  await assert.rejects(
    () => callLlmText(authErrorStream, { provider: 'bad', model: 'bad', prompt: 'hi' }),
    /401/,
  );
});
