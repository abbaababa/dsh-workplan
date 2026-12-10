// DSH 宿主接口声明（9.1.0 第三次全量重写）。
// 只声明"我们真的会用到"的宿主契约；逐项对照本机 @deepseek-ai/dsh 的公开 .d.ts。
// 全部为类型声明，运行时只导出 extractTextContent 一个纯函数，方便单测与 mock。

/* ── 1. JSON Schema 与工具 ─────────────────────────────────────────── */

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

/** 模型输出内容块：文本块是唯一需要解析的形态，其它按宿主原文透传 */
export type ContentBlock = { type: 'text'; text: string } | { type: string; [key: string]: unknown }

export interface ToolRunContext {
  signal?: AbortSignal
  agent?: Agent
  callId?: string
  [key: string]: unknown
}

export interface ToolOutputDefinition {
  schema: JsonSchema
  render: (args: Record<string, unknown>, value: unknown) => ContentBlock[]
}

export interface ToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
  output: ToolOutputDefinition
  execute: (args: unknown, exec: ToolRunContext) => Promise<unknown>
  deferLoading?: true
  timeoutMs?: number
  [key: string]: unknown
}

/* ── 2. 会话与智能体 ───────────────────────────────────────────────── */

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
  model?: { current(): Readonly<ModelSelection> | undefined }
  [key: string]: unknown
}

/* ── 3. 消息与模型调用 ─────────────────────────────────────────────── */

/** 消息来源：只有真人消息（kind='user'）才允许触发计划，其它一律忽略 */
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
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
  [key: string]: unknown
}

export type LlmFinishReason =
  | { kind: 'stop' }
  | { kind: 'tool-calls' }
  | { kind: 'max-tokens' }
  | { kind: 'aborted'; failure?: { message?: string; code?: string; status?: number } }
  | { kind: 'error'; failure?: { message?: string; code?: string; status?: number } }

export type LlmChunk =
  | { type: 'block-start'; index: number; blockType: string }
  | { type: 'text-delta'; index: number; text: string }
  | { type: 'reasoning-delta'; index: number; text: string }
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

/* ── 4. 子代理 ─────────────────────────────────────────────────────── */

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
  /** 9.1.0：派活时用 { reasoningEffort } 按难度分配推理等级；宿主拒绝则去掉重试 */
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

/* ── 5. 宿主平台服务 ───────────────────────────────────────────────── */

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

/* ── 6. 提问（先问后做硬闸门） ────────────────────────────────────── */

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

/* ── 7. 回合前拦截（触发与去重入口） ──────────────────────────────── */

export interface PreStepPayload {
  agent: Agent
  messages: readonly UserMessage[]
  turn?: number
  step?: number
  signal?: AbortSignal
  modelSelection?: Readonly<ModelSelection>
}

export type PreStepDecision = { kind: 'reject' } | { kind: 'enter'; messages: readonly UserMessage[] }

/* ── 8. 日志与插件上下文 ───────────────────────────────────────────── */

export interface DshLogger {
  debug?(...args: unknown[]): void
  info?(...args: unknown[]): void
  warn?(...args: unknown[]): void
  error?(...args: unknown[]): void
}

export interface DshContext {
  get(key: 'workingDirectory'): WorkingDirectoryService | undefined
  get(key: 'userQuestions'): UserQuestionsService | undefined
  get(key: 'subagents'): SubagentsService | undefined
  get(key: string): unknown
  effect(fn: () => void | (() => void)): () => void
  inject(deps: readonly string[], callback: (scope: DshContext) => void): void
  on(event: 'agent/pre-step', handler: (payload: PreStepPayload, next: () => Promise<PreStepDecision>) => Promise<PreStepDecision>): () => void
  // 宿主事件很多，这里只保证"能挂监听"的最低契约；具体参数由调用方按事件自行收窄。
  on(event: string, handler: (...args: any[]) => unknown): () => void
  systemPrompt: SystemPromptService
  tools: ToolsService
  llm: LlmService
  subagents?: SubagentsService
  webServer?: WebServerService
  logger?: DshLogger
}

/* ── 9. 纯函数 ─────────────────────────────────────────────────────── */

/** 单个内容块是否文本块 */
function isTextBlock(block: unknown): block is { type: 'text'; text: string } {
  if (!block || typeof block !== 'object') return false
  const record = block as { type?: unknown; text?: unknown }
  return record.type === 'text' && typeof record.text === 'string'
}

/** ContentBlock[] → 纯文本。字符串原样返回；非数组返回空；文本块用换行拼接。 */
export function extractTextContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (isTextBlock(block)) parts.push(block.text)
  }
  return parts.join('\n')
}
