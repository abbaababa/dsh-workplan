// 总服务：把"判定 / 拆解 / 存储 / 执行 / 评审 / 账本"接成一条线。
// 这里是唯一持有运行期状态的地方；工具层只做参数校验与格式化。
import { failure } from './core/errors.js';
import { fail, ok } from './core/result.js';
import { stableId } from './core/ids.js';
import { cleanTaskText, taskFingerprint } from './core/task-text.js';
import { safeJsonParse } from './core/text.js';
import { ModelRegistry } from './adapt/registry.js';
import { resolveCapability } from './adapt/resolve.js';
import { callAdapted } from './adapt/runner.js';
import { parseStructured } from './adapt/protocol.js';
import { Ledger } from './economy/usage.js';
import { judgeReport } from './exec/judge.js';
import { runPlan } from './exec/scheduler.js';
import { createSubagentExecutor } from './exec/subagent.js';
import { verifyReport } from './exec/verify.js';
import { PLANNER_INSTRUCTION, decomposeLocal, needsModelPlanning, normalizeModelPayload, shortenPaths } from './plan/decompose.js';
import { addNote, createPlan, nextReadyIds, planProgress, setPlanState, setSubtaskState, summarizePlan } from './plan/plan.js';
import { PlanStore } from './persist/store.js';
import { TriageCache } from './triage/cache.js';
import { classifyTask } from './triage/classify.js';
import { isQuestionOnly } from './triage/rules.js';
import { assessAmbiguity, isMetaAboutPlugin } from './plan/ambiguity.js';
import { classifyIntent } from './triage/intent.js';
import { ruleTriage } from './triage/rules.js';
function contentToText(content) {
    if (typeof content === 'string')
        return content;
    if (!Array.isArray(content))
        return '';
    return content
        .map((part) => (part && typeof part === 'object' && typeof part.text === 'string' ? part.text : ''))
        .filter(Boolean)
        .join('\n');
}
/** 插件自己注入的提示、系统提醒、模型切换通知都不算「用户新任务」 */
function isSyntheticMessage(text) {
    return /^(【工作计划|\[model changed|The user switched|<system-reminder|<skill_content|<!-- WORKPLAN)/i.test(text.trim());
}
/** 取最后一条真实的用户消息（跳过工具结果与合成提示） */
export function latestUserText(messages) {
    if (!Array.isArray(messages))
        return null;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
        const message = messages[index];
        if (!message || message.role !== 'user')
            continue;
        const text = contentToText(message.content).trim();
        if (!text)
            continue;
        if (isSyntheticMessage(text))
            continue;
        return text;
    }
    return null;
}
/** 这段文本像不像"要干活的活"（有产物/动作），而不是纯提问 */
export function looksLikeWorkRequest(text) {
    // 提问句（结尾问号/吗/呢，且没有文件产物或编号步骤）不自动执行：
    // 建计划可以，但绝不拿子代理去回答一句本该直接回答的问话。
    if (isQuestionOnly(text))
        return false;
    if (/(实现|修复|重构|开发|部署|编写|写一个|做一个|生成|整理|分析|研究|评估|对比|诊断|审查|复盘|排查|优化|迁移|测试|设计|规划|拆解|导出|创建|修改|制作|调研|核对|计算)/.test(text))
        return true;
    if (/(报告|文档|表格|清单|脚本|代码|方案|计划|ppt|幻灯片|readme|说明书|图表|文件)/i.test(text))
        return true;
    if (/(\/Users\/|\.(ts|js|json|md|csv|xlsx|docx|pdf|py|html)\b)/i.test(text))
        return true;
    const listLines = text.split(/\r?\n/).filter((line) => /^\s*(?:\d+[.、)）]|[-*•])\s+\S/.test(line)).length;
    return listLines >= 2;
}
export class WorkplanService {
    ctx;
    config;
    store;
    registry;
    triageCache;
    active = new Map();
    autoSeen = new Map();
    aborts = new Map();
    intentCache = new Map();
    running = new Map();
    constructor(ctx, config = {}) {
        this.ctx = ctx;
        this.config = config;
        this.store = new PlanStore({ ...(config.storeDir ? { dir: config.storeDir } : {}) });
        this.registry = new ModelRegistry({
            ...(config.modelRegistryFile !== undefined ? { file: config.modelRegistryFile } : {}),
        });
        this.triageCache = new TriageCache({
            ...(config.triageCacheFile !== undefined ? { file: config.triageCacheFile } : {}),
        });
        this.recoverInterrupted();
    }
    /**
     * 启动时恢复：宿主重启或插件热重载会杀掉正在跑的调度器，
     * 但计划文件里可能还留着 running。这里统一改成"暂停"，在途子任务标"已跳过"，
     * 绝不能让界面继续显示"正在做"。
     */
    recoverInterrupted() {
        try {
            for (const entry of this.store.list()) {
                const loaded = this.store.load(entry.planId);
                if (!loaded.ok)
                    continue;
                const plan = loaded.value;
                let touched = false;
                for (const subtask of plan.subtasks) {
                    const record = plan.records[subtask.id];
                    if (record && ['running', 'judging', 'repairing'].includes(record.state)) {
                        setSubtaskState(plan, subtask.id, 'skipped', { finishedAt: Date.now() });
                        touched = true;
                    }
                }
                // 计划本身停在 running 却没有任何调度器在跑 → 改成暂停
                if (plan.state === 'running') {
                    setPlanState(plan, 'paused');
                    addNote(plan, '宿主重启或插件重载：上次执行被中断，已标记为暂停');
                    touched = true;
                }
                if (touched)
                    this.store.save(plan);
            }
        }
        catch {
            // 恢复失败不影响插件启动
        }
    }
    /** 解析本次会话真实的工作目录：服务优先 → 会话头 → 配置 → 进程目录 */
    resolveCwd(agent) {
        const session = agent?.session;
        try {
            const service = this.ctx.get?.('workingDirectory');
            const value = service?.get?.(session) ?? service?.get?.(agent);
            if (typeof value === 'string' && value.trim())
                return value.trim();
            if (value && typeof value.cwd === 'string' && String(value.cwd).trim()) {
                return value.cwd.trim();
            }
        }
        catch {
            // 继续用会话头兜底
        }
        const headerCwd = session?.header?.cwd ?? session?.cwd ?? agent?.cwd;
        if (typeof headerCwd === 'string' && headerCwd.trim())
            return headerCwd.trim();
        return this.config.cwd ?? process.cwd();
    }
    selectionOf(agent) {
        const selection = agent?.model?.current?.();
        if (!selection?.provider || !selection.model)
            return null;
        return selection;
    }
    /** 调用"用户在会话里指定的模型与推理等级"——这是本插件的智能来源 */
    async callModel(agent, prompt, options = {}) {
        const selection = this.selectionOf(agent);
        if (!selection)
            return fail(failure('MODEL_UNAVAILABLE', '当前会话没有可用的模型选择'));
        try {
            await resolveCapability(this.ctx, this.registry, selection.provider, selection.model);
        }
        catch {
            // 能力解析失败不阻塞调用：适配层会用保守默认值
        }
        const outcome = await callAdapted({ llm: this.ctx.llm, registry: this.registry }, {
            provider: selection.provider,
            model: selection.model,
            messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
            ...(selection.reasoningEffort !== undefined ? { reasoningEffort: selection.reasoningEffort } : {}),
            maxTokens: Math.max(64, Math.floor(options.maxTokens ?? 800)),
            // 需要 JSON 的调用：解析不过就让 runner 换更简单的协议重试，而不是把烂格式往上抛
            ...(options.json === true ? { validate: (text) => parseStructured(text, 'json-text').ok } : {}),
        }, { timeoutMs: Math.max(5_000, options.timeoutMs ?? 30_000), maxAttempts: 2 });
        if (!outcome.ok)
            return fail(outcome.error);
        const usage = outcome.value.usage ?? {};
        return ok({
            text: outcome.value.text,
            inputTokens: Math.max(0, Math.floor(Number(usage.inputTokens) || 0)),
            outputTokens: Math.max(0, Math.floor(Number(usage.outputTokens) || 0)),
        });
    }
    /**
     * 直接向用户提问（宿主原生提问卡片），插件自己问、自己等，
     * 不再依赖主代理"记得去问"。超时或不可用就返回 null，绝不卡死。
     */
    async askClarification(agent, questions) {
        const service = this.ctx.get?.('userQuestions');
        if (typeof service?.ask !== 'function' || !agent)
            return null;
        const items = questions
            .map((text, index) => ({ id: `q${index + 1}`, question: String(text ?? '').trim() }))
            .filter((item) => item.question.length > 0)
            .slice(0, 3);
        if (items.length === 0)
            return null;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(new Error('ASK_TIMEOUT')), 120_000);
        try {
            const answer = await service.ask({ agent, signal: controller.signal, questions: items });
            const list = Array.isArray(answer?.answers) ? answer.answers : [];
            const texts = list
                .map((item) => `${(item.custom ?? '').trim() || (item.selected ?? []).join('、')}`.trim())
                .filter((text) => text.length > 0);
            return texts.length > 0 ? texts : null;
        }
        catch {
            return null;
        }
        finally {
            clearTimeout(timer);
        }
    }
    /**
     * agent/pre-step 钩子：自动判难易 + 自动建计划。
     * 规则：只处理主代理会话；已有活着的计划就不再新建；同一段话 10 分钟内不重复判定；
     * 任何异常都吞掉——自动触发永远不能打断用户的正常对话。
     */
    async onPreStep(payload, next) {
        try {
            await this.maybeAutoPlan(payload);
        }
        catch {
            // 自动触发失败不影响主流程
        }
        return next();
    }
    async maybeAutoPlan(payload) {
        if (this.config.autoTrigger === false)
            return;
        const agent = payload.agent;
        const session = agent?.session;
        if (!session?.id)
            return;
        if (session.header?.parentSession || session.header?.origin === 'subagent')
            return;
        const rawText = latestUserText(payload.messages);
        if (!rawText)
            return;
        const text = cleanTaskText(rawText);
        const normalized = text.replace(/\s+/g, ' ').trim();
        if (normalized.length < 8)
            return;
        // 省钱快速路径：问候/单点问答这类明显简单的消息，不调模型直接跳过
        const quick = ruleTriage(text);
        if (quick?.kind === 'simple')
            return;
        const existing = this.active.get(session.id);
        if (existing && ['draft', 'running', 'paused', 'blocked'].includes(existing.state))
            return;
        const hash = stableId(`${session.id}::${taskFingerprint(text)}`, 16);
        const seen = this.autoSeen.get(session.id);
        if (seen && seen.hash === hash && Date.now() - seen.at < 10 * 60 * 1000)
            return;
        this.autoSeen.set(session.id, { hash, at: Date.now() });
        // 省钱快速路径：有明确编号步骤 + 有产物/路径 + 没要求先问 → 结构上已经清楚，不调模型
        const listLines = text.split(/\r?\n/).filter((line) => /^\s*(?:\d+[.、)）]|[-*•])\s+\S/.test(line)).length;
        const structurallyClear = listLines >= 2 && !assessAmbiguity(text).needsConfirm && looksLikeWorkRequest(text);
        // 语义判定交给"用户指定的大模型"：ask（先问）/ meta（讨论插件）/ clear（直接做）
        const intent = structurallyClear
            ? { kind: 'clear', questions: [], reason: '结构清晰（编号步骤+产物）', source: 'fallback' }
            : await classifyIntent(text, {
                callModel: async (prompt) => {
                    const answer = await this.callModel(agent, prompt, { maxTokens: 600, timeoutMs: 25_000, json: true });
                    return answer.ok ? { ok: true, text: answer.value.text } : { ok: false, error: answer.error };
                },
                fallback: (value) => {
                    if (isMetaAboutPlugin(value))
                        return { kind: 'meta', questions: [], reason: '规则兜底：讨论插件自身', source: 'fallback' };
                    const assessment = assessAmbiguity(value);
                    return {
                        kind: assessment.needsConfirm ? 'ask' : 'clear',
                        questions: assessment.questions,
                        reason: assessment.reasons[0] ?? '规则兜底',
                        source: 'fallback',
                    };
                },
                cache: this.intentCache,
                cacheKey: stableId(`${session.id}::${taskFingerprint(text)}`, 24),
            });
        if (intent.kind === 'meta')
            return;
        let finalText = text;
        const ambiguity = assessAmbiguity(text);
        if (intent.kind === 'ask') {
            const questions = intent.questions.length > 0 ? intent.questions : ambiguity.questions;
            const answers = await this.askClarification(agent, questions);
            if (!answers) {
                // 没答上来（超时/不可用）：建一份停在"待确认"的计划，绝不执行
                const pending = await this.planTask({ sessionId: session.id, agent, task: text, mode: 'auto' });
                if (pending.ok && pending.value.plan) {
                    const plan = pending.value.plan;
                    plan.pendingQuestions = questions;
                    addNote(plan, `需要先向用户确认：${ambiguity.reasons.join('；')}`);
                    this.store.save(plan);
                    this.store.appendEvent(plan.planId, { kind: 'awaiting-confirm', reasons: ambiguity.reasons });
                }
                return;
            }
            const supplement = answers
                .map((answer, index) => `Q${index + 1}: ${ambiguity.questions[index] ?? ''}\nA${index + 1}: ${answer}`)
                .join('\n');
            finalText = `${text}\n\n【用户补充确认】\n${supplement}`;
        }
        const decision = await this.planTask({ sessionId: session.id, agent, task: finalText, mode: 'auto' });
        if (!decision.ok || !decision.value.plan)
            return;
        const plan = decision.value.plan;
        this.store.appendEvent(plan.planId, {
            kind: 'auto-trigger',
            reason: decision.value.triage.reason,
            source: decision.value.triage.source,
        });
        // 自动执行：只对"像干活的活"生效；纯提问类任务只建计划，不擅自派子代理烧钱
        if (this.config.autoRun === false)
            return;
        if (!looksLikeWorkRequest(finalText)) {
            addNote(plan, '这是提问类任务：只建计划，未自动执行');
            this.store.save(plan);
            return;
        }
        addNote(plan, '已自动开始执行（可用 control(action:"hold") 暂停）');
        this.store.save(plan);
        void this.runPlanFor({ sessionId: session.id, planId: plan.planId, agent, mode: 'async' }).then((result) => {
            if (!result.ok) {
                const loaded = this.store.load(plan.planId);
                if (loaded.ok) {
                    addNote(loaded.value, `自动执行启动失败：${result.error.publicMessage}`);
                    this.store.save(loaded.value);
                }
            }
        });
    }
    async planTask(input) {
        const task = String(input.task ?? '').trim();
        if (!task)
            return fail(failure('CONFIG_INVALID', '任务内容是空的'));
        if (task.length > 8_000)
            return fail(failure('CONFIG_INVALID', '任务描述超过 8000 字，请精简后再试'));
        const mode = input.mode ?? 'auto';
        const selection = this.selectionOf(input.agent);
        const modelKey = selection ? `${selection.provider}/${selection.model}` : 'none';
        let triage;
        if (mode === 'force') {
            triage = { kind: 'complex', confidence: 1, reason: '用户要求直接建计划', source: 'explicit' };
        }
        else {
            triage = await classifyTask(task, {
                cache: this.triageCache,
                modelKey,
                rulesOnly: this.config.autoTriage === false,
                callModel: async (prompt) => {
                    const answer = await this.callModel(input.agent, prompt, { maxTokens: 1200, timeoutMs: 25_000, json: true });
                    return answer.ok ? { ok: true, text: answer.value.text } : { ok: false, error: answer.error };
                },
            });
        }
        if (triage.kind === 'simple' && mode !== 'force') {
            return ok({ decision: 'skip', triage, plan: null, strategy: 'none', note: '简单任务：插件不参与执行' });
        }
        let planningInput = 0;
        let planningOutput = 0;
        let planningRequests = 0;
        const local = decomposeLocal(task);
        let subtasks = local.subtasks;
        let strategy = local.strategy;
        let intent = shortenPaths(task.replace(/\s+/g, ' ')).slice(0, 60);
        if (needsModelPlanning(task, local)) {
            const answer = await this.callModel(input.agent, `${PLANNER_INSTRUCTION}\n\n用户任务：\n${task}`, {
                maxTokens: 1800,
                timeoutMs: this.config.plannerTimeoutMs ?? 45_000,
                json: true,
            });
            planningRequests += 1;
            if (answer.ok) {
                planningInput += answer.value.inputTokens;
                planningOutput += answer.value.outputTokens;
                const payload = safeJsonParse(answer.value.text);
                const normalized = normalizeModelPayload(payload, task);
                if (normalized.ok) {
                    subtasks = normalized.value.subtasks;
                    strategy = 'model';
                    intent = normalized.value.intent;
                }
            }
        }
        const plan = createPlan({
            task,
            intent,
            subtasks,
            triage,
            sessionId: input.sessionId,
            cwd: this.resolveCwd(input.agent),
            ...(this.config.maxTokens ? { budget: { maxTokens: Math.max(2_000, this.config.maxTokens) } } : {}),
        });
        plan.usage.requests += planningRequests;
        plan.usage.inputTokens += planningInput;
        plan.usage.outputTokens += planningOutput;
        addNote(plan, `拆解策略：${strategy}；子任务 ${subtasks.length} 个`);
        for (const note of assessAmbiguity(task).notes)
            addNote(plan, note);
        this.store.save(plan);
        this.active.set(input.sessionId, plan);
        this.store.appendEvent(plan.planId, { kind: 'plan-created', strategy, triage: triage.kind });
        addNote(plan, '子代理 token 用量为下限估算（宿主不返回其中用量），预算守卫按估算扣减');
        return ok({
            decision: 'plan',
            triage,
            plan,
            strategy,
            note: `已建计划 ${plan.planId}，共 ${subtasks.length} 个子任务`,
        });
    }
    resolvePlan(sessionId, planId) {
        if (planId) {
            const activePlan = [...this.active.values()].find((item) => item.planId === planId);
            if (activePlan)
                return ok(activePlan);
            const loaded = this.store.load(planId);
            if (loaded.ok)
                this.active.set(sessionId, loaded.value);
            return loaded;
        }
        const inMemory = this.active.get(sessionId);
        if (inMemory)
            return ok(inMemory);
        const latest = this.store.latestForSession(sessionId);
        if (!latest)
            return fail(failure('PLAN_NOT_FOUND', '当前会话还没有计划；请先调用 dsh_workplan_plan 建计划'));
        return this.store.load(latest.planId);
    }
    buildJudge(plan, agent) {
        const ledger = new Ledger(plan);
        return async (subtask, report, verify) => judgeReport(async (prompt) => {
            const answer = await this.callModel(agent, prompt, { maxTokens: 2400, timeoutMs: 45_000, json: true });
            if (!answer.ok)
                return fail(answer.error);
            ledger.add({ requests: 1, inputTokens: answer.value.inputTokens, outputTokens: answer.value.outputTokens });
            return ok(answer.value.text);
        }, { task: plan.task, subtask, report, verify });
    }
    async runPlanFor(input) {
        const resolved = this.resolvePlan(input.sessionId, input.planId);
        if (!resolved.ok)
            return fail(resolved.error);
        const plan = resolved.value;
        if (plan.state === 'cancelled')
            return fail(failure('PLAN_STATE_INVALID', '计划已取消'));
        if (plan.state === 'done') {
            return ok({
                state: 'done',
                done: plan.subtasks.length,
                total: plan.subtasks.length,
                blocked: [],
                summary: summarizePlan(plan),
                usage: plan.usage,
            });
        }
        const existing = this.running.get(plan.planId);
        if (existing)
            return existing;
        const cwd = plan.cwd ?? this.resolveCwd(input.agent);
        if (!plan.cwd) {
            plan.cwd = cwd;
            this.store.save(plan);
        }
        const executor = createSubagentExecutor({
            ctx: this.ctx,
            parent: input.agent ?? { id: input.sessionId },
            cwd,
            task: plan.task,
            ...(this.config.subtaskTimeoutMs ? { timeoutMs: this.config.subtaskTimeoutMs } : {}),
        });
        const persist = (item) => {
            this.store.save(item);
        };
        if (plan.pendingQuestions.length > 0) {
            plan.pendingQuestions = [];
            this.store.save(plan);
        }
        const controller = new AbortController();
        this.aborts.set(plan.planId, controller);
        const work = (async () => {
            const outcome = await runPlan(plan, {
                executor,
                judge: this.buildJudge(plan, input.agent),
                verifyContext: { cwd },
                persist,
                concurrency: this.config.maxConcurrency ?? 2,
                maxRepairs: this.config.maxRepairs ?? 1,
            }, { signal: controller.signal });
            if (!outcome.ok)
                return fail(outcome.error);
            this.store.save(plan);
            const summary = {
                state: outcome.value.state,
                done: outcome.value.done,
                total: outcome.value.total,
                blocked: outcome.value.blocked,
                summary: summarizePlan(plan),
                usage: plan.usage,
            };
            this.store.appendEvent(plan.planId, { kind: 'run-finished', state: summary.state, done: summary.done, total: summary.total });
            return ok(summary);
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
    status(sessionId, planId) {
        const resolved = this.resolvePlan(sessionId, planId);
        if (!resolved.ok)
            return fail(resolved.error);
        const plan = resolved.value;
        const progress = planProgress(plan);
        return ok({
            planId: plan.planId,
            state: plan.state,
            progress: { done: progress.done, total: progress.total, percent: progress.percent, ready: progress.ready, blocked: progress.blocked },
            usage: {
                requests: plan.usage.requests,
                inputTokens: plan.usage.inputTokens,
                outputTokens: plan.usage.outputTokens,
                maxTokens: plan.budget.maxTokens,
                reserveTokens: plan.budget.reserveTokens,
            },
            summary: summarizePlan(plan),
            next: nextReadyIds(plan),
        });
    }
    async control(input) {
        const resolved = this.resolvePlan(input.sessionId, input.planId);
        if (!resolved.ok)
            return fail(resolved.error);
        const plan = resolved.value;
        if (input.action === 'hold') {
            this.aborts.get(plan.planId)?.abort(new Error('HELD_BY_USER'));
            await this.interruptChildren(plan, input.agent);
            this.markInFlightSkipped(plan);
            setPlanState(plan, 'paused');
            addNote(plan, '用户暂停了计划');
            this.store.save(plan);
            return ok({ planId: plan.planId, action: 'hold', state: plan.state, note: '已暂停；恢复用 control(action:"resume")', newPlanId: null });
        }
        if (input.action === 'cancel') {
            // 先真的中断在跑的子任务，再改状态；否则会出现"已取消但子任务还在做"
            this.aborts.get(plan.planId)?.abort(new Error('CANCELLED_BY_USER'));
            await this.interruptChildren(plan, input.agent);
            this.markInFlightSkipped(plan);
            setPlanState(plan, 'cancelled');
            addNote(plan, '用户取消了计划');
            this.store.save(plan);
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
            setPlanState(plan, 'cancelled');
            addNote(plan, '计划被重新拆解取代');
            this.store.save(plan);
            const decision = await this.planTask({ sessionId: input.sessionId, ...(input.agent ? { agent: input.agent } : {}), task: plan.task, mode: 'force' });
            if (!decision.ok)
                return fail(decision.error);
            return ok({
                planId: decision.value.plan?.planId ?? plan.planId,
                action: 'replan',
                state: 'draft',
                note: '已按原任务重新拆解，旧计划取消',
                newPlanId: decision.value.plan?.planId ?? null,
            });
        }
        // resume：把状态改回运行，然后继续执行
        setPlanState(plan, 'running');
        this.store.save(plan);
        const resumed = await this.runPlanFor({ sessionId: input.sessionId, planId: plan.planId, ...(input.agent ? { agent: input.agent } : {}) });
        if (!resumed.ok)
            return fail(resumed.error);
        return ok({ planId: plan.planId, action: 'resume', state: resumed.value.state, note: resumed.value.summary, newPlanId: null });
    }
    /** 取消/暂停时立刻把在途记录标成"已跳过"，不等调度器收尾 */
    markInFlightSkipped(plan) {
        for (const subtask of plan.subtasks) {
            const record = plan.records[subtask.id];
            if (record && ['running', 'judging', 'repairing'].includes(record.state)) {
                setSubtaskState(plan, subtask.id, 'skipped', { finishedAt: Date.now() });
            }
        }
    }
    /** 按记录里的 childId 精确打断子代理（取消/暂停时用） */
    async interruptChildren(plan, agent) {
        if (!agent)
            return;
        const interrupt = this.ctx.subagents?.interrupt;
        if (typeof interrupt !== 'function')
            return;
        for (const subtask of plan.subtasks) {
            const record = plan.records[subtask.id];
            if (!record?.childId)
                continue;
            if (!['running', 'judging', 'repairing'].includes(record.state))
                continue;
            try {
                await interrupt.call(this.ctx.subagents, record.childId, { kind: 'ancestor', agent });
            }
            catch {
                // 子代理已结束
            }
        }
    }
    /** 给模型看的一行状态（动态提示上下文用；没有计划时返回空字符串，绝不占 token） */
    notice(sessionId) {
        if (!sessionId)
            return '';
        const plan = this.active.get(sessionId);
        if (!plan)
            return '';
        const progress = planProgress(plan);
        if (plan.state === 'done' || plan.state === 'cancelled')
            return '';
        if (plan.pendingQuestions.length > 0) {
            return `【工作计划】${plan.planId} 需要先向用户确认：${plan.pendingQuestions.slice(0, 3).join('；')}。得到明确答复后再用 dsh_workplan_run 执行。`;
        }
        const next = nextReadyIds(plan).slice(0, 3).join('、') || '无';
        return `【工作计划】${plan.planId} 状态 ${plan.state}，进度 ${progress.done}/${progress.total}，下一步 ${next}；继续用 dsh_workplan_run，详情用 dsh_workplan_status。`;
    }
    lessons(limit = 8) {
        const rows = this.store.list().slice(0, 8);
        const lessons = [];
        for (const row of rows) {
            const loaded = this.store.load(row.planId);
            if (!loaded.ok)
                continue;
            for (const subtask of loaded.value.subtasks) {
                const record = loaded.value.records[subtask.id];
                const gaps = record?.judge?.gaps ?? record?.verify?.gaps ?? (record?.failure ? [record.failure.publicMessage] : []);
                if (gaps.length === 0)
                    continue;
                lessons.push(`${row.planId}/${subtask.id} ${subtask.title}：${gaps[0]}`);
                if (lessons.length >= limit)
                    return lessons;
            }
        }
        return lessons;
    }
    /** 子任务上报（进度/受阻）记到所属计划里；找不到计划就静默丢弃（不影响主流程） */
    noteForSession(sessionId, note) {
        const plan = this.active.get(sessionId);
        if (!plan)
            return;
        addNote(plan, note);
        this.store.appendEvent(plan.planId, { kind: 'note', note });
        this.store.save(plan);
    }
    payload() {
        const plans = this.store.list().map((item) => ({
            planId: item.planId,
            sessionId: item.sessionId,
            task: item.task,
            state: item.state,
            done: item.done,
            total: item.total,
            updatedAt: item.updatedAt,
        }));
        const activeIds = new Set([...this.active.values()].map((plan) => plan.planId));
        return {
            version: '9.0.0',
            updatedAt: Date.now(),
            plans,
            active: plans.filter((item) => activeIds.has(item.planId)),
        };
    }
    planDetail(planId) {
        const loaded = this.store.load(planId);
        return loaded.ok ? loaded.value : null;
    }
    dispose() {
        // 卸载/重载时先真的中断所有在跑的计划，否则子代理会继续跑、继续花钱
        for (const controller of this.aborts.values()) {
            try {
                controller.abort(new Error('PLUGIN_DISPOSED'));
            }
            catch {
                // 已中断
            }
        }
        this.aborts.clear();
        this.registry.persist();
        this.triageCache.persist();
        this.running.clear();
    }
}
/** 供调度器/工具共享的"核验函数"，与执行器保持同一口径 */
export function verifyWithCwd(cwd) {
    return (subtask, report) => verifyReport(subtask, report, { cwd });
}
