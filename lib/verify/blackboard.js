import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
const MAX_SUMMARY_CHARS = 1_200;
const MAX_DIGEST_CHARS = 3_200;
function trimText(text, maxChars) {
    const clean = text.trim();
    if (clean.length <= maxChars)
        return clean;
    return `${clean.slice(0, Math.max(0, maxChars - 16))}…[已按长度精简]`;
}
function uniqueStrings(items) {
    const out = [];
    const seen = new Set();
    for (const item of items) {
        const clean = item.trim();
        if (!clean || seen.has(clean))
            continue;
        seen.add(clean);
        out.push(clean);
    }
    return out;
}
export function appendBlackboard(plan, entry) {
    const normalized = {
        unitId: entry.unitId,
        summary: trimText(entry.summary, MAX_SUMMARY_CHARS),
        files: uniqueStrings(entry.files),
        facts: uniqueStrings(entry.facts).slice(0, 12),
        gaps: uniqueStrings(entry.gaps).slice(0, 8),
        coveredFactorIds: [...new Set(entry.coveredFactorIds)],
        updatedAt: entry.updatedAt,
    };
    const rest = plan.blackboard.filter((b) => b.unitId !== entry.unitId);
    return {
        ...plan,
        blackboard: [...rest, normalized],
        updatedAt: Date.now(),
    };
}
function describeJsonValueCompact(v) {
    if (Array.isArray(v)) {
        const head = v[0];
        if (head && typeof head === 'object' && !Array.isArray(head)) {
            return `array[${v.length}]{${Object.keys(head).slice(0, 7).join(',')}}`;
        }
        if (Array.isArray(head)) {
            return `array[${v.length}][tuple(${head.length})]`;
        }
        return `array[${v.length}]`;
    }
    if (v && typeof v === 'object') {
        return `obj{${Object.keys(v).slice(0, 6).join(',')}}`;
    }
    return typeof v;
}
/**
 * 大文件 0 额度结构透视镜：在本地用程序扫描上游产物 JSON 的顶层字段、数组长度与条目样本键名，
 * 让下游步骤无需调 `read` 把几千行原始数组灌入上下文即可直接写脚本精读。
 */
export function inspectArtifactSchemaDigest(cwd, relPath) {
    try {
        const base = resolve(cwd);
        const full = isAbsolute(relPath) ? resolve(relPath) : resolve(base, relPath);
        if (full !== base && !full.startsWith(`${base}/`) && !full.startsWith(`${base}\\`)) {
            return null;
        }
        if (!existsSync(full))
            return null;
        const st = statSync(full);
        if (!st.isFile() || st.size === 0)
            return null;
        const sizeKb = Math.max(1, Math.ceil(st.size / 1024));
        if (!relPath.toLowerCase().endsWith('.json') || st.size > 2_000_000) {
            return `${relPath} (${sizeKb}KB)`;
        }
        const parsed = JSON.parse(readFileSync(full, 'utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return `${relPath} (${sizeKb}KB JSON)`;
        }
        const entries = Object.entries(parsed).slice(0, 12);
        const parts = entries.map(([k, v]) => `${k}: ${describeJsonValueCompact(v)}`);
        return `${relPath} (${sizeKb}KB JSON 顶层结构) → ${parts.join('; ')}`;
    }
    catch {
        return null;
    }
}
/**
 * 为下游单元生成轻量共享黑板摘要：只传递依赖步骤的关键结论、落盘路径与 0 额度大文件结构透视，
 * 避免把巨型原始文件灌进上下文。
 */
export function renderBlackboardDigest(plan, dependsOn, maxChars = MAX_DIGEST_CHARS) {
    const depSet = new Set(dependsOn);
    const relevant = depSet.size > 0
        ? plan.blackboard.filter((b) => depSet.has(b.unitId))
        : plan.blackboard;
    if (relevant.length === 0)
        return '（尚无前置步骤产出）';
    const blocks = [];
    for (const item of relevant) {
        const jsonDigests = item.files
            .filter((f) => f.toLowerCase().endsWith('.json'))
            .slice(0, 3)
            .map((f) => inspectArtifactSchemaDigest(plan.cwd, f))
            .filter((x) => x !== null);
        const lines = [
            `[${item.unitId}] ${item.summary}`,
            item.files.length > 0 ? `  文件: ${item.files.join(', ')}` : '',
            jsonDigests.length > 0
                ? `  结构透视(脚本按此顶层键精读，大文件勿全文 read): ${jsonDigests.join(' | ')}`
                : '',
            item.facts.length > 0 ? `  核心实证: ${item.facts.slice(0, 5).join('；')}` : '',
            item.gaps.length > 0 ? `  已披露缺口: ${item.gaps.join('；')}` : '',
        ].filter(Boolean);
        blocks.push(lines.join('\n'));
    }
    return trimText(blocks.join('\n\n'), maxChars);
}
/**
 * 通用网页槽位装配器：统一兼容以下四种写法，彻底消灭 v11 硬编码 6 槽位错配：
 *  1) data-slot="name"
 *  2) id="slot-name" 或 id="name"
 *  3) {{slot:name}}
 *  4) <!-- SLOT:name -->
 */
export function assembleTemplateSlots(template, fragmentsBySlot) {
    let result = template;
    const filled = new Set();
    for (const [slotName, fragment] of Object.entries(fragmentsBySlot)) {
        const escaped = slotName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        let replaced = false;
        const dataSlotRe = new RegExp(`(<([a-z0-9-]+)[^>]*\\bdata-slot=["']${escaped}["'][^>]*>)[\\s\\S]*?(<\\/\\2>)`, 'gi');
        const nextData = result.replace(dataSlotRe, (_m, open, _tag, close) => {
            replaced = true;
            return `${open}\n${fragment}\n${close}`;
        });
        result = nextData;
        const idSlotRe = new RegExp(`(<([a-z0-9-]+)[^>]*\\bid=["'](?:slot-)?${escaped}["'][^>]*>)[\\s\\S]*?(<\\/\\2>)`, 'gi');
        const nextId = result.replace(idSlotRe, (_m, open, _tag, close) => {
            replaced = true;
            return `${open}\n${fragment}\n${close}`;
        });
        result = nextId;
        const mustacheRe = new RegExp(`\\{\\{\\s*slot:${escaped}\\s*\\}\\}`, 'g');
        const nextMustache = result.replace(mustacheRe, () => {
            replaced = true;
            return fragment;
        });
        result = nextMustache;
        const commentRe = new RegExp(`<!--\\s*SLOT:${escaped}\\s*-->`, 'g');
        const nextComment = result.replace(commentRe, () => {
            replaced = true;
            return fragment;
        });
        result = nextComment;
        if (replaced)
            filled.add(slotName);
    }
    const missingSlots = Object.keys(fragmentsBySlot).filter((name) => !filled.has(name));
    return {
        html: result,
        filledSlots: [...filled],
        missingSlots,
    };
}
export function mergeJsonArtifacts(base, incoming, requiredKeys = []) {
    const merged = { ...base };
    const conflicts = [];
    for (const [key, value] of Object.entries(incoming)) {
        if (value === undefined)
            continue;
        const prev = merged[key];
        if (prev !== undefined &&
            prev !== null &&
            typeof prev === 'object' &&
            !Array.isArray(prev) &&
            typeof value === 'object' &&
            !Array.isArray(value)) {
            const sub = mergeJsonArtifacts(prev, value);
            merged[key] = sub.merged;
            for (const c of sub.conflicts)
                conflicts.push(`${key}.${c}`);
        }
        else if (Array.isArray(prev) &&
            Array.isArray(value)) {
            merged[key] = [...prev, ...value];
        }
        else {
            if (prev !== undefined && JSON.stringify(prev) !== JSON.stringify(value)) {
                conflicts.push(key);
            }
            merged[key] = value;
        }
    }
    const missingKeys = requiredKeys.filter((k) => {
        const parts = k.split('.');
        let cur = merged;
        for (const part of parts) {
            if (!cur || typeof cur !== 'object')
                return true;
            cur = cur[part];
        }
        return cur === undefined;
    });
    return { merged, conflicts, missingKeys };
}
