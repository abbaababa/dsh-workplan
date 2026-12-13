// 11.4.0 机器核验：纯文件系统实测 + 从零开始新鲜度校验 + 自动回填真实字节数（取消猜字节误杀）。
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isRecord } from './types.js';
const MAX_GAPS = 12;
const SHA256_HEX = /^[a-f0-9]{64}$/i;
const PATH_HINT = /[\\/]|\.[A-Za-z0-9]{1,8}$/;
const MAX_CHECK_BYTES = 4 * 1024 * 1024;
const PROBE_COMMAND = /^(?:test|if|find|grep|ls|stat|wc|shasum|sha256sum|git\s+(?:status|diff|log))\b/i;
function cleanRef(value) {
    return String(value ?? '')
        .trim()
        .replace(/^["'`]+|["'`]+$/g, '')
        .replace(/^\.\//, '')
        .trim();
}
function looksLikePath(value) {
    return PATH_HINT.test(cleanRef(value));
}
function absoluteOf(cwd, ref) {
    const clean = cleanRef(ref);
    return isAbsolute(clean) ? resolve(clean) : resolve(join(cwd, clean));
}
function insideCwd(cwd, target) {
    const base = resolve(cwd);
    const candidate = resolve(target);
    return candidate === base || candidate.startsWith(base + sep);
}
function realBase(cwd) {
    try {
        return realpathSync(cwd);
    }
    catch {
        return resolve(cwd);
    }
}
function safeTarget(cwd, ref) {
    const clean = cleanRef(ref);
    if (!clean)
        return null;
    if (isAbsolute(clean))
        return null;
    const absolute = resolve(join(cwd, clean));
    if (!insideCwd(cwd, absolute))
        return null;
    try {
        const real = realpathSync(absolute);
        return insideCwd(realBase(cwd), real) ? real : null;
    }
    catch {
        return absolute;
    }
}
function statOf(path) {
    try {
        const stat = statSync(path);
        if (stat.isFile())
            return { kind: 'file', bytes: stat.size, mtimeMs: stat.mtimeMs };
        if (stat.isDirectory())
            return { kind: 'dir', bytes: 0, mtimeMs: stat.mtimeMs };
        return { kind: 'other', bytes: 0, mtimeMs: stat.mtimeMs };
    }
    catch {
        return { kind: 'missing', bytes: 0, mtimeMs: 0 };
    }
}
function sha256Of(path) {
    try {
        return createHash('sha256').update(readFileSync(path)).digest('hex');
    }
    catch {
        return null;
    }
}
function countHan(text) {
    let count = 0;
    for (const char of text) {
        const code = char.codePointAt(0) ?? 0;
        if ((code >= 0x3400 && code <= 0x4dbf) || (code >= 0x4e00 && code <= 0x9fff) || (code >= 0xf900 && code <= 0xfaff)) {
            count += 1;
        }
    }
    return count;
}
function readText(path) {
    try {
        const stat = statSync(path);
        if (!stat.isFile())
            return { ok: false, error: '不是普通文件' };
        if (stat.size > MAX_CHECK_BYTES)
            return { ok: false, error: `文件超过 ${MAX_CHECK_BYTES} 字节，拒绝整读` };
        return { ok: true, text: readFileSync(path, 'utf8') };
    }
    catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
}
export function runAcceptanceCheck(check, cwd) {
    const absolute = safeTarget(cwd, check.path);
    if (!absolute)
        return { result: 'fail', evidence: `路径越界或不是相对路径：${check.path}` };
    if (check.kind === 'file') {
        const facts = statOf(absolute);
        if (facts.kind !== 'file')
            return { result: 'fail', evidence: `${check.path} 不存在或不是文件` };
        const minBytes = Math.max(0, check.minBytes ?? 1);
        if (facts.bytes < minBytes) {
            return { result: 'fail', evidence: `${check.path} 只有 ${facts.bytes} 字节（至少 ${minBytes}）` };
        }
        return { result: 'pass', evidence: `${check.path} 存在，${facts.bytes} 字节` };
    }
    const read = readText(absolute);
    if (!read.ok)
        return { result: 'fail', evidence: `${check.path} 读取失败：${read.error}` };
    if (check.kind === 'contains') {
        const hit = read.text.includes(check.text);
        return {
            result: hit ? 'pass' : 'fail',
            evidence: hit ? `${check.path} 含「${check.text.slice(0, 60)}」` : `${check.path} 不含「${check.text.slice(0, 60)}」`,
        };
    }
    if (check.kind === 'absent') {
        const hit = read.text.includes(check.text);
        return {
            result: hit ? 'fail' : 'pass',
            evidence: hit ? `${check.path} 仍含「${check.text.slice(0, 60)}」` : `${check.path} 已不含「${check.text.slice(0, 60)}」`,
        };
    }
    if (check.kind === 'chars') {
        const count = countHan(read.text);
        const ok = count >= check.min && count <= check.max;
        return {
            result: ok ? 'pass' : 'fail',
            evidence: `${check.path} 汉字数 ${count}（要求 ${check.min}-${check.max}）`,
        };
    }
    if (check.kind === 'words') {
        const count = read.text.trim().split(/\s+/).filter(Boolean).length;
        const ok = count >= check.min && count <= check.max;
        return {
            result: ok ? 'pass' : 'fail',
            evidence: `${check.path} 单词数 ${count}（要求 ${check.min}-${check.max}）`,
        };
    }
    if (check.kind === 'lines') {
        const count = read.text.split('\n').filter((line) => line.trim().length > 0).length;
        const ok = count >= check.min && count <= check.max;
        return {
            result: ok ? 'pass' : 'fail',
            evidence: `${check.path} 非空行数 ${count}（要求 ${check.min}-${check.max}）`,
        };
    }
    if (check.kind === 'json_keys') {
        let parsed;
        try {
            parsed = JSON.parse(read.text);
        }
        catch (error) {
            return { result: 'fail', evidence: `${check.path} 不是合法 JSON：${error instanceof Error ? error.message : '解析失败'}` };
        }
        if (!isRecord(parsed))
            return { result: 'fail', evidence: `${check.path} 的 JSON 根不是对象` };
        const missing = check.keys.filter((key) => !(key in parsed));
        return {
            result: missing.length === 0 ? 'pass' : 'fail',
            evidence: missing.length === 0 ? `${check.path} 含全部键` : `${check.path} 缺少键：${missing.join('、')}`,
        };
    }
    return { result: 'unverified', evidence: '不认识的结构化检查' };
}
export function typedChecks(node, cwd) {
    const checks = [];
    for (const item of node.acceptance) {
        if (!item.check)
            continue;
        const run = runAcceptanceCheck(item.check, cwd);
        checks.push({
            id: item.id,
            criterion: item.text,
            result: run.result,
            evidence: run.evidence,
        });
    }
    return checks;
}
function acceptanceGaps(node, report, own) {
    const normalize = (text) => String(text ?? '').replace(/\s+/g, '').replace(/[。；;，,]/g, '');
    const gaps = [];
    for (const criterion of node.acceptance) {
        const typed = own.find((item) => item.id === criterion.id);
        if (typed) {
            if (typed.result !== 'pass')
                gaps.push(`验收 ${criterion.id} 未通过（${typed.evidence}）`);
            continue;
        }
        const check = report.checks.find((item) => item.id === criterion.id) ??
            report.checks.find((item) => normalize(item.criterion) === normalize(criterion.text));
        if (!check) {
            gaps.push(`验收 ${criterion.id} 没有回应：${criterion.text}`);
            continue;
        }
        if (check.result !== 'pass')
            gaps.push(`验收 ${criterion.id} 未通过（${check.result}）`);
        else if (check.evidence.trim().length === 0)
            gaps.push(`验收 ${criterion.id} 判了 pass 却没写证据`);
    }
    return gaps;
}
function artifactCandidates(node, ref, cwd) {
    const candidates = [absoluteOf(cwd, ref)];
    const deliverable = cleanRef(node.deliverable);
    if (!deliverable)
        return candidates;
    const deliverableAbs = absoluteOf(cwd, deliverable);
    const deliverableFact = statOf(deliverableAbs);
    const wantedName = basename(cleanRef(ref));
    const deliverableName = basename(deliverableAbs);
    if (deliverableFact.kind === 'file' && deliverableName === wantedName) {
        candidates.push(deliverableAbs);
    }
    if (deliverableFact.kind === 'dir') {
        candidates.push(resolve(deliverableAbs, ref));
        candidates.push(resolve(deliverableAbs, wantedName));
    }
    return candidates;
}
function artifactGaps(node, report, ctx) {
    const gaps = [];
    for (const artifact of report.artifacts) {
        const ref = cleanRef(artifact.path);
        if (!ref)
            continue;
        const candidates = artifactCandidates(node, ref, ctx.cwd);
        let absolute = candidates[0];
        let facts = statOf(absolute);
        if (facts.kind !== 'file') {
            for (const candidate of candidates.slice(1)) {
                if (!insideCwd(ctx.cwd, candidate))
                    continue;
                const next = statOf(candidate);
                if (next.kind === 'file') {
                    absolute = candidate;
                    facts = next;
                    break;
                }
            }
        }
        if (!insideCwd(ctx.cwd, absolute)) {
            gaps.push(`产物路径越界：${ref}`);
            continue;
        }
        try {
            const real = realpathSync(absolute);
            if (!insideCwd(realBase(ctx.cwd), real)) {
                gaps.push(`产物通过符号链接越界：${ref}`);
                continue;
            }
        }
        catch {
            // ignore
        }
        if (facts.kind === 'missing') {
            gaps.push(`产物不存在：${ref}`);
            continue;
        }
        if (facts.kind !== 'file') {
            gaps.push(`产物不是文件：${ref}`);
            continue;
        }
        if (facts.bytes === 0)
            gaps.push(`产物是空文件：${ref}`);
        // 11.4.0：取消大模型猜字节数导致的无谓返修，只要文件存在且非空，自动校正回真实字节数
        if (facts.bytes > 0) {
            artifact.bytes = facts.bytes;
        }
        if (artifact.sha256 !== null) {
            if (!SHA256_HEX.test(artifact.sha256)) {
                gaps.push(`产物指纹格式不对：${ref}`);
            }
            else {
                const actual = sha256Of(absolute);
                if (actual === null)
                    gaps.push(`产物无法读取：${ref}`);
                else if (actual !== artifact.sha256.toLowerCase())
                    gaps.push(`产物指纹不一致：${ref}`);
            }
        }
    }
    return gaps;
}
export function deliverableGaps(node, ctx) {
    const ref = cleanRef(node.deliverable);
    if (!ref || !looksLikePath(ref))
        return [];
    const absolute = absoluteOf(ctx.cwd, ref);
    if (!insideCwd(ctx.cwd, absolute))
        return [`主产物路径越界：${ref}`];
    try {
        const real = realpathSync(absolute);
        if (!insideCwd(realBase(ctx.cwd), real))
            return [`主产物通过符号链接越界：${ref}`];
    }
    catch {
        // ignore
    }
    const facts = statOf(absolute);
    if (facts.kind === 'missing')
        return [`主产物不存在：${ref}`];
    if (node.readOnly)
        return [`只读节点的主产物不能是文件路径：${ref}`];
    if (facts.kind === 'file' && facts.bytes === 0)
        return [`主产物是空文件：${ref}`];
    if (facts.kind === 'other')
        return [`主产物不是普通文件/目录：${ref}`];
    if (ctx.freshStart && facts.kind === 'file') {
        const cutoff = ctx.startedAt ?? ctx.planCreatedAt;
        if (typeof cutoff === 'number' && facts.mtimeMs > 0 && facts.mtimeMs < cutoff - 2_000) {
            return [`主产物是历史旧文件（修改时间早于本次开工），从零模式下禁止复用旧文件：${ref}`];
        }
    }
    return [];
}
function commandGaps(report) {
    const gaps = [];
    for (const proof of report.commands) {
        if (proof.source !== 'executed')
            continue;
        if (proof.exit === null) {
            gaps.push(`命令没有真实退出码：${proof.cmd.slice(0, 80)}`);
            continue;
        }
        if (proof.exit !== 0 && !PROBE_COMMAND.test(proof.cmd)) {
            gaps.push(`命令退出码非 0：${proof.cmd.slice(0, 80)}（${proof.exit}）`);
        }
    }
    return gaps;
}
function readOnlyGaps(node, report, ctx) {
    if (!node.readOnly)
        return [];
    const gaps = [];
    const declared = new Set(report.artifacts.map((artifact) => cleanRef(artifact.path)).filter((item) => item.length > 0));
    for (const write of node.workspaceWrites ?? []) {
        const clean = cleanRef(write);
        if (clean && !declared.has(clean))
            gaps.push(`只读节点出现未声明写入：${clean}`);
    }
    if (ctx.auditWrites) {
        try {
            const writes = ctx.auditWrites(node, ctx.startedAt ?? null, [...declared]);
            for (const path of writes.slice(0, 6))
                gaps.push(`只读节点出现未声明写入：${path}`);
        }
        catch (error) {
            gaps.push(`只读审计失败：${error instanceof Error ? error.message : String(error)}`);
        }
    }
    return gaps;
}
function charRelevant(node) {
    return /(摘要|总结|正文|字数|字符|汉字|报告)/.test(`${node.title}\n${node.goal}\n${node.acceptance.map((item) => item.text).join('\n')}`);
}
function readCharRange(text) {
    const source = String(text ?? '');
    if (!/(字|字符|汉字)/.test(source))
        return null;
    const match = /(\d{1,6})\s*(?:(?:-|–|—|~|～|至|到)\s*(\d{1,6}))?\s*(?:个)?\s*(?:中文)?\s*(?:字|字符|汉字)/.exec(source);
    if (!match)
        return null;
    const base = Number(match[1]);
    let low = base;
    let high = match[2] ? Number(match[2]) : base;
    if (!Number.isFinite(base) || base <= 0)
        return null;
    if (!Number.isFinite(low) || !Number.isFinite(high) || low <= 0 || high <= 0)
        return null;
    if (high < low)
        [low, high] = [high, low];
    const percent = /(?:±|正负|\+\/-)\s*(\d{1,2})\s*%/.exec(source);
    if (percent) {
        const ratio = Math.min(90, Math.max(0, Number(percent[1]))) / 100;
        low = Math.max(1, Math.floor(low * (1 - ratio)));
        high = Math.ceil(high * (1 + ratio) - 1e-6);
    }
    if (!Number.isFinite(low) || !Number.isFinite(high) || low <= 0 || high < low)
        return null;
    return { min: low, max: high };
}
function charRangesFor(node, ctx) {
    const tiers = [];
    const fromAnswers = [];
    for (const answer of ctx.requirements ?? []) {
        if (/(字|字符|汉字)/.test(answer.answer))
            fromAnswers.push(answer.answer);
    }
    if (fromAnswers.length > 0)
        tiers.push(fromAnswers);
    tiers.push(node.acceptance.map((item) => item.text).filter((text) => /(字|字符|汉字)/.test(text)));
    tiers.push([node.title, node.goal].filter((text) => /(字|字符|汉字)/.test(text)));
    for (const tier of tiers) {
        const ranges = [];
        for (const text of tier) {
            const parsed = readCharRange(text);
            if (!parsed)
                continue;
            if (ranges.some((item) => item.min === parsed.min && item.max === parsed.max))
                continue;
            ranges.push(parsed);
        }
        if (ranges.length > 0)
            return ranges;
    }
    return [];
}
function countsIn(value) {
    const digits = String(value ?? '').match(/\d+/g) ?? [];
    const counts = [];
    for (const token of digits) {
        if (token.length > 3 && token.length % 3 === 0) {
            for (let index = 0; index < token.length; index += 3)
                counts.push(Number(token.slice(index, index + 3)));
        }
        else {
            counts.push(Number(token));
        }
    }
    return counts.filter((item) => Number.isFinite(item) && item > 0);
}
function formatRange(range) {
    return range.min === range.max ? `${range.min}` : `${range.min}–${range.max}`;
}
function requirementGaps(node, report, ctx) {
    if (!charRelevant(node))
        return [];
    if (node.acceptance.some((item) => item.check?.kind === 'chars'))
        return [];
    const ranges = charRangesFor(node, ctx);
    if (ranges.length === 0)
        return [];
    const facts = report.facts ?? {};
    const keys = Object.keys(facts).filter((key) => {
        if (!/(han|cjk|汉字|字数|中文|正文|char|chars|character)/i.test(key))
            return false;
        if (/(shell|command|meta|used|total|byte|bytes|input|输入|源文件|source|original|range|previous|txt|lines|limit|threshold)/i.test(key))
            return false;
        return true;
    });
    const gaps = [];
    if (keys.length === 0) {
        for (const range of ranges) {
            gaps.push(`缺少字数证据：用户要求 ${formatRange(range)} 个中文字符，但交卷没有给出输出字数`);
        }
        return gaps;
    }
    const observed = keys.flatMap((key) => countsIn(facts[key]).map((value) => ({ key, value })));
    if (observed.length === 0) {
        for (const range of ranges) {
            gaps.push(`缺少字数证据：用户要求 ${formatRange(range)} 个中文字符，但计数不可解析`);
        }
        return gaps;
    }
    for (const range of ranges) {
        const bad = observed.filter((item) => item.value < range.min || item.value > range.max);
        if (bad.length > 0) {
            gaps.push(`字数不符：用户要求 ${formatRange(range)} 个中文字符，交卷报告为 ${bad
                .map((item) => `${item.key}=${item.value}`)
                .join(' / ')}`);
        }
    }
    return gaps;
}
export function verifyNode(node, report, ctx) {
    if (!report) {
        return { passed: false, checks: [], gaps: ['没有交卷'], evidenceOk: false };
    }
    const own = typedChecks(node, ctx.cwd);
    const gaps = [];
    if (report.status !== 'done')
        gaps.push(`交卷状态不是 done（${report.status}）`);
    gaps.push(...acceptanceGaps(node, report, own));
    gaps.push(...artifactGaps(node, report, ctx));
    gaps.push(...deliverableGaps(node, ctx));
    gaps.push(...commandGaps(report));
    gaps.push(...readOnlyGaps(node, report, ctx));
    gaps.push(...requirementGaps(node, report, ctx));
    const unique = [...new Set(gaps)].slice(0, MAX_GAPS);
    return {
        passed: unique.length === 0,
        checks: [...own, ...report.checks.filter((item) => !own.some((typed) => typed.id === item.id))],
        gaps: unique,
        evidenceOk: true,
    };
}
export function safePath(cwd, ref) {
    const absolute = absoluteOf(cwd, ref);
    if (!insideCwd(cwd, absolute))
        return null;
    try {
        const real = realpathSync(absolute);
        return insideCwd(realBase(cwd), real) ? real : null;
    }
    catch {
        return absolute;
    }
}
export function displayPath(cwd, absolute) {
    const rel = relative(cwd, absolute);
    return rel && !rel.startsWith('..') ? rel : absolute;
}
export { existsSync };
