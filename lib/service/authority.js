import { createHash } from 'node:crypto';
import { resolveDshAuthority, } from '../core/authority.js';
import { resolveOptionalService, } from '../runtime/host-types.js';
const GOAL_PHASES = new Set(['active', 'paused', 'blocked', 'complete']);
/** 只用于检测“目标文字是否被改”，不把原文再存一遍；空白差异不算改题。 */
export function goalObjectiveFingerprint(objective) {
    const normalized = objective.replace(/\s+/g, ' ').trim();
    return createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 32);
}
/**
 * 只读观察 DSH 的计划模式和目标状态。
 * 绝不调用 planMode.set / goals.create / goals.edit / goals.complete 等改状态方法。
 */
export class DshAuthorityBridge {
    ctx;
    warned = new Set();
    constructor(ctx) {
        this.ctx = ctx;
    }
    warnOnce(key, message) {
        if (this.warned.has(key))
            return;
        this.warned.add(key);
        try {
            this.ctx.logger?.warn?.(message);
        }
        catch {
            // 日志器本身不可用时不能让权限判断失败。
        }
    }
    resolveAgentScopedService(agent, name) {
        const presets = resolveOptionalService(this.ctx, 'agentPresets');
        if (presets && typeof presets.serviceFor === 'function') {
            try {
                const scoped = presets.serviceFor(agent, name);
                if (scoped && typeof scoped === 'object')
                    return { service: scoped };
            }
            catch (error) {
                this.warnOnce(`${name}:serviceFor`, `dsh-workplan: 读取当前 Agent 预设的 ${name} 服务失败，将按未知状态安全让路：${error instanceof Error ? error.message : String(error)}`);
                return { failed: true };
            }
        }
        const root = resolveOptionalService(this.ctx, name);
        return root ? { service: root } : {};
    }
    readPlanMode(agent) {
        const resolved = this.resolveAgentScopedService(agent, 'planMode');
        if (resolved.failed)
            return { installed: true, known: false };
        const service = resolved.service;
        if (!service)
            return { installed: false };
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
        }
        catch (error) {
            this.warnOnce('planMode:get', `dsh-workplan: 读取 DSH 计划模式失败，已安全让路：${error instanceof Error ? error.message : String(error)}`);
            return { installed: true, known: false };
        }
    }
    readGoal(agent) {
        const resolved = this.resolveAgentScopedService(agent, 'goals');
        if (resolved.failed)
            return { installed: true, known: false };
        const service = resolved.service;
        if (!service)
            return { installed: false };
        if (typeof service.get !== 'function')
            return { installed: true, known: false };
        try {
            const raw = service.get(agent);
            if (!raw)
                return { installed: true, known: true };
            if (typeof raw.id !== 'string' || !raw.id.trim() || typeof raw.objective !== 'string') {
                return { installed: true, known: false };
            }
            // 读不到/不认识的阶段绝不猜成 active；看漏了会误把目标当成仍在推进。
            if (!GOAL_PHASES.has(String(raw.phase)))
                return { installed: true, known: false };
            const phase = raw.phase;
            const roundsStarted = typeof raw.roundsStarted === 'number' && Number.isFinite(raw.roundsStarted)
                ? Math.max(0, Math.floor(raw.roundsStarted))
                : 0;
            const maxGoalRounds = typeof raw.maxGoalRounds === 'number' && Number.isFinite(raw.maxGoalRounds)
                ? Math.max(1, Math.floor(raw.maxGoalRounds))
                : 1;
            const current = {
                id: raw.id,
                objectiveFingerprint: goalObjectiveFingerprint(raw.objective),
                phase,
                roundsStarted,
                maxGoalRounds,
            };
            return { installed: true, known: true, current };
        }
        catch (error) {
            this.warnOnce('goal:get', `dsh-workplan: 读取 DSH 目标失败（不据此改动目标）：${error instanceof Error ? error.message : String(error)}`);
            return { installed: true, known: false };
        }
    }
    read(agent) {
        const planMode = this.readPlanMode(agent);
        const goal = this.readGoal(agent);
        return resolveDshAuthority({ planMode, goal });
    }
}
