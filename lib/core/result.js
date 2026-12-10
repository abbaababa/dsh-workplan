// 结果类型（9.1.0 第三次全量重写）。
// 用返回值表达"可预期的失败"：限流、超时、核验不过都是日常事件，
// 不让它们以异常形式冒到宿主主流程，调度器才能按失败码决定重试/暂停/升级。
export function ok(value) {
    return { ok: true, value };
}
export function fail(error) {
    return { ok: false, error };
}
export function isOk(result) {
    return result.ok;
}
/** 失败时取兜底值：只用于"失败了也能继续"的展示层 */
export function unwrapOr(result, fallback) {
    return result.ok ? result.value : fallback;
}
/** 成功值变换，失败原样透传（错误类型不变） */
export function mapResult(result, map) {
    return result.ok ? { ok: true, value: map(result.value) } : result;
}
/** 取失败对象；成功返回 null（便于日志与界面统一处理） */
export function unwrapError(result) {
    return result.ok ? null : result.error;
}
/** 同步执行并分类异常：把 throw 收敛成 Result，绝不漏异常 */
export function attempt(run, classify) {
    try {
        return ok(run());
    }
    catch (error) {
        return fail(classify(error));
    }
}
