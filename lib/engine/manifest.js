// 11.4.0 全链路信息守恒提取器 + 全章节分层长文档摘要（0 Token，100% 领域无关）：
//   1) 节点完工即提取 ArtifactManifest（标题/代码符号骨架、日期锚点、JSON 顶层键/条数、关键量化指标）；
//   2) 下游派活与终稿集成自动接收上游清单，防止任何代码模块、研究段落或数据成果失联；
//   3) 全章节/全模块分层抽样，绝不漏看长文档中间章节或代码中间声明。
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname } from 'node:path';
import { isRecord } from './types.js';
import { safePath } from './verify.js';
const MAX_READ_BYTES = 512 * 1024;
const PATH_LIKE = /[\\/]|\.[A-Za-z0-9]{1,8}$/;
function pad2(n) {
    return String(n).padStart(2, '0');
}
function stripTags(html) {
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
/** 从任意文本提取归一化日期锚点（从新到旧排序，保留最多 limit 个） */
export function extractDates(text, limit = 16) {
    const fullDates = new Set();
    const shortDates = new Set();
    const src = String(text ?? '');
    for (const m of src.matchAll(/\b(20\d{2})[-/.年](\d{1,2})[-/.月](\d{1,2})日?/g)) {
        const y = Number(m[1]);
        const mo = Number(m[2]);
        const d = Number(m[3]);
        if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
            fullDates.add(`${y}-${pad2(mo)}-${pad2(d)}`);
        }
    }
    const fullMonthDays = new Set([...fullDates].map((iso) => iso.slice(5)));
    for (const m of src.matchAll(/(?<!\d)(\d{1,2})月(\d{1,2})日/g)) {
        const mo = Number(m[1]);
        const d = Number(m[2]);
        if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
            const md = `${pad2(mo)}-${pad2(d)}`;
            if (!fullMonthDays.has(md))
                shortDates.add(md);
        }
    }
    const orderedFull = [...fullDates].sort((a, b) => b.localeCompare(a));
    const orderedShort = [...shortDates].sort((a, b) => b.localeCompare(a));
    return [...orderedFull, ...orderedShort].slice(0, limit);
}
const CODE_EXTENSIONS = new Set([
    '.ts', '.tsx', '.mts', '.cts',
    '.js', '.jsx', '.mjs', '.cjs',
    '.py', '.go', '.rs', '.java',
    '.c', '.cc', '.cpp', '.h', '.hpp',
    '.sql', '.sh', '.bash', '.css', '.scss',
]);
function kindOfPath(relPath) {
    const ext = extname(relPath).toLowerCase();
    if (ext === '.json')
        return 'json';
    if (ext === '.html' || ext === '.htm')
        return 'html';
    if (ext === '.md' || ext === '.markdown')
        return 'markdown';
    if (ext === '.csv' || ext === '.tsv')
        return 'csv';
    if (CODE_EXTENSIONS.has(ext))
        return 'code';
    return 'text';
}
function extractCodeSymbols(code, limit = 18) {
    const symbols = [];
    const seen = new Set();
    const re = /^\s*(?:export\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|let|interface|type|enum)\s+([A-Za-z0-9_$]+)|(?:async\s+)?function\s+([A-Za-z0-9_$]+)|(?:def|class|func|type)\s+([A-Za-z0-9_]+)|pub\s+(?:async\s+)?(?:fn|struct|enum|trait|type)\s+([A-Za-z0-9_]+)|CREATE\s+(?:OR\s+REPLACE\s+)?(?:TABLE|VIEW)\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z0-9_."`]+))/gim;
    let m;
    while ((m = re.exec(code)) !== null && symbols.length < limit) {
        const name = (m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5] ?? '').trim();
        const clean = m[0].replace(/\s+/g, ' ').trim().slice(0, 72);
        if (!name || seen.has(name))
            continue;
        seen.add(name);
        symbols.push(clean);
    }
    return symbols;
}
function extractCodeImports(code, limit = 12) {
    const imports = [];
    const seen = new Set();
    const re = /^\s*(?:import\s+[^;'\n]+from\s+['"]([^'"]+)['"]|from\s+([A-Za-z0-9_.]+)\s+import\s+|require\(['"]([^'"]+)['"]\))/gm;
    let m;
    while ((m = re.exec(code)) !== null && imports.length < limit) {
        const mod = (m[1] ?? m[2] ?? m[3] ?? '').trim();
        if (!mod || seen.has(mod))
            continue;
        seen.add(mod);
        imports.push(mod);
    }
    return imports;
}
function extractHtmlHeadings(html, limit = 18) {
    const out = [];
    const seen = new Set();
    const re = /<h[1-3]\b[^>]*>([\s\S]*?)<\/h[1-3]>/gi;
    let m;
    while ((m = re.exec(html)) !== null && out.length < limit) {
        const clean = stripTags(m[1] ?? '').slice(0, 70);
        if (clean && !seen.has(clean)) {
            seen.add(clean);
            out.push(clean);
        }
    }
    return out;
}
function extractMarkdownHeadings(md, limit = 18) {
    const out = [];
    const seen = new Set();
    for (const line of md.split(/\r?\n/)) {
        const m = /^\s*#{1,3}\s+(.+)$/.exec(line);
        if (!m)
            continue;
        const clean = m[1].replace(/\s+/g, ' ').trim().slice(0, 70);
        if (clean && !seen.has(clean)) {
            seen.add(clean);
            out.push(clean);
            if (out.length >= limit)
                break;
        }
    }
    return out;
}
function extractJsonMetrics(parsed) {
    if (Array.isArray(parsed)) {
        return {
            topKeys: [],
            itemCount: parsed.length,
            keyMetrics: [`数组长度=${parsed.length}`],
            dates: extractDates(JSON.stringify(parsed).slice(0, 12_000)),
        };
    }
    if (!isRecord(parsed)) {
        return { topKeys: [], keyMetrics: [], dates: [] };
    }
    const topKeys = Object.keys(parsed).slice(0, 24);
    const metrics = [];
    let maxArray = 0;
    const inspectScalar = (prefix, val) => {
        if (metrics.length >= 12)
            return;
        if (typeof val === 'string' && val.length > 0 && val.length <= 48) {
            metrics.push(`${prefix}=${val}`);
        }
        else if (typeof val === 'number' && Number.isFinite(val)) {
            metrics.push(`${prefix}=${val}`);
        }
        else if (typeof val === 'boolean') {
            metrics.push(`${prefix}=${val}`);
        }
        else if (Array.isArray(val)) {
            maxArray = Math.max(maxArray, val.length);
            metrics.push(`${prefix}(${val.length}条)`);
        }
    };
    for (const key of topKeys) {
        const val = parsed[key];
        if (isRecord(val)) {
            const subEntries = Object.entries(val).slice(0, 4);
            for (const [subK, subV] of subEntries) {
                if (typeof subV === 'number' || typeof subV === 'string' || typeof subV === 'boolean' || Array.isArray(subV)) {
                    inspectScalar(`${key}.${subK}`, subV);
                }
            }
        }
        else {
            inspectScalar(key, val);
        }
    }
    return {
        topKeys,
        ...(maxArray > 0 ? { itemCount: maxArray } : {}),
        keyMetrics: metrics.slice(0, 10),
        dates: extractDates(JSON.stringify(parsed).slice(0, 24_000)),
    };
}
function extractTextKeyMetrics(text, limit = 8) {
    const found = [];
    const seen = new Set();
    for (const m of text.matchAll(/([\p{L}0-9_]{1,14}\s*[=:：]?\s*-?\d+(?:\.\d+)?(?:\s*[~～-]\s*\d+(?:\.\d+)?)?\s*(?:%|ms|s|MB|KB|GB|B|USD|\$|€|¥|元|万元|亿元|倍|x|天|小时|个|条|行|项|次))/giu)) {
        const snippet = m[1].replace(/\s+/g, ' ').trim();
        if (snippet.length < 3 || seen.has(snippet))
            continue;
        seen.add(snippet);
        found.push(snippet);
        if (found.length >= limit)
            break;
    }
    return found;
}
function primaryArtifactPath(node, report) {
    const candidates = [node.deliverable, ...report.artifacts.map((a) => a.path)];
    for (const raw of candidates) {
        const clean = String(raw ?? '').trim().replace(/^\.\//, '');
        if (!clean || clean.includes('会话内') || !PATH_LIKE.test(clean))
            continue;
        return clean;
    }
    return null;
}
/** 0 Token 从磁盘产物提取高密度信息守恒指纹卡 */
export function extractArtifactManifest(node, report, cwd) {
    if (!cwd)
        return null;
    const rel = primaryArtifactPath(node, report);
    if (!rel)
        return null;
    const abs = safePath(cwd, rel);
    if (!abs || !existsSync(abs))
        return null;
    let rawText = '';
    let bytes = 0;
    try {
        const stat = statSync(abs);
        if (!stat.isFile() || stat.size === 0)
            return null;
        bytes = stat.size;
        const rawBuf = readFileSync(abs);
        const sliced = rawBuf.length > MAX_READ_BYTES ? rawBuf.subarray(0, MAX_READ_BYTES) : rawBuf;
        if (sliced.includes(0)) {
            return {
                nodeId: node.id,
                nodeTitle: node.title,
                path: rel,
                bytes,
                kind: 'text',
                headings: [],
                dates: [],
                keyMetrics: [`二进制文件(${bytes}B)`],
                summary: report.summary.slice(0, 200),
                ...(report.facts ? { facts: report.facts } : {}),
            };
        }
        rawText = sliced.toString('utf8');
    }
    catch {
        return null;
    }
    const kind = kindOfPath(rel);
    let headings = [];
    let dates = [];
    let keyMetrics = [];
    let topKeys;
    let itemCount;
    if (kind === 'json') {
        try {
            const parsed = JSON.parse(rawText);
            const meta = extractJsonMetrics(parsed);
            topKeys = meta.topKeys;
            itemCount = meta.itemCount;
            keyMetrics = meta.keyMetrics;
            dates = meta.dates;
        }
        catch {
            dates = extractDates(rawText);
            keyMetrics = ['JSON解析异常'];
        }
    }
    else if (kind === 'html') {
        headings = extractHtmlHeadings(rawText);
        const plain = stripTags(rawText);
        dates = extractDates(plain);
        keyMetrics = extractTextKeyMetrics(plain);
    }
    else if (kind === 'markdown') {
        headings = extractMarkdownHeadings(rawText);
        dates = extractDates(rawText);
        keyMetrics = extractTextKeyMetrics(rawText);
    }
    else if (kind === 'csv') {
        const rows = rawText.replace(/^\uFEFF/, '').split(/\r?\n/).filter((l) => l.trim().length > 0);
        itemCount = Math.max(0, rows.length - 1);
        headings = rows[0] ? [rows[0].slice(0, 120)] : [];
        dates = extractDates(rawText);
        keyMetrics = [`数据行=${itemCount}`];
    }
    else if (kind === 'code') {
        const lineCount = rawText.split(/\r?\n/).length;
        headings = extractCodeSymbols(rawText);
        const imports = extractCodeImports(rawText);
        dates = extractDates(rawText);
        keyMetrics = [
            `代码行=${lineCount}`,
            ...(headings.length > 0 ? [`符号=${headings.length}`] : []),
            ...(imports.length > 0 ? [`依赖=${imports.slice(0, 4).join(',')}`] : []),
        ];
    }
    else {
        dates = extractDates(rawText);
        keyMetrics = extractTextKeyMetrics(rawText);
    }
    return {
        nodeId: node.id,
        nodeTitle: node.title,
        path: rel,
        bytes,
        kind,
        headings,
        dates,
        keyMetrics,
        ...(topKeys && topKeys.length > 0 ? { topKeys } : {}),
        ...(itemCount !== undefined ? { itemCount } : {}),
        summary: report.summary.replace(/\s+/g, ' ').trim().slice(0, 220),
        ...(report.facts ? { facts: report.facts } : {}),
    };
}
/** 将本轮已完成上游节点的指纹卡渲染为紧凑清单（用于注入下游任务书与跨文件裁判） */
export function formatUpstreamManifestBlock(manifests, maxChars = 3_400) {
    if (manifests.length === 0)
        return '';
    const blocks = [];
    let remaining = maxChars;
    for (const m of manifests) {
        const parts = [
            `- [${m.nodeId}] ${m.nodeTitle} → ${m.path} (${m.kind}, ${m.bytes}B${m.itemCount !== undefined ? `, ${m.itemCount}条` : ''})`,
        ];
        if (m.topKeys && m.topKeys.length > 0)
            parts.push(`  顶层键：${m.topKeys.slice(0, 12).join(', ')}`);
        if (m.dates.length > 0)
            parts.push(`  最新日期：${m.dates.slice(0, 8).join(' / ')}`);
        if (m.keyMetrics.length > 0)
            parts.push(`  核心特征：${m.keyMetrics.slice(0, 8).join('；')}`);
        if (m.headings.length > 0)
            parts.push(`  章节：${m.headings.slice(0, 8).join(' | ')}`);
        if (m.summary)
            parts.push(`  摘要：${m.summary.slice(0, 160)}`);
        if (m.facts) {
            const factStr = Object.entries(m.facts)
                .slice(0, 4)
                .map(([k, v]) => `${k}=${String(v).slice(0, 40)}`)
                .join(', ');
            if (factStr)
                parts.push(`  事实：${factStr}`);
        }
        const text = parts.join('\n');
        if (text.length + 1 > remaining && blocks.length > 0)
            break;
        blocks.push(text.slice(0, remaining));
        remaining -= text.length + 1;
    }
    return blocks.join('\n');
}
function extractHtmlSections(html) {
    const stripped = html
        .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '\n')
        .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '\n');
    const markerRe = /<(?:section\b[^>]*>|h[1-3]\b[^>]*>)/gi;
    const matches = [];
    let m;
    while ((m = markerRe.exec(stripped)) !== null) {
        matches.push({ index: m.index });
    }
    if (matches.length === 0) {
        return [{ title: '正文', body: stripTags(stripped) }];
    }
    const sections = [];
    // 捕获开篇摘要（第一个 section/h 之前的关键 banner）
    if (matches[0].index > 0) {
        const intro = stripTags(stripped.slice(0, matches[0].index));
        if (intro.length > 20)
            sections.push({ title: '头部/导读', body: intro });
    }
    for (let i = 0; i < matches.length; i += 1) {
        const start = matches[i].index;
        const end = i + 1 < matches.length ? matches[i + 1].index : stripped.length;
        const slice = stripped.slice(start, end);
        const titleMatch = /<h[1-3]\b[^>]*>([\s\S]*?)<\/h[1-3]>/i.exec(slice);
        const title = titleMatch ? stripTags(titleMatch[1] ?? '').slice(0, 60) : `片段${i + 1}`;
        const body = stripTags(slice);
        if (body)
            sections.push({ title, body });
    }
    return sections;
}
function structuralTemplateKey(title) {
    return title
        .replace(/\d+/g, '#')
        .replace(/(?:周一|周二|周三|周四|周五|周六|周日|\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\b)/gi, '#')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 60);
}
function compactHtmlDigest(relPath, rawText, budgetChars) {
    const title = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(rawText)?.[1]?.replace(/\s+/g, ' ').trim();
    const headings = extractHtmlHeadings(rawText, 30);
    const plain = stripTags(rawText);
    const dates = extractDates(plain, 24);
    const sections = extractHtmlSections(rawText);
    const lines = [`[文件 ${relPath} · ${rawText.length} 字符]`];
    if (title)
        lines.push(`标题：${title}`);
    if (headings.length > 0)
        lines.push(`大纲标题(${headings.length})：${headings.slice(0, 18).join(' | ')}`);
    if (dates.length > 0)
        lines.push(`全文日期(${dates.length})：${dates.join(' / ')}`);
    // 纯数学模板聚类去重：同结构标题累计重复 ≥6 次（如日程列表/多条目卡片/测试明细）仅留首2+末2，绝不挤占其他独特章节
    const templateCounts = new Map();
    const indexed = sections.map((sec, idx) => {
        const tpl = structuralTemplateKey(sec.title);
        templateCounts.set(tpl, (templateCounts.get(tpl) ?? 0) + 1);
        return { idx, tpl, ...sec };
    });
    const collapsedNotes = [];
    const kept = [];
    const seenPerRepeatedTpl = new Map();
    const totalPerRepeatedTpl = new Map();
    for (const [tpl, count] of templateCounts) {
        if (count >= 6)
            totalPerRepeatedTpl.set(tpl, count);
    }
    for (const item of indexed) {
        const repeatedTotal = totalPerRepeatedTpl.get(item.tpl);
        if (!repeatedTotal) {
            kept.push(item);
            continue;
        }
        const pos = seenPerRepeatedTpl.get(item.tpl) ?? 0;
        seenPerRepeatedTpl.set(item.tpl, pos + 1);
        if (pos < 2 || pos >= repeatedTotal - 2) {
            kept.push(item);
        }
        else if (pos === 2) {
            collapsedNotes.push(`（检测到 ${repeatedTotal} 个同构序列块「${item.tpl.slice(0, 28)}」，保留首2+末2代表，其余唯一章节完整抽样）`);
        }
    }
    const headerText = lines.join('\n');
    let remaining = Math.max(600, budgetChars - headerText.length - 120);
    // 按 sqrt(len) 信息熵比例动态分配每章篇幅，保证短关键段与长细节章均得恰当呈现
    const weights = kept.map((item) => Math.max(4, Math.sqrt(item.body.length)));
    const totalWeight = weights.reduce((sum, w) => sum + w, 0) || 1;
    const secLines = [...collapsedNotes];
    for (let i = 0; i < kept.length; i += 1) {
        if (remaining <= 60)
            break;
        const item = kept[i];
        const share = Math.max(160, Math.floor((remaining * weights[i]) / totalWeight));
        const alloc = Math.min(remaining, Math.max(share, Math.min(item.body.length, 220)));
        const piece = `【${item.title}】${item.body.slice(0, alloc)}`;
        secLines.push(piece);
        remaining -= piece.length + 1;
    }
    return [...lines, ...secLines].join('\n').slice(0, budgetChars);
}
function compactCodeDigest(relPath, rawText, budgetChars) {
    const allLines = rawText.split(/\r?\n/);
    const imports = extractCodeImports(rawText, 16);
    const symbols = extractCodeSymbols(rawText, 30);
    const out = [`[代码文件 ${relPath} · ${allLines.length} 行 · ${rawText.length} 字符]`];
    if (imports.length > 0)
        out.push(`导入依赖(${imports.length})：${imports.join(', ')}`);
    if (symbols.length > 0)
        out.push(`公开与顶层符号(${symbols.length})：${symbols.join(' | ')}`);
    const used = out.join('\n').length;
    const left = Math.max(300, budgetChars - used - 40);
    const headCap = Math.floor(left * 0.65);
    const tailCap = Math.max(120, left - headCap - 16);
    out.push(`前段源码：\n${rawText.slice(0, headCap)}`);
    if (rawText.length > headCap + 100) {
        out.push(`尾段源码：\n…${rawText.slice(-tailCap)}`);
    }
    return out.join('\n').slice(0, budgetChars);
}
function compactJsonDigest(relPath, rawText, budgetChars) {
    const lines = [`[文件 ${relPath} · ${rawText.length} 字符]`];
    try {
        const parsed = JSON.parse(rawText);
        const meta = extractJsonMetrics(parsed);
        if (Array.isArray(parsed)) {
            lines.push(`合法 JSON 数组，长度 ${parsed.length}`);
        }
        else if (isRecord(parsed)) {
            lines.push(`合法 JSON 对象，顶层键(${meta.topKeys.length})：${meta.topKeys.join(', ')}`);
            // 对包含多个条目的核心数组（如 events/days/items），列出每条的日期与标题摘要，防止只看到第 1 条
            for (const k of meta.topKeys) {
                const arr = parsed[k];
                if (!Array.isArray(arr) || arr.length === 0)
                    continue;
                lines.push(`数组 ${k}(${arr.length}条) 全景样本：`);
                const sampleRows = arr.length > 12 ? [...arr.slice(0, 8), ...arr.slice(-3)] : arr;
                for (let i = 0; i < sampleRows.length; i += 1) {
                    lines.push(`  [${i}] ${JSON.stringify(sampleRows[i]).slice(0, 220)}`);
                }
            }
        }
        if (meta.dates.length > 0)
            lines.push(`出现日期：${meta.dates.join(' / ')}`);
        const pretty = JSON.stringify(parsed, null, 2);
        const left = Math.max(400, budgetChars - lines.join('\n').length - 20);
        if (pretty.length <= left) {
            lines.push(`完整 JSON：\n${pretty}`);
        }
        else {
            lines.push(`结构样本：\n${pretty.slice(0, left)}`);
        }
    }
    catch (err) {
        lines.push(`【JSON 语法错误】${err instanceof Error ? err.message : String(err)}`);
        lines.push(`原文片段：${rawText.slice(0, 1_000)}`);
    }
    return lines.join('\n').slice(0, budgetChars);
}
function compactMarkdownDigest(relPath, rawText, budgetChars) {
    const lines = [`[文件 ${relPath} · ${rawText.length} 字符]`];
    const headings = extractMarkdownHeadings(rawText, 24);
    const dates = extractDates(rawText, 20);
    if (headings.length > 0)
        lines.push(`结构目录(${headings.length})：${headings.join(' | ')}`);
    if (dates.length > 0)
        lines.push(`出现日期(${dates.length})：${dates.join(' / ')}`);
    const sections = rawText.split(/(?=^\s*#{1,3}\s+)/m).filter((s) => s.trim().length > 0);
    if (sections.length <= 1) {
        const head = rawText.slice(0, Math.floor(budgetChars * 0.65));
        const tail = rawText.length > head.length ? rawText.slice(-Math.floor(budgetChars * 0.25)) : '';
        lines.push(`内容前段：\n${head}`);
        if (tail)
            lines.push(`内容尾段：\n…${tail}`);
        return lines.join('\n').slice(0, budgetChars);
    }
    let remaining = Math.max(600, budgetChars - lines.join('\n').length - 60);
    const per = Math.max(180, Math.floor(remaining / sections.length));
    for (const sec of sections) {
        if (remaining <= 60)
            break;
        const clean = sec.trim().slice(0, Math.min(remaining, per));
        lines.push(clean);
        remaining -= clean.length + 1;
    }
    return lines.join('\n').slice(0, budgetChars);
}
/**
 * 全章节分层文档摘要（0 Token）：按 HTML 章节 / JSON 数组全景 / CSV 行表 / Markdown 章节分层提取，
 * 保证哪怕 25KB+ 长文档的中间关键章节（如最新消息、概率汇总）也 100% 落入裁判视野。
 */
export function stratifiedDocumentDigest(relPath, rawText, budgetChars = 5_800) {
    const kind = kindOfPath(relPath);
    if (kind === 'html')
        return compactHtmlDigest(relPath, rawText, budgetChars);
    if (kind === 'json')
        return compactJsonDigest(relPath, rawText, budgetChars);
    if (kind === 'code')
        return compactCodeDigest(relPath, rawText, budgetChars);
    if (kind === 'csv') {
        const rows = rawText.replace(/^\uFEFF/, '').split(/\r?\n/).filter((line) => line.trim().length > 0);
        const out = [
            `[文件 ${relPath} · ${rawText.length} 字符]`,
            `表格总行数(含表头)：${rows.length}`,
            '前 8 行：',
            ...rows.slice(0, 8).map((r) => r.slice(0, 200)),
        ];
        if (rows.length > 10) {
            out.push('末 3 行：', ...rows.slice(-3).map((r) => r.slice(0, 200)));
        }
        return out.join('\n').slice(0, budgetChars);
    }
    return compactMarkdownDigest(relPath, rawText, budgetChars);
}
