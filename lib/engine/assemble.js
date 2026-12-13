// 11.5.0 通用跨格式确定性装订机（0 Token）：
//   - DAG 终端车道自动筛选（已由同包下游车道消费整合的中间切片不再重复叠加）；
//   - HTML 章节与正文重叠去重护栏 + 通用交付物重复/损坏自检（detectDeliverableCorruption）；
//   - 支持 JSON / CSV / HTML / 跨格式（CSV+MD → JSON 无损转码）＋ 智能汇总元键补齐。
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
function looksLikePath(value) {
    return /[\\/]|\.[A-Za-z0-9]{1,8}$/.test(value);
}
function firstFileArtifact(report, fallbackDeliverable) {
    for (const artifact of report?.artifacts ?? []) {
        const path = String(artifact.path ?? '').trim();
        if (path && looksLikePath(path))
            return { ...artifact, path };
    }
    const cleanFallback = String(fallbackDeliverable ?? '').trim();
    if (cleanFallback && looksLikePath(cleanFallback)) {
        return { path: cleanFallback, bytes: null, sha256: null };
    }
    return null;
}
function isPlainObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function deepMergeInto(target, source) {
    for (const [key, value] of Object.entries(source)) {
        const current = target[key];
        if (isPlainObject(current) && isPlainObject(value))
            deepMergeInto(current, value);
        else if (Array.isArray(current) && Array.isArray(value))
            target[key] = [...current, ...value];
        else
            target[key] = value;
    }
    return target;
}
function mergeJsonValues(values) {
    if (values.length === 0)
        return {};
    if (values.every(isPlainObject)) {
        const out = {};
        for (const value of values)
            deepMergeInto(out, value);
        return out;
    }
    if (values.every((value) => Array.isArray(value)))
        return values.flatMap((value) => value);
    return values;
}
function tryParse(text) {
    try {
        return { ok: true, value: JSON.parse(text) };
    }
    catch {
        return { ok: false };
    }
}
function normRelAssemble(raw) {
    return String(raw ?? '')
        .trim()
        .replace(/^["'`]+|["'`]+$/g, '')
        .replace(/\\/g, '/')
        .replace(/^\.\//, '');
}
export function analyzeAssemble(mergeNode, lanes, reports, cwd) {
    // 11.5.0 同包 DAG 终端车道识别：若车道 A 已被同包另一条车道 B 消费（B.dependsOn 含 A.id 或 B.inputs 含 A 产物），
    // 说明 B 已是整合制品，归并只装配终端车道，彻底根除“主报告被重塞双份片段”。
    const consumedLaneIds = new Set();
    const laneOutputs = lanes.map((lane, index) => {
        const outSet = new Set();
        const deliv = normRelAssemble(lane?.deliverable ?? '');
        if (deliv)
            outSet.add(deliv);
        const art = firstFileArtifact(reports[index], lane?.deliverable ?? '');
        if (art?.path) {
            const nArt = normRelAssemble(art.path);
            if (nArt)
                outSet.add(nArt);
        }
        return outSet;
    });
    for (let i = 0; i < lanes.length; i += 1) {
        const laneA = lanes[i];
        if (!laneA)
            continue;
        const outA = laneOutputs[i];
        for (let k = 0; k < lanes.length; k += 1) {
            if (i === k)
                continue;
            const laneB = lanes[k];
            if (!laneB)
                continue;
            if (laneB.dependsOn.includes(laneA.id)) {
                consumedLaneIds.add(laneA.id);
                break;
            }
            const bInputs = new Set(laneB.inputs.map(normRelAssemble).filter(Boolean));
            for (const outPath of outA) {
                if (bInputs.has(outPath)) {
                    consumedLaneIds.add(laneA.id);
                    break;
                }
            }
            if (consumedLaneIds.has(laneA.id))
                break;
        }
    }
    const terminalIndices = lanes
        .map((lane, idx) => (lane && !consumedLaneIds.has(lane.id) ? idx : -1))
        .filter((idx) => idx >= 0);
    const useTerminalSubset = terminalIndices.length > 0 && terminalIndices.length < lanes.length;
    const activeIndices = useTerminalSubset ? terminalIndices : lanes.map((_, idx) => idx);
    const skippedConsumedLanes = useTerminalSubset
        ? lanes.filter((lane) => lane && consumedLaneIds.has(lane.id)).map((lane) => lane.id)
        : [];
    const chunks = [];
    const gaps = [];
    for (const index of activeIndices) {
        const lane = lanes[index];
        const artifact = firstFileArtifact(reports[index], lane?.deliverable ?? '');
        if (!artifact) {
            gaps.push(`车道 ${lane?.id ?? index + 1} 没有可拼接的文件产物`);
            continue;
        }
        const absolute = isAbsolute(artifact.path) ? artifact.path : resolve(cwd, artifact.path);
        if (!existsSync(absolute)) {
            gaps.push(`车道 ${lane?.id ?? index + 1} 产物不存在：${artifact.path}`);
            continue;
        }
        try {
            const text = readFileSync(absolute, 'utf8');
            const parsed = tryParse(text);
            chunks.push({
                lane: lane?.id ?? String(index + 1),
                path: artifact.path,
                bytes: statSync(absolute).size,
                text,
                parsed: parsed.ok,
                ...(parsed.ok ? { value: parsed.value } : {}),
            });
        }
        catch (error) {
            gaps.push(`车道 ${lane?.id ?? index + 1} 产物读取失败：${error instanceof Error ? error.message : String(error)}`);
        }
    }
    const deliverable = String(mergeNode.deliverable ?? '').trim();
    const extMatch = /\.[A-Za-z0-9]{1,8}$/.exec(deliverable);
    const goalText = `${mergeNode.goal} ${mergeNode.acceptance.map((item) => item.text).join(' ')}`;
    const allParsed = chunks.length > 0 && chunks.every((chunk) => chunk.parsed);
    return {
        chunks,
        gaps,
        allJson: allParsed,
        allObjects: allParsed && chunks.every((chunk) => isPlainObject(chunk.value)),
        allArrays: allParsed && chunks.every((chunk) => Array.isArray(chunk.value)),
        anyHtml: chunks.some((chunk) => /<!doctype|<html|<section|<div|<body/i.test(chunk.text.slice(0, 400))),
        deliverableExt: (extMatch?.[0] ?? '').toLowerCase(),
        goalMentionsJson: /json/i.test(goalText),
        ...(skippedConsumedLanes.length > 0 ? { skippedConsumedLanes } : {}),
    };
}
export function planAssemble(analysis, requested) {
    const mode = String(requested ?? 'auto');
    const describe = () => {
        const total = analysis.chunks.length;
        const kinds = analysis.allObjects
            ? '合法 JSON 对象'
            : analysis.allArrays
                ? '合法 JSON 数组'
                : analysis.allJson
                    ? '合法 JSON'
                    : analysis.anyHtml
                        ? 'HTML 文本'
                        : '文本';
        const skipNote = analysis.skippedConsumedLanes && analysis.skippedConsumedLanes.length > 0
            ? `（已跳过已被终端车道吸收的 ${analysis.skippedConsumedLanes.join('、')}）`
            : '';
        return `${total} 个终端产物均为${kinds}${skipNote}`;
    };
    if (mode === 'none') {
        return { mode: 'none', reason: '模型明确指定不装配（车道已直接产出最终文件）', conflict: false, question: '' };
    }
    if (analysis.gaps.length > 0) {
        return { mode: mode === 'json' ? 'json' : 'concat', reason: `有车道产物缺失（${analysis.gaps.length} 处）`, conflict: false, question: '' };
    }
    if (mode === 'csv' || analysis.deliverableExt === '.csv' || analysis.deliverableExt === '.tsv') {
        return {
            mode: 'csv',
            reason: `${describe()}，按列头合并（保留一行表头）`,
            conflict: false,
            question: '',
        };
    }
    if (!analysis.allJson) {
        const expectsJsonFile = analysis.deliverableExt === '.json' || analysis.goalMentionsJson;
        if (mode === 'json' || (mode === 'auto' && expectsJsonFile)) {
            return {
                mode: 'json',
                reason: `${describe()}，将按跨格式 0-Token 确定性转码合并为合法 JSON`,
                conflict: false,
                question: '',
            };
        }
        return { mode: 'concat', reason: `${describe()}，按文本顺序拼接`, conflict: false, question: '' };
    }
    if (mode === 'json' || mode === 'auto') {
        return { mode: 'json', reason: `${describe()}，按 JSON 合并`, conflict: false, question: '' };
    }
    const expectsJsonFile = analysis.deliverableExt === '.json' || analysis.goalMentionsJson;
    if (!expectsJsonFile) {
        return { mode: 'concat', reason: `${describe()}，按模型意见文本拼接`, conflict: false, question: '' };
    }
    return {
        mode: 'json',
        reason: `${describe()} 且最终产物为 JSON，自动采用合法 JSON 合并`,
        conflict: false,
        question: '',
    };
}
const FULL_HTML_DOC = /<!doctype\s+html|<html\b/i;
function pickHtmlShellIndex(chunks) {
    let best = -1;
    let bestScore = -1;
    for (let i = 0; i < chunks.length; i += 1) {
        const chunk = chunks[i];
        if (!FULL_HTML_DOC.test(chunk.text))
            continue;
        const hasSlots = /\bid=["']slot-[^"']+["']/i.test(chunk.text) ? 1 : 0;
        const score = hasSlots * 10_000_000 + chunk.text.length;
        if (score > bestScore) {
            bestScore = score;
            best = i;
        }
    }
    return best;
}
function stripFragmentWrappers(html) {
    const styles = [];
    const scripts = [];
    let rest = html
        .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, (block) => {
        styles.push(block);
        return '';
    })
        .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, (block) => {
        scripts.push(block);
        return '';
    });
    // 若片段意外自带外层壳，提取 body 内部内容避免重复 <html>/<body>
    const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(rest);
    if (bodyMatch) {
        rest = bodyMatch[1] ?? '';
    }
    else {
        rest = rest
            .replace(/<!doctype[^>]*>/gi, '')
            .replace(/<\/?(?:html|head|body)\b[^>]*>/gi, '');
    }
    return { styles, scripts, body: rest.trim() };
}
function slotCandidateIds(fragmentPath, fragmentBody) {
    const text = `${fragmentPath} ${fragmentBody.slice(0, 240)}`.toLowerCase();
    const ids = [];
    if (/scenario|base|optimistic|pessimistic|情景|走势/.test(text))
        ids.push('slot-scenarios');
    if (/trigger|condition|触发/.test(text))
        ids.push('slot-triggers');
    if (/risk|风险/.test(text))
        ids.push('slot-risks');
    if (/gap|缺口|数据不足/.test(text))
        ids.push('slot-gaps');
    if (/glossary|term|术语|名词/.test(text))
        ids.push('slot-glossary');
    if (/assumption|假设|不确定/.test(text))
        ids.push('slot-assumptions');
    return ids;
}
function injectIntoSlot(shell, slotId, content) {
    const escapedId = slotId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // 匹配空槽位（仅含注释、空白或空子 placeholder div），保留外层容器标签并替换内部占位符
    const pattern = new RegExp(`(<(?:div|section)\\b[^>]*\\bid=["']${escapedId}["'][^>]*>)([\\s\\S]*?)(<\\/(?:div|section)>)`, 'i');
    const match = pattern.exec(shell);
    if (!match)
        return { html: shell, inserted: false };
    const inner = match[2] ?? '';
    const innerWithoutPlaceholders = inner
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(/<div\b[^>]*>\s*<\/div>/gi, '')
        .trim();
    if (innerWithoutPlaceholders.length > 0)
        return { html: shell, inserted: false };
    const replaced = `${match[1]}\n${content}\n${match[3]}`;
    return {
        html: `${shell.slice(0, match.index)}${replaced}${shell.slice(match.index + match[0].length)}`,
        inserted: true,
    };
}
function stripHtmlTagsCompact(html) {
    return html
        .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
        .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/\s+/g, ' ')
        .trim();
}
function extractNormalizedHtmlHeadings(html, maxTagLevel = 3) {
    const re = maxTagLevel === 2
        ? /<h[1-2]\b[^>]*>([\s\S]*?)<\/h[1-2]>/gi
        : /<h[1-3]\b[^>]*>([\s\S]*?)<\/h[1-3]>/gi;
    const out = [];
    let m;
    while ((m = re.exec(html)) !== null) {
        const clean = stripHtmlTagsCompact(m[1] ?? '').toLowerCase();
        if (clean.length >= 2)
            out.push(clean);
    }
    return out;
}
/**
 * 11.5.0 通用结构损坏自检（0 Token）：
 * - .json：校验严格 JSON 语法合法性；
 * - .html/.htm：拦截多个 <!DOCTYPE>/<html> 外壳或成组主标题高度重复（双份叠装损坏）。
 */
export function detectDeliverableCorruption(filePath, rawText) {
    const cleanPath = String(filePath ?? '').trim().toLowerCase();
    const text = String(rawText ?? '');
    if (!cleanPath || !text.trim())
        return null;
    if (cleanPath.endsWith('.json')) {
        try {
            JSON.parse(text);
            return null;
        }
        catch (error) {
            return `JSON 语法损坏（${filePath}）：${error instanceof Error ? error.message : String(error)}`;
        }
    }
    if (cleanPath.endsWith('.html') || cleanPath.endsWith('.htm')) {
        const doctypeCount = (text.match(/<!doctype\s+html\b/gi) ?? []).length;
        const htmlTagCount = (text.match(/<html\b/gi) ?? []).length;
        if (doctypeCount > 1 || htmlTagCount > 1) {
            return `HTML 结构损坏（${filePath}）：检测到 ${Math.max(doctypeCount, htmlTagCount)} 份 <html> 文档外壳被重复拼接`;
        }
        const majorHeadings = extractNormalizedHtmlHeadings(text, 2).filter((h) => h.length >= 4);
        if (majorHeadings.length >= 4) {
            const counts = new Map();
            for (const h of majorHeadings)
                counts.set(h, (counts.get(h) ?? 0) + 1);
            const totalDistinct = counts.size;
            const duplicatedDistinct = [...counts.values()].filter((c) => c >= 2).length;
            if (duplicatedDistinct >= 2 && duplicatedDistinct / totalDistinct >= 0.5) {
                return `HTML 结构损坏（${filePath}）：${duplicatedDistinct}/${totalDistinct} 组主标题重复出现，疑似整篇内容被二次拼接`;
            }
        }
    }
    return null;
}
/**
 * 智能合并 HTML 文档与片段：
 * 始终以完整 `<!DOCTYPE html>` 外壳为主干，跳过已被外壳内嵌的重叠片段，
 * 再提取各片段 `<style>` 注入 `<head>`，`<script>` 注入 `</body>` 前，HTML 正文按语义槽位或 `</main>`/`</body>` 安全落位，
 * 绝不把 `<style>` 裸拼在 `<!DOCTYPE html>` 之前，也不重复叠装已吸收的片段。
 */
export function assembleHtmlChunks(chunks) {
    const shellIndex = pickHtmlShellIndex(chunks);
    if (shellIndex < 0) {
        return chunks.map((chunk) => chunk.text).join('\n');
    }
    let doc = chunks[shellIndex].text;
    const shellHeadings = new Set(extractNormalizedHtmlHeadings(doc, 3));
    const shellPlain = stripHtmlTagsCompact(doc).toLowerCase();
    const allStyles = [];
    const allScripts = [];
    const unplacedBodies = [];
    for (let i = 0; i < chunks.length; i += 1) {
        if (i === shellIndex)
            continue;
        const chunk = chunks[i];
        const extracted = stripFragmentWrappers(chunk.text);
        if (!extracted.body)
            continue;
        // HTML 章节/正文重叠去重护栏：若外壳已含片段 ≥60% 核心标题或完整特征段，说明终端外壳已内嵌该片段，跳过注入
        const fragHeadings = extractNormalizedHtmlHeadings(extracted.body, 3);
        let matchedHeadings = 0;
        for (const h of fragHeadings) {
            if (shellHeadings.has(h) || shellPlain.includes(h))
                matchedHeadings += 1;
        }
        const headingOverlap = fragHeadings.length > 0 && matchedHeadings / fragHeadings.length >= 0.6;
        const fragPlain = stripHtmlTagsCompact(extracted.body).toLowerCase();
        const leadNeedle = fragPlain.slice(0, Math.min(140, fragPlain.length));
        const textOverlap = leadNeedle.length >= 80 && shellPlain.includes(leadNeedle);
        if (headingOverlap || textOverlap) {
            continue;
        }
        allStyles.push(...extracted.styles);
        allScripts.push(...extracted.scripts);
        let placed = false;
        for (const slotId of slotCandidateIds(chunk.path, extracted.body)) {
            const attempt = injectIntoSlot(doc, slotId, extracted.body);
            if (attempt.inserted) {
                doc = attempt.html;
                placed = true;
                break;
            }
        }
        if (!placed)
            unplacedBodies.push(extracted.body);
    }
    if (allStyles.length > 0) {
        const styleBlock = `${allStyles.join('\n')}\n`;
        if (/<\/head>/i.test(doc)) {
            doc = doc.replace(/<\/head>/i, (tag) => `${styleBlock}${tag}`);
        }
        else if (/<body\b[^>]*>/i.test(doc)) {
            doc = doc.replace(/<body\b[^>]*>/i, (tag) => `${styleBlock}${tag}`);
        }
        else {
            doc = `${styleBlock}${doc}`;
        }
    }
    if (unplacedBodies.length > 0) {
        const bodyBlock = `\n${unplacedBodies.join('\n')}\n`;
        if (/<\/main>/i.test(doc)) {
            doc = doc.replace(/<\/main>/i, (tag) => `${bodyBlock}${tag}`);
        }
        else if (/<\/body>/i.test(doc)) {
            doc = doc.replace(/<\/body>/i, (tag) => `${bodyBlock}${tag}`);
        }
        else {
            doc = `${doc}${bodyBlock}`;
        }
    }
    if (allScripts.length > 0) {
        const scriptBlock = `\n${allScripts.join('\n')}\n`;
        if (/<\/body>/i.test(doc)) {
            doc = doc.replace(/<\/body>/i, (tag) => `${scriptBlock}${tag}`);
        }
        else {
            doc = `${doc}${scriptBlock}`;
        }
    }
    return doc;
}
function coerceCell(raw) {
    const trimmed = raw.trim();
    if (trimmed === 'true')
        return true;
    if (trimmed === 'false')
        return false;
    if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
        const parsed = Number(trimmed);
        if (Number.isFinite(parsed))
            return parsed;
    }
    return raw;
}
/** RFC-4180 兼容 CSV/TSV 解析器（支持带引号逗号与换行，0 Token 转结构化 JSON） */
export function parseDelimitedTable(rawText, delimiter = ',') {
    const text = String(rawText ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim();
    if (!text)
        return null;
    const matrix = [];
    let row = [];
    let cell = '';
    let inQuotes = false;
    for (let i = 0; i < text.length; i += 1) {
        const ch = text[i];
        if (inQuotes) {
            if (ch === '"') {
                if (text[i + 1] === '"') {
                    cell += '"';
                    i += 1;
                }
                else {
                    inQuotes = false;
                }
            }
            else {
                cell += ch;
            }
            continue;
        }
        if (ch === '"') {
            inQuotes = true;
        }
        else if (ch === delimiter) {
            row.push(cell.trim());
            cell = '';
        }
        else if (ch === '\n') {
            row.push(cell.trim());
            if (row.some((item) => item.length > 0))
                matrix.push(row);
            row = [];
            cell = '';
        }
        else {
            cell += ch;
        }
    }
    row.push(cell.trim());
    if (row.some((item) => item.length > 0))
        matrix.push(row);
    if (matrix.length < 1)
        return null;
    const rawHeaders = matrix[0];
    if (rawHeaders.length < 2 && matrix.length < 2)
        return null;
    const headers = rawHeaders.map((h, idx) => h || `col_${idx + 1}`);
    const rows = [];
    for (let r = 1; r < matrix.length; r += 1) {
        const line = matrix[r];
        const obj = {};
        for (let c = 0; c < headers.length; c += 1) {
            obj[headers[c]] = coerceCell(line[c] ?? '');
        }
        rows.push(obj);
    }
    return { headers, rows };
}
function parseMarkdownOrTextChunk(chunk) {
    const lines = chunk.text.replace(/^\uFEFF/, '').split(/\r?\n/);
    const headings = lines
        .map((line) => /^#{1,6}\s+(.+)$/.exec(line.trim())?.[1]?.trim())
        .filter((item) => Boolean(item));
    return {
        format: chunk.path.toLowerCase().endsWith('.md') ? 'markdown' : 'text',
        sourcePath: chunk.path,
        bytes: chunk.bytes,
        ...(headings.length > 0 ? { headings } : {}),
        text: chunk.text,
    };
}
function looksDelimited(chunk) {
    const lower = chunk.path.toLowerCase();
    if (lower.endsWith('.tsv'))
        return '\t';
    if (lower.endsWith('.csv'))
        return ',';
    const firstLine = chunk.text.replace(/^\uFEFF/, '').split(/\r?\n/)[0] ?? '';
    if (firstLine.includes('\t'))
        return '\t';
    if ((firstLine.match(/,/g) ?? []).length >= 1 && /\n/.test(chunk.text.trim()))
        return ',';
    return null;
}
function transcodeChunksToJson(chunks) {
    const lanes = {};
    for (const chunk of chunks) {
        if (chunk.parsed) {
            lanes[chunk.lane] = {
                format: 'json',
                sourcePath: chunk.path,
                bytes: chunk.bytes,
                data: chunk.value,
            };
            continue;
        }
        const delim = looksDelimited(chunk);
        const table = delim ? parseDelimitedTable(chunk.text, delim) : null;
        if (table && table.headers.length >= 2) {
            lanes[chunk.lane] = {
                format: delim === '\t' ? 'tsv' : 'csv',
                sourcePath: chunk.path,
                bytes: chunk.bytes,
                headers: table.headers,
                rowCount: table.rows.length,
                rows: table.rows,
            };
            continue;
        }
        lanes[chunk.lane] = parseMarkdownOrTextChunk(chunk);
    }
    return {
        schema: 'dsh-workplan/assembled-v1',
        assembledAt: new Date().toISOString(),
        laneCount: chunks.length,
        lanes,
    };
}
function enrichMergedJsonMetadata(payload, mergeNode, chunks) {
    const requiredKeys = new Set();
    for (const acc of mergeNode.acceptance ?? []) {
        if (acc.check?.kind === 'json_keys') {
            for (const key of acc.check.keys)
                requiredKeys.add(key);
        }
    }
    if (requiredKeys.has('sources') && !('sources' in payload)) {
        const sources = [];
        const seen = new Set();
        for (const chunk of chunks) {
            if (chunk.path && !seen.has(chunk.path)) {
                seen.add(chunk.path);
                sources.push(chunk.path);
            }
            if (isPlainObject(chunk.value)) {
                for (const key of ['source', 'data_source_note']) {
                    const v = chunk.value[key];
                    if (typeof v === 'string' && v.trim() && !seen.has(v.trim())) {
                        seen.add(v.trim());
                        sources.push(v.trim());
                    }
                }
            }
        }
        if (sources.length > 0)
            payload.sources = sources;
    }
    if (requiredKeys.has('as_of') && !('as_of' in payload)) {
        const dates = [];
        for (const chunk of chunks) {
            if (!isPlainObject(chunk.value))
                continue;
            for (const key of ['as_of', 'date', 'generated_at']) {
                const v = chunk.value[key];
                if (typeof v === 'string' && v.trim())
                    dates.push(v.trim());
            }
        }
        if (dates.length > 0) {
            dates.sort((a, b) => b.localeCompare(a));
            payload.as_of = dates[0];
        }
    }
}
export function writeAssembled(analysis, mergeNode, cwd, mode, reason) {
    const deliverable = String(mergeNode.deliverable ?? '').trim();
    if (mode === 'none' || !deliverable || !looksLikePath(deliverable)) {
        return { ok: true, gaps: [], artifact: null, mode: 'none', reason };
    }
    if (analysis.gaps.length > 0) {
        return { ok: false, gaps: analysis.gaps, artifact: null, mode: 'none', reason };
    }
    if (analysis.chunks.length === 0) {
        return { ok: false, gaps: ['没有可装配的车道产物'], artifact: null, mode: 'none', reason };
    }
    let body;
    if (mode === 'json') {
        const payload = analysis.allJson
            ? mergeJsonValues(analysis.chunks.map((chunk) => chunk.value))
            : transcodeChunksToJson(analysis.chunks);
        if (isPlainObject(payload)) {
            enrichMergedJsonMetadata(payload, mergeNode, analysis.chunks);
        }
        body = `${JSON.stringify(payload, null, 2)}\n`;
    }
    else if (mode === 'csv') {
        const merged = mergeCsv(analysis.chunks);
        if (!merged.ok) {
            return { ok: false, gaps: merged.gaps, artifact: null, mode: 'none', reason };
        }
        body = merged.body;
    }
    else {
        const separator = mergeNode.assemble?.separator ?? '\n';
        const isHtmlTarget = analysis.deliverableExt === '.html' ||
            analysis.deliverableExt === '.htm' ||
            analysis.anyHtml;
        const hasShell = isHtmlTarget && pickHtmlShellIndex(analysis.chunks) >= 0;
        body = hasShell
            ? assembleHtmlChunks(analysis.chunks)
            : analysis.chunks.map((chunk) => chunk.text).join(separator);
    }
    const outAbs = isAbsolute(deliverable) ? deliverable : resolve(cwd, deliverable);
    try {
        mkdirSync(dirname(outAbs), { recursive: true });
        writeFileSync(outAbs, body, 'utf8');
        return { ok: true, gaps: [], artifact: { path: deliverable, bytes: statSync(outAbs).size, sha256: null }, mode, reason };
    }
    catch (error) {
        return {
            ok: false,
            gaps: [`归并装配写文件失败：${error instanceof Error ? error.message : String(error)}`],
            artifact: null,
            mode: 'none',
            reason,
        };
    }
}
function mergeCsv(chunks) {
    const text = (chunk) => String(chunk.text ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim();
    const first = chunks[0];
    if (!first)
        return { ok: false, gaps: ['没有可装配的车道产物'] };
    const firstLines = text(first).split('\n').filter((line) => line.trim().length > 0);
    const header = firstLines[0]?.trim() ?? '';
    if (!header)
        return { ok: false, gaps: [`车道 ${first.lane} 的 CSV 没有表头`] };
    const rows = [];
    const gaps = [];
    for (const chunk of chunks) {
        const lines = text(chunk).split('\n').filter((line) => line.trim().length > 0);
        const chunkHeader = lines[0]?.trim() ?? '';
        if (chunkHeader !== header) {
            gaps.push(`车道 ${chunk.lane} 的 CSV 列头与第一份不一致：${chunkHeader.slice(0, 120)}`);
            continue;
        }
        rows.push(...lines.slice(1));
    }
    if (gaps.length > 0)
        return { ok: false, gaps };
    return { ok: true, body: `${header}\n${rows.join('\n')}\n` };
}
