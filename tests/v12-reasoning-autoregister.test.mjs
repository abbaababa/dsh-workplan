import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { beforeEach } from 'node:test';

import { findKnownEffortProfile } from '../lib/economy/effort-profile.js';
import { resolveUserModelPolicy } from '../lib/runtime/foundation.js';
import {
  queryModelReasoningCapabilities,
  registerModelEffortProfileHint,
} from '../lib/runtime/llm-adapter.js';
import {
  ensureModelReasoningRegistration,
  resetReasoningDiscoveryStateForTests,
} from '../lib/runtime/reasoning-discovery.js';
import { WorkplanServiceV12 } from '../lib/service/service.js';

beforeEach(() => {
  resetReasoningDiscoveryStateForTests();
});

function mockCtx(extra = {}) {
  const ctx = {
    tools: { register: () => () => {}, listNames: () => ['read', 'write', 'bash'] },
    systemPrompt: { section: () => () => {}, context: () => () => {} },
    effect: (fn) => fn?.(),
    inject: () => {},
    on: () => () => {},
    ...extra,
  };
  ctx.inject = (_deps, fn) => fn?.(ctx);
  return ctx;
}

function makeRouteHarness(model, options = {}) {
  const state = {
    supported: options.supported ?? false,
    revision: 27,
    mutations: [],
    describeCalls: 0,
  };
  const value = {
    providers: {
      muse: {
        baseURL: options.baseURL ?? 'https://openrouter.ai/api/v1',
        models: [
          {
            id: model,
            input: ['text'],
            ...(options.existingReasoning !== undefined
              ? { reasoningEfforts: options.existingReasoning }
              : {}),
          },
          ...((options.extraModels ?? []).map((extraId) => ({ id: extraId, input: ['text'] }))),
        ],
      },
    },
  };
  const view = () => ({
    ns: 'llm-pi-ai',
    revision: state.revision,
    value,
    user: value,
    base: {},
  });
  const settings = {
    describe: async () => {
      state.describeCalls += 1;
      return { writable: options.writable ?? true, namespaces: [view()] };
    },
    mutate: async (ns, ops, revision) => {
      state.mutations.push({ ns, ops, revision });
      state.supported = true;
      state.revision += 1;
      const modelEntry = value.providers.muse.models[0];
      modelEntry.reasoningEfforts = ops[0]?.value;
      return view();
    },
  };
  const llm = {
    resolveModelInfo: async (provider, id) => ({
      provider,
      id,
      ...(state.supported
        ? {
            reasoning: {
              efforts: (options.dshEffortsAfter ?? ['low', 'high', 'max']).map((id) => ({ id })),
              ...(options.dshDefaultAfter ? { defaultEffort: options.dshDefaultAfter } : {}),
            },
          }
        : {}),
    }),
    listConfigurableProviders: async () => [
      {
        provider: 'muse',
        settingsNs: 'llm-pi-ai',
        settingsPath: ['providers', 'muse'],
        defaultBaseURL: 'https://openrouter.ai/api/v1',
      },
    ],
  };
  return { state, settings, llm, value };
}

function metadataFetch(seen) {
  return async (url, init) => {
    seen.urls.push(url);
    seen.headers.push(init.headers);
    return {
      ok: true,
      status: 200,
      json: async () => ({
        data: {
          id: 'deepseek/probe',
          reasoning: {
            mandatory: false,
            supported_efforts: ['max', 'high', 'low', 'none'],
            default_effort: 'high',
          },
        },
      }),
    };
  };
}

test('自动登记：只把模型真实声明、DSH 认识的 low/high/max 写入模型条目', async () => {
  const model = 'deepseek/autoregister-a1';
  const { state, settings, llm, value } = makeRouteHarness(model);
  const seen = { urls: [], headers: [] };

  const outcome = await ensureModelReasoningRegistration({
    llm,
    settings,
    provider: 'muse',
    model,
    enabled: true,
    fetchImpl: metadataFetch(seen),
  });

  assert.equal(outcome.state, 'registered');
  assert.equal(outcome.changed, true);
  assert.deepEqual(outcome.efforts, ['low', 'high', 'max']);
  assert.equal(outcome.defaultEffort, 'high', '应使用模型官方默认 high，而不是自行猜');
  assert.equal(state.mutations.length, 1);
  assert.equal(state.mutations[0].ns, 'llm-pi-ai');
  assert.equal(state.mutations[0].revision, 27);
  assert.deepEqual(state.mutations[0].ops, [
    {
      op: 'set',
      path: ['providers', 'muse', 'models', '0', 'reasoningEfforts'],
      value: { low: 'low', high: 'high', max: 'max' },
    },
  ]);
  assert.deepEqual(value.providers.muse.models[0].reasoningEfforts, { low: 'low', high: 'high', max: 'max' });
  assert.deepEqual(seen.urls, [`https://openrouter.ai/api/v1/model/${model}`]);
  assert.equal(seen.headers[0].accept, 'application/json');
  assert.equal(
    'authorization' in seen.headers[0],
    false,
    '公开模型说明接口不需要、也不能携带 API Key',
  );
});


test('五档映射：提供方真实声明 low/medium/high/xhigh/max 时才会全部写入，不乱加', async () => {
  const model = 'qwen/autoregister-a9';
  const all = ['low', 'medium', 'high', 'xhigh', 'max'];
  const harness = makeRouteHarness(model, { dshEffortsAfter: all });
  const seen = { urls: [], headers: [] };
  const outcome = await ensureModelReasoningRegistration({
    llm: harness.llm,
    settings: harness.settings,
    provider: 'muse',
    model,
    enabled: true,
    fetchImpl: async (url, init) => {
      seen.urls.push(url);
      seen.headers.push(init.headers);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            reasoning: {
              supported_efforts: ['max', 'xhigh', 'high', 'medium', 'low', 'none'],
              default_effort: 'xhigh',
            },
          },
        }),
      };
    },
  });
  assert.equal(outcome.state, 'registered');
  assert.equal(outcome.defaultEffort, 'xhigh');
  assert.deepEqual(harness.state.mutations[0].ops[0].value, {
    low: 'low',
    medium: 'medium',
    high: 'high',
    xhigh: 'xhigh',
    max: 'max',
  });
});


test('已核实档案按路由生效：Qwen3.8 的接受集合比生效集合宽，不能套到 OpenRouter 路由', () => {
  const qwen = findKnownEffortProfile({
    provider: 'muse',
    model: 'qwen3.8-max',
    baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  });
  assert.ok(qwen, '阿里云百炼直连路由应命中 Qwen3.8 档案');
  assert.deepEqual(qwen.effectiveEfforts, ['low', 'medium', 'xhigh']);
  assert.equal(qwen.canDisable, true);
  assert.equal(qwen.defaultEffort, 'xhigh');
  assert.ok(qwen.acceptedEfforts.includes('high'));
  assert.ok(qwen.acceptedEfforts.includes('max'));
  assert.ok(qwen.acceptedEfforts.includes('none'));
  assert.equal(
    findKnownEffortProfile({
      provider: 'muse',
      model: 'qwen3.8-max',
      baseURL: 'https://openrouter.ai/api/v1',
    }),
    undefined,
    '同一模型经不同网关路由不能直接套用厂商直连档案',
  );
  assert.equal(
    findKnownEffortProfile({
      provider: 'muse',
      model: 'qwen4-max',
      baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    }),
    undefined,
    'Qwen4 使用 enable_thinking，不属于 Qwen3.8 档位档案',
  );
});

test('DSH 返回接受集合时，能力层只暴露生效档位并带出默认/关闭能力', async () => {
  const model = 'qwen3.8-max';
  const profile = findKnownEffortProfile({
    provider: 'ali-test',
    model,
    baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  });
  assert.ok(profile);
  registerModelEffortProfileHint('ali-test', model, profile);
  const accepted = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'none', 'off'];
  const llm = {
    resolveModelInfo: async (provider, id) => ({
      provider,
      id,
      reasoning: {
        efforts: accepted.map((value) => ({ id: value })),
        defaultEffort: 'high',
      },
    }),
  };
  const caps = await queryModelReasoningCapabilities(llm, 'ali-test', model);
  assert.deepEqual(caps.efforts, ['low', 'medium', 'xhigh', 'off'], '调度层只能看到生效档位与真实关闭档');
  assert.deepEqual(
    caps.acceptedEfforts,
    ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'none'],
    '接受集合只作证据/展示，不因 DSH 的 off 键名冒充提供方接受值',
  );
  assert.equal(caps.defaultEffort, 'xhigh', '采用已核实官方默认档，而不是被别名的 high 误导');
  assert.equal(caps.canDisable, true);
  assert.equal(caps.acceptedEfforts.includes('high'), true);
  assert.equal(caps.efforts.includes('high'), false);
});

test('带已核实档案的模型：只登记生效档位，不需要再查公开模型说明', async () => {
  const model = 'qwen3.8-max';
  const harness = makeRouteHarness(model, {
    baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    dshEffortsAfter: ['low', 'medium', 'xhigh'],
    extraModels: ['another-provider-model'],
  });
  let fetched = 0;
  const outcome = await ensureModelReasoningRegistration({
    llm: harness.llm,
    settings: harness.settings,
    provider: 'muse',
    model,
    enabled: true,
    fetchImpl: async () => {
      fetched += 1;
      throw new Error('已核实档案不应访问 OpenRouter 元数据接口');
    },
  });
  assert.equal(outcome.state, 'registered');
  assert.equal(fetched, 0);
  assert.deepEqual(outcome.efforts, ['low', 'medium', 'xhigh']);
  assert.equal(harness.state.mutations.length, 1);
  assert.deepEqual(harness.state.mutations[0].ops[0].value, {
    low: 'low',
    medium: 'medium',
    xhigh: 'xhigh',
  });
  assert.equal(harness.state.mutations[0].ops.length, 1, '共享路由里混有未核实模型，不能自动加 off 或改路由默认档');
  assert.equal(outcome.defaultEffort, 'xhigh');
});

test('DSH 已经支持时不写设置，但仍然带回官方默认档 high', async () => {
  const model = 'deepseek/autoregister-a2';
  const { state, settings, llm } = makeRouteHarness(model, { supported: true });
  const seen = { urls: [], headers: [] };

  const outcome = await ensureModelReasoningRegistration({
    llm,
    settings,
    provider: 'muse',
    model,
    enabled: true,
    fetchImpl: metadataFetch(seen),
  });

  assert.equal(outcome.state, 'already-supported');
  assert.equal(outcome.changed, false);
  assert.equal(outcome.defaultEffort, 'high');
  assert.equal(state.mutations.length, 0, '已有能力时绝不改配置');
  assert.equal(seen.urls.length, 1, '仍读取公开元数据来拿官方默认档');
});


test('关闭档位：单一路由/同默认档模型可安全写入 off，并保留路由默认档', async () => {
  const model = 'qwen3.8-max';
  const harness = makeRouteHarness(model, {
    baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    dshEffortsAfter: ['low', 'medium', 'xhigh', 'off'],
    dshDefaultAfter: 'xhigh',
  });
  let fetched = 0;
  const outcome = await ensureModelReasoningRegistration({
    llm: harness.llm,
    settings: harness.settings,
    provider: 'muse',
    model,
    enabled: true,
    fetchImpl: async () => {
      fetched += 1;
      throw new Error('已核实档案不应访问 OpenRouter 元数据接口');
    },
  });
  const ops = harness.state.mutations[0].ops;
  assert.equal(fetched, 0);
  assert.equal(outcome.state, 'registered');
  assert.deepEqual(ops[0].value, {
    low: 'low',
    medium: 'medium',
    xhigh: 'xhigh',
    off: 'none',
  });
  assert.deepEqual(ops[1], {
    op: 'set',
    path: ['providers', 'muse', 'reasoning'],
    value: 'xhigh',
  });
  assert.equal(outcome.defaultEffort, 'xhigh', '默认档由路由 reasoning 保留，不会被 off 抢走');
  assert.ok(outcome.efforts.includes('off'), '安全启用后插件能看到真正的关闭档');
});

test('提供方只支持插件允许五档之外的档位时不猜、不写任何档位', async () => {
  const model = 'deepseek/autoregister-a3';
  const { state, settings, llm } = makeRouteHarness(model);
  const outcome = await ensureModelReasoningRegistration({
    llm,
    settings,
    provider: 'muse',
    model,
    enabled: true,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        data: { reasoning: { supported_efforts: ['minimal', 'none'], default_effort: 'minimal' } },
      }),
    }),
  });

  assert.equal(outcome.state, 'unsupported-by-provider');
  assert.equal(state.mutations.length, 0);
});

test('已有推理档位声明（含 false）时不覆盖；设置关闭时不联网、不写配置', async () => {
  const modelFalse = 'deepseek/autoregister-a4';
  const harnessFalse = makeRouteHarness(modelFalse, { existingReasoning: false });
  const outcomeFalse = await ensureModelReasoningRegistration({
    llm: harnessFalse.llm,
    settings: harnessFalse.settings,
    provider: 'muse',
    model: modelFalse,
    enabled: true,
    fetchImpl: metadataFetch({ urls: [], headers: [] }),
  });
  assert.equal(outcomeFalse.state, 'existing-declaration');
  assert.equal(harnessFalse.state.mutations.length, 0, '用户明确关闭的声明不能被覆盖');

  const modelDisabled = 'deepseek/autoregister-a5';
  const harnessDisabled = makeRouteHarness(modelDisabled);
  const outcomeDisabled = await ensureModelReasoningRegistration({
    llm: harnessDisabled.llm,
    settings: harnessDisabled.settings,
    provider: 'muse',
    model: modelDisabled,
    enabled: false,
    fetchImpl: async () => {
      throw new Error('设置关闭时不应联网');
    },
  });
  assert.equal(outcomeDisabled.state, 'disabled');
  assert.equal(harnessDisabled.state.mutations.length, 0);
});

test('项目设置：自动登记默认开启，可显式关闭并通过规划模型策略使用官方默认档', async () => {
  const model = 'deepseek/autoregister-a6';
  const harness = makeRouteHarness(model, { supported: true });
  // Ensure our service test's global fetch stands in for the public OpenRouter GET.
  const originalFetch = globalThis.fetch;
  let fetched = 0;
  globalThis.fetch = async () => {
    fetched += 1;
    return {
      ok: true,
      status: 200,
      json: async () => ({
        data: { reasoning: { supported_efforts: ['max', 'high', 'low', 'none'], default_effort: 'high' } },
      }),
    };
  };
  try {
    const ctx = mockCtx({
      llm: harness.llm,
      settingsController: harness.settings,
    });
    const dir = mkdtempSync(join(tmpdir(), 'wp12-autoreg-service-'));
    const agent = {
      id: 'root-autoreg',
      session: { id: 's-autoreg', cwd: dir, header: {} },
      model: { current: () => ({ provider: 'muse', model }) },
    };
    try {
      const service = new WorkplanServiceV12(ctx, { storeDir: join(dir, 'store') });
      const defaults = service.getSettings();
      assert.equal(defaults.reasoningAutoRegister, true);

      await service.refreshModelReasoningForAgent(agent);
      assert.equal(fetched, 1);
      assert.equal(harness.state.mutations.length, 0, 'DSH 已支持，服务只带回默认档而不改配置');

      const disabled = service.updateSettings({ reasoningAutoRegister: false });
      assert.equal(disabled.reasoningAutoRegister, false);
      const loaded = service.getSettings();
      assert.equal(loaded.reasoningAutoRegister, false);

      const policy = await resolveUserModelPolicy(agent, harness.llm, { providerDefaultEffort: 'high' });
      assert.equal(policy?.effortSource, 'model-default');
      assert.equal(policy?.mainEffort, 'high');
      assert.equal(policy?.defaultEffort, 'high');
      assert.deepEqual(policy?.supportedEfforts, ['low', 'high', 'max']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('计划记录：接受集合、生效集合、默认档与关闭能力随模型策略保存', async () => {
  const model = 'qwen3.8-max';
  const profile = findKnownEffortProfile({
    provider: 'ali-record',
    model,
    baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  });
  assert.ok(profile);
  registerModelEffortProfileHint('ali-record', model, profile);
  const rawAccepted = [...profile.acceptedEfforts, 'off'];
  const llm = {
    resolveModelInfo: async (provider, id) => ({
      provider,
      id,
      reasoning: { efforts: rawAccepted.map((value) => ({ id: value })) },
    }),
  };
  const agent = {
    id: 'root-record',
    session: { id: 's-record', cwd: tmpdir(), header: {} },
    model: { current: () => ({ provider: 'ali-record', model }) },
  };
  const policy = await resolveUserModelPolicy(agent, llm);
  assert.deepEqual(policy.supportedEfforts, ['low', 'medium', 'xhigh', 'off']);
  assert.deepEqual(policy.acceptedEfforts, profile.acceptedEfforts);
  assert.deepEqual(policy.effectiveEfforts, ['low', 'medium', 'xhigh', 'off']);
  assert.equal(policy.defaultEffort, 'xhigh');
  assert.equal(policy.mainEffort, 'xhigh');
  assert.equal(policy.canDisable, true);
  assert.equal(policy.effortProfileSource, profile.source);
  assert.equal(policy.effortProfileCapturedAt, profile.capturedAt);
});

test('用户显式选档优先于模型官方默认；无 DSH 明细时仍不编造档位', async () => {
  const agentWithChoice = {
    id: 'root-autoreg-choice',
    session: { id: 's-autoreg-choice', cwd: tmpdir(), header: {} },
    model: { current: () => ({ provider: 'muse', model: 'deepseek/autoregister-a7', reasoningEffort: 'low' }) },
  };
  const llm = {
    resolveModelInfo: async (provider, id) => ({
      provider,
      id,
      reasoning: { efforts: [{ id: 'low' }, { id: 'high' }, { id: 'max' }] },
    }),
  };
  const policy = await resolveUserModelPolicy(agentWithChoice, llm, { providerDefaultEffort: 'high' });
  assert.equal(policy?.effortSource, 'user-selected');
  assert.equal(policy?.mainEffort, 'low');
  assert.equal(policy?.ceilingEffort, 'low');

  const agentNoDetail = {
    id: 'root-autoreg-nodetail',
    session: { id: 's-autoreg-nodetail', cwd: tmpdir(), header: {} },
    model: { current: () => ({ provider: 'muse', model: 'deepseek/autoregister-a8' }) },
  };
  const unknownLlm = { resolveModelInfo: async (provider, id) => ({ provider, id }) };
  const unknownPolicy = await resolveUserModelPolicy(agentNoDetail, unknownLlm, {
    providerDefaultEffort: 'high',
  });
  assert.equal(unknownPolicy?.supportedEfforts, undefined);
  assert.equal(unknownPolicy?.mainEffort, undefined, '模型能力不明时不套用默认 high');
});
