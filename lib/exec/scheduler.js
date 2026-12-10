// 调度核心（9.1.0 第二次全量重写）：把计划真正跑完，并保证"没做完的绝不算完成"。
//
// 9.0.0 的病根与这里的原生机制：
//   1. skipped 被当"已结束"：暂停后恢复立刻判 done（done=0 却显示 100%）。
//      → 终检只认 done，且必须"机器核验 + 独立评审"都通过；skipped/waiting 绝不算完成。
//   2. 恢复时把已经做好的活重跑一遍，既烧钱又可能做坏。
//      → 进入 running 后先重放旧证据（record.evidenceText + parseEvidence + verifyReport，
//        必要时再评审），通过就直接 done，不重跑子代理。
//   3. 上游失败就把下游一律标 blocked，用户看到一堆"自己的错"。
//      → 失败隔离：自身失败标 blocked；只把依赖失败上游的下游标 waiting（等上游），
//        不相关分支继续跑；上游恢复后 waiting 自动放回 pending。
//   4. "先查后跑"的预算闸门在并发下被同时越过。
//      → 派活前同一个同步片段里 canAfford + reserve，结束后 settle。
//   5. 评审/返修这两个 await 之后不再检查取消，取消后还会再花一次模型调用。
//      → 每个 await 之后都检查；取消 → 在途标 skipped、计划 paused。
//   6. 返修失败被静默吞掉，唯一一次机会被消耗。
//      → 返修一次（repairs < maxRepairs），还不过就如实 blocked 并写清缺口。
import { failure } from '../core/errors.js';
import { fail, ok } from '../core/result.js';
import { estimateRunTokens } from '../economy/usage.js';
import { downstreamOf, readySubtasks } from '../plan/graph.js';
import { parseEvidence } from '../plan/evidence.js';
import { planProgress, refreshReady, setSubtaskState, summarizePlan } from '../plan/plan.js';
import { markWaiting, pushNote, resetRetryableSubtasks, setPlanState } from '../plan/state.js';
import { buildRepairBrief, decideRepair } from './repair.js';
import { verifyReport } from './verify.js';
const MAX_CONCURRENCY = 8;
const ZERO_USAGE = {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    estimatedTokens: 0,
};
function aborted(signal) {
    return signal?.aborted === true;
}
function errorMessage(error) {
    if (error instanceof Error)
        return error.message;
    if (typeof error === 'string')
        return error;
    try {
        return JSON.stringify(error);
    }
    catch {
        // 循环引用等极端情况：退回 String，绝不让报错处理本身再抛一次
        return String(error);
    }
}
function settle(ledger, reserved, estimatedTokens) {
    ledger.settle(reserved, { ...ZERO_USAGE, estimatedTokens: Math.max(0, Math.floor(estimatedTokens)) });
}
/**
 * 保存计划。宿主写盘失败不能把调度打崩（内存里的进度仍然有效），
 * 但必须在计划备注里留痕，绝不静默假装保存成功。
 */
function save(plan, deps) {
    try {
        deps.persist(plan);
    }
    catch (error) {
        pushNote(plan, `保存计划失败（继续在内存里执行）：${errorMessage(error).slice(0, 120)}`);
    }
}
function verifyContextOf(deps, startedAt) {
    return { ...deps.verifyContext, ...(startedAt !== null ? { startedAt } : {}) };
}
function emptyReport() {
    return {
        status: 'done',
        summary: '',
        acceptance: [],
        artifacts: [],
        commands: [],
        question: null,
        options: [],
    };
}
function collectStuck(plan) {
    const ids = [];
    for (const subtask of plan.subtasks) {
        const state = plan.records[subtask.id]?.state;
        if (state === 'blocked' || state === 'skipped' || state === 'waiting')
            ids.push(subtask.id);
    }
    return ids;
}
/**
 * 失败隔离：只把「依赖失败上游」的下游标 waiting（不标 blocked）。
 * 上游恢复（变回 done）后 releaseWaiting 会把它们放回 pending，继续跑。
 */
function isolateFailures(plan, roots) {
    if (roots.length === 0)
        return [];
    const affected = new Set();
    for (const root of roots) {
        for (const id of downstreamOf(plan.subtasks, root))
            affected.add(id);
    }
    const marked = [];
    let changed = true;
    while (changed) {
        changed = false;
        for (const id of affected) {
            const record = plan.records[id];
            if (!record || (record.state !== 'pending' && record.state !== 'ready'))
                continue;
            const subtask = plan.subtasks.find((item) => item.id === id);
            if (!subtask)
                continue;
            const stuck = subtask.dependsOn.filter((dep) => {
                const upstream = plan.records[dep]?.state;
                return upstream === 'blocked' || upstream === 'skipped' || upstream === 'waiting';
            });
            if (stuck.length === 0)
                continue;
            markWaiting(plan, id, `等待上游 ${stuck.join('、')} 完成（上游还没有做完，不是自己的错）`);
            marked.push(id);
            changed = true;
        }
    }
    return marked;
}
/** 上游恢复后：把「依赖都已完成」的 waiting 放回 pending（由 refreshReady 再推成 ready） */
function releaseWaiting(plan) {
    let released = 0;
    let changed = true;
    while (changed) {
        changed = false;
        for (const subtask of plan.subtasks) {
            const record = plan.records[subtask.id];
            if (!record || record.state !== 'waiting')
                continue;
            const ready = subtask.dependsOn.every((dep) => plan.records[dep]?.state === 'done');
            if (!ready)
                continue;
            const moved = setSubtaskState(plan, subtask.id, 'pending', { failure: null, finishedAt: null });
            if (!moved.ok)
                continue;
            released += 1;
            changed = true;
        }
    }
    return released;
}
function planHasAllDone(plan) {
    return plan.subtasks.length > 0 && plan.subtasks.every((subtask) => plan.records[subtask.id]?.state === 'done');
}
function summarize(plan) {
    const progress = planProgress(plan);
    const blocked = [];
    const waiting = [];
    for (const subtask of plan.subtasks) {
        const state = plan.records[subtask.id]?.state;
        if (state === 'blocked')
            blocked.push(subtask.id);
        else if (state === 'waiting')
            waiting.push(subtask.id);
    }
    return {
        state: plan.state,
        done: progress.done,
        total: progress.total,
        blocked,
        waiting,
        summary: summarizePlan(plan),
        usage: plan.usage,
    };
}
/**
 * 终检（唯一允许计划变 done 的口径）：
 * 每个子任务都必须是 done，并且有机器核验记录（passed + 证据合规 + 验收逐条 pass）
 * 与独立评审记录（passed）。skipped / waiting / blocked 一律不算完成。
 */
export function finalizePlan(plan) {
    const blocked = [];
    const reasons = [];
    for (const subtask of plan.subtasks) {
        const record = plan.records[subtask.id];
        if (!record) {
            blocked.push(subtask.id);
            reasons.push(`${subtask.id} 没有执行记录`);
            continue;
        }
        if (record.state !== 'done') {
            blocked.push(subtask.id);
            reasons.push(`${subtask.id} 状态是 ${record.state}（只有 done 算完成）`);
            continue;
        }
        if (!record.verify) {
            blocked.push(subtask.id);
            reasons.push(`${subtask.id} 没有机器核验记录`);
            continue;
        }
        if (!record.verify.evidenceOk) {
            blocked.push(subtask.id);
            reasons.push(`${subtask.id} 的证据块不合规`);
        }
        if (!record.verify.passed) {
            blocked.push(subtask.id);
            reasons.push(`${subtask.id} 机器核验未通过`);
        }
        const failedChecks = record.verify.checks.filter((check) => check.result !== 'pass');
        if (failedChecks.length > 0) {
            blocked.push(subtask.id);
            reasons.push(`${subtask.id} 验收没有逐条通过：${failedChecks.map((check) => check.id).join('、')}`);
        }
        if (!record.judge) {
            blocked.push(subtask.id);
            reasons.push(`${subtask.id} 没有独立评审记录`);
        }
        else if (!record.judge.passed) {
            blocked.push(subtask.id);
            reasons.push(`${subtask.id} 独立评审未通过`);
        }
    }
    const uniqueBlocked = [...new Set(blocked)];
    return {
        ok: plan.subtasks.length > 0 && uniqueBlocked.length === 0,
        blocked: uniqueBlocked,
        reasons: [...new Set(reasons)],
    };
}
function pausePlan(plan, note) {
    const moved = setPlanState(plan, 'paused', note);
    if (!moved.ok)
        pushNote(plan, `计划状态未能置为 paused：${moved.error.message}`);
}
/** 取消时把在途（running/judging/repairing）标 skipped：它们没有完成，绝不能算 done */
function markInFlightSkipped(plan) {
    const skipped = [];
    for (const subtask of plan.subtasks) {
        const record = plan.records[subtask.id];
        if (!record)
            continue;
        if (record.state !== 'running' && record.state !== 'judging' && record.state !== 'repairing')
            continue;
        const moved = setSubtaskState(plan, subtask.id, 'skipped', { finishedAt: Date.now(), childId: null });
        if (moved.ok)
            skipped.push(subtask.id);
        else
            pushNote(plan, `${subtask.id} 取消时未能标记为 skipped：${moved.error.message}`);
    }
    return skipped;
}
function finishCancelled(plan, deps) {
    const skipped = markInFlightSkipped(plan);
    if (skipped.length > 0)
        pushNote(plan, `已取消：在途子任务标 skipped（${skipped.join('、')}），它们不算完成`);
    pausePlan(plan, '执行被取消：计划已暂停（可以随时继续）');
    save(plan, deps);
    return ok(summarize(plan));
}
/**
 * 旧证据重放：只对"卡住（blocked）且留有交卷原文"的子任务，用当前解析器重新解析 + 核验。
 * 通过就直接 done，不重跑子代理（省钱，也不会把已经做好的活再做一遍）。
 * skipped 不重放：那是"被取消"，不是"做完了"。
 */
async function replayOldEvidence(plan, deps, signal) {
    const recovered = [];
    for (const subtask of plan.subtasks) {
        if (aborted(signal))
            return { recovered, cancelled: true };
        const record = plan.records[subtask.id];
        if (!record || record.state !== 'blocked')
            continue;
        const text = record.evidenceText;
        if (!text || !text.trim())
            continue;
        const parsed = parseEvidence(text, { nonce: subtask.nonce, subtask });
        if (!parsed.ok || !parsed.report)
            continue;
        const report = parsed.report;
        const verify = verifyReport(subtask, { report, evidenceOk: true }, verifyContextOf(deps, record.startedAt));
        if (!verify.passed) {
            // 重放没通过：把最新核验结论写回（不迁移状态），界面能看到真实缺口
            setSubtaskState(plan, subtask.id, 'blocked', { verify, report });
            continue;
        }
        let judge = record.judge;
        if (!judge?.passed) {
            const judged = await deps.judge(subtask, report, verify);
            if (aborted(signal)) {
                setSubtaskState(plan, subtask.id, 'blocked', { verify, report });
                return { recovered, cancelled: true };
            }
            if (!judged.ok) {
                setSubtaskState(plan, subtask.id, 'blocked', { verify, report });
                continue;
            }
            judge = judged.value;
        }
        if (!judge?.passed) {
            setSubtaskState(plan, subtask.id, 'blocked', { verify, judge, report });
            continue;
        }
        const moved = setSubtaskState(plan, subtask.id, 'done', {
            finishedAt: Date.now(),
            childId: null,
            report,
            verify,
            judge,
            failure: null,
        });
        if (moved.ok) {
            recovered.push(subtask.id);
            releaseWaiting(plan);
        }
    }
    return { recovered, cancelled: aborted(signal) };
}
/** 进入一次尝试：refreshing startedAt（只读核验靠它），并推进到 running */
function beginAttempt(plan, subtask, deps) {
    const record = plan.records[subtask.id];
    if (!record)
        return fail(failure('PLAN_NOT_FOUND', `计划 ${plan.planId} 里没有子任务 ${subtask.id}`));
    if (record.state === 'pending') {
        const toReady = setSubtaskState(plan, subtask.id, 'ready');
        if (!toReady.ok)
            return fail(toReady.error);
    }
    if (record.state !== 'running') {
        const moved = setSubtaskState(plan, subtask.id, 'running', {
            attempts: record.attempts + 1,
            // 每次尝试都要刷新开始时间：只读任务用它判断"文件是不是这次被改写的"
            startedAt: Date.now(),
            finishedAt: null,
            childId: null,
            failure: null,
        });
        if (!moved.ok)
            return fail(moved.error);
    }
    save(plan, deps);
    return ok(undefined);
}
/**
 * 一次尝试：派活 → 结算账本 → 收交卷 → 机器核验 →（核验通过才）独立评审。
 * 无论成功/失败/取消/异常，所占额度一定会结算（finally 兜底），不会把预算卡死。
 */
async function attempt(plan, subtask, deps, signal, reserved, brief) {
    let settled = false;
    const release = (estimatedTokens) => {
        if (settled)
            return;
        settled = true;
        settle(deps.ledger, reserved, estimatedTokens);
    };
    try {
        const begun = beginAttempt(plan, subtask, deps);
        if (!begun.ok)
            return { kind: 'failed', failure: begun.error };
        if (aborted(signal))
            return { kind: 'cancelled' };
        const record = plan.records[subtask.id];
        const startedAt = record?.startedAt ?? null;
        const attemptNo = record?.attempts ?? 1;
        let output;
        try {
            output = await deps.executor.run({
                subtask,
                brief,
                attempt: attemptNo,
                ...(signal ? { signal } : {}),
                onChildStart: (childId) => {
                    const current = plan.records[subtask.id];
                    if (current)
                        current.childId = childId;
                    save(plan, deps);
                },
            });
        }
        catch (error) {
            return {
                kind: 'failed',
                failure: failure('SUBTASK_FAILED', `派活异常：${errorMessage(error).slice(0, 200)}`, { retryable: false }),
            };
        }
        // await 之后第一件事：按实测（子代理只能估算）结算占额，并把估算写进记录（界面能看见）
        const spent = output.ok ? Math.max(0, Math.floor(output.value.estimatedTokens)) : 0;
        release(spent);
        const spentRecord = plan.records[subtask.id];
        if (spentRecord && spent > 0)
            spentRecord.estimatedTokens += spent;
        if (aborted(signal))
            return { kind: 'cancelled' };
        if (!output.ok) {
            if (output.error.code === 'CANCELLED' && aborted(signal))
                return { kind: 'cancelled' };
            return { kind: 'failed', failure: output.error };
        }
        const submitted = setSubtaskState(plan, subtask.id, 'judging', { childId: null, finishedAt: null, failure: null });
        if (!submitted.ok)
            return { kind: 'failed', failure: submitted.error };
        const text = output.value.text;
        const ctx = verifyContextOf(deps, startedAt);
        const parsed = parseEvidence(text, { nonce: subtask.nonce, subtask });
        let report;
        let verify;
        if (parsed.ok && parsed.report) {
            report = parsed.report;
            verify = verifyReport(subtask, { report, evidenceOk: true }, ctx);
        }
        else {
            report = emptyReport();
            verify = verifyReport(subtask, { report, evidenceOk: false }, ctx);
            verify = {
                ...verify,
                passed: false,
                gaps: [`证据块不合规：${parsed.error || '解析失败'}`, ...verify.gaps].slice(0, 12),
            };
        }
        if (aborted(signal)) {
            setSubtaskState(plan, subtask.id, 'judging', { report, verify, evidenceText: text });
            return { kind: 'cancelled' };
        }
        let judge = null;
        let judgeError = null;
        if (verify.passed) {
            try {
                const judged = await deps.judge(subtask, report, verify);
                if (aborted(signal)) {
                    setSubtaskState(plan, subtask.id, 'judging', { report, verify, evidenceText: text });
                    return { kind: 'cancelled' };
                }
                if (judged.ok)
                    judge = judged.value;
                else
                    judgeError = judged.error;
            }
            catch (error) {
                judgeError = failure('JUDGE_FAILED', `评审调用异常：${errorMessage(error).slice(0, 200)}`, {
                    retryable: false,
                });
            }
        }
        setSubtaskState(plan, subtask.id, 'judging', { report, verify, judge, evidenceText: text, failure: null });
        save(plan, deps);
        return { kind: 'submitted', report, verify, judge, judgeError };
    }
    finally {
        // 任何异常路径都不让占额泄漏（预算闸门不会被一次异常永久卡死）
        release(0);
    }
}
function verdictFailure(subtask, verify, judge, judgeError, fallback) {
    const suffix = fallback ? `（${fallback}）` : '';
    if (judgeError)
        return failure('JUDGE_FAILED', `独立评审没有做成：${judgeError.message}${suffix}`, { retryable: false });
    if (!verify.passed)
        return failure('VERIFY_FAILED', `机器核验未通过${suffix}`, { retryable: false });
    if (judge && !judge.passed) {
        return failure('JUDGE_FAILED', `独立评审未通过：${judge.reason || '未给出理由'}${suffix}`, { retryable: false });
    }
    return failure('VERIFY_FAILED', `子任务 ${subtask.id} 没有通过核验${suffix}`, { retryable: false });
}
function markDone(plan, subtask, report, verify, judge, deps) {
    const moved = setSubtaskState(plan, subtask.id, 'done', {
        finishedAt: Date.now(),
        childId: null,
        report,
        verify,
        judge,
        failure: null,
    });
    if (!moved.ok) {
        // 状态机不允许 → 绝不能假装完成：如实标 blocked 并记录原因
        pushNote(plan, `${subtask.id} 未能标记为 done：${moved.error.message}`);
        const record = plan.records[subtask.id];
        if (record && record.state !== 'done') {
            setSubtaskState(plan, subtask.id, 'blocked', { finishedAt: Date.now(), failure: moved.error });
            isolateFailures(plan, collectStuck(plan));
        }
        save(plan, deps);
        return;
    }
    // 上游完成：把等它的下游放回 pending，再重算就绪
    releaseWaiting(plan);
    refreshReady(plan);
    save(plan, deps);
}
function markSkipped(plan, subtask, deps) {
    const record = plan.records[subtask.id];
    if (!record || record.state === 'done' || record.state === 'blocked' || record.state === 'skipped') {
        save(plan, deps);
        return;
    }
    const moved = setSubtaskState(plan, subtask.id, 'skipped', { finishedAt: Date.now(), childId: null });
    if (!moved.ok)
        pushNote(plan, `${subtask.id} 取消时未能标记为 skipped：${moved.error.message}`);
    save(plan, deps);
}
function blockSubtask(plan, subtask, deps, reason, gaps, prefix = '') {
    const record = plan.records[subtask.id];
    if (!record) {
        save(plan, deps);
        return;
    }
    // 已经完成的绝不改写成失败（状态机也不允许）
    if (record.state === 'done')
        return;
    const detail = [...new Set(gaps.map((gap) => gap.trim()).filter(Boolean))].slice(0, 4).join('；');
    const message = `${prefix ? `${prefix}：` : ''}${reason.message}${detail ? `（缺口：${detail}）` : ''}`;
    const payload = failure(reason.code, message, { retryable: false });
    const moved = setSubtaskState(plan, subtask.id, 'blocked', {
        finishedAt: Date.now(),
        childId: null,
        failure: payload,
    });
    if (!moved.ok)
        pushNote(plan, `${subtask.id} 未能标记为 blocked：${moved.error.message}`);
    // 失败隔离：下游等待，不连坐成"自己的错"
    isolateFailures(plan, collectStuck(plan));
    save(plan, deps);
}
/** blockSubtask 的兜底版本：审计/状态机异常也不能让整批派活崩掉 */
function safeBlock(plan, subtask, deps, reason, gaps) {
    try {
        blockSubtask(plan, subtask, deps, reason, gaps);
    }
    catch (error) {
        pushNote(plan, `${subtask.id} 标记 blocked 失败：${errorMessage(error).slice(0, 120)}`);
    }
}
function defaultBrief(subtask) {
    const acceptance = subtask.acceptance.map((item) => `${item.id}: ${item.text}`).join('\n') || '（没有验收项）';
    const inputs = subtask.inputs.join('、') || '（无）';
    return [
        `【子任务】${subtask.id} ${subtask.title}`,
        `【目标】${subtask.goal}`,
        `【输入】${inputs}`,
        `【主产物】${subtask.deliverable}`,
        `【验收】\n${acceptance}`,
        '【纪律】只做本子任务；读写边界内操作；不许编造；必须交卷。',
        '【证据协议】在最终答复末尾输出证据块，暗号必须原样带回：',
        `<<<WP-EVIDENCE nonce=${subtask.nonce}>>>`,
        'status: done',
        'summary: 一句话结论',
        'acceptance:',
        `${subtask.acceptance[0]?.id ?? 'A1'}: pass | 文件路径 + 关键数字/命令输出摘要`,
        'artifacts:',
        '- path: 相对或绝对路径 | bytes: 字节数 | sha256: 64位hex或留空',
        'commands:',
        '- cmd: 命令 | exit: 退出码',
        '<<<END-WP-EVIDENCE>>>',
    ].join('\n');
}
function buildAttemptBrief(plan, deps, subtask, gaps) {
    let provided;
    try {
        provided = deps.buildBrief?.(subtask, gaps);
    }
    catch (error) {
        // service 的任务书拼装异常不能拖垮整批派活：退回内置任务书，并写进备注（可见降级）
        pushNote(plan, `${subtask.id} 任务书拼装异常，已改用内置任务书：${errorMessage(error).slice(0, 120)}`);
        provided = undefined;
    }
    if (typeof provided === 'string' && provided.trim())
        return provided;
    const base = defaultBrief(subtask);
    return gaps.length > 0 ? buildRepairBrief(base, gaps) : base;
}
async function runSubtask(plan, subtask, deps, signal, reserved) {
    try {
        const first = await attempt(plan, subtask, deps, signal, reserved, buildAttemptBrief(plan, deps, subtask, []));
        if (first.kind === 'cancelled' || aborted(signal)) {
            markSkipped(plan, subtask, deps);
            return;
        }
        if (first.kind === 'failed') {
            blockSubtask(plan, subtask, deps, first.failure, []);
            return;
        }
        if (first.verify.passed && first.judge?.passed) {
            markDone(plan, subtask, first.report, first.verify, first.judge, deps);
            return;
        }
        const record = plan.records[subtask.id];
        const repairs = record?.repairs ?? 0;
        const estimate = estimateRunTokens(subtask);
        const decision = decideRepair({
            repairs,
            maxRepairs: deps.maxRepairs,
            // 同步查额：与随后的 reserve 在同一个同步片段里
            budgetOk: deps.ledger.canAfford(estimate),
            verify: first.verify,
            judge: first.judge,
        });
        const firstGaps = [
            ...(first.verify.passed ? [] : first.verify.gaps),
            ...(first.judge && !first.judge.passed ? first.judge.gaps : []),
        ];
        if (!decision.repair) {
            blockSubtask(plan, subtask, deps, verdictFailure(subtask, first.verify, first.judge, first.judgeError, decision.reason), firstGaps);
            return;
        }
        const moved = setSubtaskState(plan, subtask.id, 'repairing', {
            repairs: repairs + 1,
            finishedAt: null,
            failure: null,
        });
        if (!moved.ok) {
            blockSubtask(plan, subtask, deps, moved.error, firstGaps);
            return;
        }
        pushNote(plan, `${subtask.id} 未通过核验/评审，开始第 ${repairs + 1} 次返修：${decision.gaps.slice(0, 2).join('；')}`);
        save(plan, deps);
        if (aborted(signal)) {
            markSkipped(plan, subtask, deps);
            return;
        }
        if (!deps.ledger.canAfford(estimate)) {
            blockSubtask(plan, subtask, deps, failure('PLAN_BUDGET_EXCEEDED', '预算不足，无法返修；已如实停下（可调高预算后继续）', { retryable: false }), firstGaps);
            return;
        }
        deps.ledger.reserve(estimate);
        const repaired = await attempt(plan, subtask, deps, signal, estimate, buildAttemptBrief(plan, deps, subtask, decision.gaps));
        if (repaired.kind === 'cancelled' || aborted(signal)) {
            markSkipped(plan, subtask, deps);
            return;
        }
        if (repaired.kind === 'failed') {
            blockSubtask(plan, subtask, deps, repaired.failure, firstGaps, '返修没有完成');
            return;
        }
        if (repaired.verify.passed && repaired.judge?.passed) {
            markDone(plan, subtask, repaired.report, repaired.verify, repaired.judge, deps);
            return;
        }
        const repairGaps = [
            ...decision.gaps,
            ...(repaired.verify.passed ? [] : repaired.verify.gaps),
            ...(repaired.judge && !repaired.judge.passed ? repaired.judge.gaps : []),
        ];
        blockSubtask(plan, subtask, deps, verdictFailure(subtask, repaired.verify, repaired.judge, repaired.judgeError, '返修后仍未通过'), repairGaps, '返修后仍未通过');
    }
    catch (error) {
        // 调度层异常不能崩掉整个计划：如实标 blocked，并写清是"调度异常"
        blockSubtask(plan, subtask, deps, failure('UNEXPECTED', `调度异常：${errorMessage(error).slice(0, 200)}`, { retryable: false }), []);
    }
}
/**
 * 跑完整份计划。
 * 顺序：running → 旧证据重放 → 复位可重试 → 就绪 → 并发执行（失败隔离）→ 终检。
 * 返回 ok(RunSummary) 表示"这一轮正常结束"（可能是 done/paused/blocked），
 * 返回 fail 仅表示计划根本无法开跑（已取消/没有子任务/状态不允许）。
 */
export async function runPlan(plan, deps, options = {}) {
    const signal = options.signal ?? deps.signal;
    if (plan.state === 'cancelled')
        return fail(failure('PLAN_STATE_INVALID', `计划 ${plan.planId} 已取消，不能再执行`));
    if (plan.state === 'done')
        return ok(summarize(plan));
    if (plan.subtasks.length === 0)
        return fail(failure('PLAN_STATE_INVALID', '计划没有子任务，无法执行'));
    if (plan.state === 'draft' || plan.state === 'awaiting-confirm') {
        return fail(failure('PLAN_NOT_READY', plan.state === 'draft' ? '计划还是草稿，不能直接执行' : '计划还在等待用户确认，不能直接执行'));
    }
    if (aborted(signal)) {
        // 还没开跑就取消：也按"取消 → 暂停"收口（先合法进入 running，再暂停，状态机不跳步）
        if (plan.state !== 'running')
            setPlanState(plan, 'running', '执行前已被取消');
        return finishCancelled(plan, deps);
    }
    if (plan.state !== 'running') {
        const moved = setPlanState(plan, 'running', '开始执行计划');
        if (!moved.ok)
            return fail(moved.error);
    }
    save(plan, deps);
    // 1) 先重放旧证据：解析器修好/上游恢复后，已经交过卷的活不必重跑
    const replayed = await replayOldEvidence(plan, deps, signal);
    if (replayed.cancelled)
        return finishCancelled(plan, deps);
    if (replayed.recovered.length > 0) {
        pushNote(plan, `旧证据重放：${replayed.recovered.join('、')} 用已交证据重新核验通过，没有重跑子代理`);
        releaseWaiting(plan);
        save(plan, deps);
    }
    // 2) 复位可重试（skipped/blocked/waiting → pending），再重算就绪
    const reset = resetRetryableSubtasks(plan);
    if (reset > 0)
        pushNote(plan, `恢复执行：${reset} 个未完成子任务放回待执行`);
    releaseWaiting(plan);
    refreshReady(plan);
    save(plan, deps);
    // 3) 主循环：并发派活（同步占额 → await → 结算 → 失败隔离）
    const concurrency = Math.max(1, Math.min(MAX_CONCURRENCY, Math.floor(deps.concurrency || 1)));
    const roundLimit = plan.subtasks.length * 4 + 8;
    let rounds = 0;
    let budgetLimited = false;
    while (!aborted(signal) && rounds < roundLimit) {
        rounds += 1;
        releaseWaiting(plan);
        refreshReady(plan);
        const ready = readySubtasks(plan.subtasks, plan.records);
        if (ready.length === 0)
            break;
        const reserved = [];
        for (const subtask of ready) {
            if (reserved.length >= concurrency)
                break;
            const estimate = estimateRunTokens(subtask);
            // 同一个同步片段里"查 + 占"：并发下下一个子任务再查时能看到这笔占额
            if (!deps.ledger.canAfford(estimate)) {
                budgetLimited = true;
                break;
            }
            deps.ledger.reserve(estimate);
            reserved.push({ subtask, estimate });
        }
        if (reserved.length === 0)
            break;
        await Promise.all(reserved.map(async (item) => {
            try {
                await runSubtask(plan, item.subtask, deps, signal, item.estimate);
            }
            catch (error) {
                // 最后一道防线：runSubtask 内部已尽量兜底，这里继续兜住"编程异常"，绝不整批崩掉
                safeBlock(plan, item.subtask, deps, failure('UNEXPECTED', `调度异常：${errorMessage(error).slice(0, 200)}`, { retryable: false }), []);
            }
        }));
        if (aborted(signal))
            break;
        save(plan, deps);
    }
    if (aborted(signal))
        return finishCancelled(plan, deps);
    if (rounds >= roundLimit)
        pushNote(plan, '调度达到轮数上限，按当前进度收尾（避免死循环空转）');
    // 4) 收尾：失败隔离一遍（谁在等、谁自己失败），再重算就绪
    isolateFailures(plan, collectStuck(plan));
    releaseWaiting(plan);
    refreshReady(plan);
    save(plan, deps);
    // 5) 终检：只有全部 done 且核验 + 评审都通过才允许 done
    if (budgetLimited && !planHasAllDone(plan)) {
        pausePlan(plan, '预算不足：已暂停，避免继续花钱（调高预算后可继续）');
        save(plan, deps);
        return ok(summarize(plan));
    }
    const final = finalizePlan(plan);
    if (final.ok) {
        const moved = setPlanState(plan, 'done', '全部子任务通过机器核验与独立评审');
        if (!moved.ok)
            pushNote(plan, `计划状态未能置为 done：${moved.error.message}`);
        save(plan, deps);
        return ok(summarize(plan));
    }
    const blockedIds = [];
    const waitingIds = [];
    for (const subtask of plan.subtasks) {
        const state = plan.records[subtask.id]?.state;
        if (state === 'blocked')
            blockedIds.push(subtask.id);
        else if (state === 'waiting')
            waitingIds.push(subtask.id);
    }
    const parts = [];
    if (blockedIds.length > 0)
        parts.push(`自身失败：${blockedIds.join('、')}`);
    if (waitingIds.length > 0)
        parts.push(`在等上游：${waitingIds.join('、')}`);
    if (parts.length === 0)
        parts.push(`终检未通过：${final.reasons.slice(0, 4).join('；')}`);
    const note = `执行结束但没有全部完成（${parts.join('；')}）`;
    const moved = setPlanState(plan, 'blocked', note);
    if (!moved.ok)
        pushNote(plan, `计划状态未能置为 blocked：${moved.error.message}`);
    save(plan, deps);
    return ok(summarize(plan));
}
