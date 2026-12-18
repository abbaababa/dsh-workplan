import { randomUUID } from 'node:crypto';
import type { AssignedModelRef, Capability, FactorItem, UnitReport, UnitSpec } from '../core/types.js';
import type { PlanId, UnitId } from '../core/ids.js';
import { formatEffortChineseLabel } from '../economy/effort.js';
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

/** 一次子任务运行/续跑回合的最长等待。到点仍无收尾就自动停下，绝不无限挂起。 */
const CHILD_TURN_TIMEOUT_MS = 20 * 60_000;

function childTurnTimeoutError(ms: number): Error {
  const error = new Error(`子任务在 ${Math.max(1, Math.round(ms / 60_000))} 分钟内没有完成收尾，已自动停止并保留现场`);
  error.name = 'ChildTurnTimeoutError';
  return error;
}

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
  /** 父代理真实可见、子代理可继承的工具名。用于在 DSH 联网工具异步就绪前提前留好门。 */
  hostToolNames?: readonly string[];
  /** 父代理 ID，供每个步骤前刷新工具门禁时重新读取父代理当前工具。 */
  parentAgentId?: string;
  /** 当前已经安装的白名单，刷新时用来判断是否需要重装。 */
  allowedToolNames?: readonly string[];
  /** 上一次尝试安装但被宿主拒绝的白名单，防止每个步骤都重复撞同一扇门。 */
  lastAttemptedToolNames?: readonly string[];
  model: AssignedModelRef;
  wireEffort?: string;
  agent?: DshAgentLike;
  activationReceipt?: SubagentActivationReceipt;
  restrictDisposer?: () => void;
  suppressDisposer?: () => void;
  concludeDisposer?: () => void;
  postPassSpinDisposer?: () => void;
  usageListenerDisposer?: () => void;
  /** 每次收到新的 assistant/message 用量时通知调度器及时入账（替代固定 15 秒轮询）。 */
  onUsage?: () => void;
  inTurnRejectCount: number;
  verifiedPassFingerprint?: string;
  postPassZeroGainScore: number;
  seenPostPassInspections: Set<string>;
  countedAssistantSeqs: Set<number>;
  cumulativeUsage: UsageAccumulator;
  reportedUsage: UsageAccumulator;
  /** 收到过宿主用量事件后以事件累计值为唯一来源，绝不再把单次样本回落值叠加进来。 */
  usageEventsSeen?: boolean;
  /** 无事件宿主下用于识别 tokenMeter 的最近一次单请求样本，避免同一样本反复入账。 */
  lastFallbackUsageKey?: string;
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
  hostTools?: readonly string[],
): string[] {
  const candidates = new Set<string>(['dsh_workplan_report']);
  for (const cap of capabilities) {
    for (const candidate of CAPABILITY_TOOL_CANDIDATES[cap]) {
      candidates.add(candidate);
    }
  }
  // 旧调用只传 inheritedTools：保持原语义（没有任何线索时列出能力候选，由上层决定）。
  const offeredNames = new Set<string>([...(inheritedTools ?? []), ...(hostTools ?? [])]);
  if (offeredNames.size === 0) {
    return [...candidates];
  }

  // 关键修复：hostTools 是父代理此刻真实可继承的工具。DSH 的联网工具要等异步就绪检查过了
  // 才会出现在子代理的可见列表里；如果只看“此刻子代理看得见什么”，就会漏掉它。
  // 把 hostTools 也放进“宿主可提供”集合，就能提前把 web_search/web_fetch 写进白名单；
  // DSH 允许白名单提前点名“稍后才加入子代理的继承工具”，不会扩大权限。
  const allowed: string[] = [];
  for (const toolName of candidates) {
    if (!offeredNames.has(toolName) || isDeniedForChild(toolName)) continue;
    allowed.push(toolName);
  }
  return allowed;
}

const READ_ONLY_CHILD_TOOLS: ReadonlySet<string> = new Set([
  'read',
  'read_file',
  'view_file',
  'grep',
  'glob',
  'ls',
  'find_by_name',
  'list_dir',
  'web_search',
  'web_fetch',
  'search_web',
  'read_url',
  'read_image',
]);

/** 只有可能改动产物的工具才需要重读并哈希文件；未知工具按“可能改动”保守处理。 */
export function toolMayMutateOutputs(toolName: string): boolean {
  if (READ_ONLY_CHILD_TOOLS.has(toolName)) return false;
  return true;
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
    hostToolNames?: readonly string[];
    parentAgentId?: string;
  }): ActiveChildBinding {
    const childId = params.childId ?? `wp12-child-${randomUUID()}`;
    const binding: ActiveChildBinding = {
      childId,
      planId: params.planId,
      unitId: params.unitSpec.id,
      unitSpec: params.unitSpec,
      ...(params.cwd !== undefined ? { cwd: params.cwd } : {}),
      ...(params.planFactors !== undefined ? { planFactors: params.planFactors } : {}),
      ...(params.hostToolNames !== undefined ? { hostToolNames: params.hostToolNames } : {}),
      ...(params.parentAgentId !== undefined ? { parentAgentId: params.parentAgentId } : {}),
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

    const isMutating = toolMayMutateOutputs(params.toolName);
    if (!isMutating) {
      // 只读/联网工具不可能改动磁盘产物：未通过本地验收前无需读文件；
      // 通过验收后也直接沿用已验证的指纹，只累计“重复自检”分数，避免每次工具返回都重读并哈希全部成品。
      if (!binding.verifiedPassFingerprint) return;
      const targetPath = String(
        params.args?.file_path ?? params.args?.path ?? params.args?.pattern ?? params.args?.command ?? '',
      ).slice(0, 160);
      const sig = `${params.toolName}:${targetPath}`;
      const isOwnOutputRead =
        params.toolName === 'read' &&
        binding.unitSpec.outputs.some(
          (o) =>
            targetPath === o ||
            targetPath.endsWith(`/${o}`) ||
            targetPath.endsWith(`\\${o}`) ||
            targetPath.endsWith(o),
        );
      const isRepeat = binding.seenPostPassInspections.has(sig);
      const weight = isOwnOutputRead || isRepeat ? 1.5 : 1.0;

      binding.seenPostPassInspections.add(sig);
      binding.postPassZeroGainScore += weight;

      if (
        binding.postPassZeroGainScore >= 3.0 &&
        !binding.postPassSpinDisposer &&
        binding.agent?.ctx?.tools?.guard
      ) {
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

    // 会改文件的工具即使这次没改内容，也要给后续修补留出机会，不能一直锁在“已通过”的门里。
    binding.postPassZeroGainScore = 0;
    binding.seenPostPassInspections.clear();
    this.releasePostPassSpinGuard(binding);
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
    binding.usageEventsSeen = true;
    binding.cumulativeUsage.requests += 1;
    binding.cumulativeUsage.inputTokens += inTok;
    binding.cumulativeUsage.outputTokens += outTok;
    binding.cumulativeUsage.cacheReadTokens += readTok;
    binding.cumulativeUsage.cacheWriteTokens += writeTok;
    try {
      binding.onUsage?.();
    } catch {
      // 实时入账失败不能打断子助手正在做的事，调度器仍有低频兜底。
    }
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

    // 事件路径已完整记录了本绑定的用量：即使此刻没有新事件，也不能回落到
    // tokenMeter 的“最近一次请求样本”再记一遍。此前这里把整段请求重记了一次。
    if (binding.usageEventsSeen) return null;

    let usage: LlmModelUsage | undefined = overrideUsage;
    let usageKey: string | undefined;
    if (!usage) {
      const agents = resolveOptionalService<{ get(id: string): DshAgentLike | undefined }>(ctx, 'agents');
      const tokenMeter = resolveOptionalService<TokenMeterServiceLike>(ctx, 'tokenMeter');
      const childAgent = binding.agent ?? agents?.get(childId);
      const childSession: DshSessionLike | undefined = childAgent?.session;
      if (tokenMeter?.measure && childSession) {
        try {
          const measured = tokenMeter.measure(childSession);
          usage = measured?.baseline?.usage;
          const revision = (measured as { readonly logRevision?: unknown } | undefined)?.logRevision;
          if (typeof revision === 'number' && Number.isFinite(revision)) usageKey = `rev:${revision}`;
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

    if (curIn + curOut + curRead + curWrite === 0) return null;
    // tokenMeter.measure(...).baseline.usage 是最近一次请求的单次样本，不是累计量：
    // 每次新样本只能记一整笔（请求数 1）。旧代码把它当累计量相减，后续小样本
    // 永远记不上且请求数终身最多 1；相同样本再次测量又会重复入账。
    const sampleKey = usageKey ?? `sample:${curIn}:${curOut}:${curRead}:${curWrite}`;
    if (binding.lastFallbackUsageKey === sampleKey) return null;
    binding.lastFallbackUsageKey = sampleKey;
    return {
      requests: 1,
      inputTokens: curIn,
      outputTokens: curOut,
      cacheReadTokens: curRead,
      cacheWriteTokens: curWrite,
    };
  }

  getBinding(childId: string): ActiveChildBinding | undefined {
    return this.bindings.get(childId);
  }

  findBySession(sessionId: string): ActiveChildBinding | undefined {
    return this.bindings.get(sessionId);
  }

  private childVisibleToolNames(agent: DshAgentLike): string[] {
    const tools = agent.ctx?.tools;
    if (typeof tools?.getAll !== 'function') return [];
    try {
      return tools
        .getAll(agent)
        .map((t) => t?.name)
        .filter((n): n is string => typeof n === 'string' && n.length > 0 && n !== 'run_code');
    } catch {
      return [];
    }
  }

  /**
   * 给子代理安装精简白名单。关键点：白名单的来源同时包含“子代理此刻看得见的工具”和
   * “父代理真实可继承的工具”。DSH 的 web_search/web_fetch 是异步检查就绪后才加入子代理的；
   * 只按创建瞬间的可见列表写白名单，会把稍后才到达的联网工具永久挡在门外。
   */
  private installToolGate(
    agent: DshAgentLike,
    binding: ActiveChildBinding,
    hostToolNames?: readonly string[],
  ): void {
    const agentCtx = agent.ctx;
    if (!agentCtx || typeof agentCtx.tools?.restrict !== 'function') return;
    const visible = this.childVisibleToolNames(agent);
    const host = [
      ...new Set(
        [...(binding.hostToolNames ?? []), ...(hostToolNames ?? []), 'dsh_workplan_report'].filter(
          (name): name is string => typeof name === 'string' && name.length > 0 && name !== 'run_code',
        ),
      ),
    ];
    const allow = allowedToolsForCapabilities(binding.unitSpec.capabilities, visible, host);
    const previousAllow = binding.allowedToolNames;
    const previousDisposer = binding.restrictDisposer;
    try {
      previousDisposer?.();
    } catch {
      // 旧门禁已失效不影响下面重新安装
    }
    delete binding.restrictDisposer;
    delete binding.allowedToolNames;
    binding.lastAttemptedToolNames = allow;

    if (allow.length > 0) {
      try {
        const disp = agentCtx.tools.restrict({ allow });
        if (typeof disp === 'function') binding.restrictDisposer = disp;
        binding.allowedToolNames = allow;
        return;
      } catch {
        // allow 里可能有当前继承链不认识的名字（宿主把联网工具放在另一个预设层）；
        // 先退回“当前确实看得见的工具”，绝不让整步子代理因门禁安装失败而死掉。
        const visibleAllow = allow.filter((name) => visible.includes(name));
        if (visibleAllow.length > 0 && visibleAllow.length !== allow.length) {
          try {
            const disp = agentCtx.tools.restrict({ allow: visibleAllow });
            if (typeof disp === 'function') binding.restrictDisposer = disp;
            binding.allowedToolNames = visibleAllow;
            return;
          } catch {
            // 继续走恢复/兜底
          }
        }
      }
    }

    if (previousAllow && previousAllow.length > 0) {
      try {
        const disp = agentCtx.tools.restrict({ allow: previousAllow });
        if (typeof disp === 'function') binding.restrictDisposer = disp;
        binding.allowedToolNames = previousAllow;
        return;
      } catch {
        // 旧白名单也装不回去时，至少用 deny 兜底
      }
    }
    try {
      const disp = agentCtx.tools.restrict({ deny: CHILD_DENY_ROOT_TOOLS });
      if (typeof disp === 'function') binding.restrictDisposer = disp;
    } catch {
      // 兼容无 restrict 的轻量宿主替身
    }
  }

  /**
   * 每个子任务步骤开始前重新核对工具门禁。
   * 适用场景：插件要在子代理创建后才收到父代理新增的工具（典型是联网工具异步就绪）、
   * 或者宿主热重载后工具目录变化。没有变化时零操作，不反复叠门禁层。
   */
  refreshChildToolGate(agent: DshAgentLike, ctx: DshContext): boolean {
    const binding = this.bindings.get(agent.id) ?? this.bindings.get(agent.session.id);
    if (!binding || !agent.ctx || typeof agent.ctx.tools?.restrict !== 'function') return false;
    const agents = resolveOptionalService<{ get(id: string): DshAgentLike | undefined }>(ctx, 'agents');
    const parent = binding.parentAgentId ? agents?.get(binding.parentAgentId) : undefined;
    const liveParentTools = parent ? this.childVisibleToolNames(parent) : [];
    const host = [...new Set([...(binding.hostToolNames ?? []), ...liveParentTools, 'dsh_workplan_report'])];
    const hostChanged =
      host.length !== (binding.hostToolNames?.length ?? 0) ||
      host.some((name, i) => binding.hostToolNames?.[i] !== name);
    if (hostChanged) {
      binding.hostToolNames = host;
    }
    const visible = this.childVisibleToolNames(agent);
    const allow = allowedToolsForCapabilities(binding.unitSpec.capabilities, visible, host);
    const current = binding.allowedToolNames ?? [];
    const same = (a: readonly string[], b: readonly string[]): boolean =>
      a.length === b.length && a.every((name, i) => b[i] === name);
    if (same(allow, current)) return false;
    // 同一份白名单已经被宿主拒绝过一次（例如某个工具在另一套预设里），
    // 不要每个步骤都重复撞墙；等宿主工具清单真的变化时再试。
    if (binding.lastAttemptedToolNames && same(allow, binding.lastAttemptedToolNames)) return false;
    this.installToolGate(agent, binding, host);
    return true;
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
    delete binding.allowedToolNames;
    delete binding.lastAttemptedToolNames;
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
      this.installToolGate(agent, binding, hostToolNames);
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
      // 当前 DSH 的 subagent/end 只稳定提供 stopReason 与最后一段助手文本，
      // 没有 diagnostic/error 字段。出错时用最后文本作为诊断线索，才能识别 429/网络抖动
      // 并走原有热续跑，而不是把可恢复中断一律误判成内容失败。
      const lastText = Array.isArray(info.lastAssistantMessage)
        ? info.lastAssistantMessage
            .map((block) =>
              block && typeof block === 'object' && (block as { type?: unknown }).type === 'text'
                ? String((block as { text?: unknown }).text ?? '')
                : '',
            )
            .filter(Boolean)
            .join('\n')
            .slice(0, 600)
        : '';
      const diagnostic =
        info.diagnostic ??
        (info.error ? (info.error instanceof Error ? info.error.message : String(info.error)) : undefined) ??
        (info.stopReason === 'error' && lastText.trim() ? lastText.trim() : undefined);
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
    /** 测试/调试可缩短；默认 20 分钟一次子任务收尾上限。 */
    turnTimeoutMs?: number;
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
    // abort/超时可能在 Promise.race 挂上来之前就触发；先给这个分支挂上消费器，
    // 不然 Node 会把它当成未处理拒绝并可能结束整个宿主进程。
    void reportPromise.catch(() => undefined);

    const controller = new AbortController();
    const effectiveSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const timeoutMs = params.turnTimeoutMs ?? CHILD_TURN_TIMEOUT_MS;
    const timeoutTimer = setTimeout(() => {
      controller.abort(childTurnTimeoutError(timeoutMs));
    }, Math.max(1, timeoutMs));
    // 超时计时器不 unref：否则 Node 22 下若没有别的句柄，等待子任务超时的进程会提前退出。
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
        label: `${binding.unitId} · ${binding.unitSpec.title} · ${
          binding.wireEffort !== undefined ? `实际档：${formatEffortChineseLabel(binding.wireEffort)}` : '档位未下发'
        }`,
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
      void activationOutcome.catch(() => undefined);

      const outcome = await Promise.race([reportPromise, activationOutcome]);
      settled = true;
      const report = outcome.kind === 'reported' ? outcome.report : outcome.fallbackReport;
      return { receipt, report, outcome };
    } finally {
      clearTimeout(timeoutTimer);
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
    /** 测试/调试可缩短；默认 20 分钟一次续跑回合上限。 */
    turnTimeoutMs?: number;
  }): Promise<UnitReport & { readonly __outcome?: ChildRunOutcome }> {
    const { ctx, parent, binding, patchPrompt, nextSelection, signal } = params;
    const subagents = this.resolveSubagents(ctx);
    if (!subagents || typeof subagents.sendMessage !== 'function') {
      throw new Error('当前宿主不支持原地热续跑通信');
    }

    const controller = new AbortController();
    const effectiveSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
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
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const nextReportPromise = new Promise<ChildRunOutcome>((resolve, reject) => {
        binding.reportWaiter = {
          resolve: (report) => resolve({ kind: 'reported', report }),
          reject,
        };
      });
      void nextReportPromise.catch(() => undefined);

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
      void abortPromise.catch(() => undefined);

      const timeoutMs = params.turnTimeoutMs ?? CHILD_TURN_TIMEOUT_MS;
      timeoutTimer = setTimeout(() => {
        controller.abort(childTurnTimeoutError(timeoutMs));
      }, Math.max(1, timeoutMs));
      // 同上：等待子任务返回期间，超时计时器必须让事件循环继续存活。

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
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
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

  /** 收卷后不撕工牌：释放临时收尾门，保留绑定，让同一子步骤还能提交修订版报告。 */
  retainBinding(childId: string, receipt?: SubagentActivationReceipt): void {
    const binding = this.bindings.get(childId);
    if (!binding) return;
    if (receipt) binding.activationReceipt = receipt;
    this.releaseConcludeGuard(childId);
    this.releasePostPassSpinGuard(binding);
  }

  /** 归档、取消或插件卸载时，才真正收回该计划全部修订通道。 */
  async disposePlanBindings(planId: PlanId | string): Promise<void> {
    const ids = [...this.bindings.values()].filter((b) => b.planId === planId).map((b) => b.childId);
    for (const id of ids) {
      const receipt = this.bindings.get(id)?.activationReceipt;
      await this.disposeBinding(id, receipt);
    }
  }

  async disposeAllBindings(): Promise<void> {
    const ids = [...this.bindings.keys()];
    for (const id of ids) {
      const receipt = this.bindings.get(id)?.activationReceipt;
      await this.disposeBinding(id, receipt);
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
