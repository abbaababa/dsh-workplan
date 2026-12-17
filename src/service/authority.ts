import { createHash } from 'node:crypto';
import {
  resolveDshAuthority,
  type DshAuthorityDecision,
  type DshGoalPhase,
  type DshGoalView,
  type DshPlanModeFacts,
  type DshGoalFacts,
} from '../core/authority.js';
import {
  resolveOptionalService,
  type DshAgentLike,
  type DshContext,
} from '../runtime/host-types.js';

/** DSH 0.3.x 只读接口；不声明任何改状态的方法，插件只负责观察。 */
interface PlanModeServiceLike {
  get(agent: DshAgentLike): { readonly active: boolean; readonly pending?: boolean } | undefined;
}

interface GoalServiceLike {
  get(agent: DshAgentLike): {
    readonly id?: unknown;
    readonly objective?: unknown;
    readonly phase?: unknown;
    readonly roundsStarted?: unknown;
    readonly maxGoalRounds?: unknown;
  } | undefined;
}

/**
 * DSH 按 Agent 所在的预设作用域取服务。计划模式在预设里可能被 isolate，
 * 只从插件根部 ctx 看不到；必须用这个官方入口先取当前会话自己的实例。
 */
interface AgentPresetRegistryLike {
  serviceFor(agent: DshAgentLike, name: string): unknown;
}

const GOAL_PHASES: ReadonlySet<string> = new Set(['active', 'paused', 'blocked', 'complete']);

/** 只用于检测“目标文字是否被改”，不把原文再存一遍；空白差异不算改题。 */
export function goalObjectiveFingerprint(objective: string): string {
  const normalized = objective.replace(/\s+/g, ' ').trim();
  return createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 32);
}

/**
 * 只读观察 DSH 的计划模式和目标状态。
 * 绝不调用 planMode.set / goals.create / goals.edit / goals.complete 等改状态方法。
 */
export class DshAuthorityBridge {
  private readonly warned = new Set<string>();

  constructor(private readonly ctx: DshContext) {}

  private warnOnce(key: string, message: string): void {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    try {
      this.ctx.logger?.warn?.(message);
    } catch {
      // 日志器本身不可用时不能让权限判断失败。
    }
  }

  private resolveAgentScopedService<T>(agent: DshAgentLike, name: string): {
    readonly service?: T;
    readonly failed?: boolean;
  } {
    const presets = resolveOptionalService<AgentPresetRegistryLike>(this.ctx, 'agentPresets');
    if (presets && typeof presets.serviceFor === 'function') {
      try {
        const scoped = presets.serviceFor(agent, name);
        if (scoped && typeof scoped === 'object') return { service: scoped as T };
      } catch (error) {
        this.warnOnce(
          `${name}:serviceFor`,
          `dsh-workplan: 读取当前 Agent 预设的 ${name} 服务失败，将按未知状态安全让路：${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        return { failed: true };
      }
    }
    const root = resolveOptionalService<T>(this.ctx, name);
    return root ? { service: root } : {};
  }

  private readPlanMode(agent: DshAgentLike): DshPlanModeFacts {
    const resolved = this.resolveAgentScopedService<PlanModeServiceLike>(agent, 'planMode');
    if (resolved.failed) return { installed: true, known: false };
    const service = resolved.service;
    if (!service) return { installed: false };
    if (typeof service.get !== 'function') {
      this.warnOnce('planMode:shape', 'dsh-workplan: planMode 服务缺少只读 get，已按“状态未知”安全让路。');
      return { installed: true, known: false };
    }
    try {
      const state = service.get(agent);
      if (!state || typeof state.active !== 'boolean') {
        return { installed: true, known: false };
      }
      const pending = typeof state.pending === 'boolean' ? state.pending : undefined;
      return {
        installed: true,
        known: true,
        loggedActive: state.active,
        ...(pending !== undefined ? { pending } : {}),
        effectiveActive: pending !== undefined ? pending : state.active,
      };
    } catch (error) {
      this.warnOnce(
        'planMode:get',
        `dsh-workplan: 读取 DSH 计划模式失败，已安全让路：${error instanceof Error ? error.message : String(error)}`,
      );
      return { installed: true, known: false };
    }
  }

  private readGoal(agent: DshAgentLike): DshGoalFacts {
    const resolved = this.resolveAgentScopedService<GoalServiceLike>(agent, 'goals');
    if (resolved.failed) return { installed: true, known: false };
    const service = resolved.service;
    if (!service) return { installed: false };
    if (typeof service.get !== 'function') return { installed: true, known: false };
    try {
      const raw = service.get(agent);
      if (!raw) return { installed: true, known: true };
      if (typeof raw.id !== 'string' || !raw.id.trim() || typeof raw.objective !== 'string') {
        return { installed: true, known: false };
      }
      // 读不到/不认识的阶段绝不猜成 active；看漏了会误把目标当成仍在推进。
      if (!GOAL_PHASES.has(String(raw.phase))) return { installed: true, known: false };
      const phase = raw.phase as DshGoalPhase;
      const roundsStarted =
        typeof raw.roundsStarted === 'number' && Number.isFinite(raw.roundsStarted)
          ? Math.max(0, Math.floor(raw.roundsStarted))
          : 0;
      const maxGoalRounds =
        typeof raw.maxGoalRounds === 'number' && Number.isFinite(raw.maxGoalRounds)
          ? Math.max(1, Math.floor(raw.maxGoalRounds))
          : 1;
      const current: DshGoalView = {
        id: raw.id,
        objectiveFingerprint: goalObjectiveFingerprint(raw.objective),
        phase,
        roundsStarted,
        maxGoalRounds,
      };
      return { installed: true, known: true, current };
    } catch (error) {
      this.warnOnce(
        'goal:get',
        `dsh-workplan: 读取 DSH 目标失败（不据此改动目标）：${error instanceof Error ? error.message : String(error)}`,
      );
      return { installed: true, known: false };
    }
  }

  read(agent: DshAgentLike): DshAuthorityDecision {
    const planMode = this.readPlanMode(agent);
    const goal = this.readGoal(agent);
    return resolveDshAuthority({ planMode, goal });
  }
}
