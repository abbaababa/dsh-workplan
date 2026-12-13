// 11.4.0 宿主契约：面向 DSH 0.3.0-rc.1 原生能力（最小结构声明，兼容安全降级）。
//
// 设计纪律：
//   1) 只声明真正用到的字段，不复制宿主内部实现；宿主多给的字段一律不关心；
//   2) 可选能力显式写 `?`，缺失时由 capabilities/adapters 平滑回退；
//   3) 原生对接 DSH 0.3.0-rc.1：exec.concludeTurn()、tools.restrict({ allow })、tools.guard()、
//      subagents.sendMessage/selectModel/maxDepth、tokenMeter.contextPressure、
//      subagent/start|end、agent/turn-stopping、agent/disposed、tools/result；
//   4) 禁止 as never 强制类型逃逸。

/* ───────────────────────── 一、JSON Schema 与工具定义 ───────────────────────── */

export type JsonSchema = {
  type?: string;
  properties?: Record<string, JsonSchema>;
  items?: JsonSchema;
  required?: readonly string[];
  enum?: readonly unknown[];
  description?: string;
  additionalProperties?: boolean | JsonSchema;
  [key: string]: unknown;
};

export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: string; [key: string]: unknown };

export interface ToolRunContext {
  signal?: AbortSignal;
  agent?: Agent;
  callId?: string;
  /** DSH 0.3.0-rc.1 原生：标记本工具成功后立即结束当前代理回合（零尾轮闭环） */
  concludeTurn?: () => void;
  /** DSH 0.3.0-rc.1 原生：挂载延后上下文到工具结果之后 */
  deferContext?: (context: UserMessage) => void;
  [key: string]: unknown;
}

export interface ToolOutputDefinition {
  schema: JsonSchema;
  render: (args: Record<string, unknown>, value: unknown) => ContentBlock[];
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  output: ToolOutputDefinition;
  execute: (args: unknown, exec: ToolRunContext) => Promise<unknown>;
  /** DSH 0.3.0-rc.1 原生：'independent' 表明不绑定宿主机，远程 SSH 执行主机也可调用 */
  host?: 'bound' | 'explicit' | 'independent';
  /** DSH 0.3.0-rc.1 原生：纯同步声明此工具调用是否可与同批兄弟调用并发 */
  isConcurrencySafe?: (args: unknown) => boolean;
  deferLoading?: true;
  timeoutMs?: number;
  [key: string]: unknown;
}

/* ───────────────────────── 二、会话、代理、模型 ───────────────────────── */

export interface SessionHeader {
  parentSession?: string;
  origin?: 'subagent' | 'side' | string;
  cwd?: string;
  [key: string]: unknown;
}

export interface LiveSessionEventLike {
  type: string;
  seq: number;
  data?: unknown;
}

export interface Session {
  id: string;
  header?: SessionHeader;
  snapshotEvents?: () => readonly LiveSessionEventLike[];
  [key: string]: unknown;
}

export interface ModelSelection {
  provider: string;
  model: string;
  reasoningEffort?: string;
}

export interface ToolExecutionLike {
  readonly name: string;
  readonly arguments?: unknown;
  readonly args?: unknown;
  readonly agent?: Agent;
}

export interface ToolsService {
  register(tool: ToolDefinition): () => void;
  restrict?(policy: { allow?: readonly string[]; deny?: readonly string[] }): () => void;
  /** DSH 0.3.0-rc.1 原生：查询当前作用域可见的工具列表 */
  getAll?(scope?: unknown): ReadonlyArray<{ name: string }>;
  /** DSH 0.3.0-rc.1 原生：单调执行守卫，返回拒绝理由后不可被后续监听器翻盘 */
  guard?(guard: (exec: ToolExecutionLike) => string | { readonly reason: string } | undefined): () => void;
}

export interface AgentScopedContext {
  tools?: ToolsService;
  systemPrompt?: SystemPromptService;
  [key: string]: unknown;
}

export interface Agent {
  id: string;
  session?: Session;
  ctx?: AgentScopedContext;
  model?: { current(): Readonly<ModelSelection> | undefined };
  [key: string]: unknown;
}

export interface AgentsService {
  get(id: string): Agent | undefined;
}

/* ───────────────────────── 三、消息 ───────────────────────── */

export interface MessageSource {
  kind: string;
  [key: string]: unknown;
}

export interface UserMessage {
  id?: string;
  role: 'user';
  content: readonly ContentBlock[];
  source?: MessageSource;
  [key: string]: unknown;
}

export interface LlmMessage {
  role: 'system' | 'user' | 'assistant';
  content: ContentBlock[];
}

/* ───────────────────────── 四、模型流式调用 ───────────────────────── */

export interface TokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  [key: string]: unknown;
}

export interface LlmFailureInfo {
  message?: string;
  code?: string;
  status?: number;
}

export type LlmFinishReason =
  | { kind: 'stop' }
  | { kind: 'tool-calls' }
  | { kind: 'max-tokens' }
  | { kind: 'aborted'; failure?: LlmFailureInfo }
  | { kind: 'error'; failure?: LlmFailureInfo };

export type LlmChunk =
  | { type: 'block-start'; index: number; blockType: string }
  | { type: 'text-delta'; index: number; text: string }
  | { type: 'reasoning-delta'; index: number; text: string }
  | { type: 'block-end'; index: number; block: ContentBlock }
  | { type: 'usage'; usage: TokenUsage }
  | { type: 'finish'; reason: LlmFinishReason }
  | { type: string; [key: string]: unknown };

export interface LlmStreamOptions {
  provider: string;
  model: string;
  messages: LlmMessage[];
  system?: string;
  maxTokens?: number;
  reasoningEffort?: string;
  temperature?: number;
  signal?: AbortSignal;
  purpose?: string;
  sessionId?: string;
  [key: string]: unknown;
}

export interface LlmService {
  stream(options: LlmStreamOptions): AsyncIterable<LlmChunk>;
  resolveModelInfo?(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<{ reasoning?: { efforts?: ReadonlyArray<{ id?: unknown }> } } | undefined>;
}

/* ───────────────────────── 五、子代理（兼容扁平与嵌套契约） ───────────────────────── */

export type SubagentStopReason = 'completed' | 'aborted' | 'error' | 'max-tokens' | 'refusal';

export interface SubagentResult {
  output: readonly ContentBlock[];
  structured?: unknown;
  diagnostic?: string;
  stopReason: SubagentStopReason;
}

export interface SubagentCapacity {
  running: number;
  limit: number;
}

export interface SubagentActivation {
  childId: string;
  name?: string;
  messageId?: string;
  result: Promise<SubagentResult>;
  dispose(): Promise<void>;
}

/** DSH 0.2.3-alpha.4 扁平 startActivation 入参 */
export interface SubagentStartRequest {
  provider?: string;
  label: string;
  name?: string;
  childId?: string;
  delivery: 'parent' | 'caller';
  prompt: ContentBlock[];
  parent: Agent;
  cwd?: string;
  agentOptions?: Record<string, unknown>;
  reasoningEffort?: string;
  outputSchema?: JsonSchema;
  maxDepth?: number;
  signal: AbortSignal;
}

/** 新版 DSH 嵌套 startActivation 入参 */
export interface SubagentStartSpecNested {
  provider: string;
  label: string;
  childId?: string;
  delivery: 'parent' | 'caller';
  signal: AbortSignal;
  request: {
    prompt: ContentBlock[];
    parent: Agent;
    cwd?: string;
    agentOptions?: Record<string, unknown>;
    outputSchema?: JsonSchema;
    maxDepth?: number;
  };
}

export type SubagentStartSpec = SubagentStartRequest | SubagentStartSpecNested;

export interface SubagentInterruptAuthority {
  kind: 'user' | 'ancestor';
  agent?: Agent;
}

export interface SubagentsService {
  startActivation(request: SubagentStartSpec): Promise<SubagentActivation>;
  interrupt?(targetSessionId: string, authority: SubagentInterruptAuthority): void;
  capacityOf?(caller: Agent): SubagentCapacity;
  /** DSH 0.3.0-rc.1 原生：向同树内可延续子代理发送热上下文续跑消息 */
  sendMessage?(
    sender: Agent,
    targetId: string,
    content: ContentBlock[],
    options: { signal: AbortSignal },
  ): Promise<string>;
  /** DSH 0.3.0-rc.1 原生：为可延续子代理原地切换模型或升级推理档位 */
  selectModel?(
    childId: string,
    selection: Readonly<ModelSelection>,
    authority: SubagentInterruptAuthority,
    signal: AbortSignal,
  ): Promise<ModelSelection>;
  /** DSH 0.3.0-rc.1 原生：查询指定 provider 的能力声明 */
  getProvider?(name: string): { capabilities?: { depthLimit?: boolean; outputSchema?: boolean; agentOptions?: boolean }; continuable?: boolean } | undefined;
  [key: string]: unknown;
}

export interface SubagentRunInfo {
  readonly runId: string;
  readonly provider: string;
  readonly parentSessionId: string;
  readonly id: string;
  readonly local: boolean;
}

export interface SubagentRunEndInfo extends SubagentRunInfo {
  readonly stopReason: SubagentStopReason;
  readonly lastAssistantMessage?: readonly ContentBlock[];
}

export interface TokenMeterService {
  contextPressure?(session: Session): { pressureTokens?: number; contextWindow?: number };
  measure?(session: Session): {
    totalTokens?: number;
    surfaceTokens?: number;
    baseline?: { kind?: string; tokens?: number; usage?: TokenUsage };
  };
}

/* ───────────────────────── 六、系统提示 ───────────────────────── */

export interface AssembleContext {
  session?: Session;
  agent?: Agent;
  signal?: AbortSignal;
  [key: string]: unknown;
}

export interface SystemPromptService {
  section(input: {
    name: string;
    order: number;
    text: string | ((context: AssembleContext) => string);
    interpolate?: boolean;
  }): () => void;
  context(input: {
    name: string;
    order: number;
    text: string | ((context: AssembleContext) => string);
    interpolate?: boolean;
  }): () => void;
  /** DSH 0.3.0-rc.1 原生：在当前代理作用域抑制非必需运行时上下文快照 */
  suppressRuntimeContext?(): () => void;
}

/* ───────────────────────── 七、网页路由 ───────────────────────── */

export interface HttpRequest {
  method?: string;
  url?: string;
  headers?: Record<string, string | string[] | undefined>;
  [key: string]: unknown;
}

export interface HttpResponse {
  statusCode: number;
  setHeader(name: string, value: string | number): void;
  end(body?: string | Uint8Array): void;
  [key: string]: unknown;
}

export interface WebRoute {
  kind: 'exact' | 'prefix';
  path: string;
  auth?: 'required' | 'anonymous' | 'deny';
  handler: (req: HttpRequest, res: HttpResponse) => void | Promise<void>;
}

export interface WebServerService {
  register(route: WebRoute): () => void;
}

/* ───────────────────────── 八、会话日志 / 工作区 / 工作目录 ───────────────────────── */

export interface LiveSessionLike {
  id: string;
  snapshotEvents(): readonly LiveSessionEventLike[];
}

export interface SessionsService {
  get(id: string): LiveSessionLike | undefined;
}

export interface WorkspaceChangesSummaryLike {
  files?: ReadonlyArray<{ path?: string; display?: string }>;
}

export interface WorkspaceChangesService {
  summary(sessionId: string, seq: number): WorkspaceChangesSummaryLike | undefined;
}

export interface WorkingDirectoryService {
  get(session: Session): string;
  environment?(session: Session): { id: string; cwd: string } | undefined;
}

/* ───────────────────────── 九、原生问答 ───────────────────────── */

export interface QuestionOption {
  label: string;
  description?: string;
}

export interface QuestionItem {
  id: string;
  question: string;
  header?: string;
  detail?: string;
  options?: QuestionOption[];
  multiSelect?: boolean;
}

export interface QuestionRequest {
  agent?: Agent;
  signal?: AbortSignal;
  questions: QuestionItem[];
}

export interface QuestionAnswer {
  answers: Array<{ id: string; selected?: string[]; custom?: string }>;
}

export interface UserQuestionsService {
  ask(request: QuestionRequest): Promise<QuestionAnswer>;
  askTimed?(
    request: QuestionRequest,
    callId: string,
    timeoutMs: number,
  ): Promise<QuestionAnswer | { pending: true; callId: string }>;
}

/* ───────────────────────── 十、生命周期钩子 ───────────────────────── */

export interface PreStepPayload {
  agent: Agent;
  messages: readonly UserMessage[];
  turn?: number;
  step?: number;
  signal?: AbortSignal;
  modelSelection?: Readonly<ModelSelection>;
}

export type PreStepDecision = { kind: 'reject' } | { kind: 'enter'; messages: readonly UserMessage[] };

export interface AgentCreatedPayload {
  agent: Agent;
  source?: string;
  signal?: AbortSignal;
}

export interface AgentDisposedPayload {
  agent: Agent;
}

export interface AgentTurnStoppingPayload {
  agent: Agent;
  turn: number;
  signal?: AbortSignal;
}

export interface ToolResultExecLike {
  name: string;
  args?: unknown;
  arguments?: unknown;
  agent?: Agent;
}

export interface ToolResultLike {
  ok?: boolean;
  isError?: boolean;
  output?: unknown;
  value?: unknown;
  [key: string]: unknown;
}

export interface GoalsService {
  get(agent: Agent): { phase?: string } | undefined;
}

export interface DshLogger {
  debug?(...args: unknown[]): void;
  info?(...args: unknown[]): void;
  warn?(...args: unknown[]): void;
  error?(...args: unknown[]): void;
}

type HostListener = (...args: never[]) => unknown;

export interface DshContext {
  get(key: 'workingDirectory'): WorkingDirectoryService | undefined;
  get(key: 'goals'): GoalsService | undefined;
  get(key: 'userQuestions'): UserQuestionsService | undefined;
  get(key: 'subagents'): SubagentsService | undefined;
  get(key: 'sessions'): SessionsService | undefined;
  get(key: 'workspaceChanges'): WorkspaceChangesService | undefined;
  get(key: 'agents'): AgentsService | undefined;
  get(key: 'tokenMeter'): TokenMeterService | undefined;
  get(key: string): unknown;
  effect(fn: () => void | (() => void)): () => void;
  inject(deps: readonly string[], callback: (scope: DshContext) => void): void;
  on(
    event: 'agent/pre-step',
    handler: (payload: PreStepPayload, next: () => Promise<PreStepDecision>) => Promise<PreStepDecision>,
  ): () => void;
  on(event: 'agent/created', handler: (payload: AgentCreatedPayload) => void | Promise<void>): () => void;
  on(event: 'agent/disposed', handler: (payload: AgentDisposedPayload) => void): () => void;
  on(
    event: 'agent/turn-stopping',
    handler: (payload: AgentTurnStoppingPayload) => void | Promise<void>,
  ): () => void;
  on(
    event: 'tools/result',
    handler: (exec: ToolResultExecLike, result: ToolResultLike) => void,
  ): () => void;
  on(event: 'subagent/start', handler: (info: SubagentRunInfo) => void): () => void;
  on(event: 'subagent/end', handler: (info: SubagentRunEndInfo) => void): () => void;
  on(event: string, handler: HostListener): () => void;
  systemPrompt: SystemPromptService;
  tools: ToolsService;
  llm: LlmService;
  subagents?: SubagentsService;
  tokenMeter?: TokenMeterService;
  webServer?: WebServerService;
  logger?: DshLogger;
}

/* ───────────────────────── 十一、纯文本提取 ───────────────────────── */

function isTextBlock(block: unknown): block is { type: 'text'; text: string } {
  if (!block || typeof block !== 'object') return false;
  const record = block as { type?: unknown; text?: unknown };
  return record.type === 'text' && typeof record.text === 'string';
}

export function extractTextContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const pieces: string[] = [];
  for (const block of content) {
    if (isTextBlock(block)) pieces.push(block.text);
  }
  return pieces.join('\n');
}
