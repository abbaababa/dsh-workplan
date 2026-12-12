// 10.0 子代理执行器：派活、超时/取消、结构化交卷、无能力回退。
//
// 与 9.1.0 的差别：
//   - 优先让宿主用 outputSchema 约束 JSON；宿主拒绝时只去掉这个参数重试，
//     绝不把"按节点选的推理等级"一起丢掉（那是每节点省 token 的关键）；
//   - 交卷必须带 nonce；解析失败不猜，交给调度器带缺口重试；
//   - 统计只按正文估算，明确写 estimatedTokens，不冒充实测；
//   - 超时/取消真正中断子代理并 await dispose，绝不留后台任务烧钱。
import { extractTextContent } from './host-types.js';
import { isRecord, textOf } from './types.js';
import { REPORT_SCHEMA, parseChildReport } from './evidence.js';
import { effortForTier, selectionOf } from './model.js';
const DEFAULT_TIMEOUT = 600_000;
const MIN_TIMEOUT = 1_000;
const MAX_LABEL = 120;
const CHARS_PER_TOKEN = 2;
function blockedReport(summary) {
    return {
        status: 'blocked',
        summary,
        checks: [],
        artifacts: [],
        commands: [],
        openQuestions: [],
        question: null,
        options: [],
    };
}
function roughTokens(text) {
    return Math.max(0, Math.ceil(String(text ?? '').length / CHARS_PER_TOKEN));
}
function isActivation(value) {
    if (!value || typeof value !== 'object')
        return false;
    const result = value.result;
    return !!result && typeof result.then === 'function';
}
function stopProblem(result) {
    if (result.stopReason === 'completed')
        return '';
    const diagnostic = result.diagnostic ? `：${result.diagnostic.slice(0, 160)}` : '';
    return `子代理没有正常完成（${result.stopReason}）${diagnostic}`;
}
/** 把宿主返回的 structured 或正文统一成可解析的文本 */
function reportText(result) {
    if (isRecord(result.structured)) {
        try {
            return JSON.stringify(result.structured);
        }
        catch {
            // 循环引用等极端情况：退回正文
        }
    }
    return extractTextContent(result.output);
}
/**
 * 只读审计：宿主支持 sessions + workspaceChanges 时，读取子会话的
 * `workspace/changes` 事件并取回文件清单；不支持返回 undefined（调用方回退）。
 */
function auditChildWrites(ctx, childId) {
    const sessions = ctx.get('sessions');
    const changes = ctx.get('workspaceChanges');
    if (!sessions || !changes)
        return undefined;
    if (typeof sessions.get !== 'function' || typeof changes.summary !== 'function')
        return undefined;
    const session = sessions.get(childId);
    if (!session || typeof session.snapshotEvents !== 'function')
        return undefined;
    const found = new Set();
    try {
        for (const event of session.snapshotEvents()) {
            if (!event || event.type !== 'workspace/changes' || typeof event.seq !== 'number')
                continue;
            const summary = changes.summary(childId, event.seq);
            for (const file of summary?.files ?? []) {
                const path = textOf(file.path) || textOf(file.display);
                if (path)
                    found.add(path);
            }
        }
    }
    catch {
        return undefined;
    }
    return [...found];
}
function schemaForHost() {
    return REPORT_SCHEMA;
}
/**
 * 创建子代理执行器。
 * 派活顺序：
 *   1) outputSchema + 按节点推理等级（能力允许时）；
 *   2) 只去掉 outputSchema，保留按节点推理等级；
 *   3) 最后才完全继承父代理（这一步会丢按节点选档，必须尽量少走）。
 */
export function createSubagentExecutor10(options) {
    const timeoutMs = Math.max(MIN_TIMEOUT, Math.floor(options.timeoutMs ?? DEFAULT_TIMEOUT));
    return {
        async run(node, brief, signal) {
            const service = options.ctx.get('subagents');
            if (!service || typeof service.startActivation !== 'function') {
                return { report: blockedReport('宿主没有 subagents 服务'), usage: {}, error: '宿主没有 subagents 服务' };
            }
            if (signal?.aborted) {
                return { report: blockedReport('派活前已取消'), usage: {}, error: '已取消' };
            }
            const controller = new AbortController();
            const relayAbort = () => controller.abort(signal?.reason ?? new Error('CANCELLED'));
            if (signal) {
                if (signal.aborted)
                    relayAbort();
                else
                    signal.addEventListener('abort', relayAbort, { once: true });
            }
            let timedOut = false;
            const deadline = setTimeout(() => {
                timedOut = true;
                controller.abort(new Error('SUBTASK_TIMEOUT'));
            }, timeoutMs);
            const selection = selectionOf(options.parent);
            const effort = selection ? effortForTier(node.effort, selection) : undefined;
            const base = {
                provider: 'spawn',
                label: `workplan:${node.id} ${node.title}`.slice(0, MAX_LABEL),
                delivery: 'caller',
                prompt: [{ type: 'text', text: brief }],
                parent: options.parent,
                cwd: options.cwd,
                signal: controller.signal,
            };
            const variants = [{ outputSchema: options.capabilities.outputSchema, agentOptions: true }];
            if (options.capabilities.outputSchema)
                variants.push({ outputSchema: false, agentOptions: true });
            variants.push({ outputSchema: false, agentOptions: false });
            const buildRequest = (variant) => {
                const request = { ...base };
                if (variant.agentOptions && options.capabilities.agentOptions && effort) {
                    request.agentOptions = { reasoningEffort: effort };
                }
                if (variant.outputSchema && options.capabilities.outputSchema)
                    request.outputSchema = schemaForHost();
                return request;
            };
            let activation = null;
            let startError = null;
            for (const variant of variants) {
                try {
                    const started = await service.startActivation(buildRequest(variant));
                    if (isActivation(started)) {
                        activation = started;
                        break;
                    }
                    startError = new Error('宿主返回的子代理句柄不合法');
                }
                catch (error) {
                    startError = error;
                }
            }
            if (!activation) {
                clearTimeout(deadline);
                signal?.removeEventListener('abort', relayAbort);
                const message = startError instanceof Error ? startError.message : String(startError ?? '未知');
                return { report: blockedReport(`派活失败：${message}`), usage: {}, error: `派活失败：${message}` };
            }
            let result = null;
            let runError = null;
            let writes;
            let hardTimer = null;
            const timeoutRace = new Promise((_, reject) => {
                hardTimer = setTimeout(() => {
                    timedOut = true;
                    controller.abort(new Error('SUBTASK_TIMEOUT'));
                    reject(new Error('子任务超时'));
                }, timeoutMs);
            });
            const abortRace = new Promise((_, reject) => {
                const onAbort = () => reject(new Error(timedOut ? '子任务超时' : '子任务取消'));
                if (controller.signal.aborted)
                    onAbort();
                else
                    controller.signal.addEventListener('abort', onAbort, { once: true });
            });
            try {
                result = await Promise.race([activation.result, timeoutRace, abortRace]);
            }
            catch (error) {
                runError = error;
            }
            finally {
                if (node.readOnly && activation.childId)
                    writes = auditChildWrites(options.ctx, activation.childId);
                if (hardTimer !== null)
                    clearTimeout(hardTimer);
                clearTimeout(deadline);
                signal?.removeEventListener('abort', relayAbort);
                try {
                    await activation.dispose();
                }
                catch {
                    // dispose 失败不掩盖真实结论
                }
            }
            if (!result) {
                const why = timedOut
                    ? '子任务超时，已中断'
                    : signal?.aborted
                        ? '子任务被取消'
                        : `子任务失败：${runError instanceof Error ? runError.message : String(runError ?? '未知')}`;
                return {
                    report: blockedReport(why),
                    usage: {},
                    error: why,
                    ...(activation.childId ? { childId: activation.childId } : {}),
                    ...(writes ? { writes } : {}),
                };
            }
            const text = reportText(result);
            // 子代理 API 不回传真实 usage，这里只能用字符数粗估；把估算明确放进 estimatedTokens，
            // 绝不冒充实测的 input/output（账本诚实是第一要求，问题 5）
            const estimate = roughTokens(brief) + roughTokens(text);
            const usage = {
                requests: 1,
                inputTokens: 0,
                outputTokens: 0,
                estimatedTokens: estimate,
            };
            const problem = stopProblem(result);
            if (problem) {
                return {
                    report: blockedReport(problem),
                    usage,
                    error: problem,
                    childId: activation.childId,
                    ...(writes ? { writes } : {}),
                };
            }
            const parsed = parseChildReport(text, node.nonce);
            if (!parsed.ok || !parsed.report) {
                const reason = `交卷解析失败：${parsed.error ?? '未知'}`;
                return {
                    report: blockedReport(reason),
                    usage,
                    error: reason,
                    childId: activation.childId,
                    ...(writes ? { writes } : {}),
                };
            }
            return { report: parsed.report, usage, childId: activation.childId, ...(writes ? { writes } : {}) };
        },
    };
}
