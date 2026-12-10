// DSH 宿主接口的最小类型声明。
// 依据：本机安装的 @deepseek-ai/dsh 0.2.3-alpha.4（dsh-tools / dsh-system-prompt /
// dsh-subagents / dsh-llm）以及 8.0.0 运行时代码的实际调用形状。
// 只声明本插件真正使用的成员；新增依赖前先核对宿主源码，不猜。

export type JsonSchema = {
  type?: string
  properties?: Record<string, JsonSchema>
  items?: JsonSchema
  required?: readonly string[]
  enum?: readonly unknown[]
  description?: string
  additionalProperties?: boolean | JsonSchema
  [key: string]: unknown
}

export type ToolRenderPart = { type: 'text'; text: string }

export interface ToolExec {
  agent?: Agent
  signal?: AbortSignal
  [key: string]: unknown
}

export interface ToolDefinition {
  name: string
  description: string
  parameters: JsonSchema
  output?: {
    schema: JsonSchema
    render: (args: Record<string, unknown>, value: unknown) => ToolRenderPart[]
  }
  execute: (args: Record<string, unknown>, exec: ToolExec) => unknown
  deferLoading?: boolean
}

export interface SessionHeader {
  parentSession?: string
  origin?: string
  [key: string]: unknown
}

export interface Session {
  id: string
  header?: SessionHeader
  cwd?: string
  [key: string]: unknown
}

export interface Agent {
  id: string
  session?: Session
  model?: {
    current?: () => ModelSelection | undefined
  }
  [key: string]: unknown
}

export interface ModelSelection {
  provider: string
  model: string
  reasoningEffort?: string
}

export type MessageContent = { type: 'text'; text: string } | { type: string; [key: string]: unknown }

export interface LlmMessage {
  role: 'system' | 'user' | 'assistant'
  content: MessageContent[]
}

export interface LlmStreamOptions {
  provider: string
  model: string
  system?: string
  messages: LlmMessage[]
  maxTokens?: number
  reasoningEffort?: string
  temperature?: number
  tools?: unknown[]
  toolHistory?: unknown[]
  toolChoice?: unknown
  signal?: AbortSignal
  [key: string]: unknown
}

export interface LlmUsage {
  inputTokens?: number
  outputTokens?: number
  totalTokens?: number
  [key: string]: unknown
}

export type LlmChunk =
  | { type: 'text-delta'; text?: string }
  | { type: 'reasoning-delta'; text?: string }
  | { type: 'block-end'; block?: { type: string; text?: string } }
  | { type: 'usage'; usage?: LlmUsage }
  | { type: 'finish'; reason?: { kind?: string; failure?: unknown } }
  | { type: string; [key: string]: unknown }

export interface LlmService {
  stream(options: LlmStreamOptions): AsyncIterable<LlmChunk>
  isModelInCatalog?(provider: string, model: string): Promise<boolean> | boolean
  resolveModelInfo?(provider: string, model: string): Promise<unknown>
  listModels?(provider: string): Promise<unknown>
}

export interface ActivationOptions {
  provider: 'spawn' | string
  label?: string
  prompt: string | PromptBlock[]
  parent?: Agent
  cwd?: string
  childId?: string
  agentOptions?: Record<string, unknown>
  maxDepth?: number
  signal?: AbortSignal
  delivery?: 'caller' | string
}

export type PromptBlock = { type: 'text'; text: string } | { type: string; [key: string]: unknown }

export interface ActivationResult {
  childId?: string
  status?: string
  text?: string
  stopReason?: string
  usage?: LlmUsage
  /** 宿主契约：最终答复在 output 的 ContentBlock 里 */
  output?: ReadonlyArray<{ type?: string; text?: string }>
  /** 子代理完成时兑现的结果（含最终答复） */
  result?: Promise<ActivationResult>
  /** 停止并释放这次子代理执行（取消/超时必须调用，否则子代理会继续跑） */
  dispose?(): Promise<void>
  [key: string]: unknown
}

export interface SubagentsService {
  startActivation(options: ActivationOptions): Promise<ActivationResult>
  sendMessage(agentId: string, message: unknown): Promise<unknown>
  interrupt(agentId: string, reason: unknown): Promise<unknown>
}

export interface ToolRegistrationOptions {
  when?: (activation: unknown) => boolean
}

export interface ToolsService {
  register(definition: ToolDefinition, options?: ToolRegistrationOptions): () => void
}

export interface PromptSectionInput {
  name: string
  order: number
  text: string
  interpolate?: boolean
}

export interface SystemPromptService {
  section(input: PromptSectionInput): () => void
  /** 动态上下文：文本可以是函数，按当前会话计算；返回空字符串时不占 token */
  context?(input: { name: string; order: number; text: string | ((context: AssembleContext) => string) }): () => void
}

export interface AssembleContext {
  session?: Session
  [key: string]: unknown
}

export interface HttpRequest {
  method?: string
  url?: string
  headers?: Record<string, string | string[] | undefined>
  signal?: AbortSignal
  [key: string]: unknown
}

export interface HttpResponse {
  statusCode: number
  setHeader(name: string, value: string | number): void
  end(body?: string | Uint8Array): void
  [key: string]: unknown
}

export interface WebRoute {
  kind: 'exact' | 'prefix'
  path: string
  auth: 'required' | 'anonymous'
  handler: (req: HttpRequest, res: HttpResponse) => void | Promise<void>
}

export interface WebServerService {
  register(route: WebRoute): () => void
}

export interface DshLogger {
  debug?(...args: unknown[]): void
  info?(...args: unknown[]): void
  warn?(...args: unknown[]): void
  error?(...args: unknown[]): void
}

// Cordis 上下文：只声明本插件使用的成员。
export interface DshContext {
  /** Cordis service lookup (workingDirectory / sessionProjections 等) */
  get?(key: string): unknown
  effect(fn: () => void | (() => void)): () => void
  inject(deps: readonly string[], callback: (scope: DshContext) => void): void
  // 事件签名由宿主按事件名决定；这里保持宽松，由各监听器自己收窄参数。
  on(event: string, handler: (...args: any[]) => void): () => void
  systemPrompt: SystemPromptService
  tools: ToolsService
  llm: LlmService
  subagents: SubagentsService
  agents?: { get(id: string): Agent | undefined }
  webServer?: WebServerService
  logger?: DshLogger
}
