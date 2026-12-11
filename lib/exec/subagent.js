// 子代理执行器（兼容层源码重写；宿主契约与行为口径不变）。
//
// 宿主契约（core/dsh-types.ts）：startActivation({provider:'spawn', delivery:'caller',
// prompt: ContentBlock[]}) → SubagentActivation{childId, result, dispose}。成功口径只有一个：
// result.stopReason === 'completed'；interrupt 走祖先权限；dispose 必须 await。
//
// 按难度分配推理等级：
//   - 入参 effort: 'low' | 'high' | 'max'，通过 startActivation 的
//     agentOptions={reasoningEffort:effort} 传给宿主；
//   - 宿主不支持该参数/该等级（启动抛错，或返回的不是有效句柄）→ 去掉 agentOptions
//     重试一次；成功则输出 effortFallback=true，绝不因此判失败（兼容旧宿主）；
//   - 回退只在真的发生时出现，正常情况下输出里没有这个字段。
//
// 依然守住的不变量：
//   1. 只认 result.stopReason === 'completed'；aborted / max-tokens / refusal 都如实失败。
//   2. 派活前先查 signal.aborted（已经取消的 signal 不会再触发 abort 事件）。
//   3. dispose() 必须 await，异常单独吞掉，不掩盖真实结论。
//   4. 超时/取消要真正中断子代理，并给"迟到的子代理"收尾（不让它在后台继续烧钱）。
//
// 重写版把"赛跑"收成两个固定等待者（超时、取消），启动与等结果都只跟它们赛跑；
// 收尾统一放在 finally，任何分支都不会漏掉 dispose。
import { extractTextContent } from '../core/dsh-types.js';
import { failure } from '../core/errors.js';
import { fail, ok } from '../core/result.js';
import { estimateTokens } from '../core/text.js';
/* ── 一、阈值与兜底 ───────────────────────────────────────────────── */
const DEFAULT_TIMEOUT_MS = 600_000;
const MIN_TIMEOUT_MS = 1_000;
/** 派活 label 上限：太长会污染宿主侧边栏 */
const MAX_LABEL_CHARS = 120;
/** 失败原因截断：界面要能一眼看完 */
const MAX_ERROR_CHARS = 200;
/** 子代理自诊断截断 */
const MAX_DIAGNOSTIC_CHARS = 160;
/** 直接调用 run 却没给 effort 时的兜底等级（调度器总会给，这里只为兼容旧调用方） */
const DEFAULT_EFFORT = 'high';
function newRunState() {
    return { timedOut: false, cancelled: false, childId: null, activation: null, effortFallback: false };
}
/* ── 二、小工具 ───────────────────────────────────────────────────── */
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
function truncate(text, max) {
    return text.length > max ? text.slice(0, max) : text;
}
function cancelledFailure() {
    return failure('CANCELLED', '子任务被取消', { retryable: false });
}
function timeoutFailure(timeoutMs) {
    return failure('SUBTASK_TIMEOUT', `子任务超时（${Math.round(timeoutMs / 1000)} 秒），已中断子代理`, {
        retryable: false,
    });
}
function taskFailedFailure(message) {
    return failure('SUBTASK_FAILED', message, { retryable: false });
}
/** 子代理自己被打断（aborted）在语义上就是"取消"，不是"做错了"；其余如实记失败 */
function stoppedFailure(stopReason, diagnostic) {
    if (stopReason === 'aborted')
        return cancelledFailure();
    const detail = diagnostic ? `：${truncate(diagnostic, MAX_DIAGNOSTIC_CHARS)}` : '';
    return taskFailedFailure(`子代理没有正常完成（${stopReason}）${detail}`);
}
/** 宿主可能返回 undefined / 错误对象：只有带 result.then 的才算有效句柄 */
function isActivation(value) {
    if (!value || typeof value !== 'object')
        return false;
    const result = value.result;
    return !!result && typeof result.then === 'function';
}
/** 有效子代理 id：空串/null 一律当"没有"（收尾时不能拿假 id 去中断） */
function childIdOf(activation) {
    return typeof activation.childId === 'string' ? activation.childId : '';
}
/**
 * 建两个"只 resolve 一次"的等待者。超时触发时同时把内部 controller abort，
 * 这样子代理的 result / startActivation 也会被真正打断，而不是只在父侧放弃等待。
 */
function createWaiters(controller, timeoutMs, onTimeout) {
    let timer = null;
    let abortListener = null;
    const timeout = new Promise((resolve) => {
        timer = setTimeout(() => {
            onTimeout();
            resolve('timeout');
        }, timeoutMs);
    });
    const abort = new Promise((resolve) => {
        abortListener = () => resolve('abort');
        controller.signal.addEventListener('abort', abortListener, { once: true });
    });
    return {
        timeout,
        abort,
        dispose: () => {
            if (timer !== null)
                clearTimeout(timer);
            if (abortListener !== null)
                controller.signal.removeEventListener('abort', abortListener);
        },
    };
}
/* ── 四、执行器 ───────────────────────────────────────────────────── */
/**
 * 跑一次完整的子代理派活。内部始终自己建一个 controller：
 * 外部取消与内部超时都只作用于这个 controller，收尾逻辑因此只有一条路径。
 */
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
            const effort = input.effort ?? DEFAULT_EFFORT;
            const controller = new AbortController();
            const state = newRunState();
            /** 外部取消 → 内部 controller 一起 abort；两个信号只桥接一次 */
            const forwardAbort = () => {
                state.cancelled = true;
                controller.abort(input.signal?.reason ?? new Error('CANCELLED'));
            };
            if (input.signal) {
                if (input.signal.aborted)
                    forwardAbort();
                else
                    input.signal.addEventListener('abort', forwardAbort, { once: true });
            }
            /** 本次 run 的全部在途启动：失败/超时/取消后要保证"迟到的子代理"也被中断并释放 */
            const pendingStarts = [];
            const waiters = createWaiters(controller, timeoutMs, () => {
                state.timedOut = true;
                controller.abort(new Error('SUBTASK_TIMEOUT'));
            });
            /** 把一次 startActivation 的三种结局归成 StartOutcome；同步抛错也当启动失败 */
            const launchOnce = (withAgentOptions) => {
                const request = {
                    provider: 'spawn',
                    delivery: 'caller',
                    label: truncate(`workplan:${input.subtask.id} ${input.subtask.title}`, MAX_LABEL_CHARS),
                    prompt: [{ type: 'text', text: input.brief }],
                    parent: options.parent,
                    cwd: options.cwd,
                    signal: controller.signal,
                    ...(withAgentOptions ? { agentOptions: { reasoningEffort: effort } } : {}),
                };
                let launched;
                try {
                    launched = Promise.resolve(service.startActivation(request));
                }
                catch (error) {
                    launched = Promise.reject(error);
                }
                pendingStarts.push(launched);
                const settled = launched.then((value) => isActivation(value)
                    ? { kind: 'started', activation: value }
                    : { kind: 'failed', error: new Error('宿主没有返回有效的子代理句柄') }, (error) => ({ kind: 'failed', error }));
                return Promise.race([
                    settled,
                    waiters.timeout.then(() => ({ kind: 'timeout' })),
                    waiters.abort.then(() => ({ kind: 'abort' })),
                ]);
            };
            /** 等子代理交卷；同样与超时/取消赛跑，异常也归一成 failed 而不是抛出 */
            const awaitSettlement = (target) => Promise.race([
                target.result.then((value) => ({ kind: 'settled', value }), (error) => ({ kind: 'failed', error })),
                waiters.timeout.then(() => ({ kind: 'timeout' })),
                waiters.abort.then(() => ({ kind: 'abort' })),
            ]);
            /** 超时/取消/失败后，给还没回来的启动收尾：中断 + 释放，绝不留后台烧钱 */
            const releaseLateStarts = () => {
                const late = pendingStarts.splice(0, pendingStarts.length);
                for (const launched of late) {
                    void launched.then((activation) => {
                        // 宿主返回的不是有效句柄：也没有子代理需要收尾
                        if (!isActivation(activation))
                            return;
                        const lateId = childIdOf(activation);
                        if (lateId) {
                            try {
                                service.interrupt(lateId, { kind: 'ancestor', agent: options.parent });
                            }
                            catch {
                                // 子代理可能已经自己结束
                            }
                        }
                        try {
                            void Promise.resolve(activation.dispose()).catch(() => {
                                // 释放失败不能覆盖"超时/取消"这个已经确定的结论
                            });
                        }
                        catch {
                            // dispose 同步抛错也不影响结论
                        }
                    }, () => {
                        // 启动本身失败：没有子代理需要收尾
                    });
                }
            };
            /** 收尾口径：超时优先于取消（超时内部也会 abort，不能把超时误报成取消） */
            const terminalFailure = () => {
                if (state.timedOut)
                    return timeoutFailure(timeoutMs);
                if (state.cancelled || controller.signal.aborted)
                    return cancelledFailure();
                return null;
            };
            /** 启动阶段的最终失败：能归到超时/取消就归，否则如实报"派活失败" */
            const startFailedFailure = (error) => {
                const terminal = terminalFailure();
                if (terminal)
                    return terminal;
                return taskFailedFailure(`派活失败：${truncate(errorMessage(error), MAX_ERROR_CHARS)}`);
            };
            /** 交卷阶段的最终失败：同样先看超时/取消，再报"子代理执行失败" */
            const settleFailedFailure = (error) => {
                const terminal = terminalFailure();
                if (terminal)
                    return terminal;
                return taskFailedFailure(`子代理执行失败：${truncate(errorMessage(error), MAX_ERROR_CHARS)}`);
            };
            try {
                // 第一次带 agentOptions（按难度分配推理等级）
                let started = await launchOnce(true);
                // 宿主拒绝该参数/等级：去掉 agentOptions 重试一次；绝不因此判失败
                if (started.kind === 'failed') {
                    const terminal = terminalFailure();
                    if (terminal)
                        return fail(terminal);
                    started = await launchOnce(false);
                    if (started.kind === 'started')
                        state.effortFallback = true;
                }
                if (started.kind !== 'started') {
                    if (started.kind === 'failed') {
                        const failed = startFailedFailure(started.error);
                        releaseLateStarts();
                        return fail(failed);
                    }
                    releaseLateStarts();
                    if (started.kind === 'timeout')
                        return fail(timeoutFailure(timeoutMs));
                    return fail(state.timedOut ? timeoutFailure(timeoutMs) : cancelledFailure());
                }
                state.activation = started.activation;
                const childId = childIdOf(started.activation) || null;
                state.childId = childId;
                if (childId)
                    input.onChildStart?.(childId);
                const settled = await awaitSettlement(started.activation);
                if (settled.kind === 'timeout')
                    return fail(timeoutFailure(timeoutMs));
                if (settled.kind === 'abort')
                    return fail(terminalFailure() ?? cancelledFailure());
                if (settled.kind === 'failed')
                    return fail(settleFailedFailure(settled.error));
                const result = settled.value;
                if (result.stopReason !== 'completed')
                    return fail(stoppedFailure(result.stopReason, result.diagnostic));
                const text = extractTextContent(result.output);
                if (!text.trim())
                    return fail(taskFailedFailure('子代理完成了但没有返回任何正文'));
                return ok({
                    text,
                    stopReason: 'completed',
                    childId,
                    estimatedTokens: estimateTokens(input.brief) + estimateTokens(text),
                    ...(state.effortFallback ? { effortFallback: true } : {}),
                });
            }
            catch (error) {
                return fail(startFailedFailure(error));
            }
            finally {
                waiters.dispose();
                input.signal?.removeEventListener('abort', forwardAbort);
                // 取消/超时：先真正中断子代理（停止继续花钱），再等它释放
                if (controller.signal.aborted && state.childId) {
                    try {
                        service.interrupt(state.childId, { kind: 'ancestor', agent: options.parent });
                    }
                    catch {
                        // 子代理可能已经结束（中断失败不影响最终结论，结论由 stopReason/超时决定）
                    }
                }
                if (state.activation) {
                    try {
                        await state.activation.dispose();
                    }
                    catch {
                        // 释放失败不能覆盖真实结论（交卷/超时/取消都已确定），但必须等它结束
                    }
                }
            }
        },
    };
}
