// 机器核验（9.1.0 重写）。
//
// 9.0.0 的"机器核验"实际上只信任子代理的自述：命令退出码是它自己写的，分析类任务
// 连产物都不要求，evidence 写"已核对"也算通过。这不是核验，是盖章。
//
// 9.1.0 的口径（只信可复核的事实）：
//   1. 交卷状态必须是 done；partial/blocked 一律按未完成处理。
//   2. 每个验收项必须被逐条回应且 result=pass；fail/unverified 都算缺口。
//   3. 声明的主产物必须真实存在、非空；声明了字节数/指纹就必须一致。
//   4. 代码类任务必须有命令；命令要么在安全允许清单内被"真跑"并拿到退出码，
//      要么如实标成"自报"，绝不把自报当实测。
//   5. 只读任务不允许把"新写的文件"当产物（写文件就说明它违规了）。
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { cleanPathRef, coverAcceptance } from '../plan/evidence.js';
const FORBIDDEN_SHELL = /[;&|><`$(){}[\]\n]/;
const HASH = /^[a-f0-9]{64}$/i;
function resolvePath(cwd, ref) {
    return isAbsolute(ref) ? ref : join(cwd, ref);
}
function digest(path) {
    try {
        return createHash('sha256').update(readFileSync(path)).digest('hex');
    }
    catch {
        return null;
    }
}
function looksLikeFile(value) {
    return /(\.(ts|tsx|js|mjs|json|md|csv|xlsx|docx|pdf|html|py|png|jpg)\b|\/)/.test(value);
}
/**
 * 解析命令：支持引号（文件名里有空格/中文也不怕），禁止 shell 展开。
 * 为什么要自己解析：之前直接按空格切，`wc -l "某文件.csv"` 会把引号当成文件名的一部分，
 * 导致真实存在的文件被判定"命令失败"——这是把真交付误杀成 blocked 的根因。
 */
export function tokenizeCommand(cmd) {
    const text = cmd.trim();
    if (!text)
        return null;
    if (/[\n\r;|&<>]/.test(text))
        return null;
    const tokens = [];
    let current = '';
    let quote = null;
    for (let index = 0; index < text.length; index += 1) {
        const char = text.charAt(index);
        if (quote) {
            if (char === quote) {
                quote = null;
                continue;
            }
            if (char === '\\' && quote === '"' && index + 1 < text.length) {
                current += text.charAt((index += 1));
                continue;
            }
            current += char;
            continue;
        }
        if (char === '"' || char === "'") {
            quote = char;
            continue;
        }
        if (/\s/.test(char)) {
            if (current) {
                tokens.push(current);
                current = '';
            }
            continue;
        }
        if (char === '\\' && index + 1 < text.length) {
            current += text.charAt((index += 1));
            continue;
        }
        if (/[()${}[\]]/.test(char))
            return null;
        current += char;
    }
    if (quote)
        return null;
    if (current)
        tokens.push(current);
    if (tokens.length === 0)
        return null;
    const [bin, ...args] = tokens;
    if (!bin)
        return null;
    return { bin, args };
}
/** 安全允许清单：只允许"只读/测试/构建"类命令，且不许任何 shell 元字符 */
export function commandAllowed(cmd) {
    const parsed = tokenizeCommand(cmd);
    if (!parsed)
        return false;
    const { bin, args } = parsed;
    const rest = args.join(' ');
    if (bin === 'npm')
        return /^(test|run (test|check|build|lint))$/.test(rest);
    if (bin === 'node')
        return /^--(test|version)$/.test(rest) || /^--test\s+\S/.test(rest);
    if (bin === 'npx')
        return /^tsc(\s+--noEmit)?$/.test(rest);
    if (bin === 'pytest')
        return true;
    if (bin === 'python3' || bin === 'python')
        return /^-m pytest(\s+\S+)?$/.test(rest);
    if (bin === 'git')
        return /^(status|diff|log)(\s|$)/.test(rest);
    if (['ls', 'wc', 'head', 'tail', 'cat', 'shasum', 'sha256sum', 'find'].includes(bin))
        return true;
    return false;
}
/** 真实执行允许清单内的命令；返回真实退出码与输出摘要；失败返回 null */
export function runCommand(cmd, cwd, timeoutMs = 60_000, signal) {
    if (!commandAllowed(cmd) || signal?.aborted)
        return null;
    const parsed = tokenizeCommand(cmd);
    if (!parsed)
        return null;
    const { bin, args } = parsed;
    try {
        const output = execFileSync(bin, args, {
            cwd,
            timeout: timeoutMs,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
            maxBuffer: 2 * 1024 * 1024,
        });
        return { cmd, exit: 0, source: 'executed', output: String(output).slice(-400) };
    }
    catch (error) {
        const record = (error ?? {});
        const status = typeof record.status === 'number' ? record.status : record.signal ? 124 : 1;
        const output = `${String(record.stdout ?? '')}${String(record.stderr ?? '')}`.slice(-400);
        return { cmd, exit: status, source: 'executed', output };
    }
}
/** 核验一份子任务交卷；返回结构化结论（通过/缺口） */
export function verifyReport(subtask, input, context) {
    const report = 'report' in input ? input.report : input;
    const evidenceOk = 'evidenceOk' in input ? input.evidenceOk : true;
    const checks = coverAcceptance(subtask, report);
    const gaps = [];
    if (!evidenceOk)
        gaps.push('证据块不合规（缺暗号/格式错误/疑似回显模板）');
    if (report.status !== 'done')
        gaps.push(report.status === 'partial' ? '子任务只完成了一部分（partial 按未完成处理）' : '子任务被卡住（blocked）');
    for (const check of checks) {
        if (check.result !== 'pass')
            gaps.push(`${check.id} 没有通过（${check.result}）`);
    }
    // 主产物：交付物看起来是文件，就必须真实存在且非空
    const deliverableRef = cleanPathRef(subtask.deliverable);
    if (looksLikeFile(deliverableRef)) {
        const path = resolvePath(context.cwd, deliverableRef);
        try {
            const stat = statSync(path);
            if (!stat.isFile())
                gaps.push(`主产物不是文件：${deliverableRef}`);
            else if (stat.size === 0)
                gaps.push(`主产物是空文件：${deliverableRef}`);
        }
        catch {
            gaps.push(`主产物不存在：${deliverableRef}`);
        }
    }
    // 声明的产物：存在 + 非空 + 字节/指纹一致
    for (const artifact of report.artifacts) {
        if (artifact.kind !== 'file')
            continue;
        const ref = cleanPathRef(artifact.ref);
        const path = resolvePath(context.cwd, ref);
        let size = 0;
        try {
            const stat = statSync(path);
            if (stat.isDirectory())
                continue; // 目录产物：存在即可（不核对字节/指纹）
            if (!stat.isFile()) {
                gaps.push(`产物不是文件：${ref}`);
                continue;
            }
            size = stat.size;
            if (size === 0)
                gaps.push(`产物是空文件：${artifact.ref}`);
        }
        catch {
            gaps.push(`产物不存在：${ref}`);
            continue;
        }
        if (artifact.bytes !== null && artifact.bytes !== size) {
            gaps.push(`产物大小不符：${ref}（声明 ${artifact.bytes}，实际 ${size}）`);
        }
        if (artifact.sha256 !== null) {
            if (!HASH.test(artifact.sha256)) {
                gaps.push(`产物指纹格式不对：${ref}`);
            }
            else {
                const actual = digest(path);
                if (actual === null)
                    gaps.push(`产物无法计算指纹：${ref}`);
                else if (actual.toLowerCase() !== artifact.sha256.toLowerCase())
                    gaps.push(`产物指纹不一致：${ref}`);
            }
        }
    }
    if (subtask.readOnly) {
        for (const artifact of report.artifacts) {
            if (artifact.kind !== 'file')
                continue;
            const ref = cleanPathRef(artifact.ref);
            const path = resolvePath(context.cwd, ref);
            try {
                const stat = statSync(path);
                if (context.startedAt !== undefined && stat.mtimeMs > context.startedAt + 1_000) {
                    gaps.push(`只读任务改写了文件：${ref}`);
                }
            }
            catch {
                // 不存在的问题上面已经记过
            }
        }
    }
    // 命令：真实执行优先；不允许执行的如实标"自报"
    const commands = report.commands.map((command) => {
        if (context.runCommands === false)
            return { ...command, source: 'self' };
        const executed = runCommand(command.cmd, context.cwd, context.timeoutMs ?? 60_000, context.signal);
        return executed ?? { ...command, source: 'self' };
    });
    if (subtask.kind === 'code') {
        if (commands.length === 0)
            gaps.push('代码类任务没有给出任何命令证据');
        for (const command of commands) {
            if (command.exit === null)
                gaps.push(`命令没有退出码：${command.cmd}`);
            else if (command.exit !== 0)
                gaps.push(`命令退出码非 0：${command.cmd}（${command.exit}）`);
        }
    }
    else {
        for (const command of commands) {
            if (command.exit !== null && command.exit !== 0)
                gaps.push(`命令退出码非 0：${command.cmd}（${command.exit}）`);
        }
    }
    const passed = gaps.length === 0;
    return {
        passed,
        checks,
        gaps: [...new Set(gaps)].slice(0, 12),
        evidenceOk,
    };
}
