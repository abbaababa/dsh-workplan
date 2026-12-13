import { WorkplanService10 } from './service.js';
import { createWorkplanTools10 } from './tools.js';
export const name = 'dsh-workplan';
export const inject = ['tools', 'systemPrompt', 'llm'];
export const PLUGIN_VERSION = '11.5.0';
export const PROMPT_ORDER = 40;
/** 常驻提示段（≤216 字符、稳定前缀利于 KV Cache） */
export const PROMPT_SECTION = [
    'dsh-workplan 11.5.0：复杂任务自动拆「包→车道→归并」，按难度选档＋防重复装配＋热续跑收尾＋从零隔离；简单任务不参与。',
    '看到【工作计划】时只调一次 dsh_workplan_run 等待全部完成并直接交付；勿重复做子任务。',
    '待确认调 run；卡住用 control decide/resume。',
].join('\n');
const ROOT_TOOLS = new Set([
    'dsh_workplan_plan',
    'dsh_workplan_run',
    'dsh_workplan_status',
    'dsh_workplan_control',
    'dsh_workplan_learn',
]);
const CHILD_TOOLS = new Set(['dsh_workplan_report', 'dsh_workplan_subtask']);
export function toolAdmittedFor(toolName, agent) {
    if (!agent || typeof agent !== 'object')
        return CHILD_TOOLS.has(toolName);
    const session = agent
        .session;
    const header = session?.header;
    if (!header)
        return CHILD_TOOLS.has(toolName);
    const root = !header.parentSession && header.origin !== 'subagent';
    return root ? ROOT_TOOLS.has(toolName) : CHILD_TOOLS.has(toolName);
}
function sendJson(res, status, payload) {
    const body = JSON.stringify(payload);
    res.statusCode = status;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.setHeader('cache-control', 'no-store');
    res.setHeader('content-length', String(Buffer.byteLength(body)));
    res.end(body);
}
function methodNotAllowed(res, allow) {
    res.statusCode = 405;
    res.setHeader('allow', allow);
    res.end();
}
function urlOf(req) {
    try {
        return new URL(req.url ?? '/', 'http://localhost');
    }
    catch {
        return new URL('/', 'http://localhost');
    }
}
function methodOf(req) {
    return (req.method ?? 'GET').toUpperCase();
}
function plansHandler(service) {
    return (req, res) => {
        if (methodOf(req) !== 'GET')
            return methodNotAllowed(res, 'GET');
        const planId = urlOf(req).searchParams.get('planId');
        if (planId) {
            const detail = service.detail(planId);
            if (!detail)
                return sendJson(res, 404, { ok: false, error: 'plan not found' });
            return sendJson(res, 200, { ok: true, plan: detail, version: PLUGIN_VERSION });
        }
        return sendJson(res, 200, {
            ok: true,
            version: PLUGIN_VERSION,
            updatedAt: Date.now(),
            plans: service.listWithLiveness(),
        });
    };
}
function artifactHandler(service) {
    return (req, res) => {
        if (methodOf(req) !== 'GET')
            return methodNotAllowed(res, 'GET');
        const url = urlOf(req);
        const planId = url.searchParams.get('planId') ?? '';
        const path = url.searchParams.get('path') ?? '';
        if (!planId || !path) {
            return sendJson(res, 400, { ok: false, error: '需要 planId 与 path' });
        }
        const result = service.readArtifact(planId, path);
        if (!result.ok)
            return sendJson(res, 404, { ok: false, error: result.error });
        return sendJson(res, 200, result);
    };
}
function controlHandler(service, ctx) {
    return async (req, res) => {
        if (methodOf(req) !== 'POST')
            return methodNotAllowed(res, 'POST');
        const url = urlOf(req);
        const planId = url.searchParams.get('planId') ?? '';
        const action = url.searchParams.get('action') ?? '';
        if (action === 'cleanup_stale') {
            try {
                return sendJson(res, 200, service.cleanupStalePlans());
            }
            catch (error) {
                return sendJson(res, 400, {
                    ok: false,
                    error: error instanceof Error ? error.message : String(error),
                });
            }
        }
        if (!planId || !['run', 'resume', 'hold', 'cancel', 'budget', 'replan', 'archive'].includes(action)) {
            return sendJson(res, 400, {
                ok: false,
                error: '需要 planId 与 action（run/resume/hold/cancel/budget/replan/archive/cleanup_stale）',
            });
        }
        const plan = service.store.load(planId);
        if (!plan)
            return sendJson(res, 404, { ok: false, error: 'plan not found' });
        const rawValue = url.searchParams.get('value');
        const value = rawValue !== null && Number.isFinite(Number(rawValue)) ? Number(rawValue) : undefined;
        const autoResumeParam = url.searchParams.get('autoResume');
        const autoResume = autoResumeParam === '1' || autoResumeParam === 'true';
        const sessionId = plan.sessionId || 'web';
        const live = ctx.get('agents')?.get(sessionId);
        if ((action === 'run' || action === 'resume' || action === 'replan') && !live) {
            return sendJson(res, 409, {
                ok: false,
                error: '这个计划所在的会话已离线；可直接点「归档收走」清理，或回原对话窗口继续。',
            });
        }
        try {
            const result = await service.control({
                sessionId,
                planId,
                agent: live ?? { id: 'web', session: { id: sessionId, header: {} } },
                action: action,
                ...(value !== undefined ? { value } : {}),
                ...(autoResume ? { autoResume } : {}),
            });
            if (result.ok === false) {
                return sendJson(res, 400, { ok: false, ...result, error: result.note });
            }
            return sendJson(res, 200, result);
        }
        catch (error) {
            return sendJson(res, 400, {
                ok: false,
                error: error instanceof Error ? error.message : String(error),
            });
        }
    };
}
function registerRoute(scope, path, handler) {
    scope.effect(() => scope.webServer?.register({
        kind: 'exact',
        path,
        auth: 'required',
        handler,
    }));
}
function installPrompt(ctx, service) {
    ctx.effect(() => ctx.systemPrompt.section({
        name: 'dsh-workplan',
        order: PROMPT_ORDER,
        text: PROMPT_SECTION,
        interpolate: false,
    }));
    ctx.effect(() => ctx.systemPrompt.context({
        name: 'dsh-workplan-state',
        order: PROMPT_ORDER + 1,
        text: (assembly) => service.notice(assembly.session?.id ?? ''),
        interpolate: false,
    }));
}
function installTools(ctx, service) {
    for (const tool of createWorkplanTools10(service)) {
        ctx.effect(() => ctx.tools.register(tool));
    }
}
function installRoutes(ctx, service) {
    ctx.inject(['webServer'], (scope) => {
        if (!scope.webServer)
            return;
        registerRoute(scope, '/dsh-workplan/v11/plans', plansHandler(service));
        registerRoute(scope, '/dsh-workplan/v11/control', controlHandler(service, ctx));
        registerRoute(scope, '/dsh-workplan/v11/artifact', artifactHandler(service));
    });
}
function installHooks(ctx, service) {
    ctx.effect(() => ctx.on('agent/created', (payload) => {
        service.onAgentCreated(payload);
    }));
    ctx.effect(() => ctx.on('agent/pre-step', (payload, next) => service.onPreStep(payload, next)));
    ctx.effect(() => ctx.on('subagent/start', (info) => {
        service.onSubagentStart(info);
    }));
    ctx.effect(() => ctx.on('subagent/end', (info) => {
        service.onSubagentEnd(info);
    }));
    try {
        ctx.effect(() => ctx.on('tools/result', (exec, result) => {
            service.onToolResult(exec, result);
        }));
    }
    catch {
        // 兼容旧宿主无 tools/result 事件
    }
    try {
        ctx.effect(() => ctx.on('agent/turn-stopping', (payload) => {
            service.onTurnStopping(payload);
        }));
    }
    catch {
        // 兼容旧宿主无 agent/turn-stopping 事件
    }
    try {
        ctx.effect(() => ctx.on('agent/disposed', (payload) => {
            service.onAgentDisposed(payload);
        }));
    }
    catch {
        // 兼容旧宿主无 agent/disposed 事件
    }
    if (typeof ctx.tools?.guard === 'function') {
        try {
            ctx.effect(() => ctx.tools.guard((exec) => service.guardChildToolCall(exec)));
        }
        catch {
            // 兼容旧宿主无 tools.guard 单调执行守卫
        }
    }
    ctx.effect(() => () => service.dispose());
}
export function apply(ctx, config = {}) {
    const service = new WorkplanService10(ctx, config, config.storeDir);
    installPrompt(ctx, service);
    installTools(ctx, service);
    installRoutes(ctx, service);
    installHooks(ctx, service);
    return service;
}
export const meta = {
    name,
    version: PLUGIN_VERSION,
    promptOrder: PROMPT_ORDER,
    routes: [
        '/dsh-workplan/v11/plans',
        '/dsh-workplan/v11/control',
        '/dsh-workplan/v11/artifact',
    ],
};
