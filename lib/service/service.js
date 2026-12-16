import { classifyErrorCode, isAuthOrSetupErrorCode, isPaymentOrQuotaError, toPlainChineseError, } from '../core/errors.js';
import { asFactorId, asPlanId, asSessionId } from '../core/ids.js';
import { SCHEMA_VERSION, } from '../core/types.js';
import { createBudgetState, emptyUsage, recordPlanUsage } from '../economy/ledger.js';
import { recordObservedUsage } from '../economy/pricing.js';
import { normalizeReasoningEffort } from '../economy/effort.js';
import { appendPlanEvent } from '../core/events.js';
import { createFoundationState, DEFAULT_FOUNDATION_SETTINGS, mirrorPlanArtifacts, normalizeFoundationSettings, planWorkspaceDir, preparePlanWorkspace, publishPlanDeliverables, recordClarificationDecision, resolveUserModelPolicy, } from '../runtime/foundation.js';
import { captureCatalogSnapshot } from '../runtime/catalog.js';
import { materializeRequirementsReference } from '../verify/context.js';
import { assignClauseCoverage, createLedger, extractAskUserQuestionAnswers, extractChatFollowupEntry, extractPendingQuestionMessage, filterQuestionsForAsking, mergeClarifications, } from '../cognitive/clarification.js';
import { buildDefaultUniversalFactors, buildFactorDiscoveryPrompt, detectAvailableCapabilities, parseFactorDiscoveryJson, } from '../cognitive/factor-discovery.js';
import { buildJointDiscoveryAndPlanPrompt, buildPlannerPrompt, compilePlanDraft, parseJointPlanJson, splitBlockedUnitIntoSteps, } from '../cognitive/planner.js';
import { buildClarificationDecisionPrompt, parseClarificationDecision, } from '../cognitive/understanding.js';
import { ChildRunner, sanitizeUnitReport } from '../runtime/child-runner.js';
import { runDeterministicChecks } from '../verify/checks.js';
import { auditStateLabel } from '../verify/assertions.js';
import { resolveOptionalService, } from '../runtime/host-types.js';
import { callLlmText } from '../runtime/llm-adapter.js';
import { executePlanLoop } from '../runtime/scheduler.js';
import { WorkplanStoreV12 } from '../runtime/store.js';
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
    return text.trim() ? { role, text: text.trim() } : null;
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
    disposed = false;
    constructor(ctx, config = {}, storeDir) {
        this.ctx = ctx;
        this.config = config;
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
        const nextUsdLimit = typeof patch.usdLimitPerTask === 'number' &&
            Number.isFinite(patch.usdLimitPerTask) &&
            patch.usdLimitPerTask >= 0.01
            ? Math.round(patch.usdLimitPerTask * 100) / 100
            : prev.usdLimitPerTask;
        const next = {
            schemaVersion: prev.schemaVersion,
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
    /** 查找当前会话最新的未归档工作计划。 */
    latestPlanForSession(sessionId) {
        const all = this.store.listPlans(false).filter((p) => p.sessionId === sessionId);
        return all[0] ?? null;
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
        if (!plan)
            return '';
        const done = plan.units.filter((u) => u.state === 'done').length;
        const total = plan.units.length;
        const askFirstPending = (plan.state === 'ready' || plan.state === 'awaiting_clarification') &&
            requiresUserClarificationFirst(plan.ledger) &&
            plan.ledger.entries.length === 0;
        const stateLabel = askFirstPending
            ? '用户要求先问清楚再开始：请先调用 ask_user_question 一次性问清关键问题；用户回答后插件会自动无损融合，再调用一次 dsh_workplan_run 开始执行'
            : plan.state === 'ready'
                ? '已按融合需求与全维度要素拆解就绪，请调用 dsh_workplan_run 开始执行并等待交付'
                : plan.state === 'awaiting_clarification'
                    ? '等待用户回答补充问题后即可自动融合开工'
                    : plan.state === 'running'
                        ? `正在推进中（已完成 ${done}/${total} 步）`
                        : plan.state === 'paused_budget'
                            ? '已到达安全花费上限并暂停，请提醒用户确认预算'
                            : plan.state === 'done'
                                ? `步骤已完成，终审状态：${auditStateLabel(plan.criticReport?.auditState)}；请依据返回摘要如实汇报（若为“仅结构核对”或“未验证”必须说明）并调用 present 展示成品文件，切勿再全文 read 大型成品文件`
                                : plan.state === 'blocked'
                                    ? '有步骤受阻，等待查看或重试'
                                    : '已暂停';
        return `【工作计划 ${plan.id}】${plan.title}｜状态：${stateLabel}（${done}/${total} 步，已用 ${plan.usage.billedTokens} 额度 / 上限 ${plan.budget.limitTokens}）。`;
    }
    onAgentCreated(payload) {
        const agent = payload.agent;
        const hostTools = this.availableHostToolNames(agent);
        const isManagedChild = this.childRunner.onAgentCreated(agent, hostTools);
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
        const plan = this.store.loadPlan(binding.planId);
        if (!plan)
            return;
        const updated = recordPlanUsage(plan, delta, binding.unitId);
        this.store.savePlan(updated);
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
        else if (existingPlan && existingPlan.state === 'blocked') {
            this.store.savePlan(this.attachClarificationDecision(appendPlanEvent({ ...existingPlan, ledger: merged }, 'clarified', `已将用户新回答无损记录进需求总账（第 ${merged.revision} 版）`, { operator: 'user-answer' }), answeredDecision));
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
        const ledger = createLedger(params.taskText);
        this.sessionLedgers.set(sessionId, ledger);
        const title = ledger.originalTask.replace(/\s+/g, ' ').trim().slice(0, 44) || '待澄清复杂任务';
        const foundationSettings = normalizeFoundationSettings(settings.foundation);
        const userPolicy = foundationSettings.userModelPolicy
            ? await resolveUserModelPolicy(params.agent, this.ctx.llm)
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
            compiledLedgerRevision: 0,
            factors: [],
            contract: { sharedFiles: [], namingRules: [] },
            blackboard: [],
            units: [],
            budget: createBudgetState(settings.defaultBudgetTokens, settings.usdLimitPerTask),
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
        this.store.savePlan(placeholder);
        return placeholder;
    }
    /**
     * 根代理每步前拦截：
     * 1. 捕获 `answer_to_pending_question` 异步补答和聊天追问；
     * 2. 自动对复杂任务完成【融合需求 + 第一性原理全景维度扫描 + 3～8 步高内聚规划】；
     * 3. 严格防毒害：若首次规划因 401/鉴权或网络报错失败，绝不写入残废计划，也不把消息标为已处理！
     */
    async onPreStep(payload, next) {
        if (this.disposed || isChildAgent(payload.agent)) {
            return next();
        }
        const sessionId = payload.agent.session.id;
        const messages = payload.messages ?? payload.agent.session.messages ?? [];
        const userMessages = messages
            .map(extractMessageText)
            .filter((m) => m !== null && (m.role === 'user' || m.role === ''));
        const latestUser = userMessages[userMessages.length - 1];
        if (latestUser) {
            const pendingEntries = extractPendingQuestionMessage(latestUser.text);
            if (pendingEntries.length > 0) {
                this.ingestClarifications(sessionId, pendingEntries);
                return next();
            }
            const dedupKey = `${sessionId}:${userMessages.length}:${latestUser.text.slice(0, 80)}`;
            if (!this.handledInputs.has(dedupKey)) {
                const activePlan = this.latestPlanForSession(sessionId);
                if (activePlan &&
                    (activePlan.state === 'draft' ||
                        activePlan.state === 'ready' ||
                        activePlan.state === 'awaiting_clarification') &&
                    activePlan.ledger.originalTask !== latestUser.text) {
                    const followup = extractChatFollowupEntry(latestUser.text, String(userMessages.length));
                    if (followup) {
                        this.ingestClarifications(sessionId, [followup]);
                        this.handledInputs.add(dedupKey);
                    }
                    return next();
                }
                if (!activePlan && isComplexTaskText(latestUser.text, this.config.minComplexityScore ?? 2)) {
                    const previewLedger = createLedger(latestUser.text);
                    const hasStoredClarifications = (this.sessionLedgers.get(sessionId)?.entries.length ?? 0) > 0;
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
        const userPolicy = foundationSettings.userModelPolicy
            ? await resolveUserModelPolicy(params.agent, this.ctx.llm)
            : undefined;
        const catalogSnapshot = await captureCatalogSnapshot(this.ctx.llm, {
            provider: primary.provider,
            model: primary.model,
        });
        const planEffort = userPolicy?.mainEffort
            ? normalizeReasoningEffort(userPolicy.mainEffort, 'medium')
            : 'medium';
        const existingLedger = this.sessionLedgers.get(sessionId);
        const sessionLatest = this.latestPlanForSession(sessionId);
        const targetExistingPlan = params.existingPlan ?? (sessionLatest && sessionLatest.units.length === 0 ? sessionLatest : undefined);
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
                budget: targetExistingPlan.budget,
                usage: targetExistingPlan.usage,
                events: targetExistingPlan.events,
                createdAt: targetExistingPlan.createdAt,
                foundation,
            }, 'clarified', `已按融合后的需求总账（第 ${fusedLedger.revision} 版）完成全维度重发现与步骤重排`, { operator: 'plugin', reason: '用户回答融合后重排' })
            : {
                ...compiledPlan,
                ...(isolateCwd ? { cwd: isolateCwd } : {}),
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
                this.store.savePlan(recompiled);
                return recompiled;
            }
            const readyAfterSkip = { ...awaiting, state: 'ready', pendingQuestions: [] };
            this.store.savePlan(readyAfterSkip);
            return readyAfterSkip;
        }
        this.store.savePlan(plan);
        return plan;
    }
    async runPlan(params) {
        const sessionId = params.agent.session.id;
        let plan = params.planId
            ? this.store.loadPlan(params.planId)
            : this.latestPlanForSession(sessionId);
        if (!plan) {
            const latestMsg = [...(params.agent.session.messages ?? [])]
                .map(extractMessageText)
                .filter((m) => m !== null && m.role === 'user')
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
        if (this.runningControllers.has(plan.id)) {
            return this.store.loadPlan(plan.id) ?? plan;
        }
        const controller = new AbortController();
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
                finalPlan = appendPlanEvent(finalPlan, 'completed', `交付发布提示：${parts.join('；')}`, {
                    operator: 'plugin',
                    reason: '交付发布防覆盖检查',
                });
                this.store.savePlan(finalPlan);
            }
            return finalPlan;
        }
        finally {
            this.runningControllers.delete(plan.id);
        }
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
    async control(params) {
        const plan = this.store.loadPlan(params.planId);
        if (!plan)
            return { ok: false, note: '找不到该工作计划' };
        switch (params.action) {
            case 'hold': {
                this.runningControllers.get(plan.id)?.abort();
                const paused = appendPlanEvent({ ...plan, state: 'paused_user' }, 'paused', '已按你的要求暂停', { operator: 'user', reason: '用户要求暂停', before: plan.state, after: 'paused_user' });
                this.store.savePlan(paused);
                return { ok: true, note: '计划已暂停，已完成进度已全部保留', plan: paused };
            }
            case 'cancel': {
                this.runningControllers.get(plan.id)?.abort();
                const cancelled = appendPlanEvent({ ...plan, state: 'cancelled' }, 'cancelled', '计划已取消', { operator: 'user', reason: '用户取消', before: plan.state, after: 'cancelled' });
                this.store.savePlan(cancelled);
                return { ok: true, note: '计划已取消', plan: cancelled };
            }
            case 'archive': {
                this.runningControllers.get(plan.id)?.abort();
                const archived = { ...plan, archived: true, updatedAt: Date.now() };
                this.store.savePlan(archived);
                return { ok: true, note: '已归档收进历史记录', plan: archived };
            }
            case 'budget': {
                const nextLimit = typeof params.value === 'number' && Number.isFinite(params.value) && params.value >= 10_000
                    ? Math.floor(params.value)
                    : plan.budget.limitTokens + 400_000;
                const updated = {
                    ...plan,
                    budget: { limitTokens: nextLimit, pausedByLimit: false },
                    state: plan.state === 'paused_budget' && !params.autoResume ? 'paused_user' : plan.state,
                    updatedAt: Date.now(),
                };
                this.store.savePlan(updated);
                if (params.autoResume) {
                    const finalPlan = await this.runPlan({ agent: params.agent, planId: plan.id });
                    return { ok: true, note: '已调高安全预算上限并继续执行', plan: finalPlan };
                }
                return { ok: true, note: `已将安全预算上限调整为 ${nextLimit.toLocaleString('en-US')}`, plan: updated };
            }
            case 'run':
            case 'resume': {
                let resetUnits = plan.units.map((u) => u.state === 'blocked' || u.state === 'running' || u.state === 'repairing'
                    ? { ...u, state: 'pending' }
                    : u);
                // 终审未通过后恢复：不重跑上游，只把交付步骤重新派发做一次“按缺口定向修补”。
                // ②只重审不重写例外：终审返回无法解析＝审计通道故障而非成品缺口，
                // 此时不给交付步骤下发修补重写指令，让调度器保留成品、直接重跑终审。
                const auditChannelFailure = Boolean(plan.criticReport?.auditUnparsable);
                if (plan.state === 'blocked' &&
                    plan.criticReport &&
                    !plan.criticReport.approved &&
                    !auditChannelFailure) {
                    const deliverable = plan.units.find((u) => u.spec.deliverable);
                    if (deliverable) {
                        const gapItems = [
                            ...(plan.criticReport.gaps.length > 0
                                ? plan.criticReport.gaps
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
                this.store.savePlan(readyToRun);
                const result = await this.runPlan({ agent: params.agent, planId: plan.id });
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
                this.store.savePlan(split);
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
            case 'cleanup_stale': {
                return { ok: true, note: '清理完成' };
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
        return undefined;
    }
    dispose() {
        this.disposed = true;
        for (const ctrl of this.runningControllers.values()) {
            ctrl.abort();
        }
        this.runningControllers.clear();
    }
}
const ROOT_TOOLS = new Set([
    'dsh_workplan_plan',
    'dsh_workplan_run',
    'dsh_workplan_status',
    'dsh_workplan_control',
]);
const CHILD_TOOLS = new Set(['dsh_workplan_report']);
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
