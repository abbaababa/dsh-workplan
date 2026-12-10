// 结果类型（9.1.0 重写）。
// 本插件内部用「返回值」表达可预期失败，而不是到处抛异常：
// 抛异常会让「模型限流」这种日常事件冒到宿主主流程；Result 强制调用方显式处理失败分支。
export function ok(value) {
    return { ok: true, value };
}
export function fail(error) {
    return { ok: false, error };
}
export function isOk(result) {
    return result.ok;
}
export function isFail(result) {
    return !result.ok;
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
/** 把"可能抛异常的函数"折叠成 Result，异常按失败分类 */
export function attempt(run, classify) {
    try {
        return ok(run());
    }
    catch (error) {
        return fail(classify(error));
    }
}
