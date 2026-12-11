// 六个旧服务层工具（10.1.0 全量重写：对外行为与 9.1.0 完全一致）。
//
// 工具清单：plan / run / status / control / subtask / learn。
// 这一层只做四件事，业务一律留在 service：
//   1) 门禁：主代理 5 个、子任务只有 subtask，越权直接 NOT_AUTHORIZED；
//   2) 参数整形：可选参数"没给就不传"，不让 service 看到伪造的默认值；
//   3) 结果裁剪：只回下一步要用的字段，不把整份计划塞回模型上下文；
//   4) 文案压缩：长文本按上限截断，空字段整块省略。
//
// 三条老口径必须守住：
//   - 六个工具 schema 合计不超过 1920 字符：说明取最短可理解版本，参数描述一句话；
//   - execute 内的身份分流是唯一门禁点（宿主不能按身份过滤注册）；
//   - 返回值里不出现 `undefined` 字段：条件展开，而不是塞 null。
import { failure } from '../core/errors.js';
import { defineTool, failResult, identityOf } from './define.js';
/* ── 一、常量与门禁 ────────────────────────────────────────────────── */
/** 控制动作全集：参数枚举与运行时收窄共用这一份，杜绝两处漂移 */
const CONTROL_ACTIONS = ['hold', 'resume', 'cancel', 'budget', 'replan'];
/** 合法档位与质量目标：旧档脏数据一律当作"没给" */
const POSITIVE_TIERS = new Set(['light', 'heavy', 'critical']);
const POSITIVE_QUALITY = new Set(['quality', 'balanced', 'economy']);
/** 主代理门禁：建计划/执行/查看/控制/复盘只有真人会话能调 */
function requireRoot(exec, action) {
    const identity = identityOf(exec);
    if (!identity.isRoot || !identity.sessionId || !identity.agent) {
        return {
            ok: false,
            value: failResult(failure('NOT_AUTHORIZED', `${action}只能由主代理调用；子任务会话请用 dsh_workplan_subtask`)),
        };
    }
    return { ok: true, sessionId: identity.sessionId, agent: identity.agent };
}
/** 子任务门禁：必须有父会话；主代理调 subtask 一律拒收 */
function requireChild(exec) {
    const identity = identityOf(exec);
    if (!identity.parentSessionId) {
        return {
            ok: false,
            value: failResult(failure('NOT_AUTHORIZED', '这个工具只有子任务会话能调用；主代理请用 dsh_workplan_plan/run/status/control')),
        };
    }
    return { ok: true, parentSessionId: identity.parentSessionId };
}
/* ── 二、取参与文案小工具 ──────────────────────────────────────────── */
/** 字符串参数：空串（校验层已 trim）视同"没给" */
function textArg(args, key) {
    const value = args[key];
    return typeof value === 'string' && value !== '' ? value : undefined;
}
/** 数字参数：缺省/非有限数字退回默认值（learn 的 limit 用） */
function numberArg(args, key, fallback) {
    const value = args[key];
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}
/** 单行截断：超长补省略号，绝不把整段原文带进上下文 */
function clip(text, max) {
    const clean = text.trim();
    return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}
/** 待确认问题最多回 3 条；没有就整块省略（不让模型误以为还要追问） */
function questionsField(questions) {
    return questions.length > 0 ? { pendingQuestions: questions.slice(0, 3) } : {};
}
/** 档位值收窄：只认三档，脏值当没给 */
function tierOf(value) {
    return typeof value === 'string' && POSITIVE_TIERS.has(value) ? value : null;
}
/** 质量目标收窄：缺省/脏值返回 null，由 service 取默认 */
function qualityOf(value) {
    return typeof value === 'string' && POSITIVE_QUALITY.has(value) ? value : null;
}
/**
 * 成功率：必须是 0..1 的有限数字。
 * 越界/字符串/布尔一律视为没有——宁可少显示，也不把错误把握交给模型。
 */
function confidenceOf(value) {
    if (typeof value !== 'number' || !Number.isFinite(value))
        return null;
    if (value < 0 || value > 1)
        return null;
    return value;
}
/** 预估花费：非负有限数四舍五入到整数；其它值当没给 */
function costOf(value) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0)
        return null;
    return Math.round(value);
}
/**
 * 子任务 → 模型可见字段。
 * 每个档位字段独立裁剪：只给类型正确的值；旧档/测试夹具不凭空造字段。
 * effortTier 是"计划上限"，effortStartTier 是"这一跑实际先用的档"：
 * 两者分开给，模型才看得懂"从起跑档爬到计划档"，缺一个就只给一个。
 */
function projectSubtask(item) {
    const planned = tierOf(item.effortTier);
    const start = tierOf(item.effortStartTier);
    const consensus = tierOf(item.effortConsensus);
    const confidence = confidenceOf(item.effortConfidence);
    const cost = costOf(item.effortCost);
    const reason = typeof item.effortReason === 'string' ? item.effortReason.trim() : '';
    return {
        id: item.id,
        title: item.title,
        deliverable: item.deliverable,
        dependsOn: item.dependsOn,
        ...(planned ? { effortTier: planned } : {}),
        ...(start ? { effortStartTier: start } : {}),
        // 理由只解释档位：档位不合法时理由没有意义，一并丢弃
        ...(planned && reason ? { effortReason: clip(reason, 120) } : {}),
        ...(consensus ? { effortConsensus: consensus } : {}),
        ...(confidence !== null ? { effortConfidence: confidence } : {}),
        ...(cost !== null ? { effortCost: cost } : {}),
    };
}
/* ── 三、六个工具 ──────────────────────────────────────────────────── */
/** plan：先判难易再拆解；简单任务 skip，复杂任务给出可派活的子任务清单 */
export function createWorkplanPlanTool(service) {
    return defineTool({
        name: 'dsh_workplan_plan',
        // schema 总预算有限：说明取最短可理解版本
        description: '判断难易建计划，复杂拆解。',
        properties: {
            task: { type: 'string', description: '任务原文' },
            mode: { type: 'string', enum: ['auto', 'force'], description: '默认 auto' },
            effortMode: { type: 'string', enum: ['adaptive', 'uniform'], description: '默认 adaptive' },
            economyMode: { type: 'boolean', description: '省钱' },
            qualityMode: { type: 'string', enum: ['quality', 'balanced', 'economy'], description: '质量 0.95/.90/.80' },
        },
        required: ['task'],
        run: async (args, exec) => {
            const gate = requireRoot(exec, '建计划');
            if (!gate.ok)
                return gate.value;
            const mode = args.mode === 'force' ? 'force' : 'auto';
            // 可选参数：模型没给就不传，由 service 取默认（adaptive / 不省钱 / balanced）
            const effortMode = args.effortMode === 'uniform' ? 'uniform' : args.effortMode === 'adaptive' ? 'adaptive' : null;
            const economyMode = typeof args.economyMode === 'boolean' ? args.economyMode : null;
            // 枚举已由校验层拦过，这里只做类型收窄 + 脏值兜底
            const qualityMode = qualityOf(args.qualityMode);
            const input = {
                sessionId: gate.sessionId,
                agent: gate.agent,
                task: textArg(args, 'task') ?? '',
                mode,
                ...(effortMode !== null ? { effortMode } : {}),
                ...(economyMode !== null ? { economyMode } : {}),
                ...(qualityMode !== null ? { qualityMode } : {}),
            };
            const result = await service.planTask(input);
            if (!result.ok)
                return failResult(result.error);
            const decision = result.value;
            const triage = {
                kind: decision.triage.kind,
                confidence: decision.triage.confidence,
                reason: clip(decision.triage.reason, 120),
            };
            const plan = decision.plan;
            // 简单任务：插件不参与执行，只回判断结果，不硬塞空计划
            if (!plan)
                return { ok: true, decision: decision.decision, triage, note: decision.note };
            return {
                ok: true,
                decision: decision.decision,
                planId: plan.planId,
                state: plan.state,
                strategy: decision.strategy,
                note: decision.note,
                triage,
                subtasks: plan.subtasks.map((item) => projectSubtask(item)),
                ...questionsField(plan.pendingQuestions),
            };
        },
    });
}
/** run：执行计划；默认 wait 等结束，async 交给后台 */
export function createWorkplanRunTool(service) {
    return defineTool({
        name: 'dsh_workplan_run',
        description: '执行计划，核验+返修一次。',
        properties: {
            planId: { type: 'string', description: '计划 id' },
            mode: { type: 'string', enum: ['wait', 'async'], description: '默认 wait' },
        },
        run: async (args, exec) => {
            const gate = requireRoot(exec, '执行计划');
            if (!gate.ok)
                return gate.value;
            const planId = textArg(args, 'planId');
            const mode = args.mode === 'async' ? 'async' : 'wait';
            const result = await service.runPlanFor({
                sessionId: gate.sessionId,
                agent: gate.agent,
                ...(planId ? { planId } : {}),
                mode,
                // 同步等待时把本次调用的取消信号贯穿进执行；async 是后台任务，
                // 靠 control hold/cancel 收口，不能跟着单次调用信号一起陪葬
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
                summary: clip(run.summary, 400),
                ...(run.blocked.length > 0 ? { blocked: run.blocked } : {}),
            };
        },
    });
}
/** status：只读快照；"下一步做什么"就是 next 里的子任务 */
export function createWorkplanStatusTool(service) {
    return defineTool({
        name: 'dsh_workplan_status',
        description: '只读查看进度与下一步。',
        properties: { planId: { type: 'string', description: '计划 id' } },
        run: (args, exec) => {
            const gate = requireRoot(exec, '查看进度');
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
                // 只回可行动的数字：用量/预算明细在界面看，不占模型上下文
                progress: {
                    done: view.progress.done,
                    total: view.progress.total,
                    percent: view.progress.percent,
                    ready: view.progress.ready,
                    blocked: view.progress.blocked,
                    skipped: view.progress.skipped,
                },
                next: view.next.slice(0, 10),
                summary: clip(view.summary, 400),
                ...questionsField(view.pendingQuestions),
                ...(view.degradation ? { degradation: clip(view.degradation, 200) } : {}),
            };
        },
    });
}
/** control：暂停 / 继续 / 取消 / 改预算 / 重拆 */
export function createWorkplanControlTool(service) {
    return defineTool({
        name: 'dsh_workplan_control',
        description: '暂停/继续/取消/改预算/重拆。',
        properties: {
            planId: { type: 'string', description: '计划 id' },
            action: { type: 'string', enum: [...CONTROL_ACTIONS], description: '动作' },
            value: { type: 'number', minimum: 2000, description: '预算' },
        },
        required: ['action'],
        run: async (args, exec) => {
            const gate = requireRoot(exec, '控制计划');
            if (!gate.ok)
                return gate.value;
            const action = args.action;
            if (typeof action !== 'string' || !CONTROL_ACTIONS.includes(action)) {
                // 枚举已由校验层拦过，这里只兜底类型收窄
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
                note: clip(control.note, 240),
                ...(control.newPlanId ? { newPlanId: control.newPlanId } : {}),
            };
        },
    });
}
/** subtask：子任务上报进度/受阻；只写一条备注到父会话当前计划 */
export function createWorkplanSubtaskTool(service) {
    return defineTool({
        name: 'dsh_workplan_subtask',
        description: '子任务上报进度/受阻。',
        properties: {
            action: { type: 'string', enum: ['progress', 'escalate'] },
            note: { type: 'string', description: '进度/结论' },
            question: { type: 'string', description: '问什么' },
            options: { type: 'array', items: { type: 'string' }, description: '选项' },
        },
        required: ['action'],
        run: (args, exec) => {
            const gate = requireChild(exec);
            if (!gate.ok)
                return gate.value;
            const action = args.action === 'escalate' ? 'escalate' : 'progress';
            if (action === 'progress') {
                const note = textArg(args, 'note');
                if (!note)
                    return failResult(failure('CONFIG_INVALID', 'progress 必须写清 note（一句话进度）'));
                service.noteForSession(gate.parentSessionId, `子任务进度：${clip(note, 200)}`);
                return { ok: true, action, note: '已记录；继续完成任务，并在最终答复末尾附上任务书要求的证据块' };
            }
            const question = textArg(args, 'question');
            if (!question)
                return failResult(failure('CONFIG_INVALID', 'escalate 必须写清 question（要主代理回答什么）'));
            // 可选项最多回 3 个：多了模型也不看，反而占上下文
            const options = (Array.isArray(args.options) ? args.options : [])
                .filter((item) => typeof item === 'string' && item.trim() !== '')
                .map((item) => clip(item, 60))
                .slice(0, 3);
            service.noteForSession(gate.parentSessionId, `子任务受阻：${clip(question, 200)}${options.length > 0 ? `（可选项：${options.join(' / ')}）` : ''}`);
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
            const gate = requireRoot(exec, '复盘历史缺口');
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
