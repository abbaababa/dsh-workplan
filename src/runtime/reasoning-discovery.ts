import type {
  LlmConfigurableProviderLike,
  LlmServiceLike,
  SettingsControllerLike,
  SettingsNamespaceViewLike,
  SettingsPathOpLike,
} from './host-types.js';
import {
  invalidateModelReasoningCache,
  queryModelReasoningCapabilities,
  registerModelEffortProfileHint,
  resetModelEffortProfileHintsForTests,
} from './llm-adapter.js';
import { findKnownEffortProfile } from '../economy/effort-profile.js';

/**
 * 推理档位自动发现与登记。
 *
 * 事实来源（不猜）：
 * 1. DSH 当前是否已经给出该模型的 reasoning 元数据；
 * 2. 若模型路由尚未声明，只向提供方的公开模型说明接口查询
 *    `supported_efforts`（当前支持 OpenRouter 的模型元数据接口）；
 * 3. 只把提供方明确列出、且 DSH 认识且我们计划使用的五档
 *    `low/medium/high/xhigh/max` 写入 DSH 官方设置接口的模型条目。
 *
 * 不覆盖已有声明（包括用户明确关闭的 false），不修改 DSH 内核或其它插件。
 * 写入的是数据，不是 DSH 源代码；真正的模型调用仍由 DSH 的推理校验控制。
 */

/** 用户认可的 DSH 档位集合；顺序按插件统一推理梯排列。 */
export const AUTO_REASONING_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

export type ReasoningRegistrationState =
  | 'disabled'
  | 'already-supported'
  | 'registered'
  | 'metadata-unavailable'
  | 'unsupported-by-provider'
  | 'no-provider'
  | 'no-settings'
  | 'read-only'
  | 'no-model-entry'
  | 'existing-declaration'
  | 'write-failed'
  | 'pending';

export interface ReasoningRegistrationOutcome {
  readonly state: ReasoningRegistrationState;
  readonly changed: boolean;
  readonly efforts: readonly string[];
  readonly defaultEffort?: string;
  readonly source?: string;
  readonly detail: string;
}

export interface ReasoningFetchInit {
  readonly headers: Readonly<Record<string, string>>;
  readonly signal: AbortSignal;
}

export type ReasoningMetadataFetch = (
  url: string,
  init: ReasoningFetchInit,
) => Promise<{ readonly ok: boolean; readonly status?: number; json(): Promise<unknown> }>;

export interface EnsureReasoningRegistrationParams {
  readonly llm?: LlmServiceLike | undefined;
  readonly settings?: SettingsControllerLike | undefined;
  readonly provider: string;
  readonly model: string;
  readonly enabled: boolean;
  readonly fetchImpl?: ReasoningMetadataFetch;
  readonly signal?: AbortSignal;
  readonly logger?: { readonly info?: (msg: string) => void; readonly warn?: (msg: string) => void };
}

interface ProviderReasoningMetadata {
  readonly efforts: readonly string[];
  readonly defaultEffort?: string;
  readonly source: string;
}

interface MetadataCacheEntry {
  readonly at: number;
  readonly ttlMs: number;
  readonly metadata?: ProviderReasoningMetadata;
  readonly error?: string;
}

const METADATA_SUCCESS_TTL_MS = 6 * 60 * 60 * 1000;
const METADATA_FAILURE_TTL_MS = 5 * 60 * 1000;
const METADATA_FETCH_TIMEOUT_MS = 8_000;
const DSH_RELOAD_ATTEMPTS = 8;
const DSH_RELOAD_WAIT_MS = 300;

const metadataCache = new Map<string, MetadataCacheEntry>();
const inFlight = new Map<string, Promise<ReasoningRegistrationOutcome>>();

function readAt(value: unknown, path: readonly string[]): unknown {
  let current = value;
  for (const segment of path) {
    if (current === null || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeModelId(value: string): string {
  return value.trim().toLowerCase();
}

function isOpenRouterBase(baseURL: string): boolean {
  try {
    const url = new URL(baseURL);
    return (url.hostname === 'openrouter.ai' || url.hostname.endsWith('.openrouter.ai')) && url.protocol === 'https:';
  } catch {
    return false;
  }
}

function modelMetadataURL(baseURL: string, model: string): string | undefined {
  // 模型 id 只允许常见字符，避免把查询串或路径跳转注入进去。
  if (!/^[A-Za-z0-9._:@/-]+$/.test(model) || model.split('/').some((part) => part === '..')) return undefined;
  const normalizedBase = baseURL.endsWith('/') ? baseURL : `${baseURL}/`;
  try {
    return new URL(`model/${model}`, normalizedBase).toString();
  } catch {
    return undefined;
  }
}

async function fetchReasoningMetadata(params: {
  readonly baseURL: string;
  readonly model: string;
  readonly fetchImpl?: ReasoningMetadataFetch;
  readonly signal?: AbortSignal;
}): Promise<{ readonly metadata?: ProviderReasoningMetadata; readonly error?: string }> {
  const url = modelMetadataURL(params.baseURL, params.model);
  if (!url) return { error: '模型名称含有无法安全拼入模型说明地址的字符' };
  const cacheKey = `${url}`;
  const cached = metadataCache.get(cacheKey);
  if (cached && Date.now() - cached.at < cached.ttlMs) {
    return cached.metadata ? { metadata: cached.metadata } : { error: cached.error ?? '模型说明暂不可用' };
  }

  const fetchImpl: ReasoningMetadataFetch =
    params.fetchImpl ??
    ((requestURL, init) =>
      fetch(requestURL, {
        method: 'GET',
        headers: init.headers,
        signal: init.signal,
      }));

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error('模型说明查询超时')), METADATA_FETCH_TIMEOUT_MS);
  const onAbort = (): void => controller.abort(params.signal?.reason);
  if (params.signal?.aborted) controller.abort(params.signal.reason);
  else params.signal?.addEventListener('abort', onAbort, { once: true });

  try {
    const response = await fetchImpl(url, {
      headers: { accept: 'application/json' },
      signal: controller.signal,
    });
    if (!response.ok) {
      const error = `模型说明接口返回 HTTP ${response.status ?? '?'}`;
      metadataCache.set(cacheKey, { at: Date.now(), ttlMs: METADATA_FAILURE_TTL_MS, error });
      return { error };
    }
    const body = await response.json();
    const data =
      body !== null && typeof body === 'object' && 'data' in body
        ? (body as { readonly data?: unknown }).data
        : undefined;
    const reasoning = readAt(data, ['reasoning']);
    const rawEfforts = readAt(reasoning, ['supported_efforts']);
    const rawDefault = readAt(reasoning, ['default_effort']);
    if (!Array.isArray(rawEfforts)) {
      const error = '模型说明没有提供 reasoning.supported_efforts';
      metadataCache.set(cacheKey, { at: Date.now(), ttlMs: METADATA_FAILURE_TTL_MS, error });
      return { error };
    }
    const efforts = rawEfforts
      .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
      .map((value) => value.trim().toLowerCase());
    const metadata: ProviderReasoningMetadata = {
      efforts,
      ...(typeof rawDefault === 'string' && rawDefault.trim().length > 0
        ? { defaultEffort: rawDefault.trim().toLowerCase() }
        : {}),
      source: url,
    };
    metadataCache.set(cacheKey, { at: Date.now(), ttlMs: METADATA_SUCCESS_TTL_MS, metadata });
    return { metadata };
  } catch (error) {
    const message = `模型说明查询失败：${errorText(error)}`;
    metadataCache.set(cacheKey, { at: Date.now(), ttlMs: METADATA_FAILURE_TTL_MS, error: message });
    return { error: message };
  } finally {
    clearTimeout(timeout);
    params.signal?.removeEventListener('abort', onAbort);
  }
}

/** 只保留模型真正声明、DSH 支持且本插件会使用的档位。 */
function selectRegistrationLevels(metadata: ProviderReasoningMetadata): {
  readonly mapping: Readonly<Record<string, string>>;
  readonly defaultEffort?: string;
} {
  const available = new Set(metadata.efforts.map((effort) => effort.toLowerCase()));
  const mapping: Record<string, string> = {};
  for (const level of AUTO_REASONING_LEVELS) {
    if (available.has(level)) mapping[level] = level;
  }
  const providerDefault = metadata.defaultEffort;
  const defaultEffort =
    providerDefault !== undefined &&
    AUTO_REASONING_LEVELS.includes(providerDefault as (typeof AUTO_REASONING_LEVELS)[number]) &&
    mapping[providerDefault] !== undefined
      ? providerDefault
      : undefined;
  return { mapping, ...(defaultEffort !== undefined ? { defaultEffort } : {}) };
}

function pickDefaultEffort(
  dshDefault: string | undefined,
  providerDefault: string | undefined,
  supported: readonly string[],
): string | undefined {
  if (dshDefault && supported.some((effort) => effort.toLowerCase() === dshDefault.toLowerCase())) return dshDefault;
  if (
    providerDefault &&
    supported.some((effort) => effort.toLowerCase() === providerDefault.toLowerCase())
  ) {
    return providerDefault;
  }
  return undefined;
}

function effectiveEffortsForOutcome(options: {
  readonly state: ReasoningRegistrationState;
  readonly changed: boolean;
  readonly detail: string;
  readonly efforts: readonly string[];
  readonly dshDefault?: string;
  readonly providerDefault?: string;
  readonly source?: string;
}): ReasoningRegistrationOutcome {
  const defaultEffort = pickDefaultEffort(options.dshDefault, options.providerDefault, options.efforts);
  return {
    state: options.state,
    changed: options.changed,
    efforts: [...options.efforts],
    ...(defaultEffort !== undefined ? { defaultEffort } : {}),
    ...(options.source !== undefined ? { source: options.source } : {}),
    detail: options.detail,
  };
}

function cancellableWait(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function waitForDshCapabilities(
  llm: LlmServiceLike | undefined,
  provider: string,
  model: string,
  signal?: AbortSignal,
): Promise<Awaited<ReturnType<typeof queryModelReasoningCapabilities>>> {
  for (let attempt = 0; attempt < DSH_RELOAD_ATTEMPTS; attempt += 1) {
    if (attempt > 0) await cancellableWait(DSH_RELOAD_WAIT_MS, signal);
    if (signal?.aborted) return undefined;
    const caps = await queryModelReasoningCapabilities(llm, provider, model, signal, { forceRefresh: true });
    if (caps?.supported) return caps;
  }
  return undefined;
}

async function ensureReasoningRegistrationOnce(params: EnsureReasoningRegistrationParams): Promise<ReasoningRegistrationOutcome> {
  const { llm, provider, model, enabled, logger } = params;
  if (!llm || typeof llm.resolveModelInfo !== 'function') {
    return {
      state: 'no-settings',
      changed: false,
      efforts: [],
      detail: 'DSH 没有提供模型能力查询接口，无法检查或登记推理档位',
    };
  }

  const capsBefore = await queryModelReasoningCapabilities(llm, provider, model, params.signal);
  if (!enabled) {
    return effectiveEffortsForOutcome({
      state: 'disabled',
      changed: false,
      detail: '插件设置中的推理档位自动登记已关闭；只使用 DSH 现有的档位声明',
      efforts: capsBefore?.efforts ?? [],
      ...(capsBefore?.defaultEffort !== undefined ? { dshDefault: capsBefore.defaultEffort } : {}),
    });
  }
  if (capsBefore?.supported) {
    // 仍然尝试读取公开元数据以拿到提供方自己的默认档（DSH 无 default 时不猜）。
    // 读取失败不影响“已支持”的事实。
    const providerInfo = await resolveProviderConfig(params);
    const knownProfile = providerInfo?.baseURL
      ? findKnownEffortProfile({ provider, model, baseURL: providerInfo.baseURL })
      : undefined;
    if (knownProfile) {
      // 已核实的接受/生效档案只用于“过滤生效档位”，不覆盖 DSH 已有声明。
      registerModelEffortProfileHint(provider, model, knownProfile);
      const rechecked = await queryModelReasoningCapabilities(llm, provider, model, params.signal, {
        forceRefresh: true,
      });
      return effectiveEffortsForOutcome({
        state: 'already-supported',
        changed: false,
        detail: 'DSH 当前已经报告可调推理档位，无需改写模型配置；已按核实档案区分接受集合与生效集合',
        efforts: rechecked?.supported ? rechecked.efforts : capsBefore.efforts,
        ...(rechecked?.defaultEffort ?? knownProfile.defaultEffort ?? capsBefore.defaultEffort
          ? { providerDefault: rechecked?.defaultEffort ?? knownProfile.defaultEffort }
          : {}),
        ...(knownProfile ? { source: knownProfile.source } : {}),
      });
    }
    if (providerInfo?.baseURL && isOpenRouterBase(providerInfo.baseURL)) {
      const fetched = await fetchReasoningMetadata({
        baseURL: providerInfo.baseURL,
        model,
        ...(params.fetchImpl !== undefined ? { fetchImpl: params.fetchImpl } : {}),
        ...(params.signal !== undefined ? { signal: params.signal } : {}),
      });
      return effectiveEffortsForOutcome({
        state: 'already-supported',
        changed: false,
        detail: 'DSH 当前已经报告可调推理档位，无需改写模型配置',
        efforts: capsBefore.efforts,
        ...(capsBefore.defaultEffort !== undefined ? { dshDefault: capsBefore.defaultEffort } : {}),
        ...(fetched.metadata?.defaultEffort !== undefined ? { providerDefault: fetched.metadata.defaultEffort } : {}),
        ...(fetched.metadata?.source !== undefined ? { source: fetched.metadata.source } : {}),
      });
    }
    return effectiveEffortsForOutcome({
      state: 'already-supported',
      changed: false,
      detail: 'DSH 当前已经报告可调推理档位，无需改写模型配置',
      efforts: capsBefore.efforts,
      ...(capsBefore.defaultEffort !== undefined ? { dshDefault: capsBefore.defaultEffort } : {}),
    });
  }

  const providerInfo = await resolveProviderConfig(params);
  if (!providerInfo) {
    return {
      state: 'no-provider',
      changed: false,
      efforts: [],
      detail: `没有找到 provider "${provider}" 的可编辑设置路径，无法自动登记`,
    };
  }
  if (providerInfo.settingsNs !== 'llm-pi-ai') {
    return {
      state: 'no-provider',
      changed: false,
      efforts: [],
      detail: `provider "${provider}" 不属于 DSH 的 pi-ai 模型路由设置，插件不改它的配置`,
    };
  }
  if (!params.settings) {
    return {
      state: 'no-settings',
      changed: false,
      efforts: [],
      detail: 'DSH 没有提供官方设置接口，无法自动登记推理档位',
    };
  }

  let described;
  try {
    described = await params.settings.describe();
  } catch (error) {
    return {
      state: 'no-settings',
      changed: false,
      efforts: [],
      detail: `读取 DSH 设置失败：${errorText(error)}`,
    };
  }
  if (!described.writable) {
    return {
      state: 'read-only',
      changed: false,
      efforts: [],
      detail: '当前 DSH 配置只读，不能自动登记推理档位',
    };
  }
  const namespace = described.namespaces.find((entry) => entry.ns === providerInfo.settingsNs);
  if (!namespace) {
    return {
      state: 'no-settings',
      changed: false,
      efforts: [],
      detail: `DSH 设置里没有 "${providerInfo.settingsNs}" 命名空间`,
    };
  }

  const baseURL = providerInfo.baseURL;
  const knownProfile = baseURL
    ? findKnownEffortProfile({ provider, model, baseURL })
    : undefined;
  if (knownProfile) registerModelEffortProfileHint(provider, model, knownProfile);

  let fetched: { readonly metadata?: ProviderReasoningMetadata; readonly error?: string };
  if (knownProfile) {
    // 对已核实、但公开模型说明接口没有统一字段的厂商，直接使用能力档案；
    // 只登记“生效档位”，不再把 high/max 这类接受别名注册成独立档位。
    fetched = {
      metadata: {
        efforts: knownProfile.effectiveEfforts,
        ...(knownProfile.defaultEffort !== undefined ? { defaultEffort: knownProfile.defaultEffort } : {}),
        source: knownProfile.source,
      },
    };
  } else {
    if (!baseURL || !isOpenRouterBase(baseURL)) {
      return {
        state: 'metadata-unavailable',
        changed: false,
        efforts: [],
        detail: '该模型路由不是已核实的 OpenRouter 模型说明接口，插件不会凭空猜档位',
      };
    }
    fetched = await fetchReasoningMetadata({
      baseURL,
      model,
      ...(params.fetchImpl !== undefined ? { fetchImpl: params.fetchImpl } : {}),
      ...(params.signal !== undefined ? { signal: params.signal } : {}),
    });
  }
  if (!fetched.metadata) {
    return {
      state: 'metadata-unavailable',
      changed: false,
      efforts: [],
      detail: fetched.error ?? '没有取得模型说明',
    };
  }
  const selected = selectRegistrationLevels(fetched.metadata);
  if (Object.keys(selected.mapping).length === 0) {
    return {
      state: 'unsupported-by-provider',
      changed: false,
      efforts: [],
      source: fetched.metadata.source,
      detail: `提供方声明的档位 ${fetched.metadata.efforts.join('/') || '（空）'} 与插件允许的五档没有交集，未写入任何档位`,
    };
  }

  const route = readAt(namespace.value, providerInfo.settingsPath);
  const rawModels = readAt(route, ['models']);
  if (!Array.isArray(rawModels)) {
    return {
      state: 'no-model-entry',
      changed: false,
      efforts: [],
      detail: '模型路由没有显式模型列表，无法定位要补写的模型条目',
    };
  }
  const modelIndex = rawModels.findIndex(
    (entry) => entry !== null && typeof entry === 'object' && (entry as { id?: unknown }).id === model,
  );
  if (modelIndex < 0) {
    return {
      state: 'no-model-entry',
      changed: false,
      efforts: [],
      detail: `模型路由的显式模型列表里没有 "${model}"，未自动追加新模型条目`,
    };
  }
  const modelEntry = rawModels[modelIndex] as Record<string, unknown>;
  const hasExistingDeclaration = Object.prototype.hasOwnProperty.call(modelEntry, 'reasoningEfforts');

  if (hasExistingDeclaration) {
    if (modelEntry.reasoningEfforts === false) {
      return {
        state: 'existing-declaration',
        changed: false,
        efforts: [],
        source: fetched.metadata.source,
        detail: '该模型条目已明确设置为不支持推理档位（false），插件不覆盖',
      };
    }
    // 配置已写但 DSH 可能尚未重新加载；等一小段时间再判断，绝不覆盖原声明。
    const after = await waitForDshCapabilities(llm, provider, model, params.signal);
    if (after?.supported) {
      return effectiveEffortsForOutcome({
        state: 'already-supported',
        changed: false,
        detail: 'DSH 已读到现有推理档位声明，未改写配置',
        efforts: after.efforts,
        ...(after.defaultEffort !== undefined ? { dshDefault: after.defaultEffort } : {}),
        ...(fetched.metadata.defaultEffort !== undefined ? { providerDefault: fetched.metadata.defaultEffort } : {}),
        source: fetched.metadata.source,
      });
    }
    return {
      state: 'existing-declaration',
      changed: false,
      efforts: [],
      source: fetched.metadata.source,
      detail: '该模型条目已有推理档位声明但 DSH 没有生效，插件保留原声明不覆盖',
    };
  }

  const registrationMapping: Record<string, string> = { ...selected.mapping };
  let preserveRouteDefault = false;
  const profileSupportsOff =
    knownProfile?.canDisable === true && knownProfile.acceptedEfforts.some((id) => id.toLowerCase() === 'none');
  if (knownProfile && profileSupportsOff) {
    const routeDefault = readAt(route, ['reasoning']);
    const routeHasDefault = typeof routeDefault === 'string' && routeDefault.trim().length > 0;
    const allModelsShareProfileDefault =
      rawModels.length > 0 &&
      rawModels.every((entry) => {
        if (entry === null || typeof entry !== 'object') return false;
        const id = (entry as { id?: unknown }).id;
        if (typeof id !== 'string') return false;
        const profile = findKnownEffortProfile({ provider, model: id, baseURL: baseURL! });
        return profile?.defaultEffort === knownProfile.defaultEffort;
      });
    if (routeHasDefault || allModelsShareProfileDefault) {
      registrationMapping.off = 'none';
      preserveRouteDefault = !routeHasDefault && allModelsShareProfileDefault;
    }
  }

  const ops: SettingsPathOpLike[] = [
    {
      op: 'set',
      path: [...providerInfo.settingsPath, 'models', String(modelIndex), 'reasoningEfforts'],
      value: registrationMapping,
    },
    ...(preserveRouteDefault && knownProfile?.defaultEffort !== undefined
      ? [
          {
            op: 'set' as const,
            path: [...providerInfo.settingsPath, 'reasoning'],
            value: knownProfile.defaultEffort,
          },
        ]
      : []),
  ];
  try {
    await params.settings.mutate(providerInfo.settingsNs, ops, namespace.revision);
  } catch (error) {
    return {
      state: 'write-failed',
      changed: false,
      efforts: [],
      source: fetched.metadata.source,
      detail: `通过 DSH 官方设置接口写入失败：${errorText(error)}`,
    };
  }

  invalidateModelReasoningCache(provider, model);
  const after = await waitForDshCapabilities(llm, provider, model, params.signal);
  if (after?.supported) {
    logger?.info?.(
      `dsh-workplan: 已为 ${provider}/${model} 自动登记推理档位 ${Object.keys(registrationMapping).join('/')}（来源 ${fetched.metadata.source}）`,
    );
    return effectiveEffortsForOutcome({
      state: 'registered',
      changed: true,
      detail: `已通过 DSH 官方设置接口补齐模型真实支持的推理档位：${Object.keys(registrationMapping).join('/')}`,
      efforts: after.efforts,
      ...(after.defaultEffort !== undefined ? { dshDefault: after.defaultEffort } : {}),
      ...(fetched.metadata.defaultEffort !== undefined ? { providerDefault: fetched.metadata.defaultEffort } : {}),
      source: fetched.metadata.source,
    });
  }
  return {
    state: 'pending',
    changed: true,
    efforts: Object.keys(registrationMapping),
    source: fetched.metadata.source,
    detail: '档位声明已写入 DSH 官方设置，但 DSH 尚未报告生效；下一个计划会再次核实',
  };
}

interface ResolvedProviderConfig {
  readonly settingsNs: string;
  readonly settingsPath: readonly string[];
  readonly baseURL?: string;
}

async function resolveProviderConfig(
  params: EnsureReasoningRegistrationParams,
): Promise<ResolvedProviderConfig | undefined> {
  if (!params.llm || typeof params.llm.listConfigurableProviders !== 'function') return undefined;
  let providers: readonly LlmConfigurableProviderLike[];
  try {
    providers = await params.llm.listConfigurableProviders();
  } catch {
    return undefined;
  }
  const entry = providers.find((candidate) => candidate.provider === params.provider);
  if (!entry || !Array.isArray(entry.settingsPath)) return undefined;

  let baseURL = entry.defaultBaseURL;
  if (params.settings) {
    try {
      const described = await params.settings.describe();
      const namespace = described.namespaces.find((candidate) => candidate.ns === entry.settingsNs);
      const route = namespace ? readAt(namespace.value, entry.settingsPath) : undefined;
      const routeBaseURL = readAt(route, ['baseURL']);
      if (typeof routeBaseURL === 'string' && routeBaseURL.trim().length > 0) baseURL = routeBaseURL.trim();
    } catch {
      // 路径/设置读取失败时保留 defaultBaseURL（若有）；后续流程会如实说明无法登记。
    }
  }
  return {
    settingsNs: entry.settingsNs,
    settingsPath: [...entry.settingsPath],
    ...(baseURL !== undefined ? { baseURL } : {}),
  };
}

/**
 * 检查并（在需要且允许时）通过 DSH 官方设置接口登记模型推理档位。
 * 永不抛错：失败只返回可解释的状态，让计划继续按 DSH 已有能力运行。
 */
export function ensureModelReasoningRegistration(
  params: EnsureReasoningRegistrationParams,
): Promise<ReasoningRegistrationOutcome> {
  const key = `${params.provider}\0${normalizeModelId(params.model)}`;
  const existing = inFlight.get(key);
  if (existing) return existing;
  const run = ensureReasoningRegistrationOnce(params).catch((error): ReasoningRegistrationOutcome => ({
    state: 'metadata-unavailable',
    changed: false,
    efforts: [],
    detail: `推理档位自动登记异常：${errorText(error)}`,
  }));
  inFlight.set(key, run);
  void run.finally(() => {
    inFlight.delete(key);
  });
  return run;
}

/** 测试/诊断用：清空公开模型说明与进行中状态缓存。 */
export function resetReasoningDiscoveryStateForTests(): void {
  metadataCache.clear();
  inFlight.clear();
  resetModelEffortProfileHintsForTests();
}
