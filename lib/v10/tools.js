// 10.1.0 六个对外工具：plan / run / status / control / subtask / learn。
//
// 三条硬规则：
//   1) 描述一句话读完；参数说明写进 schema；返回值只给“下一步要用的字段”，
//      长文本一律裁剪（摘要 400 字、降级说明 200 字），避免把整份计划灌回上下文；
//   2) 身份门禁在 execute 内做：主代理 5 个工具，子任务会话只有 subtask 1 个；
//      门禁失败返回 NOT_AUTHORIZED，而不是“悄悄成功”；
//   3) 任何异常都折叠成 {ok:false,error:{code,message}}，绝不把异常抛给宿主。
//
// 工具名、参数名、枚举值、输出字段都是对外契约，只增不改：看板、提示词与回归
// 测试都按这些名字取值，改名等于让用户已有的计划打不开。
import { isRecord } from './types.js';
/* ───────────────────────── 一、输出与错误 ───────────────────────── */
function textBlock(text) {
    return { type: 'text', text };
}
/** 把返回值渲染成宿主认识的内容块；序列化失败也不抛，给一句可读错误 */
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
/** 参数错误：带明确中文原因，由 defineTool 统一折成 BAD_ARGS */
class BadArgs extends Error {
}
/* ───────────────────────── 二、参数读取 ───────────────────────── */
/**
 * 读字符串参数：trim 后返回；必填时不允许空串；超长直接拒绝（不静默截断，
 * 避免用户以为“传了全文”而实际只跑了开头）。
 */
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
/** 读枚举参数：只认白名单，非法值报错，缺省用 fallback */
function enumArg(args, key, allowed, fallback) {
    const value = args[key];
    if (value === undefined || value === null)
        return fallback;
    if (typeof value !== 'string' || !allowed.includes(value)) {
        throw new BadArgs(`参数 ${key} 只能是 ${allowed.join('/')}`);
    }
    return value;
}
/** 读数字参数：必须是有限数字；向下取整，避免小数 token 造成账目抖动 */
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
/* ───────────────────────── 三、身份门禁 ───────────────────────── */
/**
 * 主代理门禁：必须有会话身份，且不是子任务（无 parentSession、origin≠subagent）。
 * 子任务误调主工具时给出“请用 dsh_workplan_subtask”的明确指引。
 */
function rootGate(exec) {
    const agent = exec.agent;
    const sessionId = agent?.session?.id;
    const header = agent?.session?.header;
    if (!agent || !sessionId)
        return { ok: false, value: fail('NOT_AUTHORIZED', '没有会话身份') };
    if (header?.parentSession || header?.origin === 'subagent') {
        return {
            ok: false,
            value: fail('NOT_AUTHORIZED', '这个工具只能由主代理调用；子任务请用 dsh_workplan_subtask'),
        };
    }
    return { ok: true, agent, sessionId };
}
/** 子任务门禁：只有带 parentSession 的会话才允许上报 */
function childGate(exec) {
    const agent = exec.agent;
    const parentSessionId = agent?.session?.header?.parentSession;
    if (!agent || !parentSessionId) {
        return { ok: false, value: fail('NOT_AUTHORIZED', '这个工具只有子任务会话能调用') };
    }
    return { ok: true, agent, parentSessionId };
}
/**
 * 统一包装：schema 固定为 object，输出统一渲染成 JSON 文本，
 * 执行期异常全部折成 ok:false —— 工具层是“永不抛”的边界。
 */
function defineTool(spec) {
    return {
        name: spec.name,
        description: spec.description,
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
/* ───────────────────────── 五、plan ───────────────────────── */
/**
 * dsh_workplan_plan：判难易 → 拆两级计划（包 → 车道 → 归并）。
 * 有关键澄清问题时，工具执行期直接弹 DSH 原生问答卡，答案回来立刻开跑，
 * 不把“等待用户回答”丢回给主 Agent 再点一次。
 */
export function createPlanTool(service) {
    return defineTool({
        name: 'dsh_workplan_plan',
        description: '判断难易并为复杂任务建两级计划（包 → 车道 → 归并）。',
        properties: {
            task: { type: 'string', description: '任务原文' },
            mode: { type: 'string', enum: ['auto', 'force'], description: '默认 auto' },
            qualityMode: { type: 'string', enum: ['quality', 'balanced', 'economy'], description: '质量目标' },
            economyMode: { type: 'boolean', description: '省钱（fanout 更保守）' },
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
            // 只回传“下一步要用”的包信息：完整节点/报告留给看板与 status 工具
            const packages = plan.nodes
                .filter((node) => node.kind === 'package')
                .map((node) => ({
                id: node.id,
                title: node.title,
                deliverable: node.deliverable,
                axis: node.axis,
                expandPolicy: node.expandPolicy,
                dependsOn: node.dependsOn,
                acceptance: node.acceptance.map((item) => `${item.id} ${item.text}`),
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
                pendingQuestions: plan.pendingQuestions,
                ...(plan.degradation ? { degradation: plan.degradation } : {}),
            };
        },
    });
}
/* ───────────────────────── 六、run ───────────────────────── */
/**
 * dsh_workplan_run：执行计划（核验 + 返修一次），可等待或后台起跑。
 * 计划还在 awaiting-confirm 时先走问答卡，答完自动开跑；这一分支必须在
 * runPlanFor 之前，否则会把“待确认”当成“没就绪”直接报错。
 */
export function createRunTool(service) {
    return defineTool({
        name: 'dsh_workplan_run',
        description: '执行计划，核验+返修一次；可等待或后台起跑。',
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
            const pending = service.store.load(current);
            if (pending?.state === 'awaiting-confirm') {
                const asked = await service.askClarifications({
                    sessionId: gate.sessionId,
                    planId: current,
                    agent: gate.agent,
                    autoRun: true,
                });
                return {
                    ok: asked.ok,
                    planId: current,
                    state: service.store.load(current)?.state ?? pending.state,
                    answers: asked.answers,
                    started: asked.started,
                    note: asked.ok
                        ? asked.started
                            ? '已收到答案，计划已自动开始执行'
                            : '已收到答案，计划就绪'
                        : asked.error,
                };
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
                    note: '后台执行；用 dsh_workplan_status 查看进度',
                };
            }
            const run = await service.runPlanFor({
                sessionId: gate.sessionId,
                planId: current,
                agent: gate.agent,
                mode: 'wait',
            });
            return {
                ok: true,
                planId: run.planId,
                state: run.state,
                done: run.done,
                total: run.total,
                summary: run.summary.slice(0, 400),
                ...(run.blocked.length > 0 ? { blocked: run.blocked } : {}),
                ...(run.waiting.length > 0 ? { waiting: run.waiting } : {}),
            };
        },
    });
}
/* ───────────────────────── 七、status ───────────────────────── */
/** dsh_workplan_status：只读。返回进度、下一步、待答问题与最近决策（各裁剪） */
export function createStatusTool(service) {
    return defineTool({
        name: 'dsh_workplan_status',
        description: '只读查看进度与下一步。',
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
/* ───────────────────────── 八、control ───────────────────────── */
/**
 * dsh_workplan_control：暂停/继续/取消/改预算/重拆/请求决策。
 * decide 只问“卡住的节点”，答案写进节点后从该节点继续，不重建整张计划；
 * 其余动作交给 service.control（它自己带状态门禁，不会静默改状态）。
 */
export function createControlTool(service) {
    return defineTool({
        name: 'dsh_workplan_control',
        description: '暂停/继续/取消/改预算/重拆。节点失败先用 resume 重试；只有计划结构本身错了才用 replan，replan 会复用已完成节点。',
        properties: {
            planId: { type: 'string', description: '计划 id；缺省用当前会话的活计划' },
            action: {
                type: 'string',
                enum: ['run', 'hold', 'resume', 'cancel', 'budget', 'replan', 'decide'],
                description: '动作',
            },
            value: { type: 'number', description: '预算 token（仅 budget 用）' },
            question: { type: 'string', description: '计划卡住后需要用户决策的问题（仅 decide 用）' },
            options: { type: 'array', items: { type: 'string' }, description: '决策选项（仅 decide 用，可空）' },
        },
        required: ['action'],
        run: async (args, exec) => {
            const gate = rootGate(exec);
            if (!gate.ok)
                return gate.value;
            const action = enumArg(args, 'action', ['run', 'hold', 'resume', 'cancel', 'budget', 'replan', 'decide'], 'hold');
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
            const result = await service.control({
                sessionId: gate.sessionId,
                planId,
                agent: gate.agent,
                action,
                ...(value !== undefined ? { value } : {}),
            });
            return { ok: true, ...result };
        },
    });
}
/* ───────────────────────── 九、subtask ───────────────────────── */
/** dsh_workplan_subtask：子任务上报进度/受阻，写进父计划备注；不可建计划 */
export function createSubtaskTool(service) {
    return defineTool({
        name: 'dsh_workplan_subtask',
        description: '子任务上报进度/受阻。',
        properties: {
            action: { type: 'string', enum: ['progress', 'escalate'], description: '上报类型' },
            note: { type: 'string', description: '进度或受阻说明' },
            question: { type: 'string', description: '需要主代理回答的问题（可空）' },
            options: { type: 'array', items: { type: 'string' }, description: '可选答复（可空）' },
        },
        required: ['action'],
        run: (args, exec) => {
            const gate = childGate(exec);
            if (!gate.ok)
                return gate.value;
            const action = enumArg(args, 'action', ['progress', 'escalate'], 'progress');
            const note = stringArg(args, 'note') ?? '';
            const result = service.subtask({ parentSessionId: gate.parentSessionId, action, note });
            return { ok: result.ok, note: result.note };
        },
    });
}
/* ───────────────────────── 十、learn ───────────────────────── */
/** dsh_workplan_learn：读历史复盘。条数夹在 1..20，避免一次读回太多行 */
export function createLearnTool(service) {
    return defineTool({
        name: 'dsh_workplan_learn',
        description: '查看历史缺口（最近的失败/暂停原因）。',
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
/* ───────────────────────── 十一、注册表 ───────────────────────── */
/** 6 个工具按固定顺序返回；宿主按注册顺序展示，顺序也是契约的一部分 */
export function createWorkplanTools10(service) {
    return [
        createPlanTool(service),
        createRunTool(service),
        createStatusTool(service),
        createControlTool(service),
        createSubtaskTool(service),
        createLearnTool(service),
    ];
}
