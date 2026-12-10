// 子代理执行器（9.1.0 第二次全量重写）。
//
// 只用宿主官方契约（core/dsh-types.ts）：startActivation({provider:'spawn', delivery:'caller',
// prompt: ContentBlock[]}) → SubagentActivation{childId, result, dispose}；结果以
// result.stopReason === 'completed' 为唯一成功口径；interrupt 用祖先权限；dispose 必须 await。
//
// 9.0.0 的病根与这里的修复：
//   1. 只读正文、不看 stopReason：aborted / max-tokens / refusal 也会被当成交卷。
//      → 现在只认 completed，其余如实映射成 CANCELLED / SUBTASK_FAILED。
//   2. 外部取消依赖事件监听，已经 abort 的 signal 不会再触发，子代理照跑十分钟。
//      → 派活前先查 signal.aborted；派活期间监听 + 超时，两条路都会真的中断。
//   3. dispose() 返回 Promise 却被当同步调用：超时/取消时留下未处理的拒绝。
//      → finally 里 await dispose，异常单独吞掉并写明原因（不能掩盖真实结论）。
//   4. maxDepth 写死为 1 导致深层会话全部启动失败。
//      → 不再传 maxDepth，由宿主决定；执行器只负责一次派活的完整生命周期。
import { extractTextContent } from '../core/dsh-types.js';
import { failure } from '../core/errors.js';
import { fail, ok } from '../core/result.js';
import { estimateTokens } from '../core/text.js';
const DEFAULT_TIMEOUT_MS = 600_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_LABEL_CHARS = 120;
function errorMessage(error) {
    if (error instanceof Error)
        return error.message;
    if (typeof error === 'string')
        return error;
    try {
        return JSON.stringify(error);
    }
    catch {
        // 循环引用等极端情况：退回 String，至少不抛第二次异常
        return String(error);
    }
}
function cancelledFailure() {
    return failure('CANCELLED', '子任务被取消', { retryable: false });
}
function timeoutFailure(timeoutMs) {
    return failure('SUBTASK_TIMEOUT', `子任务超时（${Math.round(timeoutMs / 1000)} 秒），已中断子代理`, {
        retryable: false,
    });
}
function stoppedFailure(stopReason, diagnostic) {
    if (stopReason === 'aborted')
        return cancelledFailure();
    const detail = diagnostic ? `：${diagnostic.slice(0, 160)}` : '';
    return failure('SUBTASK_FAILED', `子代理没有正常完成（${stopReason}）${detail}`, { retryable: false });
}
export function createSubagentExecutor(options) {
    const timeoutMs = Math.max(MIN_TIMEOUT_MS, Math.floor(options.timeoutMs ?? DEFAULT_TIMEOUT_MS));
    return {
        async run(input) {
            const service = options.ctx.get('subagents');
            if (!service || typeof service.startActivation !== 'function') {
                return fail(failure('MODEL_UNAVAILABLE', '当前 profile 没有 subagents 服务，无法派子代理'));
            }
            // 已经取消的 signal 不会再触发 abort 事件：必须派活前就查
            if (input.signal?.aborted === true)
                return fail(cancelledFailure());
            const controller = new AbortController();
            let timedOut = false;
            let externalCancelled = false;
            const onExternalAbort = () => {
                externalCancelled = true;
                controller.abort(input.signal?.reason ?? new Error('CANCELLED'));
            };
            if (input.signal) {
                if (input.signal.aborted)
                    onExternalAbort();
                else
                    input.signal.addEventListener('abort', onExternalAbort, { once: true });
            }
            let activation = null;
            let childId = null;
            let timer = null;
            let abortListener = null;
            // 等待"结果 / 超时 / 取消"三选一：三个 Promise 都给 rejection 兜底，避免未处理拒绝
            const abortWaiter = new Promise((resolve) => {
                const listener = () => resolve('abort');
                abortListener = listener;
                controller.signal.addEventListener('abort', listener, { once: true });
            });
            const timeoutWaiter = new Promise((resolve) => {
                timer = setTimeout(() => {
                    timedOut = true;
                    controller.abort(new Error('SUBTASK_TIMEOUT'));
                    resolve('timeout');
                }, timeoutMs);
            });
            try {
                const prompt = [{ type: 'text', text: input.brief }];
                const startPromise = service.startActivation({
                    provider: 'spawn',
                    delivery: 'caller',
                    label: `workplan:${input.subtask.id} ${input.subtask.title}`.slice(0, MAX_LABEL_CHARS),
                    prompt,
                    parent: options.parent,
                    cwd: options.cwd,
                    signal: controller.signal,
                });
                // 连"启动子代理"这一步也要受超时/取消约束：宿主若迟迟不返回，不能无限挂住
                const created = await Promise.race([
                    startPromise.then((value) => ({ kind: 'activation', value }), (error) => ({ kind: 'start-error', error })),
                    timeoutWaiter.then((kind) => ({ kind })),
                    abortWaiter.then((kind) => ({ kind })),
                ]);
                if (created.kind !== 'activation') {
                    // 迟到的子代理必须收尾：中断 + 释放，绝不让它在后台继续跑、继续花钱
                    void startPromise.then((late) => {
                        const lateId = typeof late.childId === 'string' ? late.childId : '';
                        if (lateId) {
                            try {
                                service.interrupt(lateId, { kind: 'ancestor', agent: options.parent });
                            }
                            catch {
                                // 子代理可能已经自己结束
                            }
                        }
                        try {
                            void Promise.resolve(late.dispose()).catch(() => {
                                // 释放失败不能覆盖"超时/取消"这个已经确定的结论
                            });
                        }
                        catch {
                            // dispose 同步抛错也不影响结论
                        }
                    }, () => {
                        // 启动本身失败：没有子代理需要收尾
                    });
                    if (created.kind === 'start-error') {
                        if (timedOut)
                            return fail(timeoutFailure(timeoutMs));
                        if (externalCancelled || controller.signal.aborted)
                            return fail(cancelledFailure());
                        return fail(failure('SUBTASK_FAILED', `派活失败：${errorMessage(created.error).slice(0, 200)}`, {
                            retryable: false,
                        }));
                    }
                    if (created.kind === 'timeout')
                        return fail(timeoutFailure(timeoutMs));
                    return fail(timedOut ? timeoutFailure(timeoutMs) : cancelledFailure());
                }
                activation = created.value;
                childId = typeof activation.childId === 'string' && activation.childId ? activation.childId : null;
                if (childId)
                    input.onChildStart?.(childId);
                const settled = await Promise.race([
                    activation.result.then((value) => ({ kind: 'result', value }), (error) => ({ kind: 'error', error })),
                    timeoutWaiter.then((kind) => ({ kind })),
                    abortWaiter.then((kind) => ({ kind })),
                ]);
                if (settled.kind === 'timeout')
                    return fail(timeoutFailure(timeoutMs));
                if (settled.kind === 'abort') {
                    // 超时也会 abort 内部 controller：先判超时，别把超时误报成取消
                    return fail(timedOut ? timeoutFailure(timeoutMs) : cancelledFailure());
                }
                if (settled.kind === 'error') {
                    if (timedOut)
                        return fail(timeoutFailure(timeoutMs));
                    if (externalCancelled || controller.signal.aborted)
                        return fail(cancelledFailure());
                    return fail(failure('SUBTASK_FAILED', `子代理执行失败：${errorMessage(settled.error).slice(0, 200)}`, {
                        retryable: false,
                    }));
                }
                const result = settled.value;
                if (result.stopReason !== 'completed') {
                    return fail(stoppedFailure(result.stopReason, result.diagnostic));
                }
                const text = extractTextContent(result.output);
                if (!text.trim()) {
                    return fail(failure('SUBTASK_FAILED', '子代理完成了但没有返回任何正文', { retryable: false }));
                }
                return ok({
                    text,
                    stopReason: 'completed',
                    childId,
                    estimatedTokens: estimateTokens(input.brief) + estimateTokens(text),
                });
            }
            catch (error) {
                if (timedOut)
                    return fail(timeoutFailure(timeoutMs));
                if (externalCancelled || controller.signal.aborted)
                    return fail(cancelledFailure());
                return fail(failure('SUBTASK_FAILED', `派活失败：${errorMessage(error).slice(0, 200)}`, { retryable: false }));
            }
            finally {
                if (timer)
                    clearTimeout(timer);
                if (abortListener)
                    controller.signal.removeEventListener('abort', abortListener);
                input.signal?.removeEventListener('abort', onExternalAbort);
                // 取消/超时：先真正中断子代理（停止继续花钱），再等它释放
                if (controller.signal.aborted && childId) {
                    try {
                        service.interrupt(childId, { kind: 'ancestor', agent: options.parent });
                    }
                    catch {
                        // 子代理可能已经结束（中断失败不影响最终结论，结论由 stopReason/超时决定）
                    }
                }
                if (activation) {
                    try {
                        await activation.dispose();
                    }
                    catch {
                        // 释放失败不能覆盖真实结论（交卷/超时/取消都已确定），但必须等它结束
                    }
                }
            }
        },
    };
}
