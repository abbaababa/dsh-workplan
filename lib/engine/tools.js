// 11.4.0 对外工具：
//   - 主代理 5 个工具：plan / run / status / control / learn
//   - 子任务主动报到工具：dsh_workplan_report（并保留 dsh_workplan_subtask 兼容别名，
//     在宿主启用工具裁剪时别名会自动对子代理隐藏以省 token）
//   - dsh_workplan_run 默认同步等待：哪怕先走问答卡，答完后也会在同一次工具调用里直接跑完全部任务，
//     并返回完整成品总账单 deliverables，彻底消除主代理原地空转与收尾 429 断尾。
import { isRecord } from './types.js';
function textBlock(text) {
    return { type: 'text', text };
}
function jsonOutput(value) {
    try {
        return [textBlock(JSON.stringify(value))];
    }
    catch {
        return [textBlock('{"ok":false,"error":{"code":"UNEXPECTED","message":"结果无法序列化"}}')];
    }
}
function fail(code, message) {
    return { ok: false, error: { code, message } };
}
class BadArgs extends Error {
}
function stringArg(args, key, required = false, max = 8_000) {
    const value = args[key];
    if (value === undefined || value === null) {
        if (required)
            throw new BadArgs(`缺少参数 ${key}`);
        return undefined;
    }
    if (typeof value !== 'string')
        throw new BadArgs(`参数 ${key} 必须是字符串`);
    const clean = value.trim();
    if (required && !clean)
        throw new BadArgs(`参数 ${key} 不能为空`);
    if (clean.length > max)
        throw new BadArgs(`参数 ${key} 超过 ${max} 字`);
    return clean;
}
function enumArg(args, key, allowed, fallback) {
    const value = args[key];
    if (value === undefined || value === null)
        return fallback;
    if (typeof value !== 'string' || !allowed.includes(value)) {
        throw new BadArgs(`参数 ${key} 只能是 ${allowed.join('/')}`);
    }
    return value;
}
function numberArg(args, key, fallback) {
    const value = args[key];
    if (value === undefined || value === null)
        return fallback;
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new BadArgs(`参数 ${key} 必须是数字`);
    }
    return Math.floor(value);
}
function boolArg(args, key) {
    const value = args[key];
    if (value === undefined || value === null)
        return undefined;
    if (typeof value !== 'boolean')
        throw new BadArgs(`参数 ${key} 必须是 true/false`);
    return value;
}
function rootGate(exec) {
    const agent = exec.agent;
    const sessionId = agent?.session?.id;
    const header = agent?.session?.header;
    if (!agent || !sessionId)
        return { ok: false, value: fail('NOT_AUTHORIZED', '没有会话身份') };
    if (header?.parentSession || header?.origin === 'subagent') {
        return {
            ok: false,
            value: fail('NOT_AUTHORIZED', '这个工具只能由主代理调用；子任务请用 dsh_workplan_report'),
        };
    }
    return { ok: true, agent, sessionId };
}
function childGate(exec) {
    const agent = exec.agent;
    const parentSessionId = agent?.session?.header?.parentSession;
    if (!agent || !parentSessionId) {
        return { ok: false, value: fail('NOT_AUTHORIZED', '这个工具只有子任务会话能调用') };
    }
    const childSessionId = agent.session?.id;
    return {
        ok: true,
        agent,
        parentSessionId,
        ...(typeof childSessionId === 'string' && childSessionId ? { childSessionId } : {}),
    };
}
function defineTool(spec) {
    return {
        name: spec.name,
        description: spec.description,
        host: 'independent',
        ...(spec.concurrencySafe ? { isConcurrencySafe: () => true } : {}),
        parameters: {
            type: 'object',
            properties: spec.properties,
            ...(spec.required ? { required: [...spec.required] } : {}),
        },
        output: {
            schema: { type: 'object' },
            render: (_args, value) => jsonOutput(value),
        },
        execute: async (args, exec) => {
            try {
                if (!isRecord(args))
                    return fail('BAD_ARGS', '参数必须是 JSON 对象');
                return await spec.run(args, exec);
            }
            catch (error) {
                if (error instanceof BadArgs)
                    return fail('BAD_ARGS', error.message);
                return fail('UNEXPECTED', error instanceof Error ? error.message : String(error));
            }
        },
    };
}
export function createPlanTool(service) {
    return defineTool({
        name: 'dsh_workplan_plan',
        description: '判断难易并建自适应计划（需求 → 工作包 → 并行车道 → 归并），逐任务选推理档。',
        properties: {
            task: { type: 'string', description: '任务原文' },
            mode: { type: 'string', enum: ['auto', 'force'], description: '默认 auto' },
            qualityMode: { type: 'string', enum: ['quality', 'balanced', 'economy'], description: '质量目标' },
            economyMode: { type: 'boolean', description: '省钱：归并不评审、返修更少' },
        },
        required: ['task'],
        run: async (args, exec) => {
            const gate = rootGate(exec);
            if (!gate.ok)
                return gate.value;
            const task = stringArg(args, 'task', true) ?? '';
            const mode = enumArg(args, 'mode', ['auto', 'force'], 'auto');
            const qualityMode = enumArg(args, 'qualityMode', ['quality', 'balanced', 'economy'], service.config.qualityMode);
            const economyMode = boolArg(args, 'economyMode');
            const decision = await service.planTask({
                sessionId: gate.sessionId,
                agent: gate.agent,
                task,
                mode,
                qualityMode,
                ...(economyMode !== undefined ? { economyMode } : {}),
            });
            if (!decision.plan) {
                return { ok: true, decision: decision.decision, triage: decision.triage, note: decision.note };
            }
            const plan = decision.plan;
            const packages = plan.nodes
                .filter((node) => node.kind === 'package')
                .map((node) => ({
                id: node.id,
                title: node.title,
                deliverable: node.deliverable,
                readOnly: node.readOnly,
                effort: node.effort,
                effortReason: node.effortReason.slice(0, 120),
                covers: node.covers ?? [],
                dependsOn: node.dependsOn,
                acceptance: node.acceptance.map((item) => `${item.id} ${item.text}`),
                lanes: plan.nodes
                    .filter((lane) => lane.kind === 'lane' && lane.parentId === node.id)
                    .map((lane) => ({
                    id: lane.id,
                    title: lane.title,
                    deliverable: lane.deliverable,
                    effort: lane.effort,
                    covers: lane.covers ?? [],
                })),
            }));
            if (plan.pendingQuestions.length > 0) {
                const asked = await service.askClarifications({
                    sessionId: gate.sessionId,
                    planId: plan.planId,
                    agent: gate.agent,
                    autoRun: true,
                });
                const latest = service.status(gate.sessionId);
                return {
                    ok: asked.ok,
                    decision: decision.decision,
                    planId: plan.planId,
                    state: latest?.state ?? plan.state,
                    strategy: decision.strategy,
                    triage: decision.triage,
                    note: asked.ok
                        ? asked.started
                            ? '已收到答案，计划已自动开始执行'
                            : '已收到答案，计划就绪'
                        : asked.error,
                    packages,
                    requirements: plan.requirements.slice(0, 12).map((item) => `${item.id} ${item.text.slice(0, 120)}`),
                    pendingQuestions: latest?.pendingQuestions ?? [],
                    answers: asked.answers,
                    started: asked.started,
                    ...(plan.degradation ? { degradation: plan.degradation } : {}),
                };
            }
            return {
                ok: true,
                decision: decision.decision,
                planId: plan.planId,
                state: plan.state,
                strategy: decision.strategy,
                triage: decision.triage,
                note: decision.note,
                packages,
                requirements: plan.requirements.slice(0, 12).map((item) => `${item.id} ${item.text.slice(0, 120)}`),
                pendingQuestions: plan.pendingQuestions,
                ...(plan.freshStart ? { freshStart: true, ...(plan.runDir ? { runDir: plan.runDir } : {}) } : {}),
                ...(plan.degradation ? { degradation: plan.degradation } : {}),
            };
        },
    });
}
export function createRunTool(service) {
    return defineTool({
        name: 'dsh_workplan_run',
        description: '运行计划并在 wait 模式直接等待全部完成（先问答再自动跑到终态并返回全部成品汇总）。',
        properties: {
            planId: { type: 'string', description: '计划 id；缺省用当前会话的活计划' },
            mode: { type: 'string', enum: ['wait', 'async'], description: '默认 wait' },
        },
        run: async (args, exec) => {
            const gate = rootGate(exec);
            if (!gate.ok)
                return gate.value;
            const planIdArg = stringArg(args, 'planId');
            const mode = enumArg(args, 'mode', ['wait', 'async'], 'wait');
            const current = planIdArg ?? service.currentPlanId(gate.sessionId);
            if (!current)
                return fail('NO_PLAN', '当前会话没有活计划，请先 dsh_workplan_plan');
            let askedAnswers = [];
            const pending = service.store.load(current);
            if (pending?.state === 'awaiting-confirm') {
                const asked = await service.askClarifications({
                    sessionId: gate.sessionId,
                    planId: current,
                    agent: gate.agent,
                    autoRun: false,
                });
                if (!asked.ok) {
                    return {
                        ok: false,
                        planId: current,
                        state: service.store.load(current)?.state ?? pending.state,
                        answers: asked.answers,
                        started: false,
                        note: asked.error,
                    };
                }
                askedAnswers = asked.answers;
            }
            if (mode === 'async') {
                void service
                    .runPlanFor({ sessionId: gate.sessionId, planId: current, agent: gate.agent, mode: 'async' })
                    .catch(() => undefined);
                return {
                    ok: true,
                    started: true,
                    planId: current,
                    mode: 'async',
                    ...(askedAnswers.length > 0 ? { answers: askedAnswers } : {}),
                    note: '后台执行中；调 dsh_workplan_run(mode="wait") 可直接等待全部完成',
                };
            }
            const run = await service.runPlanFor({
                sessionId: gate.sessionId,
                planId: current,
                agent: gate.agent,
                mode: 'wait',
            });
            const latest = service.store.load(run.planId);
            return {
                ok: true,
                planId: run.planId,
                state: run.state,
                done: run.done,
                total: run.total,
                summary: run.summary.slice(0, 400),
                usage: run.usage,
                deliverables: run.deliverables ?? [],
                ...(latest?.freshStart ? { freshStart: true, ...(latest.runDir ? { runDir: latest.runDir } : {}) } : {}),
                ...(askedAnswers.length > 0 ? { answers: askedAnswers } : {}),
                ...(run.blocked.length > 0 ? { blocked: run.blocked } : {}),
                ...(run.waiting.length > 0 ? { waiting: run.waiting } : {}),
            };
        },
    });
}
export function createStatusTool(service) {
    return defineTool({
        name: 'dsh_workplan_status',
        description: '只读查看进度与下一步。',
        concurrencySafe: true,
        properties: { planId: { type: 'string', description: '计划 id；缺省用当前会话的活计划' } },
        run: (args, exec) => {
            const gate = rootGate(exec);
            if (!gate.ok)
                return gate.value;
            const planId = stringArg(args, 'planId');
            const view = service.status(gate.sessionId, planId);
            if (!view)
                return { ok: true, plan: null, note: '当前会话没有活计划' };
            return {
                ok: true,
                planId: view.planId,
                state: view.state,
                progress: view.progress,
                next: view.next,
                summary: view.summary.slice(0, 400),
                pendingQuestions: view.pendingQuestions,
                notes: view.notes,
                decisions: view.decisions.map((entry) => ({
                    at: entry.at,
                    nodeId: entry.nodeId,
                    action: entry.action,
                    reason: entry.reason,
                })),
                ...(view.degradation ? { degradation: view.degradation.slice(0, 200) } : {}),
            };
        },
    });
}
export function createControlTool(service) {
    return defineTool({
        name: 'dsh_workplan_control',
        description: '暂停/继续/取消/改预算/重拆/归档。节点失败先用 resume 重试；只有计划结构本身错了才用 replan，replan 会继承已确认口径并复用已完成节点；停滞旧计划可用 archive 归档。',
        properties: {
            planId: { type: 'string', description: '计划 id；缺省用当前会话的活计划' },
            action: {
                type: 'string',
                enum: ['run', 'hold', 'resume', 'cancel', 'budget', 'replan', 'decide', 'archive'],
                description: '动作',
            },
            value: { type: 'number', description: '预算 token（仅 budget 用）' },
            autoResume: { type: 'boolean', description: '调高预算后是否立即恢复执行（仅 budget 用）' },
            question: { type: 'string', description: '计划卡住后需要用户决策的问题（仅 decide 用）' },
            options: { type: 'array', items: { type: 'string' }, description: '决策选项（仅 decide 用，可空）' },
        },
        required: ['action'],
        run: async (args, exec) => {
            const gate = rootGate(exec);
            if (!gate.ok)
                return gate.value;
            const action = enumArg(args, 'action', ['run', 'hold', 'resume', 'cancel', 'budget', 'replan', 'decide', 'archive'], 'hold');
            const planId = stringArg(args, 'planId') ?? service.currentPlanId(gate.sessionId) ?? undefined;
            if (!planId)
                return fail('NO_PLAN', '当前会话没有活计划');
            if (action === 'decide') {
                const question = stringArg(args, 'question', true);
                if (!question)
                    return fail('BAD_ARGS', 'decide 需要 question');
                const rawOptions = args.options;
                const options = Array.isArray(rawOptions)
                    ? rawOptions.map((item) => String(item).trim()).filter(Boolean).slice(0, 6)
                    : [];
                const asked = await service.askDecision({
                    sessionId: gate.sessionId,
                    planId,
                    agent: gate.agent,
                    question,
                    options,
                    autoRun: service.config.autoRun,
                });
                return {
                    ok: asked.ok,
                    planId,
                    state: service.store.load(planId)?.state ?? 'unknown',
                    answers: asked.answers,
                    started: asked.started,
                    note: asked.ok
                        ? asked.started
                            ? '已收到决策答案，计划已重建并自动继续'
                            : '已收到决策答案，计划就绪'
                        : asked.error,
                };
            }
            const value = numberArg(args, 'value');
            const autoResume = boolArg(args, 'autoResume');
            const result = await service.control({
                sessionId: gate.sessionId,
                planId,
                agent: gate.agent,
                action: action,
                ...(value !== undefined ? { value } : {}),
                ...(autoResume !== undefined ? { autoResume } : {}),
            });
            return { ok: result.ok !== false, ...result };
        },
    });
}
const concludedChildren = new WeakSet();
function runReportHandler(service, args, exec) {
    const gate = childGate(exec);
    if (!gate.ok)
        return gate.value;
    const action = enumArg(args, 'action', ['done', 'progress', 'blocked', 'escalate'], 'done');
    const note = stringArg(args, 'note');
    const res = service.handleChildReport({
        parentSessionId: gate.parentSessionId,
        ...(gate.childSessionId ? { childSessionId: gate.childSessionId } : {}),
        action,
        ...(note !== undefined ? { note } : {}),
        reportPayload: args,
    }, exec.agent?.session);
    // DSH 0.3.0-rc.1 零尾轮闭环：当场机器核验通过后立即 concludeTurn() + 挂单调守卫，
    // 彻底省掉子代理最后 1 整轮多余的“好的我已交卷”大模型请求！
    if (res.accepted === true && res.concludeTurn !== false) {
        try {
            exec.concludeTurn?.();
        }
        catch {
            // 宿主若不支持 concludeTurn 则平滑退回正常结束
        }
        const childAgent = exec.agent;
        if (childAgent && !concludedChildren.has(childAgent)) {
            concludedChildren.add(childAgent);
            try {
                childAgent.ctx?.tools?.guard?.((pending) => `子任务已验收结项，无需再执行 \`${pending.name}\``);
            }
            catch {
                // 忽略不支持 guard 的旧宿主
            }
        }
    }
    return {
        ok: res.ok,
        ...(res.accepted !== undefined ? { accepted: res.accepted } : {}),
        ...(res.nodeId ? { nodeId: res.nodeId } : {}),
        ...(res.inlineRepair !== undefined ? { inlineRepair: res.inlineRepair } : {}),
        ...(res.remainingInlineRepairs !== undefined ? { remainingInlineRepairs: res.remainingInlineRepairs } : {}),
        ...(res.gaps ? { gaps: res.gaps } : {}),
        ...(res.grantedCapabilities ? { grantedCapabilities: res.grantedCapabilities } : {}),
        ...(res.message ? { message: res.message } : {}),
        note: res.note,
    };
}
/** dsh_workplan_report：下属主动向插件报到交卷 + 当场机器核验 + 原地热返修唯一正式工具 */
export function createReportTool(service) {
    return defineTool({
        name: 'dsh_workplan_report',
        description: '子任务完成后主动向插件正式报到交卷（action="done"）并获取当场机器核验结论；若返回缺口可直接原地补齐再提交。',
        properties: {
            action: { type: 'string', enum: ['done', 'progress', 'blocked', 'escalate'], description: '报到类型，完成后传 done' },
            nonce: { type: 'string', description: '任务书里的暗号（action=done 时必填）' },
            summary: { type: 'string', description: '一句话成品摘要' },
            checks: {
                type: 'array',
                items: {
                    type: 'object',
                    properties: {
                        id: { type: 'string' },
                        result: { type: 'string', enum: ['pass', 'fail', 'unverified'] },
                        evidence: { type: 'string' },
                    },
                },
                description: '逐条验收核对结果',
            },
            artifacts: {
                type: 'array',
                items: {
                    type: 'object',
                    properties: {
                        path: { type: 'string' },
                        bytes: { type: 'number' },
                    },
                },
                description: '真实产物列表',
            },
            commands: {
                type: 'array',
                items: {
                    type: 'object',
                    properties: {
                        cmd: { type: 'string' },
                        exit: { type: 'number' },
                        source: { type: 'string', enum: ['self', 'executed'] },
                    },
                },
                description: '执行过的验证命令',
            },
            facts: { type: 'object', description: '关键核验事实键值对' },
            note: { type: 'string', description: '进度、受阻说明；缺权限时用 action="escalate", note="need:web" 或 "need:shell" 申领' },
        },
        required: ['action'],
        run: (args, exec) => runReportHandler(service, args, exec),
    });
}
/** dsh_workplan_subtask：向后兼容的薄别名（在启用工具裁剪的宿主中对子代理隐藏） */
export function createSubtaskTool(service) {
    return defineTool({
        name: 'dsh_workplan_subtask',
        description: '兼容别名：同 dsh_workplan_report。',
        properties: {
            action: { type: 'string', enum: ['done', 'progress', 'blocked', 'escalate'], description: '上报类型' },
            nonce: { type: 'string', description: '暗号' },
            summary: { type: 'string', description: '摘要' },
            note: { type: 'string', description: '进度或受阻说明' },
        },
        required: ['action'],
        run: (args, exec) => runReportHandler(service, args, exec),
    });
}
export function createLearnTool(service) {
    return defineTool({
        name: 'dsh_workplan_learn',
        description: '查看历史缺口（最近的失败/暂停原因）。',
        concurrencySafe: true,
        properties: { limit: { type: 'number', description: '条数，默认 5' } },
        run: (args, exec) => {
            const gate = rootGate(exec);
            if (!gate.ok)
                return gate.value;
            const limit = numberArg(args, 'limit', 5) ?? 5;
            return { ok: true, lessons: service.learn(Math.max(1, Math.min(20, limit))) };
        },
    });
}
export function createWorkplanTools10(service) {
    return [
        createPlanTool(service),
        createRunTool(service),
        createStatusTool(service),
        createControlTool(service),
        createReportTool(service),
        createSubtaskTool(service),
        createLearnTool(service),
    ];
}
