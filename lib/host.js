// 插件入口：只做接线（注册提示段、动态上下文、6 个工具、1 条只读路由）。
// 业务逻辑全部在 service 与各层模块里，入口文件保持薄。
import { WorkplanService } from './service.js';
import { createWorkplanControlTool, createWorkplanLearnTool, createWorkplanPlanTool, createWorkplanRunTool, createWorkplanStatusTool, createWorkplanSubtaskTool, } from './tools/workplan.js';
export const name = 'dsh-workplan';
export const inject = ['tools', 'systemPrompt', 'llm', 'subagents'];
export const PLUGIN_VERSION = '9.0.0';
export const PROMPT_ORDER = 40;
/** 常驻提示段：≤400 字符，一个会话只发一次（DSH 只在变化时重发） */
export const PROMPT_SECTION = [
    'dsh-workplan 9.0.0：复杂任务会被自动拆解并自动开始执行；简单任务插件不参与。',
    '看到【工作计划】提示时，用 dsh_workplan_run(mode:"wait") 等待结果，不要重复做子任务的工作；status 看进度，control 暂停/取消/调预算。',
    '若计划提示"需要先向用户确认"，必须先用 ask_user_question 问清楚、拿到明确答复后再执行，不得擅自开跑。',
    '子任务必须交机器可核验的证据：文件真实存在、代码任务要有命令退出码；禁止编造，无法确认写 unverified。',
].join('\n');
const ROOT_TOOLS = new Set(['dsh_workplan_plan', 'dsh_workplan_run', 'dsh_workplan_status', 'dsh_workplan_control', 'dsh_workplan_learn']);
const CHILD_TOOLS = new Set(['dsh_workplan_subtask']);
export function toolAdmittedFor(toolName, agent) {
    if (!agent?.session?.header)
        return CHILD_TOOLS.has(toolName);
    const root = !agent.session.header.parentSession && agent.session.header.origin !== 'subagent';
    return root ? ROOT_TOOLS.has(toolName) : CHILD_TOOLS.has(toolName);
}
const toolWhen = (toolName) => (activation) => {
    const agent = activation?.agent;
    return toolAdmittedFor(toolName, agent);
};
function numberSetting(value, fallback, min) {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= min ? Math.floor(parsed) : fallback;
}
function jsonResponse(res, status, payload) {
    const body = JSON.stringify(payload);
    res.statusCode = status;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.setHeader('cache-control', 'no-store');
    res.setHeader('content-length', String(Buffer.byteLength(body)));
    res.end(body);
}
export function apply(ctx, config = {}) {
    const service = new WorkplanService(ctx, {
        ...config,
        maxConcurrency: numberSetting(config.maxConcurrency, 2, 1),
        maxRepairs: numberSetting(config.maxRepairs, 1, 0),
        ...(config.maxTokens !== undefined ? { maxTokens: numberSetting(config.maxTokens, 0, 2_000) } : {}),
        ...(config.subtaskTimeoutMs !== undefined ? { subtaskTimeoutMs: numberSetting(config.subtaskTimeoutMs, 600_000, 30_000) } : {}),
        ...(config.plannerTimeoutMs !== undefined ? { plannerTimeoutMs: numberSetting(config.plannerTimeoutMs, 45_000, 5_000) } : {}),
    });
    ctx.effect(() => ctx.systemPrompt.section({
        name: 'dsh-workplan',
        order: PROMPT_ORDER,
        text: PROMPT_SECTION,
        interpolate: false,
    }));
    // 动态上下文：没有计划时返回空字符串 → 不产生任何 token 开销
    if (typeof ctx.systemPrompt.context === 'function') {
        ctx.effect(() => ctx.systemPrompt.context?.({
            name: 'dsh-workplan-state',
            order: PROMPT_ORDER + 1,
            text: (assembly) => service.notice(assembly.session?.id),
        }) ?? (() => { }));
    }
    const tools = [
        createWorkplanPlanTool(service),
        createWorkplanRunTool(service),
        createWorkplanStatusTool(service),
        createWorkplanControlTool(service),
        createWorkplanSubtaskTool(service),
        createWorkplanLearnTool(service),
    ];
    for (const tool of tools) {
        const eager = tool.name === 'dsh_workplan_plan' || tool.name === 'dsh_workplan_run';
        ctx.effect(() => ctx.tools.register({ ...tool, ...(eager ? {} : { deferLoading: true }) }, { when: toolWhen(tool.name) }));
    }
    ctx.inject(['webServer'], (scope) => {
        if (!scope.webServer)
            return;
        scope.effect(() => scope.webServer?.register({
            kind: 'exact',
            path: '/dsh-workplan/v9/plans',
            auth: 'required',
            handler: (req, res) => {
                const method = (req.method ?? 'GET').toUpperCase();
                if (method !== 'GET') {
                    res.statusCode = 405;
                    res.setHeader('allow', 'GET');
                    res.end();
                    return;
                }
                const url = new URL(req.url ?? '/', 'http://localhost');
                const planId = url.searchParams.get('planId');
                if (planId) {
                    const detail = service.planDetail(planId);
                    if (!detail)
                        return jsonResponse(res, 404, { ok: false, error: 'plan not found' });
                    return jsonResponse(res, 200, { ok: true, plan: detail });
                }
                return jsonResponse(res, 200, { ok: true, ...service.payload() });
            },
        }));
        // 看板的控制按钮：只允许"不需要模型参与"的三个动作（暂停/取消/调预算）
        scope.effect(() => scope.webServer?.register({
            kind: 'exact',
            path: '/dsh-workplan/v9/control',
            auth: 'required',
            handler: async (req, res) => {
                const method = (req.method ?? 'GET').toUpperCase();
                if (method !== 'POST') {
                    res.statusCode = 405;
                    res.setHeader('allow', 'POST');
                    res.end();
                    return;
                }
                const url = new URL(req.url ?? '/', 'http://localhost');
                const planId = url.searchParams.get('planId') ?? '';
                const action = url.searchParams.get('action') ?? '';
                if (!planId || !['hold', 'cancel', 'budget'].includes(action)) {
                    return jsonResponse(res, 400, { ok: false, error: '需要 planId 与 action（hold/cancel/budget）' });
                }
                const plan = service.planDetail(planId);
                if (!plan)
                    return jsonResponse(res, 404, { ok: false, error: 'plan not found' });
                const rawValue = url.searchParams.get('value');
                const result = await service.control({
                    sessionId: plan.sessionId ?? 'web',
                    planId,
                    action: action,
                    ...(rawValue !== null ? { value: Number(rawValue) } : {}),
                });
                if (!result.ok)
                    return jsonResponse(res, 400, { ok: false, error: result.error.publicMessage });
                return jsonResponse(res, 200, { ok: true, ...result.value });
            },
        }));
    });
    // 自动触发：收到「可能复杂」的用户消息时自己判定并建计划（简单任务零成本跳过）
    ctx.effect(() => ctx.on('agent/pre-step', (payload, next) => service.onPreStep(payload, next)));
    ctx.effect(() => () => service.dispose());
    return service;
}
export const meta = {
    name,
    version: PLUGIN_VERSION,
    promptOrder: PROMPT_ORDER,
    routes: ['/dsh-workplan/v9/plans', '/dsh-workplan/v9/control'],
};
