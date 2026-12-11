// 10.1.0 旧档迁移：9.1.0（schema v10）→ 10.1.0（schema v11）。
//
// 五条原则（缺一条就会让用户多年积累的旧计划变成“打不开”或“被改坏”）：
//   1) 只升不降：新档绝不改回旧 schema；
//   2) 缺字段就补默认值，绝不允许“因为旧档少一个字段而拒绝加载”；
//   3) 旧计划默认只读展示：axis=none、expandPolicy=never，不重新展开、不重跑；
//   4) 能认的旧字段全部搬过来（任务书、验收、质量、依赖、记录、报告、证据、
//      核验、失败原因、预算、用量、判难易、备注、待答问题），认不出的值才回退；
//   5) 任何结构错误（不是对象、没有计划号、没有可用子任务、解析异常）一律返回
//      null，绝不抛出、绝不写原文件；调用方（store.importLegacy）只复制一份新档。
import { DEFAULT_BUDGET, EFFORT_TIERS, SCHEMA_VERSION, TASK_KINDS, WORKLOADS, isRecord, numOf, textOf, } from './types.js';
import { acceptanceId, newNonce, stableId } from './ids.js';
import { defaultNodeBudget, estimateNodeTokens } from './ledger.js';
/* ───────────────────────── 一、旧值映射 ───────────────────────── */
/** 旧节点状态 → 新节点状态；repairing 归到 judging（都在等核验/返修） */
const OLD_NODE_STATE = {
    pending: 'pending',
    ready: 'ready',
    waiting: 'waiting',
    running: 'running',
    judging: 'judging',
    repairing: 'judging',
    done: 'done',
    blocked: 'blocked',
    skipped: 'skipped',
};
/** 旧计划状态 → 新计划状态；认不出时按“就绪”处理，绝不把旧档判成草稿 */
const OLD_PLAN_STATE = {
    draft: 'draft',
    'awaiting-confirm': 'awaiting-confirm',
    ready: 'ready',
    running: 'running',
    paused: 'paused',
    blocked: 'blocked',
    done: 'done',
    cancelled: 'cancelled',
};
/** 新 schema 认的档位来源；旧值不在表里就记 fallback（旧档兜底） */
const EFFORT_SOURCES = [
    'rule',
    'model',
    'manual',
    'escalated',
    'economy',
    'fallback',
];
const TITLE_MAX = 60;
const SUMMARY_MAX = 2_000;
const OPEN_QUESTIONS_MAX = 12;
const OPTIONS_MAX = 6;
const COMMAND_MAX = 500;
const NOTES_MAX = 50;
const PENDING_QUESTIONS_MAX = 5;
const FACTS_MAX = 40;
const FACT_VALUE_MAX = 500;
/* ───────────────────────── 二、宽进的小工具 ───────────────────────── */
/** 字符串数组：非字符串项直接丢，空白项也丢，绝不把对象塞进文本数组 */
function stringListOf(value, max = 50) {
    if (!Array.isArray(value))
        return [];
    const result = [];
    for (const item of value) {
        const text = textOf(item);
        if (text)
            result.push(text);
        if (result.length >= max)
            break;
    }
    return result;
}
/** 时间戳：只认有限数字，其它返回 null（不猜 0，避免看板显示 1970 年） */
function timeOf(value) {
    return typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : null;
}
/** 0..1 的置信度：必须保留小数（取整会把 0.7 变成 0），越界夹回 [0,1] */
function unitOf(value, fallback) {
    if (typeof value !== 'number' || !Number.isFinite(value))
        return fallback;
    return Math.min(1, Math.max(0, value));
}
/** 验收：对象取 id/text，纯字符串自动补 A1/A2…，空文本丢弃 */
function acceptanceOf(value) {
    if (!Array.isArray(value))
        return [];
    const result = [];
    for (const item of value) {
        if (isRecord(item)) {
            const id = textOf(item.id) || acceptanceId(result.length + 1);
            const text = textOf(item.text);
            if (text)
                result.push({ id, text });
        }
        else {
            const text = textOf(item);
            if (text)
                result.push({ id: acceptanceId(result.length + 1), text });
        }
    }
    return result;
}
/** 产物：路径取 path 或 ref；字节/指纹未知写 null，绝不伪造 */
function artifactsOf(value) {
    if (!Array.isArray(value))
        return [];
    const result = [];
    for (const item of value) {
        if (!isRecord(item))
            continue;
        const path = textOf(item.path) || textOf(item.ref);
        if (!path)
            continue;
        result.push({
            path,
            bytes: typeof item.bytes === 'number' && Number.isFinite(item.bytes)
                ? Math.max(0, Math.floor(item.bytes))
                : null,
            sha256: textOf(item.sha256) || null,
        });
    }
    return result;
}
/** 命令证据：只有 source=executed 且带真实退出码才算实测，其它记 self */
function commandsOf(value) {
    if (!Array.isArray(value))
        return [];
    const result = [];
    for (const item of value) {
        if (!isRecord(item))
            continue;
        const cmd = textOf(item.cmd);
        if (!cmd)
            continue;
        result.push({
            cmd: cmd.slice(0, COMMAND_MAX),
            exit: typeof item.exit === 'number' && Number.isFinite(item.exit) ? Math.floor(item.exit) : null,
            source: item.source === 'executed' ? 'executed' : 'self',
            outputTail: textOf(item.output) || null,
        });
    }
    return result;
}
/** 自检结果：只认 pass/fail/unverified；没有证据的项仍然保留，但不算通过 */
function checksOf(value) {
    if (!Array.isArray(value))
        return [];
    const result = [];
    for (const item of value) {
        if (!isRecord(item))
            continue;
        const id = textOf(item.id);
        if (!id)
            continue;
        const rawResult = textOf(item.result);
        const verdict = rawResult === 'pass' || rawResult === 'fail' || rawResult === 'unverified'
            ? rawResult
            : 'unverified';
        result.push({
            id,
            criterion: textOf(item.criterion),
            result: verdict,
            evidence: textOf(item.evidence),
        });
    }
    return result;
}
/** 结构化事实：键值都转成字符串，最多 40 条，避免把整段日志塞进报告 */
function factsOf(value) {
    if (!isRecord(value))
        return undefined;
    const facts = {};
    let count = 0;
    for (const [key, raw] of Object.entries(value)) {
        const name = key.trim();
        if (!name)
            continue;
        let text = '';
        if (typeof raw === 'string')
            text = raw.trim();
        else if (typeof raw === 'number' || typeof raw === 'boolean')
            text = String(raw);
        if (!text)
            continue;
        facts[name] = text.slice(0, FACT_VALUE_MAX);
        count += 1;
        if (count >= FACTS_MAX)
            break;
    }
    return count > 0 ? facts : undefined;
}
/** 交卷报告：状态/摘要/自检/产物/命令/待答问题逐项迁移，旧字段名要认 */
function reportOf(value) {
    if (!isRecord(value))
        return null;
    const rawStatus = textOf(value.status);
    const status = rawStatus === 'done' || rawStatus === 'blocked' || rawStatus === 'partial'
        ? rawStatus
        : 'blocked';
    // 9.1.0 把自检写在 acceptance 里，10.x 叫 checks：两种都要认
    const rawChecks = Array.isArray(value.checks)
        ? value.checks
        : Array.isArray(value.acceptance)
            ? value.acceptance
            : [];
    const facts = factsOf(value.facts);
    return {
        status,
        summary: textOf(value.summary).slice(0, SUMMARY_MAX),
        checks: checksOf(rawChecks),
        artifacts: artifactsOf(value.artifacts),
        commands: commandsOf(value.commands),
        openQuestions: stringListOf(value.openQuestions, OPEN_QUESTIONS_MAX),
        question: textOf(value.question) || null,
        options: stringListOf(value.options, OPTIONS_MAX),
        ...(facts ? { facts } : {}),
    };
}
/** 旧核验结论：只搬已记录的结论，不替用户“补通过” */
function verifyOf(value) {
    if (!isRecord(value))
        return null;
    return {
        passed: value.passed === true,
        checks: checksOf(value.checks),
        gaps: stringListOf(value.gaps, 20),
        evidenceOk: value.evidenceOk === true,
    };
}
/** 旧失败信息：message 给内部、publicMessage 给用户，两者都缺就写“旧档失败” */
function failureOf(value) {
    if (!isRecord(value))
        return null;
    const message = textOf(value.message);
    const publicMessage = textOf(value.publicMessage);
    return {
        code: textOf(value.code) || 'LEGACY_FAILURE',
        message: message || '旧档失败',
        publicMessage: publicMessage || message || '旧档失败',
        retryable: value.retryable === true,
    };
}
/* ───────────────────────── 三、单个子任务 → 工作包 ───────────────────────── */
/**
 * 旧 Subtask（+ 对应 record）→ 新 WorkNode。
 * 结构不完整（缺 id 或 title）返回 null；其余字段缺什么补什么。
 */
function nodeOf(subtask, record) {
    if (!isRecord(subtask))
        return null;
    const id = textOf(subtask.id);
    const title = textOf(subtask.title).slice(0, TITLE_MAX);
    if (!id || !title)
        return null;
    const raw = isRecord(record) ? record : {};
    const rawTier = textOf(subtask.effortTier);
    const effort = EFFORT_TIERS.includes(rawTier)
        ? rawTier
        : 'heavy';
    // 档位来源能认就沿用（rule/model/manual/...），认不出记 fallback；
    // 旧计划本身 expandPolicy=never，来源只用于看板展示，不会触发重跑或升档
    const rawSource = textOf(subtask.effortSource);
    const effortSource = EFFORT_SOURCES.includes(rawSource)
        ? rawSource
        : 'fallback';
    const rawHint = isRecord(subtask.effortHint) ? subtask.effortHint : null;
    const hintTier = rawHint ? textOf(rawHint.tier) : '';
    const effortHint = rawHint && EFFORT_TIERS.includes(hintTier)
        ? {
            tier: hintTier,
            confidence: unitOf(rawHint.confidence, 0.5),
        }
        : undefined;
    const rawWorkload = textOf(subtask.workload);
    const workload = WORKLOADS.includes(rawWorkload)
        ? rawWorkload
        : 'medium';
    const rawKind = textOf(subtask.kind);
    const taskKind = TASK_KINDS.includes(rawKind)
        ? rawKind
        : 'mixed';
    const state = OLD_NODE_STATE[textOf(raw.state)] ?? 'pending';
    const node = {
        id,
        kind: 'package',
        parentId: null,
        title,
        goal: textOf(subtask.goal),
        inputs: stringListOf(subtask.inputs),
        deliverable: textOf(subtask.deliverable),
        acceptance: acceptanceOf(subtask.acceptance),
        quality: stringListOf(subtask.quality),
        dependsOn: stringListOf(subtask.dependsOn),
        readOnly: subtask.readOnly === true,
        workload,
        taskKind,
        // 旧档一律不展开、不重跑：只读展示，P7 再交给用户决定是否重拆
        axis: 'none',
        expandPolicy: 'never',
        laneHints: [],
        effort,
        effortSource,
        ...(effortHint ? { effortHint } : {}),
        budget: defaultNodeBudget(Math.max(800, numOf(raw.estimatedTokens, 2_000, 0, 100_000))),
        state,
        attempts: numOf(raw.attempts, 0, 0, 100),
        repairs: numOf(raw.repairs, 0, 0, 100),
        startedAt: timeOf(raw.startedAt),
        finishedAt: timeOf(raw.finishedAt),
        report: reportOf(raw.report),
        verify: verifyOf(raw.verify),
        failure: failureOf(raw.failure),
        nonce: textOf(subtask.nonce) || newNonce(),
    };
    node.budget.estimated = estimateNodeTokens(node);
    return node;
}
/* ───────────────────────── 四、整档迁移 ───────────────────────── */
/**
 * 迁移一份旧档。
 * 返回 null 的四种情况：不是对象、没有计划号、没有子任务数组、一个可用节点都没有。
 * 任何内部异常也一律吞掉并返回 null —— 坏档只影响它自己，绝不影响启动。
 */
export function migrateLegacyPlan(raw, now = Date.now()) {
    try {
        if (!isRecord(raw))
            return null;
        // 旧文件两种形态：{schemaVersion, plan:{...}} 或直接就是 plan 本体
        const source = isRecord(raw.plan) ? raw.plan : raw;
        const planId = textOf(source.planId);
        const subtasks = Array.isArray(source.subtasks) ? source.subtasks : [];
        if (!planId || subtasks.length === 0)
            return null;
        const records = isRecord(source.records) ? source.records : {};
        const nodes = [];
        for (const subtask of subtasks) {
            if (!isRecord(subtask))
                continue;
            const id = textOf(subtask.id);
            const node = nodeOf(subtask, id ? records[id] : undefined);
            if (node)
                nodes.push(node);
        }
        if (nodes.length === 0)
            return null;
        const state = OLD_PLAN_STATE[textOf(source.state)] ?? 'ready';
        const oldBudget = isRecord(source.budget) ? source.budget : {};
        const oldUsage = isRecord(source.usage) ? source.usage : {};
        const oldTriage = isRecord(source.triage) ? source.triage : {};
        const task = textOf(source.task) || textOf(source.taskSummary) || '旧计划';
        const fallbackBrief = task.slice(0, 200);
        // 预算：旧上限能认就沿用，但不能小于“已有节点数”与默认上限（否则旧计划一打开就超支）
        const maxTokens = numOf(oldBudget.maxTokens, DEFAULT_BUDGET.maxTokens, 2_000, 10_000_000);
        const maxNodes = Math.max(DEFAULT_BUDGET.maxNodes, nodes.length, numOf(oldBudget.maxSubtasks, 0, 0, 500));
        const reserveTokens = Math.min(numOf(oldBudget.reserveTokens, DEFAULT_BUDGET.reserveTokens, 0, 10_000_000), maxTokens);
        const quality = textOf(source.qualityMode);
        const qualityMode = quality === 'quality' || quality === 'economy' ? quality : 'balanced';
        const triageSource = textOf(oldTriage.source);
        return {
            schemaVersion: SCHEMA_VERSION,
            planId,
            sessionId: textOf(source.sessionId),
            sourceMessageId: textOf(source.sourceMessageId) || null,
            fingerprint: textOf(source.fingerprint) || stableId(task),
            cwd: textOf(source.cwd) || process.cwd(),
            task,
            intent: textOf(source.intent) || fallbackBrief,
            taskSummary: textOf(source.taskSummary) || fallbackBrief,
            createdAt: numOf(source.createdAt, now, 0),
            updatedAt: numOf(source.updatedAt, now, 0),
            state,
            nodes,
            budget: {
                maxNodes,
                maxRequests: numOf(oldBudget.maxRequests, DEFAULT_BUDGET.maxRequests, 1, 500),
                maxTokens,
                reserveTokens,
            },
            usage: {
                requests: numOf(oldUsage.requests, 0, 0),
                inputTokens: numOf(oldUsage.inputTokens, 0, 0),
                outputTokens: numOf(oldUsage.outputTokens, 0, 0),
                cacheReadTokens: numOf(oldUsage.cacheReadTokens, 0, 0),
                cacheWriteTokens: numOf(oldUsage.cacheWriteTokens, 0, 0),
                estimatedTokens: numOf(oldUsage.estimatedTokens, 0, 0),
            },
            triage: {
                kind: textOf(oldTriage.kind) === 'simple' ? 'simple' : 'complex',
                confidence: unitOf(oldTriage.confidence, 0.5),
                reason: textOf(oldTriage.reason).slice(0, 200),
                source: triageSource === 'rule' || triageSource === 'model' ? triageSource : 'fallback',
            },
            notes: stringListOf(source.notes, NOTES_MAX),
            pendingQuestions: stringListOf(source.pendingQuestions, PENDING_QUESTIONS_MAX),
            degradation: textOf(source.degradation) || null,
            // 旧档没有结构化解策日志；空数组而不是伪造记录
            decisions: [],
            effortMode: source.effortMode === 'uniform' ? 'uniform' : 'adaptive',
            qualityMode,
            economyMode: source.economyMode === true,
            // 只读展示标记：看板据此禁用暂停/取消，执行器不会把它当新计划重跑
            legacy: true,
        };
    }
    catch {
        // 旧档再坏也不能让插件起不来
        return null;
    }
}
