import { classifyErrorCode, isTransientErrorCode } from '../core/errors.js';
import { pickUtilityCallEffort, } from '../economy/effort.js';
function posInt(n) {
    return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}
function extractTextFromBlocks(blocks) {
    const parts = [];
    for (const b of blocks) {
        if (b && b.type === 'text' && typeof b.text === 'string') {
            parts.push(String(b.text));
        }
    }
    return parts.join('\n');
}
const modelReasoningCache = new Map();
const REASONING_CACHE_TTL_MS = 60_000;
/**
 * 探测官方 DSH `ctx.llm.resolveModelInfo(provider, model)` 返回的真实支持推理档位集合：
 * 若模型不支持调档（`reasoning === undefined`），返回 `supported: false` 防止发错参数抛错；
 * 若宿主未实现 `resolveModelInfo`（如简化测试环境），返回 `undefined` 沿用默认行为。
 */
export async function queryModelReasoningCapabilities(llm, provider, model, signal) {
    if (!llm || typeof llm.resolveModelInfo !== 'function')
        return undefined;
    const key = `${provider}\0${model}`;
    const cached = modelReasoningCache.get(key);
    if (cached && Date.now() - cached.cachedAt < REASONING_CACHE_TTL_MS) {
        return cached.caps;
    }
    try {
        const info = await llm.resolveModelInfo(provider, model, signal);
        if (!info || typeof info !== 'object')
            return undefined;
        const rawEfforts = info.reasoning?.efforts;
        const efforts = Array.isArray(rawEfforts)
            ? rawEfforts.map((e) => e?.id).filter((id) => typeof id === 'string' && id.length > 0)
            : [];
        const caps = efforts.length > 0
            ? {
                supported: true,
                efforts,
                ...(typeof info.reasoning?.defaultEffort === 'string' && info.reasoning.defaultEffort
                    ? { defaultEffort: info.reasoning.defaultEffort }
                    : {}),
            }
            : { supported: false, efforts: [] };
        modelReasoningCache.set(key, { caps, cachedAt: Date.now() });
        return caps;
    }
    catch {
        return undefined;
    }
}
function cancellableSleep(ms, signal) {
    if (ms <= 0)
        return Promise.resolve();
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(signal.reason ?? new Error('aborted'));
            return;
        }
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        const onAbort = () => {
            clearTimeout(timer);
            reject(signal?.reason ?? new Error('aborted'));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}
async function callOnce(llm, req, effectiveEffort) {
    if (typeof llm.stream === 'function') {
        let text = '';
        let inputTokens = 0;
        let outputTokens = 0;
        let cacheReadTokens = 0;
        let cacheWriteTokens = 0;
        let failureMsg;
        for await (const chunk of llm.stream({
            provider: req.provider,
            model: req.model,
            messages: [{ role: 'user', content: [{ type: 'text', text: req.prompt }] }],
            ...(req.system !== undefined ? { system: req.system } : {}),
            maxTokens: req.maxTokens ?? 4096,
            ...(effectiveEffort !== undefined ? { reasoningEffort: effectiveEffort } : {}),
            ...(req.signal !== undefined ? { signal: req.signal } : {}),
            ...(req.purpose !== undefined ? { purpose: req.purpose } : {}),
        })) {
            if (!chunk || typeof chunk !== 'object')
                continue;
            if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
                text += String(chunk.text);
            }
            else if (chunk.type === 'block-end' && text.length === 0) {
                const blk = chunk.block;
                if (blk && blk.type === 'text' && typeof blk.text === 'string') {
                    text = String(blk.text);
                }
                else if (Array.isArray(blk)) {
                    text = extractTextFromBlocks(blk);
                }
            }
            else if (chunk.type === 'usage' && chunk.usage && typeof chunk.usage === 'object') {
                const u = chunk.usage;
                inputTokens += posInt(u.inputTokens);
                outputTokens += posInt(u.outputTokens);
                cacheReadTokens += posInt(u.cacheReadTokens);
                cacheWriteTokens += posInt(u.cacheWriteTokens);
            }
            else if (chunk.type === 'finish') {
                const reason = chunk.reason;
                if (reason?.kind === 'error' || reason?.kind === 'aborted') {
                    const f = reason.failure;
                    const parts = [f?.status ? `HTTP ${f.status}` : '', f?.code ?? '', f?.message ?? ''].filter(Boolean);
                    failureMsg = parts.join(' ') || `llm finish: ${reason.kind}`;
                }
            }
        }
        if (failureMsg) {
            throw new Error(failureMsg);
        }
        return {
            text,
            usage: {
                inputTokens,
                outputTokens,
                cacheReadTokens,
                cacheWriteTokens,
            },
        };
    }
    if (typeof llm.complete === 'function') {
        return await llm.complete({
            provider: req.provider,
            model: req.model,
            prompt: req.prompt,
            ...(req.reasoningEffort !== undefined ? { reasoningEffort: req.reasoningEffort } : {}),
            ...(req.signal !== undefined ? { signal: req.signal } : {}),
        });
    }
    throw new Error('当前宿主未提供可用的模型推理接口');
}
/**
 * 统一适配 DSH 0.3.0-rc.1 `ctx.llm.stream(...)` 与单测中的 `ctx.llm.complete(...)`：
 * 在官方 DSH 运行时里只有 `stream()`，没有 `complete()`；遇到 429/网络抖动自动做温和退避重试。
 */
export async function callLlmText(llm, req) {
    let effectiveEffort = req.reasoningEffort;
    if (req.reasoningEffort !== undefined && typeof llm.resolveModelInfo === 'function') {
        const caps = await queryModelReasoningCapabilities(llm, req.provider, req.model, req.signal);
        if (caps !== undefined) {
            effectiveEffort = pickUtilityCallEffort(req.reasoningEffort, caps);
        }
    }
    const maxRetries = Math.max(0, Math.min(4, Math.floor(req.maxRetries ?? 2)));
    const baseDelayMs = Math.max(0, Math.floor(req.retryBaseDelayMs ?? 2_000));
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        try {
            return await callOnce(llm, req, effectiveEffort);
        }
        catch (error) {
            const code = classifyErrorCode(error);
            if (attempt >= maxRetries || req.signal?.aborted || !isTransientErrorCode(code)) {
                throw error;
            }
            const delayMs = Math.min(8_000, Math.round(baseDelayMs * Math.pow(2, attempt)));
            await cancellableSleep(delayMs, req.signal);
        }
    }
    throw new Error('当前宿主未提供可用的模型推理接口');
}
