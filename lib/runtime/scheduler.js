import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { classifyErrorCode, isTransientErrorCode, toPlainChineseError, } from '../core/errors.js';
import { checkBudgetGate, recordPlanUsage } from '../economy/ledger.js';
import { checkUsdBudgetGate, usdLimitOf } from '../economy/usd-budget.js';
import { recordObservedUsage } from '../economy/pricing.js';
import { formatEffortChineseLabel, normalizeReasoningEffort, repairEscalationSteps, resolveEffectiveEffort, } from '../economy/effort.js';
import { callLlmText, queryModelReasoningCapabilities } from './llm-adapter.js';
import { ConcurrencyPacer } from '../economy/pacer.js';
import { findBackupFreeModel, isFreeTierModel, resolveUnitModel } from '../economy/routing.js';
import { appendBlackboard } from '../verify/blackboard.js';
import { appendPlanEvent } from '../core/events.js';
import { mirrorPlanArtifacts, recordModelSwitch, recordSubtaskEffort, } from './foundation.js';
import { runDeterministicChecks } from '../verify/checks.js';
import { auditFileFingerprints, auditFingerprintsUnchanged, auditStateLabel, buildAssertionAuditPrompt, extractAssertions, parseAssertionAudit, reconcileDualSamples, toCriticReport, } from '../verify/assertions.js';
import { evaluateCrossSourceLayer, mergeEvidenceLedger, summarizeEvidenceForPrompt } from '../verify/evidence.js';
import { buildHotRepairPrompt, buildUnitExecutionPrompt, buildWarmResumePrompt, } from '../verify/prompt-trim.js';
import { buildDeliverableCriticPrompt, parseCriticResponse, runBaselineCriticCheck } from '../cognitive/critic.js';
import { sanitizeUnitReport, } from './child-runner.js';
const MAX_REPAIR_ROUNDS = 2;
const MAX_WARM_TRANSIENT_RESUMES = 3;
const MAX_FREE_BACKUP_SWITCHES = 2;
/**
 * ⑦4 空转熔断＋⑧5 参谋制：修补轮次用满仍未通过时生成“参谋建议书”。
 * 比喻：参谋只递条子不夺帅印——只列出可选下一步与依据，决定权始终在用户手里。
 * 纯函数、零模型调用，便于单测。
 */
export function buildRepairAdvisorMemo(gaps, rounds, maxRounds) {
    const gapLines = gaps.length > 0 ? gaps.map((g) => `  - ${g}`).join('\n') : '  - （无具体缺口描述）';
    return [
        `【参谋建议书】自动修补已用满 ${rounds}/${maxRounds} 轮仍未通过验收，按空转熔断规则先停下来向你请示。可选下一步（由你决定）：`,
        '  1) 换更强模型重试本步骤；',
        '  2) 大步裂解：把该步骤按缺口裂解成 2~3 个更小的链式子步骤再继续（dsh_workplan_control action=split_unit）；',
        '  3) 接受缺口，跳过本步骤继续后续步骤；',
        '  4) 终止计划并保留已完成部分。',
        '当前缺口清单：',
        gapLines,
    ].join('\n');
}
function pushEvent(plan, kind, text, meta = {}) {
    return appendPlanEvent(plan, kind, text, { operator: 'plugin', ...meta });
}
/** 把用户选择的档位上限/子任务策略带入本次执行；旧计划没有地基字段时保持旧行为。 */
function effortContextOf(plan) {
    const mode = plan.foundation?.effortMode ?? 'adaptive';
    const raw = plan.foundation?.userModelPolicy?.ceilingEffort;
    const ceiling = raw ? normalizeReasoningEffort(raw, 'medium') : undefined;
    return { ...(ceiling ? { ceiling } : {}), mode };
}
function effortModeOf(plan) {
    return plan.foundation?.effortMode ?? 'adaptive';
}
function withSubtaskEffortRecord(plan, decision, unitId, repairRound) {
    if (!plan.foundation)
        return plan;
    const record = {
        unitId,
        complexityScore: decision.complexityScore,
        idealEffort: plan.units.find((u) => u.spec.id === unitId)?.spec.effort ?? decision.selectedEffort,
        selectedEffort: decision.selectedEffort,
        ...(decision.ceiling !== undefined ? { ceilingEffort: decision.ceiling } : {}),
        withinCeiling: decision.withinCeiling,
        mode: plan.foundation.effortMode ?? 'adaptive',
        reason: decision.reason,
        repairRound,
        recordedAt: Date.now(),
    };
    const next = recordSubtaskEffort(plan.foundation, record);
    return next ? { ...plan, foundation: next, updatedAt: Date.now() } : plan;
}
function updateUnit(plan, unitId, patch) {
    return {
        ...plan,
        units: plan.units.map((u) => (u.spec.id === unitId ? { ...u, ...patch } : u)),
        updatedAt: Date.now(),
    };
}
function updateFactorsFromReport(factors, report) {
    const covered = new Set(report.coveredFactorIds);
    const gapText = report.gaps.join('；');
    return factors.map((f) => {
        if (!covered.has(f.id))
            return f;
        const hasExplicitGap = gapText.includes(f.id) || gapText.includes(f.title.slice(0, 4));
        return {
            ...f,
            status: hasExplicitGap ? 'gap_disclosed' : 'covered',
            ...(hasExplicitGap ? { gapReason: gapText.slice(0, 180) } : {}),
        };
    });
}
function readyUnitsOf(plan) {
    const doneIds = new Set(plan.units.filter((u) => u.state === 'done' || u.state === 'skipped').map((u) => u.spec.id));
    return plan.units.filter((u) => {
        if (u.state !== 'pending')
            return false;
        return u.spec.dependsOn.every((dep) => doneIds.has(dep));
    });
}
/**
 * 调度器核心循环：
 * 1. 按 `ConcurrencyPacer` 节拍并行派发依赖就绪的 3～8 个高内聚单元；
 * 2. 派发前走 80 万安全预算门禁，超限即停绝不偷跑；
 * 3. 单步汇报后先做 0 Token 确定性检查；未通过则释放守卫原地热续跑修补；
 * 4. 所有单元完成后，只对标记 `deliverable: true` 的真实成品走一次终审闭环。
 */
export async function executePlanLoop(params) {
    const { ctx, parent, store, childRunner, getSettings, getPlanLatest, setPlanLatest, primaryModel, signal, hooks, pacerOptions, liveBudgetPollMs, } = params;
    const settings = getSettings();
    const freeTierMode = pacerOptions?.freeTierMode ?? isFreeTierModel(primaryModel.model);
    const pacer = new ConcurrencyPacer(settings.maxConcurrency, true, {
        ...pacerOptions,
        freeTierMode,
    });
    let plan = {
        ...params.initialPlan,
        state: 'running',
        updatedAt: Date.now(),
    };
    plan = pushEvent(plan, 'started', '开始按高内聚步骤并行推进');
    commit(plan);
    function commit(next) {
        plan = next;
        setPlanLatest(next);
        store.savePlan(next);
        hooks?.onUpdate?.(next);
    }
    const inFlight = new Map();
    let heldDeliverable;
    while (true) {
        const latest = getPlanLatest();
        plan = { ...latest, usage: latest.usage, budget: latest.budget, state: latest.state };
        if (signal?.aborted || plan.state === 'cancelled' || plan.state === 'paused_user' || plan.state === 'paused_budget') {
            break;
        }
        // 完工优先铁律：只要所有步骤都已完成，绝不再用预算门槛拦截进终审收官！
        const allUnitsDone = plan.units.length > 0 && plan.units.every((u) => u.state === 'done' || u.state === 'skipped');
        if (allUnitsDone) {
            break;
        }
        const ready = readyUnitsOf(plan);
        const availableSlots = Math.max(0, pacer.getLimit() - inFlight.size);
        if (ready.length > 0) {
            const budgetCheck = checkBudgetGate(plan);
            const usdCheck = checkUsdBudgetGate(plan, {
                phase: 'unit-dispatch',
                provider: primaryModel.provider,
                model: primaryModel.model,
            });
            const hasUsdLimit = usdLimitOf(plan) !== undefined;
            // 美元为主预算：有美元上限时，旧的 token 预算只做提醒，不再单独把计划卡停；
            // 没有美元上限的旧计划保持 token 硬闸门兼容。
            const tokenHardFail = !budgetCheck.ok && !hasUsdLimit;
            if (tokenHardFail || !usdCheck.ok) {
                const pauseNotice = !usdCheck.ok
                    ? (usdCheck.notice ?? '美元预算预检未通过，已暂停等你决定')
                    : (budgetCheck.plainNotice ?? '已到达安全花费上限，先暂停等你确认');
                commit(pushEvent({
                    ...plan,
                    state: 'paused_budget',
                    budget: {
                        ...plan.budget,
                        pausedByLimit: true,
                        pausedReason: pauseNotice,
                    },
                }, 'budget_paused', pauseNotice, {
                    operator: 'system',
                    reason: '已到达你设置的安全花费上限',
                    before: plan.state,
                    after: 'paused_budget',
                }));
                break;
            }
            if (!budgetCheck.ok && hasUsdLimit) {
                const alreadyWarned = plan.events.some((e) => e.text.includes('token 预算已到提醒线（仅提醒）'));
                if (!alreadyWarned) {
                    commit(pushEvent(plan, 'throttled', `旧 token 预算已到提醒线（仅提醒）：已用 ${plan.usage.billedTokens.toLocaleString('en-US')} / ${plan.budget.limitTokens.toLocaleString('en-US')}；当前以美元主预算为准（上限 US$${usdLimitOf(plan)?.toFixed(2)}），继续执行。`, { operator: 'system', reason: 'token 预算提醒（美元主预算优先）' }));
                }
            }
            if (usdCheck.spikeNotice) {
                commit(pushEvent(plan, 'throttled', usdCheck.spikeNotice, { operator: 'system', reason: '美元预算提醒' }));
            }
            for (const unit of ready.slice(0, availableSlots)) {
                const unitId = unit.spec.id;
                const promise = runSingleUnitLifecycle(unit).finally(() => {
                    inFlight.delete(unitId);
                });
                inFlight.set(unitId, promise);
            }
        }
        if (inFlight.size === 0) {
            break;
        }
        await Promise.race(inFlight.values());
    }
    if (inFlight.size > 0) {
        await Promise.allSettled(inFlight.values());
    }
    plan = getPlanLatest();
    if (plan.state !== 'running') {
        if (heldDeliverable)
            await childRunner.disposeBinding(heldDeliverable.binding.childId, heldDeliverable.receipt);
        return plan;
    }
    const anyBlocked = plan.units.some((u) => u.state === 'blocked');
    const allFinished = plan.units.every((u) => u.state === 'done' || u.state === 'skipped');
    if (anyBlocked || !allFinished) {
        if (heldDeliverable)
            await childRunner.disposeBinding(heldDeliverable.binding.childId, heldDeliverable.receipt);
        const blockedUnit = plan.units.find((u) => u.state === 'blocked');
        const reason = blockedUnit?.failureMessage ?? '有步骤未能通过验收，已完成部分已保留';
        const next = pushEvent({ ...plan, state: 'blocked' }, 'blocked', reason, {
            operator: 'plugin',
            reason: '有步骤未通过验收',
            before: plan.state,
            after: 'blocked',
        });
        commit(next);
        return next;
    }
    // 终审闭环：仅审查显式标了 deliverable=true 的真正交付步骤，发现缺口则原地热续跑修补一次！
    try {
        plan = await runDeliverableCriticLoop(plan);
    }
    finally {
        if (heldDeliverable) {
            await childRunner.disposeBinding(heldDeliverable.binding.childId, heldDeliverable.receipt);
            heldDeliverable = undefined;
        }
    }
    commit(plan);
    return plan;
    async function runSingleUnitLifecycle(unitSnapshot) {
        const unitId = unitSnapshot.spec.id;
        await pacer.waitForWindow(signal);
        const latestBefore = getPlanLatest();
        if (latestBefore.state !== 'running')
            return;
        let currentModel = await resolveUnitModel(unitSnapshot.spec.role, primaryModel, getSettings().sidekick, ctx.llm, getPlanLatest().foundation?.switches.smartRoutingAuthorized !== false);
        const effortPolicy = getSettings().effortPolicy ?? 'balanced';
        const effortContext = effortContextOf(latestBefore);
        let modelCaps = await queryModelReasoningCapabilities(ctx.llm, currentModel.provider, currentModel.model, signal);
        const initialEffort = resolveEffectiveEffort({
            spec: unitSnapshot.spec,
            policy: effortPolicy,
            ...effortContext,
            ...(modelCaps !== undefined ? { capabilities: modelCaps } : {}),
            repairRound: 0,
        });
        commit(withSubtaskEffortRecord(getPlanLatest(), {
            complexityScore: initialEffort.complexityScore,
            selectedEffort: String(initialEffort.wireEffort ?? initialEffort.displayEffort),
            ...(initialEffort.ceiling !== undefined ? { ceiling: initialEffort.ceiling } : {}),
            withinCeiling: initialEffort.withinCeiling,
            reason: initialEffort.reason,
        }, unitId, 0));
        const binding = childRunner.reserveBinding({
            planId: latestBefore.id,
            unitSpec: unitSnapshot.spec,
            model: currentModel,
            cwd: latestBefore.cwd,
            planFactors: latestBefore.factors,
            ...(initialEffort.wireEffort !== undefined ? { wireEffort: initialEffort.wireEffort } : {}),
        });
        let receipt;
        let warmResumeCount = 0;
        let backupSwitches = 0;
        const triedModels = new Set([currentModel.model]);
        const syncIncrementalUsage = () => {
            const delta = childRunner.measureIncrementalUsage(ctx, binding.childId);
            if (delta) {
                commit(recordPlanUsage(getPlanLatest(), delta, unitId));
                recordObservedUsage(currentModel, delta);
            }
        };
        const handleTransientInterruption = async (errorOrDiagnostic) => {
            const code = classifyErrorCode(errorOrDiagnostic);
            if (!isTransientErrorCode(code)) {
                return 'not_transient';
            }
            const paceOutcome = pacer.onUnitFailure(errorOrDiagnostic);
            commit(pushEvent({
                ...getPlanLatest(),
                ...(paceOutcome.plainNote ? { pacerNote: paceOutcome.plainNote } : {}),
            }, 'throttled', paceOutcome.plainNote ?? '免费/共享通道暂时拥堵，已自动放慢速度等待后原地续跑，已查资料与记忆全部保留。'));
            if (warmResumeCount < MAX_WARM_TRANSIENT_RESUMES) {
                warmResumeCount += 1;
                await pacer.waitForWindow(signal);
                if (signal?.aborted || getPlanLatest().state !== 'running')
                    return 'paused';
                return 'resumed_error';
            }
            const rateLimitedFree = code === 'RATE_LIMITED' && isFreeTierModel(currentModel.model);
            // 模型保留是硬约束：只有用户显式授权“免费备用自动切换”后，才允许在 429 时换模型。
            const freeBackupAuthorized = getPlanLatest().foundation?.switches.allowFreeBackupSwitch === true ||
                getSettings().foundation?.allowFreeBackupSwitch === true;
            if (rateLimitedFree && freeBackupAuthorized && backupSwitches < MAX_FREE_BACKUP_SWITCHES) {
                const backup = await findBackupFreeModel(currentModel, triedModels, ctx.llm);
                if (backup) {
                    const previousModel = currentModel;
                    backupSwitches += 1;
                    warmResumeCount = 0;
                    triedModels.add(backup.model);
                    currentModel = {
                        provider: backup.provider,
                        model: backup.model,
                        isSidekick: currentModel.isSidekick,
                    };
                    modelCaps = await queryModelReasoningCapabilities(ctx.llm, currentModel.provider, currentModel.model, signal);
                    const switchedEffort = resolveEffectiveEffort({
                        spec: unitSnapshot.spec,
                        policy: effortPolicy,
                        ...effortContextOf(getPlanLatest()),
                        ...(modelCaps !== undefined ? { capabilities: modelCaps } : {}),
                        repairRound: 0,
                    });
                    const switchedFoundation = recordModelSwitch(getPlanLatest().foundation, {
                        at: Date.now(),
                        fromProvider: previousModel.provider,
                        fromModel: previousModel.model,
                        toProvider: backup.provider,
                        toModel: backup.model,
                        authorized: true,
                        authorizationSource: 'foundation.switches.allowFreeBackupSwitch',
                        reason: '免费模型通道连续限流，且用户已授权自动换用备用免费模型',
                    });
                    let switchedPlan = updateUnit(getPlanLatest(), unitId, {
                        modelUsed: currentModel,
                        resolvedEffort: switchedEffort.wireEffort ?? switchedEffort.displayEffort,
                        effortReason: switchedEffort.reason,
                        ...(switchedEffort.ceiling !== undefined ? { effortCeiling: switchedEffort.ceiling } : {}),
                        effortWithinCeiling: switchedEffort.withinCeiling,
                        effortMode: effortModeOf(getPlanLatest()),
                    });
                    if (switchedFoundation) {
                        switchedPlan = { ...switchedPlan, foundation: switchedFoundation };
                    }
                    commit(pushEvent(switchedPlan, 'throttled', `主免费通道持续拥堵，已自动切换到备用免费模型「${backup.model}」原地续跑，已查资料与记忆全部保留`));
                    return 'resumed_error';
                }
            }
            // 连续拥堵且无可用备用免费模型（或未授权自动换模型）：安全暂停并保留全部已完成进度与上下文，等用户一键继续
            const authPauseNote = rateLimitedFree && !freeBackupAuthorized
                ? '（模型保留规则生效：未获你授权，不会自动换用备用免费模型）'
                : '';
            commit(pushEvent(updateUnit({
                ...getPlanLatest(),
                state: 'paused_user',
            }, unitId, {
                state: 'pending',
                failureMessage: `免费模型通道连续排队限流，已安全暂停${authPauseNote}，已查到的资料与文件全部保留，点「从断点继续」即可接着干。`,
            }), 'paused', `${unitId} 因免费模型通道连续限流已安全暂停${authPauseNote}，所有已产出文件已保存，随时可点继续。`));
            return 'paused';
        };
        const runWarmResumeTurn = async (reason, nextSelection, switchedModelName) => {
            const prompt = buildWarmResumePrompt(reason, unitSnapshot.spec.outputs, switchedModelName);
            const res = await childRunner.continueUnit({
                ctx,
                parent,
                binding,
                patchPrompt: prompt,
                ...(nextSelection ? { nextSelection } : {}),
                ...(signal ? { signal } : {}),
            });
            syncIncrementalUsage();
            const extractedOutcome = res.__outcome ?? { kind: 'reported', report: res };
            return { report: res, outcome: extractedOutcome };
        };
        try {
            commit(updateUnit(getPlanLatest(), unitId, {
                state: 'running',
                childId: binding.childId,
                attempts: unitSnapshot.attempts + 1,
                modelUsed: currentModel,
                resolvedEffort: initialEffort.wireEffort ?? initialEffort.displayEffort,
                effortReason: initialEffort.reason,
                ...(initialEffort.ceiling !== undefined ? { effortCeiling: initialEffort.ceiling } : {}),
                effortWithinCeiling: initialEffort.withinCeiling,
                effortMode: effortModeOf(getPlanLatest()),
                startedAt: Date.now(),
            }));
            const prompt = buildUnitExecutionPrompt(getPlanLatest(), unitSnapshot.spec);
            let currentOutcome;
            let report;
            // 运行中实时预算监控：子代理在交卷前可能长时间自检/研究，期间只读检查也要能看到已花并守住美元上限。
            const liveBudgetPollMsResolved = liveBudgetPollMs ?? 15_000;
            let liveBudgetTimer;
            if (liveBudgetPollMsResolved > 0) {
                liveBudgetTimer = setInterval(() => {
                    try {
                        syncIncrementalUsage();
                        const latestLive = getPlanLatest();
                        if (latestLive.state !== 'running')
                            return;
                        const gate = checkUsdBudgetGate(latestLive, {
                            phase: 'unit-running',
                            provider: currentModel.provider,
                            model: currentModel.model,
                        });
                        if (gate.ok)
                            return;
                        const pauseNotice = gate.notice ?? '子步骤运行中美元预算超限，已暂停等你决定';
                        const pausedUnitPlan = updateUnit(latestLive, unitId, {
                            state: 'pending',
                            failureMessage: pauseNotice,
                        });
                        commit(pushEvent({
                            ...pausedUnitPlan,
                            state: 'paused_budget',
                            budget: {
                                ...latestLive.budget,
                                pausedByLimit: true,
                                pausedReason: pauseNotice,
                            },
                        }, 'budget_paused', pauseNotice, {
                            operator: 'system',
                            reason: '子步骤运行中美元预算超限',
                            before: latestLive.state,
                            after: 'paused_budget',
                        }));
                        try {
                            ctx.subagents?.interrupt?.(binding.childId, parent);
                        }
                        catch {
                            // 宿主不支持中断时，靠 state 已切为 paused_budget 阻止继续派发后续步骤
                        }
                    }
                    catch {
                        // 实时轮询异常不影响主流程
                    }
                }, liveBudgetPollMsResolved);
            }
            try {
                const started = await childRunner.runUnit({
                    ctx,
                    parent,
                    binding,
                    prompt,
                    cwd: latestBefore.cwd,
                    ...(signal ? { signal } : {}),
                });
                receipt = started.receipt;
                report = started.report;
                currentOutcome = started.outcome;
            }
            catch (err) {
                const errCode = classifyErrorCode(err);
                if (!isTransientErrorCode(errCode))
                    throw err;
                currentOutcome = {
                    kind: 'settled_without_report',
                    stopReason: 'error',
                    diagnostic: err instanceof Error ? err.message : String(err),
                    fallbackReport: {
                        summary: '',
                        files: [...unitSnapshot.spec.outputs],
                        facts: [],
                        gaps: [],
                        coveredFactorIds: [...unitSnapshot.spec.factorIds],
                    },
                };
                report = currentOutcome.fallbackReport;
            }
            finally {
                if (liveBudgetTimer)
                    clearInterval(liveBudgetTimer);
            }
            syncIncrementalUsage();
            if (getPlanLatest().state !== 'running')
                return;
            // 若本轮因 429 限流或网络抖断提前中止（没有交卷），走「保记忆原地热唤醒」而不是错判成作业缺失！
            while (currentOutcome.kind === 'settled_without_report' &&
                (currentOutcome.stopReason === 'error' || currentOutcome.stopReason === 'aborted')) {
                if (signal?.aborted || getPlanLatest().state !== 'running')
                    return;
                const diagText = currentOutcome.diagnostic ?? currentOutcome.stopReason;
                const diagCode = classifyErrorCode(diagText);
                if (!isTransientErrorCode(diagCode)) {
                    commit(updateUnit(getPlanLatest(), unitId, {
                        state: 'blocked',
                        failureMessage: toPlainChineseError(diagText),
                        finishedAt: Date.now(),
                    }));
                    return;
                }
                const prevModel = currentModel.model;
                const action = await handleTransientInterruption(diagText);
                if (action === 'paused')
                    return;
                const switched = currentModel.model !== prevModel ? currentModel.model : undefined;
                const nextEff = resolveEffectiveEffort({
                    spec: unitSnapshot.spec,
                    policy: effortPolicy,
                    ...effortContextOf(getPlanLatest()),
                    ...(modelCaps !== undefined ? { capabilities: modelCaps } : {}),
                    repairRound: 0,
                });
                const nextSel = switched
                    ? {
                        provider: currentModel.provider,
                        model: currentModel.model,
                        ...(nextEff.wireEffort !== undefined ? { wireEffort: nextEff.wireEffort } : {}),
                    }
                    : undefined;
                const usdResume = checkUsdBudgetGate(getPlanLatest(), {
                    phase: 'warm-resume',
                    provider: currentModel.provider,
                    model: currentModel.model,
                });
                if (!usdResume.ok) {
                    const beforePause = getPlanLatest();
                    commit(pushEvent({
                        ...beforePause,
                        state: 'paused_budget',
                        budget: {
                            ...beforePause.budget,
                            pausedByLimit: true,
                            pausedReason: usdResume.notice ?? '美元预算预检未通过，已暂停等你决定',
                        },
                    }, 'budget_paused', usdResume.notice ?? '美元预算预检未通过，已暂停等你决定', { operator: 'system', reason: '美元硬上限预检未通过（续跑前）' }));
                    return;
                }
                try {
                    const resumed = await runWarmResumeTurn(diagCode === 'RATE_LIMITED' ? 'rate_limit' : 'network', nextSel, switched);
                    report = resumed.report;
                    currentOutcome = resumed.outcome;
                }
                catch (resumeErr) {
                    const rCode = classifyErrorCode(resumeErr);
                    if (!isTransientErrorCode(rCode))
                        throw resumeErr;
                    currentOutcome = {
                        kind: 'settled_without_report',
                        stopReason: 'error',
                        diagnostic: resumeErr instanceof Error ? resumeErr.message : String(resumeErr),
                        fallbackReport: report,
                    };
                }
            }
            // 0 Token 确定性验收 + 真质量缺口热续跑修补循环（仅真实质量缺口才精准升一档，且真通过 selectModel 写入！）
            let repairRounds = unitSnapshot.repairRounds;
            let verify = evaluateUnitChecks(getPlanLatest(), unitSnapshot, report);
            while (!verify.passed && repairRounds < MAX_REPAIR_ROUNDS) {
                if (signal?.aborted || getPlanLatest().state !== 'running')
                    return;
                repairRounds += 1;
                const usdRepair = checkUsdBudgetGate(getPlanLatest(), {
                    phase: 'repair',
                    provider: currentModel.provider,
                    model: currentModel.model,
                });
                if (!usdRepair.ok) {
                    const beforePause = getPlanLatest();
                    commit(pushEvent({
                        ...beforePause,
                        state: 'paused_budget',
                        budget: {
                            ...beforePause.budget,
                            pausedByLimit: true,
                            pausedReason: usdRepair.notice ?? '美元预算预检未通过，已暂停等你决定',
                        },
                    }, 'budget_paused', usdRepair.notice ?? '美元预算预检未通过，已暂停等你决定', { operator: 'system', reason: '美元硬上限预检未通过（返修前）' }));
                    return;
                }
                // ②看伤开方：按缺口数量/轻重决定本轮加力幅度（轻伤原档定向补省钱，重伤一次加两档救急）。
                const repairEscalation = repairEscalationSteps(verify.gaps.length, repairRounds);
                const repairEffort = resolveEffectiveEffort({
                    spec: unitSnapshot.spec,
                    policy: effortPolicy,
                    ...effortContextOf(getPlanLatest()),
                    ...(modelCaps !== undefined ? { capabilities: modelCaps } : {}),
                    repairRound: repairEscalation,
                });
                const escalatedNote = repairEffort.escalated
                    ? `${unitId} 检测到细节缺口，已自动加力至「${formatEffortChineseLabel(repairEffort.displayEffort)}」原地补齐${repairRounds >= MAX_REPAIR_ROUNDS ? '（最后一轮救场升档）' : ''}`
                    : `${unitId} 检测到细节缺口，正在原地定向补齐`;
                commit(withSubtaskEffortRecord(getPlanLatest(), {
                    complexityScore: repairEffort.complexityScore,
                    selectedEffort: String(repairEffort.wireEffort ?? repairEffort.displayEffort),
                    ...(repairEffort.ceiling !== undefined ? { ceiling: repairEffort.ceiling } : {}),
                    withinCeiling: repairEffort.withinCeiling,
                    reason: repairEffort.reason,
                }, unitId, repairRounds));
                commit(pushEvent(updateUnit(getPlanLatest(), unitId, {
                    state: 'repairing',
                    repairRounds,
                    verifyResult: verify,
                    resolvedEffort: repairEffort.wireEffort ?? repairEffort.displayEffort,
                    effortReason: repairEffort.reason,
                    ...(repairEffort.ceiling !== undefined ? { effortCeiling: repairEffort.ceiling } : {}),
                    effortWithinCeiling: repairEffort.withinCeiling,
                    effortMode: effortModeOf(getPlanLatest()),
                    ...(repairEffort.escalated && repairEffort.escalatedFrom
                        ? { escalatedFromEffort: repairEffort.escalatedFrom }
                        : {}),
                }), 'unit_repaired', escalatedNote));
                const patchPrompt = buildHotRepairPrompt(verify.gaps);
                let repairOutcome;
                try {
                    const repRes = await childRunner.continueUnit({
                        ctx,
                        parent,
                        binding,
                        patchPrompt,
                        nextSelection: {
                            provider: currentModel.provider,
                            model: currentModel.model,
                            ...(repairEffort.wireEffort !== undefined ? { wireEffort: repairEffort.wireEffort } : {}),
                        },
                        ...(signal ? { signal } : {}),
                    });
                    report = repRes;
                    repairOutcome = repRes.__outcome ?? { kind: 'reported', report: repRes };
                }
                catch (repErr) {
                    const rCode = classifyErrorCode(repErr);
                    if (!isTransientErrorCode(rCode))
                        throw repErr;
                    repairOutcome = {
                        kind: 'settled_without_report',
                        stopReason: 'error',
                        diagnostic: repErr instanceof Error ? repErr.message : String(repErr),
                        fallbackReport: report,
                    };
                }
                syncIncrementalUsage();
                // 若修补回合又撞上 429/网络中断，继续走保记忆热唤醒，直到正常完成或安全暂停
                while (repairOutcome.kind === 'settled_without_report' &&
                    (repairOutcome.stopReason === 'error' || repairOutcome.stopReason === 'aborted')) {
                    if (signal?.aborted || getPlanLatest().state !== 'running')
                        return;
                    const diagText = repairOutcome.diagnostic ?? repairOutcome.stopReason;
                    const diagCode = classifyErrorCode(diagText);
                    if (!isTransientErrorCode(diagCode)) {
                        commit(updateUnit(getPlanLatest(), unitId, {
                            state: 'blocked',
                            failureMessage: toPlainChineseError(diagText),
                            finishedAt: Date.now(),
                        }));
                        return;
                    }
                    const prevModel = currentModel.model;
                    const action = await handleTransientInterruption(diagText);
                    if (action === 'paused')
                        return;
                    const switched = currentModel.model !== prevModel ? currentModel.model : undefined;
                    const effAfterSwitch = resolveEffectiveEffort({
                        spec: unitSnapshot.spec,
                        policy: effortPolicy,
                        ...effortContextOf(getPlanLatest()),
                        ...(modelCaps !== undefined ? { capabilities: modelCaps } : {}),
                        repairRound: repairEscalationSteps(verify.gaps.length, repairRounds),
                    });
                    const nextSel = {
                        provider: currentModel.provider,
                        model: currentModel.model,
                        ...(effAfterSwitch.wireEffort !== undefined ? { wireEffort: effAfterSwitch.wireEffort } : {}),
                    };
                    const usdResumeRepair = checkUsdBudgetGate(getPlanLatest(), {
                        phase: 'warm-resume',
                        provider: currentModel.provider,
                        model: currentModel.model,
                    });
                    if (!usdResumeRepair.ok) {
                        const beforePause = getPlanLatest();
                        commit(pushEvent({
                            ...beforePause,
                            state: 'paused_budget',
                            budget: {
                                ...beforePause.budget,
                                pausedByLimit: true,
                                pausedReason: usdResumeRepair.notice ?? '美元预算预检未通过，已暂停等你决定',
                            },
                        }, 'budget_paused', usdResumeRepair.notice ?? '美元预算预检未通过，已暂停等你决定', { operator: 'system', reason: '美元硬上限预检未通过（返修续跑前）' }));
                        return;
                    }
                    const resumed = await runWarmResumeTurn(diagCode === 'RATE_LIMITED' ? 'rate_limit' : 'network', switched ? nextSel : undefined, switched);
                    report = resumed.report;
                    repairOutcome = resumed.outcome;
                }
                verify = evaluateUnitChecks(getPlanLatest(), unitSnapshot, report);
            }
            if (!verify.passed) {
                // ⑦4 空转熔断＋⑧5 参谋制：修补轮次用满仍未通过 → 像洗衣机空转自动停，
                // 先停下来请示，不再原地空转烧钱；参谋只递条子不夺帅印，决定权在用户。
                const fuseTripped = repairRounds >= MAX_REPAIR_ROUNDS;
                const baseMessage = verify.gaps[0] ?? '未通过结构验收';
                const failureMessage = fuseTripped
                    ? `${baseMessage}（自动修补已用满 ${MAX_REPAIR_ROUNDS} 轮仍未通过，空转熔断启动：已停下等你决定）\n${buildRepairAdvisorMemo(verify.gaps, repairRounds, MAX_REPAIR_ROUNDS)}`
                    : baseMessage;
                commit(pushEvent(updateUnit(getPlanLatest(), unitId, {
                    state: 'blocked',
                    report,
                    verifyResult: verify,
                    repairRounds,
                    failureMessage,
                    finishedAt: Date.now(),
                }), 'blocked', failureMessage));
                pacer.onUnitFailure(new Error('validation failed'));
                return;
            }
            pacer.onUnitSuccess();
            const cleanReport = sanitizeUnitReport(report);
            const planBeforeDone = getPlanLatest();
            const withEvidence = !planBeforeDone.foundation || planBeforeDone.foundation.switches.evidenceLedger === false
                ? planBeforeDone
                : {
                    ...planBeforeDone,
                    evidenceLedger: mergeEvidenceLedger(planBeforeDone.evidenceLedger, cleanReport, String(unitId)),
                };
            const afterBlackboard = appendBlackboard(withEvidence, {
                unitId,
                summary: cleanReport.summary,
                files: cleanReport.files,
                facts: cleanReport.facts,
                gaps: cleanReport.gaps,
                coveredFactorIds: cleanReport.coveredFactorIds,
                updatedAt: Date.now(),
            });
            const updatedFactors = updateFactorsFromReport(afterBlackboard.factors, cleanReport);
            const pacerSnap = pacer.snapshot();
            const afterUnit = updateUnit({
                ...afterBlackboard,
                factors: updatedFactors,
                ...(pacerSnap.plainNote ? { pacerNote: pacerSnap.plainNote } : {}),
            }, unitId, {
                state: 'done',
                report: cleanReport,
                verifyResult: verify,
                repairRounds,
                finishedAt: Date.now(),
            });
            const doneEventPlan = pushEvent(afterUnit, 'unit_done', `${unitId} · ${unitSnapshot.spec.title} 已完成并通过核对`);
            const filesToMirror = cleanReport.files.length > 0 ? cleanReport.files : unitSnapshot.spec.outputs;
            const mirrored = mirrorPlanArtifacts(doneEventPlan, filesToMirror, `child:${binding.childId}`, `unit:${unitId}`);
            commit(mirrored);
        }
        catch (error) {
            if (signal?.aborted || getPlanLatest().state !== 'running') {
                return;
            }
            const plainErr = toPlainChineseError(error);
            commit(updateUnit(getPlanLatest(), unitId, {
                state: 'blocked',
                failureMessage: plainErr,
                finishedAt: Date.now(),
            }));
        }
        finally {
            syncIncrementalUsage();
            if (unitSnapshot.spec.deliverable && getPlanLatest().units.find((u) => u.spec.id === unitId)?.state === 'done') {
                heldDeliverable = { unitId, binding, ...(receipt ? { receipt } : {}) };
            }
            else {
                await childRunner.disposeBinding(binding.childId, receipt);
            }
        }
    }
    async function runDeliverableCriticLoop(currentPlan) {
        const deliverableUnit = currentPlan.units.find((u) => u.spec.deliverable) ?? currentPlan.units[currentPlan.units.length - 1];
        if (!deliverableUnit) {
            return pushEvent({ ...currentPlan, state: 'done' }, 'completed', '全部步骤已完成');
        }
        const evaluateCurrentDeliverable = async (targetPlan) => {
            const detCheck = evaluateUnitChecks(targetPlan, deliverableUnit, deliverableUnit.report ?? {
                summary: '',
                files: deliverableUnit.spec.outputs,
                facts: [],
                gaps: [],
                coveredFactorIds: deliverableUnit.spec.factorIds,
            });
            if (!detCheck.passed) {
                const detGaps = detCheck.gaps.map((g) => ({
                    issue: g,
                    patchInstruction: `请在现有成品中精准修复：${g}`,
                }));
                return {
                    approved: false,
                    summary: `本地确定性核对（不调用模型）发现 ${detGaps.length} 项待补齐细节`,
                    deliverableUnitId: deliverableUnit.spec.id,
                    gaps: detGaps,
                    checkedAt: Date.now(),
                    auditState: 'structure_only',
                };
            }
            const files = [];
            const previews = {};
            const fullPreviews = {};
            const MAX_AUDIT_CHARS = 400_000;
            for (const filePath of deliverableUnit.spec.outputs) {
                const abs = isAbsolute(filePath) ? filePath : resolve(targetPlan.cwd, filePath);
                if (!existsSync(abs))
                    continue;
                try {
                    let content = readFileSync(abs, 'utf8');
                    let truncated = false;
                    if (content.length > MAX_AUDIT_CHARS) {
                        content = content.slice(0, MAX_AUDIT_CHARS);
                        truncated = true;
                    }
                    files.push({ path: filePath, content, ...(truncated ? { truncated: true } : {}) });
                    previews[filePath] = content.slice(0, 12_000);
                    fullPreviews[filePath] = content;
                }
                catch {
                    // 读不到就跳过，后续按结构核对/缺口处理
                }
            }
            // ⑦1 增量终审：先给成品盖“封条”（按截断前的完整内容算指纹），再比对旧封条。
            // 比喻：封条没动就不拆箱重验——上次已做过语义终审且成品未变时，直接复用上次裁定，0 次模型调用。
            const fingerprints = auditFileFingerprints(Object.entries(fullPreviews).map(([path, content]) => ({ path, content })));
            const prevReport = targetPlan.criticReport;
            if (prevReport &&
                prevReport.auditState === 'semantic_audited' &&
                !prevReport.auditUnparsable &&
                !prevReport.pausedByBudget &&
                (prevReport.auditedAssertionIds?.length ?? 0) > 0 &&
                auditFingerprintsUnchanged(prevReport.auditFingerprints, fingerprints)) {
                return {
                    approved: prevReport.approved,
                    summary: `增量终审：成品封条未动，直接复用上次裁定——${prevReport.summary}`,
                    deliverableUnitId: deliverableUnit.spec.id,
                    gaps: prevReport.gaps,
                    checkedAt: Date.now(),
                    auditState: 'semantic_audited',
                    ...(prevReport.assertionCount !== undefined ? { assertionCount: prevReport.assertionCount } : {}),
                    ...(prevReport.auditedAssertionIds !== undefined
                        ? { auditedAssertionIds: prevReport.auditedAssertionIds }
                        : {}),
                    auditFingerprints: fingerprints,
                    auditReused: true,
                };
            }
            // 预算硬上限：token 预算或美元预算不足时，语义终审不执行、按未验证暂停等用户决定（不自动判通过）。
            // 旧 token 预算只在没有美元上限的旧计划里作为硬闸门；有美元上限时以美元主预算为准。
            const overBudget = usdLimitOf(targetPlan) === undefined &&
                targetPlan.usage.billedTokens >= targetPlan.budget.limitTokens;
            const usdCritic = checkUsdBudgetGate(targetPlan, {
                phase: 'critic',
                provider: primaryModel.provider,
                model: primaryModel.model,
            });
            if (overBudget || !usdCritic.ok) {
                const reason = overBudget
                    ? `累计消耗已达到 token 预算提醒线（${targetPlan.budget.limitTokens.toLocaleString('en-US')}），语义终审未执行，按未验证处理，已暂停等你决定是否加预算`
                    : (usdCritic.notice ?? '美元预算预检未通过，语义终审未执行，按未验证处理，已暂停等你决定');
                return {
                    approved: false,
                    summary: reason,
                    deliverableUnitId: deliverableUnit.spec.id,
                    gaps: [
                        {
                            issue: '预算不足，语义终审未完成，不能判为通过',
                            patchInstruction: '请用户决定加预算、缩小范围或改模型后再继续。',
                        },
                    ],
                    checkedAt: Date.now(),
                    auditState: 'unverified',
                    pausedByBudget: true,
                };
            }
            const useAssertionAudit = targetPlan.foundation?.switches.assertionAudit !== false;
            if (ctx.llm && (typeof ctx.llm.stream === 'function' || typeof ctx.llm.complete === 'function')) {
                try {
                    const rawCriticEffort = targetPlan.foundation?.userModelPolicy?.mainEffort ??
                        targetPlan.foundation?.userModelPolicy?.ceilingEffort;
                    const criticEffort = rawCriticEffort
                        ? normalizeReasoningEffort(rawCriticEffort, 'medium')
                        : 'medium';
                    if (useAssertionAudit) {
                        // 断言级终审分批：长成品可能有几百条关键断言；一批只审 15 条，
                        // 避免单次输出过长被截断导致 JSON 无法解析（真实重放中发现的问题）。
                        const assertions = extractAssertions(files);
                        const BATCH_SIZE = 15;
                        const batches = [];
                        for (let i = 0; i < assertions.length; i += BATCH_SIZE) {
                            batches.push(assertions.slice(i, i + BATCH_SIZE));
                        }
                        if (batches.length === 0)
                            batches.push([]);
                        let approved = true;
                        let auditBudgetBlocked = false;
                        const gaps = [];
                        const summaries = [];
                        const auditedIds = [];
                        const auditBatch = async (batch, depth, batchLabel) => {
                            // 每一批终审调用前都重新查美元预算：长报告分批审计可能把余额花穿，
                            // 真实重放中曾出现修复步骤把已花推到 2.017 美元后才在终审被拦下的情况。
                            const batchGate = checkUsdBudgetGate(getPlanLatest(), {
                                phase: 'critic',
                                provider: primaryModel.provider,
                                model: primaryModel.model,
                            });
                            if (!batchGate.ok) {
                                auditBudgetBlocked = true;
                                return {
                                    approved: false,
                                    gaps: [
                                        {
                                            issue: '预算不足，语义终审未完成，不能判为通过',
                                            patchInstruction: '请用户决定加预算、缩小范围或改模型后再继续。',
                                        },
                                    ],
                                    summary: batchGate.notice ?? '预算不足，语义终审未完成，不能判为通过',
                                    auditedIds: [],
                                    stats: { audited: 0, passed: 0, anchored: 0 },
                                };
                            }
                            const prompt = buildAssertionAuditPrompt({
                                plan: targetPlan,
                                deliverableUnit,
                                files,
                                assertions: batch,
                                today: new Date().toLocaleDateString('sv-SE'),
                                evidenceSummary: batchLabel === '1'
                                    ? summarizeEvidenceForPrompt(targetPlan.evidenceLedger)
                                    : '（同首批，已给过；本批只审下列断言编号）',
                                ...(batches.length > 1
                                    ? {
                                        batchNote: `【断言分批审计】第 ${batchLabel} 批：本批只列出需要核对的断言编号，请覆盖本批列出的每一个断言编号。`,
                                    }
                                    : {}),
                            });
                            const resp = await callLlmText(ctx.llm, {
                                provider: primaryModel.provider,
                                model: primaryModel.model,
                                prompt,
                                reasoningEffort: criticEffort,
                                purpose: 'workplan-deliverable-critic',
                                maxTokens: 6144,
                                ...(signal ? { signal } : {}),
                            });
                            if (resp.usage) {
                                commit(recordPlanUsage(getPlanLatest(), {
                                    requests: 1,
                                    ...(resp.usage.inputTokens !== undefined ? { inputTokens: resp.usage.inputTokens } : {}),
                                    ...(resp.usage.outputTokens !== undefined ? { outputTokens: resp.usage.outputTokens } : {}),
                                    ...(resp.usage.cacheReadTokens !== undefined ? { cacheReadTokens: resp.usage.cacheReadTokens } : {}),
                                    ...(resp.usage.cacheWriteTokens !== undefined ? { cacheWriteTokens: resp.usage.cacheWriteTokens } : {}),
                                }));
                                recordObservedUsage(primaryModel, resp.usage);
                            }
                            const parsed = parseAssertionAudit(resp.text, batch.map((a) => a.id));
                            const unparsable = parsed.gaps.some((g) => g.issue === '终审返回无法解析');
                            // 真实重放中出现过单个批次返回非 JSON 的情况：自动拆成两半各重试一次，避免整次终审被一个坏返回卡死。
                            if (unparsable && batch.length > 1 && depth < 1) {
                                const mid = Math.ceil(batch.length / 2);
                                const left = await auditBatch(batch.slice(0, mid), depth + 1, `${batchLabel}a`);
                                const right = await auditBatch(batch.slice(mid), depth + 1, `${batchLabel}b`);
                                return {
                                    approved: left.approved && right.approved,
                                    gaps: [...left.gaps, ...right.gaps],
                                    summary: left.summary,
                                    auditedIds: [...left.auditedIds, ...right.auditedIds],
                                    stats: {
                                        audited: left.stats.audited + right.stats.audited,
                                        passed: left.stats.passed + right.stats.passed,
                                        anchored: left.stats.anchored + right.stats.anchored,
                                    },
                                };
                            }
                            return {
                                approved: parsed.approved,
                                gaps: parsed.gaps,
                                summary: parsed.summary,
                                auditedIds: parsed.audit.auditedIds,
                                stats: parsed.stats,
                            };
                        };
                        // ⑧ 质量账单累计口径：全部批次的实测计数汇总成比率（体检报告摆到台面上）。
                        const billTotals = { audited: 0, passed: 0, anchored: 0 };
                        let reviewerDisagreements = 0;
                        // ⑧1 参谋建议书：合议分歧点先记账，修补时作为“只递条子”的建议附上。
                        const dualAdvice = [];
                        for (let bi = 0; bi < batches.length; bi += 1) {
                            const batch = batches[bi];
                            let result = await auditBatch(batch, 0, String(bi + 1));
                            if (result.approved) {
                                // ⑧2 双采样合议：两位医生各自独立看片。仅首过批复核，省一半复核开销；
                                // 分歧未消不放行（approved=false），缺口取并集，谁发现的缺口都不能丢。
                                const second = await auditBatch(batch, 0, `${bi + 1}B`);
                                const merged = reconcileDualSamples({ approved: result.approved, gaps: result.gaps }, { approved: second.approved, gaps: second.gaps });
                                reviewerDisagreements += merged.disagreements.length;
                                dualAdvice.push(...merged.disagreements);
                                result = {
                                    approved: merged.approved,
                                    gaps: merged.gaps,
                                    summary: `${result.summary}（双采样合议：${merged.disagreements.length > 0
                                        ? `两位终审独立看片意见不一致——${merged.disagreements.join('；')}，按不放行处理`
                                        : '两位终审独立看片结论一致'}）`,
                                    auditedIds: [...new Set([...result.auditedIds, ...second.auditedIds])],
                                    stats: {
                                        audited: result.stats.audited + second.stats.audited,
                                        passed: result.stats.passed + second.stats.passed,
                                        anchored: result.stats.anchored + second.stats.anchored,
                                    },
                                };
                            }
                            billTotals.audited += result.stats.audited;
                            billTotals.passed += result.stats.passed;
                            billTotals.anchored += result.stats.anchored;
                            summaries.push(result.summary);
                            gaps.push(...result.gaps);
                            auditedIds.push(...result.auditedIds);
                            if (!result.approved) {
                                approved = false;
                                break;
                            }
                        }
                        const uniqueAudited = [...new Set(auditedIds)];
                        const allCovered = assertions.length > 0 && uniqueAudited.length >= assertions.length;
                        // ②只重审不重写：全部缺口都是“终审返回无法解析”＝审计通道故障，不是成品有病。
                        const auditUnparsableOnly = gaps.length > 0 && gaps.every((g) => g.issue === '终审返回无法解析');
                        // ⑧ 质量账单：把通过率/锚定率算成给人看的比率；没有实测样本就不摆空数字。
                        const qualityBill = billTotals.audited > 0
                            ? {
                                assertionPassRate: billTotals.passed / billTotals.audited,
                                evidenceAnchorRate: billTotals.anchored / billTotals.audited,
                                reviewerDisagreements,
                            }
                            : reviewerDisagreements > 0
                                ? { reviewerDisagreements }
                                : undefined;
                        return {
                            approved,
                            summary: auditBudgetBlocked
                                ? (summaries[summaries.length - 1] ?? '预算不足，语义终审未完成，不能判为通过')
                                : summaries.length > 0
                                    ? `${summaries[0]}${batches.length > 1 ? `（共分 ${batches.length} 批审阅）` : ''}`
                                    : '终审未返回结果',
                            deliverableUnitId: deliverableUnit.spec.id,
                            gaps,
                            checkedAt: Date.now(),
                            auditState: allCovered ? 'semantic_audited' : 'unverified',
                            assertionCount: assertions.length,
                            auditedAssertionIds: uniqueAudited,
                            auditFingerprints: fingerprints,
                            ...(qualityBill ? { qualityBill } : {}),
                            ...(dualAdvice.length > 0 ? { reviewerAdvice: dualAdvice } : {}),
                            ...(auditUnparsableOnly ? { auditUnparsable: true } : {}),
                            ...(auditBudgetBlocked ? { pausedByBudget: true } : {}),
                        };
                    }
                    const prompt = buildDeliverableCriticPrompt(targetPlan, deliverableUnit, previews);
                    const resp = await callLlmText(ctx.llm, {
                        provider: primaryModel.provider,
                        model: primaryModel.model,
                        prompt,
                        reasoningEffort: criticEffort,
                        purpose: 'workplan-deliverable-critic',
                        ...(signal ? { signal } : {}),
                    });
                    if (resp.usage) {
                        commit(recordPlanUsage(getPlanLatest(), {
                            requests: 1,
                            ...(resp.usage.inputTokens !== undefined ? { inputTokens: resp.usage.inputTokens } : {}),
                            ...(resp.usage.outputTokens !== undefined ? { outputTokens: resp.usage.outputTokens } : {}),
                            ...(resp.usage.cacheReadTokens !== undefined ? { cacheReadTokens: resp.usage.cacheReadTokens } : {}),
                            ...(resp.usage.cacheWriteTokens !== undefined ? { cacheWriteTokens: resp.usage.cacheWriteTokens } : {}),
                        }));
                        // ⑥2 样本②挂点：非断言审计回退路径同样把真实用量喂给实测注册表（转接头提示灯亮起）。
                        recordObservedUsage(primaryModel, resp.usage);
                    }
                    return { ...parseCriticResponse(resp.text, deliverableUnit), auditState: 'structure_only' };
                }
                catch {
                    return {
                        ...runBaselineCriticCheck(targetPlan, deliverableUnit, fullPreviews),
                        auditState: 'structure_only',
                    };
                }
            }
            const baseline = {
                ...runBaselineCriticCheck(targetPlan, deliverableUnit, fullPreviews),
                auditState: 'structure_only',
            };
            return baseline;
        };
        let criticReport = await evaluateCurrentDeliverable(currentPlan);
        // 终审期间可能已把真实用量记入计划（recordPlanUsage 已 commit）；用最新计划做基底，避免丢失终审用量账。
        let nextPlan = {
            ...getPlanLatest(),
            criticReport,
            updatedAt: Date.now(),
        };
        nextPlan = pushEvent(nextPlan, 'critic_checked', criticReport.summary);
        if (criticReport.pausedByBudget) {
            return pushEvent({
                ...nextPlan,
                state: 'paused_budget',
                budget: { ...nextPlan.budget, pausedByLimit: true, pausedReason: criticReport.summary },
            }, 'budget_paused', criticReport.summary, {
                operator: 'system',
                reason: '预算硬上限预检未通过（终审前）',
                before: nextPlan.state,
                after: 'paused_budget',
            });
        }
        if (criticReport.approved) {
            const auditLabel = auditStateLabel(criticReport.auditState);
            return pushEvent({ ...nextPlan, state: 'done' }, 'completed', `最终成品终审完成（${auditLabel}）｜成品位置：${deliverableAbsPaths(nextPlan).join('、')}${qualityBillNote(criticReport)}｜摘要：${criticReport.summary}`, {
                operator: 'plugin',
                reason: `终审通过（${auditLabel}）`,
                before: nextPlan.state,
                after: 'done',
            });
        }
        // 终审发现缺口时，直接对仍在线的交付子代理发起一次原地热续跑修补；
        // 但纯“终审返回无法解析”（审计通道故障）不改写成品，交给只重审分叉处理。
        if (heldDeliverable &&
            heldDeliverable.unitId === deliverableUnit.spec.id &&
            !criticReport.auditUnparsable) {
            try {
                const patchList = criticReport.gaps.map((g, idx) => `${idx + 1}. ${g.issue} → ${g.patchInstruction}`);
                const repairPrompt = buildHotRepairPrompt(patchList, criticReport.reviewerAdvice);
                const updatedReport = await childRunner.continueUnit({
                    ctx,
                    parent,
                    binding: heldDeliverable.binding,
                    patchPrompt: repairPrompt,
                    ...(signal ? { signal } : {}),
                });
                const verifyAfter = evaluateUnitChecks(nextPlan, deliverableUnit, updatedReport);
                nextPlan = updateUnit(nextPlan, deliverableUnit.spec.id, {
                    report: sanitizeUnitReport(updatedReport),
                    verifyResult: verifyAfter,
                    repairRounds: deliverableUnit.repairRounds + 1,
                });
                nextPlan = {
                    ...nextPlan,
                    factors: updateFactorsFromReport(nextPlan.factors, updatedReport),
                };
                criticReport = await evaluateCurrentDeliverable(nextPlan);
                {
                    const latestAfterCritic = getPlanLatest();
                    nextPlan = {
                        ...nextPlan,
                        usage: latestAfterCritic.usage,
                        ...(latestAfterCritic.foundation ? { foundation: latestAfterCritic.foundation } : {}),
                        criticReport,
                    };
                }
                if (verifyAfter.passed && criticReport.approved) {
                    const auditLabel = auditStateLabel(criticReport.auditState);
                    return pushEvent({ ...nextPlan, state: 'done' }, 'completed', `终审发现缺口后已完成原地定向补齐（${auditLabel}）｜成品位置：${deliverableAbsPaths(nextPlan).join('、')}${qualityBillNote(criticReport)}｜摘要：${criticReport.summary}`);
                }
            }
            catch {
                // 原地修补失败时走下方透明阻断提示
            }
        }
        const gapText = criticReport.gaps.map((g) => g.issue).join('；') || criticReport.summary;
        const unparsableSuffix = criticReport.auditUnparsable
            ? '（终审返回无法解析：成品保持原样，继续执行只重新终审、不重写成品）'
            : '';
        // 保留交付单元为 done：终审未通过属于“成品审计未过”，重试时应只重跑终审/定向修补成品，
        // 不应把已完成并产出文件的交付单元重置为待执行而重新烧一遍模型费用。
        return pushEvent({ ...nextPlan, state: 'blocked' }, 'blocked', `终审发现成品尚有缺口：${gapText}${unparsableSuffix}｜成品保持原样，位置：${deliverableAbsPaths(nextPlan).join('、')}`, { operator: 'plugin', reason: '终审未通过（交付单元保留 done，可只重试终审）', before: nextPlan.state, after: 'blocked' });
    }
}
/**
 * ④ 成品直达：把交付产物的绝对路径解析出来，随终态事件文案直接送到用户家门口。
 * 比喻：快递送到家门口并附便签——用户不用自己去仓库翻单号。
 */
function deliverableAbsPaths(plan) {
    return [
        ...new Set(plan.units
            .filter((u) => u.spec.deliverable)
            .flatMap((u) => u.spec.outputs)
            .map((rel) => (isAbsolute(rel) ? resolve(rel) : resolve(plan.cwd, rel)))),
    ];
}
/**
 * ⑧ 质量账单透出：completed 事件文案附上体检报告；比率取整百分比，人看得懂不用换算。
 * 比喻：体检报告不只塞进档案袋，出诊室时医生口头告诉你“通过率多少、锚定率多少”。
 */
function qualityBillNote(report) {
    const bill = report.qualityBill;
    if (!bill)
        return '';
    const parts = [];
    if (bill.assertionPassRate !== undefined) {
        parts.push(`断言通过率 ${Math.round(bill.assertionPassRate * 100)}%`);
    }
    if (bill.evidenceAnchorRate !== undefined) {
        parts.push(`证据锚定率 ${Math.round(bill.evidenceAnchorRate * 100)}%`);
    }
    if (bill.reviewerDisagreements !== undefined && bill.reviewerDisagreements > 0) {
        parts.push(`评审团分歧 ${bill.reviewerDisagreements} 条`);
    }
    if (bill.recomputeAgreementRate !== undefined) {
        parts.push(`复算一致率 ${Math.round(bill.recomputeAgreementRate * 100)}%`);
    }
    return parts.length > 0 ? `｜质量账单：${parts.join('、')}` : '';
}
function evaluateUnitChecks(plan, unit, report) {
    const disclosedSet = new Set(plan.factors.filter((f) => f.status === 'gap_disclosed').map((f) => f.id));
    for (const f of report.coveredFactorIds) {
        const gapStr = report.gaps.join('；');
        if (gapStr.includes(f))
            disclosedSet.add(f);
    }
    const det = runDeterministicChecks(plan.cwd, unit.spec.checks, plan.factors, disclosedSet);
    // 分层检查第 2 层（跨源一致性/证据账本）：只有子步骤确实提交了结构化主张时才参与判定，旧行为不受影响。
    if (plan.foundation?.switches.evidenceLedger === false)
        return det;
    const merged = mergeEvidenceLedger(plan.evidenceLedger, report, String(unit.spec.id));
    const cross = evaluateCrossSourceLayer(merged, String(unit.spec.id));
    if (cross.checkedClaims === 0)
        return det;
    const gaps = [...det.gaps, ...cross.gaps];
    return {
        passed: gaps.length === 0,
        passedCount: det.passedCount + (cross.passed ? 1 : 0),
        totalCount: det.totalCount + 1,
        gaps,
        checkedAt: Date.now(),
    };
}
