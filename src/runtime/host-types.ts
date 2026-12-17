import type { ReasoningEffort } from '../core/types.js';

export type ContentBlock =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: string; readonly [key: string]: unknown };

export type JsonSchema = {
  readonly type?: string;
  readonly properties?: Record<string, JsonSchema>;
  readonly items?: JsonSchema;
  readonly required?: readonly string[];
  readonly enum?: readonly unknown[];
  readonly description?: string;
  readonly additionalProperties?: boolean | JsonSchema;
  readonly [key: string]: unknown;
};

export interface HttpRequest {
  readonly method?: string;
  readonly url?: string;
  readonly headers?: Record<string, string | string[] | undefined>;
  on?(event: 'data' | 'end' | 'error' | 'close', listener: (...args: unknown[]) => void): void;
}

export interface HttpResponse {
  statusCode: number;
  setHeader(name: string, value: string): void;
  /** DSH 的 Node webServer 允许路由保持响应打开（例如 SSE）。 */
  write?(chunk: string | Uint8Array): boolean | void;
  flushHeaders?(): void;
  on?(event: 'close' | 'finish', listener: (...args: unknown[]) => void): void;
  readonly writableEnded?: boolean;
  end(body?: string | Uint8Array): void;
}

export interface ToolResultLike {
  readonly ok?: boolean;
  readonly isError?: boolean;
  readonly output?: unknown;
  readonly value?: unknown;
  readonly content?: unknown;
  readonly details?: unknown;
}

export interface ToolResultExecLike {
  readonly name: string;
  readonly args?: Record<string, unknown>;
  readonly arguments?: Record<string, unknown>;
  readonly callId?: string;
  readonly agent?: DshAgentLike;
  readonly signal?: AbortSignal;
  concludeTurn?(): void;
}

/**
 * DSH 0.3.0-rc.1 `tools.guard` 语义：
 * 返回 `undefined` 表示放行；返回 `string` 或 `{ reason }` 表示拒绝（单调不可翻盘）。
 */
export type GuardDecision = string | { readonly reason: string } | undefined;

export interface ToolOutputDefinition {
  readonly schema: JsonSchema;
  render(args: Record<string, unknown>, value: unknown): ContentBlock[];
  presentationMeta?(args: Record<string, unknown>, value: unknown): unknown;
}

export interface ToolDefinitionLike {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  readonly output: ToolOutputDefinition;
  readonly host?: 'bound' | 'explicit' | 'independent';
  isConcurrencySafe?(args: unknown): boolean;
  execute(args: Record<string, unknown>, exec?: ToolResultExecLike): Promise<unknown> | unknown;
}

export interface ToolRegistryLike {
  register(tool: ToolDefinitionLike): (() => void) | void;
  getAll?(scope?: unknown): ReadonlyArray<{ readonly name: string }>;
  listNames?(): readonly string[];
  restrict?(rule: { readonly allow?: readonly string[]; readonly deny?: readonly string[] }): (() => void) | void;
  guard?(fn: (exec: ToolResultExecLike) => GuardDecision): (() => void) | void;
}

export interface SystemPromptServiceLike {
  section(spec: {
    readonly name: string;
    readonly order: number;
    readonly text: string | ((assembly: { readonly session?: { readonly id?: string } }) => string);
    readonly interpolate?: boolean;
  }): (() => void) | void;
  context(spec: {
    readonly name: string;
    readonly order: number;
    readonly text: string | ((assembly: { readonly session?: { readonly id?: string } }) => string);
    readonly interpolate?: boolean;
  }): (() => void) | void;
  suppressRuntimeContext?(): (() => void) | void;
}

export interface LlmModelUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
}

export type LlmFinishReason =
  | { readonly kind: 'stop' }
  | { readonly kind: 'tool-calls' }
  | { readonly kind: 'max-tokens' }
  | { readonly kind: 'aborted'; readonly failure?: { readonly message?: string; readonly code?: string; readonly status?: number } }
  | { readonly kind: 'error'; readonly failure?: { readonly message?: string; readonly code?: string; readonly status?: number } };

export type LlmChunk =
  | { readonly type: 'text-delta'; readonly text: string }
  | { readonly type: 'block-end'; readonly block: ContentBlock }
  | { readonly type: 'usage'; readonly usage: LlmModelUsage }
  | { readonly type: 'finish'; readonly reason: LlmFinishReason }
  | { readonly type: string; readonly [key: string]: unknown };

export interface LlmStreamOptions {
  readonly provider: string;
  readonly model: string;
  readonly messages: readonly {
    readonly role: 'system' | 'user' | 'assistant';
    readonly content: readonly ContentBlock[];
  }[];
  readonly system?: string;
  readonly maxTokens?: number;
  readonly reasoningEffort?: string;
  readonly temperature?: number;
  readonly signal?: AbortSignal;
  readonly purpose?: string;
  readonly sessionId?: string;
}

export interface LlmCompletionResult {
  readonly text: string;
  readonly usage?: LlmModelUsage;
}

export interface LlmResolvedModelInfoLike {
  readonly provider?: string;
  readonly id?: string;
  readonly reasoning?: {
    readonly efforts?: readonly { readonly id: string; readonly name?: string }[];
    readonly defaultEffort?: string;
  };
}

export interface LlmServiceLike {
  isModelInCatalog?(provider: string, model: string): boolean | Promise<boolean>;
  listModels?(
    provider: string,
  ): Promise<readonly { readonly provider?: string; readonly id: string; readonly name?: string }[]>;
  /** Host's directory of provider routes that settings can edit. */
  listConfigurableProviders?(): readonly LlmConfigurableProviderLike[] | Promise<readonly LlmConfigurableProviderLike[]>;
  resolveModelInfo?(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<LlmResolvedModelInfoLike | undefined> | LlmResolvedModelInfoLike | undefined;
  stream?(options: LlmStreamOptions): AsyncIterable<LlmChunk>;
  complete?(req: {
    readonly provider?: string;
    readonly model?: string;
    readonly prompt: string;
    readonly reasoningEffort?: ReasoningEffort;
    readonly signal?: AbortSignal;
  }): Promise<LlmCompletionResult>;
}

export interface LlmConfigurableProviderLike {
  readonly provider: string;
  readonly displayName?: string;
  readonly settingsNs: string;
  readonly settingsPath: readonly string[];
  readonly declared?: boolean;
  readonly defaultBaseURL?: string;
  readonly baseURLEnv?: readonly string[];
  readonly error?: string;
}

export interface SettingsPathOpLike {
  readonly op: 'set' | 'unset';
  readonly path: readonly string[];
  readonly value?: unknown;
}

export interface SettingsNamespaceViewLike {
  readonly ns: string;
  readonly revision: number;
  readonly value?: unknown;
  readonly user?: unknown;
  readonly base?: unknown;
}

export interface SettingsDescribeLike {
  readonly writable: boolean;
  readonly namespaces: readonly SettingsNamespaceViewLike[];
}

/** DSH official settings surface used by the Models page; plugins may call the host owner. */
export interface SettingsControllerLike {
  describe(): SettingsDescribeLike | Promise<SettingsDescribeLike>;
  mutate(
    ns: string,
    ops: readonly SettingsPathOpLike[],
    expectedRevision: number | undefined,
  ): Promise<SettingsNamespaceViewLike>;
}

export interface UserQuestionsServiceLike {
  ask?(req: {
    readonly agent?: DshAgentLike;
    readonly questions: readonly {
      readonly id: string;
      readonly header?: string;
      readonly question: string;
      readonly multiSelect?: boolean;
      readonly options?: readonly { readonly label: string; readonly description?: string }[];
    }[];
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly answers: readonly {
      readonly id: string;
      readonly selected: readonly string[];
      readonly custom?: string;
    }[];
  }>;
}

export interface SubagentActivationReceipt {
  readonly childId: string;
  readonly messageId?: string;
  readonly result: Promise<unknown>;
  dispose?(): Promise<void> | void;
}

export interface SubagentManagerLike {
  startActivation(spec: {
    readonly provider: string;
    readonly parent: DshAgentLike;
    readonly prompt: readonly ContentBlock[];
    readonly delivery: 'caller' | 'parent';
    readonly label: string;
    readonly name?: string;
    readonly childId?: string;
    readonly cwd?: string;
    readonly maxDepth?: number;
    readonly agentOptions?: {
      readonly provider?: string;
      readonly model?: string;
      readonly reasoningEffort?: string;
    };
    readonly signal: AbortSignal;
  }): Promise<SubagentActivationReceipt>;
  sendMessage?(
    sender: DshAgentLike,
    targetId: string,
    content: readonly ContentBlock[],
    options?: { readonly signal?: AbortSignal },
  ): Promise<string | void>;
  selectModel?(
    childId: string,
    selection: {
      readonly provider: string;
      readonly model: string;
      readonly reasoningEffort?: string;
    },
    authority: { readonly kind: 'agent'; readonly agent: DshAgentLike } | { readonly kind: 'user' },
    signal?: AbortSignal,
  ): Promise<unknown>;
  interrupt?(targetSessionId: string, authority: DshAgentLike | { readonly kind: 'user' }): void;
  getProvider?(name: string): {
    readonly capabilities?: { readonly depthLimit?: boolean; readonly agentOptions?: boolean };
    readonly continuable?: boolean;
  } | undefined;
}

export interface WebServerServiceLike {
  register(route: {
    readonly kind: 'exact';
    readonly path: string;
    readonly auth?: 'required' | 'none' | 'anonymous';
    readonly handler: (req: HttpRequest, res: HttpResponse) => void | Promise<void>;
  }): (() => void) | void;
}

export interface WorkingDirectoryServiceLike {
  get?(session: DshSessionLike): string;
}

export interface TokenMeterServiceLike {
  measure?(session: DshSessionLike): {
    readonly baseline?: { readonly usage?: LlmModelUsage };
  } | undefined;
  contextPressure?(session: DshSessionLike): {
    readonly pressureTokens?: number;
    readonly contextWindow?: number;
  } | undefined;
}

export interface DshSessionHeader {
  readonly id?: string;
  readonly parentSession?: string;
  readonly origin?: string;
  readonly cwd?: string;
  readonly model?: { readonly provider?: string; readonly model?: string; readonly reasoningEffort?: string };
}

export interface DshSessionLike {
  readonly id: string;
  readonly cwd?: string;
  readonly header?: DshSessionHeader;
  readonly messages?: readonly unknown[];
}

export interface DshAgentLike {
  readonly id: string;
  readonly session: DshSessionLike;
  readonly ctx?: DshContext;
  readonly model?: { current?(): { readonly provider?: string; readonly model?: string; readonly reasoningEffort?: string } | undefined };
}

export interface PreStepPayload {
  readonly agent: DshAgentLike;
  readonly messages?: readonly unknown[];
  readonly turn?: number;
}

export type PreStepDecision =
  | { readonly kind: 'reject' }
  | { readonly kind: 'enter'; readonly messages: readonly unknown[] }
  | { readonly action?: 'continue' | 'stop' | 'inject'; readonly injectText?: string };

export interface AgentCreatedPayload {
  readonly agent: DshAgentLike;
}

export interface AgentDisposedPayload {
  readonly agent: DshAgentLike;
}

export interface SubagentRunInfo {
  readonly id: string;
  readonly parentSessionId?: string;
  readonly provider?: string;
}

export interface SubagentRunEndInfo extends SubagentRunInfo {
  readonly usage?: LlmModelUsage;
  readonly error?: unknown;
  readonly stopReason?: string;
  readonly diagnostic?: string;
  readonly lastAssistantMessage?: readonly ContentBlock[];
}

export interface DshContext {
  readonly tools: ToolRegistryLike;
  readonly systemPrompt: SystemPromptServiceLike;
  readonly llm?: LlmServiceLike;
  readonly subagents?: SubagentManagerLike;
  readonly userQuestions?: UserQuestionsServiceLike;
  readonly webServer?: WebServerServiceLike;
  readonly agents?: { get(id: string): DshAgentLike | undefined };
  readonly logger?: {
    info?(msg: string): void;
    warn?(msg: string): void;
    error?(msg: string): void;
  };
  get?<T = unknown>(key: string): T | undefined;
  effect(fn: () => (() => void) | void, label?: string): (() => void) | void;
  inject(deps: readonly string[], fn: (scope: DshContext) => void): void;
  on(event: string, listener: (...args: any[]) => any): (() => void) | void;
}

/**
 * 安全读取可选 Cordis 服务：
 * 在官方 Cordis 运行时必须优先且只调用 `ctx.get(key)`，绝不能在 `ctx.get(key)` 返回
 * `undefined` 时继续触发 `ctx[key]` 属性访问，否则 Cordis Proxy 会直接抛出
 * `CordisError: cannot get property "<key>" without inject`。
 */
export function resolveOptionalService<T>(ctx: DshContext, key: string): T | undefined {
  if (typeof ctx.get === 'function') {
    return ctx.get<T>(key);
  }
  return (ctx as unknown as Record<string, unknown>)[key] as T | undefined;
}
