// 10.1 服务编排（整份重写）。
//
// 这一层不实现任何算法：图/规划/调度/归并/核验/评审都在各自模块里。
// 它只负责把「宿主、模型、存储、账本、执行器」接起来，并在每个边界做回退。
//
// 五条边界纪律（都是踩过坑之后写死的）：
//   1) 澄清优先（clarification-first）：有阻塞问题就停在 awaiting-confirm，
//      不用默认值抢跑；答案回来先按「原任务 + 全部问答」重建计划，再执行。
//   2) 自动触发只认真人消息：source.kind 必须是 'user'；
//      并且 DSH 已有活跃目标时一律不建计划（否则每条追问都会冒出一张任务单）。
//   3) 身份只认主代理：子任务会话只能上报进度，不能建计划、不能控制计划。
//   4) 账本是硬边界：计划总预算不超支；节点预算不够时可从计划池软补，
//      实在不够就暂停，不降档、不偷偷少验收。
//   5) 执行的推进只交给 scheduler；这里只做「接线 + 落盘 + 恢复」，
//      不再重复实现一套调度逻辑。
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync, } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { capabilityNotes, hostCapacity, probeCapabilities } from './capabilities.js';
import { resolveConfig } from './config.js';
import { Store10 } from './store.js';
import { isApprovalOrSmallTalk, isDiscussionOnly, needsModelReview, reviewTriage, triageTask } from './triage.js';
import { createPlan10, executableNodes, refreshReady, setNodeState, setPlanState } from './plan.js';
import { stableId } from './ids.js';
import { extractJson, planWithModel, preflightQuestions } from './planner.js';
import { maybeExpand } from './expansion.js';
import { nextReady, runPlan10 } from './scheduler.js';
import { Ledger10 } from './ledger.js';
import { createSubagentExecutor10 } from './executor.js';
import { deliverableGaps, safePath, verifyNode } from './verify.js';
import { judgeNode } from './judge.js';
import { mergeLanes } from './merge.js';
import { analyzeAssemble, planAssemble, writeAssembled } from './assemble.js';
import { runMergeAcceptance } from './runcheck.js';
import { buildNodeBrief } from './evidence.js';
import { callModel10, selectionOf } from './model.js';
/* ───────────────────────── 服务 ───────────────────────── */
export class WorkplanService10 {
    ctx;
    config;
    store;
    /** 正在跑的 planId → 取消控制器；同一个 planId 只允许一个执行循环 */
    aborts = new Map();
    /** 每个会话最近几条真人消息（只作上下文，不参与自动触发判定） */
    recent = new Map();
    /** 已处理过的消息指纹，避免同一条消息在多个 step 里重复建计划 */
    handled = new Set();
    constructor(ctx, config, storeDir) {
        this.ctx = ctx;
        this.config = resolveConfig(config);
        this.store = new Store10(storeDir);
        // 只有用默认目录时才导入 9.1.0 旧档；显式指定目录（测试/自定义部署）不碰外部数据
        if (!storeDir) {
            try {
                this.store.importLegacy(join(homedir(), '.dsh', 'workplan', 'v10', 'plans'));
            }
            catch {
                // 旧档迁移失败不影响新计划：新计划仍可正常创建与执行
            }
        }
    }
    /** 能力探测必须延迟到真正使用时：插件 apply 时 subagents/workspaceChanges 可能还没挂载 */
    get caps() {
        return probeCapabilities(this.ctx);
    }
    /* ───────────────────────── 自动触发 ───────────────────────── */
    async onPreStep(payload, next) {
        try {
            await this.maybeAutoPlan(payload);
        }
        catch (error) {
            this.warn(`自动触发失败：${messageOf(error)}`);
        }
        return next();
    }
    /**
     * 只认真人消息：source.kind 必须是 'user'。
     * 这条闸门必须存在：DSH 会把时间上下文、运行态上下文、goal-round 也以 role=user 注入；
     * 旧版曾把 goal-round 当成新任务，自动建了一份无意义的计划。
     */
    latestUserMessage(messages) {
        for (let index = messages.length - 1; index >= 0; index -= 1) {
            const message = messages[index];
            if (!message || message.role !== 'user')
                continue;
            const sourceKind = message.source?.kind;
            if (typeof sourceKind === 'string' && sourceKind !== 'user')
                continue;
            const text = message.content
                .map((block) => (block.type === 'text' ? block.text : ''))
                .join('\n')
                .trim();
            if (text)
                return { text, id: typeof message.id === 'string' ? message.id : null };
        }
        return null;
    }
    /**
     * 自动触发：只在“这条消息确实是一个新的复杂任务”时建计划。
     * 任何一条不满足都静默跳过——自动触发宁可少建，也不能多建。
     */
    async maybeAutoPlan(payload) {
        if (!this.config.autoTrigger)
            return;
        const agent = payload.agent;
        const sessionId = agent?.session?.id;
        if (!agent || !sessionId)
            return;
        const header = agent.session?.header;
        if (header?.parentSession || header?.origin === 'subagent')
            return;
        const latest = this.latestUserMessage(payload.messages);
        if (!latest)
            return;
        const text = latest.text;
        // system 注入的 goal-round / 续跑指令 / 本插件自己的提示，都不是用户任务
        if (isGoalRoundText(text))
            return;
        // 已经有 DSH 活跃目标时，当前对话由主 Agent 持续推进；插件不要对每条追问
        // 自动再造一张计划（这正是“问一句就冒出一个任务单”的根因）。
        if (this.hasActiveGoal(agent))
            return;
        // 先记上下文，再判断；审批/寒暄/讨论一律不建计划
        this.pushRecent(sessionId, text);
        if (text.length < 4)
            return;
        if (isApprovalOrSmallTalk(text) || isDiscussionOnly(text))
            return;
        if (/(批准执行|同意执行|按此执行|开始执行)/.test(text) && text.length <= 300)
            return;
        // 同一条消息只处理一次（宿主可能在一个回合里多次进入 pre-step）
        const key = `${sessionId}::${latest.id || text.slice(0, 40)}`;
        if (this.handled.has(key))
            return;
        this.handled.add(key);
        // 已有活计划：把短补充并进原任务，不重复建。
        // 但“卡住（blocked）”的计划不能永久锁死会话（问题 10）：它不算活跃执行，
        // 遇到新任务应当允许再建一张新计划，否则这个会话永远开不了新计划。
        const live = this.store.liveForSession(sessionId);
        const current = live[0];
        if (current && current.state !== 'blocked') {
            if (text.length <= 200 && !current.task.includes(text)) {
                current.task = `${current.task}\n\n【用户补充】\n${text}`;
                this.store.save(current);
            }
            return;
        }
        const triage = triageTask(text);
        if (triage.kind === 'simple')
            return;
        // 除当前这条之外，最近 4 条真人消息作为上下文；只是参考，不重复执行
        const context = (this.recent.get(sessionId) ?? []).slice(0, -1).slice(-4).join('\n---\n');
        const created = await this.planTask({
            sessionId,
            agent,
            task: text,
            mode: 'auto',
            ...(context ? { context } : {}),
            selection: payload.modelSelection ?? selectionOf(agent),
        });
        if (!created.plan)
            return;
        // 有关键问题：不在这里替用户回答；停在待确认，等主 Agent 调 run（工具里弹原生问答卡）
        if (created.plan.pendingQuestions.length > 0)
            return;
        if (!this.config.autoRun)
            return;
        void this.runPlanFor({
            sessionId,
            planId: created.plan.planId,
            agent,
            mode: 'async',
        }).catch((error) => this.warn(`后台执行失败：${messageOf(error)}`));
    }
    /** DSH 目标是否处于活跃态：活跃时自动触发让位给主 Agent */
    hasActiveGoal(agent) {
        try {
            const goals = this.ctx.get('goals');
            const view = goals?.get?.(agent);
            return view?.phase === 'active' || view?.phase === 'blocked';
        }
        catch {
            return false;
        }
    }
    /** 只保留最近 8 条，避免长期会话无限占用内存 */
    pushRecent(sessionId, text) {
        const list = this.recent.get(sessionId) ?? [];
        list.push(text);
        while (list.length > 8)
            list.shift();
        this.recent.set(sessionId, list);
    }
    /** 任务明确要求先问：模型没给问题时，用一张确定性的确认卡兜底，绝不抢跑 */
    explicitClarification(task, assumptions) {
        if (!/(必须先.*(询问|确认|问)|先问清楚|不清楚.*(先问|询问)|得到用户.*(答复|确认).*(再|才).*开始)/i.test(task)) {
            return [];
        }
        const idea = assumptions[0] || '按任务原文的字面要求执行';
        return [
            {
                id: 'confirm_scope',
                question: `我先按这个理解执行：${idea.slice(0, 180)}。可以吗？`,
                options: ['可以，按这个理解执行', '我要补充或修改'],
                default: '可以，按这个理解执行',
            },
        ];
    }
    /* ───────────────────────── 澄清通道 ───────────────────────── */
    /**
     * 用户回答必须改变计划，而不是只写进备注。
     * 用「原任务 + 全部问答」再规划一次，覆写同一张任务单的节点/产物/验收，再开跑。
     * 失败就停在 awaiting-confirm，绝不用旧计划（例如旧年份 2025）硬跑。
     */
    async rebuildWithAnswers(plan, answers, agent) {
        const block = answers.map((item) => `Q: ${item.question}\nA: ${item.answer}`).join('\n');
        const answeredTask = `${plan.task}\n\n【用户已确认，必须逐条落实】\n${block}`;
        plan.answers = answers;
        plan.task = answeredTask;
        const selection = selectionOf(agent);
        if (!selection || !this.caps.llm) {
            plan.notes.push('已收到用户回答，但没有可用模型重建计划；停在待确认，不使用旧计划硬跑');
            return { ok: false, error: '没有可用模型按回答重建计划，已停在待确认' };
        }
        const outcome = await planWithModel(answeredTask, this.modelCall(selection));
        if (!outcome.ok || outcome.packages.length === 0) {
            const why = outcome.error ?? '模型没有返回可用计划';
            plan.notes.push(`按回答重建计划失败：${why}；停在待确认，不使用旧计划硬跑`);
            return { ok: false, error: `按回答重建计划失败：${why}` };
        }
        let fresh;
        try {
            fresh = createPlan10({
                task: answeredTask,
                sessionId: plan.sessionId,
                cwd: plan.cwd,
                packages: outcome.packages,
                triage: plan.triage,
                intent: outcome.intent || plan.intent,
                qualityMode: plan.qualityMode,
                economyMode: plan.economyMode,
                budget: { maxTokens: plan.budget.maxTokens, reserveTokens: plan.budget.reserveTokens },
            });
        }
        catch (error) {
            const message = messageOf(error);
            plan.notes.push(`按回答重建计划不合法：${message}；停在待确认`);
            return { ok: false, error: `按回答重建计划不合法：${message}` };
        }
        // 覆写计划本体：节点、指纹、预算全部换成按答案重排的版本
        plan.nodes = fresh.nodes;
        plan.intent = fresh.intent;
        plan.fingerprint = fresh.fingerprint;
        plan.budget = fresh.budget;
        plan.assumptions = outcome.assumptions ?? [];
        plan.pendingQuestions = [];
        plan.clarification = [];
        plan.decisions = [];
        plan.degradation = null;
        this.chargePlanUsage(plan, outcome.usage);
        plan.notes.push('已按用户回答重建计划，旧计划的默认值已丢弃');
        plan.notes.push(...answers.map((item) => `用户回答：${item.question} → ${item.answer}`));
        if (plan.state === 'awaiting-confirm')
            setPlanState(plan, 'ready');
        return { ok: true };
    }
    /**
     * 执行中/卡住后的新决策：必须走任务单自己的问答通道。
     * 回答会和原任务一起重建计划，再自动继续；不允许主 Agent 另开 ask_user_question。
     */
    async askDecision(input) {
        const plan = this.loadPlan(input.sessionId, input.planId);
        if (!plan)
            return { ok: false, started: false, answers: [], error: '找不到计划' };
        if (plan.state === 'done')
            return { ok: false, started: false, answers: [], error: '计划已完成' };
        if (plan.state === 'cancelled') {
            return { ok: false, started: false, answers: [], error: '计划已取消' };
        }
        if (plan.state === 'running') {
            return {
                ok: false,
                started: false,
                answers: [],
                error: '计划正在执行；等它卡住后再决策，避免边跑边改',
            };
        }
        // 还在第一轮澄清：走澄清通道，答完重建计划
        if (plan.state === 'awaiting-confirm') {
            return this.askClarifications({
                sessionId: input.sessionId,
                planId: plan.planId,
                agent: input.agent,
                autoRun: input.autoRun,
            });
        }
        const blocked = plan.nodes.find((node) => node.state === 'blocked');
        if (!blocked) {
            return {
                ok: false,
                started: false,
                answers: [],
                error: '没有具体卡住的节点；用 control resume 重试或 cancel',
            };
        }
        const text = input.question.trim();
        if (!text)
            return { ok: false, started: false, answers: [], error: '决策问题不能为空' };
        const options = (input.options ?? [])
            .map((item) => String(item).trim())
            .filter(Boolean)
            .slice(0, 6);
        const question = {
            id: `decision_${Date.now().toString(36)}`,
            question: text.slice(0, 300),
            options,
            default: options[0] ?? '按你的建议',
        };
        plan.clarification = [question];
        plan.pendingQuestions = [question.question];
        plan.pendingDecisionNodeId = blocked.id;
        if (plan.state === 'blocked' || plan.state === 'paused')
            setPlanState(plan, 'awaiting-confirm');
        this.store.save(plan);
        return this.askNodeDecision({
            planId: plan.planId,
            agent: input.agent,
            autoRun: input.autoRun,
        });
    }
    /** 卡住节点的局部决策：只问、只改这个节点，然后从该节点继续，不重建整张计划 */
    async askNodeDecision(input) {
        const plan = this.store.load(input.planId);
        if (!plan)
            return { ok: false, started: false, answers: [], error: '找不到计划' };
        const questions = plan.clarification ?? [];
        const node = plan.nodes.find((item) => item.id === plan.pendingDecisionNodeId);
        if (!node || questions.length === 0) {
            return { ok: false, started: false, answers: [], error: '没有可继续的卡住节点' };
        }
        const service = this.ctx.get('userQuestions');
        if (!service || typeof service.ask !== 'function') {
            return { ok: false, started: false, answers: [], error: '宿主没有提问服务，已停在待确认' };
        }
        let answer;
        try {
            answer = await service.ask({
                agent: input.agent,
                questions: questions.map((item) => ({
                    id: item.id,
                    question: item.question,
                    options: item.options.map((label) => ({ label })),
                    multiSelect: false,
                })),
            });
        }
        catch (error) {
            return {
                ok: false,
                started: false,
                answers: [],
                error: `提问失败：${messageOf(error)}`,
            };
        }
        // 逐条核对：选择项或自定义输入都算“已答”；空答案绝不当成默认值
        const answers = [];
        for (const question of questions) {
            const found = answer.answers.find((item) => item.id === question.id);
            const custom = found?.custom?.trim() ?? '';
            const selected = (found?.selected ?? [])
                .map((item) => String(item).trim())
                .filter(Boolean);
            if (!custom && selected.length === 0) {
                plan.notes.push(`仍在等待用户回答：${question.question}`);
                this.store.save(plan);
                return {
                    ok: false,
                    started: false,
                    answers: [],
                    error: '还有问题没有明确回答，计划仍停在待确认',
                };
            }
            answers.push({ id: question.id, question: question.question, answer: custom || selected.join('、') });
        }
        plan.answers = [...(plan.answers ?? []), ...answers];
        // 决策写进节点目标：重跑这个节点时，子代理能看到“必须照做、不要再问”
        node.goal = `${node.goal}\n\n【用户决策（必须照做，不要重新问）】\n${answers
            .map((item) => `Q: ${item.question}\nA: ${item.answer}`)
            .join('\n')}`;
        node.report = null;
        node.failure = null;
        node.startedAt = null;
        node.finishedAt = null;
        if (!setNodeState(node, 'pending')) {
            plan.notes.push(`节点 ${node.id} 当前状态 ${node.state} 无法复位，未改动`);
        }
        plan.pendingQuestions = [];
        plan.clarification = [];
        delete plan.pendingDecisionNodeId;
        if (plan.state === 'awaiting-confirm')
            setPlanState(plan, 'ready');
        refreshReady(plan);
        this.store.save(plan);
        let started = false;
        if (input.autoRun && plan.state === 'ready') {
            started = true;
            void this.runPlanFor({
                sessionId: plan.sessionId,
                planId: plan.planId,
                agent: input.agent,
                mode: 'async',
            }).catch((error) => this.warn(`断点继续失败：${messageOf(error)}`));
        }
        return {
            ok: true,
            started,
            answers: answers.map((item) => `${item.question} → ${item.answer}`),
        };
    }
    /** 用 DSH 官方问答卡收答案，收到后写进计划并自动开跑；答案不经过模型 */
    async askClarifications(input) {
        const plan = this.loadPlan(input.sessionId, input.planId);
        if (!plan)
            return { ok: false, started: false, answers: [], error: '找不到计划' };
        const questions = plan.clarification ?? [];
        if (questions.length === 0)
            return { ok: true, started: false, answers: [] };
        const service = this.ctx.get('userQuestions');
        if (!service || typeof service.ask !== 'function') {
            return { ok: false, started: false, answers: [], error: '宿主没有提问服务，已停在待确认' };
        }
        let answer;
        try {
            answer = await service.ask({
                agent: input.agent,
                questions: questions.map((item) => ({
                    id: item.id,
                    question: item.question,
                    options: item.options.map((label) => ({ label })),
                    multiSelect: false,
                })),
            });
        }
        catch (error) {
            return {
                ok: false,
                started: false,
                answers: [],
                error: `提问失败：${messageOf(error)}`,
            };
        }
        const answers = [];
        const unanswered = [];
        for (const question of questions) {
            const found = answer.answers.find((item) => item.id === question.id);
            const custom = found?.custom?.trim() ?? '';
            const selected = (found?.selected ?? [])
                .map((item) => String(item).trim())
                .filter(Boolean);
            if (!custom && selected.length === 0) {
                unanswered.push(question.question);
                continue;
            }
            answers.push({ id: question.id, question: question.question, answer: custom || selected.join('、') });
        }
        // 用户没有明确回答时，绝不拿 default 冒充“已答”，更不自动开跑
        if (unanswered.length > 0) {
            plan.notes.push(`仍在等待用户回答：${unanswered.join('；')}`);
            this.store.save(plan);
            return {
                ok: false,
                started: false,
                answers: answers.map((item) => `${item.question} → ${item.answer}`),
                error: '还有问题没有明确回答，计划仍停在待确认',
            };
        }
        const rebuilt = await this.rebuildWithAnswers(plan, answers, input.agent);
        this.store.save(plan);
        if (!rebuilt.ok) {
            return {
                ok: false,
                started: false,
                answers: answers.map((item) => `${item.question} → ${item.answer}`),
                ...(rebuilt.error ? { error: rebuilt.error } : {}),
            };
        }
        let started = false;
        if (input.autoRun && plan.state === 'ready') {
            started = true;
            void this.runPlanFor({
                sessionId: input.sessionId,
                planId: plan.planId,
                agent: input.agent,
                mode: 'async',
            }).catch((error) => this.warn(`自动执行失败：${messageOf(error)}`));
        }
        return {
            ok: true,
            started,
            answers: answers.map((item) => `${item.question} → ${item.answer}`),
        };
    }
    /* ───────────────────────── 建计划 ───────────────────────── */
    /**
     * 建计划：难易判定 → 模型拆包（失败→单包兜底）→ 预检/澄清 → 落图 → 落盘。
     * 幂等：同一会话同一任务只留一张任务单，重复调用直接复用。
     */
    async planTask(input) {
        const text = cleanTaskText(input.task);
        let triage = triageTask(text);
        const mode = input.mode === 'force' ? 'force' : 'auto';
        if (!text) {
            return { decision: 'skip', triage, plan: null, note: '任务为空', strategy: 'none' };
        }
        // 低把握时用模型复核一次（问题 9）：规则只查关键词，拿不准就把“复杂/简单”交给模型再判，
        // 避免复杂任务被漏判成闲聊、或闲聊被误拉进计划。force 模式跳过（用户已明示要建计划）。
        if (mode !== 'force' && needsModelReview(triage)) {
            const selection = input.selection ?? selectionOf(input.agent);
            if (selection && this.caps.llm) {
                const call = this.modelCall(selection);
                const reviewed = await reviewTriage(text, (prompt) => call(prompt, 'plan'));
                if (reviewed) {
                    triage = reviewed;
                }
            }
        }
        if (mode !== 'force' && triage.kind === 'simple') {
            return {
                decision: 'skip',
                triage,
                plan: null,
                note: '简单任务：插件不参与执行',
                strategy: 'none',
            };
        }
        // 同一会话同一任务只保留一张任务单；重复调用 plan 工具/重复消息不重新拆解
        const existing = this.store
            .liveForSession(input.sessionId)
            .find((plan) => plan.fingerprint === stableId(text));
        if (existing) {
            return {
                decision: 'plan',
                triage,
                plan: existing,
                note: `已有同一任务的计划 ${existing.planId}，直接复用，不重复拆解`,
                strategy: 'reuse',
            };
        }
        const selection = input.selection ?? selectionOf(input.agent);
        const modelCall = selection ? this.modelCall(selection) : null;
        let packages = [];
        let strategy = 'fallback';
        let intent = text.slice(0, 200);
        let usage = null;
        let degradation = null;
        let outcomeAssumptions = [];
        let outcomeQuestions = [];
        if (modelCall && this.caps.llm) {
            // 上下文只作参考，明确要求模型不要重复执行
            const planningText = input.context?.trim()
                ? `【最近对话（只作上下文，不要重复执行）】\n${input.context.trim().slice(0, 2_000)}\n\n【当前任务】\n${text}`
                : text;
            const outcome = await planWithModel(planningText, modelCall);
            if (outcome.ok && outcome.packages.length > 0) {
                packages = outcome.packages;
                strategy = 'model';
                intent = outcome.intent || intent;
                outcomeAssumptions = outcome.assumptions ?? [];
                outcomeQuestions = outcome.questions ?? [];
                if (outcome.usage)
                    usage = usageOf(outcome.usage);
            }
            else {
                degradation = `模型拆解失败（${outcome.error ?? '未知'}），已退回单包兜底`;
            }
        }
        else {
            degradation = '没有可用模型，已退回单包兜底';
        }
        // 模型完全不可用/返回空：用单包兜底，但明确标记，绝不假装是模型拆的
        if (packages.length === 0) {
            packages = [fallbackPackage(text)];
            strategy = 'fallback';
        }
        const assumptions = outcomeAssumptions;
        // 一批问完：确定性预检（未来日期/数据不可得）必须和模型问题合并进第一批
        const preflight = preflightQuestions(text);
        const seen = new Set();
        let questions = [...preflight, ...outcomeQuestions]
            .filter((item) => {
            if (seen.has(item.question))
                return false;
            seen.add(item.question);
            return true;
        })
            .slice(0, 5);
        // 任务明确要求“必须先问”而模型没给问题：用确定性确认卡兜底，不抢跑
        if (questions.length === 0)
            questions = this.explicitClarification(text, assumptions);
        let plan;
        try {
            plan = createPlan10({
                task: text,
                sessionId: input.sessionId,
                cwd: this.cwdOf(input.agent),
                packages,
                pendingQuestions: questions.map((item) => item.question),
                triage,
                intent,
                qualityMode: input.qualityMode ?? this.config.qualityMode,
                economyMode: input.economyMode ?? this.config.economyMode,
                budget: { maxTokens: this.config.maxTokens, reserveTokens: this.config.reserveTokens },
            });
        }
        catch (error) {
            return {
                decision: 'skip',
                triage,
                plan: null,
                note: `拆解结果不合法：${messageOf(error)}`,
                strategy,
            };
        }
        plan.degradation = degradation;
        plan.assumptions = assumptions;
        plan.clarification = questions;
        if (usage) {
            plan.usage.requests += 1;
            plan.usage.inputTokens += usage.inputTokens;
            plan.usage.outputTokens += usage.outputTokens;
            plan.usage.cacheReadTokens += usage.cacheReadTokens;
            plan.usage.cacheWriteTokens += usage.cacheWriteTokens;
        }
        plan.notes.push(`拆解策略：${strategy}；顶层 package ${plan.nodes.length} 个`);
        if (assumptions.length > 0)
            plan.notes.push(`已采用假设：${assumptions.join('；')}`);
        if (questions.length > 0)
            plan.notes.push(`待用户确认 ${questions.length} 个问题`);
        const axes = [...new Set(plan.nodes.map((node) => node.axis))].filter((axis) => axis !== 'none');
        if (axes.length > 0)
            plan.notes.push(`并行轴：${axes.join('、')}`);
        for (const note of capabilityNotes(this.caps))
            plan.notes.push(note);
        this.store.save(plan);
        this.store.setSessionPlan(input.sessionId, plan.planId);
        return {
            decision: 'plan',
            triage,
            plan,
            note: `已建计划 ${plan.planId}，${plan.nodes.length} 个 package`,
            strategy,
        };
    }
    /** 会话工作目录：优先会话头，其次宿主 workingDirectory，最后进程 cwd */
    cwdOf(agent) {
        const session = agent.session;
        const fromHeader = session?.header?.cwd;
        if (typeof fromHeader === 'string' && fromHeader)
            return fromHeader;
        try {
            const service = this.ctx.get('workingDirectory');
            if (service && session)
                return service.get(session);
        }
        catch {
            // 探测失败用进程 cwd
        }
        return process.cwd();
    }
    /* ───────────────────────── 跑计划 ───────────────────────── */
    /**
     * 跑计划：接线执行器/核验/评审/展开/账本，然后交给 scheduler 推进。
     * 同一个 planId 只允许一个执行循环：重复点“开始执行”直接返回“已在执行”，不再派活。
     */
    async runPlanFor(input) {
        const plan = this.loadPlan(input.sessionId, input.planId);
        if (!plan)
            throw new Error('找不到计划');
        if (plan.state === 'cancelled')
            throw new Error('计划已取消');
        if (plan.state === 'done') {
            const executable = executableNodes(plan);
            return {
                planId: plan.planId,
                state: plan.state,
                done: executable.filter((node) => node.state === 'done').length,
                total: executable.length,
                blocked: [],
                waiting: [],
                summary: '计划已完成',
                usage: { ...plan.usage },
            };
        }
        if (plan.state === 'draft' || plan.state === 'awaiting-confirm') {
            throw new Error('计划还没就绪，不能执行');
        }
        // 双击「开始执行」/重复点继续时，第二次直接返回，不再派子任务
        if (this.aborts.has(plan.planId)) {
            const executable = executableNodes(plan);
            return {
                planId: plan.planId,
                state: 'running',
                done: executable.filter((node) => node.state === 'done').length,
                total: executable.length,
                blocked: [],
                waiting: [],
                summary: '计划已经在执行，没有重复启动',
                usage: { ...plan.usage },
            };
        }
        const controller = new AbortController();
        this.aborts.set(plan.planId, controller);
        if (input.signal) {
            if (input.signal.aborted)
                controller.abort(input.signal.reason);
            else {
                input.signal.addEventListener('abort', () => controller.abort(input.signal?.reason), {
                    once: true,
                });
            }
        }
        try {
            const capacity = hostCapacity(this.ctx, input.agent, this.config.maxConcurrency);
            const contextPath = this.writeContextPack(plan);
            const executor = createSubagentExecutor10({
                ctx: this.ctx,
                parent: input.agent,
                cwd: plan.cwd,
                capabilities: this.caps,
                timeoutMs: this.config.subtaskTimeoutMs,
            });
            const selection = selectionOf(input.agent);
            const modelCall = selection ? this.modelCall(selection) : null;
            // 用户确认过的答案要进核验上下文：字数/数量这类硬要求由 verify 负责核对
            const verifyContext = { cwd: plan.cwd, requirements: plan.answers ?? [] };
            const deps = {
                executor,
                verify: {
                    verify: (node, report) => {
                        const context = { ...verifyContext };
                        if (node.startedAt !== null)
                            context.startedAt = node.startedAt;
                        return verifyNode(node, report, context);
                    },
                },
                merge: async (_mergeNode, pkg, lanes, reports) => {
                    const node = _mergeNode;
                    // 1) 先真读产物，得到事实画像（是 JSON 还是文本，内容说了算，不看文件名猜）
                    const analysis = analyzeAssemble(node, lanes, reports, plan.cwd);
                    // 2) 智能决策：事实优先、尊重模型意见；只有“模型意见与事实冲突”才请模型再确认一次
                    let decision = planAssemble(analysis, node.assemble?.mode ?? 'auto');
                    if (decision.conflict && modelCall) {
                        const confirmed = await this.confirmAssembleMode(decision.question, modelCall);
                        const jsonDeliverable = analysis.deliverableExt === '.json' || analysis.goalMentionsJson;
                        decision = confirmed
                            ? {
                                ...decision,
                                mode: confirmed,
                                reason: confirmed === 'json'
                                    ? '模型确认按 JSON 合并（原选 concat，事实是合法 JSON）'
                                    : `模型确认按文本拼接${jsonDeliverable ? '（提醒：最终是 .json，文本拼接可能不是合法 JSON，已按模型选择执行）' : ''}`,
                                conflict: false,
                            }
                            : { ...decision, reason: `${decision.reason}；模型未确认，按事实合并`, conflict: false };
                    }
                    // 3) 按最终决定落地装配
                    const assembled = writeAssembled(analysis, node, plan.cwd, decision.mode, decision.reason);
                    // 4) 跑覆盖矩阵 / 产物 / 事实一致性检查（带共享常量表统一口径）
                    const outcome = mergeLanes(pkg, lanes, reports, {
                        ...(node.constants ? { constants: node.constants } : {}),
                        mergeDeliverable: node.deliverable,
                    });
                    // 5) 装配出的最终文件计入归并产物；把“为什么这样合并”写进检查项，过程透明可复盘
                    if (assembled.artifact)
                        outcome.report.artifacts.push(assembled.artifact);
                    outcome.report.checks.push({
                        id: 'M0',
                        criterion: '归并装配方式',
                        result: 'pass',
                        evidence: `${assembled.mode}：${decision.reason}`,
                    });
                    // 6) 执行归并自带的命令类验收
                    const cmdChecks = runMergeAcceptance(node.acceptance, plan.cwd);
                    for (const check of cmdChecks) {
                        outcome.report.checks.push(check);
                        if (check.result === 'fail') {
                            outcome.ok = false;
                            outcome.gaps.push(`${check.id} ${check.criterion} 未通过（${check.evidence}）`);
                            outcome.report.status = 'blocked';
                        }
                    }
                    if (!assembled.ok) {
                        outcome.ok = false;
                        outcome.gaps.push(...assembled.gaps);
                        outcome.report.status = 'blocked';
                    }
                    return outcome;
                },
                ledger: new Ledger10(plan),
                capacity,
                maxAttempts: this.config.maxAttempts,
                signal: controller.signal,
                brief: (node, gaps, attempt) => {
                    // 车道任务书额外带“统一口径表”：让各车道从第一句起就用同一个叫法，
                    // 从源头避免“中性 vs 基准”这类跨车道冲突（问题 4）
                    let extra = `【共享上下文】${contextPath}`;
                    if (node.kind === 'lane' && node.parentId) {
                        const parentMerge = plan.nodes.find((item) => item.kind === 'merge' && item.parentId === node.parentId);
                        if (parentMerge?.constants && Object.keys(parentMerge.constants).length > 0) {
                            const lines = Object.entries(parentMerge.constants).map(([key, value]) => `${key}=${value}`);
                            extra += `\n【统一口径（所有车道必须用同一个叫法，不要另起别名）】\n${lines.join('\n')}`;
                        }
                    }
                    return buildNodeBrief(node, gaps, attempt, extra);
                },
                deliverableGaps: (node) => deliverableGaps(node, verifyContext),
                // 节点状态每次变化都落盘：网页轮询靠它看到真实的 running/done/blocked
                persist: () => this.store.save(plan),
            };
            if (modelCall && this.config.fanout !== 'off') {
                deps.expand = (pkg, cap) => maybeExpand(plan, pkg, cap, contextPath, modelCall, this.config.fanoutConfig);
            }
            if (this.config.judge && selection) {
                deps.judge = {
                    judge: async (node, report) => {
                        const judged = await judgeNode({ ctx: this.ctx, agent: input.agent }, node, report);
                        return {
                            passed: judged.passed,
                            gaps: judged.gaps,
                            reason: judged.reason,
                            ...(judged.usage ? { usage: judged.usage } : {}),
                        };
                    },
                };
            }
            // 关键：runPlan10 在第一个 await 之前就已经把 plan.state 改成 running。
            // 这里立刻落盘一次，网页轮询才能在子任务开跑时看到“执行中”，而不是还显示“开始执行”。
            const running = runPlan10(plan, deps);
            this.store.save(plan);
            const summary = await running;
            this.store.save(plan);
            this.recordLesson(plan, summary);
            return { planId: plan.planId, ...summary };
        }
        finally {
            this.aborts.delete(plan.planId);
            // 用户可能在 run 收尾前点了取消；不要用内存里的 paused 把已落盘的 cancelled 覆盖掉
            const latest = this.store.load(plan.planId);
            if (latest?.state !== 'cancelled')
                this.store.save(plan);
        }
    }
    /** 取计划：给了 planId 就按 id；否则按“会话当前计划 → 该会话的活计划”顺序找 */
    loadPlan(sessionId, planId) {
        if (planId)
            return this.store.load(planId);
        const current = this.store.loadBySession(sessionId);
        if (current)
            return current;
        return this.store.liveForSession(sessionId)[0] ?? null;
    }
    /** 共享上下文文件：车道只读它，不重复抄写全局内容 */
    writeContextPack(plan) {
        const dir = join(this.store.dir, 'plans');
        mkdirSync(dir, { recursive: true });
        const path = join(dir, `${plan.planId}.context.md`);
        const lines = [
            `# 共享上下文（${plan.planId}）`,
            '',
            '## 用户任务',
            plan.task,
            '',
            '## 计划目标',
            plan.intent,
            '',
            '## 质量与预算',
            `质量目标：${plan.qualityMode}；预算：${plan.budget.maxTokens} tokens`,
            '',
            '## 纪律',
            '- 车道只做自己的切片，不要重复读全局内容。',
            '- 只读车道不许写文件；可写车道只改声明的产物。',
            '- 交卷必须带 nonce 的 JSON；事实与假设分开标注。',
        ];
        writeFileSync(path, lines.join('\n'), 'utf8');
        return path;
    }
    /**
     * 归并装配冲突时请模型确认一次（很小的调用）：把事实摆给模型，让它自己选 json / concat。
     * 模型失败/返回非法值就返回 null，由调用方按事实决定，绝不卡住归并。
     */
    async confirmAssembleMode(question, call) {
        try {
            const result = await call(question, 'lanes');
            if (!result.ok || !result.text)
                return null;
            const json = extractJson(result.text);
            if (!json)
                return null;
            const parsed = JSON.parse(json);
            return parsed.mode === 'json' || parsed.mode === 'concat' ? parsed.mode : null;
        }
        catch {
            return null;
        }
    }
    /* ───────────────────────── 模型调用 ───────────────────────── */
    /**
     * 把宿主 llm 包成规划器认识的 ModelCall。
     * 规划是结构化 JSON，不是最终答案：max 档容易把预算全花在推理上而正文为空，
     * 所以规划固定压到 high（或更低），并给足 16k 上限，避免“模型没有返回正文”后掉进兜底。
     */
    modelCall(selection) {
        return async (prompt, purpose) => {
            const planSelection = {
                provider: selection.provider,
                model: selection.model,
            };
            if (selection.reasoningEffort) {
                planSelection.reasoningEffort =
                    selection.reasoningEffort === 'max' || selection.reasoningEffort === 'xhigh'
                        ? 'high'
                        : selection.reasoningEffort;
            }
            const result = await callModel10({
                ctx: this.ctx,
                // 规划与拆车道都是“产出结构化 JSON”的规划类调用，不是最终答案：
                // 两者都压到 high（或更低），避免 max 档把预算全花在推理上、正文为空后掉进兜底。
                // 10.1.0 只对 plan 做了这个处理，lanes 仍用原始 max，正是真机上“车道模型没有返回正文”的根因。
                selection: planSelection,
                prompt,
                purpose: purpose === 'plan' ? 'workplan-plan' : 'workplan-lanes',
                maxTokens: purpose === 'plan' ? 16_384 : 8_192,
                timeoutMs: this.config.plannerTimeoutMs,
                expectJson: true,
            });
            return {
                ok: result.ok,
                text: result.text,
                ...(result.error ? { error: result.error } : {}),
                usage: {
                    requests: result.requests,
                    inputTokens: result.usage.inputTokens,
                    outputTokens: result.usage.outputTokens,
                    cacheReadTokens: result.usage.cacheReadTokens,
                    cacheWriteTokens: result.usage.cacheWriteTokens,
                    estimatedTokens: result.usage.estimatedTokens,
                },
            };
        };
    }
    /* ───────────────────────── 状态/控制/复盘 ───────────────────────── */
    /** 动态上下文：有活计划时给一句短提示，没有就返回空串（不占 token） */
    notice(sessionId) {
        const plan = this.loadPlan(sessionId);
        if (!plan)
            return '';
        const executable = executableNodes(plan);
        const done = executable.filter((node) => node.state === 'done').length;
        const total = executable.length;
        if (plan.state === 'ready') {
            return `【工作计划】${plan.planId} 已就绪（${done}/${total}）；用 dsh_workplan_run 执行。`;
        }
        if (plan.state === 'running') {
            return `【工作计划】${plan.planId} 正在执行（${done}/${total}）；用 dsh_workplan_run 等结果，不要重复做子任务。`;
        }
        if (plan.state === 'awaiting-confirm') {
            return `【工作计划】${plan.planId} 需要先向你确认：${plan.pendingQuestions
                .slice(0, 2)
                .join('；')}。调用 dsh_workplan_run 弹出原生问答卡；不要另问或取消，答完自动执行。`;
        }
        if (plan.state === 'paused') {
            return `【工作计划】${plan.planId} 已暂停（${done}/${total}）；用 control resume 继续。`;
        }
        if (plan.state === 'blocked') {
            return `【工作计划】${plan.planId} 卡住了（${done}/${total}）；用 dsh_workplan_status 看原因。需要用户新决策时调用 dsh_workplan_control action=decide question=...；不要另开 ask_user_question。节点失败优先 resume 重试，不要用 replan 重跑已完成节点；只有结构本身错了才 replan。`;
        }
        return '';
    }
    currentPlanId(sessionId) {
        return this.loadPlan(sessionId)?.planId ?? null;
    }
    /** 详情：给网页看板用；节点/决策/账本都收窄成可序列化的形状 */
    detail(planId) {
        const plan = this.store.load(planId);
        if (!plan)
            return null;
        const view = this.status(plan.sessionId || 'web', planId);
        if (!view)
            return null;
        return {
            ...view,
            task: plan.task,
            usage: { ...plan.usage },
            budget: { ...plan.budget },
            legacy: plan.legacy === true,
            assumptions: [...(plan.assumptions ?? [])],
            answers: [...(plan.answers ?? [])],
            updatedAt: plan.updatedAt,
            createdAt: plan.createdAt,
            nodes: plan.nodes.map((node) => ({
                id: node.id,
                kind: node.kind,
                parentId: node.parentId,
                title: node.title,
                goal: node.goal,
                deliverable: node.deliverable,
                state: node.state,
                dependsOn: node.dependsOn,
                acceptance: node.acceptance,
                readOnly: node.readOnly,
                workload: node.workload,
                taskKind: node.taskKind,
                effort: node.effort,
                axis: node.axis,
                expandPolicy: node.expandPolicy,
                laneIds: node.laneIds ?? [],
                mergeId: node.mergeId ?? null,
                attempts: node.attempts ?? 0,
                report: node.report,
                verify: node.verify,
                failure: node.failure,
                budget: node.budget,
            })),
        };
    }
    /** 状态视图：进度只数“真正会派子代理的叶子”，父包/归并不重复计数 */
    status(sessionId, planId) {
        const plan = this.loadPlan(sessionId, planId);
        if (!plan)
            return null;
        const executable = executableNodes(plan);
        const done = executable.filter((node) => node.state === 'done').length;
        const blocked = executable.filter((node) => node.state === 'blocked').length;
        const skipped = executable.filter((node) => node.state === 'skipped').length;
        const ready = executable.filter((node) => node.state === 'ready').length;
        const total = executable.length;
        return {
            planId: plan.planId,
            state: plan.state,
            progress: {
                done,
                total,
                percent: total > 0 ? Math.round((done / total) * 100) : 0,
                ready,
                blocked,
                skipped,
            },
            next: nextReady(plan).slice(0, 10),
            summary: `计划 ${plan.planId}｜状态 ${plan.state}｜进度 ${done}/${total}`,
            pendingQuestions: [...plan.pendingQuestions],
            degradation: plan.degradation,
            notes: plan.notes.slice(-10),
            decisions: plan.decisions.slice(-6),
        };
    }
    /**
     * 控制入口：run/hold/resume/cancel/budget/replan。
     * 纪律：
     *   - hold/cancel 先中断正在跑的循环，再改状态；
     *   - resume 不重建计划，只复位未完成节点重跑（节点失败优先走这里）；
     *   - replan 才重建计划，但必须复用已完成节点，避免重复花钱。
     */
    async control(input) {
        const plan = this.loadPlan(input.sessionId, input.planId);
        if (!plan)
            throw new Error('找不到计划');
        if (input.action === 'hold') {
            this.aborts.get(plan.planId)?.abort(new Error('HOLD'));
            if (plan.state === 'running')
                setPlanState(plan, 'paused', '用户暂停');
            this.store.save(plan);
            return {
                planId: plan.planId,
                action: 'hold',
                state: plan.state,
                note: plan.state === 'paused' ? '已暂停；resume 继续' : '当前未开跑，无需暂停',
                newPlanId: null,
            };
        }
        if (input.action === 'cancel') {
            this.aborts.get(plan.planId)?.abort(new Error('CANCEL'));
            if (['draft', 'awaiting-confirm', 'ready', 'running', 'paused', 'blocked'].includes(plan.state)) {
                setPlanState(plan, 'cancelled', '用户取消');
            }
            this.store.save(plan);
            const settled = plan.state === 'cancelled';
            return {
                planId: plan.planId,
                action: 'cancel',
                state: plan.state,
                note: settled ? '已取消' : '当前状态不需要取消',
                newPlanId: null,
            };
        }
        if (input.action === 'budget') {
            const value = typeof input.value === 'number' && Number.isFinite(input.value)
                ? Math.max(2_000, Math.floor(input.value))
                : plan.budget.maxTokens;
            plan.budget.maxTokens = value;
            this.store.save(plan);
            return {
                planId: plan.planId,
                action: 'budget',
                state: plan.state,
                note: `预算改为 ${value} tokens`,
                newPlanId: null,
            };
        }
        if (input.action === 'replan') {
            // 先中断并把旧计划收尾，否则 planTask 会按指纹把旧计划当“同一任务”复用回来
            if (plan.state === 'running')
                this.aborts.get(plan.planId)?.abort(new Error('REPLAN'));
            if (plan.state !== 'done' && plan.state !== 'cancelled') {
                setPlanState(plan, 'cancelled', '重拆');
            }
            this.store.save(plan);
            const created = await this.planTask({
                sessionId: input.sessionId,
                agent: input.agent,
                task: plan.task,
                mode: 'force',
                context: plan.intent,
            });
            let reused = 0;
            if (created.plan && created.plan.task === plan.task) {
                reused = this.reuseDoneNodes(plan, created.plan);
                // 复用会改写节点状态/备注：无论复用几个都要落盘，避免内存与磁盘不一致
                this.store.save(created.plan);
            }
            return {
                planId: plan.planId,
                action: 'replan',
                state: plan.state,
                note: reused > 0
                    ? `已按原任务重拆，复用 ${reused} 个已完成节点`
                    : '已按原任务重新拆解，旧计划取消',
                newPlanId: created.plan?.planId ?? null,
            };
        }
        if (input.action === 'run') {
            if (plan.state !== 'ready') {
                return {
                    planId: plan.planId,
                    action: 'run',
                    state: plan.state,
                    note: '当前状态不能开始执行，请先继续或重试',
                    newPlanId: null,
                };
            }
            void this.runPlanFor({
                sessionId: input.sessionId,
                planId: plan.planId,
                agent: input.agent,
                mode: 'async',
            }).catch((error) => this.warn(`后台执行失败：${messageOf(error)}`));
            return {
                planId: plan.planId,
                action: 'run',
                state: plan.state,
                note: '已开始执行（后台）',
                newPlanId: null,
            };
        }
        // resume：节点失败优先走这里，只复位未完成节点，已完成节点不重跑
        if (plan.state !== 'paused' && plan.state !== 'blocked') {
            return {
                planId: plan.planId,
                action: 'resume',
                state: plan.state,
                note: '当前状态不需要恢复',
                newPlanId: null,
            };
        }
        void this.runPlanFor({
            sessionId: input.sessionId,
            planId: plan.planId,
            agent: input.agent,
            mode: 'async',
        }).catch((error) => this.warn(`后台执行失败：${messageOf(error)}`));
        return {
            planId: plan.planId,
            action: 'resume',
            state: plan.state,
            note: '已恢复执行（后台）',
            newPlanId: null,
        };
    }
    /**
     * 重拆复用：按「主产物」把旧计划里已经通过核验的节点搬到新计划。
     * 只搬报告/核验/时间戳，不搬状态机以外的任何运行时依赖；merge 一律重跑（它依赖新车道集合）。
     */
    reuseDoneNodes(oldPlan, fresh) {
        const finished = new Map(oldPlan.nodes
            .filter((node) => node.state === 'done' && node.verify?.passed === true && node.kind !== 'merge')
            .map((node) => [node.deliverable.trim(), node]));
        let reused = 0;
        for (const node of fresh.nodes) {
            if (node.kind === 'merge')
                continue;
            const old = finished.get(node.deliverable.trim());
            if (!old || !old.report)
                continue;
            node.report = old.report;
            node.verify = old.verify;
            node.failure = null;
            node.attempts = old.attempts;
            node.startedAt = old.startedAt;
            node.finishedAt = old.finishedAt;
            // 直接置 done：这是“搬运历史结果”，不是一次新的状态迁移
            node.state = 'done';
            reused += 1;
        }
        if (oldPlan.answers)
            fresh.answers = oldPlan.answers;
        else
            delete fresh.answers;
        if (oldPlan.assumptions)
            fresh.assumptions = oldPlan.assumptions;
        else
            delete fresh.assumptions;
        if (reused > 0)
            fresh.notes.push(`重拆复用已完成节点 ${reused} 个，避免重复执行`);
        refreshReady(fresh);
        return reused;
    }
    /** 读取计划声明过的产物内容（只读，最多 64KB）：给网页“查看结果”用 */
    readArtifact(planId, requested) {
        const plan = this.store.load(planId);
        if (!plan)
            return { ok: false, error: '计划不存在' };
        const cwd = plan.cwd || homedir();
        const target = String(requested ?? '').trim();
        if (!target)
            return { ok: false, error: '缺少文件路径' };
        // 只认计划自己声明过的产物：不给任意路径读取入口
        const candidates = [];
        for (const node of plan.nodes) {
            for (const artifact of node.report?.artifacts ?? []) {
                if (artifact.path)
                    candidates.push(artifact.path);
            }
            if (node.deliverable)
                candidates.push(node.deliverable);
        }
        for (const candidate of candidates) {
            if (candidate !== target)
                continue;
            const absolute = safePath(cwd, candidate);
            if (!absolute)
                return { ok: false, error: '只能查看计划目录内的文件' };
            if (!existsSync(absolute))
                return { ok: false, error: '这个文件不存在（可能已被移动或清理）' };
            try {
                const stat = statSync(absolute);
                if (!stat.isFile())
                    return { ok: false, error: '不是普通文件' };
                const raw = readFileSync(absolute);
                if (raw.includes(0))
                    return { ok: false, error: '这是二进制文件，不能直接预览' };
                const cap = 64 * 1024;
                const sliced = raw.subarray(0, cap);
                return {
                    ok: true,
                    path: candidate,
                    text: sliced.toString('utf8'),
                    bytes: stat.size,
                    truncated: raw.length > cap,
                };
            }
            catch (error) {
                return { ok: false, error: `读取失败：${messageOf(error)}` };
            }
        }
        return { ok: false, error: '只能查看计划声明过的产物' };
    }
    /** 历史缺口：读 lessons.jsonl 的最后几条，坏行跳过 */
    learn(limit = 5) {
        const path = join(this.store.dir, 'lessons.jsonl');
        if (!existsSync(path))
            return [];
        try {
            const lines = readFileSync(path, 'utf8')
                .split('\n')
                .filter((line) => line.trim().length > 0);
            return lines
                .slice(-Math.max(1, Math.min(20, limit)))
                .map((line) => {
                try {
                    return JSON.parse(line);
                }
                catch {
                    return { raw: line.slice(0, 200) };
                }
            });
        }
        catch {
            return [];
        }
    }
    /** 只给未完成的计划写复盘：完成了就没有“缺口”可学 */
    recordLesson(plan, summary) {
        if (plan.state === 'done')
            return;
        try {
            const path = join(this.store.dir, 'lessons.jsonl');
            mkdirSync(this.store.dir, { recursive: true });
            appendFileSync(path, `${JSON.stringify({
                at: Date.now(),
                planId: plan.planId,
                state: plan.state,
                summary: summary.summary,
                blocked: summary.blocked,
                waiting: summary.waiting,
            })}\n`, 'utf8');
        }
        catch {
            // 复盘失败不影响执行
        }
    }
    /** 子任务上报：只写父计划备注，不改任何节点状态 */
    subtask(input) {
        const plan = this.store.loadBySession(input.parentSessionId);
        if (!plan)
            return { ok: false, note: '父会话没有活计划' };
        plan.notes.push(`[子任务${input.action === 'escalate' ? '受阻' : '进度'}] ${input.note.slice(0, 300)}`);
        this.store.save(plan);
        return { ok: true, note: '已记录' };
    }
    /** 释放：插件卸载时中断所有执行循环，不留后台任务烧钱 */
    dispose() {
        for (const controller of this.aborts.values())
            controller.abort(new Error('DISPOSED'));
        this.aborts.clear();
    }
    /** 统一的告警出口：宿主没有 logger 时静默，不影响主流程 */
    warn(message) {
        this.ctx.logger?.warn?.(`[workplan] ${message}`);
    }
    /** 规划用量的统一入账口径：请求数由调用方决定，四个 token 口袋分开加 */
    chargePlanUsage(plan, usage) {
        if (!usage)
            return;
        plan.usage.requests += 1;
        plan.usage.inputTokens += usage.inputTokens;
        plan.usage.outputTokens += usage.outputTokens;
        plan.usage.cacheReadTokens += usage.cacheReadTokens;
        plan.usage.cacheWriteTokens += usage.cacheWriteTokens;
    }
}
/* ───────────────────────── 纯函数 ───────────────────────── */
/** 任意异常 → 人话 */
function messageOf(error) {
    return error instanceof Error ? error.message : String(error);
}
/** 规划器返回的用量（含 requests）→ 计划入账用的 ModelUsage */
function usageOf(usage) {
    return {
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheReadTokens: usage.cacheReadTokens,
        cacheWriteTokens: usage.cacheWriteTokens,
        estimatedTokens: usage.estimatedTokens,
    };
}
/** goal-round / 自动续跑 / 系统上下文：不是真人任务，禁止自动建计划 */
export function isGoalRoundText(text) {
    const source = String(text ?? '');
    return (/<goal_round>/i.test(source) ||
        /Continue working toward the objective in this same session/i.test(source) ||
        /Round:\s*\d+\/\d+/.test(source) ||
        /【工作计划】/.test(source));
}
/** 清洗任务原文：剥掉 goal 外壳、会话引用；保留真实内容与换行结构 */
export function cleanTaskText(text) {
    return String(text ?? '')
        .replace(/<\/?goal_round>/gi, ' ')
        .replace(/^\s*Objective:\s*/i, '')
        .replace(/@\[[^\]]*\]\(dsh-session:[^)]*\)/gi, '')
        .replace(/\r\n/g, '\n')
        .trim();
}
/** 模型完全不可用时的单包兜底：不假装是模型拆的 */
export function fallbackPackage(task) {
    return {
        title: '完成任务',
        goal: String(task).slice(0, 200) || '完成用户任务',
        inputs: [],
        deliverable: '任务结果（会话内）',
        acceptance: ['结果覆盖原文全部硬要求', '结果中的事实有出处，不编造'],
        quality: ['不遗漏关键细节'],
        dependsOn: [],
        readOnly: false,
        workload: 'medium',
        taskKind: 'mixed',
        axis: 'none',
        expandPolicy: 'never',
        laneHints: [],
        effort: 'heavy',
        effortSource: 'fallback',
    };
}
