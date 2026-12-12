// 10.1 归并验收命令：装配之后，真正执行归并节点自带的机器可核验命令。
//
// 旧版归并节点只做覆盖矩阵/产物存在/事实一致性，归并 acceptance 里那些
// “test -s …”“grep …”“wc -c …”命令从没被执行，等于验收写了却没查。
// 这里补上：只跑白名单里的确定性命令，逐条产出 pass/fail Check；
// 不认识的命令不硬判失败，标 unverified 留给人工，绝不因为不会查就假通过。
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
const WHITELIST = new Set(['test', 'grep', 'wc', 'shasum', 'sha256sum', 'ls', 'find', 'stat', 'cat', 'head', 'tail', 'jq']);
/** 命令类判定：首 token 是纯 ASCII 命令名（后面必须带参数），中英混合的“覆盖矩阵无缺口”不算命令 */
function looksLikeCommand(text) {
    const trimmed = text.trim();
    if (!/^[A-Za-z0-9_.-]+(?:\s+)/.test(trimmed))
        return false;
    return true;
}
/** 极简 shell 分词：按空白拆，保留引号内容；这里只求够用，不做完整 shell 语法 */
function splitArgs(command) {
    const parts = [];
    const source = command.trim();
    let current = '';
    let quote = null;
    for (const char of source) {
        if (quote) {
            if (char === quote)
                quote = null;
            else
                current += char;
            continue;
        }
        if (char === '"' || char === "'") {
            quote = char;
            continue;
        }
        if (/\s/.test(char)) {
            if (current) {
                parts.push(current);
                current = '';
            }
            continue;
        }
        current += char;
    }
    if (current)
        parts.push(current);
    return parts;
}
function absPath(cwd, ref) {
    return isAbsolute(ref) ? ref : resolve(cwd, ref);
}
/** 执行一条白名单命令，返回通过与否 + 证据；抛错表示不认识的命令 */
function runOne(cwd, args) {
    const verb = args[0] ?? '';
    const rest = args.slice(1);
    if (verb === 'test') {
        const flag = rest[0];
        const path = absPath(cwd, rest[rest.length - 1] ?? '');
        if (flag === '-s') {
            const ok = existsSync(path) && statSync(path).size > 0;
            return { pass: ok, evidence: ok ? `${path} 存在且非空` : `${path} 不存在或为空` };
        }
        if (flag === '-f')
            return { pass: existsSync(path) && statSync(path).isFile(), evidence: `${path} ${existsSync(path) && statSync(path).isFile() ? '是普通文件' : '不是普通文件'}` };
        if (flag === '-d')
            return { pass: existsSync(path) && statSync(path).isDirectory(), evidence: `${path} ${existsSync(path) && statSync(path).isDirectory() ? '是目录' : '不是目录'}` };
        throw new Error('不支持的 test 参数');
    }
    if (verb === 'grep') {
        let pattern = null;
        let file = null;
        let mode = 'plain';
        for (const arg of rest) {
            if (arg === '-q')
                mode = 'quiet';
            else if (arg === '-c')
                mode = 'count';
            else if (arg.startsWith('-'))
                continue;
            else if (pattern === null)
                pattern = arg;
            else
                file = arg;
        }
        if (pattern === null || file === null)
            throw new Error('grep 参数不完整');
        const abs = absPath(cwd, file);
        if (!existsSync(abs))
            return { pass: false, evidence: `${file} 不存在` };
        const text = readFileSync(abs, 'utf8');
        const hits = text.split(pattern).length - 1;
        const found = hits > 0;
        if (mode === 'count')
            return { pass: found, evidence: `${pattern} 命中 ${hits} 次` };
        if (mode === 'quiet')
            return { pass: found, evidence: found ? `${pattern} 命中` : `${pattern} 未命中` };
        return { pass: found, evidence: found ? `${pattern} 命中` : `${pattern} 未命中` };
    }
    if (verb === 'wc') {
        const file = rest[rest.length - 1];
        if (!file)
            throw new Error('wc 缺文件');
        const abs = absPath(cwd, file);
        if (!existsSync(abs))
            return { pass: false, evidence: `${file} 不存在` };
        const flag = rest.find((arg) => arg.startsWith('-')) ?? '-c';
        if (flag === '-c')
            return { pass: true, evidence: `${file} = ${statSync(abs).size} 字节` };
        if (flag === '-l') {
            const lines = readFileSync(abs, 'utf8').split('\n').length;
            return { pass: true, evidence: `${file} = ${lines} 行` };
        }
        throw new Error('不支持的 wc 参数');
    }
    if (verb === 'jq') {
        // 只支持归并常见的“取字段 + == / != 比较”子集；复杂表达式标 unverified，绝不假通过
        const positional = rest.filter((arg) => !arg.startsWith('-'));
        const file = positional[positional.length - 1];
        const expr = positional.slice(0, -1).join(' ');
        if (!file || !expr)
            throw new Error('jq 参数不完整');
        const abs = absPath(cwd, file);
        if (!existsSync(abs))
            return { pass: false, evidence: `${file} 不存在` };
        let root;
        try {
            root = JSON.parse(readFileSync(abs, 'utf8'));
        }
        catch (error) {
            return { pass: false, evidence: `${file} 不是合法 JSON：${error instanceof Error ? error.message : String(error)}` };
        }
        const parsed = parseJqExpr(expr);
        if (!parsed)
            throw new Error(`不支持的 jq 表达式：${expr}`);
        const picked = walkJqPath(root, parsed.path);
        const same = jqEqual(picked, parsed.operand);
        const pass = parsed.op === 'eq' ? same : parsed.op === 'ne' ? !same : !(picked === null || picked === undefined || picked === false);
        return { pass, evidence: `jq ${expr} ⇒ ${safeJson(picked)}` };
    }
    if (verb === 'shasum' || verb === 'sha256sum') {
        const file = rest.find((arg) => !arg.startsWith('-') && arg !== '-a' && arg !== '256');
        if (!file)
            throw new Error(`${verb} 缺文件`);
        const abs = absPath(cwd, file);
        if (!existsSync(abs))
            return { pass: false, evidence: `${file} 不存在` };
        const hash = createHash('sha256').update(readFileSync(abs)).digest('hex');
        return { pass: true, evidence: `${file} sha256=${hash}` };
    }
    throw new Error(`不在归并验收白名单：${verb}`);
}
/** jq 表达式子集：点路径 + [索引] + 可选 == / != JSON 字面量 */
const JQ_BAD = Symbol('jq-bad');
function parseJqLiteral(raw) {
    try {
        return JSON.parse(raw);
    }
    catch {
        return JQ_BAD;
    }
}
function parseJqExpr(expr) {
    const source = expr.trim();
    const match = /^(.+?)\s*(==|!=)\s*([\s\S]+)$/.exec(source);
    let pathText = source;
    let op = 'truthy';
    let operand = undefined;
    if (match) {
        pathText = (match[1] ?? '').trim();
        op = match[2] === '==' ? 'eq' : 'ne';
        operand = parseJqLiteral((match[3] ?? '').trim());
        if (operand === JQ_BAD)
            return null;
    }
    if (!pathText.startsWith('.'))
        return null;
    const body = pathText.slice(1);
    const tokenRe = /\.?([A-Za-z_][A-Za-z0-9_]*)|\[(\d+)\]|\["([^"]*)"\]/g;
    const tokens = [];
    let consumed = 0;
    let token;
    while ((token = tokenRe.exec(body))) {
        if (token.index !== consumed)
            return null;
        consumed = tokenRe.lastIndex;
        if (token[1] !== undefined)
            tokens.push(token[1]);
        else if (token[2] !== undefined)
            tokens.push(Number(token[2]));
        else if (token[3] !== undefined)
            tokens.push(token[3]);
    }
    if (consumed !== body.length)
        return null;
    return op === 'truthy' ? { path: tokens, op } : { path: tokens, op, operand };
}
function walkJqPath(root, path) {
    let current = root;
    for (const key of path) {
        if (current === null || current === undefined)
            return undefined;
        current = current[key];
    }
    return current;
}
function safeJson(value) {
    try {
        const text = JSON.stringify(value);
        return text === undefined ? 'undefined' : text;
    }
    catch {
        return String(value);
    }
}
function jqEqual(left, right) {
    if (left === right)
        return true;
    if (typeof left !== typeof right)
        return false;
    if (left === null || right === null)
        return false;
    if (typeof left === 'object')
        return safeJson(left) === safeJson(right);
    return false;
}
/**
 * 执行归并节点的命令类验收，返回每条对应的 Check。
 * 命令类验收以外的（“覆盖矩阵无缺口”等）不在这里处理，由 mergeLanes 负责。
 */
export function runMergeAcceptance(acceptance, cwd) {
    const checks = [];
    for (const item of acceptance) {
        if (!looksLikeCommand(item.text))
            continue;
        const verb = splitArgs(item.text)[0] ?? '';
        if (!WHITELIST.has(verb)) {
            checks.push({
                id: item.id,
                criterion: item.text,
                result: 'unverified',
                evidence: `不在归并验收白名单：${verb}`,
            });
            continue;
        }
        try {
            const result = runOne(cwd, splitArgs(item.text));
            checks.push({
                id: item.id,
                criterion: item.text,
                result: result.pass ? 'pass' : 'fail',
                evidence: result.evidence,
            });
        }
        catch (error) {
            checks.push({
                id: item.id,
                criterion: item.text,
                result: 'unverified',
                evidence: `无法机器执行：${error instanceof Error ? error.message : String(error)}`,
            });
        }
    }
    return checks;
}
