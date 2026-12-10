// 总服务（9.1.0 第四次全量重写）：把判定/拆解/存储/执行/评审/账本接成一条线。
// 唯一持有运行期状态的地方；工具层只做参数校验与格式化。
//
// 本版（rewrite4）的定档链路（docs/rewrite4-contract.md §1）：
//   1. 拆解定稿后，逐个子任务取"共识档"（规则票 + 模型票 effortHint + 风险下限，向上取整）；
//   2. 缺失建议的边界任务，批量问一次 low 档模型补 effortHint（失败只记备注，绝不阻断）；
//   3. 用期望值选档（chooseTierByExpectedValue）：成功率 ≥ 质量目标 qualityMode 且花费最低，
//      预算只决定"跑不跑"，绝不因此降档；唯一降档是用户显式省钱模式（关键档不降）；
//   4. 写回 effortTier/effortConsensus/effortConfidence/effortCost/effortSource/effortReason；
//   5. estimatedCost = 各子任务 effortCost 之和，超过预算 90% 只在备注里预警；
//   6. 跑完按 (任务类型, 差距) 记账，校准只影响未来计划（由本次执行证明的真实成败决定）。
// 其余不变：只认真人消息 + message.id 去重、先问再做硬闸门、答案融合、终态让位、取消贯穿、
// 预算不足暂停询问、通知与看板。
import { extractTextContent } from './core/dsh-types.js';
import { classifyError, failure } from './core/errors.js';
import { fail, ok } from './core/result.js';
import { cleanTaskText, taskFingerprint } from './core/task-text.js';
import { oneLine, safeJsonParse } from './core/text.js';
import { SCHEMA_VERSION } from './core/types.js';
import { callModel, modelSelectionOf } from './adapt/llm.js';
import { Ledger } from './economy/usage.js';
import { judgeReport } from './exec/judge.js';
import { runPlan } from './exec/scheduler.js';
import { createSubagentExecutor } from './exec/subagent.js';
import { buildRepairBrief } from './exec/repair.js';
import { buildSessionNotice, buildSubtaskBrief } from './plan/brief.js';
import { decomposeLocal, needsModelPlanning, normalizeModelPayload, plannerPrompt, shortenPaths } from './plan/decompose.js';
import { chooseTierByExpectedValue, complexityScore, consensusTier, effortLineForPlan, effortPolicyFor, emptyEffortStats, isBorderline, normalizeEffortStats, recordOutcome, refineEfforts, tierOf, } from './plan/effort.js';
import { assessAmbiguity } from './plan/ambiguity.js';
import { DEFAULT_QUALITY_MODE, addNote, addUsage, createPlan, createRecord, isFinished, planProgress, refreshReady, setPlanState, summarizePlan } from './plan/plan.js';
import { pushNote } from './plan/state.js';
import { askClarification, generateQuestions, spliceAnswers, toAskQuestions } from './plan/ask.js';
import { PlanStore } from './persist/store.js';
import { TriageCache } from './triage/cache.js';
import { assessTask } from './triage/classify.js';
import { isConfirmationText, isDiscussionOnly } from './triage/rules.js';
/** 质量目标只认三个值；写错配置一律回落默认（balanced） */
export function readQualityMode(value) {
    return value === 'quality' || value === 'balanced' || value === 'economy' ? value : null;
}
/**
 * record.effortUsed（推理等级）→ 难度档：记账要的是"这次实际按哪一档花的钱"。
 * 映射口径由契约 §1.5 固定：low→light、high→heavy、max→critical。
 */
export function tierFromEffortUsed(used) {
    if (used === 'low')
        return 'light';
    if (used === 'high')
        return 'heavy';
    if (used === 'max')
        return 'critical';
    return null;
}
/** 契约 §1.7：评审也分档——轻任务 low 够用，重/关键任务 high 足够（深度靠证据门禁，不靠长空话） */
function judgeEffortFor(subtask) {
    return tierOf(subtask) === 'light' ? 'low' : 'high';
}
/** 取最后一条"真人"消息：来源标签必须是 user；缺标签时只接受不像信封的文本 */
export function latestUserMessage(messages) {
    if (!Array.isArray(messages))
        return null;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
        const message = messages[index];
        if (!message || message.role !== 'user')
            continue;
        const text = extractTextContent(message.content).trim();
        if (!text)
            continue;
        const source = message.source;
        if (source && typeof source.kind === 'string') {
            if (source.kind !== 'user')
                continue;
        }
        else if (/^<(?:goal|system-reminder|available_skills)/i.test(text) || /^Agent .* sent a message/i.test(text)) {
            continue;
        }
        return { id: typeof message.id === 'string' ? message.id : null, text };
    }
    return null;
}
/** 校验模型给的一句话概括：出现任务里没有的数字/日期（幻觉）就丢弃，改用任务原文 */
function safeIntent(value, task) {
    const clean = value.trim();
    if (!clean)
        return oneLine(task, 60);
    const tokens = clean.match(/\d{4}\s*年|\d{1,2}\s*月\s*\d{1,2}\s*日|\d+(?:\.\d+)?/g) ?? [];
    const flatTask = task.replace(/\s+/g, '');
    const bad = tokens.some((token) => !flatTask.includes(token.replace(/\s+/g, '')));
    return bad ? oneLine(task, 60) : clean.slice(0, 80);
}
export class WorkplanService {
    ctx;
    config;
    store;
    cache;
    active = new Map();
    running = new Map();
    aborts = new Map();
    seen = new Map();
    /** 每个会话最近 3 条用户消息：只作语义判定的语境参考 */
    recent = new Map();
    constructor(ctx, config = {}) {
        this.ctx = ctx;
        this.config = config;
        this.store = new PlanStore({ ...(config.storeDir ? { dir: config.storeDir } : {}) });
        this.cache = new TriageCache({ ...(config.cacheFile !== undefined ? { file: config.cacheFile } : {}) });
        this.recoverInterrupted();
    }
    // ————————————————————————— 启动恢复 —————————————————————————
    recoverInterrupted() {
        for (const row of this.store.list()) {
            if (row.legacy)
                continue;
            const loaded = this.store.load(row.planId);
            if (!loaded.ok)
                continue;
            const plan = loaded.value;
            let touched = false;
            for (const subtask of plan.subtasks) {
                const record = plan.records[subtask.id];
                if (record && (record.state === 'running' || record.state === 'judging' || record.state === 'repairing')) {
                    record.state = 'skipped';
                    record.finishedAt = Date.now();
                    touched = true;
                }
            }
            if (plan.state === 'running') {
                const moved = setPlanState(plan, 'paused', '宿主重启或插件重载：上次执行被中断，已标记为暂停');
                if (moved.ok)
                    touched = true;
            }
            if (touched)
                this.store.save(plan);
            if (['draft', 'awaiting-confirm', 'ready', 'running', 'paused', 'blocked'].includes(plan.state)) {
                this.active.set(plan.planId, plan);
            }
        }
    }
    // ————————————————————————— 会话状态 —————————————————————————
    sessionStateOf(sessionId) {
        const state = this.store.sessionState();
        return (state.sessions[sessionId] ?? {
            handledMessageIds: [],
            currentPlanId: null,
            fingerprinedAt: {},
            updatedAt: Date.now(),
        });
    }
    updateSession(sessionId, patch) {
        const state = this.store.sessionState();
        const entry = state.sessions[sessionId] ?? { handledMessageIds: [], currentPlanId: null, fingerprinedAt: {}, updatedAt: 0 };
        patch(entry);
        entry.updatedAt = Date.now();
        state.sessions[sessionId] = entry;
        this.store.saveSessionState(state);
    }
    hasHandled(sessionId, messageId) {
        return this.sessionStateOf(sessionId).handledMessageIds.includes(messageId);
    }
    markHandled(sessionId, messageId) {
        if (!messageId)
            return;
        this.updateSession(sessionId, (entry) => {
            entry.handledMessageIds.push(messageId);
            if (entry.handledMessageIds.length > 200)
                entry.handledMessageIds.splice(0, entry.handledMessageIds.length - 200);
        });
    }
    /** 只有"活着"的计划才算当前计划；done/cancelled 必须让位，否则新任务会被当成"补充"吞掉 */
    currentPlanFor(sessionId) {
        const state = this.sessionStateOf(sessionId);
        if (state.currentPlanId) {
            const inMemory = this.active.get(state.currentPlanId);
            let candidate = inMemory ?? null;
            if (!candidate) {
                const loaded = this.store.load(state.currentPlanId);
                candidate = loaded.ok ? loaded.value : null;
            }
            if (candidate) {
                if (candidate.state === 'done' || candidate.state === 'cancelled') {
                    this.updateSession(sessionId, (entry) => {
                        if (entry.currentPlanId === candidate?.planId)
                            entry.currentPlanId = null;
                    });
                }
                else {
                    this.active.set(candidate.planId, candidate);
                    return candidate;
                }
            }
        }
        const live = this.store.liveForSession(sessionId).find((row) => row.state !== 'draft');
        if (!live)
            return null;
        const loaded = this.store.load(live.planId);
        if (!loaded.ok)
            return null;
        this.active.set(loaded.value.planId, loaded.value);
        return loaded.value;
    }
    // ————————————————————————— 模型调用 —————————————————————————
    selectionOf(agent, payloadSelection) {
        if (payloadSelection && payloadSelection.provider && payloadSelection.model)
            return payloadSelection;
        return modelSelectionOf(agent);
    }
    /**
     * 一次文本调用。reasoningEffort 只改"这次用多深的脑子"，不改用户选的模型：
     * 模型选择是用户的账，推理等级是本插件按任务难度省的钱。
     */
    async callText(selection, prompt, options) {
        const target = options.reasoningEffort
            ? { ...selection, reasoningEffort: options.reasoningEffort }
            : { ...selection };
        return callModel({
            ctx: this.ctx,
            selection: target,
            prompt,
            maxTokens: options.maxTokens ?? 800,
            timeoutMs: options.timeoutMs ?? 30_000,
            expectJson: options.expectJson ?? false,
            purpose: options.purpose,
            ...(options.signal ? { signal: options.signal } : {}),
        });
    }
    // ————————————————————————— 档位策略 —————————————————————————
    /** 计划级策略：uniform 或全局关闭 → 不自适应；省钱模式只降一档且关键档不降 */
    policyFor(mode, economy) {
        return effortPolicyFor(this.config.adaptiveEffort !== false && mode !== 'uniform', economy, this.config.effortSmart !== false);
    }
    /** 执行期读计划里的模式（旧计划没有字段 → 按 adaptive，契约 §2） */
    policyForPlan(plan) {
        const mode = plan.effortMode === 'uniform' ? 'uniform' : 'adaptive';
        const economy = plan.economyMode !== undefined ? plan.economyMode === true : this.config.economyMode === true;
        return this.policyFor(mode, economy);
    }
    /** 质量目标：入参 > 计划 > 插件配置 > 默认（balanced） */
    qualityModeFor(value) {
        return readQualityMode(value) ?? readQualityMode(this.config.qualityMode) ?? DEFAULT_QUALITY_MODE;
    }
    /**
     * 逐个子任务定档（本版核心）：
     *   hint = 拆解模型顺手给的建议 → 共识档（规则/模型/风险下限向上取整）
     *   → 期望值选档（成功率 ≥ 质量目标且花费最低）
     *   → 写回六件套：档位、共识档、把握、花费、来源、理由。
     */
    assignEffortTiers(input) {
        // uniform（A/B 对照）或全局关闭自适应：统一关键档，跳过期望值（契约 §1.3 最后一条）
        const uniform = input.mode === 'uniform' || !input.policy.enabled;
        for (const subtask of input.subtasks) {
            const consensus = consensusTier(subtask, subtask.effortHint ?? null, input.policy);
            const decision = chooseTierByExpectedValue({
                subtask,
                consensus: consensus.tier,
                qualityMode: input.qualityMode,
                stats: input.stats,
                economy: input.economy,
                uniform,
            });
            subtask.effortTier = decision.tier;
            subtask.effortConsensus = consensus.tier;
            subtask.effortConfidence = decision.probability;
            subtask.effortCost = decision.cost;
            subtask.effortSource = decision.source;
            const reason = !input.policy.enabled && input.mode !== 'uniform' ? '自适应已关闭：统一关键档' : decision.reason;
            subtask.effortReason = `${consensus.votes}；${reason}`;
        }
    }
    // ————————————————————————— 难度记账 —————————————————————————
    /** 读历史记账（文件不存在 → 空档案）：校准只影响未来计划，不影响这次已经发生的事 */
    loadEffortStats() {
        try {
            return normalizeEffortStats(this.store.loadEffortStats());
        }
        catch (error) {
            // 读档失败按"没有历史"处理：历史只影响未来计划，绝不挡这次的活
            this.ctx.logger?.warn?.(`[workplan] 难度记账读取失败：${classifyError(error).message}`);
            return emptyEffortStats();
        }
    }
    /** 写回记账档案（一次执行只写一次）；失败只告警：不许因为记账写不进去改变计划结果 */
    saveEffortStats(stats) {
        try {
            const saved = this.store.saveEffortStats(stats);
            if (!saved.ok)
                this.ctx.logger?.warn?.(`[workplan] 难度记账写入失败：${saved.error.publicMessage}`);
        }
        catch (error) {
            this.ctx.logger?.warn?.(`[workplan] 难度记账写入异常：${classifyError(error).message}`);
        }
    }
    /**
     * 跑完之后记账：每个"这一轮真的执行过"的子任务记一笔。
     * 只认本轮派过活的（attempts 比开跑前多）——暂停再续跑时，上一轮已经做完的子任务
     * 结果还留在记录里，不能重复记账，否则历史成功率会被同一件事反复加权。
     * 只认判过分的（done/blocked）——用户取消/暂停导致的中断不是"难度档失败"，
     * 记进去会把账算歪（契约 §1.5 的本意是"真实成败"，不是"没跑完"）。
     * success = 机器核验通过 且 评审通过（两条都过才算成功，避免"看起来做了"混进成功率）。
     * 键 = (任务类型, 实际档 − 共识档)，差距向上/向下都夹在 −2..+2。
     * 返回记账条数（0 表示这一轮没有可记的结果，就不写盘）。
     */
    recordEffortOutcomes(plan, beforeAttempts) {
        let stats = this.loadEffortStats();
        let recorded = 0;
        for (const subtask of plan.subtasks) {
            const record = plan.records[subtask.id];
            if (!record?.effortUsed)
                continue;
            if (record.attempts <= (beforeAttempts.get(subtask.id) ?? 0))
                continue;
            if (record.state !== 'done' && record.state !== 'blocked')
                continue;
            const usedTier = tierFromEffortUsed(record.effortUsed);
            if (!usedTier)
                continue;
            const success = record.verify?.passed === true && record.judge?.passed === true;
            const consensus = subtask.effortConsensus ?? subtask.effortTier ?? 'heavy';
            stats = recordOutcome(stats, subtask.kind, consensus, usedTier, success);
            recorded += 1;
        }
        if (recorded > 0)
            this.saveEffortStats(stats);
        return recorded;
    }
    // ————————————————————————— 自动触发 —————————————————————————
    async onPreStep(payload, next) {
        try {
            await this.maybeAutoPlan(payload);
        }
        catch (error) {
            const classified = classifyError(error);
            this.ctx.logger?.warn?.(`[workplan] 自动触发失败：${classified.message}`);
        }
        return next();
    }
    async maybeAutoPlan(payload) {
        if (this.config.autoTrigger === false)
            return;
        const agent = payload.agent;
        const sessionId = agent?.session?.id;
        if (!agent || !sessionId)
            return;
        if (agent.session?.header?.parentSession || agent.session?.header?.origin === 'subagent')
            return;
        const message = latestUserMessage(payload.messages);
        if (!message?.text)
            return;
        const text = cleanTaskText(message.text).trim();
        if (text.length < 4) {
            // 极短消息正常跳过；但如果计划正"待确认"，短确认语（同意/好的）必须当作回答吸收
            const waiting = this.currentPlanFor(sessionId);
            if (waiting && waiting.state === 'awaiting-confirm' && isConfirmationText(text)) {
                this.harvestConfirmation(waiting, text, agent);
                this.markHandled(sessionId, message.id ?? '');
            }
            return;
        }
        // 双保险：纯讨论/提问/确认不建计划（classify 里也有同一道闸）
        if (isDiscussionOnly(text))
            return;
        const seenKey = `${sessionId}::${message.id ?? text.slice(0, 32)}`;
        const now = Date.now();
        if (this.seen.has(seenKey) && now - (this.seen.get(seenKey) ?? 0) < 30 * 60 * 1000)
            return;
        this.seen.set(seenKey, now);
        if (message.id && this.hasHandled(sessionId, message.id))
            return;
        const livePlan = this.currentPlanFor(sessionId);
        if (livePlan) {
            this.harvestConfirmation(livePlan, text, agent);
            this.markHandled(sessionId, message.id ?? '');
            return;
        }
        const selection = this.selectionOf(agent, payload.modelSelection);
        if (!selection)
            return;
        const context = (this.recent.get(sessionId) ?? []).slice(-3).join('\n---\n');
        this.pushRecent(sessionId, text);
        const assessment = await assessTask(text, {
            cache: this.cache,
            modelKey: `${selection.provider}/${selection.model}`,
            ...(context ? { context } : {}),
            callModelHigh: async (prompt) => {
                const answer = await this.callText(selection, prompt, {
                    maxTokens: 4_096,
                    timeoutMs: 40_000,
                    expectJson: true,
                    purpose: 'assess-second',
                    reasoningEffort: 'high',
                    ...(payload.signal ? { signal: payload.signal } : {}),
                });
                return answer.ok ? { ok: true, text: answer.value.text } : { ok: false, error: answer.error };
            },
            callModel: async (prompt) => {
                const answer = await this.callText(selection, prompt, {
                    maxTokens: 4_096,
                    timeoutMs: 40_000,
                    expectJson: true,
                    purpose: 'assess',
                    reasoningEffort: 'low',
                    ...(payload.signal ? { signal: payload.signal } : {}),
                });
                return answer.ok ? { ok: true, text: answer.value.text } : { ok: false, error: answer.error };
            },
        });
        this.cache.persist();
        // 语义意图：讨论/确认/插件讨论一律不建计划（模型判定，规则闸门之上再加一道）
        if (assessment.intentKind && assessment.intentKind !== 'task') {
            this.markHandled(sessionId, message.id ?? '');
            return;
        }
        if (assessment.intent.kind === 'meta' || assessment.intent.kind === 'ignore') {
            this.markHandled(sessionId, message.id ?? '');
            return;
        }
        if (assessment.triage.kind === 'simple') {
            this.markHandled(sessionId, message.id ?? '');
            return;
        }
        let pendingQuestions = [];
        let finalText = text;
        if (assessment.intent.kind === 'ask') {
            let questions = assessment.questions;
            if (questions.length === 0) {
                const generated = await generateQuestions({
                    task: text,
                    callModel: async (prompt) => {
                        const answer = await this.callText(selection, prompt, {
                            maxTokens: 3_072,
                            timeoutMs: 40_000,
                            expectJson: true,
                            purpose: 'questions',
                            reasoningEffort: 'low',
                            ...(payload.signal ? { signal: payload.signal } : {}),
                        });
                        return answer.ok ? { ok: true, text: answer.value.text } : { ok: false, error: answer.error };
                    },
                });
                questions = generated.questions;
            }
            if (questions.length === 0)
                questions = toAskQuestions(assessAmbiguity(text).questions);
            pendingQuestions = questions.map((item) => item.question);
            const asked = await askClarification({
                ctx: this.ctx,
                agent,
                questions,
                ...(payload.signal ? { signal: payload.signal } : {}),
            });
            if (!asked.ok) {
                const created = await this.planTask({
                    sessionId,
                    agent,
                    task: text,
                    mode: 'auto',
                    assessment: {
                        triage: assessment.triage,
                        intent: { kind: 'ask', questions: pendingQuestions, reason: assessment.intent.reason, source: assessment.intent.source },
                        questions,
                        source: assessment.source,
                    },
                    pendingQuestions,
                    sourceMessageId: message.id,
                    selection,
                });
                if (created.ok && created.value.plan)
                    this.markHandled(sessionId, message.id ?? '');
                return;
            }
            finalText = spliceAnswers(text, questions, asked.answers);
            pendingQuestions = [];
        }
        const created = await this.planTask({
            sessionId,
            agent,
            task: finalText,
            mode: 'auto',
            assessment: {
                triage: assessment.triage,
                intent: { kind: 'clear', questions: [], reason: assessment.intent.reason, source: assessment.intent.source },
                questions: [],
                source: assessment.source,
            },
            pendingQuestions,
            sourceMessageId: message.id,
            selection,
        });
        this.markHandled(sessionId, message.id ?? '');
        if (!created.ok || !created.value.plan)
            return;
        const plan = created.value.plan;
        if (this.config.autoRun === false || assessment.source === 'fallback' || pendingQuestions.length > 0) {
            addNote(plan, pendingQuestions.length > 0 ? '等待用户确认，未自动执行' : '已建计划，未自动执行（模型不可用或自动执行被关闭）');
            this.store.save(plan);
            return;
        }
        addNote(plan, '已自动开始执行（可用 dsh_workplan_control hold 暂停）');
        this.store.save(plan);
        void this.runPlanFor({ sessionId, planId: plan.planId, agent, mode: 'async' });
    }
    // ————————————————————————— 吸收用户确认 —————————————————————————
    /**
     * 已有活计划时，后续真人消息按"对计划的确认/补充"处理：
     *   - 计划在"待确认"：这条消息就是回答，按原问题顺序拼回任务，清空问题并继续跑；
     *   - 计划已就绪/在跑/暂停：把短的补充并进任务（后续任务书会用到），不重复提问。
     */
    harvestConfirmation(plan, text, agent) {
        const clean = text.trim();
        if (!clean || clean.length > 400)
            return;
        if (plan.state === 'done' || plan.state === 'cancelled')
            return;
        if (plan.task.includes(clean))
            return;
        if (plan.pendingQuestions.length > 0) {
            const questions = [...plan.pendingQuestions];
            plan.task = spliceAnswers(plan.task, questions, [clean]);
            plan.taskSummary = oneLine(plan.task, 200);
            plan.pendingQuestions = [];
            const moved = setPlanState(plan, 'ready', '用户已确认，问题清单清空');
            if (!moved.ok)
                plan.state = 'ready';
            refreshReady(plan);
            addNote(plan, `已吸收用户确认：${oneLine(clean, 80)}`);
            this.store.save(plan);
            this.active.set(plan.planId, plan);
            if (this.config.autoRun !== false && plan.triage.source !== 'fallback') {
                void this.runPlanFor({
                    sessionId: plan.sessionId ?? agent.session?.id ?? '',
                    planId: plan.planId,
                    agent,
                    mode: 'async',
                });
            }
            return;
        }
        if (clean.length <= 200 && !/^(你好|您好|谢谢|多谢|好的|ok|收到)[\s!！。.]*$/i.test(clean)) {
            plan.task = `${plan.task}\n\n【用户补充确认·追加】\n${clean}`;
            plan.taskSummary = oneLine(plan.task, 200);
            addNote(plan, `已吸收用户补充：${oneLine(clean, 80)}`);
            this.store.save(plan);
            this.active.set(plan.planId, plan);
        }
    }
    // ————————————————————————— 建计划 —————————————————————————
    async planTask(input) {
        const text = cleanTaskText(String(input.task ?? '')).trim();
        if (!text)
            return fail(failure('CONFIG_INVALID', '任务内容是空的'));
        if (text.length > 8_000)
            return fail(failure('CONFIG_INVALID', '任务描述超过 8000 字，请精简后再试'));
        const mode = input.mode ?? 'auto';
        const fingerprint = taskFingerprint(text);
        const liveRows = this.store.liveForSession(input.sessionId);
        for (const row of liveRows) {
            const loaded = this.store.load(row.planId);
            if (!loaded.ok)
                continue;
            if (loaded.value.fingerprint === fingerprint) {
                this.active.set(loaded.value.planId, loaded.value);
                return ok({
                    decision: 'plan',
                    triage: loaded.value.triage,
                    plan: loaded.value,
                    strategy: 'existing',
                    note: `同一任务已有活计划 ${loaded.value.planId}，不重复建`,
                });
            }
        }
        // 档位/质量目标/省钱模式在建计划时定死，后面拆解/定档/执行都读这一份（预算永远不改档）
        const effortMode = input.effortMode === 'uniform' ? 'uniform' : 'adaptive';
        const economyMode = input.economyMode !== undefined ? input.economyMode === true : this.config.economyMode === true;
        const qualityMode = this.qualityModeFor(input.qualityMode);
        const effortPolicy = this.policyFor(effortMode, economyMode);
        const selection = input.selection ?? this.selectionOf(input.agent);
        const assessment = input.assessment ??
            (mode === 'force'
                ? {
                    triage: { kind: 'complex', confidence: 1, reason: '用户要求直接建计划', source: 'explicit' },
                    intent: { kind: 'clear', questions: [], reason: '强制建计划', source: 'fallback' },
                    questions: [],
                    source: 'rule',
                }
                : await assessTask(text, {
                    cache: this.cache,
                    modelKey: selection ? `${selection.provider}/${selection.model}` : 'unknown',
                    ...(selection
                        ? {
                            callModel: async (prompt) => {
                                const answer = await this.callText(selection, prompt, {
                                    maxTokens: 4_096,
                                    timeoutMs: 40_000,
                                    expectJson: true,
                                    purpose: 'assess',
                                    reasoningEffort: 'low',
                                });
                                return answer.ok ? { ok: true, text: answer.value.text } : { ok: false, error: answer.error };
                            },
                        }
                        : {}),
                }));
        if (mode !== 'force' && assessment.triage.kind === 'simple') {
            return ok({ decision: 'skip', triage: assessment.triage, plan: null, strategy: 'none', note: '简单任务：插件不参与执行' });
        }
        const local = decomposeLocal(text);
        let subtasks = [...local.subtasks];
        let strategy = local.strategy;
        let intent = shortenPaths(text.replace(/\s+/g, ' ')).slice(0, 60);
        let degradation = null;
        let warnings = [];
        let planningUsage = null;
        if (selection && needsModelPlanning(text, local)) {
            const answer = await this.callText(selection, plannerPrompt(text), {
                maxTokens: 6_144,
                timeoutMs: this.config.plannerTimeoutMs ?? 60_000,
                expectJson: true,
                purpose: 'decompose',
                reasoningEffort: 'high',
            });
            if (answer.ok) {
                planningUsage = answer.value;
                let normalized = normalizeModelPayload(safeJsonParse(answer.value.text), text);
                if (!normalized.ok) {
                    const retry = await this.callText(selection, plannerPrompt(text, normalized.error.message), {
                        maxTokens: 6_144,
                        timeoutMs: this.config.plannerTimeoutMs ?? 60_000,
                        expectJson: true,
                        purpose: 'decompose-retry',
                        reasoningEffort: 'high',
                    });
                    if (retry.ok)
                        normalized = normalizeModelPayload(safeJsonParse(retry.value.text), text);
                }
                if (normalized.ok) {
                    subtasks = [...normalized.value.subtasks];
                    strategy = 'model';
                    intent = safeIntent(normalized.value.intent, text);
                    warnings = normalized.value.warnings;
                    degradation = null;
                }
                else {
                    degradation = `模型拆解未通过（${normalized.error.publicMessage}），已退回本地规则拆解`;
                }
            }
            else {
                degradation = `模型拆解不可用（${answer.error.publicMessage}），已退回本地规则拆解`;
            }
        }
        if (strategy !== 'model' && degradation === null)
            degradation = local.degradation;
        // 拆解定稿 → （可选）边界任务补模型票 → 逐个子任务期望值选档
        const effortNotes = [];
        if (effortMode !== 'uniform' && effortPolicy.enabled && effortPolicy.smart && selection) {
            // 只补"没有模型票、且落在档位边界带"的任务：一次调用、low 档，失败只记备注。
            // 传的是同一批子任务对象（只是筛掉已有票的），所以补票直接写回原对象，不会覆盖拆解给的票。
            const needHint = subtasks.filter((item) => !item.effortHint && isBorderline(complexityScore(item).score, effortPolicy));
            if (needHint.length > 0) {
                const refined = await refineEfforts(needHint, {
                    policy: effortPolicy,
                    callModel: async (prompt) => {
                        const answer = await this.callText(selection, prompt, {
                            maxTokens: 1_024,
                            timeoutMs: 20_000,
                            expectJson: true,
                            purpose: 'refine-effort',
                            reasoningEffort: 'low',
                        });
                        return answer.ok ? ok(answer.value.text) : fail(answer.error);
                    },
                });
                if (refined.error)
                    effortNotes.push(`边界定档未生效（${refined.error.publicMessage}），已保持规则档`);
                else if (refined.refined > 0)
                    effortNotes.push(`边界任务由模型定档 ${refined.refined} 个`);
            }
        }
        this.assignEffortTiers({
            subtasks,
            mode: effortMode,
            qualityMode,
            policy: effortPolicy,
            economy: economyMode,
            stats: this.loadEffortStats(),
        });
        // 计划花费 = 每个子任务期望值选档给出的花费之和（不另算一套口径）
        const estimatedCost = subtasks.reduce((sum, item) => sum + (item.effortCost ?? 0), 0);
        // 档位模式、质量目标与预估花费随计划一起落档（createPlan 负责默认值与校验，单一事实来源）
        const plan = createPlan({
            task: text,
            intent,
            taskSummary: oneLine(cleanTaskText(text), 200),
            subtasks,
            triage: assessment.triage,
            sessionId: input.sessionId,
            sourceMessageId: input.sourceMessageId ?? null,
            fingerprint,
            cwd: this.resolveCwd(input.agent),
            pendingQuestions: input.pendingQuestions ?? [],
            degradation,
            effortMode,
            qualityMode,
            economyMode,
            estimatedCost,
            ...(this.config.maxTokens ? { budget: { maxTokens: Math.max(2_000, this.config.maxTokens) } } : {}),
        });
        if (planningUsage) {
            addUsage(plan, {
                requests: planningUsage.requests,
                inputTokens: planningUsage.usage.inputTokens,
                outputTokens: planningUsage.usage.outputTokens,
                cacheReadTokens: planningUsage.usage.cacheReadTokens,
                cacheWriteTokens: planningUsage.usage.cacheWriteTokens,
            });
        }
        addNote(plan, `拆解策略：${strategy}；子任务 ${subtasks.length} 个`);
        addNote(plan, effortLineForPlan(subtasks));
        for (const note of effortNotes)
            addNote(plan, note);
        for (const note of local.notes)
            addNote(plan, note);
        for (const warning of warnings)
            addNote(plan, warning);
        for (const note of assessAmbiguity(text).notes)
            addNote(plan, note);
        // 只预警、不降档：钱不够就跑到那一步暂停问用户（契约 §1.7）
        const overBudgetAt = Math.floor(plan.budget.maxTokens * 0.9);
        if (estimatedCost > overBudgetAt) {
            addNote(plan, `预计花费 ${estimatedCost} 超过预算 90%，可能中途暂停`);
        }
        if (plan.pendingQuestions.length > 0) {
            const moved = setPlanState(plan, 'awaiting-confirm', `等待用户确认 ${plan.pendingQuestions.length} 个问题`);
            if (!moved.ok)
                plan.state = 'awaiting-confirm';
        }
        else {
            const moved = setPlanState(plan, 'ready', '计划已就绪');
            if (!moved.ok)
                plan.state = 'ready';
        }
        this.store.save(plan);
        this.active.set(plan.planId, plan);
        this.updateSession(input.sessionId, (entry) => {
            entry.currentPlanId = plan.planId;
        });
        this.store.appendEvent(plan.planId, {
            kind: 'plan-created',
            strategy,
            triage: assessment.triage.kind,
            degradation,
            effortMode,
            economyMode,
            qualityMode,
            estimatedCost,
        });
        return ok({
            decision: 'plan',
            triage: assessment.triage,
            plan,
            strategy,
            note: `已建计划 ${plan.planId}，共 ${plan.subtasks.length} 个子任务`,
        });
    }
    pushRecent(sessionId, text) {
        const list = this.recent.get(sessionId) ?? [];
        list.push(text.slice(0, 200));
        if (list.length > 3)
            list.splice(0, list.length - 3);
        this.recent.set(sessionId, list);
    }
    resolveCwd(agent) {
        const session = agent?.session;
        if (session) {
            try {
                const service = this.ctx.get('workingDirectory');
                const value = service?.get?.(session);
                if (typeof value === 'string' && value.trim())
                    return value.trim();
            }
            catch {
                // 继续用会话头兜底
            }
            const headerCwd = session.header?.cwd;
            if (typeof headerCwd === 'string' && headerCwd.trim())
                return headerCwd.trim();
        }
        return this.config.cwd ?? process.cwd();
    }
    resolvePlan(sessionId, planId) {
        if (planId) {
            const inMemory = this.active.get(planId);
            if (inMemory)
                return ok(inMemory);
            const loaded = this.store.load(planId);
            if (loaded.ok)
                this.active.set(planId, loaded.value);
            return loaded;
        }
        const current = this.currentPlanFor(sessionId);
        if (current)
            return ok(current);
        const latest = this.store.latestForSession(sessionId);
        if (!latest)
            return fail(failure('PLAN_NOT_FOUND', '当前会话还没有计划；请先调用 dsh_workplan_plan 建计划'));
        return this.store.load(latest.planId);
    }
    // ————————————————————————— 执行 —————————————————————————
    buildJudge(plan, agent, selection, effortPolicy) {
        const ledger = new Ledger(plan);
        return async (subtask, report, verify) => {
            if (!selection) {
                return ok({ passed: false, score: 0, gaps: ['没有可用的会话模型，无法独立评审'], reason: '模型不可用' });
            }
            const effort = judgeEffortFor(subtask);
            return judgeReport(async (prompt) => {
                const answer = await this.callText(selection, prompt, {
                    maxTokens: 4_096,
                    timeoutMs: 60_000,
                    expectJson: true,
                    purpose: 'judge',
                    reasoningEffort: effort,
                });
                if (!answer.ok)
                    return fail(answer.error);
                ledger.add({
                    requests: answer.value.requests,
                    inputTokens: answer.value.usage.inputTokens,
                    outputTokens: answer.value.usage.outputTokens,
                    cacheReadTokens: answer.value.usage.cacheReadTokens,
                    cacheWriteTokens: answer.value.usage.cacheWriteTokens,
                    estimatedTokens: 0,
                });
                return ok(answer.value.text);
            }, { task: plan.task, subtask, report, verify });
        };
    }
    buildBrief(plan) {
        return (subtask, gaps) => {
            const upstream = plan.subtasks
                .filter((item) => subtask.dependsOn.includes(item.id))
                .map((item) => `${item.id} ${item.title}：${oneLine(plan.records[item.id]?.report?.summary ?? '已完成', 120)}`);
            const brief = buildSubtaskBrief(subtask, {
                task: plan.task,
                taskSummary: plan.taskSummary,
                upstream,
                maxTokens: 900,
            });
            return gaps.length > 0 ? buildRepairBrief(brief, gaps) : brief;
        };
    }
    async runPlanFor(input) {
        const resolved = this.resolvePlan(input.sessionId, input.planId);
        if (!resolved.ok)
            return fail(resolved.error);
        const plan = resolved.value;
        if (plan.state === 'cancelled')
            return fail(failure('PLAN_STATE_INVALID', '计划已取消'));
        if (plan.state === 'awaiting-confirm') {
            return fail(failure('PLAN_NOT_READY', '计划还在等待用户确认', { detail: { questions: plan.pendingQuestions } }));
        }
        if (plan.state === 'done') {
            const progress = planProgress(plan);
            return ok({ state: plan.state, done: progress.done, total: progress.total, blocked: [], summary: summarizePlan(plan), usage: plan.usage });
        }
        const existing = this.running.get(plan.planId);
        if (existing)
            return existing;
        if (!plan.cwd) {
            plan.cwd = this.resolveCwd(input.agent);
            this.store.save(plan);
        }
        const selection = this.selectionOf(input.agent);
        if (!selection)
            return fail(failure('MODEL_UNAVAILABLE', '当前会话没有可用的模型选择，无法执行计划'));
        // 执行期档位策略：旧计划没有字段按 adaptive；预算从不改档（只决定跑不跑）
        const effortPolicy = this.policyForPlan(plan);
        const effortDeps = { effortPolicy, adaptiveEffort: effortPolicy.enabled };
        const ledger = new Ledger(plan);
        const executor = createSubagentExecutor({
            ctx: this.ctx,
            parent: input.agent ?? { id: input.sessionId },
            cwd: plan.cwd,
            ...(this.config.subtaskTimeoutMs !== undefined ? { timeoutMs: this.config.subtaskTimeoutMs } : {}),
        });
        const controller = new AbortController();
        this.aborts.set(plan.planId, controller);
        if (input.signal) {
            if (input.signal.aborted)
                controller.abort(input.signal.reason);
            else
                input.signal.addEventListener('abort', () => controller.abort(input.signal?.reason), { once: true });
        }
        if (plan.pendingQuestions.length > 0) {
            plan.pendingQuestions = [];
            setPlanState(plan, 'ready', '用户已确认，问题清单清空');
            this.store.save(plan);
        }
        refreshReady(plan);
        // 记账基线：本轮开跑前每个子任务被派过几次活（用来区分"这一轮做的"和"上一轮做完的"）
        const beforeAttempts = new Map(plan.subtasks.map((subtask) => [subtask.id, plan.records[subtask.id]?.attempts ?? 0]));
        const work = (async () => {
            const outcome = await runPlan(plan, {
                executor,
                judge: this.buildJudge(plan, input.agent, selection, effortPolicy),
                verifyContext: { cwd: plan.cwd ?? this.resolveCwd(input.agent), signal: controller.signal, ignorePaths: [this.store.dir] },
                persist: (item) => {
                    this.store.save(item);
                },
                ledger,
                concurrency: this.config.maxConcurrency ?? 2,
                maxRepairs: this.config.maxRepairs ?? 1,
                buildBrief: this.buildBrief(plan),
                ...effortDeps,
            }, { signal: controller.signal });
            // 记账：跑完（含被取消/中止）都按"实际用过的档位 + 真实成败"记一笔，只影响未来计划
            const recorded = this.recordEffortOutcomes(plan, beforeAttempts);
            if (recorded > 0) {
                this.store.appendEvent(plan.planId, { kind: 'effort-recorded', count: recorded });
            }
            if (!outcome.ok)
                return fail(outcome.error);
            this.store.save(plan);
            this.store.appendEvent(plan.planId, {
                kind: 'run-finished',
                state: outcome.value.state,
                done: outcome.value.done,
                total: outcome.value.total,
            });
            this.updateSession(input.sessionId, (entry) => {
                entry.currentPlanId = plan.state === 'done' || plan.state === 'cancelled' ? null : plan.planId;
            });
            return ok({
                state: outcome.value.state,
                done: outcome.value.done,
                total: outcome.value.total,
                blocked: outcome.value.blocked,
                summary: outcome.value.summary,
                usage: plan.usage,
            });
        })();
        this.running.set(plan.planId, work);
        try {
            if ((input.mode ?? 'wait') === 'async') {
                work.finally(() => this.running.delete(plan.planId));
                return ok({
                    state: 'running',
                    done: planProgress(plan).done,
                    total: plan.subtasks.length,
                    blocked: [],
                    summary: '已在后台开始执行；用 dsh_workplan_status 查看进度',
                    usage: plan.usage,
                });
            }
            return await work;
        }
        finally {
            if ((input.mode ?? 'wait') !== 'async')
                this.running.delete(plan.planId);
            if (this.aborts.get(plan.planId) === controller)
                this.aborts.delete(plan.planId);
        }
    }
    // ————————————————————————— 查询与控制 —————————————————————————
    status(sessionId, planId) {
        const resolved = this.resolvePlan(sessionId, planId);
        if (!resolved.ok)
            return fail(resolved.error);
        const plan = resolved.value;
        const progress = planProgress(plan);
        return ok({
            planId: plan.planId,
            state: plan.state,
            progress: {
                done: progress.done,
                total: progress.total,
                percent: progress.percent,
                ready: progress.ready,
                blocked: progress.blocked,
                waiting: progress.waiting,
                skipped: progress.skipped,
            },
            usage: plan.usage,
            budget: { maxTokens: plan.budget.maxTokens, reserveTokens: plan.budget.reserveTokens },
            summary: summarizePlan(plan),
            next: plan.subtasks.filter((item) => plan.records[item.id]?.state === 'ready').map((item) => item.id),
            pendingQuestions: [...plan.pendingQuestions],
            degradation: plan.degradation,
        });
    }
    async control(input) {
        const resolved = this.resolvePlan(input.sessionId, input.planId);
        if (!resolved.ok)
            return fail(resolved.error);
        const plan = resolved.value;
        if (input.action === 'hold') {
            this.aborts.get(plan.planId)?.abort(new Error('HELD_BY_USER'));
            this.interruptChildren(plan, input.agent);
            this.markInFlightSkipped(plan);
            if (plan.state === 'running')
                setPlanState(plan, 'paused', '用户暂停了计划');
            else
                addNote(plan, '用户要求暂停（当前不在执行中）');
            this.store.save(plan);
            return ok({ planId: plan.planId, action: 'hold', state: plan.state, note: '已暂停；恢复用 control(action:"resume")', newPlanId: null });
        }
        if (input.action === 'cancel') {
            this.aborts.get(plan.planId)?.abort(new Error('CANCELLED_BY_USER'));
            this.interruptChildren(plan, input.agent);
            this.markInFlightSkipped(plan);
            if (plan.state !== 'cancelled' && plan.state !== 'done')
                setPlanState(plan, 'cancelled', '用户取消了计划');
            this.store.save(plan);
            this.updateSession(input.sessionId, (entry) => {
                if (entry.currentPlanId === plan.planId)
                    entry.currentPlanId = null;
            });
            return ok({ planId: plan.planId, action: 'cancel', state: plan.state, note: '已取消', newPlanId: null });
        }
        if (input.action === 'budget') {
            const value = Math.floor(Number(input.value ?? 0));
            if (!Number.isFinite(value) || value < 2_000)
                return fail(failure('CONFIG_INVALID', '预算至少 2000 tokens'));
            plan.budget.maxTokens = value;
            plan.budget.reserveTokens = Math.min(plan.budget.reserveTokens, Math.floor(value * 0.15));
            addNote(plan, `预算调整为 ${value}`);
            this.store.save(plan);
            return ok({ planId: plan.planId, action: 'budget', state: plan.state, note: `预算已调整为 ${value} tokens`, newPlanId: null });
        }
        if (input.action === 'replan') {
            if (plan.state !== 'cancelled' && plan.state !== 'done')
                setPlanState(plan, 'cancelled', '计划被重新拆解取代');
            this.store.save(plan);
            const decision = await this.planTask({
                sessionId: input.sessionId,
                ...(input.agent ? { agent: input.agent } : {}),
                task: plan.task,
                mode: 'force',
                selection: this.selectionOf(input.agent),
                // 重拆沿用原计划的对照/省钱/质量口径：A/B 或省钱的账不能因为重拆就被悄悄改掉
                effortMode: plan.effortMode === 'uniform' ? 'uniform' : 'adaptive',
                economyMode: plan.economyMode !== undefined ? plan.economyMode === true : this.config.economyMode === true,
                qualityMode: this.qualityModeFor(plan.qualityMode),
            });
            if (!decision.ok)
                return fail(decision.error);
            const newPlanId = decision.value.plan?.planId ?? plan.planId;
            return ok({ planId: newPlanId, action: 'replan', state: 'draft', note: '已按原任务重新拆解，旧计划取消', newPlanId });
        }
        if (plan.state !== 'running') {
            const moved = setPlanState(plan, 'running', '用户要求继续执行');
            if (!moved.ok)
                return fail(moved.error);
            this.store.save(plan);
        }
        const resumed = await this.runPlanFor({
            sessionId: input.sessionId,
            planId: plan.planId,
            ...(input.agent ? { agent: input.agent } : {}),
        });
        if (!resumed.ok)
            return fail(resumed.error);
        return ok({ planId: plan.planId, action: 'resume', state: resumed.value.state, note: resumed.value.summary, newPlanId: null });
    }
    markInFlightSkipped(plan) {
        for (const subtask of plan.subtasks) {
            const record = plan.records[subtask.id];
            if (!record)
                continue;
            if (record.state === 'running' || record.state === 'judging' || record.state === 'repairing') {
                record.state = 'skipped';
                record.finishedAt = Date.now();
            }
        }
    }
    interruptChildren(plan, agent) {
        const service = this.ctx.get('subagents');
        if (!agent || !service || typeof service.interrupt !== 'function')
            return;
        for (const subtask of plan.subtasks) {
            const record = plan.records[subtask.id];
            if (!record?.childId)
                continue;
            if (record.state !== 'running' && record.state !== 'judging' && record.state !== 'repairing')
                continue;
            try {
                service.interrupt(record.childId, { kind: 'ancestor', agent });
            }
            catch {
                // 子代理已结束
            }
        }
    }
    // ————————————————————————— 提示与看板 —————————————————————————
    notice(sessionId) {
        if (!sessionId)
            return '';
        const plan = this.currentPlanFor(sessionId);
        if (!plan)
            return '';
        if (plan.state === 'done' || plan.state === 'cancelled')
            return '';
        const progress = planProgress(plan);
        const confirmed = plan.task.includes('【用户补充确认');
        const noAsk = confirmed ? '（用户已确认，不要再问用户）' : '';
        if (plan.state === 'awaiting-confirm') {
            const questions = plan.pendingQuestions.slice(0, 2).join('；') || '有信息需要确认';
            return `【工作计划】${plan.planId} 需要先向你确认：${questions}。得到明确答复后再用 dsh_workplan_run 执行。`;
        }
        if (plan.state === 'blocked') {
            const blockedIds = plan.subtasks.filter((item) => plan.records[item.id]?.state === 'blocked').map((item) => item.id);
            const waitingIds = plan.subtasks.filter((item) => plan.records[item.id]?.state === 'waiting').map((item) => item.id);
            if (blockedIds.length > 0) {
                return `【工作计划】${plan.planId} 卡住了（${blockedIds.join('、')}${waitingIds.length > 0 ? `，${waitingIds.length} 个在等上游` : ''}）${noAsk}；用 dsh_workplan_status 看原因，用 control resume 重试或 control cancel 取消。`;
            }
            return `【工作计划】${plan.planId} 在等上游（${waitingIds.join('、') || '无'}）${noAsk}；用 control resume 重试。`;
        }
        if (plan.state === 'paused') {
            return `【工作计划】${plan.planId} 已暂停，进度 ${progress.done}/${progress.total}${noAsk}；用 control(action:"resume") 继续。`;
        }
        if (plan.state === 'running') {
            return `【工作计划】${plan.planId} 正在执行，进度 ${progress.done}/${progress.total}${noAsk}；用 dsh_workplan_run(mode:"wait") 等结果，不要重复做同样的活。`;
        }
        const next = plan.subtasks.filter((item) => plan.records[item.id]?.state === 'ready').map((item) => item.id);
        return (buildSessionNotice({
            planId: plan.planId,
            state: plan.state,
            next,
            done: progress.done,
            total: progress.total,
            ...(progress.blocked > 0 ? { blocked: plan.subtasks.filter((item) => plan.records[item.id]?.state === 'blocked').map((item) => item.id) } : {}),
        }) + noAsk);
    }
    lessons(limit = 8) {
        const lessons = [];
        for (const row of this.store.list().slice(0, 12)) {
            if (row.legacy)
                continue;
            const loaded = this.store.load(row.planId);
            if (!loaded.ok)
                continue;
            for (const subtask of loaded.value.subtasks) {
                const record = loaded.value.records[subtask.id];
                const gaps = record?.judge?.gaps ?? record?.verify?.gaps ?? (record?.failure ? [record.failure.publicMessage] : []);
                if (!gaps || gaps.length === 0)
                    continue;
                lessons.push(`${row.planId}/${subtask.id} ${subtask.title}：${gaps[0] ?? ''}`.slice(0, 200));
                if (lessons.length >= Math.max(1, Math.min(20, limit)))
                    return lessons;
            }
        }
        return lessons;
    }
    noteForSession(sessionId, note) {
        const plan = this.currentPlanFor(sessionId);
        if (!plan)
            return;
        pushNote(plan, note);
        this.store.appendEvent(plan.planId, { kind: 'note', note: oneLine(note, 200) });
        this.store.save(plan);
    }
    payload() {
        const rows = this.store.list().map((item) => ({
            planId: item.planId,
            sessionId: item.sessionId,
            task: item.task,
            state: item.state,
            done: item.done,
            total: item.total,
            updatedAt: item.updatedAt,
            ...(item.legacy ? { legacy: true } : {}),
        }));
        const active = rows.filter((row) => {
            const plan = this.active.get(row.planId);
            return plan ? !['done', 'cancelled'].includes(plan.state) : false;
        });
        return { version: '9.1.0', updatedAt: Date.now(), plans: rows, active };
    }
    planDetail(planId) {
        const loaded = this.store.load(planId);
        return loaded.ok ? loaded.value : null;
    }
    dispose() {
        for (const controller of this.aborts.values()) {
            try {
                controller.abort(new Error('PLUGIN_DISPOSED'));
            }
            catch {
                // 已中断
            }
        }
        this.aborts.clear();
        this.cache.persist();
        this.running.clear();
    }
}
export const createEmptyRecord = createRecord;
export const schemaVersion = SCHEMA_VERSION;
export const planStatesAreFinished = isFinished;
