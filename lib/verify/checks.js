import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
export function normalizeCharsBounds(minRaw, maxRaw) {
    const min = typeof minRaw === 'number' && Number.isFinite(minRaw) && minRaw > 0
        ? Math.floor(minRaw)
        : 100;
    // 彻底修复 v11 的 `min === max` 致命 bug：未传上限时绝不用 min 填充 max。
    if (typeof maxRaw !== 'number' || !Number.isFinite(maxRaw) || maxRaw <= 0) {
        return { min };
    }
    const max = Math.floor(maxRaw);
    if (max < min)
        return { min };
    return { min, max };
}
function safeWorkspacePath(cwd, relOrAbs) {
    const base = resolve(cwd);
    const full = isAbsolute(relOrAbs) ? resolve(relOrAbs) : resolve(base, relOrAbs);
    if (full !== base && !full.startsWith(`${base}/`) && !full.startsWith(`${base}\\`)) {
        return null;
    }
    return full;
}
function getByDotPath(obj, dotPath) {
    if (!obj || typeof obj !== 'object')
        return undefined;
    let current = obj;
    for (const part of dotPath.split('.')) {
        if (!current || typeof current !== 'object')
            return undefined;
        current = current[part];
    }
    return current;
}
function visibleCharCount(text) {
    return text.replace(/\s+/g, '').length;
}
export function findEmptySlots(content) {
    const found = [];
    const dataSlotRe = /<([a-z0-9-]+)[^>]*\bdata-slot=["']([^"']+)["'][^>]*>([\s\S]*?)<\/\1>/gi;
    let m;
    while ((m = dataSlotRe.exec(content)) !== null) {
        const slotName = m[2] ?? '';
        const inner = (m[3] ?? '').replace(/<[^>]+>/g, '').trim();
        if (inner.length === 0)
            found.push(`data-slot="${slotName}" 内容为空`);
    }
    const idSlotRe = /<([a-z0-9-]+)[^>]*\bid=["'](slot-[^"']+)["'][^>]*>([\s\S]*?)<\/\1>/gi;
    while ((m = idSlotRe.exec(content)) !== null) {
        const idName = m[2] ?? '';
        const inner = (m[3] ?? '').replace(/<[^>]+>/g, '').trim();
        if (inner.length === 0)
            found.push(`id="${idName}" 内容为空`);
    }
    const mustacheRe = /\{\{\s*slot:([a-zA-Z0-9_.-]+)\s*\}\}/g;
    while ((m = mustacheRe.exec(content)) !== null) {
        found.push(`占位符 {{slot:${m[1]}}} 未填充`);
    }
    const commentSlotRe = /<!--\s*SLOT:([a-zA-Z0-9_.-]+)\s*-->/g;
    while ((m = commentSlotRe.exec(content)) !== null) {
        found.push(`注释占位符 SLOT:${m[1]} 未替换`);
    }
    return found;
}
export function computeOutputsFingerprint(cwd, outputs) {
    if (outputs.length === 0)
        return null;
    const hash = createHash('sha256');
    for (const rel of outputs) {
        const abs = safeWorkspacePath(cwd, rel);
        if (!abs || !existsSync(abs))
            return null;
        try {
            const st = statSync(abs);
            if (!st.isFile() || st.size === 0)
                return null;
            hash.update(rel);
            hash.update('\0');
            hash.update(readFileSync(abs, 'utf8'));
            hash.update('\n');
        }
        catch {
            return null;
        }
    }
    return hash.digest('hex');
}
export function checkDeliverableCleanliness(relPath, content) {
    const issues = [];
    const visibleText = content
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/```[\s\S]*?```/g, ' ');
    const jargonPatterns = [
        /\bworkplan\/[a-zA-Z0-9_./-]+\b/g,
        /\braw_u[1-9]\d*\b/g,
        /\b(?:facts|market_data|quant_output|catalysts|final_synthesis)\.json\b/g,
        /\badjustment_notes\b/g,
        /\bU[1-9]\d?\s*(?:蒙特卡洛|事件日历|采集|精算|合成|步骤|子任务|[:：])/g,
        /\bseed\s*=\s*\d{6,}\b/gi,
    ];
    const samples = new Set();
    for (const pat of jargonPatterns) {
        let m;
        while ((m = pat.exec(visibleText)) !== null) {
            samples.add(m[0].trim());
            if (samples.size >= 6)
                break;
        }
    }
    if (samples.size > 0) {
        issues.push(`${relPath} 面向最终读者的正文中混入了内部工程代号或中间文件名（如 ${[...samples].slice(0, 4).join('、')}），请改写为普通读者看得懂的大白话`);
    }
    if (relPath.toLowerCase().endsWith('.html')) {
        for (const tag of ['html', 'head', 'body', 'style']) {
            const openCount = (content.match(new RegExp(`<${tag}(?=[\\s>])`, 'gi')) ?? []).length;
            const closeCount = (content.match(new RegExp(`</${tag}\\s*>`, 'gi')) ?? []).length;
            if (openCount !== closeCount) {
                issues.push(`${relPath} 的 <${tag}> 标签未配对闭合（开启 ${openCount} 处，闭合 ${closeCount} 处）`);
            }
        }
        const styleBlocks = [];
        const styleRe = /<style[^>]*>([\s\S]*?)<\/style>/gi;
        let sm;
        while ((sm = styleRe.exec(content)) !== null) {
            styleBlocks.push(sm[1] ?? '');
        }
        const hasExternalCss = /<link[^>]+rel=["']?stylesheet/i.test(content);
        if (styleBlocks.length > 0 && !hasExternalCss) {
            const combinedCss = styleBlocks.join('\n');
            for (const cls of ['visually-hidden', 'sr-only', 'screen-reader-only', 'u-hidden']) {
                if (new RegExp(`class=["'][^"']*\\b${cls}\\b[^"']*["']`, 'i').test(content) &&
                    !new RegExp(`\\.${cls}\\b`, 'i').test(combinedCss)) {
                    issues.push(`${relPath} 使用了 class="${cls}" 但 <style> 中漏写了 .${cls} 样式定义，会导致页面露出未隐藏的裸文字`);
                }
            }
        }
    }
    return issues;
}
export function runDeterministicChecks(cwd, rules, factors = [], disclosedGapFactorIds = new Set()) {
    const gaps = [];
    let passedCount = 0;
    for (const rule of rules) {
        const abs = safeWorkspacePath(cwd, rule.path);
        if (!abs) {
            gaps.push(`文件路径超出当前工作目录范围：${rule.path}`);
            continue;
        }
        if (rule.kind === 'file_exists') {
            if (!existsSync(abs) || !statSync(abs).isFile() || statSync(abs).size === 0) {
                gaps.push(`缺少文件或文件为空：${rule.path}`);
            }
            else {
                passedCount += 1;
            }
            continue;
        }
        if (!existsSync(abs) || !statSync(abs).isFile()) {
            gaps.push(`待检查的文件不存在：${rule.path}`);
            continue;
        }
        const content = readFileSync(abs, 'utf8');
        switch (rule.kind) {
            case 'json_keys': {
                // 仅对真正的 .json 文件执行 JSON 解析校验，防止误伤 .html / .md 等最终成品
                if (!rule.path.toLowerCase().endsWith('.json')) {
                    passedCount += 1;
                    break;
                }
                let parsed;
                try {
                    parsed = JSON.parse(content);
                }
                catch {
                    gaps.push(`${rule.path} 不是有效的结构化数据文件`);
                    break;
                }
                const missing = rule.requiredKeys.filter((k) => getByDotPath(parsed, k) === undefined);
                if (missing.length > 0) {
                    let nestedHint = '';
                    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                        const rec = parsed;
                        for (const wrapperKey of ['contract', 'data', 'result', 'output', 'payload']) {
                            const sub = rec[wrapperKey];
                            if (sub && typeof sub === 'object' && !Array.isArray(sub)) {
                                const hit = missing.some((k) => getByDotPath(sub, k) !== undefined);
                                if (hit) {
                                    nestedHint = `（检测到被误包在 "${wrapperKey}" 子对象内，请直接提升到 JSON 最外层顶层）`;
                                    break;
                                }
                            }
                        }
                    }
                    gaps.push(`${rule.path} 缺少${nestedHint ? '最外层顶层' : '约定'}字段：${missing.join('、')}${nestedHint}`);
                }
                else {
                    passedCount += 1;
                }
                break;
            }
            case 'chars': {
                const bounds = normalizeCharsBounds(rule.min, rule.max);
                const count = visibleCharCount(content);
                if (count < bounds.min) {
                    gaps.push(`${rule.path} 有效字数只有 ${count} 字，少于最低要求 ${bounds.min} 字`);
                }
                else if (bounds.max !== undefined && count > bounds.max) {
                    gaps.push(`${rule.path} 有效字数为 ${count} 字，超过了约定上限 ${bounds.max} 字`);
                }
                else {
                    passedCount += 1;
                }
                break;
            }
            case 'no_empty_slots': {
                const empties = findEmptySlots(content);
                if (empties.length > 0) {
                    gaps.push(`${rule.path} 存在空白模块未填充：${empties.slice(0, 4).join('；')}`);
                }
                else {
                    passedCount += 1;
                }
                break;
            }
            case 'deliverable_clean': {
                const cleanIssues = checkDeliverableCleanliness(rule.path, content);
                if (cleanIssues.length > 0) {
                    gaps.push(...cleanIssues);
                }
                else {
                    passedCount += 1;
                }
                break;
            }
            case 'evidence_coverage': {
                const lowerContent = content.toLowerCase();
                const factorById = new Map(factors.map((f) => [f.id, f]));
                const uncovered = [];
                for (const fid of rule.requiredFactorIds) {
                    if (disclosedGapFactorIds.has(fid))
                        continue;
                    const factor = factorById.get(fid);
                    if (!factor)
                        continue;
                    const idHit = lowerContent.includes(fid.toLowerCase());
                    const titlePrefix = factor.title.slice(0, Math.min(8, factor.title.length)).toLowerCase();
                    const titleHit = titlePrefix.length >= 2 && lowerContent.includes(titlePrefix);
                    if (!idHit && !titleHit) {
                        uncovered.push(factor.title);
                    }
                }
                if (uncovered.length > 0) {
                    gaps.push(`${rule.path} 尚未覆盖以下关键分析维度：${uncovered.join('、')}`);
                }
                else {
                    passedCount += 1;
                }
                break;
            }
            case 'must_include': {
                const missingPatterns = rule.patterns.filter((p) => !content.includes(p));
                if (missingPatterns.length > 0) {
                    gaps.push(`${rule.path} 缺少必要内容片段：${missingPatterns.slice(0, 4).join('、')}`);
                }
                else {
                    passedCount += 1;
                }
                break;
            }
        }
    }
    return {
        passed: gaps.length === 0,
        passedCount,
        totalCount: rules.length,
        gaps,
        checkedAt: Date.now(),
    };
}
