// 子代理适配器：把"任务书"真正派给 DSH 的子代理，再把它的交卷文本收回来。
// 关键点：硬超时、可取消、失败不抛出、结果必须能被证据解析。
import { classifyError, failure } from '../core/errors.js';
import { fail, ok } from '../core/result.js';
import { estimateTokens } from '../core/text.js';
import { buildSubtaskBrief } from '../plan/brief.js';
import { parseEvidence } from '../plan/evidence.js';
import { buildRepairBrief } from './repair.js';
function waitResult(activation, signal) {
    const pending = activation.result ?? Promise.resolve(activation);
    if (!signal)
        return pending;
    if (signal.aborted)
        return Promise.reject(signal.reason ?? new Error('aborted'));
    return new Promise((resolve, reject) => {
        const onAbort = () => reject(signal.reason ?? new Error('aborted'));
        signal.addEventListener('abort', onAbort, { once: true });
        pending.then((value) => {
            signal.removeEventListener('abort', onAbort);
            resolve(value);
        }, (error) => {
            signal.removeEventListener('abort', onAbort);
            reject(error);
        });
    });
}
/**
 * 取子代理的最终答复。
 * 宿主契约（dsh-subagent 的 SubagentResult）：最终答复在 `output` 数组里，
 * 每个 ContentBlock 的 text 字段才是正文——不是 `text`、不是 `message`。
 * 兼容旧字段是为了在没有 output 时仍能读到内容，但以 output 为准。
 */
function textOfResult(result) {
    const record = result;
    const output = record.output;
    if (Array.isArray(output)) {
        const text = output
            .map((block) => (block && typeof block === 'object' && typeof block.text === 'string' ? block.text : ''))
            .filter(Boolean)
            .join('\n');
        if (text.trim())
            return text;
    }
    if (typeof result.text === 'string' && result.text.trim())
        return result.text;
    const message = record.message;
    if (typeof message === 'string')
        return message;
    if (message && typeof message === 'object') {
        const content = message.content;
        if (typeof content === 'string')
            return content;
        if (Array.isArray(content)) {
            return content
                .map((part) => (part && typeof part === 'object' && typeof part.text === 'string' ? part.text : ''))
                .join('\n');
        }
    }
    return '';
}
export function createSubagentExecutor(options) {
    const timeoutMs = Math.max(30_000, options.timeoutMs ?? 600_000);
    return {
        async run(subtask, context) {
            const baseBrief = buildSubtaskBrief(subtask, {
                task: options.task,
                upstream: context.upstream,
                maxTokens: 1_200,
            });
            const brief = context.gaps.length > 0 ? buildRepairBrief(baseBrief, context.gaps) : baseBrief;
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(new Error('SUBTASK_TIMEOUT')), timeoutMs);
            const onExternal = () => controller.abort(context.signal?.reason ?? new Error('aborted'));
            context.signal?.addEventListener('abort', onExternal, { once: true });
            let activation = null;
            try {
                const prompt = [{ type: 'text', text: brief }];
                activation = await options.ctx.subagents.startActivation({
                    provider: 'spawn',
                    label: `workplan:${subtask.id} ${subtask.title}`.slice(0, 120),
                    prompt,
                    parent: options.parent,
                    cwd: options.cwd,
                    maxDepth: 1,
                    signal: controller.signal,
                    delivery: 'caller',
                });
                if (activation.childId)
                    context.onChildStart?.(String(activation.childId));
                // 子代理一旦发布，外围的中断信号并不会自动停掉它；
                // 必须在中断/超时时显式 dispose，否则会出现"计划已取消、子代理还在跑"。
                const disposeChild = () => {
                    try {
                        void activation?.dispose?.();
                    }
                    catch {
                        // 已释放
                    }
                };
                controller.signal.addEventListener('abort', disposeChild, { once: true });
                const result = await waitResult(activation, controller.signal);
                const text = textOfResult(result);
                // 宿主不返回子代理的 token 用量：这里给出"下限估算"（按任务书与答复长度），
                // 用于预算守卫；真实用量以宿主的会话统计为准，报告中会标注这是估算。
                const inputTokens = estimateTokens(brief);
                const outputTokens = estimateTokens(text);
                const parsed = parseEvidence(text);
                let report;
                if (parsed.ok) {
                    report = parsed.value;
                }
                else {
                    // 没有合规证据块：不假装成功，按"交卷不合规"处理，交给核验/返修流程
                    report = {
                        status: 'partial',
                        summary: text.slice(0, 400) || '子代理没有返回内容',
                        acceptance: [],
                        artifacts: [],
                        commands: [],
                        question: null,
                        options: [],
                    };
                }
                return ok({
                    report,
                    requests: 1,
                    inputTokens,
                    outputTokens,
                    ...(activation.childId ? { childId: String(activation.childId) } : {}),
                });
            }
            catch (error) {
                const classified = controller.signal.aborted && String(error?.message ?? '').includes('SUBTASK_TIMEOUT')
                    ? failure('SUBTASK_TIMEOUT', `子任务超过 ${Math.round(timeoutMs / 1000)} 秒未完成`)
                    : classifyError(error);
                return fail(classified);
            }
            finally {
                clearTimeout(timer);
                context.signal?.removeEventListener('abort', onExternal);
                try {
                    await activation?.dispose?.();
                }
                catch {
                    // 已释放
                }
            }
        },
    };
}
