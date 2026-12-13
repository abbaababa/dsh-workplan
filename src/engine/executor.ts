// 11.3.0 子代理执行器（DSH 0.3.0-rc.1 原生深度重写 + 单调增量水位记账）：
//   1) 动态最小能力白名单（computeChildAllowlist + tools.restrict({ allow })）：
//        - 按子任务画像精确放行必需工具，DSH 0.3.0-rc.1 会连带隐藏所有未放行工具的 ToolGuidance 说明；
//        - 支持干活中途安全申领额外能力（严禁向只读节点发放写权限）；
//        - 若宿主不支持 getAll 则平滑回退至覆盖 0.3.0-rc.1 全量工具的增强黑名单；
//   2) 内核防套娃：支持 depthLimit 时显式传 maxDepth: 0，从 DSH 内核层物理禁止子代理私自再派子代理；
//   3) 原生 tokenMeter 压力感知（readChildPressure）+ 真实服务商账单采集（readChildTokenUsage）；
//   4) 原生可延续热续跑（continueChild）：通过 subagents.selectModel 原地升档 + subagents.sendMessage 唤醒同会话，
//      完整复用已读文件与 KV Cache 前缀，结合 subagent/end 事件精准等待回执；
//   5) 主动报到优先拾取（dsh_workplan_report 当场核验通过并 concludeTurn 零尾轮结项）。

import type {
  Agent,
  AgentsService,
  DshContext,
  JsonSchema,
  LiveSessionLike,
  Session,
  SessionsService,
  SubagentActivation,
  SubagentResult,
  SubagentRunEndInfo,
  SubagentStartRequest,
  SubagentStartSpec,
  SubagentStartSpecNested,
  TokenMeterService,
  WorkspaceChangesService,
} from './host-types.js';
import { extractTextContent } from './host-types.js';
import type {
  CapabilityTag,
  ContextPressureSnapshot,
  EffortLevel,
  ExecutorResult,
  FailureKind,
  NodeExecutor,
  NodeReport,
  UsageDelta,
  WorkNode,
} from './types.js';
import { isRecord, numOf, textOf } from './types.js';
import { REPORT_SCHEMA, parseChildReport } from './evidence.js';
import { selectionOf } from './model.js';
import { mapLevel, resolveSupportedLevels } from './effort.js';
import type { HostCapabilities } from './capabilities.js';

/** 能力标签到 DSH 0.3.0-rc.1 常见工具名的映射（运行时与宿主真实工具列表取交集，绝不传未知工具名） */
const CAPABILITY_TOOLS: Readonly<Record<CapabilityTag, readonly string[]>> = {
  read: ['read', 'glob', 'grep', 'ls', 'find', 'document_read', 'read_file'],
  write: ['write', 'edit', 'apply_patch', 'str_replace_editor', 'write_file', 'edit_file'],
  shell: ['bash', 'bash_persistent', 'pwsh', 'pwsh_persistent', 'exec'],
  web: ['web_search', 'web_fetch', 'search_web'],
};

/** 永远放行给工作计划子代理的报到工具 */
const ALWAYS_ALLOWED_CHILD_TOOLS: readonly string[] = ['dsh_workplan_report'];

/** 增强黑名单兜底（仅当宿主未暴露 tools.getAll 时使用，已覆盖 DSH 0.3.0-rc.1 新增工具） */
export const CHILD_DENY_TOOLS: readonly string[] = [
  'dsh_workplan_plan',
  'dsh_workplan_run',
  'dsh_workplan_status',
  'dsh_workplan_control',
  'dsh_workplan_learn',
  'dsh_workplan_subtask',
  'send_message',
  'wait_agent',
  'list_agents',
  'list_subagent_models',
  'subagent',
  'subagent_fork',
  'subagent_control',
  'agent_team_create',
  'agent_team_assign',
  'agent_team_status',
  'agent_team_message',
  'workflow',
  'ralph',
  'create_goal',
  'update_goal',
  'get_goal',
  'schedule_create',
  'schedule_edit',
  'schedule_list',
  'schedule_view',
  'session_query',
  'session_control',
  'ask_user_question',
  'present',
  'plugin_manager',
  'cordis_inspect',
  'enter_worktree',
  'exit_worktree',
  'todo_write',
  'terminal_open',
  'terminal_close',
  'terminal_list',
  'terminal_read',
  'terminal_send',
  'terminal_signal',
  'user_terminal_list',
  'user_terminal_read',
  'job_kill',
  'job_list',
  'job_output',
];

/** 只读子代理额外剥离文件写入工具，从物理层杜绝误改 */
export const READONLY_DENY_TOOLS: readonly string[] = [
  'write',
  'edit',
  'apply_patch',
  'str_replace_editor',
];

const WEB_INTENT =
  /(?:联网|搜索|检索|网页|官网|最新|新闻|公告|行情|实时|财报|数据抓取|爬虫|抓取|下载|fetch|crawl|web|search|online|http|https|url|api)/i;
const SHELL_INTENT =
  /(?:运行|执行|测试|构建|编译|脚本|命令|终端|单测|验证|npm|pnpm|yarn|node|python|pytest|cargo|go\s+test|git|bash|shell|cli|build|test|lint)/i;

/** 从节点画像自动推导最小能力标签集合（合并显式申领标签，严格遵守 readOnly 物理隔离） */
export function inferCapabilities(node: Pick<WorkNode, 'taskKind' | 'readOnly' | 'title' | 'goal' | 'deliverable' | 'steps' | 'capabilities'>): CapabilityTag[] {
  const tags = new Set<CapabilityTag>(['read']);
  const text = `${node.title} ${node.goal} ${node.deliverable} ${(node.steps ?? []).join(' ')}`;
  if (!node.readOnly) tags.add('write');
  if (node.taskKind === 'code' || SHELL_INTENT.test(text)) {
    tags.add('shell');
  }
  if (WEB_INTENT.test(text)) {
    tags.add('web');
  }
  for (const tag of node.capabilities ?? []) {
    if (tag === 'write' && node.readOnly) continue;
    tags.add(tag);
  }
  return [...tags];
}

/** 计算给定宿主工具宇宙下，该子节点真正需要放行的最小白名单 */
export function computeChildAllowlist(
  node: Pick<WorkNode, 'taskKind' | 'readOnly' | 'title' | 'goal' | 'deliverable' | 'steps' | 'capabilities'>,
  availableToolNames: readonly string[],
): string[] {
  const caps = inferCapabilities(node);
  const desired = new Set<string>(ALWAYS_ALLOWED_CHILD_TOOLS);
  for (const cap of caps) {
    for (const toolName of CAPABILITY_TOOLS[cap] ?? []) {
      desired.add(toolName);
    }
  }
  const available = new Set(availableToolNames);
  const allow: string[] = [];
  for (const name of desired) {
    if (name === 'run_code') continue; // DSH 0.3.0-rc.1 禁止在 restrict 中点名 run_code
    if (available.has(name)) allow.push(name);
  }
  return allow.sort();
}

const restrictedAgents = new WeakSet<object>();

/**
 * 在子代理作用域上执行工具裁剪（优先 DSH 0.3.0-rc.1 最小白名单 allow，回退增强黑名单 deny）。
 * 只执行一次，绝不抛出异常阻断子代理启动。
 */
export function restrictChildTools(
  agent: Agent | undefined,
  nodeOrReadOnly:
    | boolean
    | Pick<WorkNode, 'taskKind' | 'readOnly' | 'title' | 'goal' | 'deliverable' | 'steps' | 'capabilities'>,
): boolean {
  if (!agent || typeof agent !== 'object') return false;
  if (restrictedAgents.has(agent)) return true;
  const tools = agent.ctx?.tools;
  if (!tools || typeof tools.restrict !== 'function') return false;

  const readOnly = typeof nodeOrReadOnly === 'boolean' ? nodeOrReadOnly : nodeOrReadOnly.readOnly;

  // 1) DSH 0.3.0-rc.1 原生白名单路径：同时自动隐藏未放行工具的 ToolGuidance 系统提示段
  if (typeof nodeOrReadOnly !== 'boolean' && typeof tools.getAll === 'function') {
    try {
      const inherited = tools
        .getAll(agent)
        .map((entry) => entry?.name)
        .filter((name): name is string => typeof name === 'string' && name.length > 0 && name !== 'run_code');
      const allow = computeChildAllowlist(nodeOrReadOnly, inherited);
      if (allow.length > 0 && allow.length < inherited.length) {
        tools.restrict({ allow });
        restrictedAgents.add(agent);
        return true;
      }
    } catch {
      // 若宿主在 allow 校验时因作用域差异抛错，无缝回退到黑名单裁剪
    }
  }

  // 2) 回退路径：增强黑名单（覆盖 DSH 0.3.0-rc.1 全量非必要工具）
  const deny = readOnly ? [...CHILD_DENY_TOOLS, ...READONLY_DENY_TOOLS] : [...CHILD_DENY_TOOLS];
  try {
    tools.restrict({ deny });
    restrictedAgents.add(agent);
    return true;
  } catch {
    let applied = false;
    for (const toolName of deny) {
      try {
        tools.restrict({ deny: [toolName] });
        applied = true;
      } catch {
        // 忽略宿主不存在的工具名
      }
    }
    if (applied) restrictedAgents.add(agent);
    return applied;
  }
}

/** 故障分类：把 429 限流 / 网络拥堵、402/401/403/MISSING_CREDENTIAL/INACTIVE_EFFECT 不可恢复故障 与 质量问题 彻底分开 */
export function classifyFailure(message: string | undefined): FailureKind {
  const text = String(message ?? '');
  if (/429|rate[_\s-]?limit|too many requests|shared_pool|temporarily rate-limited|quota exceeded/i.test(text)) {
    return 'rate_limit';
  }
  if (
    /(?:^|[\s:=\[(])(?:401|402|403)(?:\b)|insufficient[_\s-]?balance|\bquota\b|billing|invalid[_\s-]?api[_\s-]?key|unauthorized|forbidden|authentication[_\s-]?failed|MISSING_CREDENTIAL|no credential|apiKeyEnv|INACTIVE_EFFECT|cannot create effect on inactive context/i.test(
      text,
    )
  ) {
    return 'fatal';
  }
  if (/502|503|504|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|fetch failed|network|socket hang up|overloaded/i.test(text)) {
    return 'transient';
  }
  return 'quality_gap';
}

/**
 * 将异步 Promise 与 AbortSignal 安全竞态绑定，彻底杜绝提前构造 rejected Promise 导致的 UnhandledPromiseRejection。
 */
function raceWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  getAbortError: () => Error,
): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => {});
    return Promise.reject(getAbortError());
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      void promise.catch(() => {});
      reject(getAbortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function extractEventUsage(ev: { type?: unknown; data?: unknown }): Record<string, unknown> | null {
  if (!isRecord(ev.data)) return null;
  if (isRecord(ev.data.usage)) return ev.data.usage;
  if (isRecord(ev.data.message) && isRecord(ev.data.message.usage)) return ev.data.message.usage;
  if (Array.isArray(ev.data.stream)) {
    for (let i = ev.data.stream.length - 1; i >= 0; i -= 1) {
      const entry = ev.data.stream[i];
      if (!isRecord(entry) || !isRecord(entry.chunk)) continue;
      if (entry.chunk.type === 'usage' && isRecord(entry.chunk.usage)) {
        return entry.chunk.usage;
      }
    }
  }
  return null;
}

/** 从子会话实例读取真实服务商上报的 token 用量与步数（兼容 DSH data.stream / message.usage / data.usage） */
export function readSessionTokenUsage(
  session: LiveSessionLike | Session | undefined,
): Partial<UsageDelta> | null {
  if (!session || typeof session.snapshotEvents !== 'function') return null;

  let events;
  try {
    events = session.snapshotEvents();
  } catch {
    return null;
  }
  if (!Array.isArray(events) || events.length === 0) return null;

  const stepUsages = new Map<string, Record<string, unknown>>();
  for (const ev of events) {
    if (!ev || !isRecord(ev.data)) continue;
    if (ev.type !== 'assistant/message' && ev.type !== 'assistant/attempt') continue;
    const turn = typeof ev.data.turn === 'number' ? ev.data.turn : 0;
    const step = typeof ev.data.step === 'number' ? ev.data.step : ev.seq;
    const key = `${turn}:${step}`;
    if (ev.type === 'assistant/attempt' && stepUsages.has(key)) continue;
    const usage = extractEventUsage(ev);
    if (usage) stepUsages.set(key, usage);
  }
  if (stepUsages.size === 0) return null;

  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  for (const usage of stepUsages.values()) {
    inputTokens += numOf(usage.inputTokens, 0);
    outputTokens += numOf(usage.outputTokens, 0);
    cacheReadTokens += numOf(usage.cacheReadTokens, 0);
    cacheWriteTokens += numOf(usage.cacheWriteTokens, 0);
  }
  if (inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens === 0) return null;
  return {
    requests: stepUsages.size,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    estimatedTokens: 0,
  };
}

/** 从 DSH 0.3.0-rc.1 tokenMeter 读取子会话的上下文占用率（pressureTokens / contextWindow） */
export function readChildPressure(
  ctx: DshContext,
  session: LiveSessionLike | Session | undefined,
): ContextPressureSnapshot | undefined {
  if (!session) return undefined;
  const meter = (ctx.get('tokenMeter') ?? ctx.tokenMeter) as TokenMeterService | undefined;
  if (!meter || typeof meter.contextPressure !== 'function') return undefined;
  try {
    const raw = meter.contextPressure(session as Session);
    const pressureTokens = typeof raw?.pressureTokens === 'number' && Number.isFinite(raw.pressureTokens)
      ? Math.max(0, Math.floor(raw.pressureTokens))
      : 0;
    const contextWindow = typeof raw?.contextWindow === 'number' && Number.isFinite(raw.contextWindow) && raw.contextWindow > 0
      ? Math.floor(raw.contextWindow)
      : 0;
    if (contextWindow <= 0 || pressureTokens <= 0) return undefined;
    return {
      pressureTokens,
      contextWindow,
      ratio: Math.min(1.5, pressureTokens / contextWindow),
    };
  } catch {
    return undefined;
  }
}

/** 从 DSH 底层子会话事件流读取真实服务商上报的 token 用量与步数 */
export function readChildTokenUsage(
  ctx: DshContext,
  childId: string,
  fallbackSession?: LiveSessionLike | Session,
): Partial<UsageDelta> | null {
  const sessions = ctx.get('sessions') as SessionsService | undefined;
  let session: LiveSessionLike | Session | undefined;
  if (sessions && typeof sessions.get === 'function') {
    try {
      session = sessions.get(childId);
    } catch {
      session = undefined;
    }
  }
  const primary = readSessionTokenUsage(session);
  if (primary) return primary;
  return fallbackSession ? readSessionTokenUsage(fallbackSession) : null;
}

/**
 * 11.5.0 从 DSH 子会话事件流提取最近一次 turn/end 报错详情（429 / RATE_LIMIT / HTTP 状态等）。
 * DSH subagent/end 仅携带 stopReason 而省略 error 载荷，continueChild 热续跑需借此还原真因，
 * 防止背靠背 429 误判为 quality_gap。
 */
export function readChildLastTurnError(
  ctx: DshContext,
  childId: string,
  fallbackSession?: LiveSessionLike | Session,
): string | undefined {
  const sessions = ctx.get('sessions') as SessionsService | undefined;
  const agents = ctx.get('agents') as AgentsService | undefined;
  let session: LiveSessionLike | Session | undefined;
  if (sessions && typeof sessions.get === 'function') {
    try {
      session = sessions.get(childId);
    } catch {
      session = undefined;
    }
  }
  if (!session && agents && typeof agents.get === 'function') {
    try {
      session = agents.get(childId)?.session;
    } catch {
      session = undefined;
    }
  }
  session ??= fallbackSession;
  if (!session || typeof session.snapshotEvents !== 'function') return undefined;

  let events;
  try {
    events = session.snapshotEvents();
  } catch {
    return undefined;
  }
  if (!Array.isArray(events) || events.length === 0) return undefined;

  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (!ev || ev.type !== 'turn/end' || !isRecord(ev.data)) continue;
    const reason = isRecord(ev.data.reason) ? ev.data.reason : null;
    if (!reason || reason.kind !== 'error') return undefined;
    const rawErr = reason.error;
    if (typeof rawErr === 'string') {
      const clean = rawErr.trim();
      return clean ? clean.slice(0, 260) : undefined;
    }
    if (!isRecord(rawErr)) return undefined;
    const parts: string[] = [];
    if (typeof rawErr.code === 'string' && rawErr.code.trim()) parts.push(`code: ${rawErr.code.trim()}`);
    if (typeof rawErr.status === 'number' && Number.isFinite(rawErr.status)) parts.push(`HTTP status: ${rawErr.status}`);
    if (typeof rawErr.message === 'string' && rawErr.message.trim()) parts.push(rawErr.message.trim().slice(0, 260));
    return parts.length > 0 ? parts.join('; ') : undefined;
  }
  return undefined;
}

export interface ChildRegistrationHandle {
  preparePending: (label: string, node: WorkNode) => void;
  bindChild: (childId: string, node: WorkNode) => void;
  takeAcceptedReport: (childId: string, nonce: string) => NodeReport | null;
  takeChildUsage?: (childId: string, nonce: string) => Partial<UsageDelta> | null;
  takeChildPressure?: (childId: string, nonce: string) => ContextPressureSnapshot | undefined;
  takeCapabilityRequest?: (childId: string, nonce: string) => CapabilityTag[] | undefined;
  subscribeChildEnd?: (childId: string, listener: (info: SubagentRunEndInfo) => void) => () => void;
  releaseChild: (childId: string, label?: string) => void;
}

export interface SubagentExecutor10Options {
  ctx: DshContext;
  parent: Agent;
  cwd: string;
  capabilities: HostCapabilities;
  timeoutMs?: number;
  childRegistry?: ChildRegistrationHandle;
}

const DEFAULT_TIMEOUT = 600_000;
const MIN_TIMEOUT = 1_000;
const MAX_LABEL = 120;
const CHARS_PER_TOKEN = 2;

function blockedReport(summary: string): NodeReport {
  return {
    status: 'blocked',
    summary,
    checks: [],
    artifacts: [],
    commands: [],
    openQuestions: [],
    question: null,
    options: [],
  };
}

function roughTokens(text: string): number {
  return Math.max(0, Math.ceil(String(text ?? '').length / CHARS_PER_TOKEN));
}

function isActivation(value: unknown): value is SubagentActivation {
  if (!value || typeof value !== 'object') return false;
  const result = (value as { result?: unknown }).result;
  return !!result && typeof (result as { then?: unknown }).then === 'function';
}

function stopProblem(result: SubagentResult): string {
  if (result.stopReason === 'completed') return '';
  const diagnostic = result.diagnostic ? `：${result.diagnostic.slice(0, 200)}` : '';
  return `子代理没有正常完成（${result.stopReason}）${diagnostic}`;
}

function reportText(result: SubagentResult): string {
  if (isRecord(result.structured)) {
    try {
      return JSON.stringify(result.structured);
    } catch {
      // ignore
    }
  }
  return extractTextContent(result.output);
}

function auditChildWrites(ctx: DshContext, childId: string): string[] | undefined {
  const sessions = ctx.get('sessions') as SessionsService | undefined;
  const changes = ctx.get('workspaceChanges') as WorkspaceChangesService | undefined;
  if (!sessions || !changes) return undefined;
  if (typeof sessions.get !== 'function' || typeof changes.summary !== 'function') return undefined;
  const session = sessions.get(childId);
  if (!session || typeof session.snapshotEvents !== 'function') return undefined;
  const found = new Set<string>();
  try {
    for (const event of session.snapshotEvents()) {
      if (!event || event.type !== 'workspace/changes' || typeof event.seq !== 'number') continue;
      const summary = changes.summary(childId, event.seq);
      for (const file of summary?.files ?? []) {
        const path = textOf(file.path) || textOf(file.display);
        if (path) found.add(path);
      }
    }
  } catch {
    return undefined;
  }
  return [...found];
}

function schemaForHost(): JsonSchema {
  return REPORT_SCHEMA as unknown as JsonSchema;
}

interface RequestVariant {
  outputSchema: boolean;
  agentOptions: boolean;
  depthLimit: boolean;
  topLevelEffort?: boolean;
}

function toNestedSpec(flat: SubagentStartRequest): SubagentStartSpecNested {
  return {
    provider: flat.provider ?? 'spawn',
    label: flat.label,
    delivery: flat.delivery,
    signal: flat.signal,
    request: {
      prompt: flat.prompt,
      parent: flat.parent,
      ...(flat.cwd !== undefined ? { cwd: flat.cwd } : {}),
      ...(flat.agentOptions !== undefined ? { agentOptions: flat.agentOptions } : {}),
      ...(flat.outputSchema !== undefined ? { outputSchema: flat.outputSchema } : {}),
      ...(flat.maxDepth !== undefined ? { maxDepth: flat.maxDepth } : {}),
    },
  };
}

export function createSubagentExecutor10(options: SubagentExecutor10Options): NodeExecutor {
  const timeoutMs = Math.max(MIN_TIMEOUT, Math.floor(options.timeoutMs ?? DEFAULT_TIMEOUT));

  const finalizeOutcome = (
    node: WorkNode,
    childId: string,
    briefOrPrompt: string,
    result: SubagentResult | null,
    runError: unknown,
    timedOut: boolean,
    signal: AbortSignal | undefined,
    realUsage: Partial<UsageDelta> | null,
    acceptedReport: NodeReport | null,
    pressure: ContextPressureSnapshot | undefined,
    writes: string[] | undefined,
    capabilityRequest: CapabilityTag[] | undefined,
  ): ExecutorResult => {
    const canContinue =
      Boolean(childId) &&
      options.capabilities.sendMessage &&
      !timedOut &&
      !signal?.aborted &&
      result?.stopReason !== 'aborted';

    const fallbackEstimate = (text: string): Partial<UsageDelta> =>
      realUsage ?? {
        requests: 1,
        inputTokens: 0,
        outputTokens: 0,
        estimatedTokens: roughTokens(briefOrPrompt) + roughTokens(text),
      };

    if (!result) {
      const rawErr = runError instanceof Error ? runError.message : String(runError ?? '未知');
      const why = timedOut ? '子任务超时，已中断' : signal?.aborted ? '子任务被取消' : `子任务失败：${rawErr}`;
      return {
        report: blockedReport(why),
        usage: realUsage ?? {},
        error: why,
        failureKind: signal?.aborted ? 'fatal' : classifyFailure(rawErr),
        ...(childId ? { childId } : {}),
        ...(writes ? { writes } : {}),
        ...(pressure ? { pressure } : {}),
        ...(capabilityRequest ? { capabilityRequest } : {}),
        canContinue: false,
      };
    }

    const text = reportText(result);
    const usage = fallbackEstimate(text);

    // 优先采信通过 dsh_workplan_report 主动报到并当场机器核验通过的成果
    if (acceptedReport) {
      return {
        report: acceptedReport,
        usage,
        childId,
        stopReason: result.stopReason,
        ...(writes ? { writes } : {}),
        ...(pressure ? { pressure } : {}),
        canContinue: false,
      };
    }

    if (capabilityRequest && capabilityRequest.length > 0) {
      return {
        report: blockedReport(`子任务申领额外能力：${capabilityRequest.join(', ')}`),
        usage,
        error: `子任务申领额外能力：${capabilityRequest.join(', ')}`,
        failureKind: 'quality_gap',
        stopReason: result.stopReason,
        childId,
        ...(writes ? { writes } : {}),
        ...(pressure ? { pressure } : {}),
        capabilityRequest,
        canContinue: false, // 补发新白名单需重新创建作用域生效
      };
    }

    const problem = stopProblem(result);
    if (problem && result.stopReason !== 'max-tokens') {
      const kind = classifyFailure(`${problem}\n${text.slice(0, 400)}`);
      return {
        report: blockedReport(problem),
        usage,
        error: problem,
        failureKind: kind,
        stopReason: result.stopReason,
        childId,
        ...(writes ? { writes } : {}),
        ...(pressure ? { pressure } : {}),
        canContinue: kind === 'fatal' ? false : canContinue,
      };
    }

    const parsed = parseChildReport(text, node.nonce);
    if (!parsed.ok || !parsed.report) {
      const reason =
        result.stopReason === 'max-tokens'
          ? `输出被 max-tokens 截断，交卷不完整：${parsed.error ?? '未知'}`
          : `交卷解析失败：${parsed.error ?? '未知'}`;
      return {
        report: blockedReport(reason),
        usage,
        error: reason,
        failureKind: 'quality_gap',
        stopReason: result.stopReason,
        childId,
        ...(writes ? { writes } : {}),
        ...(pressure ? { pressure } : {}),
        canContinue: result.stopReason !== 'max-tokens' && canContinue,
      };
    }
    return {
      report: parsed.report,
      usage,
      stopReason: result.stopReason,
      childId,
      ...(writes ? { writes } : {}),
      ...(pressure ? { pressure } : {}),
      canContinue,
    };
  };

  // 11.3.0 单调增量水位记账：记录每个子会话已入账的累计水位，continueChild 热续跑只计真实新增增量，根治双重计费
  const billedWatermarkByChild = new Map<string, UsageDelta>();
  const toFullUsage = (u: Partial<UsageDelta>): UsageDelta => ({
    requests: numOf(u.requests, 0),
    inputTokens: numOf(u.inputTokens, 0),
    outputTokens: numOf(u.outputTokens, 0),
    cacheReadTokens: numOf(u.cacheReadTokens, 0),
    cacheWriteTokens: numOf(u.cacheWriteTokens, 0),
    estimatedTokens: numOf(u.estimatedTokens, 0),
  });
  const recordWatermark = (childId: string, usage: Partial<UsageDelta> | null): void => {
    if (!childId || !usage) return;
    billedWatermarkByChild.set(childId, toFullUsage(usage));
  };
  const computeIncrementalUsage = (
    childId: string,
    cumulative: Partial<UsageDelta> | null,
  ): Partial<UsageDelta> | null => {
    if (!cumulative) return null;
    const current = toFullUsage(cumulative);
    const prev = childId ? billedWatermarkByChild.get(childId) : undefined;
    if (!prev) {
      if (childId) billedWatermarkByChild.set(childId, current);
      return current;
    }
    const delta: UsageDelta = {
      requests: Math.max(0, current.requests - prev.requests),
      inputTokens: Math.max(0, current.inputTokens - prev.inputTokens),
      outputTokens: Math.max(0, current.outputTokens - prev.outputTokens),
      cacheReadTokens: Math.max(0, current.cacheReadTokens - prev.cacheReadTokens),
      cacheWriteTokens: Math.max(0, current.cacheWriteTokens - prev.cacheWriteTokens),
      estimatedTokens: Math.max(0, current.estimatedTokens - prev.estimatedTokens),
    };
    billedWatermarkByChild.set(childId, {
      requests: Math.max(prev.requests, current.requests),
      inputTokens: Math.max(prev.inputTokens, current.inputTokens),
      outputTokens: Math.max(prev.outputTokens, current.outputTokens),
      cacheReadTokens: Math.max(prev.cacheReadTokens, current.cacheReadTokens),
      cacheWriteTokens: Math.max(prev.cacheWriteTokens, current.cacheWriteTokens),
      estimatedTokens: Math.max(prev.estimatedTokens, current.estimatedTokens),
    });
    return delta;
  };

  return {
    async run(node: WorkNode, brief: string, signal?: AbortSignal): Promise<ExecutorResult> {
      const service = options.ctx.get('subagents');
      if (!service || typeof service.startActivation !== 'function') {
        return {
          report: blockedReport('宿主没有 subagents 服务'),
          usage: {},
          error: '宿主没有 subagents 服务',
          failureKind: 'fatal',
        };
      }
      if (signal?.aborted) {
        return { report: blockedReport('派活前已取消'), usage: {}, error: '已取消', failureKind: 'fatal', canContinue: false };
      }

      const controller = new AbortController();
      const relayAbort = (): void => controller.abort(signal?.reason ?? new Error('CANCELLED'));
      if (signal) {
        if (signal.aborted) relayAbort();
        else signal.addEventListener('abort', relayAbort, { once: true });
      }
      let timedOut = false;
      const deadline = setTimeout(() => {
        timedOut = true;
        controller.abort(new Error('SUBTASK_TIMEOUT'));
      }, timeoutMs);

      const selection = selectionOf(options.parent);
      let effort: string | undefined;
      if (selection) {
        const supported = await resolveSupportedLevels(selection, options.ctx.llm);
        if (supported.length > 0) effort = mapLevel(node.effort, supported);
      }

      const label = `workplan:${node.id} ${node.title}`.slice(0, MAX_LABEL);
      options.childRegistry?.preparePending(label, node);

      const variants: RequestVariant[] = [
        {
          outputSchema: options.capabilities.outputSchema,
          agentOptions: true,
          depthLimit: options.capabilities.depthLimit,
        },
      ];
      if (options.capabilities.outputSchema || options.capabilities.depthLimit) {
        variants.push({ outputSchema: false, agentOptions: true, depthLimit: false });
      }
      if (effort) variants.push({ outputSchema: false, agentOptions: false, depthLimit: false, topLevelEffort: true });
      variants.push({ outputSchema: false, agentOptions: false, depthLimit: false });

      const buildFlatRequest = (variant: RequestVariant): SubagentStartRequest => ({
        provider: 'spawn',
        label,
        delivery: 'caller',
        prompt: [{ type: 'text', text: brief }],
        parent: options.parent,
        cwd: options.cwd,
        signal: controller.signal,
        ...(variant.depthLimit ? { maxDepth: 0 } : {}),
        ...(variant.agentOptions && options.capabilities.agentOptions && effort
          ? { agentOptions: { reasoningEffort: effort } }
          : {}),
        ...(variant.topLevelEffort && effort ? { reasoningEffort: effort } : {}),
        ...(variant.outputSchema && options.capabilities.outputSchema ? { outputSchema: schemaForHost() } : {}),
      });

      let activation: SubagentActivation | null = null;
      let startError: unknown = null;
      for (const variant of variants) {
        const flat = buildFlatRequest(variant);
        const candidates: SubagentStartSpec[] = [flat];
        for (let i = 0; i < candidates.length; i += 1) {
          const spec = candidates[i]!;
          try {
            const started = await service.startActivation(spec);
            if (isActivation(started)) {
              activation = started;
              break;
            }
            startError = new Error('宿主返回的子代理句柄不合法');
          } catch (error) {
            startError = error;
            const msg = error instanceof Error ? error.message : String(error);
            if (i === 0 && !controller.signal.aborted && /request.*required|missing.*request/i.test(msg)) {
              candidates.push(toNestedSpec(flat));
            }
          }
        }
        if (activation) break;
      }

      if (!activation) {
        options.childRegistry?.releaseChild('', label);
        clearTimeout(deadline);
        signal?.removeEventListener('abort', relayAbort);
        const message = startError instanceof Error ? startError.message : String(startError ?? '未知');
        const failureKind = classifyFailure(message);
        return {
          report: blockedReport(`派活失败：${message}`),
          usage: {},
          error: `派活失败：${message}`,
          failureKind,
        };
      }

      options.childRegistry?.bindChild(activation.childId, node);
      // 兜底工具裁剪：优先使用 DSH 0.3.0-rc.1 最小白名单 allow
      const liveChild = options.ctx.get('agents')?.get(activation.childId);
      restrictChildTools(liveChild, node);

      let result: SubagentResult | null = null;
      let runError: unknown = null;
      let writes: string[] | undefined;
      let realUsage: Partial<UsageDelta> | null = null;
      let pressure: ContextPressureSnapshot | undefined;
      let acceptedReport: NodeReport | null = null;
      let capabilityRequest: CapabilityTag[] | undefined;

      try {
        result = await raceWithSignal(
          Promise.resolve(activation.result),
          controller.signal,
          () => new Error(timedOut ? '子任务超时' : '子任务取消'),
        );
      } catch (error) {
        runError = error;
      } finally {
        if (activation.childId) {
          const liveSession = options.ctx.get('sessions')?.get(activation.childId);
          if (result && result.stopReason === 'error' && !result.diagnostic) {
            const diag = readChildLastTurnError(options.ctx, activation.childId, liveSession);
            if (diag) result = { ...result, diagnostic: diag };
          }
          if (node.readOnly) writes = auditChildWrites(options.ctx, activation.childId);
          realUsage =
            readChildTokenUsage(options.ctx, activation.childId) ??
            options.childRegistry?.takeChildUsage?.(activation.childId, node.nonce) ??
            null;
          recordWatermark(activation.childId, realUsage);
          pressure =
            readChildPressure(options.ctx, liveSession) ??
            options.childRegistry?.takeChildPressure?.(activation.childId, node.nonce);
          acceptedReport = options.childRegistry?.takeAcceptedReport(activation.childId, node.nonce) ?? null;
          capabilityRequest = options.childRegistry?.takeCapabilityRequest?.(activation.childId, node.nonce);
          options.childRegistry?.releaseChild(activation.childId, label);
        }
        clearTimeout(deadline);
        signal?.removeEventListener('abort', relayAbort);
        try {
          await activation.dispose();
        } catch {
          // ignore
        }
      }

      return finalizeOutcome(
        node,
        activation.childId,
        brief,
        result,
        runError,
        timedOut,
        signal,
        realUsage,
        acceptedReport,
        pressure,
        writes,
        capabilityRequest,
      );
    },

    /**
     * DSH 0.3.0-rc.1 原生热续跑：
     * 1) 若需要升档，调用 subagents.selectModel 原地升级推理档位；
     * 2) 监听 subagent/end 事件后调用 subagents.sendMessage 唤醒持久化子会话，完整保留已读文件与 KV Cache。
     */
    async continueChild(
      childId: string,
      node: WorkNode,
      repairPrompt: string,
      nextEffort?: EffortLevel,
      signal?: AbortSignal,
    ): Promise<ExecutorResult> {
      const service = options.ctx.get('subagents');
      if (!service || typeof service.sendMessage !== 'function') {
        return {
          report: blockedReport('宿主不支持热续跑 sendMessage'),
          usage: {},
          error: '宿主不支持热续跑 sendMessage',
          failureKind: 'quality_gap',
          canContinue: false,
        };
      }
      if (signal?.aborted) {
        return { report: blockedReport('热续跑前已取消'), usage: {}, error: '已取消', failureKind: 'fatal', canContinue: false };
      }

      const controller = new AbortController();
      const relayAbort = (): void => controller.abort(signal?.reason ?? new Error('CANCELLED'));
      if (signal) {
        if (signal.aborted) relayAbort();
        else signal.addEventListener('abort', relayAbort, { once: true });
      }
      let timedOut = false;
      const deadline = setTimeout(() => {
        timedOut = true;
        controller.abort(new Error('SUBTASK_TIMEOUT'));
      }, timeoutMs);

      // 1) 原地升级推理档位（DSH 0.3.0-rc.1 selectModel）
      const selection = selectionOf(options.parent);
      if (nextEffort && selection && typeof service.selectModel === 'function') {
        try {
          const supported = await resolveSupportedLevels(selection, options.ctx.llm);
          const mapped = supported.length > 0 ? mapLevel(nextEffort, supported) : nextEffort;
          await service.selectModel(
            childId,
            { provider: selection.provider, model: selection.model, reasoningEffort: mapped },
            { kind: 'ancestor', agent: options.parent },
            controller.signal,
          );
        } catch {
          // 原地升档失败不阻断热续跑，沿用原档位继续
        }
      }

      // 2) 重新绑定活跃子节点，确保本轮 dsh_workplan_report 与工具裁剪生效
      options.childRegistry?.bindChild(childId, node);

      let resolveEnd!: (value: SubagentResult) => void;
      const endPromise = new Promise<SubagentResult>((resolve) => {
        resolveEnd = resolve;
      });
      let disposeEndListener: (() => void) | undefined;
      const onEnd = (info: SubagentRunEndInfo): void => {
        if (info?.id !== childId) return;
        disposeEndListener?.();
        disposeEndListener = undefined;
        const diagnostic =
          info.stopReason === 'error' ? readChildLastTurnError(options.ctx, childId) : undefined;
        resolveEnd({
          output: info.lastAssistantMessage ?? [],
          stopReason: info.stopReason,
          ...(diagnostic ? { diagnostic } : {}),
        });
      };

      // 优先复用常驻 JS 转发器（零动态 Cordis Effect）；孤立单测回退 ctx.on 且捕获 INACTIVE_EFFECT 等异常
      try {
        if (options.childRegistry?.subscribeChildEnd) {
          disposeEndListener = options.childRegistry.subscribeChildEnd(childId, onEnd);
        } else {
          disposeEndListener = options.ctx.on('subagent/end', onEnd);
        }
      } catch (subError) {
        options.childRegistry?.releaseChild(childId);
        clearTimeout(deadline);
        signal?.removeEventListener('abort', relayAbort);
        const msg = subError instanceof Error ? subError.message : String(subError ?? '监听子任务结束事件失败');
        return {
          report: blockedReport(`热续跑监听失败：${msg}`),
          usage: {},
          error: `热续跑监听失败：${msg}`,
          failureKind: 'fatal',
          childId,
          canContinue: false,
        };
      }

      let result: SubagentResult | null = null;
      let runError: unknown = null;
      let writes: string[] | undefined;
      let realUsage: Partial<UsageDelta> | null = null;
      let pressure: ContextPressureSnapshot | undefined;
      let acceptedReport: NodeReport | null = null;
      let capabilityRequest: CapabilityTag[] | undefined;

      try {
        await raceWithSignal(
          Promise.resolve(
            service.sendMessage(
              options.parent,
              childId,
              [{ type: 'text', text: repairPrompt }],
              { signal: controller.signal },
            ),
          ),
          controller.signal,
          () => new Error(timedOut ? '子任务热续跑超时' : '子任务热续跑取消'),
        );
        const liveChild = options.ctx.get('agents')?.get(childId);
        restrictChildTools(liveChild, node);
        result = await raceWithSignal(
          endPromise,
          controller.signal,
          () => new Error(timedOut ? '子任务热续跑超时' : '子任务热续跑取消'),
        );
      } catch (error) {
        runError = error;
      } finally {
        disposeEndListener?.();
        const liveSession = options.ctx.get('sessions')?.get(childId);
        if (result && result.stopReason === 'error' && !result.diagnostic) {
          const diag = readChildLastTurnError(options.ctx, childId, liveSession);
          if (diag) result = { ...result, diagnostic: diag };
        }
        if (node.readOnly) writes = auditChildWrites(options.ctx, childId);
        const cumulativeUsage =
          readChildTokenUsage(options.ctx, childId) ??
          options.childRegistry?.takeChildUsage?.(childId, node.nonce) ??
          null;
        realUsage = computeIncrementalUsage(childId, cumulativeUsage);
        pressure =
          readChildPressure(options.ctx, liveSession) ??
          options.childRegistry?.takeChildPressure?.(childId, node.nonce);
        acceptedReport = options.childRegistry?.takeAcceptedReport(childId, node.nonce) ?? null;
        capabilityRequest = options.childRegistry?.takeCapabilityRequest?.(childId, node.nonce);
        options.childRegistry?.releaseChild(childId);
        clearTimeout(deadline);
        signal?.removeEventListener('abort', relayAbort);
      }

      return finalizeOutcome(
        node,
        childId,
        repairPrompt,
        result,
        runError,
        timedOut,
        signal,
        realUsage,
        acceptedReport,
        pressure,
        writes,
        capabilityRequest,
      );
    },
  };
}
