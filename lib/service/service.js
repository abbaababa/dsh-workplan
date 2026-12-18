import { classifyErrorCode, isAuthOrSetupErrorCode, isPaymentOrQuotaError, toPlainChineseError, WorkplanError, } from '../core/errors.js';
import { isAbsolute, resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { asFactorId, asPlanId, asSessionId } from '../core/ids.js';
import { SCHEMA_VERSION, } from '../core/types.js';
import { authorityContextOf, isTerminalPlan, planProtectionSuspended, } from '../core/authority.js';
import { DshAuthorityBridge } from './authority.js';
import { addUsage, applyPlanBudgetOptions, createBudgetState, emptyUsage, ensureWorkLimits, recordPlanUsage, } from '../economy/ledger.js';
import { applyUserCeiling, budgetHistoryFromPlans, reconcileSmartBudget } from '../economy/smart-budget.js';
import { recordObservedUsage } from '../economy/pricing.js';
import { normalizeReasoningEffort } from '../economy/effort.js';
import { appendPlanEvent } from '../core/events.js';
import { createFoundationState, DEFAULT_FOUNDATION_SETTINGS, mirrorPlanArtifacts, normalizeFoundationSettings, planWorkspaceDir, preparePlanWorkspace, publishPlanDeliverables, recordClarificationDecision, resolveUserModelPolicy, } from '../runtime/foundation.js';
import { captureCatalogSnapshot } from '../runtime/catalog.js';
import { materializeRequirementsReference } from '../verify/context.js';
import { assignClauseCoverage, createLedger, extractAskUserQuestionAnswers, extractChatFollowupEntry, extractPendingQuestionMessage, filterQuestionsForAsking, isTaskSupplementMessage, mergeClarifications, } from '../cognitive/clarification.js';
import { buildDefaultUniversalFactors, buildFactorDiscoveryPrompt, detectAvailableCapabilities, parseFactorDiscoveryJson, } from '../cognitive/factor-discovery.js';
import { buildJointDiscoveryAndPlanPrompt, buildPlannerPrompt, compilePlanDraft, parseJointPlanJson, splitBlockedUnitIntoSteps, } from '../cognitive/planner.js';
import { buildClarificationDecisionPrompt, parseClarificationDecision, } from '../cognitive/understanding.js';
import { buildTaskCharter, sameTaskIdentity } from '../core/charter.js';
import { ChildRunner, sanitizeUnitReport } from '../runtime/child-runner.js';
import { runDeterministicChecks } from '../verify/checks.js';
import { acceptGapsEligibility } from '../verify/quality.js';
import { evaluateCrossSourceLayer, mergeEvidenceLedger } from '../verify/evidence.js';
import { auditStateLabel, isBlockingCriticGap } from '../verify/assertions.js';
import { deriveLivePlanStatus, isVerifiedDelivery, } from '../runtime/status.js';
import { resolveOptionalService, } from '../runtime/host-types.js';
import { callLlmText } from '../runtime/llm-adapter.js';
import { ensureModelReasoningRegistration, } from '../runtime/reasoning-discovery.js';
import { executePlanLoop } from '../runtime/scheduler.js';
import { PlanRevisionConflictError, SETTINGS_DEFAULTS_VERSION, WorkplanStoreV12 } from '../runtime/store.js';
const COMPLEX_SIGNALS = [
    '报告',
    '分析',
    '研究',
    '调研',
    '设计',
    '重构',
    '架构',
    '规划',
    '对比',
    '评估',
    '预测',
    '全维度',
    '全方位',
    '深入',
    'html',
    '方案',
    '系统',
];
function extractMessageText(msg) {
    if (!msg || typeof msg !== 'object')
        return null;
    const rec = msg;
    const role = typeof rec.role === 'string' ? rec.role : typeof rec.kind === 'string' ? rec.kind : '';
    const source = rec.source && typeof rec.source === 'object' ? rec.source : undefined;
    const sourceKind = typeof source?.kind === 'string'
        ? source.kind
        : typeof rec.sourceKind === 'string'
            ? rec.sourceKind
            : '';
    let text = '';
    if (typeof rec.content === 'string') {
        text = rec.content;
    }
    else if (Array.isArray(rec.content)) {
        text = rec.content
            .map((part) => {
            if (typeof part === 'string')
                return part;
            if (part && typeof part === 'object' && typeof part.text === 'string') {
                return String(part.text);
            }
            return '';
        })
            .filter(Boolean)
            .join('\n');
    }
    else if (typeof rec.text === 'string') {
        text = rec.text;
    }
    const clean = text.trim();
    return clean ? { role, text: clean, ...(sourceKind ? { sourceKind } : {}) } : null;
}
/**
 * DSH 会把目标轮次、目标完成、计划模式切换、审批策略变化、运行上下文、技能目录等
 * 以“role=user”的内部消息投进会话。这些不是人类用户写的任务，绝不能用来自动建工作计划。
 * 这里按来源类型和已知控制文本双重识别，同时兼容旧记录/测试替身没有 source 的情况。
 */
const NON_HUMAN_SOURCE_KINDS = new Set([
    'goal',
    'tool-goal',
    'plan-mode',
    'agent-instructions',
    'runtime-context',
    'skill-catalog',
    'time-context',
    'user-approval',
    'model-selection',
    'repeat-tool-reminder',
    'session-reference',
    'system',
    // 后台子代理通知、代理间消息和宿主提醒也以 user 角色投递，但不是人类的新任务。
    // 若让它们进入自动规划，会凭空建计划、花钱，并把旧计划改题。
    'subagent-settled',
    'tool-jobs',
    'agent-message',
    'team-message',
    'todo-reminder',
    'schedule',
    'session-auto-resume',
    'cua-held-inputs',
    'cua-inputs-released',
    'timeline-priority',
    'user-question-reply',
    'plugin-question',
    'plugin-reference',
    'working-directory',
    'tool-registry',
    'action-cards',
    'compact-checkpoint',
    'cordis-host-runner',
]);
export function isHarnessControlMessage(message) {
    if (message.role !== undefined && message.role !== 'user' && message.role !== '')
        return true;
    if (message.sourceKind && NON_HUMAN_SOURCE_KINDS.has(message.sourceKind))
        return true;
    const text = message.text.trim();
    if (/^<(goal_round|goal_complete|system-reminder|available_skills)\b/i.test(text))
        return true;
    if (/^(The user switched this session to plan mode|The user changed the approval policy)/i.test(text)) {
        return true;
    }
    // 兼容旧记录/替身没有 sourceKind 的情况：这两句是 DSH 固定生成的后台通知开头。
    if (/^Background subagent\b/i.test(text))
        return true;
    if (/^background job\b.*\bfinished\b/i.test(text))
        return true;
    if (/^(?:Agent|Subagent)\b[^\n]*\bsent you a message\b/i.test(text))
        return true;
    return false;
}
function parseJsonOrBlocks(raw) {
    if (typeof raw === 'string') {
        try {
            return JSON.parse(raw);
        }
        catch {
            return raw;
        }
    }
    if (Array.isArray(raw)) {
        const texts = raw
            .map((item) => item && typeof item === 'object' && typeof item.text === 'string'
            ? String(item.text)
            : '')
            .filter(Boolean)
            .join('\n');
        if (texts) {
            try {
                return JSON.parse(texts);
            }
            catch {
                return texts;
            }
        }
    }
    return raw;
}
function usageToDelta(usage, requests = 1) {
    if (!usage)
        return null;
    return {
        requests,
        ...(usage.inputTokens !== undefined ? { inputTokens: usage.inputTokens } : {}),
        ...(usage.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {}),
        ...(usage.cacheReadTokens !== undefined ? { cacheReadTokens: usage.cacheReadTokens } : {}),
        ...(usage.cacheWriteTokens !== undefined ? { cacheWriteTokens: usage.cacheWriteTokens } : {}),
    };
}
function requiresUserClarificationFirst(ledger) {
    return /先询问|先问我|先确认|有疑问先问|明确答复后才能开始/.test(ledger.originalTask);
}
export function isComplexTaskText(text, minComplexityScore = 2) {
    const clean = text.trim();
    if (clean.length < 18)
        return false;
    if (/^\/?(help|status|clear|exit|hi|hello|你好|在吗)$/i.test(clean))
        return false;
    let score = 0;
    if (clean.length >= 60)
        score += 1;
    if (clean.length >= 160)
        score += 1;
    if (clean.includes('\n'))
        score += 1;
    const lower = clean.toLowerCase();
    for (const kw of COMPLEX_SIGNALS) {
        if (lower.includes(kw)) {
            score += 1;
            if (score >= minComplexityScore + 1)
                break;
        }
    }
    return score >= minComplexityScore;
}
export function isChildAgent(agent) {
    if (!agent)
        return false;
    const header = agent.session?.header;
    return Boolean(header?.parentSession || header?.origin === 'subagent');
}
export class WorkplanServiceV12 {
    /** 只在制定/重排计划时读取本地历史；不调用模型、不写任何记录。 */
    budgetHistory() {
        try {
            return budgetHistoryFromPlans(this.store.listPlans(false));
        }
        catch {
            return [];
        }
    }
    ctx;
    config;
    store;
    childRunner = new ChildRunner();
    sessionLedgers = new Map();
    handledInputs = new Set();
    runningControllers = new Map();
    askedPluginByPlan = new Set();
    subagentRunToChild = new Map();
    webSearchWarningPlans = new Set();
    /** 仅在内存中的运行等待：{ planId, wait }，按会话存；计划落盘后不保留这些临时进度。 */
    liveWaits = new Map();
    liveWaitListeners = new Set();
    authorityBridge;
    rootUsageHookAvailable = false;
    rootUsageListeners = new Map();
    /** 只在内存中按会话累计根代理本轮原话，等看到工作计划工具调用后再归到该任务，杜绝把闲聊算进去。 */
    rootTurns = new Map();
    disposed = false;
    constructor(ctx, config = {}, storeDir) {
        this.ctx = ctx;
        this.config = config;
        this.authorityBridge = new DshAuthorityBridge(ctx);
        this.store = new WorkplanStoreV12(storeDir ?? config.storeDir);
        if (typeof config.defaultBudgetTokens === 'number' || typeof config.maxConcurrency === 'number') {
            const current = this.store.loadSettings();
            this.store.saveSettings({
                ...current,
                ...(typeof config.defaultBudgetTokens === 'number'
                    ? { defaultBudgetTokens: Math.max(10_000, Math.floor(config.defaultBudgetTokens)) }
                    : {}),
                ...(typeof config.maxConcurrency === 'number'
                    ? { maxConcurrency: Math.max(1, Math.min(6, Math.floor(config.maxConcurrency))) }
                    : {}),
            });
        }
    }
    resolveAgentsRegistry() {
        return resolveOptionalService(this.ctx, 'agents');
    }
    resolveUserQuestions() {
        return resolveOptionalService(this.ctx, 'userQuestions');
    }
    authorityOf(agent) {
        return this.authorityBridge.read(agent);
    }
    liveAgentOf(sessionId) {
        try {
            return this.resolveAgentsRegistry()?.get(sessionId);
        }
        catch {
            return undefined;
        }
    }
    /** 当前会话的 DSH 模式快照；页面只读这一份，不自己猜模式。 */
    authorityForSession(sessionId) {
        const agent = this.liveAgentOf(sessionId);
        return agent ? this.authorityOf(agent) : undefined;
    }
    /**
     * 计算协作记录的唯一入口。只往旧计划上附加可逆说明，不改变它的主状态。
     * 计划模式 > 目标模式；已经冻结的计划不会因为模式退出而自动复活。
     */
    nextCollaboration(plan, decision, now) {
        const current = plan.collaboration;
        const terminal = isTerminalPlan(plan);
        const goal = decision.goal;
        let goalBinding = current?.goal;
        let hold = current?.hold;
        let protectionReleased = current?.protectionReleased === true;
        if (decision.planModeEngaged) {
            protectionReleased = true;
            if (!terminal && hold?.kind !== 'plan-mode') {
                hold = {
                    kind: 'plan-mode',
                    since: now,
                    message: 'DSH 计划模式已接管规划；旧工作计划被冻结，等计划模式结束并得到你的明确确认后才能继续。',
                };
            }
        }
        else if (goalBinding) {
            if (!goal || goal.id !== goalBinding.id) {
                if (terminal)
                    protectionReleased = true;
                else if (hold?.kind !== 'plan-mode') {
                    hold = {
                        kind: 'goal-ended',
                        since: now,
                        message: '这份工作计划所属的 DSH 目标已结束或被替换；旧计划不会自动续跑，需要你确认。',
                    };
                }
            }
            else if (goal.objectiveFingerprint !== goalBinding.objectiveFingerprint) {
                if (terminal)
                    protectionReleased = true;
                else if (hold?.kind !== 'plan-mode') {
                    hold = {
                        kind: 'goal-changed',
                        since: now,
                        message: 'DSH 目标的文字已经被修改，方向可能变了；旧计划不会自动续跑，需要你确认。',
                    };
                }
            }
            else if (goal.phase === 'complete') {
                if (terminal)
                    protectionReleased = true;
                else if (hold?.kind !== 'plan-mode') {
                    hold = {
                        kind: 'goal-ended',
                        since: now,
                        message: 'DSH 目标已经标记完成；剩余步骤不会自动接着跑，需要你确认。',
                    };
                }
            }
            else if (terminal) {
                // 目标仍在进行时，已完成计划只验收了自己这一段，不能再当成文件墙卡住后续轮次。
                protectionReleased = true;
            }
        }
        else if (goal && terminal) {
            protectionReleased = true;
        }
        if (goalBinding && terminal && goal && goal.phase === 'active')
            protectionReleased = true;
        if (!goalBinding && !hold && !protectionReleased)
            return undefined;
        return {
            ...(goalBinding ? { goal: goalBinding } : {}),
            ...(hold ? { hold } : {}),
            ...(protectionReleased ? { protectionReleased: true } : {}),
            updatedAt: now,
        };
    }
    sameCollaboration(left, right) {
        const meaningful = (value) => JSON.stringify({
            goal: value?.goal
                ? {
                    id: value.goal.id,
                    objectiveFingerprint: value.goal.objectiveFingerprint,
                    linkedAt: value.goal.linkedAt,
                }
                : null,
            hold: value?.hold
                ? { kind: value.hold.kind, since: value.hold.since, message: value.hold.message }
                : null,
            protectionReleased: value?.protectionReleased === true,
        });
        return meaningful(left) === meaningful(right);
    }
    /**
     * 在每次步骤边界记录 DSH 是否接管。用磁盘最新版本做 CAS，失败只提示、不打断用户，
     * 也不会覆盖计划执行中的新进度。
     */
    observeAuthority(agent, decision = this.authorityOf(agent)) {
        const plan = this.latestPlanForSession(agent.session.id);
        if (!plan || plan.archived || plan.state === 'cancelled')
            return;
        try {
            const now = Date.now();
            this.store.updatePlan(plan.id, (latest) => {
                if (latest.archived || latest.state === 'cancelled')
                    return null;
                const next = this.nextCollaboration(latest, decision, now);
                if (this.sameCollaboration(latest.collaboration, next))
                    return null;
                return {
                    ...latest,
                    ...(next ? { collaboration: next } : {}),
                    updatedAt: now,
                };
            });
        }
        catch (error) {
            this.ctx.logger?.warn?.(`dsh-workplan: 记录 DSH 协作状态失败（不改变已保存进度）：${error instanceof Error ? error.message : String(error)}`);
        }
    }
    /** 新建/切入目标时绑定；只做只读观察，绝不创建或修改 DSH 目标。 */
    bindPlanToGoal(plan, agent) {
        if (plan.collaboration?.goal)
            return plan;
        const decision = this.authorityOf(agent);
        const goal = decision.goal;
        if (!goal || goal.phase !== 'active')
            return plan;
        return {
            ...plan,
            collaboration: {
                ...(plan.collaboration ?? {}),
                goal: {
                    id: goal.id,
                    objectiveFingerprint: goal.objectiveFingerprint,
                    linkedAt: Date.now(),
                },
                updatedAt: Date.now(),
            },
        };
    }
    /** 目标没改、计划没被模式冻结时才能直接启动；返回的是纯阻断原因，不弹窗。 */
    blindRunBlock(plan, decision) {
        if (!decision.executeAllowed)
            return decision.message || '现在是 DSH 计划模式，插件已自动让路。';
        if (plan.collaboration?.hold)
            return plan.collaboration.hold.message;
        if (decision.planModeHandoff) {
            return 'DSH 计划评审刚刚结束，旧工作计划可能已经过期；需要你确认后才能继续。';
        }
        const binding = plan.collaboration?.goal;
        if (!binding)
            return undefined;
        if (!decision.goal)
            return '这份计划所属的 DSH 目标已经结束或被清空；需要你确认才能继续。';
        if (decision.goal.id !== binding.id) {
            return '这份计划绑定的 DSH 目标已经换成另一个目标；需要你确认才能继续。';
        }
        if (decision.goal.objectiveFingerprint !== binding.objectiveFingerprint) {
            return 'DSH 目标的文字已经被修改；旧计划需要你确认才能继续。';
        }
        if (decision.goal.phase !== 'active') {
            return `DSH 目标当前是“${decision.goal.phase === 'paused' ? '已暂停' : decision.goal.phase === 'blocked' ? '受阻' : '已完成'}”，插件不会绕过目标状态继续执行；请先在 DSH 里推进目标。`;
        }
        return undefined;
    }
    /** 询问渠道是 DSH 原生的；模型只能请求，不能替用户点“继续”。 */
    async askHumanToResume(agent, plan, reason) {
        const questions = this.resolveUserQuestions();
        if (!questions?.ask)
            return false;
        try {
            const answer = await questions.ask({
                agent,
                questions: [
                    {
                        id: 'wp12-resume-after-mode',
                        header: '继续旧工作计划？',
                        question: `这份工作计划《${plan.title}》之前被 DSH 的模式切换暂停了。${reason} ` +
                            '要按这份旧计划继续吗？',
                        options: [
                            { label: '继续这份旧计划', description: '沿用原来的步骤与验收要求继续执行。' },
                            { label: '先不继续', description: '保持暂停，不删除已有进度。' },
                        ],
                    },
                ],
            });
            const item = answer.answers.find((entry) => entry.id === 'wp12-resume-after-mode');
            return item?.selected.length === 1 && item.selected[0] === '继续这份旧计划';
        }
        catch {
            return false;
        }
    }
    /**
     * 用户确认后解除冻结。只在当前确实不再处于计划模式时生效；
     * 目标在此期间又变了会重新评估，绝不复用过期授权。
     */
    confirmAndReleaseHold(agent, planId) {
        const decision = this.authorityOf(agent);
        if (decision.planModeActive)
            return false;
        const now = Date.now();
        let released = false;
        try {
            this.store.updatePlan(planId, (latest) => {
                if (latest.archived || latest.state === 'cancelled' || isTerminalPlan(latest))
                    return null;
                const current = latest.collaboration;
                const goal = decision.goal;
                const goalBinding = goal && goal.phase === 'active'
                    ? {
                        id: goal.id,
                        objectiveFingerprint: goal.objectiveFingerprint,
                        linkedAt: current?.goal?.id === goal.id ? current?.goal?.linkedAt ?? now : now,
                    }
                    : undefined;
                // 人刚确认要继续，就把旧冻结撤掉并恢复默认封条；目标后续完成/更换时再重新评估。
                const next = {
                    ...(goalBinding ? { goal: goalBinding } : {}),
                    updatedAt: now,
                };
                released = true;
                return { ...latest, collaboration: next, updatedAt: now };
            });
            this.observeAuthority(agent);
        }
        catch (error) {
            this.ctx.logger?.warn?.(`dsh-workplan: 解除外部冻结失败，继续保留暂停：${error instanceof Error ? error.message : String(error)}`);
            return false;
        }
        return released;
    }
    /** 自动规划和手动建计划都先问这一句：现在是 DSH 计划模式吗？ */
    planCreationBlock(agent) {
        const decision = this.authorityOf(agent);
        return decision.autoPlanAllowed
            ? undefined
            : decision.message || '现在是 DSH 计划模式，插件不在此时创建工作计划。';
    }
    /**
     * 所有会执行、续跑或重新规划工作计划的入口，在动手前统一调用。
     * 返回 undefined 表示可以动手；返回字符串是给人和模型看的大白话原因。
     */
    async authorizeExecution(agent, planId, via) {
        const decision = this.authorityOf(agent);
        if (!decision.executeAllowed)
            return decision.message || '现在是 DSH 计划模式，插件已自动让路。';
        const plan = planId ? this.store.loadPlan(planId) : this.latestPlanForSession(agent.session.id);
        if (!plan)
            return undefined;
        if (plan.archived || isTerminalPlan(plan))
            return undefined;
        const block = this.blindRunBlock(plan, decision);
        if (!block)
            return undefined;
        // DSH 目标处于暂停/受阻/完成时，不弹确认框绕过目标状态。
        if (decision.goal && decision.goal.phase !== 'active')
            return block;
        if (via === 'web_ui') {
            // 用户自己点了界面上的继续按钮，这本身就是人工确认。
            const released = this.confirmAndReleaseHold(agent, plan.id);
            return released ? undefined : block;
        }
        const accepted = await this.askHumanToResume(agent, plan, block);
        if (!accepted) {
            return '没有收到你的明确确认，旧工作计划继续暂停，已有进度没有丢失。';
        }
        const released = this.confirmAndReleaseHold(agent, plan.id);
        if (!released)
            return '确认时 DSH 模式或目标又发生了变化，本次没有启动；请看清最新状态后再决定。';
        const recheck = this.blindRunBlock(this.store.loadPlan(plan.id) ?? plan, this.authorityOf(agent));
        return recheck;
    }
    resolveCwd(agent) {
        const wd = resolveOptionalService(this.ctx, 'workingDirectory');
        try {
            const fromWd = wd?.get?.(agent.session);
            if (typeof fromWd === 'string' && fromWd.trim())
                return fromWd;
        }
        catch {
            // 兼容尚未挂载 workingDirectory 的场景
        }
        return agent.session.cwd ?? agent.session.header?.cwd ?? process.cwd();
    }
    hasLlmInvoker() {
        return Boolean(this.ctx.llm &&
            (typeof this.ctx.llm.stream === 'function' || typeof this.ctx.llm.complete === 'function'));
    }
    getSettings() {
        return this.store.loadSettings();
    }
    updateSettings(patch) {
        const prev = this.store.loadSettings();
        const prevWallet = prev.walletGuard ?? { enabled: false };
        const patchWallet = patch.walletGuard;
        const walletLimitRaw = patchWallet?.limitUsd;
        const walletLimit = typeof walletLimitRaw === 'number' && Number.isFinite(walletLimitRaw) && walletLimitRaw >= 0.01
            ? Math.round(walletLimitRaw * 100) / 100
            : prevWallet.limitUsd;
        const walletEnabled = patchWallet
            ? patchWallet.enabled === true && walletLimit !== undefined
            : prevWallet.enabled === true && prevWallet.limitUsd !== undefined;
        const walletGuard = {
            enabled: walletEnabled,
            ...(walletLimit !== undefined ? { limitUsd: walletLimit } : {}),
        };
        const nextUsdLimit = typeof patch.usdLimitPerTask === 'number' &&
            Number.isFinite(patch.usdLimitPerTask) &&
            patch.usdLimitPerTask >= 0.01
            ? Math.round(patch.usdLimitPerTask * 100) / 100
            : prev.usdLimitPerTask;
        const next = {
            schemaVersion: prev.schemaVersion,
            defaultsVersion: SETTINGS_DEFAULTS_VERSION,
            defaultBudgetTokens: typeof patch.defaultBudgetTokens === 'number' &&
                Number.isFinite(patch.defaultBudgetTokens) &&
                patch.defaultBudgetTokens >= 10_000
                ? Math.floor(patch.defaultBudgetTokens)
                : prev.defaultBudgetTokens,
            maxConcurrency: typeof patch.maxConcurrency === 'number' && Number.isFinite(patch.maxConcurrency)
                ? Math.max(1, Math.min(6, Math.floor(patch.maxConcurrency)))
                : prev.maxConcurrency,
            clarificationMode: patch.clarificationMode === 'once_fused' ||
                patch.clarificationMode === 'zero_interrupt' ||
                patch.clarificationMode === 'confirm_outline'
                ? patch.clarificationMode
                : prev.clarificationMode,
            effortPolicy: patch.effortPolicy === 'balanced' ||
                patch.effortPolicy === 'ultra_saver' ||
                patch.effortPolicy === 'quality_first'
                ? patch.effortPolicy
                : (prev.effortPolicy ?? 'balanced'),
            auditReviewMode: patch.auditReviewMode === 'always'
                ? 'always'
                : patch.auditReviewMode === 'smart'
                    ? 'smart'
                    : (prev.auditReviewMode ?? 'smart'),
            reasoningAutoRegister: typeof patch.reasoningAutoRegister === 'boolean'
                ? patch.reasoningAutoRegister
                : (prev.reasoningAutoRegister ?? true),
            milestoneMode: patch.milestoneMode === 'auto' || patch.milestoneMode === 'off'
                ? patch.milestoneMode
                : (prev.milestoneMode ?? 'auto'),
            autoBudgetMode: patch.autoBudgetMode === 'smart' || patch.autoBudgetMode === 'milestone' || patch.autoBudgetMode === 'fixed'
                ? patch.autoBudgetMode
                : (prev.autoBudgetMode ?? 'smart'),
            walletGuard,
            sidekick: patch.sidekick
                ? {
                    enabled: Boolean(patch.sidekick.enabled),
                    ...(patch.sidekick.lightModel?.provider && patch.sidekick.lightModel?.model
                        ? { lightModel: patch.sidekick.lightModel }
                        : prev.sidekick.lightModel && patch.sidekick.lightModel === undefined
                            ? { lightModel: prev.sidekick.lightModel }
                            : {}),
                    ...(patch.sidekick.verifyModel?.provider && patch.sidekick.verifyModel?.model
                        ? { verifyModel: patch.sidekick.verifyModel }
                        : prev.sidekick.verifyModel && patch.sidekick.verifyModel === undefined
                            ? { verifyModel: prev.sidekick.verifyModel }
                            : {}),
                }
                : prev.sidekick,
            ...(nextUsdLimit !== undefined ? { usdLimitPerTask: nextUsdLimit } : {}),
            foundation: normalizeFoundationSettings(patch.foundation ?? prev.foundation),
        };
        this.store.saveSettings(next);
        return next;
    }
    availableHostToolNames(scope) {
        if (typeof this.ctx.tools?.getAll === 'function') {
            try {
                return this.ctx.tools
                    .getAll(scope)
                    .map((t) => t?.name)
                    .filter((n) => typeof n === 'string' && n.length > 0 && n !== 'run_code');
            }
            catch {
                // 退回到 listNames 或保守默认
            }
        }
        if (typeof this.ctx.tools?.listNames === 'function') {
            try {
                return [...this.ctx.tools.listNames()].filter((n) => n !== 'run_code');
            }
            catch {
                return ['read_file', 'write_file', 'bash', 'web_search', 'web_fetch'];
            }
        }
        return ['read_file', 'write_file', 'bash', 'web_search', 'web_fetch'];
    }
    primaryModelOf(agent) {
        try {
            const liveModel = agent?.model?.current?.();
            if (liveModel?.provider && liveModel?.model) {
                return { provider: liveModel.provider, model: liveModel.model };
            }
        }
        catch {
            // 忽略异常回落到 session header
        }
        const hdrModel = agent?.session?.header?.model;
        if (hdrModel?.provider && hdrModel?.model) {
            return { provider: hdrModel.provider, model: hdrModel.model };
        }
        return { provider: 'default', model: 'default' };
    }
    /**
     * 只为当前模型补齐 DSH 路由里缺失的、提供方明确支持的推理档位。
     * 通过 DSH 官方设置接口写入，不碰 DSH 内核、不覆盖用户已有声明；任何失败都只降级，不阻断计划。
     */
    async ensureModelReasoning(provider, model) {
        if (!provider || !model || provider === 'default' || model === 'default')
            return undefined;
        try {
            return await ensureModelReasoningRegistration({
                llm: this.ctx.llm,
                settings: resolveOptionalService(this.ctx, 'settingsController'),
                provider,
                model,
                enabled: this.getSettings().reasoningAutoRegister !== false,
                ...(this.ctx.logger !== undefined ? { logger: this.ctx.logger } : {}),
            });
        }
        catch (error) {
            this.ctx.logger?.warn?.(`dsh-workplan: 推理档位自动登记跳过（${provider}/${model}）：${error instanceof Error ? error.message : String(error)}`);
            return undefined;
        }
    }
    /** 诊断工具入口：检查当前 Agent 所用模型的推理档位，并在允许时通过 DSH 官方设置接口补齐。 */
    async refreshModelReasoningForAgent(agent) {
        const primary = this.primaryModelOf(agent);
        const result = await this.ensureModelReasoning(primary.provider, primary.model);
        return {
            provider: primary.provider,
            model: primary.model,
            ...(result !== undefined ? { result } : {}),
        };
    }
    /** 查找当前会话最新的未归档工作计划。 */
    latestPlanForSession(sessionId) {
        const all = this.store.listPlans(false).filter((p) => p.sessionId === sessionId);
        return all[0] ?? null;
    }
    /** 读取 DSH 自己测到的当前对话上下文压力（拿不到就留空，不猜）。 */
    contextPressureOf(plan) {
        try {
            const meter = resolveOptionalService(this.ctx, 'tokenMeter');
            if (!meter?.contextPressure)
                return undefined;
            const session = this.resolveAgentsRegistry()?.get(plan.sessionId)?.session ?? { id: plan.sessionId };
            const pressure = meter.contextPressure(session);
            if (!pressure)
                return undefined;
            const out = {};
            if (typeof pressure.pressureTokens === 'number' &&
                Number.isFinite(pressure.pressureTokens) &&
                pressure.pressureTokens >= 0) {
                out.pressureTokens = pressure.pressureTokens;
            }
            if (typeof pressure.contextWindow === 'number' && Number.isFinite(pressure.contextWindow) && pressure.contextWindow > 0) {
                out.contextWindow = pressure.contextWindow;
            }
            return Object.keys(out).length > 0 ? out : undefined;
        }
        catch {
            return undefined;
        }
    }
    /** 订阅“等什么”的实时变化；SSE 只在等待内容改变时推当前会话的新快照。 */
    onLiveWaitChange(listener) {
        this.liveWaitListeners.add(listener);
        return () => this.liveWaitListeners.delete(listener);
    }
    /** 调度器每进入/离开一个等待点时回报；只影响内存状态，不写计划文件、不涨修订号。 */
    reportLiveWait(planId, sessionId, wait) {
        const current = this.liveWaits.get(sessionId);
        if (wait) {
            this.liveWaits.set(sessionId, { planId, wait });
        }
        else if (current?.planId === planId) {
            this.liveWaits.delete(sessionId);
        }
        else {
            return;
        }
        for (const listener of this.liveWaitListeners) {
            try {
                listener(sessionId);
            }
            catch {
                // 一个订阅方坏了不能影响计划执行或其它订阅方。
            }
        }
    }
    /** 宿主是否成功接上官方会话事件；没接上就如实标为未统计。 */
    noteRootUsageHook(available) {
        this.rootUsageHookAvailable = available;
    }
    /**
     * 只处理当前计划所属根会话的事件：有工作计划工具调用的轮次，才把该轮根代理真实用量记入该计划；
     * 一轮结束时清空缓冲，子任务会话天然被 sessionId 过滤，不会重复计费。
     */
    onRootSessionEvent(sessionId, rawEvent) {
        if (!sessionId || !rawEvent || typeof rawEvent !== 'object')
            return;
        const event = rawEvent;
        if (typeof event.type !== 'string' || !event.data || typeof event.data.turn !== 'number')
            return;
        const turn = event.data.turn;
        let turns = this.rootTurns.get(sessionId);
        if (!turns) {
            turns = new Map();
            this.rootTurns.set(sessionId, turns);
        }
        if (event.type === 'assistant/message') {
            const usage = event.data.usage;
            if (!usage)
                return;
            const delta = usageToDelta(usage, 1);
            if (!delta)
                return;
            let state = turns.get(turn);
            if (!state) {
                state = { marked: false, pending: [] };
                turns.set(turn, state);
            }
            // 先放在本轮缓冲里；调用工具的这句话可能发生在建计划之前，等计划存在或本轮结束再归属。
            state.pending.push(delta);
            if (state.marked && this.latestPlanForSession(sessionId)) {
                const pending = state.pending;
                state.pending = [];
                this.recordRootUsage(sessionId, state.planId, pending);
            }
            return;
        }
        if (event.type === 'tool/call') {
            const name = typeof event.data.name === 'string' ? event.data.name : '';
            if (!name.startsWith('dsh_workplan_'))
                return;
            let state = turns.get(turn);
            if (!state) {
                state = { marked: false, pending: [] };
                turns.set(turn, state);
            }
            if (!state.marked)
                state.marked = true;
            return;
        }
        if (event.type === 'turn/end') {
            const state = turns.get(turn);
            if (state?.marked && state.pending.length > 0) {
                this.recordRootUsage(sessionId, state.planId, state.pending);
            }
            turns.delete(turn);
            if (turns.size === 0)
                this.rootTurns.delete(sessionId);
        }
    }
    recordRootUsage(sessionId, _planId, deltas) {
        // 以记录时的最新计划为准：调用工具的这句话发生在建计划之前，等工具结果回来才知道要记给哪份计划。
        const id = this.latestPlanForSession(sessionId)?.id;
        if (!id)
            return;
        for (const delta of deltas) {
            this.store.updatePlan(id, (latest) => {
                if (latest.sessionId !== sessionId || latest.archived)
                    return null;
                const next = recordPlanUsage(latest, delta);
                return {
                    ...next,
                    rootUsage: addUsage(latest.rootUsage ?? emptyUsage(), {
                        requests: delta.requests ?? 1,
                        ...(delta.inputTokens !== undefined ? { inputTokens: delta.inputTokens } : {}),
                        ...(delta.outputTokens !== undefined ? { outputTokens: delta.outputTokens } : {}),
                        ...(delta.cacheReadTokens !== undefined ? { cacheReadTokens: delta.cacheReadTokens } : {}),
                        ...(delta.cacheWriteTokens !== undefined ? { cacheWriteTokens: delta.cacheWriteTokens } : {}),
                    }),
                    rootUsageStatus: 'observed',
                };
            });
        }
    }
    /** 单一权威状态快照：工具、主面板和会话底部条都读这一份派生结果。 */
    liveStatus(plan) {
        const entry = this.liveWaits.get(plan.sessionId);
        const wait = entry?.planId === plan.id ? entry.wait : undefined;
        const status = deriveLivePlanStatus(plan, this.contextPressureOf(plan), Date.now(), wait);
        // 进程重启后磁盘上可能留着 running，但内存里没有对应执行器。此时若继续报告
        // “执行中”，界面只给暂停/取消，永远等不到结束。只在已过短保护窗且确无本地
        // 控制器时把它呈现为可继续的暂停状态（不直接改写磁盘上的历史状态）。
        if (this.isOrphanedRunning(plan)) {
            const actions = ['resume', 'replan', 'cancel', 'archive', 'budget'];
            if (typeof plan.budget.usdLimit === 'number')
                actions.push('disable_usd_limit');
            return {
                ...status,
                phase: 'paused',
                statusLabel: '已暂停',
                latestReason: '上一轮执行被中断或程序已重启，磁盘进度仍在且当前无人执行；点继续即可从断点恢复。',
                allowedActions: actions,
            };
        }
        return status;
    }
    isOrphanedRunning(plan) {
        return plan.state === 'running' && !this.runningControllers.has(plan.id) && Date.now() - plan.updatedAt > 1000;
    }
    liveStatusForSession(sessionId) {
        const plan = this.latestPlanForSession(sessionId);
        if (!plan)
            return null;
        return { plan, status: this.liveStatus(plan) };
    }
    detail(planId) {
        const plan = this.store.loadPlan(planId);
        if (!plan)
            return null;
        const online = Boolean(this.resolveAgentsRegistry()?.get(plan.sessionId));
        return { ...plan, sessionOnline: online };
    }
    listWithLiveness() {
        const agents = this.resolveAgentsRegistry();
        return this.store.listPlans(false).map((p) => ({
            ...p,
            sessionOnline: Boolean(agents?.get(p.sessionId)),
        }));
    }
    readArtifact(planId, relPath) {
        const plan = this.store.loadPlan(planId);
        if (!plan)
            return { ok: false, error: '找不到对应的工作计划' };
        return this.store.readWorkspaceArtifact(plan, relPath);
    }
    notice(sessionId) {
        if (!sessionId)
            return '';
        const plan = this.latestPlanForSession(sessionId);
        const agent = this.liveAgentOf(sessionId);
        const decision = agent ? this.authorityOf(agent) : undefined;
        if (decision && !decision.executeAllowed) {
            const frozen = plan && !isTerminalPlan(plan) ? '旧工作计划已冻结，不会自己运行。' : '';
            return `【dsh-workplan】${decision.headline}。${decision.message}${frozen}`;
        }
        if (!plan) {
            return decision?.message
                ? `【dsh-workplan】${decision.headline}。${decision.message}`
                : '';
        }
        if (plan.collaboration?.hold) {
            return (`【dsh-workplan】${decision?.headline ?? 'DSH 路线发生变化'}。` +
                `${plan.collaboration.hold.message} 当前计划《${plan.title}》不会被自动执行；只有你明确确认后才会继续。`);
        }
        if (decision?.planModeHandoff) {
            return `【dsh-workplan】${decision.message}`;
        }
        const done = plan.units.filter((u) => u.state === 'done').length;
        const total = plan.units.length;
        const goalManaged = Boolean(decision?.goalPresent);
        const askFirstPending = (plan.state === 'ready' || plan.state === 'awaiting_clarification') &&
            requiresUserClarificationFirst(plan.ledger) &&
            plan.ledger.entries.length === 0;
        const stateLabel = askFirstPending
            ? '用户要求先问清楚再开始：请先调用 ask_user_question 一次性问清关键问题；用户回答后插件会自动无损融合，再调用一次 dsh_workplan_run 开始执行'
            : plan.state === 'ready'
                ? goalManaged
                    ? '已按融合需求与全维度要素拆解就绪；只有在当前 DSH 目标轮次确实需要时才调用一次 dsh_workplan_run，这段计划完成不代表目标完成'
                    : '已按融合需求与全维度要素拆解就绪，请调用 dsh_workplan_run 开始执行并等待交付'
                : plan.state === 'awaiting_clarification'
                    ? '等待用户回答补充问题后即可自动融合开工'
                    : plan.state === 'running'
                        ? `正在推进中（已完成 ${done}/${total} 步）`
                        : plan.state === 'paused_budget'
                            ? '已达到 token 工作额度并暂停，请提醒用户确认是否加工作额度或缩小范围'
                            : plan.state === 'done'
                                ? goalManaged
                                    ? `当前这一段步骤已完成，终审状态：${auditStateLabel(plan.criticReport?.auditState)}；请如实说明这只是目标中的当前一段，不要替 DSH 宣布整个目标完成，也不要再全文 read 大型成品文件`
                                    : `步骤已完成，终审状态：${auditStateLabel(plan.criticReport?.auditState)}；请依据返回摘要如实汇报（若为“仅结构核对”或“未验证”必须说明）并调用 present 展示成品文件，切勿再全文 read 大型成品文件`
                                : plan.state === 'blocked'
                                    ? '有步骤受阻，等待查看或重试'
                                    : '已暂停';
        return (`【工作计划 ${plan.id}】${plan.title}｜状态：${stateLabel}（${done}/${total} 步，已用 ${plan.usage.billedTokens} 额度 / 上限 ${plan.budget.limitTokens}）。` +
            (goalManaged && decision?.message ? ` ${decision.message}` : ''));
    }
    onAgentCreated(payload) {
        const agent = payload.agent;
        const hostTools = this.availableHostToolNames(agent);
        const isManagedChild = this.childRunner.onAgentCreated(agent, hostTools);
        if (!isManagedChild && !isChildAgent(agent) && agent.ctx && typeof agent.ctx.on === 'function') {
            try {
                this.rootUsageListeners.get(agent.id)?.();
                const dispose = agent.ctx.on('session/event', (session, event) => {
                    const id = session && typeof session === 'object' && typeof session.id === 'string'
                        ? session.id
                        : agent.session?.id;
                    if (id)
                        this.onRootSessionEvent(id, event);
                });
                if (typeof dispose === 'function')
                    this.rootUsageListeners.set(agent.id, dispose);
                this.noteRootUsageHook(typeof dispose === 'function');
            }
            catch {
                this.noteRootUsageHook(false);
            }
        }
        if (!isManagedChild && !isChildAgent(agent) && typeof agent.ctx?.tools?.restrict === 'function') {
            try {
                agent.ctx.tools.restrict({ deny: ['dsh_workplan_report'] });
            }
            catch {
                // 兼容无 restrict 的旧宿主/替身
            }
        }
    }
    onAgentDisposed(payload) {
        const id = payload.agent.id;
        const disposeRootUsage = this.rootUsageListeners.get(id);
        if (disposeRootUsage) {
            try {
                disposeRootUsage();
            }
            catch { /* 监听释放不能拖垮暂停保存 */ }
            this.rootUsageListeners.delete(id);
        }
        // DSH 在子代理回合结束后会进入空闲休眠触发 agent/disposed；
        // 此时只释放瞬时内存句柄，绝不注销工牌绑定，保证热唤醒后能继续交卷！
        if (this.childRunner.getBinding(id)) {
            this.childRunner.onAgentDisposed(id);
        }
    }
    onSubagentStart(info) {
        this.subagentRunToChild.set(info.id, info.id);
    }
    onSubagentEnd(info) {
        const childId = this.subagentRunToChild.get(info.id) ?? info.id;
        this.subagentRunToChild.delete(info.id);
        this.childRunner.onSubagentEnd(info);
        const binding = this.childRunner.getBinding(childId);
        if (!binding)
            return;
        const delta = this.childRunner.measureIncrementalUsage(this.ctx, childId, info.usage);
        if (!delta)
            return;
        recordObservedUsage(binding.model, delta);
        // 统一走 CAS 更新：不再绕过计划修订号直接覆盖。这样即使界面/调度同时保存，
        // 本次增量用量也会落在最新计划上，而不是被旧快照盖掉。
        const persistUsage = (remainingRetries) => {
            try {
                this.store.updatePlan(binding.planId, (latest) => recordPlanUsage(latest, delta, binding.unitId));
            }
            catch (error) {
                if (remainingRetries > 0) {
                    // 极端并发写盘冲突时稍后把同一笔增量补写到最新版本；子会话的用量水位已前进，
                    // 这里只能补写原增量，不能再重复计量。
                    setTimeout(() => persistUsage(remainingRetries - 1), 800);
                    return;
                }
                this.ctx.logger?.warn?.(`dsh-workplan: 子代理用量入账失败（重试后仍冲突，已保留原进度，不静默覆盖新状态）: ${String(error)}`);
            }
        };
        persistUsage(2);
    }
    /**
     * 监听工具返回结果：
     * 1. 子代理工具返回实时送入“零新信息熵止损监测器”，并在 web_search 402 时写入一次通俗提醒；
     * 2. 主代理 `ask_user_question` 回答实时无损融合进需求总账。
     */
    onToolResult(exec, result) {
        if (exec.agent) {
            const childBinding = this.childRunner.getBinding(exec.agent.id) ??
                this.childRunner.getBinding(exec.agent.session.id);
            if (childBinding) {
                const rawPayload = result.output ?? result.value ?? result.details ?? result.content;
                const text = typeof rawPayload === 'string' ? rawPayload : JSON.stringify(rawPayload ?? '');
                const rawArgs = exec.args ?? exec.arguments;
                this.childRunner.recordChildToolActivity({
                    childId: childBinding.childId,
                    toolName: exec.name,
                    ...(rawArgs && typeof rawArgs === 'object' ? { args: rawArgs } : {}),
                    isError: Boolean(result.isError || result.ok === false),
                    outputText: text,
                });
                if (exec.name === 'web_search' &&
                    !this.webSearchWarningPlans.has(childBinding.planId) &&
                    isPaymentOrQuotaError(text)) {
                    this.webSearchWarningPlans.add(childBinding.planId);
                    const plan = this.store.loadPlan(childBinding.planId);
                    if (plan) {
                        this.store.savePlan(appendPlanEvent(plan, 'throttled', '提示：网页搜索接口余额不足（402），子步骤已自动改用直连公开网页抓取继续推进；如需全网搜索可在 DSH 设置里切换免费搜索源。', { operator: 'plugin', reason: 'web_search 402' }));
                    }
                }
                return;
            }
        }
        if (exec.name !== 'ask_user_question' || !exec.agent)
            return;
        const sessionId = exec.agent.session.id;
        const rawArgs = exec.args ?? exec.arguments;
        const rawPayload = result.output ?? result.value ?? result.details ?? result.content;
        const parsedPayload = parseJsonOrBlocks(rawPayload);
        const answers = extractAskUserQuestionAnswers(rawArgs, parsedPayload);
        if (answers.length === 0)
            return;
        this.ingestClarifications(sessionId, answers);
    }
    /** 把“为什么问/为什么没问”的判定写进计划地基日志（只记录，不改变是否询问）。 */
    attachClarificationDecision(plan, decision) {
        const foundation = plan.foundation;
        if (!foundation || !foundation.switches.clarificationDecisionLog || !decision)
            return plan;
        const next = recordClarificationDecision(foundation, decision);
        return next ? { ...plan, foundation: next } : plan;
    }
    ingestClarifications(sessionId, entries) {
        const existingPlan = this.latestPlanForSession(sessionId);
        const currentLedger = this.sessionLedgers.get(sessionId) ??
            existingPlan?.ledger ??
            createLedger('');
        const merged = mergeClarifications(currentLedger, entries);
        this.sessionLedgers.set(sessionId, merged);
        const answeredDecision = {
            id: `cd-${Date.now().toString(36)}`,
            at: Date.now(),
            decision: 'answered',
            topics: entries.map((e) => e.topicKey),
            reason: '已从 DSH 现有提问渠道收到用户回答并无损融合进需求总账，不重复询问已答话题。',
            assumptions: [],
            operator: 'user-answer',
        };
        // 若计划已建但还没正式开跑（或处于等确认态），保留已发现要素与已编译版本标记，供执行前用融合总账重规划；
        // 若计划此前受阻，同样同步保存融合后的总账（不丢任何用户补充）。
        if (existingPlan &&
            (existingPlan.state === 'draft' ||
                existingPlan.state === 'ready' ||
                existingPlan.state === 'awaiting_clarification')) {
            const regenerated = this.attachClarificationDecision(this.recompilePlanWithLedger(existingPlan, merged), answeredDecision);
            this.store.savePlan(regenerated);
        }
        else if (existingPlan &&
            existingPlan.state !== 'done' &&
            existingPlan.state !== 'done_with_gaps' &&
            existingPlan.state !== 'cancelled') {
            // 执行中/暂停/受阻时收到新回答或补充：不能再静默丢弃。
            // 用 CAS 把新需求合并进最新计划总账；尚未开始的步骤与终审会按新要求执行，已完成的步骤保留。
            try {
                let latestMerged = merged;
                this.store.updatePlan(existingPlan.id, (latest) => {
                    if (latest.archived ||
                        latest.state === 'done' ||
                        latest.state === 'done_with_gaps' ||
                        latest.state === 'cancelled') {
                        return null;
                    }
                    latestMerged = mergeClarifications(latest.ledger, entries);
                    this.sessionLedgers.set(sessionId, latestMerged);
                    return this.attachClarificationDecision(appendPlanEvent({ ...latest, ledger: latestMerged, charter: buildTaskCharter(latestMerged) }, 'clarified', `已将用户新的补充无损记录进需求总账（第 ${latestMerged.revision} 版）；尚未开始的步骤与终审会按新要求执行，已完成步骤保留`, { operator: 'user-answer', reason: '计划执行中/暂停/受阻时收到用户补充' }), answeredDecision);
                });
                this.sessionLedgers.set(sessionId, latestMerged);
            }
            catch (error) {
                this.ctx.logger?.warn?.(`dsh-workplan: 暂停/执行中的计划未能把用户补充写入文件，已先保存在内存并保留现场，请在恢复前重试: ${String(error)}`);
            }
        }
        return merged;
    }
    recompilePlanWithLedger(existing, mergedLedger) {
        const now = Date.now();
        // 若原先是「先问我」0-Token 轻量占位草稿，收到回答后切回 ready（保留 compiledLedgerRevision=0 触发一次完整联合深度规划）
        if (existing.units.length === 0 && existing.state === 'awaiting_clarification') {
            return appendPlanEvent({
                ...existing,
                state: 'ready',
                ledger: mergedLedger,
                charter: buildTaskCharter(mergedLedger),
                compiledLedgerRevision: 0,
                pendingQuestions: [],
            }, 'clarified', `已无损融合你的补充回答（第 ${mergedLedger.revision} 版），即将开始一次性全维度深度拆解`, { operator: 'user-answer' });
        }
        // 若已有大模型拆好的精细子步骤，保留原拆解结构与要素，仅同步需求总账并等待执行前重刷新
        if (existing.units.length > 0) {
            const clauseUnits = new Map();
            for (const u of existing.units) {
                for (const cid of u.spec.clauseIds) {
                    const arr = clauseUnits.get(cid) ?? [];
                    arr.push(u.spec.id);
                    clauseUnits.set(cid, arr);
                }
            }
            const nextLedger = assignClauseCoverage(mergedLedger, clauseUnits);
            return appendPlanEvent({
                ...existing,
                state: existing.state === 'awaiting_clarification' ? 'ready' : existing.state,
                ledger: nextLedger,
                charter: buildTaskCharter(nextLedger),
                compiledLedgerRevision: existing.compiledLedgerRevision ?? 0,
                pendingQuestions: [],
            }, 'clarified', `已将用户新回答无损融合进需求总账（第 ${nextLedger.revision} 版）并保留既有步骤`, { operator: 'user-answer' });
        }
        const settings = this.getSettings();
        const preservedFactors = existing.factors.length > 0
            ? existing.factors
            : buildDefaultUniversalFactors(mergedLedger, existing.availableCapabilities).factors;
        const compiled = compilePlanDraft({
            planId: existing.id,
            sessionId: existing.sessionId,
            cwd: existing.cwd,
            ledger: mergedLedger,
            factors: preservedFactors,
            availableCapabilities: existing.availableCapabilities,
            settings,
            title: existing.title,
            budgetHistory: this.budgetHistory(),
        });
        return appendPlanEvent({
            ...compiled,
            compiledLedgerRevision: existing.compiledLedgerRevision ?? 0,
            budget: existing.budget,
            usage: existing.usage,
            events: existing.events,
            createdAt: existing.createdAt,
            ...(existing.foundation ? { foundation: existing.foundation } : {}),
        }, 'clarified', `已将用户新回答无损融合进需求总账（第 ${mergedLedger.revision} 版）并更新执行方案`, { operator: 'user-answer' });
    }
    /** 为明确要求“先问我再开始”的任务建立 0 Token 待澄清占位计划，避免提问前白跑一轮规划。 */
    async createClarificationPlaceholderPlan(params) {
        const now = Date.now();
        const sessionId = params.agent.session.id;
        const cwd = this.resolveCwd(params.agent);
        const settings = this.getSettings();
        const hostTools = this.availableHostToolNames(params.agent);
        const availableCapabilities = detectAvailableCapabilities(hostTools);
        const primary = this.primaryModelOf(params.agent);
        const ledger = createLedger(params.taskText);
        this.sessionLedgers.set(sessionId, ledger);
        const title = ledger.originalTask.replace(/\s+/g, ' ').trim().slice(0, 44) || '待澄清复杂任务';
        const foundationSettings = normalizeFoundationSettings(settings.foundation);
        const reasoning = await this.ensureModelReasoning(primary.provider, primary.model);
        const userPolicy = foundationSettings.userModelPolicy
            ? await resolveUserModelPolicy(params.agent, this.ctx.llm, {
                ...(reasoning?.defaultEffort !== undefined ? { providerDefaultEffort: reasoning.defaultEffort } : {}),
            })
            : undefined;
        const planId = asPlanId(`wp12-${now.toString(36).slice(-6)}`);
        const foundation = createFoundationState({
            settings: foundationSettings,
            storeRootDir: this.store.rootDir,
            planId,
            ...(userPolicy ? { userModelPolicy: userPolicy } : {}),
            prepareWorkspace: foundationSettings.planIsolation !== 'off',
        });
        const placeholder = {
            schemaVersion: SCHEMA_VERSION,
            id: planId,
            sessionId: asSessionId(sessionId),
            cwd: foundationSettings.planIsolation === 'isolated' && foundation.workspaceDir
                ? foundation.workspaceDir
                : cwd,
            title,
            state: 'awaiting_clarification',
            decompositionRationale: '你要求先问清楚再动手，插件已省下提前规划额度；等你回答完问题再一次性深度拆解。',
            availableCapabilities,
            ledger,
            charter: buildTaskCharter(ledger),
            compiledLedgerRevision: 0,
            factors: [],
            contract: { sharedFiles: [], namingRules: [] },
            blackboard: [],
            units: [],
            budget: createBudgetState(settings.defaultBudgetTokens),
            usage: emptyUsage(),
            pendingQuestions: [],
            events: [
                {
                    timestamp: now,
                    kind: 'created',
                    text: '已建立 0 额度待澄清占位草稿，等你回答主对话问题后再开始全维度拆解',
                },
            ],
            foundation: {
                ...foundation,
                clarificationLog: [
                    {
                        id: `cd-${now.toString(36)}`,
                        at: now,
                        decision: 'asked',
                        topics: ['先问我再开始'],
                        reason: '你在任务里明确要求先问清楚再开始，因此先建立待澄清占位草稿、不提前消耗规划额度。',
                        fourConditions: {
                            changesApproachCostOrRisk: true,
                            cannotSelfResolve: true,
                            onlyUserCanDecide: true,
                            worthAsking: true,
                        },
                        assumptions: [],
                        operator: 'plugin',
                    },
                ],
            },
            createdAt: now,
            updatedAt: now,
            archived: false,
        };
        const bound = this.bindPlanToGoal(placeholder, params.agent);
        this.store.savePlan(bound);
        return bound;
    }
    /**
     * 根代理每步前拦截：
     * 1. 捕获 `answer_to_pending_question` 异步补答和聊天追问；
     * 2. 自动对复杂任务完成【融合需求 + 第一性原理全景维度扫描 + 3～8 步高内聚规划】；
     * 3. 严格防毒害：若首次规划因 401/鉴权或网络报错失败，绝不写入残废计划，也不把消息标为已处理！
     */
    async onPreStep(payload, next) {
        if (this.disposed) {
            return next();
        }
        if (isChildAgent(payload.agent)) {
            try {
                // 每个子任务步骤开始前再核一次工具门禁：DSH 的联网工具可能在子代理创建之后才就绪，
                // 这里把父代理真实可继承的新工具补进白名单；已经是正确白名单时不做任何改动。
                this.childRunner.refreshChildToolGate(payload.agent, this.ctx);
            }
            catch {
                // 兼容没有工具注册表的老宿主/测试替身；刷新失败不阻断正在执行的步骤。
            }
            return next();
        }
        const sessionId = payload.agent.session.id;
        // 每次步骤边界先看一眼 DSH：计划模式和目标的权威高于插件自己的自动规划。
        const decision = this.authorityOf(payload.agent);
        this.observeAuthority(payload.agent, decision);
        const messages = payload.messages ?? payload.agent.session.messages ?? [];
        const userMessages = messages
            .map(extractMessageText)
            .filter((m) => m !== null &&
            (m.role === 'user' || m.role === '') &&
            !isHarnessControlMessage(m));
        const latestUser = userMessages[userMessages.length - 1];
        if (latestUser) {
            const pendingEntries = extractPendingQuestionMessage(latestUser.text);
            if (pendingEntries.length > 0) {
                this.ingestClarifications(sessionId, pendingEntries);
                return next();
            }
            if (!decision.autoPlanAllowed) {
                // 计划模式的任务文字不能被插件当成自己的新任务；这里不标记已读，只让 DSH 自己处理。
                return next();
            }
            const dedupKey = `${sessionId}:${userMessages.length}:${latestUser.text.slice(0, 80)}`;
            if (!this.handledInputs.has(dedupKey)) {
                const activePlan = this.latestPlanForSession(sessionId);
                const terminalPlan = activePlan && (activePlan.state === 'done' || activePlan.state === 'done_with_gaps' || activePlan.state === 'cancelled');
                if (activePlan &&
                    !terminalPlan &&
                    (activePlan.state === 'draft' ||
                        activePlan.state === 'ready' ||
                        activePlan.state === 'awaiting_clarification') &&
                    activePlan.ledger.originalTask !== latestUser.text) {
                    const waitingForAnswer = activePlan.state === 'awaiting_clarification' || activePlan.pendingQuestions.length > 0;
                    // 仅等待回答/明确补充任务要求时吸收聊天内容；'继续'、'先压缩再继续'、
                    // '重启完成' 等过程指令绝不能改写任务合同。
                    if (waitingForAnswer || isTaskSupplementMessage(latestUser.text)) {
                        const followup = extractChatFollowupEntry(latestUser.text, String(userMessages.length));
                        if (followup) {
                            this.ingestClarifications(sessionId, [followup]);
                            this.handledInputs.add(dedupKey);
                        }
                    }
                    return next();
                }
                // 计划处于执行中/暂停/受阻时，用户发来的真实补充不能再被静默丢掉。
                // 先无损记进需求总账；尚未开始的步骤与终审会按新要求执行，已完成的步骤保留。
                if (activePlan &&
                    !terminalPlan &&
                    activePlan.ledger.originalTask !== latestUser.text &&
                    (activePlan.state === 'running' ||
                        activePlan.state === 'paused_user' ||
                        activePlan.state === 'paused_budget' ||
                        activePlan.state === 'blocked')) {
                    const waitingForAnswer = activePlan.pendingQuestions.length > 0;
                    if (waitingForAnswer || isTaskSupplementMessage(latestUser.text)) {
                        const followup = extractChatFollowupEntry(latestUser.text, String(userMessages.length));
                        if (followup) {
                            this.ingestClarifications(sessionId, [followup]);
                            this.handledInputs.add(dedupKey);
                        }
                    }
                    return next();
                }
                if ((!activePlan || terminalPlan) && isComplexTaskText(latestUser.text, this.config.minComplexityScore ?? 2)) {
                    const previewLedger = createLedger(latestUser.text);
                    const storedClarifications = this.sessionLedgers.get(sessionId);
                    const hasStoredClarifications = Boolean(storedClarifications &&
                        storedClarifications.entries.length > 0 &&
                        sameTaskIdentity(storedClarifications.originalTask, latestUser.text));
                    if (requiresUserClarificationFirst(previewLedger) && !hasStoredClarifications) {
                        await this.createClarificationPlaceholderPlan({
                            agent: payload.agent,
                            taskText: latestUser.text,
                        });
                        this.handledInputs.add(dedupKey);
                        return next();
                    }
                    try {
                        await this.createOrRefreshPlan({
                            agent: payload.agent,
                            taskText: latestUser.text,
                        });
                        // 仅在真正成功建完可用计划后才标记已处理；401/鉴权失败时绝不拉黑！
                        this.handledInputs.add(dedupKey);
                    }
                    catch (error) {
                        const code = classifyErrorCode(error);
                        if (!isAuthOrSetupErrorCode(code)) {
                            this.ctx.logger?.warn?.(`dsh-workplan auto-plan skipped cleanly: ${String(error)}`);
                        }
                    }
                }
            }
        }
        return next();
    }
    /**
     * 统一全流程规划入口（工具 `dsh_workplan_plan` 与自动规划共用）。
     */
    async createOrRefreshPlan(params) {
        const sessionId = params.agent.session.id;
        const cwd = this.resolveCwd(params.agent);
        const settings = this.getSettings();
        const hostTools = this.availableHostToolNames(params.agent);
        const availableCapabilities = detectAvailableCapabilities(hostTools);
        const primary = this.primaryModelOf(params.agent);
        const foundationSettings = normalizeFoundationSettings(settings.foundation);
        const reasoning = await this.ensureModelReasoning(primary.provider, primary.model);
        const userPolicy = foundationSettings.userModelPolicy
            ? await resolveUserModelPolicy(params.agent, this.ctx.llm, {
                ...(reasoning?.defaultEffort !== undefined ? { providerDefaultEffort: reasoning.defaultEffort } : {}),
            })
            : undefined;
        const catalogSnapshot = await captureCatalogSnapshot(this.ctx.llm, {
            provider: primary.provider,
            model: primary.model,
        });
        const planEffort = userPolicy?.mainEffort
            ? normalizeReasoningEffort(userPolicy.mainEffort, 'medium')
            : 'medium';
        const storedLedger = this.sessionLedgers.get(sessionId);
        // 上一题的题干与回答不能变成下一题的默认标准。只有同一道题（或还没填入题干的占位）才继承。
        const existingLedger = storedLedger && (storedLedger.originalTask === '' || sameTaskIdentity(storedLedger.originalTask, params.taskText))
            ? storedLedger
            : undefined;
        if (!existingLedger)
            this.sessionLedgers.delete(sessionId);
        const sessionLatest = this.latestPlanForSession(sessionId);
        const explicitExisting = params.existingPlan && sameTaskIdentity(params.existingPlan.ledger.originalTask, params.taskText)
            ? params.existingPlan
            : undefined;
        const targetExistingPlan = explicitExisting ??
            (sessionLatest && sessionLatest.units.length === 0 && sameTaskIdentity(sessionLatest.ledger.originalTask, params.taskText)
                ? sessionLatest
                : undefined);
        const baseLedger = existingLedger && existingLedger.originalTask.length > 0
            ? existingLedger
            : createLedger(params.taskText);
        let fusedLedger = existingLedger && existingLedger.originalTask === ''
            ? { ...createLedger(params.taskText), entries: existingLedger.entries, answeredTopics: existingLedger.answeredTopics }
            : baseLedger;
        this.sessionLedgers.set(sessionId, fusedLedger);
        // 1) 优先一次联合深度规划（1次请求同时产出全维度要素 + 高内聚自适应拆解 + 逐子任务复杂度打分与推理选档）
        //    若弱模型只返回了要素或只返回了部分字段，再平滑回落到两段式兜底，兼顾极限省 Token 与高成功率。
        let title = '';
        let decompositionRationale;
        let factors = buildDefaultUniversalFactors(fusedLedger, availableCapabilities).factors;
        let parsedUnits;
        let parsedContract;
        let rawPlannerJson;
        const collectedDeltas = [];
        const userQuestions = this.resolveUserQuestions();
        const preDecisions = [];
        // 批次4：理解与征询正式启用——在完整规划前让模型按四条条件判断是否需要先问用户。
        // 只在“没有历史回答/不是重排已有草稿/没有显式提议问题/未设零打扰模式”时探测；
        // 探测失败或不返回合法判定时不阻塞旧流程（后续仍会记录默认 not_asked）。
        if (this.hasLlmInvoker() &&
            this.ctx.llm &&
            userQuestions?.ask &&
            settings.clarificationMode !== 'zero_interrupt' &&
            params.existingPlan === undefined &&
            targetExistingPlan === undefined &&
            (params.proposedQuestions?.length ?? 0) === 0 &&
            fusedLedger.entries.length === 0 &&
            fusedLedger.answeredTopics.length === 0) {
            try {
                const probeResp = await callLlmText(this.ctx.llm, {
                    provider: primary.provider,
                    model: primary.model,
                    prompt: buildClarificationDecisionPrompt({
                        ledger: fusedLedger,
                        availableCapabilities,
                        ...(userPolicy?.mainEffort ? { effortLabel: userPolicy.mainEffort } : {}),
                    }),
                    maxTokens: 2048,
                    reasoningEffort: planEffort,
                    purpose: 'workplan-clarification-probe',
                });
                const probeDelta = usageToDelta(probeResp.usage, 1);
                if (probeDelta)
                    collectedDeltas.push(probeDelta);
                const probe = parseClarificationDecision(probeResp.text);
                if (probe.parsed) {
                    if (probe.needsAsk && probe.questions.length > 0) {
                        preDecisions.push({
                            id: `cd-${Date.now().toString(36)}`,
                            at: Date.now(),
                            decision: 'asked',
                            topics: probe.questions.map((q) => q.topicKey),
                            reason: probe.reason ||
                                '理解后判断存在会改变做法/结果/费用/风险、只能由你决定的关键问题，按先问再规划处理。',
                            fourConditions: {
                                changesApproachCostOrRisk: true,
                                cannotSelfResolve: true,
                                onlyUserCanDecide: true,
                                worthAsking: true,
                            },
                            assumptions: probe.assumptions,
                            linkedQuestionIds: probe.questions.map((q) => q.id),
                            operator: 'plugin',
                        });
                        try {
                            const response = await userQuestions.ask({
                                agent: params.agent,
                                questions: probe.questions.map((q) => ({
                                    id: q.id,
                                    ...(q.header !== undefined ? { header: q.header } : {}),
                                    question: q.question,
                                    ...(q.multiSelect !== undefined ? { multiSelect: q.multiSelect } : {}),
                                    ...(q.options !== undefined
                                        ? {
                                            options: q.options.map((o) => ({
                                                label: o.label,
                                                ...(o.description !== undefined ? { description: o.description } : {}),
                                            })),
                                        }
                                        : {}),
                                })),
                            });
                            const entries = extractAskUserQuestionAnswers({ questions: probe.questions.map((q) => ({ id: q.id, question: q.question })) }, response).map((e) => ({ ...e, id: `plugin:${e.id}`, source: 'plugin_question' }));
                            if (entries.length > 0) {
                                fusedLedger = mergeClarifications(fusedLedger, entries);
                                this.sessionLedgers.set(sessionId, fusedLedger);
                                const matchedTopics = probe.questions
                                    .filter((q) => entries.some((e) => e.question === q.question ||
                                    e.id.includes(`ask:${q.id}`) ||
                                    e.id.includes(q.id)))
                                    .map((q) => q.topicKey);
                                preDecisions.push({
                                    id: `cd-${Date.now().toString(36)}`,
                                    at: Date.now(),
                                    decision: 'answered',
                                    topics: matchedTopics.length > 0 ? matchedTopics : entries.map((e) => e.topicKey),
                                    reason: '已收到用户对关键问题的回答并无损融合进需求总账，将继续按融合后的需求规划执行。',
                                    assumptions: [],
                                    operator: 'user-answer',
                                });
                            }
                        }
                        catch {
                            // 提问失败不阻塞：已留下的 asked 判定与模型假设可供后续追溯
                        }
                    }
                    else {
                        preDecisions.push({
                            id: `cd-${Date.now().toString(36)}`,
                            at: Date.now(),
                            decision: 'not_asked',
                            topics: [],
                            reason: probe.reason,
                            assumptions: probe.assumptions.length > 0
                                ? probe.assumptions
                                : [
                                    {
                                        assumption: '按任务原文与默认工程约定理解需求，不擅自扩大范围。',
                                        impact: '若本意不同，执行前修改计划即可；已产出内容不会丢失。',
                                        reversible: true,
                                    },
                                ],
                            operator: 'plugin',
                        });
                    }
                }
            }
            catch {
                // 探测失败不阻塞旧流程；后续仍会记录默认 not_asked
            }
        }
        if (this.hasLlmInvoker() && this.ctx.llm) {
            const jointResp = await callLlmText(this.ctx.llm, {
                provider: primary.provider,
                model: primary.model,
                prompt: buildJointDiscoveryAndPlanPrompt(fusedLedger, availableCapabilities, settings.effortPolicy ?? 'balanced'),
                maxTokens: 6144,
                reasoningEffort: planEffort,
                purpose: 'workplan-joint-deep-plan',
            });
            const dJoint = usageToDelta(jointResp.usage, 1);
            if (dJoint)
                collectedDeltas.push(dJoint);
            const joint = parseJointPlanJson(jointResp.text, availableCapabilities);
            if (joint && joint.units.length >= 2 && joint.factors && joint.factors.length >= 2) {
                title = joint.title ?? '';
                decompositionRationale = joint.decompositionRationale;
                factors = joint.factors;
                parsedUnits = joint.units;
                parsedContract = joint.contract;
            }
            else {
                const partialFactors = parseFactorDiscoveryJson(jointResp.text, availableCapabilities);
                if (partialFactors) {
                    title = partialFactors.title;
                    factors = partialFactors.factors;
                }
                else {
                    const factorResp = await callLlmText(this.ctx.llm, {
                        provider: primary.provider,
                        model: primary.model,
                        prompt: buildFactorDiscoveryPrompt(fusedLedger, availableCapabilities),
                        maxTokens: 4096,
                        reasoningEffort: 'low',
                        purpose: 'workplan-factor-discovery',
                    });
                    const d1 = usageToDelta(factorResp.usage, 1);
                    if (d1)
                        collectedDeltas.push(d1);
                    const parsedFactors = parseFactorDiscoveryJson(factorResp.text, availableCapabilities);
                    if (parsedFactors) {
                        title = parsedFactors.title;
                        factors = parsedFactors.factors;
                    }
                }
                const planResp = await callLlmText(this.ctx.llm, {
                    provider: primary.provider,
                    model: primary.model,
                    prompt: buildPlannerPrompt(fusedLedger, factors, availableCapabilities),
                    maxTokens: 6144,
                    reasoningEffort: planEffort,
                    purpose: 'workplan-cohesive-planner',
                });
                const d2 = usageToDelta(planResp.usage, 1);
                if (d2)
                    collectedDeltas.push(d2);
                rawPlannerJson = planResp.text;
            }
        }
        const compiledPlan = compilePlanDraft({
            ...(targetExistingPlan ? { planId: targetExistingPlan.id } : {}),
            sessionId: asSessionId(sessionId),
            cwd,
            ...(rawPlannerJson !== undefined ? { rawPlannerJson } : {}),
            ...(parsedUnits !== undefined ? { parsedUnits } : {}),
            ...(parsedContract !== undefined ? { parsedContract } : {}),
            ...(decompositionRationale !== undefined ? { decompositionRationale } : {}),
            ledger: fusedLedger,
            factors,
            availableCapabilities,
            settings,
            ...(title ? { title } : {}),
            budgetHistory: this.budgetHistory(),
        });
        const existingFoundation = targetExistingPlan?.foundation;
        const isolationMode = foundationSettings.planIsolation;
        let workspaceDir;
        if (isolationMode === 'isolated') {
            workspaceDir =
                existingFoundation?.workspaceDir ??
                    preparePlanWorkspace(this.store.rootDir, compiledPlan.id);
            // 确保专用目录里的 artifacts/versions 子目录存在（占位计划升级或旧计划重排时也一致）。
            preparePlanWorkspace(this.store.rootDir, compiledPlan.id);
        }
        else if (isolationMode === 'shadow') {
            workspaceDir = existingFoundation?.workspaceDir ?? planWorkspaceDir(this.store.rootDir, compiledPlan.id);
        }
        else {
            workspaceDir = existingFoundation?.workspaceDir;
        }
        const foundation = existingFoundation
            ? {
                ...existingFoundation,
                switches: foundationSettings,
                effortMode: foundationSettings.effortMode,
                ...(userPolicy ? { userModelPolicy: userPolicy } : {}),
                ...(workspaceDir ? { workspaceDir } : {}),
                catalogSnapshot,
            }
            : {
                ...createFoundationState({
                    settings: foundationSettings,
                    storeRootDir: this.store.rootDir,
                    planId: compiledPlan.id,
                    ...(userPolicy ? { userModelPolicy: userPolicy } : {}),
                    prepareWorkspace: foundationSettings.planIsolation !== 'off',
                }),
                catalogSnapshot,
            };
        // 默认隔离（isolated）：无论新建还是由占位草稿升级，计划都在带编号的专用目录工作；
        // 完成后由 runPlan 的交付发布安全复制到用户目录（已有不同内容文件时不静默覆盖）。
        const isolateCwd = isolationMode === 'isolated' ? foundation.workspaceDir : undefined;
        let plan = targetExistingPlan
            ? appendPlanEvent({
                ...compiledPlan,
                ...(isolateCwd ? { cwd: isolateCwd } : {}),
                // 0 步骤占位草稿升级为新任务时，使用刚算好的智能额度；已有步骤的旧计划保留原规则，不偷偷切换。
                budget: targetExistingPlan
                    ? targetExistingPlan.units.length > 0
                        ? applyPlanBudgetOptions(targetExistingPlan.budget, compiledPlan.units.length, settings)
                        : compiledPlan.budget
                    : compiledPlan.budget,
                usage: targetExistingPlan.usage,
                ...(targetExistingPlan.rootUsage
                    ? { rootUsage: targetExistingPlan.rootUsage, rootUsageStatus: targetExistingPlan.rootUsageStatus ?? 'unavailable' }
                    : {
                        rootUsage: emptyUsage(),
                        rootUsageStatus: this.rootUsageHookAvailable ? 'observed' : 'unavailable',
                    }),
                events: targetExistingPlan.events,
                createdAt: targetExistingPlan.createdAt,
                foundation,
            }, 'clarified', `已按融合后的需求总账（第 ${fusedLedger.revision} 版）完成全维度重发现与步骤重排`, { operator: 'plugin', reason: '用户回答融合后重排' })
            : {
                ...compiledPlan,
                ...(isolateCwd ? { cwd: isolateCwd } : {}),
                rootUsage: emptyUsage(),
                rootUsageStatus: this.rootUsageHookAvailable ? 'observed' : 'unavailable',
                foundation,
            };
        for (const delta of collectedDeltas) {
            plan = recordPlanUsage(plan, delta);
        }
        // 长需求引用式上下文：只在计划专用目录落 requirements.md，并记录压缩/缓存影响。
        const packingRecord = materializeRequirementsReference(plan);
        if (packingRecord && plan.foundation) {
            plan = { ...plan, foundation: { ...plan.foundation, contextPacking: packingRecord } };
        }
        for (const decision of preDecisions) {
            plan = this.attachClarificationDecision(plan, decision);
        }
        // 3) 若有待澄清问题且遵循「最多只问 1 次、答过绝不重问」过滤后仍不为空，询问并无损回灌
        const candidateQuestions = params.proposedQuestions ?? [];
        const toAsk = filterQuestionsForAsking(fusedLedger, settings.clarificationMode, candidateQuestions, this.askedPluginByPlan.has(plan.id));
        if (toAsk.length === 0 && preDecisions.length === 0) {
            plan = this.attachClarificationDecision(plan, {
                id: `cd-${Date.now().toString(36)}`,
                at: Date.now(),
                decision: 'not_asked',
                topics: [],
                reason: '先理解、再对四条提问门槛自查后，没有必须由你拍板且会改变做法/费用/风险的关键问题，按默认假设直接规划执行。',
                assumptions: [
                    {
                        assumption: '按任务原文、已有用户回答与默认工程约定理解需求，不擅自扩大范围。',
                        impact: '若你的本意不同，执行前修改计划即可；已产出的内容不会丢失。',
                        reversible: true,
                    },
                    {
                        assumption: '保留你选的模型；子任务档位不超过你选的档位上限，需要更高档或换模型时先问你。',
                        impact: '不会产生未经授权的模型更换或超上限费用。',
                        reversible: true,
                    },
                ],
                operator: 'plugin',
            });
        }
        if (toAsk.length > 0 && userQuestions?.ask) {
            this.askedPluginByPlan.add(plan.id);
            plan = this.attachClarificationDecision(plan, {
                id: `cd-${Date.now().toString(36)}`,
                at: Date.now(),
                decision: 'asked',
                topics: toAsk.map((q) => q.topicKey),
                reason: '存在会实质改变做法/结果/费用/风险、无法自查且只能由你决定的关键问题；按“先问再规划、一次问清”先询问。',
                fourConditions: {
                    changesApproachCostOrRisk: true,
                    cannotSelfResolve: true,
                    onlyUserCanDecide: true,
                    worthAsking: true,
                },
                assumptions: [],
                linkedQuestionIds: toAsk.map((q) => q.id),
                operator: 'plugin',
            });
            const awaiting = {
                ...plan,
                state: 'awaiting_clarification',
                pendingQuestions: toAsk,
            };
            this.store.savePlan(awaiting);
            const response = await userQuestions.ask({
                agent: params.agent,
                questions: toAsk.map((q) => ({
                    id: q.id,
                    header: q.header,
                    question: q.question,
                    ...(q.multiSelect !== undefined ? { multiSelect: q.multiSelect } : {}),
                    ...(q.options !== undefined
                        ? {
                            options: q.options.map((o) => ({
                                label: o.label,
                                ...(o.description !== undefined ? { description: o.description } : {}),
                            })),
                        }
                        : {}),
                })),
            });
            const entries = extractAskUserQuestionAnswers({ questions: toAsk }, response).map((e) => ({ ...e, id: `plugin:${e.id}`, source: 'plugin_question' }));
            if (entries.length > 0) {
                const nextLedger = mergeClarifications(fusedLedger, entries);
                this.sessionLedgers.set(sessionId, nextLedger);
                const recompiled = this.attachClarificationDecision(this.recompilePlanWithLedger(awaiting, nextLedger), {
                    id: `cd-${Date.now().toString(36)}`,
                    at: Date.now(),
                    decision: 'answered',
                    topics: entries.map((e) => e.topicKey),
                    reason: '已收到用户回答并无损融合进需求总账，将据融合后的需求继续规划。',
                    assumptions: [],
                    operator: 'user-answer',
                });
                const boundRecompiled = this.bindPlanToGoal(recompiled, params.agent);
                this.store.savePlan(boundRecompiled);
                return boundRecompiled;
            }
            const readyAfterSkip = { ...awaiting, state: 'ready', pendingQuestions: [] };
            const boundReady = this.bindPlanToGoal(readyAfterSkip, params.agent);
            this.store.savePlan(boundReady);
            return boundReady;
        }
        const boundPlan = this.bindPlanToGoal(plan, params.agent);
        this.store.savePlan(boundPlan);
        return boundPlan;
    }
    async runPlan(params) {
        const sessionId = params.agent.session.id;
        let plan = params.planId
            ? this.store.loadPlan(params.planId)
            : this.latestPlanForSession(sessionId);
        // 计划编号不是访问凭证：模型只能操作当前会话自己的计划，防止拿别的会话 ID
        // 让本会话的父代理去修改另一个工作目录。
        if (plan && plan.sessionId !== sessionId) {
            throw new WorkplanError('INVALID_STATE', `计划 ${plan.id} 不属于当前会话，已拒绝执行。`, '这份工作计划不属于当前对话，不能在另一个对话里启动。请回到原来的对话继续。');
        }
        if (plan &&
            (isVerifiedDelivery(plan) ||
                plan.state === 'done_with_gaps' ||
                plan.state === 'cancelled' ||
                plan.archived)) {
            return plan;
        }
        const authority = this.authorityOf(params.agent);
        if (!authority.executeAllowed) {
            throw new WorkplanError('MODE_DEFERRED', authority.message || '现在是 DSH 计划模式，插件已自动让路。');
        }
        const existingBlock = plan ? this.blindRunBlock(plan, authority) : undefined;
        if (existingBlock)
            throw new WorkplanError('MODE_DEFERRED', existingBlock);
        if (!plan) {
            const latestMsg = [...(params.agent.session.messages ?? [])]
                .map(extractMessageText)
                .filter((m) => m !== null && m.role === 'user' && !isHarnessControlMessage(m))
                .at(-1);
            plan = await this.createOrRefreshPlan({
                agent: params.agent,
                taskText: latestMsg?.text || '完成当前复杂任务',
            });
        }
        else if ((plan.state === 'ready' || plan.state === 'draft' || plan.state === 'awaiting_clarification') &&
            ((plan.compiledLedgerRevision ?? 0) < plan.ledger.revision || plan.units.length === 0) &&
            this.hasLlmInvoker()) {
            plan = await this.createOrRefreshPlan({
                agent: params.agent,
                taskText: plan.ledger.originalTask,
                existingPlan: plan,
            });
        }
        // 在目标下启动的计划绑定目标身份与文字指纹；不调用任何目标改状态接口。
        const boundPlan = this.bindPlanToGoal(plan, params.agent);
        if (boundPlan !== plan) {
            plan = this.store.savePlan(boundPlan);
        }
        if (this.runningControllers.has(plan.id)) {
            return this.store.loadPlan(plan.id) ?? plan;
        }
        const controller = new AbortController();
        const externalSignal = params.signal;
        const forwardAbort = () => controller.abort(externalSignal?.reason);
        if (externalSignal?.aborted)
            controller.abort(externalSignal.reason);
        else
            externalSignal?.addEventListener('abort', forwardAbort, { once: true });
        this.runningControllers.set(plan.id, controller);
        let latest = plan;
        try {
            const result = await executePlanLoop({
                ctx: this.ctx,
                parent: params.agent,
                initialPlan: plan,
                store: this.store,
                childRunner: this.childRunner,
                getSettings: () => this.getSettings(),
                getPlanLatest: () => this.store.loadPlan(plan.id) ?? latest,
                setPlanLatest: (next) => {
                    latest = next;
                },
                primaryModel: this.primaryModelOf(params.agent),
                hostToolNames: this.availableHostToolNames(params.agent),
                signal: controller.signal,
                hooks: {
                    onWait: (wait) => this.reportLiveWait(plan.id, plan.sessionId, wait),
                    getExternalHold: () => {
                        const current = this.store.loadPlan(plan.id) ?? plan;
                        return this.blindRunBlock(current, this.authorityOf(params.agent));
                    },
                },
            });
            if (result.state !== 'done' || !result.foundation) {
                return result;
            }
            // 交付发布：隔离模式下把成品从计划专用目录发布到用户最终工作目录；
            // 已有不同内容文件时只报冲突、绝不静默覆盖。
            const published = publishPlanDeliverables(result, this.resolveCwd(params.agent));
            let finalPlan = published.plan;
            const conflicts = published.results.filter((r) => !r.ok && r.conflict);
            const missing = published.results.filter((r) => !r.ok && !r.conflict);
            if (conflicts.length > 0 || missing.length > 0) {
                const parts = [];
                if (conflicts.length > 0) {
                    parts.push(`目标位置已有不同内容文件，已拒绝静默覆盖：${conflicts.map((c) => c.relPath).join('、')}`);
                }
                if (missing.length > 0) {
                    parts.push(`未找到可发布成品：${missing.map((c) => c.relPath).join('、')}`);
                }
                // 发布没有全部成功就不能叫 done。以前只追加一条事件，CLI/界面仍可能把计划当完成。
                // 现在改为 blocked（等用户决定），并把原因写清：要么处理冲突后再继续，要么由用户确认带缺口交付。
                finalPlan = appendPlanEvent({ ...finalPlan, state: 'blocked', updatedAt: Date.now() }, 'blocked', `交付发布受阻：${parts.join('；')}`, {
                    operator: 'plugin',
                    reason: '交付发布未全部成功，不能显示为已核验交付',
                    before: finalPlan.state,
                    after: 'blocked',
                });
                this.store.savePlan(finalPlan);
            }
            return finalPlan;
        }
        finally {
            externalSignal?.removeEventListener('abort', forwardAbort);
            this.reportLiveWait(plan.id, plan.sessionId, null);
            this.runningControllers.delete(plan.id);
        }
    }
    /**
     * 子步骤收卷后仍保留绑定：同一执行单元再交一次修订版，不改“投胎重跑”，只重验本步并标记下游待重做。
     * 这只处理没有活跃等待器的保留绑定；正常运行中的报告仍走原调度器等待流程。
     */
    applyRetainedRevision(binding, report) {
        const plan = this.store.loadPlan(binding.planId);
        if (!plan)
            return { ok: false, message: '这份修订对应的计划已经不存在。' };
        if (plan.archived || plan.state === 'cancelled') {
            return { ok: false, message: '计划已归档或取消，修订通道已关闭；请开新计划。' };
        }
        const unit = plan.units.find((u) => u.spec.id === binding.unitId);
        if (!unit)
            return { ok: false, message: '修订对应的步骤已经不在这份计划里。' };
        const factors = plan.factors;
        const disclosed = new Set(factors.filter((f) => f.status === 'gap_disclosed').map((f) => f.id));
        const gapText = report.gaps.join('；');
        for (const fid of report.coveredFactorIds) {
            if (gapText.includes(String(fid)))
                disclosed.add(fid);
        }
        const cwd = binding.cwd ?? plan.cwd;
        const verify = runDeterministicChecks(cwd, binding.unitSpec.checks, factors, disclosed);
        if (!verify.passed) {
            return {
                ok: false,
                gaps: verify.gaps,
                message: `修订版没有通过本步确定性重验，暂不接收：\n${verify.gaps.map((g, i) => `${i + 1}. ${g}`).join('\n')}` +
                    '\n请直接在当前回合补齐后再次提交 dsh_workplan_report；原绑定仍然有效。',
            };
        }
        const evidenceLedger = plan.foundation?.switches.evidenceLedger === false
            ? plan.evidenceLedger
            : mergeEvidenceLedger(plan.evidenceLedger, report, String(binding.unitId));
        if (evidenceLedger) {
            const cross = evaluateCrossSourceLayer(evidenceLedger, String(binding.unitId));
            if (cross.checkedClaims > 0 && !cross.passed) {
                return {
                    ok: false,
                    gaps: cross.gaps,
                    message: `修订版的证据核对还没通过（${cross.gaps.slice(0, 3).join('；')}）。请把证据补真实，或把没有证据的话改成明确缺口；原绑定仍然有效。`,
                };
            }
        }
        const accepted = this.childRunner.acceptReport(binding.childId, report);
        if (!accepted)
            return { ok: false, message: `未找到可接收修订的工作单元绑定 (${binding.childId})` };
        this.childRunner.releaseConcludeGuard(binding.childId);
        // 找全部传递下游：改了上游，就让依赖它的步骤重新执行；交付物改动则只重新终审。
        const downstream = new Set();
        let grew = true;
        while (grew) {
            grew = false;
            for (const candidate of plan.units) {
                if (candidate.spec.id === binding.unitId || downstream.has(candidate.spec.id))
                    continue;
                if (candidate.spec.dependsOn.some((dep) => dep === binding.unitId || downstream.has(dep))) {
                    downstream.add(candidate.spec.id);
                    grew = true;
                }
            }
        }
        const nextVersion = (unit.reportVersion ?? (unit.report ? 1 : 0)) + 1;
        const updatedFactors = factors.map((factor) => {
            if (!report.coveredFactorIds.includes(factor.id))
                return factor;
            const nextStatus = gapText.includes(String(factor.id)) ? 'gap_disclosed' : 'covered';
            return nextStatus === factor.status ? factor : { ...factor, status: nextStatus };
        });
        const units = plan.units.map((candidate) => {
            if (candidate.spec.id === binding.unitId) {
                const { failureMessage: _failureMessage, repairInstruction: _repairInstruction, ...rest } = candidate;
                return {
                    ...rest,
                    state: 'done',
                    report,
                    reportVersion: nextVersion,
                    verifyResult: verify,
                    finishedAt: Date.now(),
                };
            }
            if (downstream.has(candidate.spec.id)) {
                return { ...candidate, state: 'pending' };
            }
            return candidate;
        });
        const { criticReport: _priorCritic, ...withoutCritic } = plan;
        const baseNext = {
            ...withoutCritic,
            factors: updatedFactors,
            units,
            state: 'blocked',
        };
        const withLedger = evidenceLedger ? { ...baseNext, evidenceLedger } : baseNext;
        const next = appendPlanEvent(withLedger, 'unit_revised', `步骤 ${unit.spec.title} 提交修订版 v${nextVersion} 并通过本步重验；${downstream.size > 0 ? `下游 ${downstream.size} 个步骤已退回待重跑，` : ''}终审已失效，需重新核对后再交付。`, {
            operator: `agent:${binding.childId}`,
            reason: '子步骤收卷后修订',
            before: plan.state,
            after: 'blocked',
        });
        this.store.savePlan(next);
        return {
            ok: true,
            message: `已接收 ${unit.spec.title} 的修订版 v${nextVersion}，本步重验通过并保存。` +
                (downstream.size > 0
                    ? `下游 ${downstream.size} 个步骤将按新内容重做，请调用 dsh_workplan_run 继续。`
                    : '终审已失效，请调用 dsh_workplan_run 重新核对后再交付。'),
        };
    }
    acceptChildReport(agent, raw, options) {
        if (!agent) {
            return { ok: false, message: '缺少执行代理上下文' };
        }
        const childId = agent.id || agent.session.id;
        const report = sanitizeUnitReport({
            summary: typeof raw.summary === 'string' ? raw.summary.trim() : '已完成本步骤',
            files: Array.isArray(raw.files) ? raw.files.filter((x) => typeof x === 'string') : [],
            facts: Array.isArray(raw.facts) ? raw.facts.filter((x) => typeof x === 'string') : [],
            gaps: Array.isArray(raw.gaps) ? raw.gaps.filter((x) => typeof x === 'string') : [],
            coveredFactorIds: Array.isArray(raw.coveredFactorIds)
                ? raw.coveredFactorIds.filter((x) => typeof x === 'string').map(asFactorId)
                : [],
            ...(Array.isArray(raw.claims) ? { claims: raw.claims } : {}),
            ...(Array.isArray(raw.evidence) ? { evidence: raw.evidence } : {}),
        });
        const binding = this.childRunner.getBinding(childId);
        if (!binding) {
            return { ok: false, message: `未找到正在运行的工作单元绑定 (${childId})` };
        }
        // 收卷后保留的工牌没有活跃等待器：走修订重验，不让它报“绑定不存在”。
        if (!binding.reportWaiter) {
            return this.applyRetainedRevision(binding, report);
        }
        if (options?.enforceInTurnPrecheck) {
            const plan = this.store.loadPlan(binding.planId);
            const factors = plan?.factors ?? binding.planFactors ?? [];
            const disclosedSet = new Set(factors.filter((f) => f.status === 'gap_disclosed').map((f) => f.id));
            const gapStr = report.gaps.join('；');
            for (const fid of report.coveredFactorIds) {
                if (gapStr.includes(fid))
                    disclosedSet.add(fid);
            }
            const cwd = binding.cwd ?? plan?.cwd ?? this.resolveCwd(agent);
            const verify = runDeterministicChecks(cwd, binding.unitSpec.checks, factors, disclosedSet);
            if (!verify.passed && binding.inTurnRejectCount < 2) {
                binding.inTurnRejectCount += 1;
                return {
                    ok: false,
                    gaps: verify.gaps,
                    message: `交卷 0 额度秒检发现以下具体缺口（第 ${binding.inTurnRejectCount}/2 次当场提醒，当前热缓存已全部保留）：\n` +
                        `${verify.gaps.map((g, i) => `${i + 1}. ${g}`).join('\n')}\n` +
                        '请直接在当前回合调用 edit/write 补齐上述缺口后，再次调用 dsh_workplan_report 即可通过！',
                };
            }
        }
        const accepted = this.childRunner.acceptReport(childId, report);
        if (!accepted) {
            return { ok: false, message: `未找到正在运行的工作单元绑定 (${childId})` };
        }
        return { ok: true, message: '已通过宿主 0 额度预检并接收结构化报告' };
    }
    /**
     * 控制入口：用最新磁盘版本执行动作。若写入时遇到并发冲突，
     * 对不触发模型工作的动作自动重读重试；其余动作如实返回冲突，绝不用旧对象覆盖新版本。
     */
    async control(params) {
        // 先看 DSH 模式，再看计划是否存在。这样即使计划不存在，计划模式下也不会探测性触发执行入口。
        const authority = this.authorityOf(params.agent);
        if (!authority.executeAllowed && !['hold', 'cancel', 'archive'].includes(params.action)) {
            const currentPlan = this.store.loadPlan(params.planId);
            return {
                ok: false,
                note: authority.message || '现在是 DSH 计划模式，插件只允许暂停或收走旧计划。',
                ...(currentPlan ? { plan: currentPlan } : {}),
            };
        }
        const currentPlan = this.store.loadPlan(params.planId);
        if (!currentPlan || currentPlan.sessionId !== params.sessionId) {
            return { ok: false, note: '找不到该工作计划' };
        }
        if (this.runningControllers.has(currentPlan.id) &&
            (params.action === 'run' || params.action === 'resume' || params.action === 'replan')) {
            return {
                ok: false,
                note: '这份计划上一轮仍在运行收尾中，不能同时再启动一轮；请等当前步骤真正停下后再操作，进度不会丢。',
                plan: currentPlan,
            };
        }
        const executesNow = params.action === 'run' ||
            params.action === 'resume' ||
            // 重新规划会生成一份没有旧冻结标记的新计划，必须和续跑一样经过人工确认，不能成为绕路。
            params.action === 'replan' ||
            (params.autoResume === true && (params.action === 'budget' || params.action === 'disable_usd_limit'));
        const currentAllowed = this.liveStatus(currentPlan).allowedActions.includes(params.action);
        if (executesNow && currentAllowed) {
            const refusal = await this.authorizeExecution(params.agent, currentPlan.id, params.via ?? 'internal');
            if (refusal)
                return { ok: false, note: refusal, plan: this.store.loadPlan(params.planId) ?? currentPlan };
        }
        const retryable = new Set([
            'hold',
            'cancel',
            'archive',
            'budget',
            'disable_usd_limit',
            'accept_gaps',
            'split_unit',
        ]);
        const mayRetry = retryable.has(params.action) && !params.autoResume;
        for (let attempt = 0; attempt < (mayRetry ? 3 : 1); attempt += 1) {
            try {
                return await this.controlOnce(params);
            }
            catch (error) {
                if (error instanceof PlanRevisionConflictError) {
                    if (mayRetry && attempt < 2)
                        continue;
                    const latest = this.store.loadPlan(params.planId);
                    return {
                        ok: false,
                        note: '这份计划刚刚被另一个操作更新，为避免覆盖新进度，本次操作没有生效；请再看一眼最新状态后重试。',
                        ...(latest ? { plan: latest } : {}),
                    };
                }
                if (error instanceof WorkplanError && error.code === 'MODE_DEFERRED') {
                    let latest = this.store.loadPlan(params.planId);
                    // 控制动作可能先把状态改成了 running，随后才被模式门禁拦下；这里把无人接管的 running 收回暂停，避免卡死。
                    if (latest?.state === 'running' && !this.runningControllers.has(params.planId)) {
                        try {
                            latest = this.store.updatePlan(params.planId, (current) => {
                                if (current.state !== 'running')
                                    return null;
                                return appendPlanEvent({ ...current, state: 'paused_user', updatedAt: Date.now() }, 'paused', 'DSH 模式或目标刚刚发生变化，本轮没有启动；进度已保留，等你确认后再继续。', {
                                    operator: 'plugin',
                                    reason: '运行前被 DSH 模式/目标门禁拦下',
                                    before: current.state,
                                    after: 'paused_user',
                                });
                            });
                        }
                        catch {
                            // 保底展示真实错误；不为了修一个收尾再制造一个覆盖风险。
                        }
                    }
                    return {
                        ok: false,
                        note: error.plainMessage,
                        ...(latest ? { plan: latest } : {}),
                    };
                }
                throw error;
            }
        }
        return { ok: false, note: '计划更新冲突，请重试。' };
    }
    async controlOnce(params) {
        const plan = this.store.loadPlan(params.planId);
        if (!plan)
            return { ok: false, note: '找不到该工作计划' };
        const save = (next, expected = plan.revision ?? 0) => this.store.savePlan(next, { expectedRevision: expected });
        if (params.action === 'cleanup_stale') {
            return { ok: true, note: '清理完成' };
        }
        const via = params.via ?? 'internal';
        const USER_ONLY_ACTIONS = new Set(['accept_gaps', 'disable_usd_limit']);
        if (via === 'root_tool' && USER_ONLY_ACTIONS.has(params.action)) {
            return {
                ok: false,
                note: '这个动作必须由用户在界面里明确确认，主模型不能代为决定。',
                plan,
            };
        }
        const allowedActions = this.liveStatus(plan).allowedActions;
        if (!allowedActions.includes(params.action)) {
            return {
                ok: false,
                note: `当前状态（${this.liveStatus(plan).statusLabel}）不允许执行该动作。可用的动作：${allowedActions.join('、') || '无'}。`,
                plan,
            };
        }
        switch (params.action) {
            case 'hold': {
                this.runningControllers.get(plan.id)?.abort();
                const paused = appendPlanEvent({ ...plan, state: 'paused_user' }, 'paused', '已按你的要求暂停', { operator: 'user', reason: '用户要求暂停', before: plan.state, after: 'paused_user' });
                save(paused);
                return { ok: true, note: '计划已暂停，已完成进度已全部保留', plan: paused };
            }
            case 'cancel': {
                this.runningControllers.get(plan.id)?.abort();
                const cancelled = appendPlanEvent({ ...plan, state: 'cancelled' }, 'cancelled', '计划已取消', { operator: 'user', reason: '用户取消', before: plan.state, after: 'cancelled' });
                save(cancelled);
                void this.childRunner.disposePlanBindings(plan.id);
                return { ok: true, note: '计划已取消', plan: cancelled };
            }
            case 'archive': {
                this.runningControllers.get(plan.id)?.abort();
                const archived = { ...plan, archived: true, updatedAt: Date.now() };
                save(archived);
                void this.childRunner.disposePlanBindings(plan.id);
                return { ok: true, note: '已归档收进历史记录', plan: archived };
            }
            case 'budget': {
                if (typeof params.value !== 'number' || !Number.isFinite(params.value) || params.value < 10_000) {
                    return {
                        ok: false,
                        note: '预算操作只接受不少于 10,000 的 token 工作额度；不会再把 4、6 这类小数字猜成“加 40 万字”或删掉旧美元上限。若想停用旧美元上限，请明确调用 disable_usd_limit。',
                        plan,
                    };
                }
                const nextLimit = Math.floor(params.value);
                if (plan.budget.smartBudget && plan.budget.autoMilestone !== true) {
                    const oldCeiling = Math.max(10_000, plan.budget.smartBudget.userCeilingTokens ??
                        Math.min(plan.budget.smartBudget.autoCeilingTokens, plan.budget.smartBudget.hardCeilingTokens));
                    const scale = nextLimit > oldCeiling ? nextLimit / oldCeiling : 1;
                    const baseBudget = ensureWorkLimits(plan.budget, plan.units.length);
                    const updatedSmart = applyUserCeiling(plan, nextLimit, params.autoResume !== false);
                    const nextRequests = baseBudget.limitRequests !== undefined
                        ? Math.max(baseBudget.limitRequests, Math.ceil(baseBudget.limitRequests * scale))
                        : undefined;
                    const nextRounds = baseBudget.limitRounds !== undefined
                        ? Math.max(baseBudget.limitRounds, Math.ceil(baseBudget.limitRounds * scale))
                        : undefined;
                    const withLimits = {
                        ...updatedSmart,
                        budget: {
                            ...updatedSmart.budget,
                            ...(nextRequests !== undefined ? { limitRequests: nextRequests } : {}),
                            ...(nextRounds !== undefined ? { limitRounds: nextRounds } : {}),
                        },
                    };
                    const effectiveLimits = params.autoResume !== false
                        ? appendPlanEvent({ ...withLimits, state: 'running', budget: { ...withLimits.budget, pausedByLimit: false } }, 'resumed', '已调高工作额度，继续从上次断点执行', { operator: 'user', reason: '用户调高额度并继续', before: plan.state, after: 'running' })
                        : withLimits;
                    save(effectiveLimits);
                    if (params.autoResume !== false) {
                        if (this.runningControllers.has(plan.id)) {
                            return { ok: true, note: '已调高额度；上一轮仍在收尾，会继续使用新额度。', plan: effectiveLimits };
                        }
                        const finalPlan = await this.runPlan({ agent: params.agent, planId: plan.id, ...(params.signal ? { signal: params.signal } : {}) });
                        return { ok: true, note: '已将本次智能上限设为您亲手指定的数值并继续执行；自动机制不会越过它。', plan: finalPlan };
                    }
                    return {
                        ok: true,
                        note: `已将本次智能上限设为 ${nextLimit.toLocaleString('en-US')} token；自动机制不会越过您亲手设的值。`,
                        plan: withLimits,
                    };
                }
                const baseBudget = ensureWorkLimits(plan.budget, plan.units.length);
                const hasMilestoneTotal = typeof plan.budget.totalLimitTokens === 'number';
                const oldLimitForScale = Math.max(10_000, hasMilestoneTotal ? plan.budget.totalLimitTokens : plan.budget.limitTokens);
                const scale = nextLimit > oldLimitForScale ? nextLimit / oldLimitForScale : 1;
                const nextLimitRequests = baseBudget.limitRequests !== undefined
                    ? Math.max(baseBudget.limitRequests, Math.ceil(baseBudget.limitRequests * scale))
                    : undefined;
                const nextLimitRounds = baseBudget.limitRounds !== undefined
                    ? Math.max(baseBudget.limitRounds, Math.ceil(baseBudget.limitRounds * scale))
                    : undefined;
                const nextMilestoneTotal = hasMilestoneTotal
                    ? Math.max(plan.budget.totalLimitTokens, nextLimit)
                    : undefined;
                const nextEffectiveLimit = hasMilestoneTotal
                    ? Math.max(plan.budget.limitTokens, nextLimit)
                    : nextLimit;
                const legacyUsdPaused = typeof plan.budget.usdLimit === 'number' &&
                    /美元/.test(plan.budget.pausedReason ?? '');
                const updated = {
                    ...plan,
                    budget: {
                        ...plan.budget,
                        workLimitsVersion: 1,
                        limitTokens: nextEffectiveLimit,
                        ...(nextMilestoneTotal !== undefined ? { totalLimitTokens: nextMilestoneTotal } : {}),
                        ...(nextLimitRequests !== undefined ? { limitRequests: nextLimitRequests } : {}),
                        ...(nextLimitRounds !== undefined ? { limitRounds: nextLimitRounds } : {}),
                        pausedByLimit: legacyUsdPaused,
                        ...(legacyUsdPaused && plan.budget.pausedReason ? { pausedReason: plan.budget.pausedReason } : {}),
                    },
                    state: plan.state === 'paused_budget' && !params.autoResume ? 'paused_user' : plan.state,
                    updatedAt: Date.now(),
                };
                const effectiveUpdated = params.autoResume && !legacyUsdPaused
                    ? appendPlanEvent({ ...updated, state: 'running', budget: { ...updated.budget, pausedByLimit: false } }, 'resumed', '已调高工作额度，继续从上次断点执行', { operator: 'user', reason: '用户调高额度并继续', before: plan.state, after: 'running' })
                    : updated;
                save(effectiveUpdated);
                if (params.autoResume && !legacyUsdPaused) {
                    if (this.runningControllers.has(plan.id)) {
                        return { ok: true, note: '已调高额度；上一轮仍在收尾，会继续使用新额度。', plan: effectiveUpdated };
                    }
                    const finalPlan = await this.runPlan({ agent: params.agent, planId: plan.id, ...(params.signal ? { signal: params.signal } : {}) });
                    return { ok: true, note: '已调高 token 工作额度并继续执行', plan: finalPlan };
                }
                return {
                    ok: true,
                    note: legacyUsdPaused
                        ? `已将 token 工作额度调整为 ${nextLimit.toLocaleString('en-US')}；旧美元上限仍保留且未自动续跑，若要改按工作体力走，请明确停用它。`
                        : `已将 token 工作额度调整为 ${nextLimit.toLocaleString('en-US')}；请求次数上限与回合上限也按比例提高；没有改动或删除任何旧美元记录。`,
                    plan: updated,
                };
            }
            case 'accept_gaps': {
                const eligibility = acceptGapsEligibility(plan);
                if (!eligibility.ok) {
                    return { ok: false, note: eligibility.reason ?? '当前情况不允许带缺口交付。', plan };
                }
                if (plan.state !== 'blocked') {
                    return { ok: false, note: '只有终审受阻、等您决定的计划才能确认带缺口交付。', plan };
                }
                if (params.via === 'root_tool') {
                    return { ok: false, note: '带缺口交付必须由用户在界面里明确确认，主模型不能代为决定。', plan };
                }
                const deliverableOutputs = plan.units
                    .filter((u) => u.spec.deliverable)
                    .flatMap((u) => u.spec.outputs);
                const missing = deliverableOutputs.filter((rel) => {
                    const abs = resolve(plan.cwd, rel);
                    return !existsSync(abs);
                });
                if (deliverableOutputs.length === 0 || missing.length > 0) {
                    return {
                        ok: false,
                        note: `成品文件还没有全部到位，不能确认交付：${missing.join('、') || '未登记成品文件'}。`,
                        plan,
                    };
                }
                const decision = {
                    kind: 'with_gaps',
                    decidedAt: Date.now(),
                    decidedBy: 'user',
                    gaps: eligibility.gaps,
                    note: '用户在界面明确确认：已知这些缺口，仍按现有成品交付；终审未通过与质量卡全部保留，不冒充已通过。',
                };
                const accepted = appendPlanEvent({
                    ...plan,
                    state: 'done_with_gaps',
                    deliveryDecision: decision,
                    updatedAt: Date.now(),
                }, 'delivery_decision', `用户确认带 ${eligibility.gaps.length} 个已知缺口交付`, {
                    operator: 'user',
                    reason: '用户明确选择在已知缺口下交付',
                    before: plan.state,
                    after: 'done_with_gaps',
                });
                // 用户确认只决定“是否接受内容缺口”，不跳过发布防覆盖与来源登记。
                const published = publishPlanDeliverables(accepted, this.resolveCwd(params.agent));
                const failed = published.results.filter((r) => !r.ok);
                if (failed.length > 0) {
                    return {
                        ok: false,
                        note: `带缺口交付的发布没有全部成功，计划仍停在“受阻”，没有记成交付：${failed
                            .map((r) => `${r.relPath}（${r.message}）`)
                            .join('；')}。请先处理目标位置冲突，再重新确认。`,
                        plan,
                    };
                }
                const finalPlan = {
                    ...published.plan,
                    updatedAt: Date.now(),
                };
                save(finalPlan);
                return {
                    ok: true,
                    note: `已按您的确认带 ${eligibility.gaps.length} 个已知缺口交付。终审仍未通过、质量卡与全部缺口已保留，没有伪装成“已核验通过”。` +
                        (published.results.length > 0
                            ? `成品位置：${published.results.map((r) => r.targetPath).join('、')}。`
                            : ''),
                    plan: finalPlan,
                };
            }
            case 'disable_usd_limit': {
                if (typeof plan.budget.usdLimit !== 'number') {
                    return { ok: false, note: '当前计划没有旧美元上限，不需要停用。', plan };
                }
                const tokenExhausted = plan.usage.billedTokens >= plan.budget.limitTokens;
                const wasPausedByLimit = plan.state === 'paused_budget';
                const nextState = wasPausedByLimit && tokenExhausted ? 'paused_budget' : wasPausedByLimit ? 'ready' : plan.state;
                const nextPausedByLimit = nextState === 'paused_budget' && tokenExhausted;
                const updated = appendPlanEvent({
                    ...plan,
                    state: nextState,
                    budget: {
                        limitTokens: plan.budget.limitTokens,
                        pausedByLimit: nextPausedByLimit,
                        ...(nextPausedByLimit
                            ? { pausedReason: `已达到 token 工作额度（${plan.budget.limitTokens.toLocaleString('en-US')} tokens），先暂停等你确认` }
                            : {}),
                    },
                    updatedAt: Date.now(),
                }, wasPausedByLimit && !tokenExhausted ? 'resumed' : 'clarified', wasPausedByLimit && !tokenExhausted
                    ? '用户明确停用旧美元上限；旧的美元暂停已解除，计划回到准备中（尚未自动执行），需要时请点继续'
                    : '用户明确停用旧美元上限；旧记录会保留在历史事件中，token 工作额度仍继续生效', {
                    operator: 'user',
                    reason: '停用旧美元上限，改按工作体力和 token 工作额度管理',
                    before: plan.state,
                    after: nextState,
                });
                save(updated);
                if (params.autoResume) {
                    const finalPlan = await this.runPlan({ agent: params.agent, planId: plan.id, ...(params.signal ? { signal: params.signal } : {}) });
                    return { ok: true, note: '已停用旧美元上限并继续执行', plan: finalPlan };
                }
                return { ok: true, note: '已停用旧美元上限；不再按美元金额叫停，token 工作额度继续有效。', plan: updated };
            }
            case 'run':
            case 'resume': {
                let resetUnits = plan.units.map((u) => u.state === 'blocked' || u.state === 'running' || u.state === 'repairing'
                    ? { ...u, state: 'pending' }
                    : u);
                // 终审未通过后恢复：不重跑上游，只把交付步骤重新派发做一次“按缺口定向修补”。
                // ②只重审不重写例外：终审返回无法解析＝审计通道故障而非成品缺口，
                // 此时不给交付步骤下发修补重写指令，让调度器保留成品、直接重跑终审。
                // 只要还有真正的内容缺口才下发修补指令；漏审/通道故障只重审，绝不重写成品。
                // 已核实披露/纯建议项不是必须修的缺陷；只有真正阻断且属于内容的缺口才重写成品。
                const hasContentGaps = Boolean(plan.criticReport?.gaps.some((g) => isBlockingCriticGap(g) &&
                    g.kind !== 'coverage' &&
                    g.kind !== 'channel' &&
                    g.kind !== 'budget'));
                const hasAuditIncompleteGap = Boolean(plan.criticReport?.gaps.some((g) => g.kind === 'coverage' || g.kind === 'channel' || g.kind === 'budget'));
                const auditChannelFailure = Boolean(!hasContentGaps &&
                    (plan.criticReport?.auditUnparsable ||
                        plan.criticReport?.auditIncomplete ||
                        hasAuditIncompleteGap));
                if (plan.state === 'blocked' &&
                    plan.criticReport &&
                    !plan.criticReport.approved &&
                    !auditChannelFailure) {
                    const deliverable = plan.units.find((u) => u.spec.deliverable);
                    if (deliverable) {
                        const repairableGaps = plan.criticReport.gaps.filter((g) => isBlockingCriticGap(g) &&
                            g.kind !== 'coverage' &&
                            g.kind !== 'channel' &&
                            g.kind !== 'budget');
                        const gapItems = [
                            ...(repairableGaps.length > 0
                                ? repairableGaps
                                : [{ issue: plan.criticReport.summary, patchInstruction: '按终审意见补齐来源或改为明确标注的假设。' }]),
                        ];
                        if (deliverable.state === 'blocked' && deliverable.failureMessage) {
                            gapItems.push({
                                issue: deliverable.failureMessage,
                                patchInstruction: '修正这条验收问题后重新提交报告；证据编号必须真实存在，不要引用不存在的编号。',
                            });
                        }
                        const gapLines = gapItems
                            .map((g, i) => `${i + 1}. ${g.issue} → ${g.patchInstruction}`)
                            .join('\n');
                        resetUnits = resetUnits.map((u) => u.spec.id === deliverable.spec.id
                            ? {
                                ...u,
                                state: 'pending',
                                repairInstruction: `上一轮终审发现以下缺口，请只对现有交付文件做定向修补（补来源，或改成明确标注的假设/删除无依据的确定表述），不要重做上游步骤，也不要反复自检。交卷时 claims 只能引用真实存在且已列出的 evidence id；没有证据的内容写入 gaps，严禁编造或引用不存在的证据编号：\n${gapLines}`,
                            }
                            : u);
                    }
                }
                const readyToRun = appendPlanEvent({
                    ...plan,
                    units: resetUnits,
                    state: 'running',
                    budget: { ...plan.budget, pausedByLimit: false },
                }, 'resumed', auditChannelFailure
                    ? '终审通道故障恢复：成品保持原样，仅重新终审，不重写成品'
                    : '正在从断点继续执行', { operator: 'user', reason: '用户继续执行', before: plan.state, after: 'running' });
                save(readyToRun);
                const result = await this.runPlan({ agent: params.agent, planId: plan.id, ...(params.signal ? { signal: params.signal } : {}) });
                return { ok: true, note: '已从上次断点接着运行完毕', plan: result };
            }
            case 'split_unit': {
                // ①大步裂解：空转熔断停下后，把受阻大步骤按缺口裂解成 2~3 个链式小步骤再继续。
                const targetId = (typeof params.unitId === 'string' && params.unitId.trim()) ||
                    plan.units.find((u) => u.state === 'blocked')?.spec.id ||
                    '';
                if (!targetId) {
                    return { ok: false, note: '当前计划没有受阻的大步骤可裂解', plan };
                }
                const split = splitBlockedUnitIntoSteps(plan, targetId);
                if (!split) {
                    return { ok: false, note: `步骤 ${targetId} 不存在或不是受阻状态，无法裂解`, plan };
                }
                save(split);
                return {
                    ok: true,
                    note: `已把受阻大步骤 ${targetId} 裂解成更小的链式子步骤（继承全部要素、条款与依赖契约）；现在调用 dsh_workplan_control action=resume 即可从裂解后的第一步继续。`,
                    plan: split,
                };
            }
            case 'replan': {
                const replanned = await this.createOrRefreshPlan({
                    agent: params.agent,
                    taskText: plan.ledger.originalTask,
                });
                return { ok: true, note: '已重新整合全维度需求并生成新方案', plan: replanned };
            }
        }
    }
    cleanupStalePlans() {
        let archivedCount = 0;
        const agents = this.resolveAgentsRegistry();
        for (const plan of this.store.listPlans(false)) {
            const online = Boolean(agents?.get(plan.sessionId));
            if (!online && plan.state !== 'done' && plan.state !== 'cancelled') {
                this.store.savePlan({ ...plan, archived: true, updatedAt: Date.now() });
                void this.childRunner.disposePlanBindings(plan.id);
                archivedCount += 1;
            }
        }
        return { ok: true, archivedCount };
    }
    /**
     * 严格遵循 DSH 0.3.0-rc.1 `tools.guard` 协议：
     * 允许调用返回 `undefined`；拒绝调用返回 `{ reason: '...' }`（不可返回 `{ allow: true }`！）。
     */
    guardToolCall(exec) {
        const allowed = toolAdmittedFor(exec.name, exec.agent);
        if (!allowed) {
            return {
                reason: isChildAgent(exec.agent)
                    ? '子步骤不能调用主代理全局规划工具，完成本步后请调 dsh_workplan_report 提交。'
                    : '主代理不能调用子步骤专属工具 dsh_workplan_report。',
            };
        }
        // 根模型不能绕过质量门直接改成品或提前展示半成品。子代理（受工牌保护的执行单元）照常工作。
        const agent = exec.agent;
        if (agent && !isChildAgent(agent)) {
            const tool = exec.name;
            const rawArgs = exec.args ?? exec.arguments;
            const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
            const decision = this.authorityOf(agent);
            if (decision.planModeActive) {
                // 计划模式只允许停下来，不允许插件再规划或执行；旧计划冻结由 service 进一步确认。
                if (tool === 'dsh_workplan_plan' || tool === 'dsh_workplan_run') {
                    return {
                        reason: '现在是 DSH 计划模式。dsh-workplan 不会在批准前另建或执行自己的工作计划；请先用 DSH 的 exit_plan_mode 完成计划评审。',
                    };
                }
                if (tool === 'dsh_workplan_control') {
                    const action = typeof args.action === 'string' ? args.action : '';
                    if (!['hold', 'cancel', 'archive'].includes(action)) {
                        return {
                            reason: '现在是 DSH 计划模式。旧工作计划只能查看、暂停、取消或归档，不能在这里续跑或重新规划；请先完成 DSH 的计划评审。',
                        };
                    }
                }
            }
            const plan = this.latestPlanForSession(agent.session.id);
            const protectionSuspended = plan ? planProtectionSuspended(plan, authorityContextOf(decision)) : false;
            if (plan && !plan.archived && plan.state !== 'cancelled' && (!protectionSuspended || tool === 'present')) {
                if (!protectionSuspended && FILE_MUTATION_TOOLS.has(tool)) {
                    // 写门只保护这份计划自己的产物与发布路径，不再把整个会话的其它文件一起锁死。
                    // 这样计划运行期间，主模型仍能改与交付物无关的文件；真正需要保护的成品仍由计划负责。
                    const paths = mutationTargetsOf(tool, args);
                    const rootCwd = agent.session.cwd ?? plan.cwd;
                    const protectedPaths = protectedPlanFilePaths(plan, rootCwd);
                    const touched = paths === null
                        ? []
                        : paths.map((p) => resolve(rootCwd, p)).filter((p) => protectedPaths.has(p));
                    if (paths === null || touched.length > 0) {
                        return {
                            reason: `当前会话有受保护的${plan.state === 'done' || plan.state === 'done_with_gaps' ? '已交付' : '工作计划'} ${plan.id}；` +
                                (paths === null
                                    ? '这个工具无法判断具体会改哪些文件，为防绕过交付门，暂不允许。只读检查可以继续，写文件请用明确路径的文件工具或交给计划里的子步骤。'
                                    : `以下路径属于本计划的产物或发布位置，主模型不能绕过插件直接改：${touched.join('、')}。`) +
                                '无关文件可以直接改；计划产物需要修改时，请用 dsh_workplan_control 的正式动作（重新规划 / 让对应子步骤修订 / 由用户确认带缺口交付）。',
                        };
                    }
                }
                if (!protectionSuspended && OPAQUE_EXEC_TOOLS.has(tool)) {
                    return {
                        reason: '当前会话有受保护的工作计划；主模型不能用可任意写文件的代码执行通道绕过交付门。只读检查请用明确只读的工具，写文件和生成成品请交给计划里的子步骤。',
                    };
                }
                if (!protectionSuspended && SHELL_TOOLS.has(tool) && commandLooksMutating(args)) {
                    return {
                        reason: '当前会话有受保护的工作计划；主模型不能通过命令行绕过交付门写文件，也不能打开可写终端。只读检查可以继续，写文件请通过计划里的子步骤执行。',
                    };
                }
                if (tool === 'present') {
                    const filePaths = Array.isArray(args.files)
                        ? args.files
                            .map((entry) => (entry && typeof entry === 'object' ? entry.path : entry))
                            .filter((p) => typeof p === 'string' && p.trim().length > 0)
                        : [];
                    const verified = isVerifiedDelivery(plan);
                    const userAcceptedGaps = plan.state === 'done_with_gaps' && plan.deliveryDecision?.kind === 'with_gaps' && plan.deliveryDecision.decidedBy === 'user';
                    if (!verified && !userAcceptedGaps) {
                        return {
                            reason: '这个计划还没有通过语义终审，也没有经过用户明确的“带缺口交付”确认，不能把半成品或未核验稿当最终成品展示。请先调用 dsh_workplan_run 完成核验；若当前受阻，向用户如实说明缺口。',
                        };
                    }
                    if (filePaths.length > 0 && hasDeliverable(plan)) {
                        const allowedPaths = allowedPresentationPaths(plan, agent.session.cwd ?? plan.cwd);
                        const rootCwd = agent.session.cwd ?? plan.cwd;
                        const outside = filePaths.filter((p) => {
                            const abs = resolve(rootCwd, p);
                            return !allowedPaths.has(abs);
                        });
                        if (outside.length > 0) {
                            return {
                                reason: `只能展示插件登记并正式发布的成品；以下文件没有通过本计划的交付门，不能当最终成果展示：${outside.join('、')}。` +
                                    '若确实改过文件，请把新文件交回对应步骤重新核验，或由用户明确选择带缺口交付。',
                            };
                        }
                    }
                }
            }
        }
        return undefined;
    }
    dispose() {
        this.disposed = true;
        for (const ctrl of this.runningControllers.values()) {
            ctrl.abort();
        }
        this.runningControllers.clear();
        void this.childRunner.disposeAllBindings();
    }
}
const ROOT_TOOLS = new Set([
    'dsh_workplan_plan',
    'dsh_workplan_run',
    'dsh_workplan_status',
    'dsh_workplan_control',
]);
const CHILD_TOOLS = new Set(['dsh_workplan_report']);
const FILE_MUTATION_TOOLS = new Set([
    'write',
    'write_file',
    'edit',
    'edit_file',
    'apply_patch',
    'create_file',
    'replace_file_content',
    'multi_replace_file_content',
]);
const SHELL_TOOLS = new Set([
    'bash',
    'shell',
    'exec',
    'run_command',
]);
/** 无法从参数判断会不会写文件的“通用执行器”：有保护计划时直接挡住，避免绕过交付门。 */
const OPAQUE_EXEC_TOOLS = new Set([
    'run_code',
    'python',
    'python_repl',
    'execute_code',
    'code_interpreter',
    'terminal_open',
    'terminal_write',
]);
function commandLooksMutating(args) {
    const command = String(args.command ?? args.cmd ?? args.script ?? '');
    if (!command.trim())
        return false;
    return (/(?:^|[;&|]\s*)(?:cp|mv|rm|touch|tee|mkdir|chmod|chown|install|ln|unzip|zip|tar|patch|dd)\b/i.test(command) ||
        /(?:^|[;&|]\s*)(?:npm|pnpm|yarn|pip|pip3|brew|apt|apt-get)\s+(?:install|add|remove|uninstall|update|upgrade|i)\b/i.test(command) ||
        /(?:^|[;&|]\s*)git\s+(?:apply|checkout|switch|reset|clean|restore|commit|pull|merge|rebase|stash)\b/i.test(command) ||
        /\b(?:curl|wget)\b[\s\S]*(?:-o\b|--output\b|--output-document\b|-O\b)/i.test(command) ||
        /\bsed\s+-i\b/i.test(command) ||
        /\b(?:python3?|node|perl|ruby)\b[\s\S]*(?:writeFile|open\s*\([^)]*['"][wa]['"]|shutil\.(?:copy|move)|fs\.(?:write|copy|rename))/i.test(command) ||
        /\b(?:cat|echo|printf|tee)\b[\s\S]*>{1,2}\s*[^&\s]/i.test(command) ||
        />{1,2}\s*[^&\s]/i.test(command));
}
function hasDeliverable(plan) {
    return plan.units.some((u) => u.spec.deliverable);
}
/** 这份计划真正受保护的路径：所有单元的产物文件 + 成品发布目标。
 * 主代理不能绕过插件改它们；同一会话里与这份计划无关的文件不受影响。 */
function protectedPlanFilePaths(plan, rootCwd) {
    const out = new Set();
    for (const unit of plan.units) {
        for (const rel of unit.spec.outputs) {
            if (!rel.trim())
                continue;
            out.add(resolve(plan.cwd, rel));
            if (unit.spec.deliverable && !isAbsolute(rel))
                out.add(resolve(rootCwd, rel));
        }
    }
    for (const entry of plan.foundation?.deliveryPublishLog ?? []) {
        out.add(resolve(entry.targetPath));
        out.add(resolve(entry.sourcePath));
    }
    return out;
}
/** 从文件类工具参数中提取将改动的路径；提取不出时返回 null（保守拦截）。 */
function mutationTargetsOf(tool, args) {
    const directKeys = ['path', 'file_path', 'filePath', 'target', 'target_file', 'filename', 'file'];
    const found = [];
    for (const key of directKeys) {
        const value = args[key];
        if (typeof value === 'string' && value.trim())
            found.push(value.trim());
    }
    if (Array.isArray(args.files)) {
        for (const entry of args.files) {
            if (typeof entry === 'string' && entry.trim())
                found.push(entry.trim());
            else if (entry && typeof entry === 'object' && typeof entry.path === 'string') {
                found.push(String(entry.path));
            }
        }
    }
    if (found.length > 0)
        return found;
    if (tool === 'apply_patch') {
        const raw = args.patch ?? args.input ?? args.text ?? args.diff;
        if (typeof raw === 'string') {
            for (const line of raw.split(/\r?\n/)) {
                const m = /^\*\*\*\s+(?:Update|Add|Delete) File:\s*(.+?)\s*$/.exec(line);
                if (m && m[1])
                    found.push(m[1].trim());
            }
        }
    }
    return found.length > 0 ? found : null;
}
function allowedPresentationPaths(plan, rootCwd) {
    const allowed = new Set();
    const logs = plan.foundation?.deliveryPublishLog ?? [];
    for (const entry of logs) {
        if (entry.ok)
            allowed.add(resolve(entry.targetPath));
    }
    for (const unit of plan.units.filter((u) => u.spec.deliverable)) {
        for (const rel of unit.spec.outputs) {
            const related = logs.filter((entry) => entry.relPath === rel);
            // 已经明确冲突/失败的目标不当作已交付；没有日志的旧计划才回退到原定最终位置。
            if (related.some((entry) => !entry.ok))
                continue;
            if (related.length === 0)
                allowed.add(resolve(rootCwd, rel));
        }
    }
    return allowed;
}
/** 严格划分根代理与子步骤可用工具边界，彻底修复工具泄漏问题。 */
export function toolAdmittedFor(toolName, agent) {
    if (!ROOT_TOOLS.has(toolName) && !CHILD_TOOLS.has(toolName))
        return true;
    if (!agent || typeof agent !== 'object')
        return false;
    const child = isChildAgent(agent);
    return child ? CHILD_TOOLS.has(toolName) : ROOT_TOOLS.has(toolName);
}
export function extractErrorMessage(err) {
    return toPlainChineseError(err);
}
export function normalizePlanId(raw) {
    return raw;
}
