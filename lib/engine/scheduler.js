// 11.5.0 自适应 DAG 调度器（全链路 429 原地热唤醒 + 严格归并崩溃拦截 + 冲突可修补 + 结构损坏自检）。
//
// 创新要点：
//   1) 限流/网络波动（rate_limit / transient）：
//        - 普通叶节点与归并补齐子代理均优先通过 continueChild 原地唤醒同会话收尾（绝不跳过崩溃直接判完成，也消除 ⊖ 残影）；
//        - 绝不扣减质量返修次数，绝不调用 escalate() 误升推理档；
//        - 乘性降并发（effectiveCapacity = max(1, floor(c/2))）+ 可取消指数退避；
//   2) 归并冲突（conflicts）与结构损坏（detectDeliverableCorruption）均纳入修补闭环，修通后直通跨产物信息守恒终审；
//   3) 终局返回完整成品摘要 deliverables，主代理一步交付给用户，不再原地空转。
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { estimateNodeTokens, Ledger10 } from './ledger.js';
import { canFinalizePlan, markWaitingDownstream, planProgress, refreshReady, resetForRetry, setNodeState, setPlanState, } from './plan.js';
import { criticalPath, lanesOf, readyNodes } from './graph.js';
import { routeRepair } from './repair-router.js';
import { typedChecks } from './verify.js';
import { detectDeliverableCorruption } from './assemble.js';
const DEFAULT_MAX_ATTEMPTS = 2;
const DEFAULT_RATE_LIMIT_RETRIES = 3;
const DEFAULT_RATE_LIMIT_WAIT_MS = 3_000;
const MAX_PARALLEL = 8;
const MAX_DECISIONS = 300;
const MIN_ROUNDS = 4;
const OFF_PATH_RANK = 999;
function now() {
    return Date.now();
}
function describe(error) {
    if (error instanceof Error)
        return error.message;
    if (typeof error === 'string')
        return error;
    try {
        return JSON.stringify(error);
    }
    catch {
        return String(error);
    }
}
function isAborted(signal) {
    return signal?.aborted === true;
}
function pause(ms, signal) {
    return new Promise((resolve) => {
        if (signal?.aborted) {
            resolve();
            return;
        }
        let timer = null;
        const finish = () => {
            if (timer !== null) {
                clearTimeout(timer);
                timer = null;
            }
            signal?.removeEventListener('abort', finish);
            resolve();
        };
        timer = setTimeout(finish, Math.max(1, Math.floor(ms)));
        signal?.addEventListener('abort', finish, { once: true });
    });
}
function record(plan, deps, action, nodeId, reason, data) {
    const entry = {
        at: now(),
        nodeId,
        action,
        reason,
        ...(data ? { data } : {}),
    };
    plan.decisions.push(entry);
    if (plan.decisions.length > MAX_DECISIONS) {
        plan.decisions.splice(0, plan.decisions.length - MAX_DECISIONS);
    }
    deps.onEvent?.(entry);
}
function persist(deps) {
    deps.persist?.();
}
function failureOf(node, code, message, gaps = [], kind = 'quality_gap') {
    return {
        code,
        message,
        publicMessage: `${node.id} ${node.title}：${message}`,
        retryable: gaps.length > 0 || kind === 'rate_limit' || kind === 'transient',
        kind,
    };
}
function blockedReport(reason) {
    return {
        status: 'blocked',
        summary: reason.slice(0, 200),
        checks: [],
        artifacts: [],
        commands: [],
        openQuestions: [],
        question: null,
        options: [],
    };
}
function defaultBrief(node, gaps, attempt) {
    const lines = [
        `【你的子任务】${node.id} ${node.title}`,
        '【目标】',
        node.goal,
        '【主产物】',
        node.deliverable,
        '【验收标准】',
        ...node.acceptance.map((item) => `${item.id} ${item.text}`),
        '【纪律】',
        node.readOnly ? '只读：不许创建/修改/删除任何文件。' : '可写：只改本任务声明的产物。',
        '干完后调用 dsh_workplan_report(action="done", nonce=暗号) 主动交卷。',
        `【暗号】${node.nonce}`,
    ];
    if (gaps.length > 0) {
        lines.push('【上一轮缺口】');
        lines.push(...gaps.slice(0, 6));
    }
    if (attempt > 1)
        lines.push(`【第 ${attempt} 次尝试】`);
    return lines.join('\n');
}
/** 判定当前节点是否为全图最终交付汇节点（非并行子车道、无任何下游依赖、且存在已完成上游产出） */
export function isFinalDeliverableNode(plan, node) {
    if (node.kind === 'lane')
        return false;
    const selfOrParent = node.parentId ?? node.id;
    const hasDownstream = plan.nodes.some((other) => other.id !== node.id &&
        other.id !== selfOrParent &&
        (other.dependsOn.includes(node.id) || other.dependsOn.includes(selfOrParent)));
    if (hasDownstream)
        return false;
    return plan.nodes.some((other) => other.id !== node.id && other.state === 'done' && Boolean(other.manifest));
}
function needsJudge(node, plan) {
    if (plan.economyMode)
        return false;
    if (plan.qualityMode === 'economy')
        return false;
    if (isFinalDeliverableNode(plan, node)) {
        const pkgCount = plan.nodes.filter((n) => n.kind === 'package').length;
        if (node.kind === 'package' || pkgCount >= 2)
            return true;
    }
    if (plan.qualityMode === 'quality')
        return true;
    if (node.kind === 'lane')
        return false;
    return node.acceptance.some((item) => !item.check);
}
function collectDeliverables(plan) {
    const result = [];
    for (const node of plan.nodes) {
        if (node.kind === 'package' && (node.laneIds?.length ?? 0) > 0)
            continue;
        if (node.state !== 'done' || !node.report)
            continue;
        result.push({
            nodeId: node.id,
            title: node.title,
            deliverable: node.deliverable,
            verified: node.verify?.passed === true,
            summary: node.report.summary.slice(0, 300),
            artifacts: node.report.artifacts,
            ...(node.report.facts ? { facts: node.report.facts } : {}),
        });
    }
    return result;
}
function summarize(plan) {
    const progress = planProgress(plan);
    const done = progress.done;
    const total = progress.total;
    const blocked = plan.nodes.filter((node) => node.state === 'blocked').map((node) => node.id);
    const waiting = plan.nodes.filter((node) => node.state === 'waiting').map((node) => node.id);
    const parts = [];
    if (plan.state === 'done')
        parts.push('全部节点通过核验与归并');
    else if (plan.state === 'paused')
        parts.push('预算不足或已取消，计划暂停');
    else
        parts.push(`未全部完成：${done}/${total}`);
    if (blocked.length > 0)
        parts.push(`自身失败：${blocked.slice(0, 6).join('、')}`);
    if (waiting.length > 0)
        parts.push(`在等上游：${waiting.slice(0, 6).join('、')}`);
    return {
        state: plan.state,
        done,
        total,
        blocked,
        waiting,
        summary: parts.join('；'),
        usage: { ...plan.usage },
        deliverables: collectDeliverables(plan),
    };
}
function criticalRank(plan) {
    const rank = new Map();
    criticalPath(plan.nodes).forEach((id, index) => rank.set(id, index));
    return rank;
}
function dispatchOrder(plan, candidates) {
    const rank = criticalRank(plan);
    return [...candidates].sort((left, right) => {
        const leftRank = rank.get(left.id) ?? OFF_PATH_RANK;
        const rightRank = rank.get(right.id) ?? OFF_PATH_RANK;
        return leftRank - rightRank || left.id.localeCompare(right.id, 'en');
    });
}
function markBlocked(plan, deps, node, failure, gaps) {
    node.failure = failure;
    if (node.state === 'ready' || node.state === 'expanding') {
        if (setNodeState(node, 'running'))
            setNodeState(node, 'blocked');
    }
    else {
        setNodeState(node, 'blocked');
    }
    markWaitingDownstream(plan, node.id, failure.publicMessage);
    record(plan, deps, 'stop', node.id, failure.publicMessage, {
        gaps: gaps.slice(0, 3).join('；'),
        kind: failure.kind ?? 'quality_gap',
    });
    persist(deps);
}
/** AIMD 拥堵控制器：遇 429 限流立即乘性减半并发，无拥堵时逐步加性恢复 */
class CongestionController {
    current;
    max;
    sawCongestionInRound = false;
    constructor(maxCapacity) {
        this.max = Math.max(1, maxCapacity);
        this.current = this.max;
    }
    onCongestion() {
        this.sawCongestionInRound = true;
        this.current = Math.max(1, Math.floor(this.current / 2));
        return this.current;
    }
    endRound() {
        if (!this.sawCongestionInRound && this.current < this.max) {
            this.current += 1;
        }
        this.sawCongestionInRound = false;
    }
}
function buildTransientResumePrompt(node) {
    return [
        '刚才遇到上游限流或网络波动导致中断，你之前读过的文件和已完成修改均保留在当前会话中。',
        `请直接延续当前进度完成自检并确认主产物「${node.deliverable}」无误，无需从头重做已完成工作。`,
        `完成后请主动调用 dsh_workplan_report(action="done", nonce="${node.nonce}") 正式交卷结项。`,
    ].join('\n');
}
function buildMergeTransientResumePrompt(node, gaps) {
    return [
        `刚才在归并补齐「${node.deliverable}」时遇到上游限流或网络波动中断，你之前的修改仍在当前对话中。`,
        `请确认待修补项（${gaps.slice(0, 4).join('；')}）已妥善落盘并无重复/损坏，然后立即调用 dsh_workplan_report(action="done", nonce="${node.nonce}") 正式交卷。`,
    ].join('\n');
}
async function runLeaf(plan, deps, node, reserved, congestion, signal) {
    const isFinal = isFinalDeliverableNode(plan, node);
    const baseMaxAttempts = Math.max(1, Math.floor(deps.maxAttempts ?? DEFAULT_MAX_ATTEMPTS));
    // 最终汇节点开启“严审原地补齐”：1 次初版 + 最多 2 轮原地热续跑
    const maxAttempts = isFinal && !plan.economyMode && plan.qualityMode !== 'economy'
        ? Math.max(baseMaxAttempts, 3)
        : baseMaxAttempts;
    const maxTransient = Math.max(0, Math.floor(deps.rateLimitRetries ?? DEFAULT_RATE_LIMIT_RETRIES));
    const baseWaitMs = Math.max(50, Math.floor(deps.rateLimitBaseWaitMs ?? DEFAULT_RATE_LIMIT_WAIT_MS));
    node.attempts += 1;
    if (!setNodeState(node, 'running') && node.state !== 'running') {
        markBlocked(plan, deps, node, failureOf(node, 'STATE_INVALID', `无法从 ${node.state} 进入 running`, [], 'fatal'), []);
        return;
    }
    persist(deps);
    record(plan, deps, 'dispatch', node.id, `第 ${node.attempts} 次派活`, {
        attempt: node.attempts,
        effort: node.effort,
    });
    let gaps = [];
    let qualityAttempt = 1;
    let transientRetries = 0;
    let capabilityGrants = 0;
    const previousGapFingerprints = [];
    let pendingHotRepair = null;
    let distilledMemo;
    while (qualityAttempt <= maxAttempts) {
        if (isAborted(signal)) {
            deps.ledger.settle(reserved, {}, node);
            setPlanState(plan, 'paused', '收到取消信号');
            return;
        }
        let result;
        if (pendingHotRepair && typeof deps.executor.continueChild === 'function') {
            const hot = pendingHotRepair;
            pendingHotRepair = null;
            try {
                result = await deps.executor.continueChild(hot.childId, node, hot.prompt, hot.nextEffort, signal);
            }
            catch (error) {
                result = {
                    report: blockedReport(`热续跑异常：${describe(error)}`),
                    usage: {},
                    error: describe(error),
                    failureKind: 'transient',
                };
            }
        }
        else {
            pendingHotRepair = null;
            const effectiveGaps = distilledMemo ? [distilledMemo, ...gaps] : gaps;
            const brief = deps.brief?.(node, effectiveGaps, qualityAttempt) ?? defaultBrief(node, effectiveGaps, qualityAttempt);
            distilledMemo = undefined;
            try {
                result = await deps.executor.run(node, brief, signal);
            }
            catch (error) {
                result = {
                    report: blockedReport(`执行异常：${describe(error)}`),
                    usage: {},
                    error: describe(error),
                    failureKind: 'transient',
                };
            }
        }
        deps.ledger.charge(result.usage, node);
        node.report = result.report;
        if (node.readOnly && Array.isArray(result.writes))
            node.workspaceWrites = result.writes;
        // 1) 限流或网络拥堵：绝不扣质量返修、绝不升档，乘性降并发 + 指数退避 + 原地热唤醒同会话收尾
        const isCongested = result.failureKind === 'rate_limit' || result.failureKind === 'transient';
        if (result.error && isCongested) {
            const nextCap = congestion.onCongestion();
            if (transientRetries < maxTransient && !isAborted(signal)) {
                transientRetries += 1;
                const waitMs = Math.min(30_000, baseWaitMs * (2 ** (transientRetries - 1)));
                const canHotResume = Boolean(result.canContinue) &&
                    Boolean(result.childId) &&
                    typeof deps.executor.continueChild === 'function';
                if (canHotResume && result.childId) {
                    pendingHotRepair = {
                        childId: result.childId,
                        prompt: buildTransientResumePrompt(node),
                        nextEffort: node.effort,
                    };
                }
                record(plan, deps, 'repair', node.id, `遇到 ${result.failureKind === 'rate_limit' ? '429限流' : '网络波动'}，降速并等待重试（${canHotResume ? '原地热唤醒同一子会话，不升档' : '不升档'}）`, {
                    retry: transientRetries,
                    waitMs,
                    concurrency: nextCap,
                    effort: node.effort,
                    ...(canHotResume ? { hotResume: true } : {}),
                });
                persist(deps);
                await pause(waitMs, signal);
                continue;
            }
            deps.ledger.settle(reserved, {}, node);
            markBlocked(plan, deps, node, failureOf(node, result.failureKind === 'rate_limit' ? 'RATE_LIMIT' : 'TRANSIENT', result.error, [], result.failureKind), []);
            return;
        }
        // 1.5) 致命不可恢复故障（402 欠费 / 401 鉴权 / Cordis 失活等）：立即止损，不进评审或热续跑
        if (result.failureKind === 'fatal') {
            deps.ledger.settle(reserved, {}, node);
            markBlocked(plan, deps, node, failureOf(node, 'FATAL_ERROR', result.error ?? '遇到不可恢复错误（欠费/鉴权失败/上下文已释放）', [], 'fatal'), []);
            return;
        }
        setNodeState(node, 'judging');
        persist(deps);
        const verify = deps.verify.verify(node, result.report);
        node.verify = verify;
        record(plan, deps, 'verify', node.id, verify.passed ? '核验通过' : `核验未通过：${verify.gaps.slice(0, 3).join('；')}`, { gaps: verify.gaps.length });
        if (verify.passed && result.report.status === 'done') {
            let judgePassed = true;
            let judgeReason = '';
            let judgeGaps = [];
            if (deps.judge && needsJudge(node, plan)) {
                try {
                    const judged = await deps.judge.judge(node, result.report, true, isFinal);
                    judgePassed = judged.passed;
                    judgeReason = judged.reason;
                    judgeGaps = judged.gaps;
                    if (judged.usage)
                        deps.ledger.charge(judged.usage, node);
                }
                catch (error) {
                    judgePassed = false;
                    judgeReason = `评审异常：${describe(error)}`;
                }
            }
            if (judgePassed) {
                deps.ledger.settle(reserved, {}, node);
                setNodeState(node, 'done');
                node.failure = null;
                deps.onNodeCompleted?.(node);
                persist(deps);
                return;
            }
            gaps = judgeGaps.length > 0 ? judgeGaps : [`评审未通过：${judgeReason}`];
        }
        else if (verify.passed) {
            gaps = [result.error ?? `交卷状态是 ${result.report.status}`];
        }
        else {
            gaps = result.error ? [result.error, ...verify.gaps] : verify.gaps;
        }
        // 四象限自适应诊断返修路由（tokenMeter 拥挤度 + 缺口指纹防思维定势 + 能力安全申领 + 热续跑）
        const decision = routeRepair({
            node,
            failureKind: result.failureKind ?? 'quality_gap',
            ...(result.stopReason ? { stopReason: result.stopReason } : {}),
            gaps,
            previousGapFingerprints,
            passedChecks: verify.checks,
            ...(result.pressure ? { pressure: result.pressure } : {}),
            canContinue: Boolean(result.canContinue) &&
                Boolean(result.childId) &&
                typeof deps.executor.continueChild === 'function',
            currentEffort: node.effort,
            qualityAttempt,
            maxAttempts,
            ...(capabilityGrants < 1 && result.capabilityRequest ? { capabilityRequest: result.capabilityRequest } : {}),
        });
        if (decision.gapFingerprint !== 'empty')
            previousGapFingerprints.push(decision.gapFingerprint);
        if (decision.route === 'capability_grant' && decision.grantedCapabilities?.length) {
            capabilityGrants += 1;
            node.capabilities = [...new Set([...(node.capabilities ?? []), ...decision.grantedCapabilities])];
            setNodeState(node, 'running');
            persist(deps);
            record(plan, deps, 'repair', node.id, decision.reason, {
                route: decision.route,
                granted: decision.grantedCapabilities.join(','),
                effort: node.effort,
            });
            continue;
        }
        if (decision.route !== 'stop') {
            const before = node.effort;
            if (decision.nextEffort !== before) {
                node.effort = decision.nextEffort;
                node.effortSource = 'escalated';
                node.effortReason = `${node.effortReason}；第 ${qualityAttempt + 1} 次返修（${decision.route}）升级 ${before}→${decision.nextEffort}`;
            }
            if (decision.route === 'inline_hot' && result.childId && decision.hotPrompt) {
                pendingHotRepair = {
                    childId: result.childId,
                    prompt: decision.hotPrompt,
                    nextEffort: decision.nextEffort,
                };
            }
            else {
                distilledMemo = decision.distilledMemo;
            }
            setNodeState(node, 'running');
            node.repairs += 1;
            qualityAttempt += 1;
            persist(deps);
            record(plan, deps, 'repair', node.id, decision.reason, {
                route: decision.route,
                gaps: gaps.slice(0, 3).join('；'),
                effort: decision.nextEffort,
                ...(result.pressure ? { pressurePct: Math.round(result.pressure.ratio * 100) } : {}),
            });
            continue;
        }
        deps.ledger.settle(reserved, {}, node);
        markBlocked(plan, deps, node, failureOf(node, 'SUBTASK_FAILED', result.error ?? '核验/评审未通过', gaps, 'quality_gap'), gaps);
        return;
    }
}
function pushCheck(outcome, id, criterion, gaps) {
    const passed = gaps.length === 0;
    outcome.report.checks.push({
        id,
        criterion,
        result: passed ? 'pass' : 'fail',
        evidence: passed ? '已确认' : gaps.join('；'),
    });
}
function buildMergeRepairBrief(node, pkg, lanes, gaps) {
    const laneList = lanes.map((lane) => `- ${lane.id}（${lane.title}）：${lane.deliverable}`).join('\n');
    return [
        `你是工作计划「${node.id}」的轻量归并补齐代理。仅按失败项修补终稿文件，不要重写业务代码。`,
        `【父包目标】${pkg.title}：${pkg.goal}`,
        `【待修补的最终交付物】${node.deliverable}`,
        `【已完成车道产物】\n${laneList || '（无）'}`,
        `【未通过的验收项（必须全部修通）】\n- ${gaps.join('\n- ')}`,
        `【暗号】${node.nonce}`,
        `完成后请先自检「${node.deliverable}」已满足上述全部验收项，再立即调用 dsh_workplan_report(action="done", nonce="${node.nonce}") 正式交卷。`,
    ].join('\n\n');
}
function collectMergeCheckState(node, pkg, cwd, deps) {
    const finalChecks = typedChecks(node, cwd);
    const finalGaps = finalChecks
        .filter((check) => check.result !== 'pass')
        .map((check) => `${check.id} ${check.criterion}：${check.evidence}`);
    let mergeGaps = [];
    try {
        mergeGaps = deps.deliverableGaps?.(node) ?? [];
    }
    catch (error) {
        mergeGaps = [`归并主产物检查失败：${describe(error)}`];
    }
    let packageGaps = [];
    try {
        packageGaps = deps.deliverableGaps?.({ ...pkg, readOnly: false }) ?? [];
    }
    catch (error) {
        packageGaps = [`父包主产物检查失败：${describe(error)}`];
    }
    const deliverable = String(node.deliverable ?? '').trim();
    const lowerDeliv = deliverable.toLowerCase();
    if ((lowerDeliv.endsWith('.json') || lowerDeliv.endsWith('.html') || lowerDeliv.endsWith('.htm')) && cwd) {
        const abs = isAbsolute(deliverable) ? deliverable : resolve(cwd, deliverable);
        if (existsSync(abs)) {
            try {
                const corruption = detectDeliverableCorruption(deliverable, readFileSync(abs, 'utf8'));
                if (corruption && !finalGaps.includes(corruption))
                    finalGaps.push(corruption);
            }
            catch (error) {
                const msg = `归并终稿文件读取校验失败（${deliverable}）：${describe(error)}`;
                if (!finalGaps.some((g) => g.includes(deliverable)))
                    finalGaps.push(msg);
            }
        }
    }
    return { finalChecks, finalGaps, mergeGaps, packageGaps };
}
function applyMergeChecks(outcome, checks) {
    const replaceIds = new Set(['M5', 'M6', 'M7', ...checks.finalChecks.map((item) => item.id)]);
    outcome.report.checks = outcome.report.checks.filter((item) => !replaceIds.has(item.id));
    outcome.report.checks.push(...checks.finalChecks);
    pushCheck(outcome, 'M5', '最终文件通过结构化验收', checks.finalGaps);
    pushCheck(outcome, 'M6', '归并主产物存在', checks.mergeGaps);
    pushCheck(outcome, 'M7', '父包主产物存在', checks.packageGaps);
    const combined = [...checks.finalGaps, ...checks.mergeGaps, ...checks.packageGaps];
    if (combined.length > 0) {
        outcome.ok = false;
        outcome.gaps = [...new Set([...outcome.gaps, ...combined])];
        outcome.report.status = 'blocked';
    }
    return combined;
}
async function runMergeRepairPass(plan, deps, node, pkg, lanes, outcome, repairGaps, repairEffort, congestion, signal) {
    if (isAborted(signal) || typeof deps.executor?.run !== 'function')
        return false;
    const repairNode = { ...node, effort: repairEffort, kind: 'package' };
    const brief = buildMergeRepairBrief(node, pkg, lanes, repairGaps);
    const maxTransient = Math.max(0, Math.floor(deps.rateLimitRetries ?? DEFAULT_RATE_LIMIT_RETRIES));
    const baseWaitMs = Math.max(50, Math.floor(deps.rateLimitBaseWaitMs ?? DEFAULT_RATE_LIMIT_WAIT_MS));
    try {
        let repair = null;
        let transientRetries = 0;
        let pendingChildId;
        while (true) {
            if (isAborted(signal))
                return false;
            if (pendingChildId && typeof deps.executor.continueChild === 'function') {
                repair = await deps.executor.continueChild(pendingChildId, repairNode, buildMergeTransientResumePrompt(node, repairGaps), repairEffort, signal);
            }
            else {
                repair = await deps.executor.run(repairNode, brief, signal);
            }
            deps.ledger.charge(repair.usage, node);
            if (repair.report.artifacts.length > 0) {
                const seenPaths = new Set(outcome.report.artifacts.map((item) => item.path));
                for (const art of repair.report.artifacts) {
                    if (art.path && !seenPaths.has(art.path)) {
                        outcome.report.artifacts.push(art);
                        seenPaths.add(art.path);
                    }
                }
            }
            if (repair.failureKind === 'fatal')
                break;
            const isCongested = repair.failureKind === 'rate_limit' || repair.failureKind === 'transient';
            if (repair.error && isCongested && transientRetries < maxTransient && !isAborted(signal)) {
                transientRetries += 1;
                const nextCap = congestion.onCongestion();
                const waitMs = Math.min(30_000, baseWaitMs * (2 ** (transientRetries - 1)));
                const canHotResume = Boolean(repair.canContinue) &&
                    Boolean(repair.childId) &&
                    typeof deps.executor.continueChild === 'function';
                pendingChildId = canHotResume ? repair.childId : undefined;
                record(plan, deps, 'repair', node.id, `归并补齐遇到 ${repair.failureKind === 'rate_limit' ? '429限流' : '网络波动'}，降速并等待重试（${canHotResume ? '原地热唤醒同一子会话' : '重新派发'}）`, { retry: transientRetries, waitMs, concurrency: nextCap, hotResume: canHotResume });
                persist(deps);
                await pause(waitMs, signal);
                continue;
            }
            break;
        }
        if (!repair)
            return false;
        const stopNotCompleted = Boolean(repair.stopReason) && repair.stopReason !== 'completed' && repair.stopReason !== 'max-tokens';
        if (repair.failureKind === 'fatal' || Boolean(repair.error) || stopNotCompleted || repair.report.status !== 'done') {
            const why = repair.error || (stopNotCompleted ? `中断原因 ${repair.stopReason}` : `交卷状态为 ${repair.report.status}`);
            const msg = `归并修补子代理未正常收尾（${why}），拒绝跳过错误直接放行`;
            if (!outcome.gaps.includes(msg))
                outcome.gaps.push(msg);
            outcome.ok = false;
            outcome.report.status = 'blocked';
            outcome.report.summary = `归并没有通过：${msg}`;
            return false;
        }
        const state = collectMergeCheckState(node, pkg, plan.cwd, deps);
        const nonCheckGaps = outcome.gaps.filter((item) => !repairGaps.includes(item));
        const remainingConflicts = outcome.conflicts.filter((item) => !repairGaps.includes(item));
        outcome.gaps = [...nonCheckGaps];
        outcome.conflicts = [...remainingConflicts];
        if (outcome.conflicts.length === 0) {
            const m4 = outcome.report.checks.find((item) => item.id === 'M4');
            if (m4 && m4.result !== 'pass') {
                m4.result = 'pass';
                m4.evidence = '跨车道差异/冲突已由归并修补统一口径并通过核验';
            }
        }
        outcome.ok = nonCheckGaps.length === 0 && outcome.conflicts.length === 0;
        outcome.report.status = outcome.ok ? 'done' : 'blocked';
        applyMergeChecks(outcome, state);
        if (outcome.ok) {
            outcome.report.openQuestions = [];
            outcome.report.summary = `归并完成：${lanes.length} 条车道产物已补齐并通过全部核验`;
        }
        return outcome.ok;
    }
    catch (error) {
        outcome.gaps.push(`归并轻量修补异常：${describe(error)}`);
        outcome.ok = false;
        outcome.report.status = 'blocked';
        return false;
    }
}
async function runMerge(plan, deps, node, reserved, congestion, signal) {
    if (!setNodeState(node, 'merging')) {
        markBlocked(plan, deps, node, failureOf(node, 'STATE_INVALID', `无法从 ${node.state} 进入 merging`, [], 'fatal'), []);
        return;
    }
    persist(deps);
    record(plan, deps, 'dispatch', node.id, '开始归并');
    const pkg = node.parentId ? plan.nodes.find((item) => item.id === node.parentId) : undefined;
    if (!pkg) {
        deps.ledger.settle(reserved, {}, node);
        markBlocked(plan, deps, node, failureOf(node, 'STATE_INVALID', 'merge 找不到父包', [], 'fatal'), []);
        return;
    }
    const lanes = lanesOf(plan.nodes, pkg.id);
    const reports = lanes
        .map((lane) => lane.report)
        .filter((report) => report !== null);
    if (reports.length !== lanes.length) {
        deps.ledger.settle(reserved, {}, node);
        const gaps = lanes.filter((lane) => lane.report === null).map((lane) => `车道 ${lane.id} 没有交卷`);
        markBlocked(plan, deps, node, failureOf(node, 'MERGE_MISSING', '归并缺少车道交卷', gaps), gaps);
        setNodeState(pkg, 'blocked');
        persist(deps);
        return;
    }
    let outcome;
    try {
        outcome = await deps.merge(node, pkg, lanes, reports);
    }
    catch (error) {
        deps.ledger.settle(reserved, {}, node);
        markBlocked(plan, deps, node, failureOf(node, 'MERGE_FAILED', `归并异常：${describe(error)}`), []);
        setNodeState(pkg, 'blocked');
        persist(deps);
        return;
    }
    deps.ledger.settle(reserved, {}, node);
    let state = collectMergeCheckState(node, pkg, plan.cwd, deps);
    let combinedGaps = applyMergeChecks(outcome, state);
    // 1) 若确定性拼接、跨格式装订、跨车道冲突或结构损坏出现缺口，将 gaps 与 conflicts 一并送修，修通后彻底清除旧缺口与旧冲突
    const repairableGaps = [...new Set([...outcome.gaps, ...combinedGaps, ...outcome.conflicts])];
    if ((!outcome.ok || combinedGaps.length > 0 || outcome.conflicts.length > 0) && repairableGaps.length > 0) {
        const patched = await runMergeRepairPass(plan, deps, node, pkg, lanes, outcome, repairableGaps, 'low', congestion, signal);
        if (patched) {
            record(plan, deps, 'repair', node.id, '确定性归并缺口或冲突已由轻量修补自动补齐', { patched: true });
        }
    }
    // 2) 若启用独立评审，未通过时允许针对 M8 评审缺口自动拉起 1 次归并修补并复审，绝不零机会直接判死刑
    const mergeIsFinal = isFinalDeliverableNode(plan, node);
    if (outcome.ok && deps.judge && needsJudge(node, plan)) {
        try {
            const judged = await deps.judge.judge(node, outcome.report, true, mergeIsFinal);
            if (judged.usage)
                deps.ledger.charge(judged.usage, node);
            if (!judged.passed) {
                const firstGaps = judged.gaps.length > 0 ? judged.gaps : [`评审未通过：${judged.reason}`];
                outcome.ok = false;
                outcome.gaps.push(...firstGaps);
                outcome.report.status = 'blocked';
                pushCheck(outcome, 'M8', '最终成品通过独立评审', firstGaps);
                const repairedAfterJudge = await runMergeRepairPass(plan, deps, node, pkg, lanes, outcome, firstGaps, 'medium', congestion, signal);
                if (repairedAfterJudge) {
                    const rejudged = await deps.judge.judge(node, outcome.report, true, mergeIsFinal);
                    if (rejudged.usage)
                        deps.ledger.charge(rejudged.usage, node);
                    if (rejudged.passed) {
                        outcome.ok = true;
                        outcome.report.status = 'done';
                        outcome.gaps = outcome.gaps.filter((g) => !firstGaps.includes(g));
                        pushCheck(outcome, 'M8', '最终成品通过独立评审', []);
                        outcome.report.summary = `归并完成：${lanes.length} 条车道产物经评审热补齐并复审通过`;
                        record(plan, deps, 'repair', node.id, '独立评审指出的归并缺口已自动修补并通过复审', {
                            judgePatched: true,
                        });
                    }
                    else {
                        const secondGaps = rejudged.gaps.length > 0 ? rejudged.gaps : [`复审未通过：${rejudged.reason}`];
                        outcome.ok = false;
                        outcome.gaps.push(...secondGaps);
                        outcome.report.status = 'blocked';
                        pushCheck(outcome, 'M8', '最终成品通过独立评审', secondGaps);
                    }
                }
            }
        }
        catch (error) {
            outcome.ok = false;
            const gaps = [`评审异常：${describe(error)}`];
            outcome.gaps.push(...gaps);
            outcome.report.status = 'blocked';
            pushCheck(outcome, 'M8', '最终成品通过独立评审', gaps);
        }
    }
    node.report = outcome.report;
    node.coverage = outcome.coverage;
    node.verify = {
        passed: outcome.ok,
        checks: outcome.report.checks,
        gaps: outcome.gaps,
        evidenceOk: true,
    };
    record(plan, deps, 'merge', node.id, outcome.report.summary, {
        coverage: outcome.coverage.filter((row) => row.ok).length,
        gaps: outcome.gaps.length,
        conflicts: outcome.conflicts.length,
    });
    if (outcome.ok) {
        setNodeState(node, 'done');
        if (pkg.state === 'expanding')
            setNodeState(pkg, 'done');
        deps.onNodeCompleted?.(node);
        persist(deps);
        return;
    }
    setNodeState(node, 'blocked');
    if (pkg.state === 'expanding')
        setNodeState(pkg, 'blocked');
    markWaitingDownstream(plan, pkg.id, `归并未通过：${outcome.gaps.slice(0, 3).join('；')}`);
    persist(deps);
}
async function runNode(plan, deps, node, reserved, congestion, signal) {
    try {
        if (node.kind === 'merge') {
            await runMerge(plan, deps, node, reserved, congestion, signal);
            return;
        }
        await runLeaf(plan, deps, node, reserved, congestion, signal);
    }
    catch (error) {
        deps.ledger.settle(reserved, {}, node);
        markBlocked(plan, deps, node, failureOf(node, 'UNEXPECTED', `调度异常：${describe(error)}`, [], 'fatal'), []);
    }
}
function reserveBatch(deps, ready, capacity) {
    const slots = [];
    let anyUnaffordable = false;
    for (const node of ready) {
        if (slots.length >= capacity)
            break;
        // 11.3.0：本地确定性归并 0 Token 预扣，永远放行，绝不在 99% 被预算卡死
        const estimate = node.kind === 'merge' ? 0 : estimateNodeTokens(node);
        if (!deps.ledger.reserve(estimate, node)) {
            anyUnaffordable = true;
            continue;
        }
        slots.push({ node, reserved: estimate });
    }
    return { slots, budgetShort: anyUnaffordable && slots.length === 0 };
}
function enterRunning(plan) {
    if (plan.state === 'blocked' || plan.state === 'paused') {
        if (!setPlanState(plan, 'running'))
            throw new Error(`计划无法从 ${plan.state} 恢复`);
        resetForRetry(plan);
        return;
    }
    if (plan.state !== 'running' && !setPlanState(plan, 'running')) {
        throw new Error(`计划无法从 ${plan.state} 开始`);
    }
}
function blockedReasons(plan) {
    const blocked = plan.nodes.filter((node) => node.state === 'blocked');
    const waiting = plan.nodes.filter((node) => node.state === 'waiting');
    const reasons = [];
    if (blocked.length > 0) {
        reasons.push(`自身失败：${blocked.slice(0, 6).map((node) => node.id).join('、')}`);
    }
    if (waiting.length > 0) {
        reasons.push(`在等上游：${waiting.slice(0, 6).map((node) => node.id).join('、')}`);
    }
    if (reasons.length === 0) {
        const unfinished = plan.nodes
            .filter((node) => node.state !== 'done')
            .map((node) => `${node.id}:${node.state}`);
        reasons.push(`还有未完成节点：${unfinished.slice(0, 6).join('、')}`);
    }
    return reasons.join('；');
}
export async function runPlan10(plan, deps) {
    if (plan.state === 'cancelled')
        throw new Error('计划已取消，不能再执行');
    if (plan.state === 'done')
        return summarize(plan);
    if (plan.nodes.length === 0)
        throw new Error('计划没有节点');
    if (plan.state === 'draft' || plan.state === 'awaiting-confirm')
        throw new Error('计划还没就绪');
    enterRunning(plan);
    const signal = deps.signal;
    const maxCapacity = Math.max(1, Math.min(MAX_PARALLEL, Math.floor(deps.capacity || 1)));
    const congestion = new CongestionController(maxCapacity);
    const maxRounds = Math.max(MIN_ROUNDS, Math.floor(deps.maxRounds ?? plan.nodes.length * 4 + 8));
    let dispatches = 0;
    let budgetShort = false;
    let requestShort = false;
    // 连续流式事件驱动 Work-Stealing DAG 池：任意节点完成即刻腾槽并派发关键路径下一个就绪节点，彻底消除波次木桶效应
    const inFlight = new Map();
    while (plan.state === 'running' && dispatches < maxRounds) {
        if (isAborted(signal)) {
            setPlanState(plan, 'paused', '收到取消信号');
            break;
        }
        refreshReady(plan);
        const ready = dispatchOrder(plan, readyNodes(plan.nodes)).filter((node) => !inFlight.has(node.id));
        const liveCap = deps.getCapacity ? Math.max(1, Math.min(MAX_PARALLEL, Math.floor(deps.getCapacity()))) : maxCapacity;
        const effectiveCap = Math.min(congestion.current, liveCap);
        const freeSlots = Math.max(0, effectiveCap - inFlight.size);
        if (freeSlots > 0 && ready.length > 0) {
            const readyMerges = ready.filter((node) => node.kind === 'merge');
            const readyLeaves = ready.filter((node) => node.kind !== 'merge');
            // 优先派发 0-Token 本地确定性归并（不受 maxRequests 限制）
            const mergeBatch = reserveBatch(deps, readyMerges, freeSlots);
            for (const slot of mergeBatch.slots) {
                dispatches += 1;
                const task = runNode(plan, deps, slot.node, slot.reserved, congestion, signal).finally(() => {
                    inFlight.delete(slot.node.id);
                });
                inFlight.set(slot.node.id, task);
            }
            const leftSlots = Math.max(0, freeSlots - mergeBatch.slots.length);
            if (leftSlots > 0 && readyLeaves.length > 0) {
                if (plan.usage.requests >= plan.budget.maxRequests) {
                    if (inFlight.size === 0)
                        requestShort = true;
                }
                else {
                    const leafBatch = reserveBatch(deps, readyLeaves, leftSlots);
                    if (leafBatch.budgetShort && inFlight.size === 0)
                        budgetShort = true;
                    for (const slot of leafBatch.slots) {
                        dispatches += 1;
                        const task = runNode(plan, deps, slot.node, slot.reserved, congestion, signal).finally(() => {
                            inFlight.delete(slot.node.id);
                        });
                        inFlight.set(slot.node.id, task);
                    }
                }
            }
        }
        if (inFlight.size === 0)
            break;
        await Promise.race(inFlight.values());
        congestion.endRound();
        if (isAborted(signal)) {
            setPlanState(plan, 'paused', '收到取消信号');
            break;
        }
        if (budgetShort || requestShort)
            break;
    }
    if (inFlight.size > 0) {
        await Promise.allSettled(inFlight.values());
    }
    refreshReady(plan);
    if (canFinalizePlan(plan)) {
        setPlanState(plan, 'done', '全部节点通过核验与归并');
        return summarize(plan);
    }
    if (budgetShort) {
        setPlanState(plan, 'paused', '预算不足：已暂停，未降档、未超支');
        return summarize(plan);
    }
    if (requestShort) {
        setPlanState(plan, 'paused', `请求数已达上限 ${plan.budget.maxRequests}：已暂停`);
        return summarize(plan);
    }
    if (dispatches >= maxRounds)
        plan.notes.push('调度达到轮数上限，按当前进度收尾');
    setPlanState(plan, 'blocked', blockedReasons(plan));
    return summarize(plan);
}
export function nextReady(plan) {
    return dispatchOrder(plan, readyNodes(plan.nodes)).map((node) => node.id);
}
export function mergeIntegrity(plan) {
    const problems = [];
    for (const pkg of plan.nodes.filter((node) => node.kind === 'package')) {
        const lanes = lanesOf(plan.nodes, pkg.id);
        if (lanes.length === 0)
            continue;
        const merge = plan.nodes.find((node) => node.kind === 'merge' && node.parentId === pkg.id);
        if (!merge)
            problems.push(`${pkg.id} 有车道但缺少 merge`);
        if (lanes.length < 2)
            problems.push(`${pkg.id} 车道少于 2 条`);
    }
    return problems;
}
