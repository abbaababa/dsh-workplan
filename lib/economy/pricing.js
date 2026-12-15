/** DeepSeek 官方 2026-12-15 峰值保守价（来源：官方价格页，同影子账快照）。 */
export const DEEPSEEK_PEAK_PRICE = {
    specId: 'deepseek-official-2026-12-15-peak',
    known: true,
    currency: 'USD',
    priceBasis: 'peak-conservative',
    source: 'DeepSeek 官方价格页 https://api-docs.deepseek.com/quick_start/pricing/（2026-12-15 实查；取峰值时段价）',
    capturedAt: '2026-12-15',
    perMillion: {
        inputCacheMiss: 0.3,
        inputCacheHit: 0.006,
        cacheWrite: 0.3,
        output: 1.2,
    },
    note: '缓存写入价未单独公布，保守按未命中输入价；内部推理 token 若已计入 outputTokens 则按输出价；不含媒体/工具费。',
};
/**
 * 未知单价策略保守上界（不是报价，仅用于硬上限/预留，标 estimated=true）：
 * 取高于常见旗舰的单价，确保“不知道价格”时上限仍然可以拦住超支。
 */
export const UNKNOWN_PRICE_UPPER_BOUND = {
    specId: 'unknown-price-conservative-upper-bound',
    known: false,
    currency: 'USD',
    priceBasis: 'conservative-upper-bound',
    source: '策略保守上界（未知模型单价时的硬上限估算，不代表真实报价）',
    capturedAt: 'policy-default-2026-12-15',
    perMillion: {
        inputCacheMiss: 5,
        inputCacheHit: 0.5,
        cacheWrite: 5,
        output: 15,
    },
    platformFeeRate: 0.055,
    perRequestUsd: 0,
    note: '未知单价时用于美元硬上限与预留；必须标为 estimated，不能当实际账单。',
};
/** OpenRouter 平台费（方案 §5.1 口径：约 5.5%）。 */
export const OPENROUTER_PLATFORM_FEE_RATE = 0.055;
const LEARNED_SAMPLE_CAP = 24;
const learnedUsageRegistry = new Map();
function learnedUsageKey(ref) {
    return `${ref.provider ?? ''}|${ref.model ?? ''}`;
}
function normalizeUsageTriple(usage) {
    const clamp = (v) => typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
    return {
        inputTokens: clamp(usage.inputTokens),
        outputTokens: clamp(usage.outputTokens),
        cacheReadTokens: clamp(usage.cacheReadTokens),
    };
}
/** 记录一次真实请求的实测用量（校准样本；样本满 LEARNED_SAMPLE_CAP 后丢最旧）。 */
export function recordObservedUsage(ref, usage) {
    if (!usage)
        return;
    const sample = normalizeUsageTriple(usage);
    if (sample.inputTokens === 0 && sample.outputTokens === 0 && sample.cacheReadTokens === 0)
        return;
    const key = learnedUsageKey(ref);
    const list = learnedUsageRegistry.get(key) ?? [];
    list.push(sample);
    while (list.length > LEARNED_SAMPLE_CAP)
        list.shift();
    learnedUsageRegistry.set(key, list);
}
/** 读取该模型的实测用量画像（均值＋峰值；无样本返回 undefined）。 */
export function getObservedUsageProfile(ref) {
    const list = learnedUsageRegistry.get(learnedUsageKey(ref));
    if (!list || list.length === 0)
        return undefined;
    const n = list.length;
    const sum = list.reduce((acc, s) => ({
        inputTokens: acc.inputTokens + s.inputTokens,
        outputTokens: acc.outputTokens + s.outputTokens,
        cacheReadTokens: acc.cacheReadTokens + s.cacheReadTokens,
    }), { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 });
    return {
        sampleCount: n,
        avg: {
            inputTokens: Math.ceil(sum.inputTokens / n),
            outputTokens: Math.ceil(sum.outputTokens / n),
            cacheReadTokens: Math.ceil(sum.cacheReadTokens / n),
        },
        peak: {
            inputTokens: Math.max(...list.map((s) => s.inputTokens)),
            outputTokens: Math.max(...list.map((s) => s.outputTokens)),
            cacheReadTokens: Math.max(...list.map((s) => s.cacheReadTokens)),
        },
    };
}
/** 测试专用：清空实测用量样本。 */
export function resetLearnedUsageForTest() {
    learnedUsageRegistry.clear();
}
export function resolvePriceSpec(input) {
    const model = (input.model ?? '').toLowerCase();
    if (model.includes('deepseek'))
        return DEEPSEEK_PEAK_PRICE;
    return UNKNOWN_PRICE_UPPER_BOUND;
}
const MILLION = 1_000_000;
function round6(n) {
    return Math.round(n * 1_000_000) / 1_000_000;
}
export function computeUsdCost(usage, spec, extras) {
    const promptTokens = usage.inputTokens + usage.cacheReadTokens;
    let tierIndex;
    let missRate = spec.perMillion.inputCacheMiss ?? 0;
    let hitRate = spec.perMillion.inputCacheHit ?? missRate;
    let cacheWriteRate = spec.perMillion.cacheWrite ?? missRate;
    let outputRate = spec.perMillion.output ?? 0;
    if (spec.longContextTiers && spec.longContextTiers.length > 0) {
        const sorted = [...spec.longContextTiers].sort((a, b) => a.aboveInputTokens - b.aboveInputTokens);
        for (let i = 0; i < sorted.length; i += 1) {
            const tier = sorted[i];
            if (promptTokens > tier.aboveInputTokens) {
                tierIndex = i;
                missRate = tier.inputCacheMiss;
                hitRate = tier.inputCacheHit ?? missRate;
                outputRate = tier.output;
            }
        }
    }
    const inputMissUsd = (usage.inputTokens / MILLION) * missRate;
    const cacheReadUsd = (usage.cacheReadTokens / MILLION) * hitRate;
    const cacheWriteUsd = (usage.cacheWriteTokens / MILLION) * cacheWriteRate;
    const outputUsd = (usage.outputTokens / MILLION) * outputRate;
    const subtotal = inputMissUsd + cacheReadUsd + cacheWriteUsd + outputUsd;
    const platformFeeUsd = subtotal * (spec.platformFeeRate ?? 0);
    const requests = Math.max(0, Math.floor(extras?.requests ?? usage.requests ?? 0));
    const toolCalls = Math.max(0, Math.floor(extras?.toolCalls ?? 0));
    const mediaUnits = Math.max(0, Math.floor(extras?.mediaUnits ?? 0));
    const fixedFeesUsd = (spec.perRequestUsd ?? 0) * requests +
        (spec.perToolCallUsd ?? 0) * toolCalls +
        (spec.perMediaUnitUsd ?? 0) * mediaUnits;
    const total = subtotal + platformFeeUsd + fixedFeesUsd;
    return {
        usd: round6(total),
        specId: spec.specId,
        priceBasis: spec.priceBasis,
        known: spec.known,
        estimated: !spec.known,
        breakdown: {
            inputMissUsd: round6(inputMissUsd),
            cacheReadUsd: round6(cacheReadUsd),
            cacheWriteUsd: round6(cacheWriteUsd),
            outputUsd: round6(outputUsd),
            platformFeeUsd: round6(platformFeeUsd),
            fixedFeesUsd: round6(fixedFeesUsd),
            totalUsd: round6(total),
        },
        ...(tierIndex !== undefined ? { appliedTier: tierIndex } : {}),
        ...(spec.note ? { note: spec.note } : {}),
    };
}
/** 单次“最坏情况”预留用量（可在设置/策略中调整；用于派发/返修/终审前预检）。 */
export const DEFAULT_USD_RESERVE_TOKENS = {
    // 真实重放中发现：一次“定向修补”步骤可连续发出十几到几十次模型请求，
    // 旧预留（约 $0.029）不足以覆盖，导致 1.953 + 实际 0.064 后突破 US$2 上限。
    // 提高单次操作的最坏情况预留（约 19.2 万输入 + 2.4 万输出），宁可提前停也不越线。
    inputTokens: 192_000,
    outputTokens: 24_576,
};
