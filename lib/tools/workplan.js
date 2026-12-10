// 六个对外工具：plan / run / status / control / subtask / learn。
// 设计目标：每个工具的说明都能在一句话内读完；参数规则写在参数上，不重复。
import { defineTool, failResult, identityOf, parentSessionOf, isRootSession } from './define.js';
export function createWorkplanPlanTool(service) {
    return defineTool({
        name: 'dsh_workplan_plan',
        description: '判断任务难易并在需要时建计划：简单任务返回 decision=skip 且不做任何事；复杂任务拆成可独立验收的子任务。',
        properties: {
            task: { type: 'string', description: '用户任务原文（只读锚点，不要改写或摘要）' },
            mode: {
                type: 'string',
                enum: ['auto', 'force'],
                description: 'auto：自动判断难易（默认）；force：跳过判断直接建计划',
            },
        },
        required: ['task'],
        run: async (args, exec) => {
            const { sessionId, agent } = identityOf(exec);
            if (!sessionId || !isRootSession(agent))
                return { ok: false, error: { code: 'NOT_AUTHORIZED', message: '只有主代理可以建计划' } };
            const mode = args.mode === 'force' ? 'force' : 'auto';
            const result = await service.planTask({ sessionId, agent, task: String(args.task ?? ''), mode });
            if (!result.ok)
                return failResult(result.error);
            const value = result.value;
            return {
                ok: true,
                decision: value.decision,
                note: value.note,
                planId: value.plan?.planId ?? null,
                strategy: value.strategy,
                triage: { kind: value.triage.kind, confidence: value.triage.confidence, reason: value.triage.reason },
                subtasks: value.plan
                    ? value.plan.subtasks.map((item) => ({ id: item.id, title: item.title, deliverable: item.deliverable, dependsOn: item.dependsOn }))
                    : [],
            };
        },
    });
}
export function createWorkplanRunTool(service) {
    return defineTool({
        name: 'dsh_workplan_run',
        description: '执行计划并等待结果（默认 wait）；每步都会做机器核验与独立评审，不合格自动返修一次。',
        properties: {
            planId: { type: 'string', description: '计划 id；省略则用当前会话最新的计划' },
            mode: {
                type: 'string',
                enum: ['wait', 'async'],
                description: 'wait：等全部结束再返回（默认）；async：后台执行，立即返回',
            },
        },
        run: async (args, exec) => {
            const { sessionId, agent } = identityOf(exec);
            if (!sessionId || !isRootSession(agent))
                return { ok: false, error: { code: 'NOT_AUTHORIZED', message: '只有主代理可以执行计划' } };
            const result = await service.runPlanFor({
                sessionId,
                agent,
                ...(typeof args.planId === 'string' && args.planId ? { planId: args.planId } : {}),
                mode: args.mode === 'async' ? 'async' : 'wait',
            });
            if (!result.ok)
                return failResult(result.error);
            return { ok: true, ...result.value };
        },
    });
}
export function createWorkplanStatusTool(service) {
    return defineTool({
        name: 'dsh_workplan_status',
        description: '只读查看计划进度、每个子任务状态、用量与下一步该做什么。',
        properties: { planId: { type: 'string', description: '计划 id；省略则用当前会话最新的计划' } },
        run: (args, exec) => {
            const { sessionId } = identityOf(exec);
            if (!sessionId)
                return { ok: false, error: { code: 'NOT_AUTHORIZED', message: '拿不到会话身份' } };
            const result = service.status(sessionId, typeof args.planId === 'string' && args.planId ? args.planId : undefined);
            if (!result.ok)
                return failResult(result.error);
            return { ok: true, ...result.value };
        },
    });
}
export function createWorkplanControlTool(service) {
    return defineTool({
        name: 'dsh_workplan_control',
        description: '控制计划：hold 暂停、resume 继续、cancel 取消、budget 调预算、replan 重新拆解。',
        properties: {
            planId: { type: 'string', description: '计划 id；省略则用当前会话最新的计划' },
            action: { type: 'string', enum: ['hold', 'resume', 'cancel', 'budget', 'replan'], description: '要执行的控制动作' },
            value: { type: 'number', description: '仅 budget 用：新的 token 预算（≥2000）' },
        },
        required: ['action'],
        run: async (args, exec) => {
            const { sessionId, agent } = identityOf(exec);
            if (!sessionId || !isRootSession(agent))
                return { ok: false, error: { code: 'NOT_AUTHORIZED', message: '只有主代理可以控制计划' } };
            const action = String(args.action ?? '');
            if (!['hold', 'resume', 'cancel', 'budget', 'replan'].includes(action)) {
                return { ok: false, error: { code: 'CONFIG_INVALID', message: '未知的 action' } };
            }
            const result = await service.control({
                sessionId,
                agent,
                action: action,
                ...(typeof args.planId === 'string' && args.planId ? { planId: args.planId } : {}),
                ...(typeof args.value === 'number' ? { value: args.value } : {}),
            });
            if (!result.ok)
                return failResult(result.error);
            return { ok: true, ...result.value };
        },
    });
}
export function createWorkplanSubtaskTool(service) {
    return defineTool({
        name: 'dsh_workplan_subtask',
        description: '子任务专用：上报进度或受阻（escalate 后停止推进，等待主代理答复）。',
        properties: {
            action: { type: 'string', enum: ['progress', 'escalate'], description: 'progress 记录进度；escalate 上报卡住的问题' },
            note: { type: 'string', description: '一句话进度或结论' },
            question: { type: 'string', description: '仅 escalate：需要主代理回答的那一个具体问题' },
            options: { type: 'array', items: { type: 'string' }, description: '仅 escalate：可选项（最多 3 个）' },
        },
        required: ['action'],
        run: (args, exec) => {
            const { agent } = identityOf(exec);
            const parent = parentSessionOf(agent);
            if (!parent)
                return { ok: false, error: { code: 'NOT_AUTHORIZED', message: '只有子任务可以调用这个工具' } };
            const action = String(args.action ?? '');
            if (action === 'progress') {
                service.noteForSession(parent, `子任务进度：${String(args.note ?? '').slice(0, 200)}`);
                return { ok: true, action, note: '已记录进度；继续完成并在结尾附证据块' };
            }
            const question = String(args.question ?? '').trim();
            if (!question)
                return { ok: false, error: { code: 'CONFIG_INVALID', message: 'escalate 必须写清 question' } };
            const options = Array.isArray(args.options) ? args.options.map((item) => String(item)).slice(0, 3) : [];
            service.noteForSession(parent, `子任务受阻：${question.slice(0, 200)}${options.length ? `（可选项：${options.join(' / ')}）` : ''}`);
            return { ok: true, action, note: '已上报；请停止推进，等待主代理答复后再继续' };
        },
    });
}
export function createWorkplanLearnTool(service) {
    return defineTool({
        name: 'dsh_workplan_learn',
        description: '查看历史计划里真实出现过的缺口与失败原因，用来避免重复踩坑。',
        properties: { limit: { type: 'number', description: '最多几条（默认 8，上限 20）' } },
        run: (args) => {
            const limit = Math.max(1, Math.min(20, Math.floor(Number(args.limit) || 8)));
            const lessons = service.lessons(limit);
            return { ok: true, count: lessons.length, lessons, note: lessons.length === 0 ? '还没有历史缺口记录' : '以上是历史真实缺口' };
        },
    });
}
