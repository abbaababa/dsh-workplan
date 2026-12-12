// 11.0.0 宿主契约：本插件真正用到的 DSH 接口，全部只做“结构声明”。
//
// 设计纪律：
//   1) 只声明需要的字段，不复制宿主内部实现；宿主多给的字段一律不关心；
//   2) 可选能力显式写 `?`，缺失时由 capabilities/adapters 回退，绝不假设某个
//      DSH 版本一定有 capacityOf / outputSchema / sandbox / workspaceChanges；
//   3) 联合类型尽量宽容（例如 LlmChunk 末尾留 { type: string; ... }），
//      未知事件只当“不认识”忽略，不让一个新事件把整次模型调用打断；
//   4) 本文件唯一的运行时代码是 extractTextContent，纯函数、可单测、可 mock。
//
// 对调用方的承诺：这些类型只描述“我们能调用的最小面”，宿主升级新增字段不会
// 破坏本插件；反过来，本插件也不会依赖任何未公开的宿主内部细节。

/* ───────────────────────── 一、JSON Schema 与工具定义 ───────────────────────── */

/** 工具参数/输出用的最小 JSON Schema 形状；未列出的关键字原样透传给宿主 */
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

/** 工具输出里的内容块：文本块被所有宿主认识，其它块原样透传 */
export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: string; [key: string]: unknown };

/** 工具执行时宿主给的环境：取消信号、调用它的代理、调用编号 */
export interface ToolRunContext {
  signal?: AbortSignal;
  agent?: Agent;
  callId?: string;
  [key: string]: unknown;
}

/** 工具输出的声明：schema 给宿主校验，render 给宿主转成内容块 */
export interface ToolOutputDefinition {
  schema: JsonSchema;
  render: (args: Record<string, unknown>, value: unknown) => ContentBlock[];
}

/**
 * 工具定义。`execute` 永远不抛异常：本插件把失败折成 {ok:false,error}，
 * 这样宿主不会因为一次参数笔误就把整个回合判成崩溃。
 */
export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  output: ToolOutputDefinition;
  execute: (args: unknown, exec: ToolRunContext) => Promise<unknown>;
  deferLoading?: true;
  timeoutMs?: number;
  [key: string]: unknown;
}

/* ───────────────────────── 二、会话、代理、模型 ───────────────────────── */

/** 会话头：父会话与来源决定“这是主代理还是子任务” */
export interface SessionHeader {
  parentSession?: string;
  origin?: 'subagent' | 'side' | string;
  cwd?: string;
  [key: string]: unknown;
}

export interface Session {
  id: string;
  header?: SessionHeader;
  [key: string]: unknown;
}

/** 模型选择：provider + model 必填，reasoningEffort 由模型适配层决定 */
export interface ModelSelection {
  provider: string;
  model: string;
  reasoningEffort?: string;
}

export interface Agent {
  id: string;
  session?: Session;
  model?: { current(): Readonly<ModelSelection> | undefined };
  [key: string]: unknown;
}

/** 按 id 查代理；网页控制路由用它判断计划所在会话是否还在线 */
export interface AgentsService {
  get(id: string): Agent | undefined;
}

/* ───────────────────────── 三、消息 ───────────────────────── */

/** 用户消息来源：kind==='user' 才是真人输入，其它（runtime-context / goal-round）不算任务 */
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

/** 用量口袋：输入/输出/缓存读/缓存写分别记，估算不冒充实测 */
export interface TokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  [key: string]: unknown;
}

/** 模型失败的细节：只用于生成人话错误，不参与判定 */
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

/** 流式事件：认识的四种（正文增量/整块/用量/收尾）之外一律忽略 */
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
  resolveModelInfo?(provider: string, model: string, signal?: AbortSignal): Promise<unknown>;
}

/* ───────────────────────── 五、子代理 ───────────────────────── */

export type SubagentStopReason = 'completed' | 'aborted' | 'error' | 'max-tokens' | 'refusal';

export interface SubagentResult {
  output: readonly ContentBlock[];
  structured?: unknown;
  diagnostic?: string;
  stopReason: SubagentStopReason;
}

/** 子代理容量：running/limit 由宿主实时给出，不做本地推算 */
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
  outputSchema?: JsonSchema;
  maxDepth?: number;
  signal: AbortSignal;
}

/** 谁有权中断子代理：用户本人或它的祖先 */
export interface SubagentInterruptAuthority {
  kind: 'user' | 'ancestor';
  agent?: Agent;
}

export interface SubagentsService {
  startActivation(request: SubagentStartRequest): Promise<SubagentActivation>;
  interrupt?(targetSessionId: string, authority: SubagentInterruptAuthority): void;
  capacityOf?(caller: Agent): SubagentCapacity;
  [key: string]: unknown;
}

/* ───────────────────────── 六、系统提示 ───────────────────────── */

export interface AssembleContext {
  session?: Session;
  agent?: Agent;
  signal?: AbortSignal;
  [key: string]: unknown;
}

/**
 * 常驻提示段（section）与动态上下文（context）。
 * 注册都必须返回 disposer：插件卸载时宿主据此撤销，绝不留下半截提示。
 */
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
}

/* ───────────────────────── 七、工具注册 ───────────────────────── */

export interface ToolsService {
  register(tool: ToolDefinition): () => void;
  restrict?(policy: { allow?: readonly string[]; deny?: readonly string[] }): () => void;
}

/* ───────────────────────── 八、网页路由 ───────────────────────── */

/** 宿主给路由的请求：只用到 method/url/headers，其余不关心 */
export interface HttpRequest {
  method?: string;
  url?: string;
  headers?: Record<string, string | string[] | undefined>;
  [key: string]: unknown;
}

/** 宿主给路由的响应：状态码 + 头 + 正文，够了 */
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

/* ───────────────────────── 九、会话日志 / 工作区 / 工作目录 ───────────────────────── */

export interface LiveSessionEventLike {
  type: string;
  seq: number;
  data?: unknown;
}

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

/* ───────────────────────── 十、原生问答 ───────────────────────── */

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

/* ───────────────────────── 十一、回合前钩子 ───────────────────────── */

export interface PreStepPayload {
  agent: Agent;
  messages: readonly UserMessage[];
  turn?: number;
  step?: number;
  signal?: AbortSignal;
  modelSelection?: Readonly<ModelSelection>;
}

export type PreStepDecision = { kind: 'reject' } | { kind: 'enter'; messages: readonly UserMessage[] };

/* ───────────────────────── 十二、目标、日志、上下文 ───────────────────────── */

export interface GoalsService {
  get(agent: Agent): { phase?: string } | undefined;
}

export interface DshLogger {
  debug?(...args: unknown[]): void;
  info?(...args: unknown[]): void;
  warn?(...args: unknown[]): void;
  error?(...args: unknown[]): void;
}

/** 宿主事件监听器：payload 形状因事件而异，这里只做“可调用”约束 */
type HostListener = (...args: never[]) => unknown;

/**
 * 插件拿到的宿主上下文。
 * 用 `get()` 拿服务而不是直接挂属性：宿主按需加载，拿不到就是“没有这个能力”，
 * 由调用方（capabilities.ts）统一回退，绝不在 apply 时假设服务已就绪。
 */
export interface DshContext {
  get(key: 'workingDirectory'): WorkingDirectoryService | undefined;
  get(key: 'goals'): GoalsService | undefined;
  get(key: 'userQuestions'): UserQuestionsService | undefined;
  get(key: 'subagents'): SubagentsService | undefined;
  get(key: 'sessions'): SessionsService | undefined;
  get(key: 'workspaceChanges'): WorkspaceChangesService | undefined;
  get(key: 'agents'): AgentsService | undefined;
  get(key: string): unknown;
  effect(fn: () => void | (() => void)): () => void;
  inject(deps: readonly string[], callback: (scope: DshContext) => void): void;
  on(
    event: 'agent/pre-step',
    handler: (payload: PreStepPayload, next: () => Promise<PreStepDecision>) => Promise<PreStepDecision>,
  ): () => void;
  on(event: string, handler: HostListener): () => void;
  systemPrompt: SystemPromptService;
  tools: ToolsService;
  llm: LlmService;
  subagents?: SubagentsService;
  webServer?: WebServerService;
  logger?: DshLogger;
}

/* ───────────────────────── 十三、运行时工具函数 ───────────────────────── */

/** 文本块判定：只认 {type:'text', text:string}，别的类型一律不当正文 */
function isTextBlock(block: unknown): block is { type: 'text'; text: string } {
  if (!block || typeof block !== 'object') return false;
  const record = block as { type?: unknown; text?: unknown };
  return record.type === 'text' && typeof record.text === 'string';
}

/**
 * ContentBlock[] → 纯文本。
 * 规则：字符串原样返回；数组只拼接文本块，非文本块（图片、工具块等）忽略；
 * 其它类型返回空串。子代理交卷与消息读取都靠它把富内容收敛成可解析的正文。
 */
export function extractTextContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const pieces: string[] = [];
  for (const block of content) {
    if (isTextBlock(block)) pieces.push(block.text);
  }
  return pieces.join('\n');
}
