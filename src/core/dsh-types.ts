// DSH 宿主接口声明（9.1.0 第六次全量重写）。
// 原则：只声明"本插件真的会用到"的宿主契约，逐项对照本机 @deepseek-ai/dsh 的公开声明。
// 本文件几乎全是类型，唯一运行时代码是 extractTextContent（纯函数，便于单测与 mock）。
// 章节顺序：Schema 与工具 → 会话与智能体 → 消息与模型 → 子代理 → 平台服务 → 提问 → 拦截 → 上下文 → 纯函数。

/* ── 一、JSON Schema 与工具定义 ─────────────────────────────────────── */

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

/** 模型输出内容块：文本块是唯一需要解析的形态；其它块按宿主原文透传，不猜结构 */
export type ContentBlock = { type: 'text'; text: string } | { type: string; [key: string]: unknown }

export interface ToolRunContext {
  signal?: AbortSignal
  agent?: Agent
  callId?: string
  [key: string]: unknown
}

/** 工具结果如何转成内容块：schema 描述结构，render 负责渲染 */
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

/* ── 二、会话与智能体 ───────────────────────────────────────────────── */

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

/* ── 三、消息与模型调用 ─────────────────────────────────────────────── */

/** 消息来源：只有真人消息（kind='user'）才允许触发计划，其余一律忽略 */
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

/** 失败原因只需 message/code/status 三项，其余字段一律忽略 */
interface LlmFailureInfo {
  message?: string
  code?: string
  status?: number
}

export type LlmFinishReason =
  | { kind: 'stop' }
  | { kind: 'tool-calls' }
  | { kind: 'max-tokens' }
  | { kind: 'aborted'; failure?: LlmFailureInfo }
  | { kind: 'error'; failure?: LlmFailureInfo }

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

/* ── 四、子代理 ─────────────────────────────────────────────────────── */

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

/* ── 五、宿主平台服务 ───────────────────────────────────────────────── */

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

/* ── 六、提问（先问后做的硬闸门） ──────────────────────────────────── */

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

/* ── 七、回合前拦截（触发与去重的唯一入口） ────────────────────────── */

export interface PreStepPayload {
  agent: Agent
  messages: readonly UserMessage[]
  turn?: number
  step?: number
  signal?: AbortSignal
  modelSelection?: Readonly<ModelSelection>
}

export type PreStepDecision = { kind: 'reject' } | { kind: 'enter'; messages: readonly UserMessage[] }

/* ── 八、日志与插件上下文 ───────────────────────────────────────────── */

export interface DshLogger {
  debug?(...args: unknown[]): void
  info?(...args: unknown[]): void
  warn?(...args: unknown[]): void
  error?(...args: unknown[]): void
}

/**
 * 通用宿主事件处理器：宿主事件种类繁多、参数各异，这里只保证"能挂监听"。
 * 用 never[] 表达"任意参数都接受"，不引入 any。
 */
type HostListener = (...args: never[]) => unknown

export interface DshContext {
  get(key: 'workingDirectory'): WorkingDirectoryService | undefined
  get(key: 'userQuestions'): UserQuestionsService | undefined
  get(key: 'subagents'): SubagentsService | undefined
  get(key: string): unknown
  effect(fn: () => void | (() => void)): () => void
  inject(deps: readonly string[], callback: (scope: DshContext) => void): void
  on(
    event: 'agent/pre-step',
    handler: (payload: PreStepPayload, next: () => Promise<PreStepDecision>) => Promise<PreStepDecision>,
  ): () => void
  // 其余事件只保留最低契约；具体参数由调用方按事件自行收窄。
  on(event: string, handler: HostListener): () => void
  systemPrompt: SystemPromptService
  tools: ToolsService
  llm: LlmService
  subagents?: SubagentsService
  webServer?: WebServerService
  logger?: DshLogger
}

/* ── 九、纯函数 ─────────────────────────────────────────────────────── */

/** 是否为"文本块"：type 必须是 'text' 且 text 是字符串 */
function isPlainTextBlock(block: unknown): block is { type: 'text'; text: string } {
  if (!block || typeof block !== 'object') return false
  const record = block as { type?: unknown; text?: unknown }
  return record.type === 'text' && typeof record.text === 'string'
}

/**
 * ContentBlock[] → 纯文本。
 * 三种输入分别对待：字符串原样返回；不是数组返回空串；数组只拼接文本块，块间用换行分隔。
 * 非文本块（思考、工具调用等）一律忽略：它们不是给用户看的正文。
 */
export function extractTextContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const pieces: string[] = []
  for (const block of content) {
    if (isPlainTextBlock(block)) pieces.push(block.text)
  }
  return pieces.join('\n')
}
