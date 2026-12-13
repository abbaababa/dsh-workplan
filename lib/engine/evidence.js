// 11.3.0 主动交卷与证据协议 + 防闲逛省 Token 纪律：
//   - 统一 parseChildReportRecord 供“主动报到工具 dsh_workplan_report”与“末尾 JSON 兜底”共用；
//   - 明确要求子代理完成后主动调用 dsh_workplan_report(action="done", ...)，
//     绝不调用 send_message 打扰主代理，实现真正的上下级闭环。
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
    if (typeof value === 'string') {
        const path = textOf(value);
        return path ? { path, bytes: null, sha256: null } : null;
    }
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
/** 统一解析交卷对象（供 dsh_workplan_report 工具入参及文本 JSON 兜底共同复用） */
export function parseChildReportRecord(raw, nonce) {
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
    return parseChildReportRecord(raw, nonce);
}
export function reportProtocol(node) {
    return [
        '【主动报到与交卷协议（必须遵守）】',
        `1) 干完活后，必须主动调用 dsh_workplan_report 工具（action="done"，nonce="${node.nonce}"）正式向插件交卷验收！`,
        '   工具会当场执行机器核验：若返回 accepted:false 与缺口清单，直接在当前对话原地补齐后再次调用 dsh_workplan_report(action="done") 交卷；一旦返回 accepted:true，即可输出一句话结束语并结束。',
        '2) 严禁调用 send_message 给主代理（lead）发消息；遇硬阻塞改调 dsh_workplan_report(action="blocked")。',
        '3) 最终文本答复末尾也附简短交卷 JSON（不要 Markdown 围栏），若工具已验收通过则直接附同款 JSON 或一句话收尾即可：',
        `{"status":"done|blocked|partial","summary":"一句话","checks":[{"id":"A1","result":"pass|fail|unverified","evidence":"可复核的证据"}],"artifacts":[{"path":"相对路径"}],"commands":[{"cmd":"实际跑过的命令","exit":0,"source":"self|executed"}],"facts":{"键":"值"},"openQuestions":[],"nonce":"${node.nonce}","question":null,"options":[]}`,
        '4) 严禁编造文件、数字或命令输出；只读任务不许写文件；可写任务只改本任务声明的产物。',
    ].join('\n');
}
export function buildNodeBrief(node, gaps, attempt, extra) {
    const lines = [];
    lines.push(`【你的子任务】${node.id} ${node.title}`);
    lines.push('【目标】');
    lines.push(node.goal);
    if (node.steps.length > 0) {
        lines.push('【建议步骤（照做，不要跳步）】');
        lines.push(...node.steps.map((step, index) => `${index + 1}. ${step}`));
    }
    lines.push('【主产物】');
    lines.push(node.deliverable);
    if (node.covers && node.covers.length > 0) {
        lines.push(`【必须覆盖的需求】${node.covers.join('、')}`);
    }
    if (node.inputs.length > 0) {
        lines.push('【输入】');
        lines.push(...node.inputs.slice(0, 12));
    }
    lines.push('【验收标准（逐条回应，一条都不许漏）】');
    lines.push(...node.acceptance.map((item) => {
        const check = item.check ? `〔机器核验：${describeCheck(item.check)}〕` : '〔人工/评审核验〕';
        return `${item.id} ${item.text} ${check}`;
    }));
    if (node.quality.length > 0) {
        lines.push('【质量要求】');
        lines.push(...node.quality.slice(0, 8));
    }
    lines.push('【纪律】');
    lines.push(node.readOnly ? '只读：不许创建、修改、删除任何文件，只能读取与检索。' : '可写：只改本任务声明的产物，不要动无关文件。');
    if (!node.readOnly) {
        lines.push('先落盘再报到：把完整内容写进产物文件，再用 dsh_workplan_report 交短摘要，长内容勿塞进 summary。');
    }
    lines.push('省 token 与防闲逛：只读取与本节点直接相关的文件，禁止扫描无关历史目录或文件；不要重复读同一个文件；不要跑与验收无关的命令；目标 3–8 步内落盘并立即调用 dsh_workplan_report 交卷。');
    lines.push('防截断：最终答复控制在 800 字以内。');
    if (gaps.length > 0) {
        lines.push(`【上一轮缺口（第 ${attempt} 次尝试，必须改掉）】`);
        lines.push(...gaps.slice(0, 8));
        if (gaps.some((gap) => /max-tokens|截断|输出过长/.test(gap))) {
            lines.push('上一轮因输出过长被截断：这次先写最小可用版本落盘，再调用 dsh_workplan_report 交卷。');
        }
    }
    if (extra && extra.trim().length > 0)
        lines.push('', extra.trim().slice(0, 4_000));
    lines.push('', reportProtocol(node));
    return lines.join('\n');
}
function describeCheck(check) {
    switch (check.kind) {
        case 'file':
            return `${check.path} 存在且至少 ${check.minBytes ?? 1} 字节`;
        case 'contains':
            return `${check.path} 含「${check.text.slice(0, 60)}」`;
        case 'absent':
            return `${check.path} 不含「${check.text.slice(0, 60)}」`;
        case 'chars':
            return `${check.path} 的汉字数在 ${check.min}-${check.max}`;
        case 'words':
            return `${check.path} 的英文单词数在 ${check.min}-${check.max}`;
        case 'lines':
            return `${check.path} 的非空行数在 ${check.min}-${check.max}`;
        case 'json_keys':
            return `${check.path} 是 JSON 且含顶层键 ${check.keys.join('、')}`;
        default:
            return '机器核验';
    }
}
