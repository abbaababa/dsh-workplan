// 六个对外工具（9.1.0 第三次全量重写）：plan / run / status / control / subtask / learn。
//
// 三条原则：
//   1. 说明一句话读完：参数规则写进参数描述，总 schema 有硬上限（省 token）；
//   2. 返回值只给"下一步要用的字段"：不把整份计划塞回上下文，详情看板里看；
//   3. 身份门禁在 execute 内部：主代理 5 个、子任务会话只有 subtask，越权一律 NOT_AUTHORIZED。
//
// 第三次重写新增：plan 可选 effortMode / economyMode（透传 service），
// 子任务返回值在字段存在时带上 effortTier / effortReason，其它字段与裁剪口径不变。
import { failure } from '../core/errors.js';
import { defineTool, failResult, identityOf } from './define.js';
/** 主代理门禁：建计划/执行/查看/控制/复盘只有真人会话能调 */
function rootGate(exec, action) {
    const identity = identityOf(exec);
    if (!identity.isRoot || !identity.sessionId || !identity.agent) {
        return {
            ok: false,
            value: failResult(failure('NOT_AUTHORIZED', `${action}只能由主代理调用；子任务会话请用 dsh_workplan_subtask`)),
        };
    }
    return { ok: true, sessionId: identity.sessionId, agent: identity.agent };
}
/** 子任务门禁：只有带父会话的子任务能上报 */
function childGate(exec) {
    const identity = identityOf(exec);
    if (!identity.parentSessionId) {
        return {
            ok: false,
            value: failResult(failure('NOT_AUTHORIZED', '这个工具只有子任务会话能调用；主代理请用 dsh_workplan_plan/run/status/control')),
        };
    }
    return { ok: true, parentSessionId: identity.parentSessionId };
}
function textArg(args, key) {
    const value = args[key];
    return typeof value === 'string' && value !== '' ? value : undefined;
}
function numberArg(args, key, fallback) {
    const value = args[key];
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}
function brief(text, max) {
    const clean = text.trim();
    return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}
/** 只认三档；其它值（旧档脏数据）当作没给，不把垃圾带进上下文 */
function effortTierOf(value) {
    if (value === 'light' || value === 'heavy' || value === 'critical')
        return value;
    return null;
}
/** plan：判断难易 + 拆解；简单任务返回 skip，复杂任务给出可派活的子任务清单 */
export function createWorkplanPlanTool(service) {
    return defineTool({
        name: 'dsh_workplan_plan',
        // 说明压缩过：6 个工具的 schema 有硬上限（1920 字符），措辞取最短可理解版本
        description: '判断难易并建计划；简单 skip，复杂拆解。',
        properties: {
            task: { type: 'string', description: '任务原文' },
            mode: { type: 'string', enum: ['auto', 'force'], description: 'auto 默认 / force 直接建' },
            effortMode: {
                type: 'string',
                enum: ['adaptive', 'uniform'],
                description: 'adaptive 默认/uniform 全高',
            },
            economyMode: { type: 'boolean', description: '省钱' },
        },
        required: ['task'],
        run: async (args, exec) => {
            const gate = rootGate(exec, '建计划');
            if (!gate.ok)
                return gate.value;
            const mode = args.mode === 'force' ? 'force' : 'auto';
            // 可选参数：没给就不传，由 service 取默认（adaptive / 不省钱）
            const effortMode = args.effortMode === 'uniform' ? 'uniform' : args.effortMode === 'adaptive' ? 'adaptive' : null;
            const economyMode = typeof args.economyMode === 'boolean' ? args.economyMode : null;
            const result = await service.planTask({
                sessionId: gate.sessionId,
                agent: gate.agent,
                task: textArg(args, 'task') ?? '',
                mode,
                ...(effortMode !== null ? { effortMode } : {}),
                ...(economyMode !== null ? { economyMode } : {}),
            });
            if (!result.ok)
                return failResult(result.error);
            const decision = result.value;
            const triage = {
                kind: decision.triage.kind,
                confidence: decision.triage.confidence,
                reason: brief(decision.triage.reason, 120),
            };
            const plan = decision.plan;
            if (!plan) {
                return { ok: true, decision: decision.decision, triage, note: decision.note };
            }
            return {
                ok: true,
                decision: decision.decision,
                planId: plan.planId,
                state: plan.state,
                strategy: decision.strategy,
                note: decision.note,
                triage,
                subtasks: plan.subtasks.map((item) => {
                    const tier = effortTierOf(item.effortTier);
                    const reason = typeof item.effortReason === 'string' ? item.effortReason.trim() : '';
                    return {
                        id: item.id,
                        title: item.title,
                        deliverable: item.deliverable,
                        dependsOn: item.dependsOn,
                        // 旧档/测试构造没有档位字段：不凭空造字段
                        ...(tier ? { effortTier: tier } : {}),
                        // 理由只解释档位：档位不合法时理由没有意义，一并丢弃
                        ...(tier && reason ? { effortReason: brief(reason, 120) } : {}),
                    };
                }),
                ...(plan.pendingQuestions.length > 0 ? { pendingQuestions: plan.pendingQuestions.slice(0, 3) } : {}),
            };
        },
    });
}
/** run：执行计划；wait 等结束（默认），async 后台起跑 */
export function createWorkplanRunTool(service) {
    return defineTool({
        name: 'dsh_workplan_run',
        description: '执行计划；核验+评审，不合格返修一次。',
        properties: {
            planId: { type: 'string', description: '计划 id' },
            mode: { type: 'string', enum: ['wait', 'async'], description: 'wait 默认 / async 后台' },
        },
        run: async (args, exec) => {
            const gate = rootGate(exec, '执行计划');
            if (!gate.ok)
                return gate.value;
            const planId = textArg(args, 'planId');
            const mode = args.mode === 'async' ? 'async' : 'wait';
            const result = await service.runPlanFor({
                sessionId: gate.sessionId,
                agent: gate.agent,
                ...(planId ? { planId } : {}),
                mode,
                // 同步等待时把本次调用的取消信号贯穿进执行（用户中断即刻止损）；
                // async 是后台任务，靠 control hold/cancel 收口，不跟着单次调用信号陪葬
                ...(mode === 'wait' && exec.signal ? { signal: exec.signal } : {}),
            });
            if (!result.ok)
                return failResult(result.error);
            const run = result.value;
            return {
                ok: true,
                ...(planId ? { planId } : {}),
                state: run.state,
                done: run.done,
                total: run.total,
                summary: brief(run.summary, 400),
                ...(run.blocked.length > 0 ? { blocked: run.blocked } : {}),
            };
        },
    });
}
/** status：只读快照；下一步就是 next 里的子任务 */
export function createWorkplanStatusTool(service) {
    return defineTool({
        name: 'dsh_workplan_status',
        description: '只读查看进度与下一步。',
        properties: { planId: { type: 'string', description: '计划 id' } },
        run: (args, exec) => {
            const gate = rootGate(exec, '查看进度');
            if (!gate.ok)
                return gate.value;
            const planId = textArg(args, 'planId');
            const result = service.status(gate.sessionId, planId);
            if (!result.ok)
                return failResult(result.error);
            const view = result.value;
            return {
                ok: true,
                planId: view.planId,
                state: view.state,
                progress: {
                    done: view.progress.done,
                    total: view.progress.total,
                    percent: view.progress.percent,
                    ready: view.progress.ready,
                    blocked: view.progress.blocked,
                    skipped: view.progress.skipped,
                },
                next: view.next.slice(0, 10),
                summary: brief(view.summary, 400),
                ...(view.pendingQuestions.length > 0 ? { pendingQuestions: view.pendingQuestions.slice(0, 3) } : {}),
                ...(view.degradation ? { degradation: brief(view.degradation, 200) } : {}),
            };
        },
    });
}
/** control：暂停/继续/取消/预算/重拆 */
export function createWorkplanControlTool(service) {
    const actions = ['hold', 'resume', 'cancel', 'budget', 'replan'];
    return defineTool({
        name: 'dsh_workplan_control',
        description: '暂停/继续/取消/改预算/重拆。',
        properties: {
            planId: { type: 'string', description: '计划 id' },
            action: { type: 'string', enum: [...actions], description: '动作' },
            value: { type: 'number', minimum: 2000, description: 'budget 预算' },
        },
        required: ['action'],
        run: async (args, exec) => {
            const gate = rootGate(exec, '控制计划');
            if (!gate.ok)
                return gate.value;
            const action = args.action;
            if (typeof action !== 'string' || !actions.includes(action)) {
                // 枚举已由参数校验拦过，这里只兜底类型收窄
                return failResult(failure('CONFIG_INVALID', `未知的 action：${String(action)}`));
            }
            const planId = textArg(args, 'planId');
            const result = await service.control({
                sessionId: gate.sessionId,
                agent: gate.agent,
                action: action,
                ...(planId ? { planId } : {}),
                ...(typeof args.value === 'number' ? { value: args.value } : {}),
            });
            if (!result.ok)
                return failResult(result.error);
            const control = result.value;
            return {
                ok: true,
                planId: control.planId,
                action: control.action,
                state: control.state,
                note: brief(control.note, 240),
                ...(control.newPlanId ? { newPlanId: control.newPlanId } : {}),
            };
        },
    });
}
/** subtask：子任务进度与受阻上报（只写一条备注给主代理所在计划） */
export function createWorkplanSubtaskTool(service) {
    return defineTool({
        name: 'dsh_workplan_subtask',
        description: '子任务专用：上报进度或受阻。',
        properties: {
            action: { type: 'string', enum: ['progress', 'escalate'], description: 'progress/escalate' },
            note: { type: 'string', description: '进度/结论' },
            question: { type: 'string', description: 'escalate 问什么' },
            options: { type: 'array', items: { type: 'string' }, description: 'escalate 选项' },
        },
        required: ['action'],
        run: (args, exec) => {
            const gate = childGate(exec);
            if (!gate.ok)
                return gate.value;
            const action = args.action === 'escalate' ? 'escalate' : 'progress';
            if (action === 'progress') {
                const note = textArg(args, 'note');
                if (!note)
                    return failResult(failure('CONFIG_INVALID', 'progress 必须写清 note（一句话进度）'));
                service.noteForSession(gate.parentSessionId, `子任务进度：${brief(note, 200)}`);
                return { ok: true, action, note: '已记录；继续完成任务，并在最终答复末尾附上任务书要求的证据块' };
            }
            const question = textArg(args, 'question');
            if (!question)
                return failResult(failure('CONFIG_INVALID', 'escalate 必须写清 question（要主代理回答什么）'));
            const rawOptions = Array.isArray(args.options) ? args.options : [];
            const options = rawOptions
                .filter((item) => typeof item === 'string' && item.trim() !== '')
                .map((item) => brief(item, 60))
                .slice(0, 3);
            service.noteForSession(gate.parentSessionId, `子任务受阻：${brief(question, 200)}${options.length > 0 ? `（可选项：${options.join(' / ')}）` : ''}`);
            return { ok: true, action, note: '已上报；停止推进，等待主代理答复后再继续' };
        },
    });
}
/** learn：历史真实缺口（延迟加载，平时不占上下文） */
export function createWorkplanLearnTool(service) {
    return defineTool({
        name: 'dsh_workplan_learn',
        description: '查看历史缺口。',
        properties: { limit: { type: 'number', minimum: 1, maximum: 20, description: '条数' } },
        deferLoading: true,
        run: (args, exec) => {
            const gate = rootGate(exec, '复盘历史缺口');
            if (!gate.ok)
                return gate.value;
            const limit = Math.max(1, Math.min(20, Math.floor(numberArg(args, 'limit', 8))));
            const lessons = service.lessons(limit);
            return {
                ok: true,
                count: lessons.length,
                lessons,
                ...(lessons.length === 0 ? { note: '还没有历史缺口记录' } : {}),
            };
        },
    });
}
