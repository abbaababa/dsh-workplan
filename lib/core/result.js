// 结果类型（兼容层源码重写，契约不变）。
//
// 用返回值表达"可预期的失败"：限流、超时、核验不过都是日常事件，
// 不该以异常形式冒到宿主主流程；调度器才能按失败码决定重试、暂停还是升级。
//
// 约定：
//   - 成功分支必有 value，失败分支必有 error，两个分支绝不互相携带对方字段；
//   - 用 ok 布尔值做判别键，类型收窄与运行时判断走同一条路，不会出现"看着是成功、跑起来是失败"。
export function ok(value) {
    return { ok: true, value };
}
export function fail(error) {
    return { ok: false, error };
}
/** 成功判定：同时把类型收窄成"有 value" */
export function isOk(result) {
    return result.ok === true;
}
/** 失败时取兜底值：只用于"失败了也能继续"的展示层 */
export function unwrapOr(result, fallback) {
    return result.ok ? result.value : fallback;
}
/** 只变换成功值；失败原样透传，错误类型保持不变 */
export function mapResult(result, transform) {
    return result.ok ? { ok: true, value: transform(result.value) } : result;
}
/** 取失败对象；成功返回 null，便于日志与界面统一处理 */
export function unwrapError(result) {
    return result.ok ? null : result.error;
}
/** 同步执行并分类异常：把 throw 收敛成 Result，绝不让异常漏出去 */
export function attempt(run, classify) {
    try {
        return ok(run());
    }
    catch (error) {
        return fail(classify(error));
    }
}
