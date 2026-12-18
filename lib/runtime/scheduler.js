import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { classifyErrorCode, isTransientErrorCode, toPlainChineseError, } from '../core/errors.js';
import { checkBudgetGate, recordPlanUsage } from '../economy/ledger.js';
import { reconcileSmartBudget } from '../economy/smart-budget.js';
import { recordObservedUsage } from '../economy/pricing.js';
import { formatEffortChineseLabel, normalizeReasoningEffort, repairEscalationSteps, resolveEffectiveEffort, } from '../economy/effort.js';
import { callLlmText, queryModelReasoningCapabilities } from './llm-adapter.js';
import { ConcurrencyPacer } from '../economy/pacer.js';
import { findBackupFreeModel, isFreeTierModel, resolveUnitModel } from '../economy/routing.js';
import { appendBlackboard } from '../verify/blackboard.js';
import { appendPlanEvent } from '../core/events.js';
import { mirrorPlanArtifacts, recordModelSwitch, recordSubtaskEffort, } from './foundation.js';
import { runDeterministicChecks } from '../verify/checks.js';
import { applyQualityCard, evaluateQualityCard } from '../verify/quality.js';
import { auditFileFingerprints, auditFingerprintsUnchanged, auditStateLabel, buildAssertionAuditPrompt, extractAssertions, isBlockingCriticGap, mergeCriticGaps, parseAssertionAudit, reconcileDualSamples, toCriticReport, } from '../verify/assertions.js';
import { evaluateCrossSourceLayer, mergeEvidenceLedger, summarizeEvidenceForPrompt } from '../verify/evidence.js';
import { buildHotRepairPrompt, buildUnitExecutionPrompt, buildWarmResumePrompt, } from '../verify/prompt-trim.js';
import { buildDeliverableCriticPrompt, parseCriticResponse, runBaselineCriticCheck } from '../cognitive/critic.js';
import { resolveOptionalService } from './host-types.js';
import { PlanRevisionConflictError } from './store.js';
import { sanitizeUnitReport, } from './child-runner.js';
const MAX_REPAIR_ROUNDS = 2;
const MAX_WARM_TRANSIENT_RESUMES = 3;
const MAX_FREE_BACKUP_SWITCHES = 2;
/** 终审批次单次模型回复的硬上限：超过就停下本批，绝不能无声卡死。90 秒是保守上限，可按环境调整。 */
const AUDIT_ATTEMPT_TIMEOUT_MS = 90_000;
const AUDIT_RETRIES = 1;
/** 工作额度事件里用“哪把尺子到线”的短说法，避免请求/轮数到线时仍写成 token。 */
function budgetShortReason(gate) {
    if (gate.worstRuler === 'requests')
        return '已达到请求次数工作上限';
    if (gate.worstRuler === 'rounds')
        return '已达到回合/返工轮数上限';
    return '已达到 token 工作额度上限';
}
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
function qualityFilesOf(plan) {
    const unit = plan.units.find((u) => u.spec.deliverable);
    if (!unit)
        return [];
    const files = [];
    for (const filePath of unit.spec.outputs) {
        const abs = isAbsolute(filePath) ? filePath : resolve(plan.cwd, filePath);
        if (!existsSync(abs))
            continue;
        try {
            files.push({ path: filePath, content: readFileSync(abs, 'utf8') });
        }
        catch {
            // 读不到就不做可读性/数据闭合判断，后面结构层会给出真实原因。
        }
    }
    return files;
}
/** 新运行时保留修订通道；旧/替身 runner 没有 retainBinding 时保持旧的释放行为。 */
async function releaseOrRetainBinding(runner, childId, receipt) {
    const maybe = runner;
    if (typeof maybe.retainBinding === 'function') {
        maybe.retainBinding(childId, receipt);
        return;
    }
    await runner.disposeBinding(childId, receipt);
}
/** 终审之后的确定性质量校准：数据使用矛盾会阻塞，重复和可读性只做建议。 */
function withQualityCalibration(plan, report) {
    if (report.pausedByBudget || report.auditUnparsable || report.auditReused)
        return report;
    const files = qualityFilesOf(plan);
    if (files.length === 0)
        return report;
    const card = evaluateQualityCard({
        plan,
        files,
        independentReview: report.reviewKind === 'independent_model'
            ? 'independent_model'
            : report.reviewKind === 'same_model_recheck'
                ? 'same_model'
                : 'not_enabled',
    });
    return applyQualityCard(report, card);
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
    const { ctx, parent, store, childRunner, getSettings, getPlanLatest, setPlanLatest, primaryModel, hostToolNames, signal, hooks, pacerOptions, liveBudgetPollMs, } = params;
    const notifyWait = (wait) => {
        try {
            hooks?.onWait?.(wait);
        }
        catch {
            // 一个画界面的订阅方坏了，不能影响正在执行的任务。
        }
    };
    const settings = getSettings();
    const freeTierMode = pacerOptions?.freeTierMode ?? isFreeTierModel(primaryModel.model);
    const pacer = new ConcurrencyPacer(settings.maxConcurrency, true, {
        ...pacerOptions,
        freeTierMode,
    });
    const webReadinessCache = new Map();
    /**
     * 问 DSH 官方联网服务：这个模型线路现在能不能用网页工具。
     * 返回 true=至少搜索或抓取之一可用；false=两者都明确不可用；undefined=宿主没有该服务或查询失败（不猜测）。
     */
    const webRouteReady = async (provider) => {
        const cached = webReadinessCache.get(provider);
        if (cached && Date.now() - cached.at < 30_000)
            return cached.value;
        const web = resolveOptionalService(ctx, 'web');
        let value;
        if (web && (typeof web.searchReady === 'function' || typeof web.fetchReady === 'function')) {
            const checks = [];
            try {
                if (typeof web.searchReady === 'function')
                    checks.push(Promise.resolve(web.searchReady(provider)));
            }
            catch {
                // 查询抛错按未知处理
            }
            try {
                if (typeof web.fetchReady === 'function')
                    checks.push(Promise.resolve(web.fetchReady(provider)));
            }
            catch {
                // 查询抛错按未知处理
            }
            if (checks.length > 0) {
                const results = await Promise.all(checks.map((p) => p.catch(() => false)));
                value = results.some(Boolean);
            }
        }
        webReadinessCache.set(provider, { value, at: Date.now() });
        return value;
    };
    let plan = {
        ...params.initialPlan,
        state: 'running',
        ...(params.initialPlan.executionStartedAt === undefined ? { executionStartedAt: Date.now() } : {}),
        updatedAt: Date.now(),
    };
    plan = pushEvent(plan, 'started', '开始按高内聚步骤并行推进');
    commit(plan);
    /**
     * 每次提交都用磁盘最新修订号做 CAS，避免模型调用期间的人工暂停/加额度被旧快照覆盖。
     * 真正的外部终止（暂停/取消/归档/已确认交付）优先保留；调用用量按字段取最大，绝不丢。
     */
    /**
     * 智能额度只能通过这次 CAS 原子更新：从磁盘最新版重新计算，保留并发的手动上限/暂停/取消，
     * 绝不拿旧快照把用户刚改的额度覆盖掉。其他状态仍由 commit 合并。
     */
    function persistSmartRelease(trigger, options = {}) {
        let changed = false;
        try {
            store.updatePlan(plan.id, (latest) => {
                if (latest.state !== 'running' || latest.archived)
                    return null;
                const released = reconcileSmartBudget(latest, trigger, options);
                if (!released.changed)
                    return null;
                changed = true;
                return pushEvent(released.plan, 'budget_released', released.reason ?? '按验收进展自动放行下一批工作额度', {
                    operator: 'system',
                    reason: trigger === 'audit' ? '最终核对开始前放行验收专款' : '智能额度自动放行',
                    before: `可用额度 ${latest.budget.limitTokens.toLocaleString('en-US')}；自动顶线 ${(latest.budget.smartBudget?.autoCeilingTokens ?? 0).toLocaleString('en-US')}`,
                    after: `可用额度 ${released.plan.budget.limitTokens.toLocaleString('en-US')}；自动顶线 ${(released.plan.budget.smartBudget?.autoCeilingTokens ?? 0).toLocaleString('en-US')}`,
                });
            });
        }
        catch {
            // 写入失败时不假装额度已放行；后续正常闸门仍会拦住并保留下一步。
            return false;
        }
        if (changed) {
            const latest = getPlanLatest();
            plan = latest;
            setPlanLatest(latest);
        }
        return changed;
    }
    /** 续跑/返修前在既有智能顶线内补齐可用额度；不调高顶线，不越过用户上限，也不碰验收专款。 */
    function ensureSmartWorkAllowance() {
        const latest = getPlanLatest();
        if (latest.state !== 'running' || !latest.budget.smartBudget)
            return;
        persistSmartRelease('mid-unit');
    }
    function commit(next) {
        let lastConflict;
        for (let attempt = 0; attempt < 3; attempt += 1) {
            const base = store.loadPlan(next.id);
            if (base && (base.archived || base.state === 'paused_user' || base.state === 'paused_budget' || base.state === 'cancelled' || base.deliveryDecision)) {
                plan = base;
                setPlanLatest(base);
                return;
            }
            const mergedUsage = base
                ? {
                    requests: Math.max(base.usage.requests, next.usage.requests),
                    inputTokens: Math.max(base.usage.inputTokens, next.usage.inputTokens),
                    outputTokens: Math.max(base.usage.outputTokens, next.usage.outputTokens),
                    cacheReadTokens: Math.max(base.usage.cacheReadTokens, next.usage.cacheReadTokens),
                    cacheWriteTokens: Math.max(base.usage.cacheWriteTokens, next.usage.cacheWriteTokens),
                    billedTokens: Math.max(base.usage.billedTokens, next.usage.billedTokens),
                }
                : next.usage;
            const candidate = base
                ? {
                    ...next,
                    usage: mergedUsage,
                    budget: {
                        ...base.budget,
                        pausedByLimit: next.budget.pausedByLimit || base.budget.pausedByLimit,
                        ...(next.budget.pausedReason || base.budget.pausedReason
                            ? { pausedReason: next.budget.pausedReason ?? base.budget.pausedReason }
                            : {}),
                    },
                    ...(base.deliveryDecision ? { deliveryDecision: base.deliveryDecision } : {}),
                }
                : next;
            try {
                const saved = store.savePlan(candidate, { expectedRevision: base?.revision ?? 0 });
                plan = saved;
                setPlanLatest(saved);
                hooks?.onUpdate?.(saved);
                return;
            }
            catch (error) {
                if (!(error instanceof PlanRevisionConflictError))
                    throw error;
                lastConflict = error;
                // 极少数多进程/外部写盘冲突：重新读取最新版本再合并，绝不硬覆盖。
            }
        }
        // 三次 CAS 仍失败绝不能悄悄丢掉进度：抛出让上层停在这一步并保留现场。
        throw lastConflict ?? new PlanRevisionConflictError(next.id, 0, 0);
    }
    /** 里程碑模式：当前段用完时自动解锁下一段；总上限（totalLimitTokens）仍是硬上限。
     * 只有设置中明确开启 autoMilestone 的计划才有这些字段；默认不改变旧的暂停点。 */
    function maybeAdvanceMilestone() {
        const latest = getPlanLatest();
        if (latest.state !== 'running' || latest.budget.autoMilestone !== true)
            return;
        if (typeof latest.budget.totalLimitTokens !== 'number' || typeof latest.budget.milestoneTokens !== 'number')
            return;
        if (latest.usage.billedTokens < latest.budget.limitTokens)
            return;
        // 不能用整份 commit：它为了保护用户并发修改，会用最新磁盘预算覆盖本次 next.budget。
        // 这里用 CAS 只加“当前段”这一个字段，保留用户刚加的总额/请求/回合上限。
        const updated = store.updatePlan(latest.id, (current) => {
            if (current.archived || current.state !== 'running' || current.budget.autoMilestone !== true)
                return null;
            const total = current.budget.totalLimitTokens;
            const segment = current.budget.milestoneTokens;
            if (typeof total !== 'number' || typeof segment !== 'number' || segment <= 0)
                return null;
            const currentLimit = current.budget.limitTokens;
            if (currentLimit >= total || current.usage.billedTokens < currentLimit)
                return null;
            let next = currentLimit;
            while (next < total && current.usage.billedTokens >= next)
                next = Math.min(total, next + segment);
            if (next <= currentLimit)
                return null;
            return pushEvent({ ...current, budget: { ...current.budget, limitTokens: next } }, 'resumed', `里程碑自动解锁下一段工作额度：${currentLimit.toLocaleString('en-US')} → ${next.toLocaleString('en-US')}（总上限 ${total.toLocaleString('en-US')}）`, { operator: 'system', reason: '里程碑自动领油' });
        });
        if (updated) {
            plan = updated;
            setPlanLatest(updated);
            hooks?.onUpdate?.(updated);
        }
    }
    const inFlight = new Map();
    const activeWaitStarts = new Map();
    const publishSubagentWait = () => {
        if (activeWaitStarts.size === 0) {
            notifyWait(null);
            return;
        }
        const waits = [...activeWaitStarts.values()];
        const names = waits.slice(0, 2).map((w) => `「${w.title}」`).join('、');
        const more = waits.length > 2 ? ` 等 ${waits.length} 个步骤` : '';
        notifyWait({
            kind: 'subagent',
            label: waits.length === 1 ? '等待子任务返回' : '等待多个子任务返回',
            detail: `${names}${more}${waits.length > 1 ? ' 正在并行执行' : ' 仍在执行'}`,
            startedAt: Math.min(...waits.map((w) => w.startedAt)),
            updatedAt: Date.now(),
            current: waits.length,
        });
    };
    let heldDeliverable;
    while (true) {
        const latest = getPlanLatest();
        plan = { ...latest, usage: latest.usage, budget: latest.budget, state: latest.state };
        // DSH 最高权威变化时，先保存进度再停；这里只发生在步骤边界，不会把写到一半的文件撕开。
        const externalHold = plan.state === 'running' ? hooks?.getExternalHold?.() : undefined;
        if (externalHold && !signal?.aborted) {
            const paused = pushEvent({ ...plan, state: 'paused_user', updatedAt: Date.now() }, 'paused', `DSH 接管了当前任务：${externalHold} 已完成步骤和已花额度全部保留，等你确认后再继续。`, { operator: 'plugin', reason: 'DSH 模式或目标发生变化', before: plan.state, after: 'paused_user' });
            commit(paused);
            break;
        }
        if (signal?.aborted ||
            plan.state === 'cancelled' ||
            plan.state === 'paused_user' ||
            plan.state === 'paused_budget' ||
            plan.state === 'blocked') {
            break;
        }
        maybeAdvanceMilestone();
        plan = getPlanLatest();
        // 完工优先铁律：只要所有步骤都已完成，绝不再用预算门槛拦截进终审收官！
        const allUnitsDone = plan.units.length > 0 && plan.units.every((u) => u.state === 'done' || u.state === 'skipped');
        if (allUnitsDone) {
            break;
        }
        const ready = readyUnitsOf(plan);
        const availableSlots = Math.max(0, pacer.getLimit() - inFlight.size);
        if (ready.length > 0) {
            // 智能额度只在安全点、按下一批真正要派发的步骤放行；没有空位时不提前放款。
            if (availableSlots > 0) {
                persistSmartRelease('dispatch', {
                    nextUnitIds: ready.slice(0, availableSlots).map((unit) => unit.spec.id),
                    allowCeilingGrowth: true,
                });
                plan = getPlanLatest();
            }
            const budgetCheck = checkBudgetGate(plan);
            // 2026-12-16 重写：美元估算不再参与任何闸门。唯一自动暂停来自真实 token/工作体力。
            if (!budgetCheck.ok) {
                const pauseNotice = budgetCheck.plainNotice ?? '已达到工作额度上限，先暂停等你确认';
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
                    reason: budgetShortReason(budgetCheck),
                    before: plan.state,
                    after: 'paused_budget',
                }));
                break;
            }
            for (const unit of ready.slice(0, availableSlots)) {
                const unitId = unit.spec.id;
                activeWaitStarts.set(unitId, { title: unit.spec.title, startedAt: Date.now() });
                const promise = runSingleUnitLifecycle(unit)
                    .catch((error) => {
                    // 初始等待/模型能力查询等“进入 try 之前”的异常也必须收口：
                    // 记成受阻步骤，绝不让单个 promise 打穿整个调度循环或留下无人收尾的在途任务。
                    if (signal?.aborted || getPlanLatest().state !== 'running')
                        return;
                    const current = getPlanLatest().units.find((u) => u.spec.id === unitId);
                    if (!current || current.state === 'done' || current.state === 'blocked')
                        return;
                    try {
                        commit(updateUnit(getPlanLatest(), unitId, {
                            state: 'blocked',
                            failureMessage: toPlainChineseError(error),
                            finishedAt: Date.now(),
                        }));
                    }
                    catch (commitError) {
                        // 如果连受阻状态都写不进去（磁盘/并发故障），可以在后续轮询里看到仍为 running 的步骤；
                        // 但这里至少不要把原始异常吞掉——记录并在下一次 ES 周期再尝试。
                        setTimeout(() => {
                            try {
                                if (getPlanLatest().state === 'running') {
                                    commit(updateUnit(getPlanLatest(), unitId, {
                                        state: 'blocked',
                                        failureMessage: toPlainChineseError(error),
                                        finishedAt: Date.now(),
                                    }));
                                }
                            }
                            catch {
                                // 保留现场，由用户通过界面恢复；不覆盖更晚写入。
                            }
                        }, 500);
                        void commitError;
                    }
                })
                    .finally(() => {
                    inFlight.delete(unitId);
                    activeWaitStarts.delete(unitId);
                    publishSubagentWait();
                });
                inFlight.set(unitId, promise);
            }
            publishSubagentWait();
        }
        if (inFlight.size === 0) {
            break;
        }
        await Promise.race(inFlight.values());
        publishSubagentWait();
    }
    if (inFlight.size > 0) {
        await Promise.allSettled(inFlight.values());
    }
    plan = getPlanLatest();
    if (signal?.aborted && plan.state === 'running') {
        // 只有当插件自己的取消动作没有先把状态改成 cancelled 时，才把外部打断记成“可继续的暂停”。
        const stopped = pushEvent({ ...plan, state: 'paused_user', updatedAt: Date.now() }, 'paused', '本轮被 DSH 取消（例如目标暂停、用户停止或宿主中止）。已完成的内容和额度都在，等明确确认后再继续。', { operator: 'plugin', reason: 'DSH 取消当前轮次', before: plan.state, after: 'paused_user' });
        commit(stopped);
        plan = getPlanLatest();
        if (heldDeliverable)
            await releaseOrRetainBinding(childRunner, heldDeliverable.binding.childId, heldDeliverable.receipt);
        return plan;
    }
    if (plan.state !== 'running') {
        if (heldDeliverable)
            await releaseOrRetainBinding(childRunner, heldDeliverable.binding.childId, heldDeliverable.receipt);
        return plan;
    }
    const anyBlocked = plan.units.some((u) => u.state === 'blocked');
    const allFinished = plan.units.every((u) => u.state === 'done' || u.state === 'skipped');
    if (anyBlocked || !allFinished) {
        if (heldDeliverable)
            await releaseOrRetainBinding(childRunner, heldDeliverable.binding.childId, heldDeliverable.receipt);
        const blockedUnit = plan.units.find((u) => u.state === 'blocked');
        const reason = blockedUnit?.failureMessage ?? '有步骤未能通过验收，已完成部分已保留';
        const lastEvent = plan.events[plan.events.length - 1];
        const next = lastEvent?.kind === 'blocked' && lastEvent.text === reason
            ? { ...plan, state: 'blocked' }
            : pushEvent({ ...plan, state: 'blocked' }, 'blocked', reason, {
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
            await releaseOrRetainBinding(childRunner, heldDeliverable.binding.childId, heldDeliverable.receipt);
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
        const smartRoutingAuthorized = latestBefore.foundation?.switches.smartRoutingAuthorized !== false;
        let currentModel = await resolveUnitModel(unitSnapshot.spec.role, primaryModel, getSettings().sidekick, ctx.llm, smartRoutingAuthorized);
        // 联网能力线路守卫：自动路由/备用模型可能落在不能联网的线路；
        // 主模型能联网时自动换回主模型；都不能时就如实告诉子代理，别让它白跑一轮才发现没工具。
        let webUnavailable = false;
        if (unitSnapshot.spec.capabilities.includes('web')) {
            const selectedReady = await webRouteReady(currentModel.provider);
            if (selectedReady === false) {
                const primaryReady = await webRouteReady(primaryModel.provider);
                if (primaryReady === true &&
                    smartRoutingAuthorized &&
                    currentModel.provider !== primaryModel.provider) {
                    const previousModel = currentModel;
                    currentModel = { provider: primaryModel.provider, model: primaryModel.model, isSidekick: false };
                    const switchedFoundation = recordModelSwitch(getPlanLatest().foundation, {
                        at: Date.now(),
                        fromProvider: previousModel.provider,
                        fromModel: previousModel.model,
                        toProvider: currentModel.provider,
                        toModel: currentModel.model,
                        authorized: true,
                        authorizationSource: 'smartRoutingAuthorized+webCapabilityGuard',
                        reason: '本步需要联网能力，自动选用的线路不能使用网页工具，已换回能联网的主模型',
                    });
                    let guardedPlan = updateUnit(getPlanLatest(), unitId, { modelUsed: currentModel });
                    if (switchedFoundation)
                        guardedPlan = { ...guardedPlan, foundation: switchedFoundation };
                    commit(pushEvent(guardedPlan, 'capability_guard', `本步需要联网：当前自动线路不能使用网页工具，已换回能联网的主模型「${primaryModel.model}」，不改变用户选择的模型上限。`, { reason: '联网线路就绪守卫' }));
                }
                else {
                    webUnavailable = true;
                }
            }
        }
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
        const parentToolNamesSet = new Set((hostToolNames ?? []).filter((name) => typeof name === 'string' && name.length > 0 && name !== 'run_code'));
        // 根代理被插件禁止调用交卷工具，但它仍会继承给子代理；父代理可见清单可能看不到它，
        // 这里显式补上，避免白名单把子代理自己的交卷入口也关掉。
        parentToolNamesSet.add('dsh_workplan_report');
        try {
            const parentCtx = parent.ctx;
            if (parentCtx && typeof parentCtx.tools?.getAll === 'function') {
                for (const tool of parentCtx.tools.getAll(parent)) {
                    if (typeof tool?.name === 'string' && tool.name.length > 0 && tool.name !== 'run_code') {
                        parentToolNamesSet.add(tool.name);
                    }
                }
            }
        }
        catch {
            // 父代理工具目录不可读时，保留服务入口提供的工具名，不影响主流程
        }
        const binding = childRunner.reserveBinding({
            planId: latestBefore.id,
            unitSpec: unitSnapshot.spec,
            model: currentModel,
            cwd: latestBefore.cwd,
            planFactors: latestBefore.factors,
            parentAgentId: parent.id,
            hostToolNames: [...parentToolNamesSet],
            ...(initialEffort.wireEffort !== undefined ? { wireEffort: initialEffort.wireEffort } : {}),
        });
        /** 在异步调用返回后确认自己仍是这个步骤的当前尝试：上游修订可能已把它退回 pending 并重派。 */
        const attemptStillCurrent = () => {
            const current = getPlanLatest().units.find((unit) => unit.spec.id === unitId);
            return Boolean(current &&
                current.childId === binding.childId &&
                (current.state === 'running' || current.state === 'repairing'));
        };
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
            // 每多一次热恢复回合都记进工作账本，防止“失败一场就悄悄多试一场”绕过回合上限。
            const latestForAttempt = getPlanLatest();
            const latestUnit = latestForAttempt.units.find((u) => u.spec.id === unitId);
            if (latestUnit) {
                commit(updateUnit(latestForAttempt, unitId, { attempts: (latestUnit.attempts ?? 0) + 1 }));
            }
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
            const prompt = buildUnitExecutionPrompt(getPlanLatest(), unitSnapshot.spec, { webUnavailable });
            let currentOutcome;
            let report;
            // 运行中工作体力监控：优先由用量事件驱动；低频轮询只做兜底。
            // 旧美元记录只读保留，任何情况下都不再参与暂停判断。
            const pauseIfBudgetHit = () => {
                try {
                    syncIncrementalUsage();
                    let latestLive = getPlanLatest();
                    if (latestLive.state !== 'running')
                        return;
                    persistSmartRelease('mid-unit', { nextUnitIds: [unitId] });
                    latestLive = getPlanLatest();
                    const gate = checkBudgetGate(latestLive);
                    if (gate.ok)
                        return;
                    const pauseNotice = gate.plainNotice ?? '子步骤运行中达到工作额度上限，已暂停等你决定';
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
                        reason: gate.worstRuler === 'requests'
                            ? '子步骤运行中达到请求次数工作上限'
                            : gate.worstRuler === 'rounds'
                                ? '子步骤运行中达到回合/返工轮数上限'
                                : '子步骤运行中达到 token 工作额度上限',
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
                    // 实时预算检查异常不影响主流程
                }
            };
            // 用量事件只负责及时入账；真正停止仍放在安全点（派发前/续跑前/返修前/终审前或低频兜底），
            // 不因为一条用量消息就硬杀正在收尾的子步骤（完工优先铁律）。
            binding.onUsage = () => {
                try {
                    syncIncrementalUsage();
                }
                catch {
                    // 入账异常不影响子步骤继续收尾，低频兜底仍会再检查。
                }
            };
            const liveBudgetPollMsResolved = liveBudgetPollMs ?? 60_000;
            let liveBudgetTimer;
            if (liveBudgetPollMsResolved > 0) {
                liveBudgetTimer = setInterval(pauseIfBudgetHit, liveBudgetPollMsResolved);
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
            if (!attemptStillCurrent())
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
                ensureSmartWorkAllowance();
                const resumeBudget = checkBudgetGate(getPlanLatest());
                if (!resumeBudget.ok) {
                    const beforePause = getPlanLatest();
                    const pauseNotice = resumeBudget.plainNotice ?? '已达到工作额度上限，已暂停等你决定';
                    commit(pushEvent({
                        ...beforePause,
                        state: 'paused_budget',
                        budget: {
                            ...beforePause.budget,
                            pausedByLimit: true,
                            pausedReason: pauseNotice,
                        },
                    }, 'budget_paused', pauseNotice, { operator: 'system', reason: `${budgetShortReason(resumeBudget)}（续跑前）` }));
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
                ensureSmartWorkAllowance();
                const repairBudget = checkBudgetGate(getPlanLatest());
                if (!repairBudget.ok) {
                    const beforePause = getPlanLatest();
                    const pauseNotice = repairBudget.plainNotice ?? '已达到工作额度上限，已暂停等你决定';
                    commit(pushEvent({
                        ...beforePause,
                        state: 'paused_budget',
                        budget: {
                            ...beforePause.budget,
                            pausedByLimit: true,
                            pausedReason: pauseNotice,
                        },
                    }, 'budget_paused', pauseNotice, { operator: 'system', reason: `${budgetShortReason(repairBudget)}（返修前）` }));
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
                if (!attemptStillCurrent())
                    return;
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
                    ensureSmartWorkAllowance();
                    const resumeRepairBudget = checkBudgetGate(getPlanLatest());
                    if (!resumeRepairBudget.ok) {
                        const beforePause = getPlanLatest();
                        const pauseNotice = resumeRepairBudget.plainNotice ?? '已达到工作额度上限，已暂停等你决定';
                        commit(pushEvent({
                            ...beforePause,
                            state: 'paused_budget',
                            budget: {
                                ...beforePause.budget,
                                pausedByLimit: true,
                                pausedReason: pauseNotice,
                            },
                        }, 'budget_paused', pauseNotice, { operator: 'system', reason: `${budgetShortReason(resumeRepairBudget)}（返修续跑前）` }));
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
                    ? `${baseMessage}（自动修补累计 ${repairRounds} 轮仍未通过，空转熔断启动：已停下等你决定）\n${buildRepairAdvisorMemo(verify.gaps, repairRounds, Math.max(repairRounds, MAX_REPAIR_ROUNDS))}`
                    : baseMessage;
                commit(pushEvent(updateUnit(getPlanLatest(), unitId, {
                    state: 'blocked',
                    report,
                    reportVersion: (getPlanLatest().units.find((u) => u.spec.id === unitId)?.reportVersion ?? 0) + 1,
                    verifyResult: verify,
                    repairRounds,
                    failureMessage,
                    finishedAt: Date.now(),
                }), 'blocked', failureMessage));
                pacer.onUnitFailure(new Error('validation failed'));
                return;
            }
            if (!attemptStillCurrent())
                return;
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
                reportVersion: (planBeforeDone.units.find((u) => u.spec.id === unitId)?.reportVersion ?? 0) + 1,
                verifyResult: verify,
                repairRounds,
                failureMessage: '',
                repairInstruction: '',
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
            if (!attemptStillCurrent())
                return;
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
                await releaseOrRetainBinding(childRunner, binding.childId, receipt);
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
                    kind: 'structure',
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
                    reviewKind: 'single',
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
                    const fullContent = readFileSync(abs, 'utf8');
                    let content = fullContent;
                    let truncated = false;
                    if (content.length > MAX_AUDIT_CHARS) {
                        content = content.slice(0, MAX_AUDIT_CHARS);
                        truncated = true;
                    }
                    files.push({ path: filePath, content, ...(truncated ? { truncated: true } : {}) });
                    previews[filePath] = fullContent.slice(0, 12_000);
                    // 封条和缺口原文核对必须针对完整文件；只对发给模型的预览做长度限制。
                    // 否则只改文件尾部时旧裁定会被错误复用。
                    fullPreviews[filePath] = fullContent;
                }
                catch {
                    // 读不到就跳过，后续按结构核对/缺口处理
                }
            }
            // 把计划要素和步骤报告里已经如实登记的缺口整理成可核对的编号清单。
            // 终审若只是重复这些已披露缺口，必须引用编号和成品原文，程序核验后才允许不阻断交付。
            const knownDisclosedGaps = [];
            const disclosedKeys = new Set();
            const addDisclosed = (rawText) => {
                const text = (rawText ?? '').trim();
                if (!text || knownDisclosedGaps.length >= 40)
                    return;
                const key = text.replace(/\s+/g, '').slice(0, 240);
                if (disclosedKeys.has(key))
                    return;
                disclosedKeys.add(key);
                knownDisclosedGaps.push({ id: `D${knownDisclosedGaps.length + 1}`, text: text.slice(0, 240) });
            };
            for (const factor of targetPlan.factors) {
                if (factor.status === 'gap_disclosed')
                    addDisclosed(factor.gapReason ?? factor.title);
            }
            for (const gap of deliverableUnit.report?.gaps ?? [])
                addDisclosed(gap);
            const knownDisclosedGapIds = knownDisclosedGaps.map((g) => g.id);
            const deliverableTextForQuoteCheck = Object.values(fullPreviews).join('\n');
            // ⑦1 增量终审：先给成品盖“封条”（按截断前的完整内容算指纹），再比对旧封条。
            // 比喻：封条没动就不拆箱重验——上次已做过语义终审且成品未变时，直接复用上次裁定，0 次模型调用。
            const fingerprints = auditFileFingerprints(Object.entries(fullPreviews).map(([path, content]) => ({ path, content })));
            const prevReport = targetPlan.criticReport;
            if (prevReport &&
                prevReport.auditState === 'semantic_audited' &&
                prevReport.auditIncomplete !== true &&
                !prevReport.auditUnparsable &&
                !prevReport.pausedByBudget &&
                (prevReport.auditedAssertionIds?.length ?? 0) > 0 &&
                auditFingerprintsUnchanged(prevReport.auditFingerprints, fingerprints)) {
                const reusePrefix = '增量终审：成品封条未动，直接复用上次裁定——';
                const priorSummary = prevReport.summary.replace(/^(?:增量终审：成品封条未动，直接复用上次裁定——)+/, '');
                return {
                    approved: prevReport.approved,
                    summary: `${reusePrefix}${priorSummary}`,
                    deliverableUnitId: deliverableUnit.spec.id,
                    gaps: prevReport.gaps,
                    checkedAt: Date.now(),
                    auditState: 'semantic_audited',
                    ...(prevReport.assertionCount !== undefined ? { assertionCount: prevReport.assertionCount } : {}),
                    ...(prevReport.auditedAssertionIds !== undefined
                        ? { auditedAssertionIds: prevReport.auditedAssertionIds }
                        : {}),
                    ...(prevReport.auditIncomplete !== undefined ? { auditIncomplete: prevReport.auditIncomplete } : {}),
                    ...(prevReport.auditCoverage ? { auditCoverage: prevReport.auditCoverage } : {}),
                    ...(prevReport.reviewKind ? { reviewKind: prevReport.reviewKind } : {}),
                    ...(prevReport.independentReviewer ? { independentReviewer: prevReport.independentReviewer } : {}),
                    ...(prevReport.qualityBill ? { qualityBill: prevReport.qualityBill } : {}),
                    ...(prevReport.qualityCard ? { qualityCard: prevReport.qualityCard } : {}),
                    ...(prevReport.reviewerAdvice ? { reviewerAdvice: prevReport.reviewerAdvice } : {}),
                    auditFingerprints: fingerprints,
                    auditReused: true,
                };
            }
            // 唯一自动预算闸门是真实工作量账本（token/请求/回合）；旧美元记录只读保留，不再参与暂停判断。
            const criticBudget = checkBudgetGate(targetPlan);
            if (!criticBudget.ok) {
                const reason = `${budgetShortReason(criticBudget)}；语义终审未执行，按未验证处理，已暂停等你决定是否加工作额度`;
                return {
                    approved: false,
                    summary: reason,
                    deliverableUnitId: deliverableUnit.spec.id,
                    gaps: [
                        {
                            kind: 'budget',
                            issue: '工作额度不足，语义终审未完成，不能判为通过',
                            patchInstruction: '请用户决定增加工作额度、缩小范围或改模型后再继续。',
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
                        let auditChannelFailed = false;
                        const reviewStartedAt = Date.now();
                        const gaps = [];
                        const summaries = [];
                        const failedSummaries = [];
                        const auditedIds = [];
                        const auditBatch = async (batch, depth, batchLabel, auditModel = primaryModel) => {
                            // 每一批前只检查真实工作账本（token/请求/回合）；旧美元记录不参与。
                            const batchGate = checkBudgetGate(getPlanLatest());
                            if (!batchGate.ok) {
                                auditBudgetBlocked = true;
                                const pauseText = batchGate.plainNotice ?? '已达到工作额度上限，语义终审未完成，不能判为通过';
                                return {
                                    approved: false,
                                    gaps: [
                                        {
                                            kind: 'budget',
                                            issue: '工作额度不足，语义终审未完成，不能判为通过',
                                            patchInstruction: '请用户决定增加工作额度、缩小范围或改模型后再继续。',
                                        },
                                    ],
                                    summary: pauseText,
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
                                // 每一批都是新的模型请求，证据摘要必须一起带上；不能要求模型“记住首批”。
                                evidenceSummary: summarizeEvidenceForPrompt(targetPlan.evidenceLedger),
                                knownDisclosedGaps,
                                ...(batches.length > 1
                                    ? {
                                        batchNote: `【断言分批审计】第 ${batchLabel} 批：本批只列出需要核对的断言编号，请覆盖本批列出的每一个断言编号。`,
                                    }
                                    : {}),
                            });
                            let resp;
                            try {
                                resp = await callLlmText(ctx.llm, {
                                    provider: auditModel.provider,
                                    model: auditModel.model,
                                    prompt,
                                    reasoningEffort: criticEffort,
                                    purpose: 'workplan-deliverable-critic',
                                    maxTokens: 6144,
                                    maxRetries: AUDIT_RETRIES,
                                    attemptTimeoutMs: AUDIT_ATTEMPT_TIMEOUT_MS,
                                    ...(signal ? { signal } : {}),
                                });
                            }
                            catch (error) {
                                if (signal?.aborted)
                                    throw error;
                                auditChannelFailed = true;
                                const raw = error instanceof Error ? error.message : String(error);
                                const timedOut = /timeout|timed out|超时/i.test(raw);
                                return {
                                    approved: false,
                                    gaps: [
                                        {
                                            kind: 'channel',
                                            issue: timedOut
                                                ? '等待模型回复超时，本批语义终审没有完成'
                                                : '终审模型通道失败，本批语义终审没有完成',
                                            patchInstruction: '已完成批次的结果已保留；稍后只重试超时和未覆盖的批次，不要把未审当内容错误，也不要改写成品来掩盖覆盖率不足。',
                                        },
                                    ],
                                    summary: timedOut
                                        ? `第 ${batchLabel} 批等待模型回复超时，已自动停下本批；其余已完成结果保留`
                                        : `第 ${batchLabel} 批终审通道失败，已自动停下本批；其余已完成结果保留`,
                                    auditedIds: [],
                                    stats: { audited: 0, passed: 0, anchored: 0 },
                                };
                            }
                            if (resp.usage) {
                                commit(recordPlanUsage(getPlanLatest(), {
                                    requests: 1,
                                    ...(resp.usage.inputTokens !== undefined ? { inputTokens: resp.usage.inputTokens } : {}),
                                    ...(resp.usage.outputTokens !== undefined ? { outputTokens: resp.usage.outputTokens } : {}),
                                    ...(resp.usage.cacheReadTokens !== undefined ? { cacheReadTokens: resp.usage.cacheReadTokens } : {}),
                                    ...(resp.usage.cacheWriteTokens !== undefined ? { cacheWriteTokens: resp.usage.cacheWriteTokens } : {}),
                                }));
                                recordObservedUsage(auditModel, resp.usage);
                            }
                            const parsed = parseAssertionAudit(resp.text, batch.map((a) => a.id), Date.now(), {
                                knownDisclosedGapIds,
                                deliverableText: deliverableTextForQuoteCheck,
                            });
                            const unparsable = parsed.gaps.some((g) => g.issue === '终审返回无法解析');
                            // 真实重放中出现过单个批次返回非 JSON 的情况：自动拆成两半各重试一次，避免整次终审被一个坏返回卡死。
                            if (unparsable && batch.length > 1 && depth < 1) {
                                const mid = Math.ceil(batch.length / 2);
                                const left = await auditBatch(batch.slice(0, mid), depth + 1, `${batchLabel}a`, auditModel);
                                const right = await auditBatch(batch.slice(mid), depth + 1, `${batchLabel}b`, auditModel);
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
                            if (parsed.channelFailure)
                                auditChannelFailed = true;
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
                        // 只有用户明确启用副手 + 授权智能路由且目录里有可用复核模型时，才是独立模型复核。
                        const verifyRoute = await resolveUnitModel('verify', primaryModel, settings.sidekick, ctx.llm, targetPlan.foundation?.switches.smartRoutingAuthorized !== false);
                        const reviewModel = verifyRoute.isSidekick
                            ? { provider: verifyRoute.provider, model: verifyRoute.model }
                            : primaryModel;
                        // 智能审核（默认）：没有独立复核模型时只做一次完整断言核对，避免同模型自己跟自己“吵架”；
                        // 严格审核（always）：保留旧行为，同模型也再核对一遍。两种方式都保持全量断言覆盖。
                        const smartReview = settings.auditReviewMode !== 'always';
                        const independentReview = verifyRoute.isSidekick;
                        const hasSecondSample = independentReview || !smartReview;
                        const reviewKind = independentReview
                            ? 'independent_model'
                            : hasSecondSample
                                ? 'same_model_recheck'
                                : 'single';
                        const reviewLabel = independentReview
                            ? `独立模型复核（双采样合议，复核模型 ${reviewModel.provider}/${reviewModel.model}）`
                            : '同模型复检（双采样合议，两次采样不是独立复核）';
                        let completedBatchCount = 0;
                        const publishReviewWait = (index, auditedCount, labelPrefix = '正在终审核对', extra) => {
                            const elapsedSec = Math.max(0, Math.round((Date.now() - reviewStartedAt) / 1000));
                            notifyWait({
                                kind: 'review',
                                label: `${labelPrefix}第 ${index}/${batches.length} 批`,
                                detail: `已审 ${auditedCount}/${assertions.length} 条 · 已完成 ${completedBatchCount}/${batches.length} 批 · 已等 ${elapsedSec} 秒${extra ? ` · ${extra}` : ''}`,
                                startedAt: reviewStartedAt,
                                updatedAt: Date.now(),
                                current: index,
                                total: batches.length,
                            });
                        };
                        const completedAudited = new Set();
                        const batchOutcomes = new Array(batches.length);
                        const auditOneBatch = async (bi) => {
                            const batch = batches[bi];
                            const first = await auditBatch(batch, 0, String(bi + 1), primaryModel);
                            if (!first.approved || !hasSecondSample) {
                                return { ...first, disagreements: [] };
                            }
                            publishReviewWait(bi + 1, completedAudited.size, '正在复核', '本批第二次复核');
                            const second = await auditBatch(batch, 0, `${bi + 1}B`, reviewModel);
                            const merged = reconcileDualSamples({ approved: first.approved, gaps: first.gaps }, { approved: second.approved, gaps: second.gaps });
                            return {
                                approved: merged.approved,
                                gaps: merged.gaps,
                                summary: `${first.summary}（${reviewLabel}：${merged.disagreements.length > 0
                                    ? `两次审阅意见不一致——${merged.disagreements.join('；')}，按不放行处理`
                                    : '两次审阅结论一致'}）`,
                                auditedIds: [...new Set([...first.auditedIds, ...second.auditedIds])],
                                stats: {
                                    audited: first.stats.audited + second.stats.audited,
                                    passed: first.stats.passed + second.stats.passed,
                                    anchored: first.stats.anchored + second.stats.anchored,
                                },
                                disagreements: merged.disagreements,
                            };
                        };
                        // 长报告（≥4 批）且余额还充足时，只开两路有界并发；小报告照旧串行，
                        // 既缩短等待，又避免预算很紧时并发把闸门冲穿。
                        const remainingForLanes = Math.max(0, getPlanLatest().budget.limitTokens - getPlanLatest().usage.billedTokens);
                        const lanes = batches.length >= 4 && remainingForLanes >= 50_000 ? Math.min(2, batches.length) : 1;
                        let nextBatchIndex = 0;
                        const worker = async () => {
                            while (true) {
                                if (auditBudgetBlocked || auditChannelFailed || signal?.aborted)
                                    return;
                                const bi = nextBatchIndex;
                                nextBatchIndex += 1;
                                if (bi >= batches.length)
                                    return;
                                publishReviewWait(bi + 1, completedAudited.size);
                                const outcome = await auditOneBatch(bi);
                                batchOutcomes[bi] = outcome;
                                completedBatchCount += 1;
                                for (const id of outcome.auditedIds)
                                    completedAudited.add(id);
                                publishReviewWait(bi + 1, completedAudited.size);
                            }
                        };
                        await Promise.all(Array.from({ length: lanes }, () => worker()));
                        notifyWait(null);
                        for (const outcome of batchOutcomes) {
                            if (!outcome) {
                                approved = false;
                                continue;
                            }
                            billTotals.audited += outcome.stats.audited;
                            billTotals.passed += outcome.stats.passed;
                            billTotals.anchored += outcome.stats.anchored;
                            summaries.push(outcome.summary);
                            gaps.push(...outcome.gaps);
                            auditedIds.push(...outcome.auditedIds);
                            reviewerDisagreements += outcome.disagreements.length;
                            dualAdvice.push(...outcome.disagreements);
                            if (!outcome.approved) {
                                approved = false;
                                failedSummaries.push(outcome.summary);
                            }
                        }
                        const uniqueAudited = [...new Set(auditedIds)];
                        const truncatedFiles = files.filter((file) => file.truncated).map((file) => file.path);
                        let allCovered = assertions.length > 0 && uniqueAudited.length >= assertions.length;
                        if (truncatedFiles.length > 0) {
                            // 被截断的文件只审了开头；即使开头所有断言都通过，也不能说整份成品已核验。
                            allCovered = false;
                            approved = false;
                            gaps.push({
                                kind: 'coverage',
                                issue: `成品超过单次语义终审 ${MAX_AUDIT_CHARS.toLocaleString('en-US')} 字符上限，尾部尚未核对：${truncatedFiles.join('、')}`,
                                patchInstruction: '成品保持原样；请缩小成品或改为可分段核对的文件，确认未核验部分也有结论后才能通过，不能用改写掩盖漏审。',
                            });
                        }
                        if (!allCovered && !gaps.some((g) => g.kind === 'coverage' || g.kind === 'channel')) {
                            gaps.push({
                                kind: 'coverage',
                                issue: assertions.length === 0
                                    ? '成品中没有抽取到可逐条核对的断言，无法确认语义终审已经做完'
                                    : `还有 ${assertions.length - uniqueAudited.length} 条关键断言没有被核对（模型返回里没有逐条结论）`,
                                patchInstruction: assertions.length === 0
                                    ? '请确认成品正文完整可读；不要用改写来掩盖“没有可审内容”，需要重新核对。'
                                    : '成品保持原样；只重新核对这些漏审断言的结论，不得用改写来掩盖覆盖率不足。',
                            });
                        }
                        // 多批会把同一已知情况重复报多次、甚至一批叫已披露另一批叫缺陷。
                        // 先按“已核验披露编号/文本”合并，再做缺口计数与放行判断，避免重复扣数和自相矛盾。
                        const mergedGaps = mergeCriticGaps(gaps);
                        // ②只重审不重写：全部缺口都是“终审返回无法解析”＝审计通道故障，不是成品有病。
                        const auditUnparsableOnly = mergedGaps.length > 0 && mergedGaps.every((g) => g.issue === '终审返回无法解析');
                        // ⑧ 质量账单：把通过率/锚定率算成给人看的比率；没有实测样本就不摆空数字。
                        const qualityBill = billTotals.audited > 0 && allCovered
                            ? {
                                assertionPassRate: billTotals.passed / billTotals.audited,
                                evidenceAnchorRate: billTotals.anchored / billTotals.audited,
                                reviewerDisagreements,
                                reviewMode: reviewKind,
                                reviewer: reviewModel,
                            }
                            : reviewerDisagreements > 0
                                ? { reviewerDisagreements, reviewMode: reviewKind, reviewer: reviewModel }
                                : undefined;
                        // 明确的断言清单漏审由 parseAssertionAudit 记为覆盖缺口；
                        // 旧格式响应（没有 assertions 字段）保留兼容，不因字段缺失硬判内容错误。
                        // 只有“所有批次都通过、没有需要修的内容缺口、每一条必需断言都被审到”才可判通过。
                        // 已如实披露的缺口/纯建议只展示，不再逼着返工；没审完、通道失败、预算不足仍不能放行。
                        const blockingGaps = mergedGaps.filter(isBlockingCriticGap);
                        const finalApproved = approved && blockingGaps.length === 0 && allCovered;
                        const lastSummary = summaries[summaries.length - 1] ?? '终审未返回结果';
                        const coverageText = `${uniqueAudited.length}/${assertions.length}`;
                        const nonBlockingCount = mergedGaps.length - blockingGaps.length;
                        const finalSummary = auditBudgetBlocked
                            ? lastSummary
                            : finalApproved
                                ? `全部批次审阅通过（共 ${batches.length} 批，已覆盖 ${coverageText} 条必需断言）｜${lastSummary}`
                                : `终审未通过（共 ${batches.length} 批，已审 ${coverageText} 条必需断言；${failedSummaries.length} 批未通过；发现 ${blockingGaps.length} 条需修缺口${nonBlockingCount > 0 ? `，另有 ${nonBlockingCount} 条已披露/建议项` : ''}）｜${failedSummaries.slice(0, 2).join('；') || lastSummary}`;
                        return {
                            approved: finalApproved,
                            summary: finalSummary,
                            deliverableUnitId: deliverableUnit.spec.id,
                            gaps: mergedGaps,
                            checkedAt: Date.now(),
                            auditState: allCovered ? 'semantic_audited' : 'unverified',
                            assertionCount: assertions.length,
                            auditedAssertionIds: uniqueAudited,
                            auditIncomplete: !allCovered,
                            auditCoverage: {
                                expected: assertions.length,
                                audited: uniqueAudited.length,
                                missing: Math.max(0, assertions.length - uniqueAudited.length),
                            },
                            auditFingerprints: fingerprints,
                            reviewKind,
                            ...(verifyRoute.isSidekick ? { independentReviewer: reviewModel } : {}),
                            ...(qualityBill ? { qualityBill } : {}),
                            ...(dualAdvice.length > 0 ? { reviewerAdvice: dualAdvice } : {}),
                            ...(auditUnparsableOnly ? { auditUnparsable: true } : {}),
                            ...(auditBudgetBlocked ? { pausedByBudget: true } : {}),
                        };
                    }
                    const prompt = buildDeliverableCriticPrompt(targetPlan, deliverableUnit, previews);
                    const criticStartedAt = Date.now();
                    notifyWait({
                        kind: 'review',
                        label: '正在终审核对成品',
                        detail: '模型正在检查整份交付物；还没收到回复',
                        startedAt: criticStartedAt,
                        updatedAt: criticStartedAt,
                    });
                    let resp;
                    try {
                        resp = await callLlmText(ctx.llm, {
                            provider: primaryModel.provider,
                            model: primaryModel.model,
                            prompt,
                            reasoningEffort: criticEffort,
                            purpose: 'workplan-deliverable-critic',
                            attemptTimeoutMs: AUDIT_ATTEMPT_TIMEOUT_MS,
                            maxRetries: AUDIT_RETRIES,
                            ...(signal ? { signal } : {}),
                        });
                    }
                    catch (error) {
                        notifyWait(null);
                        if (signal?.aborted)
                            throw error;
                        const raw = error instanceof Error ? error.message : String(error);
                        const timedOut = /timeout|timed out|超时/i.test(raw);
                        return {
                            ...runBaselineCriticCheck(targetPlan, deliverableUnit, fullPreviews),
                            approved: false,
                            summary: timedOut
                                ? '等待模型回复超时，整份交付物的终审没有完成'
                                : '终审模型通道失败，整份交付物的终审没有完成',
                            gaps: [
                                {
                                    kind: 'channel',
                                    issue: timedOut
                                        ? '等待模型回复超时，语义终审未完成，不能判为通过'
                                        : '终审模型通道失败，语义终审未完成，不能判为通过',
                                    patchInstruction: '成品保持原样；稍后只重试未完成的终审，未审完不能当内容错误，也不能改写成品来掩盖。',
                                },
                            ],
                            auditState: 'unverified',
                            reviewKind: 'single',
                        };
                    }
                    notifyWait(null);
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
                    return { ...parseCriticResponse(resp.text, deliverableUnit), auditState: 'structure_only', reviewKind: 'single' };
                }
                catch {
                    notifyWait(null);
                    return {
                        ...runBaselineCriticCheck(targetPlan, deliverableUnit, fullPreviews),
                        auditState: 'structure_only',
                        reviewKind: 'single',
                    };
                }
            }
            const baseline = {
                ...runBaselineCriticCheck(targetPlan, deliverableUnit, fullPreviews),
                auditState: 'structure_only',
                reviewKind: 'single',
            };
            return baseline;
        };
        // 所有步骤已收卷，验收专款此时才放行；普通生产步骤始终不能挪用这笔钱。
        persistSmartRelease('audit');
        currentPlan = getPlanLatest();
        const evaluatedReport = await evaluateCurrentDeliverable(currentPlan);
        // 用户/外部在终审途中暂停、取消或归档时，旧快照不能被拿去覆盖成“完成”。
        const latestAfterReview = getPlanLatest();
        if (latestAfterReview.state !== 'running') {
            notifyWait(null);
            return latestAfterReview;
        }
        let criticReport = withQualityCalibration(currentPlan, evaluatedReport);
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
        // 终审发现缺口时，直接对仍在线的交付子代理发起原地热续跑修补；
        // 但纯“终审返回无法解析”（审计通道故障）不改写成品，交给只重审分叉处理。
        // 最多 3 轮；同一批必须修缺口连续 2 轮没有减少就自动停，避免越修越贵却不收敛。
        const blockingGapCount = (report) => report.gaps.filter((g) => isBlockingCriticGap(g) &&
            g.kind !== 'advice' &&
            g.kind !== 'coverage' &&
            g.kind !== 'channel' &&
            g.kind !== 'budget').length;
        let repairAttempts = 0;
        let noProgressRounds = 0;
        let lastBlockingCount = blockingGapCount(criticReport);
        let stoppedBecauseNoProgress = false;
        while (heldDeliverable && heldDeliverable.unitId === deliverableUnit.spec.id) {
            const latestDeliverable = getPlanLatest().units.find((u) => u.spec.id === deliverableUnit.spec.id);
            const nextDeliverable = nextPlan.units.find((u) => u.spec.id === deliverableUnit.spec.id);
            const repairRoundsBefore = Math.max(latestDeliverable?.repairRounds ?? 0, nextDeliverable?.repairRounds ?? 0, deliverableUnit.repairRounds);
            const repairableGaps = criticReport.gaps.filter((g) => isBlockingCriticGap(g) &&
                g.kind !== 'coverage' &&
                g.kind !== 'channel' &&
                g.kind !== 'budget' &&
                g.kind !== 'advice');
            if (criticReport.approved ||
                criticReport.auditUnparsable ||
                criticReport.pausedByBudget ||
                repairableGaps.length === 0 ||
                repairRoundsBefore >= 3 ||
                repairAttempts >= 3) {
                break;
            }
            try {
                const patchList = repairableGaps.map((g, idx) => `${idx + 1}. ${g.issue} → ${g.patchInstruction}`);
                const repairPrompt = buildHotRepairPrompt(patchList, criticReport.reviewerAdvice);
                const updatedReport = await childRunner.continueUnit({
                    ctx,
                    parent,
                    binding: heldDeliverable.binding,
                    patchPrompt: repairPrompt,
                    ...(signal ? { signal } : {}),
                });
                repairAttempts += 1;
                const verifyAfter = evaluateUnitChecks(nextPlan, deliverableUnit, updatedReport);
                nextPlan = updateUnit(nextPlan, deliverableUnit.spec.id, {
                    report: sanitizeUnitReport(updatedReport),
                    reportVersion: (nextPlan.units.find((u) => u.spec.id === deliverableUnit.spec.id)?.reportVersion ?? 0) + 1,
                    verifyResult: verifyAfter,
                    repairRounds: repairRoundsBefore + 1,
                });
                nextPlan = {
                    ...nextPlan,
                    factors: updateFactorsFromReport(nextPlan.factors, updatedReport),
                };
                criticReport = withQualityCalibration(nextPlan, await evaluateCurrentDeliverable(nextPlan));
                {
                    const latestAfterCritic = getPlanLatest();
                    nextPlan = {
                        ...nextPlan,
                        usage: latestAfterCritic.usage,
                        ...(latestAfterCritic.foundation ? { foundation: latestAfterCritic.foundation } : {}),
                        criticReport,
                    };
                }
                nextPlan = pushEvent(nextPlan, 'critic_checked', criticReport.summary);
                if (verifyAfter.passed && criticReport.approved) {
                    const auditLabel = auditStateLabel(criticReport.auditState);
                    return pushEvent({ ...nextPlan, state: 'done' }, 'completed', `终审发现缺口后已完成原地定向补齐（${auditLabel}）｜成品位置：${deliverableAbsPaths(nextPlan).join('、')}${qualityBillNote(criticReport)}｜摘要：${criticReport.summary}`);
                }
                const currentBlockingCount = blockingGapCount(criticReport);
                if (currentBlockingCount >= lastBlockingCount) {
                    noProgressRounds += 1;
                }
                else {
                    noProgressRounds = 0;
                }
                lastBlockingCount = currentBlockingCount;
                if (noProgressRounds >= 2) {
                    stoppedBecauseNoProgress = true;
                    break;
                }
            }
            catch {
                // 原地修补失败时走下方透明阻断提示
                break;
            }
        }
        const gapText = criticReport.gaps.map((g) => g.issue).join('；') || criticReport.summary;
        const noProgressSuffix = stoppedBecauseNoProgress
            ? '（同一批必须修缺口连续 2 轮没有减少，已自动停止修补，避免继续空转烧额度；请用户决定改办法、换模型或带缺口交付）'
            : '';
        const unparsableSuffix = criticReport.auditUnparsable
            ? '（终审返回无法解析：成品保持原样，继续执行只重新终审、不重写成品）'
            : '';
        // 保留交付单元为 done：终审未通过属于“成品审计未过”，重试时应只重跑终审/定向修补成品，
        // 不应把已完成并产出文件的交付单元重置为待执行而重新烧一遍模型费用。
        return pushEvent({ ...nextPlan, state: 'blocked' }, 'blocked', `终审发现成品尚有缺口：${gapText}${unparsableSuffix}${noProgressSuffix}｜成品保持原样，位置：${deliverableAbsPaths(nextPlan).join('、')}`, { operator: 'plugin', reason: '终审未通过（交付单元保留 done，可只重试终审）', before: nextPlan.state, after: 'blocked' });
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
