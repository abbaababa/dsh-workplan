/**
 * 安全读取可选 Cordis 服务：
 * 在官方 Cordis 运行时必须优先且只调用 `ctx.get(key)`，绝不能在 `ctx.get(key)` 返回
 * `undefined` 时继续触发 `ctx[key]` 属性访问，否则 Cordis Proxy 会直接抛出
 * `CordisError: cannot get property "<key>" without inject`。
 */
export function resolveOptionalService(ctx, key) {
    if (typeof ctx.get === 'function') {
        return ctx.get(key);
    }
    return ctx[key];
}
