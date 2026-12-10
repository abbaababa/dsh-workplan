// 机器核验（9.1.0 第三次全量重写，行为与第二次一致）。
//
// 一句话口径：只信"可复核的事实"，不信子代理的自述。逐条落地为：
//   1. 证据块不合规（暗号错/回显模板/缺 status）→ 直接不通过；
//   2. 交卷状态必须是 done；partial / blocked 一律按未完成处理；
//   3. 验收必须逐条回应且 pass；判了 pass 却没写证据，同样算缺口；
//   4. 主产物看起来是路径就必须真实存在；目录存在即通过；文件必须非空；
//   5. 声明的字节数、sha256 指纹必须与磁盘一致（指纹格式不对也算缺口）；
//   6. 只读任务用 mtime 判断"是不是这次被改写"（只读任务偷偷写文件 = 违规），
//      插件自身数据目录（ignorePaths）的 mtime 变化是插件写的，不算违规；
//   7. 安全允许清单内的命令由本模块真实执行，真实退出码覆盖自报值，其余如实保留
//      source='self'（自报就写自报，绝不把自报当实测）。
//   8. 探测类命令（test/find/grep/ls/stat…）非 0 退出本身可能就是结论，不能当失败。
//
// 为什么不用 shell：spawnSync 不经过 shell，引号、空格、中文文件名都按字节传参；
// 同时显式拒绝 `; | & > <`、反引号、`$`、`{ } [ ] ( )` 与换行，避免任何展开。
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { cleanPathRef, coverAcceptance } from '../plan/evidence.js';
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 60_000;
const MAX_OUTPUT_CHARS = 400;
const MAX_GAPS = 12;
const MTIME_TOLERANCE_MS = 1_000;
const MAX_BUFFER = 2 * 1024 * 1024;
const SHA256_HEX = /^[a-f0-9]{64}$/i;
/** shell 元字符：本模块自己分词、不经 shell，这些都一律拒绝（含引号内） */
const SHELL_META = /[;|&><`${}\[\]()\n\r]/;
/** 交付物"看起来像路径"才做存在性检查；像"代码改动""结论"这种描述不做 */
const PATH_HINT = /[\\/]|\.[A-Za-z0-9]{1,8}$/;
/** 探测类命令：非 0 退出可能正是结论（文件不存在/无匹配），不能当失败 */
const PROBE_COMMAND = /^(?:test|if|find|grep|ls|stat|wc|shasum|sha256sum|git\s+(?:status|diff|log)|python3?\s+-c)\b/i;
// ——————————————————————— 磁盘事实 ———————————————————————
function isDirectory(path) {
    try {
        return statSync(path).isDirectory();
    }
    catch {
        // 目录不存在/无权访问：当作"不能在这里执行命令"，由调用方按自报处理
        return false;
    }
}
function resolvePath(cwd, ref) {
    return isAbsolute(ref) ? ref : join(cwd, ref);
}
function sha256Of(path) {
    try {
        return createHash('sha256').update(readFileSync(path)).digest('hex');
    }
    catch {
        // 读不到就算不出指纹：核验按缺口处理，不编造一个值
        return null;
    }
}
function inspectPath(path) {
    try {
        const stat = statSync(path);
        if (stat.isDirectory())
            return { kind: 'dir' };
        if (!stat.isFile())
            return { kind: 'other' };
        return { kind: 'file', bytes: stat.size, mtimeMs: stat.mtimeMs };
    }
    catch {
        // 不存在与读不到在核验上等价：都拿不到"真实存在"这一事实
        return { kind: 'missing' };
    }
}
function isIgnoredPath(path, ignorePaths) {
    if (!ignorePaths || ignorePaths.length === 0)
        return false;
    const target = resolve(path);
    return ignorePaths.some((entry) => {
        const base = resolve(entry);
        return target === base || target.startsWith(`${base}${sep}`);
    });
}
// ——————————————————————— 命令分词 / 白名单 / 真实执行 ———————————————————————
function clampTimeout(timeoutMs) {
    const value = Number.isFinite(timeoutMs) ? Math.floor(timeoutMs) : DEFAULT_TIMEOUT_MS;
    return Math.max(1, Math.min(MAX_TIMEOUT_MS, value));
}
/**
 * 自己分词（不经过 shell）：支持 `"…"`、`'…'` 与反斜杠转义，
 * 拒绝 `; | & > <`、反引号、`$`、`{ } [ ] ( )` 与换行；引号没闭合返回 null。
 */
export function tokenizeCommand(cmd) {
    const text = cmd.trim();
    if (!text)
        return null;
    // 换行/回车不是"参数分隔"，而是另一条命令：整体拒绝，绝不拆成两条执行
    if (/[\n\r]/.test(text))
        return null;
    const tokens = [];
    let current = '';
    let hasToken = false;
    let quote = null;
    for (let index = 0; index < text.length; index += 1) {
        const char = text.charAt(index);
        if (quote) {
            if (char === quote) {
                quote = null;
                continue;
            }
            if (char === '\\' && quote === '"' && index + 1 < text.length) {
                index += 1;
                current += text.charAt(index);
                hasToken = true;
                continue;
            }
            if (SHELL_META.test(char))
                return null;
            current += char;
            hasToken = true;
            continue;
        }
        if (char === '"' || char === "'") {
            quote = char;
            hasToken = true;
            continue;
        }
        if (/\s/.test(char)) {
            if (hasToken) {
                tokens.push(current);
                current = '';
                hasToken = false;
            }
            continue;
        }
        if (char === '\\' && index + 1 < text.length) {
            index += 1;
            current += text.charAt(index);
            hasToken = true;
            continue;
        }
        if (SHELL_META.test(char))
            return null;
        current += char;
        hasToken = true;
    }
    if (quote)
        return null;
    if (hasToken)
        tokens.push(current);
    const bin = tokens[0];
    if (!bin)
        return null;
    return { bin, args: tokens.slice(1) };
}
/**
 * 安全允许清单：只允许"只读/测试/构建"类命令。
 *   npm test / npm run test|check|build|lint；node --test / --version；npx tsc；
 *   pytest；python3 -m pytest；git status|diff|log；ls/wc/head/tail/cat/shasum/sha256sum/find。
 */
export function commandAllowed(cmd) {
    const parsed = tokenizeCommand(cmd);
    if (!parsed)
        return false;
    const { bin, args } = parsed;
    switch (bin) {
        case 'npm': {
            const first = args[0];
            if (first === 'test')
                return args.length === 1;
            if (first === 'run') {
                const script = args[1];
                if (script !== 'test' && script !== 'check' && script !== 'build' && script !== 'lint')
                    return false;
                return args.length === 2;
            }
            return false;
        }
        case 'node': {
            const first = args[0];
            if (first === '--version')
                return args.length === 1;
            // --test 后面允许跟测试文件与过滤参数（都不含 shell 元字符，tokenizer 已拒绝）
            if (first === '--test')
                return true;
            return false;
        }
        case 'npx': {
            if (args[0] !== 'tsc')
                return false;
            return args.slice(1).every((arg) => /^--[A-Za-z][A-Za-z0-9-]*$/.test(arg));
        }
        case 'pytest':
            return true;
        case 'python3':
            return args[0] === '-m' && args[1] === 'pytest';
        case 'git': {
            const sub = args[0];
            return sub === 'status' || sub === 'diff' || sub === 'log';
        }
        case 'ls':
        case 'wc':
        case 'head':
        case 'tail':
        case 'cat':
        case 'shasum':
        case 'sha256sum':
        case 'find':
            return true;
        default:
            return false;
    }
}
/**
 * 真实执行允许清单内的命令，返回真实退出码与输出摘要。
 * - 不在清单内 / 工作目录无效 / 已取消 → 返回 null（调用方按"自报"处理）；
 * - 超时 → 退出码 124；命令不存在 → 127；无执行权限 → 126；
 * - 输出只保留末尾 400 字，够判断"是否真的跑过"，不把整屏日志塞进计划。
 */
export function runCommand(cmd, cwd, timeoutMs = DEFAULT_TIMEOUT_MS, signal) {
    if (signal?.aborted === true)
        return null;
    if (!commandAllowed(cmd))
        return null;
    const parsed = tokenizeCommand(cmd);
    if (!parsed)
        return null;
    if (!isDirectory(cwd))
        return null;
    const result = spawnSync(parsed.bin, parsed.args, {
        cwd,
        timeout: clampTimeout(timeoutMs),
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: MAX_BUFFER,
        windowsHide: true,
    });
    const stdout = typeof result.stdout === 'string' ? result.stdout : '';
    const stderr = typeof result.stderr === 'string' ? result.stderr : '';
    const errorCode = result.error?.code;
    let exit;
    if (result.error) {
        if (errorCode === 'ENOENT')
            exit = 127;
        else if (errorCode === 'EACCES')
            exit = 126;
        else if (errorCode === 'ETIMEDOUT')
            exit = 124;
        else
            exit = 1;
    }
    else if (typeof result.status === 'number') {
        exit = result.status;
    }
    else if (result.signal) {
        // 被信号杀掉（含超时）：统一记 124，便于上层判断"没跑完"
        exit = 124;
    }
    else {
        exit = 1;
    }
    return {
        cmd,
        exit,
        source: 'executed',
        output: `${stdout}${stderr}`.slice(-MAX_OUTPUT_CHARS),
    };
}
// ——————————————————————— 产物核验 ———————————————————————
/**
 * 产物与声明：存在性、非空、字节、指纹、只读改写。
 * 主产物与 artifacts 走同一套磁盘事实，只是主产物不做字节/指纹核对。
 */
function checkArtifacts(subtask, report, ctx, gaps) {
    const mainRef = cleanPathRef(subtask.deliverable);
    if (mainRef && PATH_HINT.test(mainRef)) {
        const info = inspectPath(resolvePath(ctx.cwd, mainRef));
        if (info.kind === 'missing')
            gaps.push(`主产物不存在：${mainRef}`);
        else if (info.kind === 'file' && info.bytes === 0)
            gaps.push(`主产物是空文件：${mainRef}`);
        else if (info.kind === 'other')
            gaps.push(`主产物不是普通文件：${mainRef}`);
    }
    for (const artifact of report.artifacts) {
        if (artifact.kind !== 'file')
            continue;
        const ref = cleanPathRef(artifact.ref);
        if (!ref) {
            gaps.push('产物路径是空的');
            continue;
        }
        const path = resolvePath(ctx.cwd, ref);
        const info = inspectPath(path);
        if (info.kind === 'missing') {
            gaps.push(`产物不存在：${ref}`);
            continue;
        }
        // 目录产物：存在即通过（不核对字节/指纹，也不要求非空）
        if (info.kind === 'dir')
            continue;
        if (info.kind !== 'file') {
            gaps.push(`产物不是普通文件：${ref}`);
            continue;
        }
        if (info.bytes === 0)
            gaps.push(`产物是空文件：${ref}`);
        if (artifact.bytes !== null && artifact.bytes !== info.bytes) {
            gaps.push(`产物大小不符：${ref}（声明 ${artifact.bytes} 字节，实际 ${info.bytes} 字节）`);
        }
        if (artifact.sha256 !== null) {
            if (!SHA256_HEX.test(artifact.sha256)) {
                gaps.push(`产物指纹格式不对（应为 64 位十六进制）：${ref}`);
            }
            else {
                const actual = sha256Of(path);
                if (actual === null)
                    gaps.push(`产物无法读取，算不出指纹：${ref}`);
                else if (actual !== artifact.sha256.toLowerCase())
                    gaps.push(`产物指纹不一致：${ref}`);
            }
        }
        if (subtask.readOnly &&
            ctx.startedAt !== undefined &&
            info.mtimeMs > ctx.startedAt + MTIME_TOLERANCE_MS &&
            !isIgnoredPath(path, ctx.ignorePaths)) {
            gaps.push(`只读任务改写了文件：${ref}`);
        }
    }
}
// ——————————————————————— 命令证据 ———————————————————————
/** 真实执行声明里的命令；真实结果写回交卷，评审与看板看到的都是"真跑"结果 */
function executeDeclaredCommands(report, ctx) {
    const canRun = ctx.runCommands !== false && ctx.signal?.aborted !== true;
    const proofs = [];
    for (const command of report.commands) {
        const cmd = typeof command.cmd === 'string' ? command.cmd.trim() : '';
        const executed = canRun && cmd && commandAllowed(cmd)
            ? runCommand(cmd, ctx.cwd, ctx.timeoutMs ?? DEFAULT_TIMEOUT_MS, ctx.signal)
            : null;
        const proof = executed ?? {
            ...command,
            cmd: cmd || command.cmd,
            // 没真跑就如实写"自报"，绝不伪造成实测
            source: 'self',
        };
        proofs.push(proof);
    }
    for (let index = 0; index < proofs.length; index += 1) {
        const proof = proofs[index];
        if (proof)
            report.commands[index] = proof;
    }
    return proofs;
}
function isProbeCommand(cmd) {
    return PROBE_COMMAND.test(cmd.trim());
}
/** 命令证据：代码类必须有命令；任何命令的真实退出码非 0 都是缺口（探测类除外） */
function checkCommandProofs(subtask, proofs, gaps) {
    if (subtask.kind === 'code') {
        if (proofs.length === 0)
            gaps.push('代码类任务没有给出任何命令证据');
        for (const proof of proofs) {
            if (proof.exit === null)
                gaps.push(`命令没有退出码：${proof.cmd}`);
            else if (proof.exit !== 0)
                gaps.push(`命令退出码非 0：${proof.cmd}（${proof.exit}）`);
        }
        return;
    }
    for (const proof of proofs) {
        if (proof.exit === null || proof.exit === 0)
            continue;
        if (isProbeCommand(proof.cmd))
            continue; // 探测类：非 0 本身是证据（例如文件不存在）
        gaps.push(`命令退出码非 0：${proof.cmd}（${proof.exit}）`);
    }
}
// ——————————————————————— 入口 ———————————————————————
/**
 * 核验一份子任务交卷：返回结构化结论（是否通过 + 逐条结果 + 缺口）。
 * `evidenceOk=false` 时直接判不通过（证据不合规，后面的产物检查只作为补充说明）。
 */
export function verifyReport(subtask, input, ctx) {
    const report = input.report;
    const evidenceOk = input.evidenceOk === true;
    const checks = coverAcceptance(subtask, report);
    const gaps = [];
    if (!evidenceOk)
        gaps.push('证据块不合规（缺暗号/格式错误/疑似抄任务书示例）');
    if (report.status === 'partial')
        gaps.push('交卷状态是 partial（按未完成处理）');
    else if (report.status !== 'done')
        gaps.push(`交卷状态是 ${report.status}（按未完成处理）`);
    for (const check of checks) {
        if (check.result !== 'pass') {
            gaps.push(`${check.id} 没有通过（${check.result}）`);
            continue;
        }
        if (!check.evidence.trim())
            gaps.push(`${check.id} 判了通过但没有给出证据`);
    }
    checkArtifacts(subtask, report, ctx, gaps);
    const proofs = executeDeclaredCommands(report, ctx);
    checkCommandProofs(subtask, proofs, gaps);
    const unique = [...new Set(gaps.map((gap) => gap.trim()).filter(Boolean))];
    return {
        passed: evidenceOk && unique.length === 0,
        checks,
        gaps: unique.slice(0, MAX_GAPS),
        evidenceOk,
    };
}
