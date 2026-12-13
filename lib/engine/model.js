const BUDGET = {
    tokensDefault: 900,
    tokensFloor: 64,
    tokensCeiling: 16_384,
    timeoutDefault: 60_000,
    timeoutFloor: 5_000,
    timeoutCeiling: 600_000,
    retries: 2,
    retryWaitMs: 1_500,
};
const RATE_LIMIT_OR_NETWORK = /429|rate[_\s-]?limit|too many requests|502|503|504|ECONNRESET|ETIMEDOUT|network|fetch|overloaded/i;
function emptyUsage() {
    return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, estimatedTokens: 0 };
}
function positiveInteger(value) {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}
function accumulateUsage(target, incoming) {
    if (!incoming || typeof incoming !== 'object')
        return;
    const usage = incoming;
    target.inputTokens += positiveInteger(usage.inputTokens);
    target.outputTokens += positiveInteger(usage.outputTokens);
    target.cacheReadTokens += positiveInteger(usage.cacheReadTokens);
    target.cacheWriteTokens += positiveInteger(usage.cacheWriteTokens);
}
function boundedInteger(value, fallback, floor, ceiling) {
    if (typeof value !== 'number' || !Number.isFinite(value))
        return fallback;
    return Math.min(ceiling, Math.max(floor, Math.floor(value)));
}
function tokensFor(value) {
    return boundedInteger(value, BUDGET.tokensDefault, BUDGET.tokensFloor, BUDGET.tokensCeiling);
}
function timeoutFor(value) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)
        return BUDGET.timeoutDefault;
    return Math.min(BUDGET.timeoutCeiling, Math.max(BUDGET.timeoutFloor, Math.floor(value)));
}
export function selectionOf(agent) {
    try {
        const current = agent?.model?.current?.();
        if (!current || typeof current.provider !== 'string' || typeof current.model !== 'string')
            return null;
        const selection = { provider: current.provider, model: current.model };
        if (typeof current.reasoningEffort === 'string' && current.reasoningEffort.length > 0) {
            selection.reasoningEffort = current.reasoningEffort;
        }
        return selection;
    }
    catch {
        return null;
    }
}
function freshAttempt() {
    return { text: '', usage: emptyUsage(), maxedOut: false, failure: null };
}
function foldChunk(state, chunk) {
    const record = chunk;
    if (record.type === 'text-delta') {
        if (typeof record.text === 'string' && record.text.length > 0)
            state.text += record.text;
        return;
    }
    if (record.type === 'block-end') {
        const block = record.block;
        if (state.text.length === 0 && block?.type === 'text' && typeof block.text === 'string') {
            state.text = block.text;
        }
        return;
    }
    if (record.type === 'usage') {
        accumulateUsage(state.usage, record.usage);
        return;
    }
    if (record.type === 'finish') {
        const reason = record.reason;
        if (reason?.kind === 'max-tokens')
            state.maxedOut = true;
        else if (reason?.kind === 'aborted')
            state.failure = '模型调用被中止';
        else if (reason?.kind === 'error') {
            state.failure = typeof reason.failure?.message === 'string' ? reason.failure.message : '模型错误';
        }
    }
}
function pause(ms, signal) {
    return new Promise((resolve) => {
        if (signal?.aborted) {
            resolve();
            return;
        }
        let timer = null;
        const finish = () => {
            if (timer !== null) {
                clearTimeout(timer);
                timer = null;
            }
            signal?.removeEventListener('abort', finish);
            resolve();
        };
        timer = setTimeout(finish, Math.max(1, Math.floor(ms)));
        signal?.addEventListener('abort', finish, { once: true });
    });
}
export async function callModel10(options) {
    const selection = options.selection;
    if (!selection || !selection.provider || !selection.model) {
        return { ok: false, text: '', usage: emptyUsage(), requests: 0, stopReason: 'error', error: '当前会话没有可用的模型选择' };
    }
    if (options.signal?.aborted) {
        return { ok: false, text: '', usage: emptyUsage(), requests: 0, stopReason: 'aborted', error: '调用前已被取消' };
    }
    const llm = options.ctx.llm;
    if (!llm || typeof llm.stream !== 'function') {
        return { ok: false, text: '', usage: emptyUsage(), requests: 0, stopReason: 'error', error: '宿主没有提供 llm 服务' };
    }
    const totalUsage = emptyUsage();
    let requests = 0;
    let maxTokens = tokensFor(options.maxTokens);
    let retries = 0;
    let reasoningEffort = selection.reasoningEffort;
    const timeoutMs = timeoutFor(options.timeoutMs);
    for (;;) {
        if (options.signal?.aborted) {
            return { ok: false, text: '', usage: totalUsage, requests, stopReason: 'aborted', error: '模型调用被取消' };
        }
        const controller = new AbortController();
        let timedOut = false;
        const guard = setTimeout(() => {
            timedOut = true;
            controller.abort(new Error('MODEL_TIMEOUT'));
        }, timeoutMs);
        const relayAbort = () => controller.abort(options.signal?.reason ?? new Error('CANCELLED'));
        if (options.signal) {
            if (options.signal.aborted)
                relayAbort();
            else
                options.signal.addEventListener('abort', relayAbort, { once: true });
        }
        const attempt = freshAttempt();
        let thrown = null;
        try {
            const request = {
                provider: selection.provider,
                model: selection.model,
                messages: [{ role: 'user', content: [{ type: 'text', text: options.prompt }] }],
                maxTokens,
                signal: controller.signal,
                purpose: options.purpose,
                ...(options.system ? { system: options.system } : {}),
                ...(reasoningEffort ? { reasoningEffort } : {}),
            };
            for await (const chunk of llm.stream(request)) {
                foldChunk(attempt, chunk);
            }
        }
        catch (error) {
            thrown = error instanceof Error ? error.message : String(error);
        }
        finally {
            clearTimeout(guard);
            options.signal?.removeEventListener('abort', relayAbort);
        }
        requests += 1;
        accumulateUsage(totalUsage, attempt.usage);
        if (options.signal?.aborted) {
            return { ok: false, text: attempt.text, usage: totalUsage, requests, stopReason: 'aborted', error: '模型调用被取消' };
        }
        if (timedOut) {
            if (retries < BUDGET.retries) {
                retries += 1;
                reasoningEffort = undefined;
                maxTokens = Math.min(BUDGET.tokensCeiling, maxTokens * 2);
                await pause(BUDGET.retryWaitMs, options.signal);
                continue;
            }
            return { ok: false, text: attempt.text, usage: totalUsage, requests, stopReason: 'error', error: `模型调用超时（${options.purpose}）` };
        }
        const errMsg = thrown ?? attempt.failure;
        if (errMsg) {
            if (thrown &&
                reasoningEffort &&
                /reasoning|effort|unsupported|invalid/i.test(thrown) &&
                retries < BUDGET.retries) {
                retries += 1;
                reasoningEffort = undefined;
                await pause(400, options.signal);
                continue;
            }
            if (RATE_LIMIT_OR_NETWORK.test(errMsg) && retries < BUDGET.retries) {
                retries += 1;
                await pause(BUDGET.retryWaitMs * retries, options.signal);
                continue;
            }
            return { ok: false, text: attempt.text, usage: totalUsage, requests, stopReason: 'error', error: errMsg };
        }
        if (attempt.text.trim().length === 0) {
            if (retries < BUDGET.retries) {
                retries += 1;
                maxTokens = Math.min(BUDGET.tokensCeiling, maxTokens * 2);
                reasoningEffort = undefined;
                await pause(400, options.signal);
                continue;
            }
            return { ok: false, text: '', usage: totalUsage, requests, stopReason: 'error', error: '模型没有返回正文' };
        }
        if (attempt.maxedOut && options.expectJson) {
            if (maxTokens < BUDGET.tokensCeiling) {
                maxTokens = Math.min(BUDGET.tokensCeiling, maxTokens * 2);
                await pause(400, options.signal);
                continue;
            }
            return {
                ok: false,
                text: attempt.text,
                usage: totalUsage,
                requests,
                stopReason: 'max-tokens',
                error: 'JSON 输出被截断且额度已到上限',
            };
        }
        return {
            ok: true,
            text: attempt.text,
            usage: totalUsage,
            requests,
            stopReason: attempt.maxedOut ? 'max-tokens' : 'stop',
        };
    }
}
