// 结果类型（9.1.0 第二次全量重写）。
// 用返回值表达可预期失败，避免"模型限流"这类日常事件以异常形式冒到宿主主流程。
export function ok(value) {
    return { ok: true, value };
}
export function fail(error) {
    return { ok: false, error };
}
export function isOk(result) {
    return result.ok;
}
export function unwrapOr(result, fallback) {
    return result.ok ? result.value : fallback;
}
export function mapResult(result, map) {
    return result.ok ? { ok: true, value: map(result.value) } : result;
}
export function unwrapError(result) {
    return result.ok ? null : result.error;
}
export function attempt(run, classify) {
    try {
        return ok(run());
    }
    catch (error) {
        return fail(classify(error));
    }
}
