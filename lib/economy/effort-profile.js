const QWEN_38_PROFILE = {
    acceptedEfforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'none'],
    effectiveEfforts: ['low', 'medium', 'xhigh'],
    fold: {
        minimal: 'low',
        low: 'low',
        medium: 'medium',
        high: 'xhigh',
        xhigh: 'xhigh',
        max: 'xhigh',
        none: 'off',
    },
    defaultEffort: 'xhigh',
    canDisable: true,
    source: 'Alibaba Cloud Model Studio — Deep thinking / OpenAI-compatible Chat（页面标注 2026-12-15 更新，2026-12-17 读取）',
    capturedAt: '2026-12-17',
    scope: 'Qwen3.8 系（max/flash/27b 等）、qwen3.8-omni-flash 与 qwen3.6-flash；不外推到其它 Qwen 代次',
};
const DEEPSEEK_DIRECT_PROFILE = {
    acceptedEfforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    effectiveEfforts: ['low', 'high', 'max'],
    fold: {
        minimal: 'low',
        low: 'low',
        medium: 'high',
        high: 'high',
        xhigh: 'high',
        max: 'max',
    },
    defaultEffort: 'high',
    source: 'DeepSeek API Docs — Thinking Mode（2026-12-17 读取）',
    capturedAt: '2026-12-17',
    scope: 'DeepSeek 官方直连接口；OpenRouter 等网关路由可能按自己的模型说明折叠，不能直接套用',
};
function hostOf(baseURL) {
    if (!baseURL)
        return undefined;
    try {
        return new URL(baseURL).hostname.toLowerCase();
    }
    catch {
        return undefined;
    }
}
/** 只在能确定“模型 + 路由”来源时返回档案；未核实的一律未知。 */
export function findKnownEffortProfile(params) {
    const host = hostOf(params.baseURL);
    if (!host)
        return undefined;
    const model = params.model.trim().toLowerCase();
    if (!model)
        return undefined;
    if (host.endsWith('dashscope.aliyuncs.com') || host.endsWith('dashscope-intl.aliyuncs.com')) {
        if (/qwen3\.8(?:-|$)/.test(model) || /qwen3\.6-flash/.test(model))
            return QWEN_38_PROFILE;
        return undefined;
    }
    if (host === 'api.deepseek.com' || host.endsWith('.deepseek.com')) {
        if (model.includes('deepseek'))
            return DEEPSEEK_DIRECT_PROFILE;
        return undefined;
    }
    return undefined;
}
