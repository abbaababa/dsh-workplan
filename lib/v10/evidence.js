// 10.0 交卷协议：子代理必须返回一个带 nonce 的 JSON 报告。
//
// 为什么用 JSON 而不是"自然语言 + 末尾证据块"：
//   - 自然语言解析脆、返修贵，还容易把"没做"写成"通过"；
//   - JSON 字段固定，核验器可以逐条比对；
//   - 宿主支持 outputSchema 时还能在模型侧约束结构。
//
// 兼容策略：解析失败不猜，返回明确错误；调度器带缺口重试一次，仍失败才 blocked。
// nonce 是证据暗号：任务书里带出去，交卷必须原样带回，防止回显或伪造。
import { isRecord, textOf } from './types.js';
import { extractJson } from './planner.js';
export const REPORT_SCHEMA = {
    type: 'object',
    properties: {
        status: { type: 'string', enum: ['done', 'blocked', 'partial'] },
        summary: { type: 'string' },
        checks: {
            type: 'array',
            items: {
                type: 'object',
                properties: {
                    id: { type: 'string' },
                    result: { type: 'string', enum: ['pass', 'fail', 'unverified'] },
                    evidence: { type: 'string' },
                },
                required: ['id', 'result', 'evidence'],
            },
        },
        artifacts: {
            type: 'array',
            items: {
                type: 'object',
                properties: {
                    path: { type: 'string' },
                    bytes: { type: 'number' },
                    sha256: { type: 'string' },
                },
                required: ['path'],
            },
        },
        commands: {
            type: 'array',
            items: {
                type: 'object',
                properties: {
                    cmd: { type: 'string' },
                    exit: { type: 'number' },
                    source: { type: 'string', enum: ['self', 'executed'] },
                },
                required: ['cmd', 'exit', 'source'],
            },
        },
        facts: { type: 'object', additionalProperties: { type: 'string' } },
        openQuestions: { type: 'array', items: { type: 'string' } },
        nonce: { type: 'string' },
        question: { type: 'string' },
        options: { type: 'array', items: { type: 'string' } },
    },
    required: ['status', 'summary', 'checks', 'artifacts', 'nonce'],
};
/** 交卷里的上限：都只是防爆炸的护栏，不是业务规则 */
const CAP = {
    checkId: 20,
    openQuestions: 12,
    options: 6,
    summary: 2_000,
    cmd: 500,
    factKey: 80,
    factValue: 500,
    facts: 40,
};
function asStatus(value) {
    return value === 'done' || value === 'blocked' || value === 'partial' ? value : null;
}
function asCheck(value) {
    if (!isRecord(value))
        return null;
    const id = textOf(value.id).slice(0, CAP.checkId);
    const result = value.result;
    if (!id)
        return null;
    if (result !== 'pass' && result !== 'fail' && result !== 'unverified')
        return null;
    return {
        id,
        criterion: textOf(value.criterion ?? value.text),
        result: result,
        evidence: textOf(value.evidence),
    };
}
function asArtifact(value) {
    if (!isRecord(value))
        return null;
    const path = textOf(value.path);
    if (!path)
        return null;
    const bytes = typeof value.bytes === 'number' && Number.isFinite(value.bytes)
        ? Math.max(0, Math.floor(value.bytes))
        : null;
    const sha = textOf(value.sha256);
    return { path, bytes, sha256: sha.length > 0 ? sha : null };
}
function asCommand(value) {
    if (!isRecord(value))
        return null;
    const cmd = textOf(value.cmd);
    if (!cmd)
        return null;
    const exit = typeof value.exit === 'number' && Number.isFinite(value.exit) ? Math.floor(value.exit) : null;
    // 只有明确写 executed 才算"真跑过"；其它一律按自述处理，核验器会区别对待
    const source = value.source === 'executed' ? 'executed' : 'self';
    const output = textOf(value.output);
    return { cmd: cmd.slice(0, CAP.cmd), exit, source, outputTail: output.length > 0 ? output : null };
}
function asFacts(value) {
    if (!isRecord(value))
        return undefined;
    const facts = {};
    let count = 0;
    for (const [key, raw] of Object.entries(value)) {
        if (typeof raw !== 'string' && typeof raw !== 'number' && typeof raw !== 'boolean')
            continue;
        facts[key.slice(0, CAP.factKey)] = String(raw).slice(0, CAP.factValue);
        count += 1;
        if (count >= CAP.facts)
            break;
    }
    return Object.keys(facts).length > 0 ? facts : undefined;
}
function asStringList(value, limit) {
    if (!Array.isArray(value))
        return [];
    const result = [];
    for (const item of value) {
        const text = textOf(item);
        if (text.length === 0)
            continue;
        result.push(text);
        if (result.length >= limit)
            break;
    }
    return result;
}
/** 解析子代理交卷：必须带 nonce，必须能读出状态；不合法就报错，不猜 */
export function parseChildReport(text, nonce) {
    const json = extractJson(text);
    if (!json)
        return { ok: false, report: null, error: '交卷里没有 JSON 报告' };
    let raw;
    try {
        raw = JSON.parse(json);
    }
    catch (error) {
        return { ok: false, report: null, error: `交卷 JSON 解析失败：${error instanceof Error ? error.message : String(error)}` };
    }
    if (!isRecord(raw))
        return { ok: false, report: null, error: '交卷 JSON 根必须是对象' };
    const received = textOf(raw.nonce);
    if (!received)
        return { ok: false, report: null, error: '交卷缺少 nonce（证据暗号）' };
    if (received !== nonce) {
        return { ok: false, report: null, error: `交卷 nonce 不匹配（收到 ${received.slice(0, 12)}）` };
    }
    const status = asStatus(raw.status);
    if (!status)
        return { ok: false, report: null, error: '交卷 status 必须是 done/blocked/partial' };
    const checks = [];
    if (Array.isArray(raw.checks)) {
        for (const item of raw.checks) {
            const check = asCheck(item);
            if (check)
                checks.push(check);
        }
    }
    const artifacts = [];
    if (Array.isArray(raw.artifacts)) {
        for (const item of raw.artifacts) {
            const artifact = asArtifact(item);
            if (artifact)
                artifacts.push(artifact);
        }
    }
    const commands = [];
    if (Array.isArray(raw.commands)) {
        for (const item of raw.commands) {
            const command = asCommand(item);
            if (command)
                commands.push(command);
        }
    }
    const facts = asFacts(raw.facts);
    const report = {
        status,
        summary: textOf(raw.summary).slice(0, CAP.summary),
        checks,
        artifacts,
        commands,
        openQuestions: asStringList(raw.openQuestions, CAP.openQuestions),
        question: textOf(raw.question) || null,
        options: asStringList(raw.options, CAP.options),
        ...(facts ? { facts } : {}),
    };
    return { ok: true, report };
}
/** 给子代理的任务书尾部：明确的交卷模板与暗号 */
export function reportProtocol(node) {
    return [
        '【交卷格式（必须遵守）】',
        '最终答复末尾必须是一个 JSON 对象，不要用 Markdown 围栏；结构如下：',
        `{"status":"done|blocked|partial","summary":"一句话","checks":[{"id":"A1","result":"pass|fail|unverified","evidence":"可复核的证据"}],"artifacts":[{"path":"相对路径","bytes":123,"sha256":"可留空"}],"commands":[{"cmd":"实际跑过的命令","exit":0,"source":"self|executed"}],"facts":{"键":"值"},"openQuestions":[],"nonce":"${node.nonce}","question":null,"options":[]}`,
        '规则：',
        '1) 每条验收都要在 checks 里逐条回应；判 pass 必须写证据；没做就写 unverified/fail，不许假完成。',
        '2) artifacts 只写真实存在的产物；文件必须非空；不要写目录。',
        '3) nonce 必须原样带回；写错一律按未完成处理。',
        '4) 不要编造文件、数字、命令输出；拿不准写 unverified。',
        '5) 只读任务不许写文件；可写任务只改本任务声明的产物。',
        '6) 用户对字数/数量有硬要求时，必须在 facts 里写出实际计数（例如 a_summary_chars=200），并与正文真实一致。',
    ].join('\n');
}
/** 给子代理的任务书：目标/产物/验收/纪律 + 交卷协议 */
export function buildNodeBrief(node, gaps, attempt, extra) {
    const lines = [];
    lines.push(`【你的子任务】${node.id} ${node.title}`);
    lines.push('【目标】');
    lines.push(node.goal);
    lines.push('【主产物】');
    lines.push(node.deliverable);
    if (node.inputs.length > 0) {
        lines.push('【输入】');
        lines.push(...node.inputs.slice(0, 12));
    }
    lines.push('【验收标准（逐条回应，一条都不许漏）】');
    lines.push(...node.acceptance.map((item) => `${item.id} ${item.text}`));
    if (node.quality.length > 0) {
        lines.push('【质量要求】');
        lines.push(...node.quality.slice(0, 8));
    }
    lines.push('【纪律】');
    lines.push(node.readOnly ? '只读：不许创建、修改、删除任何文件，只能读取与检索。' : '可写：只改本任务声明的产物，不要动无关文件。');
    lines.push('不许编造：禁止编造文件、数字、命令输出；拿不准写 unverified。');
    lines.push('必须交卷：交卷 JSON 必须出现在最终答复正文，否则按未完成处理。');
    if (gaps.length > 0) {
        lines.push(`【上一轮缺口（第 ${attempt} 次尝试，必须改掉）】`);
        lines.push(...gaps.slice(0, 8));
    }
    if (extra && extra.trim().length > 0)
        lines.push('', extra.trim().slice(0, 4_000));
    lines.push('', reportProtocol(node));
    return lines.join('\n');
}
