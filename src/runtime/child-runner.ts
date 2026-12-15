import { randomUUID } from 'node:crypto';
import type { AssignedModelRef, Capability, FactorItem, UnitReport, UnitSpec } from '../core/types.js';
import type { PlanId, UnitId } from '../core/ids.js';
import { computeOutputsFingerprint, runDeterministicChecks } from '../verify/checks.js';
import {
  resolveOptionalService,
  type ContentBlock,
  type DshAgentLike,
  type DshContext,
  type DshSessionLike,
  type LlmModelUsage,
  type SubagentActivationReceipt,
  type SubagentManagerLike,
  type TokenMeterServiceLike,
} from './host-types.js';

export interface ChildTurnEnd {
  readonly stopReason: string;
  readonly diagnostic?: string;
  readonly lastAssistantMessage?: readonly ContentBlock[];
}

export type ChildRunOutcome =
  | { readonly kind: 'reported'; readonly report: UnitReport }
  | {
      readonly kind: 'settled_without_report';
      readonly stopReason: string;
      readonly diagnostic?: string;
      readonly fallbackReport: UnitReport;
    };

export interface UsageAccumulator {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export function sanitizeUnitReport(report: UnitReport): UnitReport {
  return {
    summary: report.summary,
    files: [...report.files],
    facts: [...report.facts],
    gaps: [...report.gaps],
    coveredFactorIds: [...report.coveredFactorIds],
    ...(report.commandsRan ? { commandsRan: [...report.commandsRan] } : {}),
    ...(Array.isArray(report.claims) ? { claims: report.claims } : {}),
    ...(Array.isArray(report.evidence) ? { evidence: report.evidence } : {}),
  };
}

export interface ActiveChildBinding {
  readonly childId: string;
  readonly planId: PlanId;
  readonly unitId: UnitId;
  readonly unitSpec: UnitSpec;
  cwd?: string;
  planFactors?: readonly FactorItem[];
  model: AssignedModelRef;
  wireEffort?: string;
  agent?: DshAgentLike;
  restrictDisposer?: () => void;
  suppressDisposer?: () => void;
  concludeDisposer?: () => void;
  postPassSpinDisposer?: () => void;
  usageListenerDisposer?: () => void;
  inTurnRejectCount: number;
  verifiedPassFingerprint?: string;
  postPassZeroGainScore: number;
  seenPostPassInspections: Set<string>;
  countedAssistantSeqs: Set<number>;
  cumulativeUsage: UsageAccumulator;
  reportedUsage: UsageAccumulator;
  latestReport?: UnitReport;
  reportWaiter?: { resolve: (r: UnitReport) => void; reject: (err: unknown) => void };
  turnEndWaiter?: { resolve: (end: ChildTurnEnd) => void };
  lastMeasuredUsage?: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    requestsRecorded: number;
  };
}

const CAPABILITY_TOOL_CANDIDATES: Record<Capability, readonly string[]> = {
  read: ['read', 'read_file', 'view_file', 'grep', 'glob', 'ls', 'find_by_name', 'list_dir'],
  write: ['write', 'write_file', 'edit', 'edit_file', 'apply_patch', 'create_file'],
  shell: ['bash', 'shell', 'exec', 'run_command'],
  web: ['web_search', 'web_fetch', 'search_web', 'read_url'],
};

const CHILD_DENY_ROOT_TOOLS: readonly string[] = [
  'run_code',
  'dsh_workplan_plan',
  'dsh_workplan_run',
  'dsh_workplan_status',
  'dsh_workplan_control',
  'todo_write',
  'send_message',
  'list_agents',
  'wait_agent',
  'subagent',
  'subagent_fork',
  'workflow',
  'ask_user_question',
  'create_goal',
  'update_goal',
  'get_goal',
  'enter_worktree',
  'exit_worktree',
  'plugin_manager',
  'cordis_inspect',
  'present',
  'skill',
  'list_subagent_models',
  'read_image',
];

const CHILD_DENY_PREFIXES: readonly string[] = [
  'schedule_',
  'terminal_',
  'user_terminal_',
  'job_',
  'modlens_',
];

function isDeniedForChild(toolName: string): boolean {
  if (CHILD_DENY_ROOT_TOOLS.includes(toolName)) return true;
  return CHILD_DENY_PREFIXES.some((prefix) => toolName.startsWith(prefix));
}

/**
 * 精准匹配 DSH 0.3.0-rc.1 真实工具名：只放行该步骤声明能力必需的工具，
 * 彻底杜绝 todo_write / schedule_edit / terminal_read / read_image 等无关工具泄漏，
 * 既省大量工具说明书 Token，又防止子代理首步空转写待办。
 */
export function allowedToolsForCapabilities(
  capabilities: readonly Capability[],
  inheritedTools?: readonly string[],
): string[] {
  const candidates = new Set<string>(['dsh_workplan_report']);
  for (const cap of capabilities) {
    for (const candidate of CAPABILITY_TOOL_CANDIDATES[cap]) {
      candidates.add(candidate);
    }
  }
  if (!inheritedTools || inheritedTools.length === 0) {
    return [...candidates];
  }

  const allowed: string[] = [];
  const seen = new Set<string>();
  for (const toolName of inheritedTools) {
    if (!toolName || seen.has(toolName) || isDeniedForChild(toolName)) continue;
    if (candidates.has(toolName)) {
      seen.add(toolName);
      allowed.push(toolName);
    }
  }
  return allowed;
}

function posUsageInt(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
}

/**
 * DSH 0.3.0-rc.1 子代理生命周期管理器（支持休眠唤醒不丢工牌、三路防死锁收尾、真实事件级记账与动态加力/切换模型）：
 * 1. 不传 `outputSchema`（彻底消除与 `dsh_workplan_report` 的双协议碰撞）；
 * 2. 在 `onAgentCreated` 中按 `childId` 安装/重装精简工具白名单、静默上下文与 `assistant/message` 实时用量监听；
 * 3. `onAgentDisposed`（DSH 空闲休眠）只回收内存句柄、绝不撕工牌；只有整个步骤彻底收尾后 `disposeBinding` 才注销绑定；
 * 4. `runUnit` / `continueUnit` 同时监听主动交卷、DSH 回合结束信号（含 429/断线诊断）与用户取消信号，绝不死锁。
 */
export class ChildRunner {
  private readonly bindings = new Map<string, ActiveChildBinding>();

  reserveBinding(params: {
    planId: PlanId;
    unitSpec: UnitSpec;
    model: AssignedModelRef;
    wireEffort?: string;
    childId?: string;
    cwd?: string;
    planFactors?: readonly FactorItem[];
  }): ActiveChildBinding {
    const childId = params.childId ?? `wp12-child-${randomUUID()}`;
    const binding: ActiveChildBinding = {
      childId,
      planId: params.planId,
      unitId: params.unitSpec.id,
      unitSpec: params.unitSpec,
      ...(params.cwd !== undefined ? { cwd: params.cwd } : {}),
      ...(params.planFactors !== undefined ? { planFactors: params.planFactors } : {}),
      model: params.model,
      ...(params.wireEffort !== undefined ? { wireEffort: params.wireEffort } : {}),
      inTurnRejectCount: 0,
      postPassZeroGainScore: 0,
      seenPostPassInspections: new Set<string>(),
      countedAssistantSeqs: new Set<number>(),
      cumulativeUsage: {
        requests: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
      reportedUsage: {
        requests: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
    };
    this.bindings.set(childId, binding);
    return binding;
  }

  private releasePostPassSpinGuard(binding: ActiveChildBinding): void {
    if (binding.postPassSpinDisposer) {
      try {
        binding.postPassSpinDisposer();
      } finally {
        delete binding.postPassSpinDisposer;
      }
    }
  }

  /**
   * 信息熵零收益智能止损监测器（绝不用死板“限 N 步”误伤正常排错）：
   * 仅当【磁盘产物已 100% 通过全部 0 额度本地严苛验收 + 产物 SHA-256 一字未改 + 连续无报错做重复自读】同时成立时，
   * 才对只读自检工具签发《宿主 0 额度验真通行证》并保留 edit/write 与 dsh_workplan_report 完全畅通。
   */
  recordChildToolActivity(params: {
    readonly childId: string;
    readonly toolName: string;
    readonly args?: Record<string, unknown>;
    readonly isError?: boolean;
    readonly outputText?: string;
  }): void {
    if (params.toolName === 'dsh_workplan_report') return;
    const binding = this.bindings.get(params.childId);
    if (!binding || !binding.cwd || binding.unitSpec.outputs.length === 0) return;

    const outTxt = params.outputText ?? '';
    const hasFailureSignal =
      Boolean(params.isError) ||
      /\[exit code:\s*[1-9]\d*\]|Traceback \(most recent|RESULT:\s*FAIL\b/i.test(outTxt);
    if (hasFailureSignal) {
      delete binding.verifiedPassFingerprint;
      binding.postPassZeroGainScore = 0;
      binding.seenPostPassInspections.clear();
      this.releasePostPassSpinGuard(binding);
      return;
    }

    const fp = computeOutputsFingerprint(binding.cwd, binding.unitSpec.outputs);
    if (!fp) {
      delete binding.verifiedPassFingerprint;
      binding.postPassZeroGainScore = 0;
      binding.seenPostPassInspections.clear();
      this.releasePostPassSpinGuard(binding);
      return;
    }

    if (fp !== binding.verifiedPassFingerprint) {
      const verify = runDeterministicChecks(binding.cwd, binding.unitSpec.checks, binding.planFactors ?? []);
      binding.postPassZeroGainScore = 0;
      binding.seenPostPassInspections.clear();
      this.releasePostPassSpinGuard(binding);
      if (verify.passed) binding.verifiedPassFingerprint = fp;
      else delete binding.verifiedPassFingerprint;
      return;
    }

    const isMutatingTool =
      params.toolName === 'write' || params.toolName === 'edit' || params.toolName === 'apply_patch';
    if (isMutatingTool) {
      binding.postPassZeroGainScore = 0;
      binding.seenPostPassInspections.clear();
      this.releasePostPassSpinGuard(binding);
      return;
    }

    const targetPath = String(
      params.args?.file_path ?? params.args?.path ?? params.args?.pattern ?? params.args?.command ?? '',
    ).slice(0, 160);
    const sig = `${params.toolName}:${targetPath}`;
    const isOwnOutputRead =
      params.toolName === 'read' &&
      binding.unitSpec.outputs.some((o) => targetPath === o || targetPath.endsWith(`/${o}`) || targetPath.endsWith(`\\${o}`) || targetPath.endsWith(o));
    const isRepeat = binding.seenPostPassInspections.has(sig);
    const weight = isOwnOutputRead || isRepeat ? 1.5 : 1.0;

    binding.seenPostPassInspections.add(sig);
    binding.postPassZeroGainScore += weight;

    if (binding.postPassZeroGainScore >= 3.0 && !binding.postPassSpinDisposer && binding.agent?.ctx?.tools?.guard) {
      try {
        const disp = binding.agent.ctx.tools.guard((exec) => {
          if (exec.name === 'dsh_workplan_report') return undefined;
          if (exec.name === 'write' || exec.name === 'edit' || exec.name === 'apply_patch') {
            this.releasePostPassSpinGuard(binding);
            binding.postPassZeroGainScore = 0;
            binding.seenPostPassInspections.clear();
            return undefined;
          }
          return {
            reason:
              '【宿主 0 额度验真通行证】系统已对你的磁盘产物完成全量结构、字段、标签/CSS样式与洁净度核验（100% 通过，产物字节指纹未变且无任何报错）。请勿继续重复读取自检以免白白消耗额度；若确实发现问题可直接调用 edit/write 修改，否则请立即调用 dsh_workplan_report 提交交卷！',
          };
        });
        if (typeof disp === 'function') binding.postPassSpinDisposer = disp;
      } catch {
        // 兼容无 guard 的宿主替身
      }
    }
  }

  private recordAssistantEventUsage(binding: ActiveChildBinding, event: unknown): void {
    if (!event || typeof event !== 'object') return;
    const ev = event as { type?: unknown; seq?: unknown; data?: { usage?: LlmModelUsage } };
    if (ev.type !== 'assistant/message') return;
    const usage = ev.data?.usage;
    if (!usage || typeof usage !== 'object') return;
    if (typeof ev.seq === 'number') {
      if (binding.countedAssistantSeqs.has(ev.seq)) return;
      binding.countedAssistantSeqs.add(ev.seq);
    }
    const inTok = posUsageInt(usage.inputTokens);
    const outTok = posUsageInt(usage.outputTokens);
    const readTok = posUsageInt(usage.cacheReadTokens);
    const writeTok = posUsageInt(usage.cacheWriteTokens);
    if (inTok + outTok + readTok + writeTok === 0) return;
    binding.cumulativeUsage.requests += 1;
    binding.cumulativeUsage.inputTokens += inTok;
    binding.cumulativeUsage.outputTokens += outTok;
    binding.cumulativeUsage.cacheReadTokens += readTok;
    binding.cumulativeUsage.cacheWriteTokens += writeTok;
  }

  /**
   * 计算该子步骤自上次记账以来的增量 Token 消耗：
   * 优先读取按 `assistant/message` 事件精确累加的累计值，完整记录含工具多步调用及缓存命中的全部用量；
   * 若宿主未推送 `session/event`（如测试替身），则兼容回落到 `overrideUsage` 或 `tokenMeter.measure`。
   */
  measureIncrementalUsage(
    ctx: DshContext,
    childId: string,
    overrideUsage?: LlmModelUsage,
  ): {
    readonly requests: number;
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cacheReadTokens: number;
    readonly cacheWriteTokens: number;
  } | null {
    const binding = this.bindings.get(childId);
    if (!binding) return null;

    if (binding.cumulativeUsage.requests > binding.reportedUsage.requests ||
        binding.cumulativeUsage.inputTokens > binding.reportedUsage.inputTokens ||
        binding.cumulativeUsage.outputTokens > binding.reportedUsage.outputTokens ||
        binding.cumulativeUsage.cacheReadTokens > binding.reportedUsage.cacheReadTokens ||
        binding.cumulativeUsage.cacheWriteTokens > binding.reportedUsage.cacheWriteTokens) {
      const dReq = Math.max(0, binding.cumulativeUsage.requests - binding.reportedUsage.requests);
      const dIn = Math.max(0, binding.cumulativeUsage.inputTokens - binding.reportedUsage.inputTokens);
      const dOut = Math.max(0, binding.cumulativeUsage.outputTokens - binding.reportedUsage.outputTokens);
      const dRead = Math.max(0, binding.cumulativeUsage.cacheReadTokens - binding.reportedUsage.cacheReadTokens);
      const dWrite = Math.max(0, binding.cumulativeUsage.cacheWriteTokens - binding.reportedUsage.cacheWriteTokens);
      binding.reportedUsage = { ...binding.cumulativeUsage };
      if (dReq + dIn + dOut + dRead + dWrite > 0) {
        return {
          requests: dReq,
          inputTokens: dIn,
          outputTokens: dOut,
          cacheReadTokens: dRead,
          cacheWriteTokens: dWrite,
        };
      }
    }

    let usage: LlmModelUsage | undefined = overrideUsage;
    if (!usage) {
      const agents = resolveOptionalService<{ get(id: string): DshAgentLike | undefined }>(ctx, 'agents');
      const tokenMeter = resolveOptionalService<TokenMeterServiceLike>(ctx, 'tokenMeter');
      const childAgent = binding.agent ?? agents?.get(childId);
      const childSession: DshSessionLike | undefined = childAgent?.session;
      if (tokenMeter?.measure && childSession) {
        try {
          usage = tokenMeter.measure(childSession)?.baseline?.usage;
        } catch {
          usage = undefined;
        }
      }
    }
    if (!usage) return null;

    const curIn = posUsageInt(usage.inputTokens);
    const curOut = posUsageInt(usage.outputTokens);
    const curRead = posUsageInt(usage.cacheReadTokens);
    const curWrite = posUsageInt(usage.cacheWriteTokens);

    const prev = binding.lastMeasuredUsage ?? {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      requestsRecorded: 0,
    };

    const dIn = Math.max(0, curIn - prev.inputTokens);
    const dOut = Math.max(0, curOut - prev.outputTokens);
    const dRead = Math.max(0, curRead - prev.cacheReadTokens);
    const dWrite = Math.max(0, curWrite - prev.cacheWriteTokens);
    const dReq = prev.requestsRecorded === 0 && (dIn + dOut + dRead + dWrite > 0) ? 1 : 0;

    binding.lastMeasuredUsage = {
      inputTokens: Math.max(prev.inputTokens, curIn),
      outputTokens: Math.max(prev.outputTokens, curOut),
      cacheReadTokens: Math.max(prev.cacheReadTokens, curRead),
      cacheWriteTokens: Math.max(prev.cacheWriteTokens, curWrite),
      requestsRecorded: prev.requestsRecorded + dReq,
    };

    if (dIn + dOut + dRead + dWrite === 0) return null;
    return {
      requests: dReq,
      inputTokens: dIn,
      outputTokens: dOut,
      cacheReadTokens: dRead,
      cacheWriteTokens: dWrite,
    };
  }

  getBinding(childId: string): ActiveChildBinding | undefined {
    return this.bindings.get(childId);
  }

  findBySession(sessionId: string): ActiveChildBinding | undefined {
    return this.bindings.get(sessionId);
  }

  /** 在 `agent/created`（包括首次创建及 DSH 休眠唤醒恢复）时安装精简工具白名单、静默上下文与用量监听。 */
  onAgentCreated(agent: DshAgentLike, hostToolNames?: readonly string[]): boolean {
    const binding = this.bindings.get(agent.id) ?? this.bindings.get(agent.session.id);
    if (!binding) return false;
    binding.agent = agent;

    // 若从休眠唤醒复工，先清理上一轮可能残留的瞬时句柄再重挂
    binding.restrictDisposer?.();
    binding.suppressDisposer?.();
    binding.usageListenerDisposer?.();
    delete binding.restrictDisposer;
    delete binding.suppressDisposer;
    delete binding.usageListenerDisposer;

    const agentCtx = agent.ctx;
    if (agentCtx) {
      if (typeof agentCtx.on === 'function') {
        try {
          const disp = agentCtx.on('session/event', (_session: unknown, event: unknown) => {
            this.recordAssistantEventUsage(binding, event);
          });
          if (typeof disp === 'function') binding.usageListenerDisposer = disp;
        } catch {
          // 兼容无 session/event 的轻量宿主替身
        }
      }
      if (typeof agentCtx.systemPrompt?.suppressRuntimeContext === 'function') {
        try {
          const disp = agentCtx.systemPrompt.suppressRuntimeContext();
          if (typeof disp === 'function') binding.suppressDisposer = disp;
        } catch {
          // 兼容无 suppressRuntimeContext 的宿主/替身
        }
      }
      if (typeof agentCtx.tools?.restrict === 'function') {
        try {
          const childInherited =
            typeof agentCtx.tools.getAll === 'function'
              ? agentCtx.tools
                  .getAll(agent)
                  .map((t) => t?.name)
                  .filter((n): n is string => typeof n === 'string' && n.length > 0 && n !== 'run_code')
              : (hostToolNames ?? []).filter((n) => n !== 'run_code');

          if (childInherited.length > 0) {
            const allow = allowedToolsForCapabilities(binding.unitSpec.capabilities, childInherited);
            if (allow.length > 0 && allow.length < childInherited.length) {
              const disp = agentCtx.tools.restrict({ allow });
              if (typeof disp === 'function') binding.restrictDisposer = disp;
            } else {
              const disp = agentCtx.tools.restrict({ deny: CHILD_DENY_ROOT_TOOLS });
              if (typeof disp === 'function') binding.restrictDisposer = disp;
            }
          } else {
            const disp = agentCtx.tools.restrict({ deny: CHILD_DENY_ROOT_TOOLS });
            if (typeof disp === 'function') binding.restrictDisposer = disp;
          }
        } catch {
          try {
            const disp = agentCtx.tools.restrict({ deny: CHILD_DENY_ROOT_TOOLS });
            if (typeof disp === 'function') binding.restrictDisposer = disp;
          } catch {
            // ignore
          }
        }
      }
    }
    return true;
  }

  /**
   * 响应 DSH `agent/disposed`（空闲休眠存档，而不是整个步骤结束）：
   * 只释放当次内存态句柄并置空 `binding.agent`，绝对保留工牌绑定与累计记账，等待后续热唤醒！
   */
  onAgentDisposed(childId: string): void {
    const binding = this.bindings.get(childId);
    if (!binding) return;
    try {
      binding.concludeDisposer?.();
      binding.postPassSpinDisposer?.();
      binding.restrictDisposer?.();
      binding.suppressDisposer?.();
      binding.usageListenerDisposer?.();
    } finally {
      delete binding.concludeDisposer;
      delete binding.postPassSpinDisposer;
      delete binding.restrictDisposer;
      delete binding.suppressDisposer;
      delete binding.usageListenerDisposer;
      delete binding.agent;
    }
  }

  /** 收到 DSH `subagent/end` 生命周期通知时，等微任务让位于先到的主动交卷，再兜底唤醒正在等待的 `continueUnit`。 */
  onSubagentEnd(info: {
    readonly id: string;
    readonly stopReason?: string;
    readonly diagnostic?: string;
    readonly lastAssistantMessage?: readonly ContentBlock[];
    readonly error?: unknown;
  }): void {
    const binding = this.bindings.get(info.id);
    if (!binding?.turnEndWaiter) return;
    const waiter = binding.turnEndWaiter;
    queueMicrotask(() => {
      if (binding.turnEndWaiter !== waiter) return;
      delete binding.turnEndWaiter;
      const diagnostic =
        info.diagnostic ??
        (info.error ? (info.error instanceof Error ? info.error.message : String(info.error)) : undefined);
      waiter.resolve({
        stopReason: info.stopReason ?? (diagnostic ? 'error' : 'completed'),
        ...(diagnostic ? { diagnostic } : {}),
        ...(info.lastAssistantMessage ? { lastAssistantMessage: info.lastAssistantMessage } : {}),
      });
    });
  }

  /** 收到子代理汇报后挂上单调收尾守卫，并延后一个事件循环滴答唤醒调度器，确保工具先干净返回不触发 aborted。 */
  acceptReport(childId: string, report: UnitReport): boolean {
    const binding = this.bindings.get(childId);
    if (!binding) return false;
    const clean = sanitizeUnitReport(report);
    binding.latestReport = clean;

    this.releasePostPassSpinGuard(binding);
    if (!binding.concludeDisposer && binding.agent?.ctx?.tools?.guard) {
      try {
        const disp = binding.agent.ctx.tools.guard(() => ({
          reason: '本步骤结果已提交，请勿继续额外调用工具。',
        }));
        if (typeof disp === 'function') binding.concludeDisposer = disp;
      } catch {
        // 兼容无 guard 的测试环境
      }
    }

    if (binding.reportWaiter) {
      const waiter = binding.reportWaiter;
      delete binding.reportWaiter;
      delete binding.turnEndWaiter;
      setImmediate(() => waiter.resolve(clean));
    }
    return true;
  }

  /** 在热续跑（原地修补/复工）前释放收尾守卫与零收益通行证，避免后续工具调用被挡住。 */
  releaseConcludeGuard(childId: string): void {
    const binding = this.bindings.get(childId);
    if (!binding) return;
    this.releasePostPassSpinGuard(binding);
    if (!binding.concludeDisposer) return;
    try {
      binding.concludeDisposer();
    } finally {
      delete binding.concludeDisposer;
    }
  }

  private resolveSubagents(ctx: DshContext): SubagentManagerLike | undefined {
    return resolveOptionalService<SubagentManagerLike>(ctx, 'subagents');
  }

  async runUnit(params: {
    ctx: DshContext;
    parent: DshAgentLike;
    binding: ActiveChildBinding;
    prompt: string;
    cwd?: string;
    signal?: AbortSignal;
  }): Promise<{ readonly receipt: SubagentActivationReceipt; readonly report: UnitReport; readonly outcome: ChildRunOutcome }> {
    const { ctx, parent, binding, prompt, cwd, signal } = params;
    const subagents = this.resolveSubagents(ctx);
    if (!subagents || typeof subagents.startActivation !== 'function') {
      throw new Error('当前宿主未挂载子代理调度器，无法派发独立步骤');
    }

    let settled = false;
    const reportPromise = new Promise<ChildRunOutcome>((resolve, reject) => {
      binding.reportWaiter = {
        resolve: (report) => resolve({ kind: 'reported', report }),
        reject,
      };
    });

    const controller = new AbortController();
    const effectiveSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const abortHandler = (): void => {
      try {
        subagents.interrupt?.(binding.childId, parent);
      } catch {
        // ignore interrupt failure during shutdown
      }
      binding.reportWaiter?.reject(effectiveSignal.reason ?? new Error('aborted'));
    };
    effectiveSignal.addEventListener('abort', abortHandler, { once: true });

    const spawnCaps = subagents.getProvider?.('spawn')?.capabilities;
    const depthField = spawnCaps?.depthLimit !== false ? { maxDepth: 1 } : {};
    const promptBlocks: ContentBlock[] = [{ type: 'text', text: prompt }];
    const resolvedCwd = cwd ?? binding.cwd ?? parent.session.cwd ?? parent.session.header?.cwd ?? process.cwd();
    binding.cwd = resolvedCwd;

    try {
      const receipt = await subagents.startActivation({
        provider: 'spawn',
        parent,
        prompt: promptBlocks,
        delivery: 'caller',
        label: `${binding.unitId} · ${binding.unitSpec.title}`,
        childId: binding.childId,
        cwd: resolvedCwd,
        ...depthField,
        agentOptions: {
          provider: binding.model.provider,
          model: binding.model.model,
          ...(binding.wireEffort !== undefined ? { reasoningEffort: binding.wireEffort } : {}),
        },
        signal: effectiveSignal,
      });

      const activationOutcome = receipt.result.then(
        (res): ChildRunOutcome => {
          if (binding.latestReport) {
            return { kind: 'reported', report: binding.latestReport };
          }
          const rec = res && typeof res === 'object' ? (res as Record<string, unknown>) : undefined;
          const stopReason = typeof rec?.stopReason === 'string' ? rec.stopReason : 'completed';
          const diagnostic = typeof rec?.diagnostic === 'string' ? rec.diagnostic : undefined;
          const fallbackReport = fallbackReportFromActivationResult(res, binding.unitSpec);
          return {
            kind: 'settled_without_report',
            stopReason,
            ...(diagnostic ? { diagnostic } : {}),
            fallbackReport,
          };
        },
        (err) => {
          throw err;
        },
      );

      const outcome = await Promise.race([reportPromise, activationOutcome]);
      settled = true;
      const report = outcome.kind === 'reported' ? outcome.report : outcome.fallbackReport;
      return { receipt, report, outcome };
    } finally {
      if (!settled) {
        delete binding.reportWaiter;
      }
      delete binding.reportWaiter;
      delete binding.turnEndWaiter;
      effectiveSignal.removeEventListener('abort', abortHandler);
    }
  }

  async continueUnit(params: {
    ctx: DshContext;
    parent: DshAgentLike;
    binding: ActiveChildBinding;
    patchPrompt: string;
    nextSelection?: {
      readonly provider: string;
      readonly model: string;
      readonly wireEffort?: string;
    };
    signal?: AbortSignal;
  }): Promise<UnitReport & { readonly __outcome?: ChildRunOutcome }> {
    const { ctx, parent, binding, patchPrompt, nextSelection, signal } = params;
    const subagents = this.resolveSubagents(ctx);
    if (!subagents || typeof subagents.sendMessage !== 'function') {
      throw new Error('当前宿主不支持原地热续跑通信');
    }

    const effectiveSignal = signal ?? new AbortController().signal;
    if (effectiveSignal.aborted) {
      throw effectiveSignal.reason ?? new Error('aborted');
    }

    // 核心修复 1：若本轮需要真切换思考档位或切换备用免费模型，先调用官方 selectModel 写入子代理持久状态
    if (nextSelection && typeof subagents.selectModel === 'function') {
      try {
        await subagents.selectModel(
          binding.childId,
          {
            provider: nextSelection.provider,
            model: nextSelection.model,
            ...(nextSelection.wireEffort !== undefined ? { reasoningEffort: nextSelection.wireEffort } : {}),
          },
          { kind: 'agent', agent: parent },
          effectiveSignal,
        );
        binding.model = {
          provider: nextSelection.provider,
          model: nextSelection.model,
          isSidekick: binding.model.isSidekick,
        };
        if (nextSelection.wireEffort !== undefined) binding.wireEffort = nextSelection.wireEffort;
        else delete binding.wireEffort;
      } catch {
        // 个别模型切换被拒时不阻塞已有子代理继续用原配置续跑
      }
    }

    // 核心修复 2：续跑前释放上次汇报锁定的 concludeGuard 与零收益通行证
    this.releaseConcludeGuard(binding.childId);
    binding.inTurnRejectCount = 0;
    binding.postPassZeroGainScore = 0;
    binding.seenPostPassInspections.clear();
    delete binding.latestReport;

    let cancelHandler: (() => void) | undefined;
    try {
      const nextReportPromise = new Promise<ChildRunOutcome>((resolve, reject) => {
        binding.reportWaiter = {
          resolve: (report) => resolve({ kind: 'reported', report }),
          reject,
        };
      });

      const turnEndPromise = new Promise<ChildRunOutcome>((resolve) => {
        binding.turnEndWaiter = {
          resolve: (end) => {
            if (binding.latestReport) {
              resolve({ kind: 'reported', report: binding.latestReport });
              return;
            }
            const fallback = fallbackReportFromActivationResult(
              end.lastAssistantMessage ? { output: end.lastAssistantMessage } : undefined,
              binding.unitSpec,
            );
            resolve({
              kind: 'settled_without_report',
              stopReason: end.stopReason,
              ...(end.diagnostic ? { diagnostic: end.diagnostic } : {}),
              fallbackReport: fallback,
            });
          },
        };
      });

      const abortPromise = new Promise<ChildRunOutcome>((_resolve, reject) => {
        cancelHandler = () => {
          try {
            subagents.interrupt?.(binding.childId, parent);
          } catch {
            // ignore
          }
          reject(effectiveSignal.reason ?? new Error('aborted'));
        };
        effectiveSignal.addEventListener('abort', cancelHandler, { once: true });
      });

      await subagents.sendMessage(
        parent,
        binding.childId,
        [{ type: 'text', text: patchPrompt }],
        { signal: effectiveSignal },
      );

      // 三路赛跑：1) 子代理调用 dsh_workplan_report 交卷；2) DSH subagent/end 宣告本轮已停（含 429/网络中断）；3) 用户取消
      const outcome = await Promise.race([nextReportPromise, turnEndPromise, abortPromise]);
      const report = sanitizeUnitReport(outcome.kind === 'reported' ? outcome.report : outcome.fallbackReport);
      Object.defineProperty(report, '__outcome', { value: outcome, enumerable: false, configurable: true });
      return report as UnitReport & { readonly __outcome?: ChildRunOutcome };
    } finally {
      delete binding.reportWaiter;
      delete binding.turnEndWaiter;
      if (cancelHandler) effectiveSignal.removeEventListener('abort', cancelHandler);
    }
  }

  async disposeBinding(childId: string, receipt?: SubagentActivationReceipt): Promise<void> {
    const binding = this.bindings.get(childId);
    if (binding) {
      try {
        binding.concludeDisposer?.();
        binding.postPassSpinDisposer?.();
        binding.restrictDisposer?.();
        binding.suppressDisposer?.();
        binding.usageListenerDisposer?.();
      } finally {
        this.bindings.delete(childId);
      }
    }
    if (receipt && typeof receipt.dispose === 'function') {
      try {
        await receipt.dispose();
      } catch {
        // 清理失败不影响主流程
      }
    }
  }
}

function fallbackReportFromActivationResult(raw: unknown, spec: UnitSpec): UnitReport {
  let text = '步骤已结束，产物已写盘。';
  if (typeof raw === 'string') {
    text = raw;
  } else if (raw && typeof raw === 'object') {
    const rec = raw as Record<string, unknown>;
    if (typeof rec.text === 'string') {
      text = rec.text;
    } else if (Array.isArray(rec.output)) {
      const blocks = rec.output
        .map((b) =>
          b && typeof b === 'object' && (b as { type?: unknown }).type === 'text'
            ? String((b as { text?: unknown }).text ?? '')
            : '',
        )
        .filter(Boolean);
      if (blocks.length > 0) text = blocks.join('\n');
    }
  }
  return {
    summary: text.slice(0, 600),
    files: [...spec.outputs],
    facts: [],
    gaps: [],
    coveredFactorIds: [...spec.factorIds],
  };
}
