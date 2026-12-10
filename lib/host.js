// 插件入口（9.1.0 重写）：只做接线（注册提示段、动态上下文、6 个工具、网页接口、自动触发）。
// 业务逻辑全部在 service 与各层模块里，入口文件保持薄。
import { WorkplanService } from './service.js';
import { createWorkplanControlTool, createWorkplanLearnTool, createWorkplanPlanTool, createWorkplanRunTool, createWorkplanStatusTool, createWorkplanSubtaskTool, } from './tools/workplan.js';
export const name = 'dsh-workplan';
export const inject = ['tools', 'systemPrompt', 'llm'];
export const PLUGIN_VERSION = '9.1.0';
export const PROMPT_ORDER = 40;
/**
 * 常驻提示段：≤216 字符。
 * 只在内容变化时才会被宿主重新落库，所以这段越短、越稳定，越省钱。
 */
export const PROMPT_SECTION = [
    'dsh-workplan 9.1.0：复杂任务会自动拆解并执行；简单任务插件不参与。',
    '看到【工作计划】时用 dsh_workplan_run 等结果，不要重复做子任务。',
    '计划要求"先确认"时先问用户；计划已确认或已在执行时不要再问。子任务必须交机器可核验的证据。',
].join('\n');
const ROOT_TOOLS = new Set(['dsh_workplan_plan', 'dsh_workplan_run', 'dsh_workplan_status', 'dsh_workplan_control', 'dsh_workplan_learn']);
const CHILD_TOOLS = new Set(['dsh_workplan_subtask']);
export function toolAdmittedFor(toolName, agent) {
    if (!agent?.session?.header)
        return CHILD_TOOLS.has(toolName);
    const header = agent.session.header;
    const root = !header.parentSession && header.origin !== 'subagent';
    return root ? ROOT_TOOLS.has(toolName) : CHILD_TOOLS.has(toolName);
}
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
    // 常驻提示段：interpolate 必须是 false——用户任务里出现 {{...}} 时不能把装配搞崩
    ctx.effect(() => ctx.systemPrompt.section({
        name: 'dsh-workplan',
        order: PROMPT_ORDER,
        text: PROMPT_SECTION,
        interpolate: false,
    }));
    // 动态上下文：没有计划时返回空字符串 → 不产生任何 token 开销
    ctx.effect(() => ctx.systemPrompt.context({
        name: 'dsh-workplan-state',
        order: PROMPT_ORDER + 1,
        text: (assembly) => service.notice(assembly.session?.id),
        interpolate: false,
    }));
    const tools = [
        createWorkplanPlanTool(service),
        createWorkplanRunTool(service),
        createWorkplanStatusTool(service),
        createWorkplanControlTool(service),
        createWorkplanSubtaskTool(service),
        createWorkplanLearnTool(service),
    ];
    for (const tool of tools) {
        ctx.effect(() => ctx.tools.register(tool));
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
    // 自动触发：只处理"真人消息"，四道闸门在 service.onPreStep 里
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
