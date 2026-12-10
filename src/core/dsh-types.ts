// DSH 宿主接口声明（9.1.0 重写）。
// 依据：本机运行的 @deepseek-ai/dsh 0.2.3-alpha.4 的公开 .d.ts 与实现，
// 逐项核对过（agent/pre-step、tools.register、subagents、llm、userQuestions、
// systemPrompt、workingDirectory、webServer）。不猜、不"宽松兜底"：
// 类型写错会让代码在运行时静默失效（9.0.0 就吃过这个亏）。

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

/** 模型可见的渲染块：模型只看到 render 的输出，execute 的返回值不进上下文 */
export type ContentBlock = { type: 'text'; text: string } | { type: string; [key: string]: unknown }

export interface ToolRunContext {
  /** 宿主必填：用户停止 / turn 取消时触发 */
  signal?: AbortSignal
  agent?: Agent
  callId?: string
  [key: string]: unknown
}

export interface ToolOutputDefinition {
  schema: JsonSchema
  /** 模型实际看到的文本（省 token 的关键：这里只放结论，不放整个对象） */
  render: (args: Record<string, unknown>, value: unknown) => ContentBlock[]
}

export interface ToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
  /** 宿主必填；缺了会在注册时直接 TypeError */
  output: ToolOutputDefinition
  execute: (args: unknown, exec: ToolRunContext) => Promise<unknown>
  deferLoading?: true
  timeoutMs?: number
  when?: (activation: { agent?: Agent }) => boolean
  [key: string]: unknown
}

export interface SessionHeader {
  parentSession?: string
  origin?: 'subagent' | 'side' | string
  cwd?: string
  [key: string]: unknown
}

export interface Session {
  id: string
  header?: SessionHeader
  [key: string]: unknown
}

export interface ModelSelection {
  provider: string
  model: string
  reasoningEffort?: string
}

export interface Agent {
  id: string
  session?: Session
  model?: {
    current(): Readonly<ModelSelection> | undefined
  }
  cancel?(cause: unknown): void
  [key: string]: unknown
}

/** 宿主消息来源：真人只有 kind === 'user'；goal / agent-message / runtime-context 都不是 */
export interface MessageSource {
  kind: string
  [key: string]: unknown
}

export interface UserMessage {
  id?: string
  role: 'user'
  content: readonly ContentBlock[]
  source?: MessageSource
  [key: string]: unknown
}

export interface LlmMessage {
  role: 'system' | 'user' | 'assistant'
  content: ContentBlock[]
}

export interface TokenUsage {
  inputTokens?: number
  outputTokens?: number
  totalTokens?: number
  /** 缓存命中/写入的输入：inputTokens 不含这两项，计费要三者相加 */
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
  [key: string]: unknown
}

export type LlmFinishReason =
  | { kind: 'stop' }
  | { kind: 'tool-calls' }
  | { kind: 'max-tokens' }
  | { kind: 'aborted'; failure?: { message?: string; code?: string } }
  | { kind: 'error'; failure?: { message?: string; code?: string; status?: number } }

export type LlmChunk =
  | { type: 'block-start'; index: number; blockType: string }
  | { type: 'text-delta'; index: number; text: string }
  | { type: 'reasoning-delta'; index: number; text: string }
  | { type: 'tool-call-delta'; index: number; id?: string; name?: string; argumentsDelta: string }
  | { type: 'block-end'; index: number; block: ContentBlock }
  | { type: 'usage'; usage: TokenUsage }
  | { type: 'finish'; reason: LlmFinishReason }
  | { type: string; [key: string]: unknown }

export interface LlmStreamOptions {
  provider: string
  model: string
  messages: LlmMessage[]
  system?: string
  maxTokens?: number
  reasoningEffort?: string
  temperature?: number
  signal?: AbortSignal
  purpose?: string
  sessionId?: string
  [key: string]: unknown
}

export interface LlmService {
  stream(options: LlmStreamOptions): AsyncIterable<LlmChunk>
  resolveModelInfo?(provider: string, model: string, signal?: AbortSignal): Promise<unknown>
}

/** 子代理最终结果：宿主只给 output 与 stopReason，不给 usage */
export type SubagentStopReason = 'completed' | 'aborted' | 'error' | 'max-tokens' | 'refusal'

export interface SubagentResult {
  output: readonly ContentBlock[]
  structured?: unknown
  diagnostic?: string
  stopReason: SubagentStopReason
}

export interface SubagentActivation {
  childId: string
  name?: string
  messageId?: string
  result: Promise<SubagentResult>
  dispose(): Promise<void>
}

export interface SubagentStartRequest {
  provider?: string
  label: string
  name?: string
  childId?: string
  delivery: 'parent' | 'caller'
  prompt: ContentBlock[]
  parent: Agent
  cwd?: string
  agentOptions?: Record<string, unknown>
  maxDepth?: number
  signal: AbortSignal
}

export interface SubagentInterruptAuthority {
  kind: 'user' | 'ancestor'
  agent?: Agent
}

export interface SubagentsService {
  startActivation(request: SubagentStartRequest): Promise<SubagentActivation>
  interrupt(targetSessionId: string, authority: SubagentInterruptAuthority): void
  [key: string]: unknown
}

export interface SystemPromptService {
  section(input: {
    name: string
    order: number
    text: string | ((context: AssembleContext) => string)
    interpolate?: boolean
  }): () => void
  context(input: {
    name: string
    order: number
    text: string | ((context: AssembleContext) => string)
    interpolate?: boolean
  }): () => void
}

export interface AssembleContext {
  session?: Session
  agent?: Agent
  signal?: AbortSignal
  [key: string]: unknown
}

export interface ToolsService {
  register(tool: ToolDefinition): () => void
  restrict?(policy: { allow?: readonly string[]; deny?: readonly string[] }): () => void
}

export interface HttpRequest {
  method?: string
  url?: string
  headers?: Record<string, string | string[] | undefined>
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
  auth?: 'required' | 'anonymous' | 'deny'
  handler: (req: HttpRequest, res: HttpResponse) => void | Promise<void>
}

export interface WebServerService {
  register(route: WebRoute): () => void
}

export interface WorkingDirectoryService {
  get(session: Session): string
  environment?(session: Session): { id: string; cwd: string } | undefined
}

export interface QuestionOption {
  label: string
  description?: string
}

export interface QuestionItem {
  id: string
  question: string
  header?: string
  detail?: string
  options?: QuestionOption[]
  multiSelect?: boolean
}

export interface QuestionRequest {
  agent?: Agent
  signal?: AbortSignal
  questions: QuestionItem[]
}

export interface QuestionAnswer {
  answers: Array<{ id: string; selected?: string[]; custom?: string }>
}

export interface UserQuestionsService {
  ask(request: QuestionRequest): Promise<QuestionAnswer>
  askTimed?(request: QuestionRequest, callId: string, timeoutMs: number): Promise<QuestionAnswer | { pending: true; callId: string }>
}

export interface PreStepPayload {
  agent: Agent
  messages: readonly UserMessage[]
  turn?: number
  step?: number
  signal?: AbortSignal
  modelSelection?: Readonly<ModelSelection>
}

export type PreStepDecision = { kind: 'reject' } | { kind: 'enter'; messages: readonly UserMessage[] }

export interface DshLogger {
  debug?(...args: unknown[]): void
  info?(...args: unknown[]): void
  warn?(...args: unknown[]): void
  error?(...args: unknown[]): void
}

/** Cordis 上下文：只声明本插件使用的成员 */
export interface DshContext {
  get(key: 'workingDirectory'): WorkingDirectoryService | undefined
  get(key: 'userQuestions'): UserQuestionsService | undefined
  get(key: 'subagents'): SubagentsService | undefined
  get(key: string): unknown
  effect(fn: () => void | (() => void)): () => void
  inject(deps: readonly string[], callback: (scope: DshContext) => void): void
  on(event: 'agent/pre-step', handler: (payload: PreStepPayload, next: () => Promise<PreStepDecision>) => Promise<PreStepDecision>): () => void
  on(event: string, handler: (...args: any[]) => unknown): () => void
  systemPrompt: SystemPromptService
  tools: ToolsService
  llm: LlmService
  subagents?: SubagentsService
  webServer?: WebServerService
  logger?: DshLogger
}

/** 从任意消息内容里抽取纯文本（ContentBlock[] → string） */
export function extractTextContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (block && typeof block === 'object') {
      const record = block as { type?: unknown; text?: unknown }
      if (record.type === 'text' && typeof record.text === 'string') parts.push(record.text)
    }
  }
  return parts.join('\n')
}