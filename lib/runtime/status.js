import { acceptGapsEligibility } from '../verify/quality.js';
import { isBlockingCriticGap } from '../verify/assertions.js';
/** 只有语义终审真正做完、全部必需断言通过且没有缺口，才允许叫“已核验交付”。 */
export function isVerifiedDelivery(plan) {
    return (plan.state === 'done' &&
        plan.criticReport?.approved === true &&
        plan.criticReport.auditState === 'semantic_audited' &&
        plan.criticReport.auditIncomplete !== true &&
        plan.criticReport.auditUnparsable !== true &&
        plan.criticReport.pausedByBudget !== true &&
        !plan.criticReport.gaps.some(isBlockingCriticGap));
}
/** 状态条只在插件确实开始执行后出现；开工后的暂停/受阻/等决定仍保留。 */
export function liveDockVisible(plan) {
    if (plan.archived)
        return false;
    if (plan.state === 'running' || plan.state === 'paused_budget' || plan.state === 'paused_user' || plan.state === 'blocked') {
        if (plan.executionStartedAt !== undefined)
            return true;
        // 旧计划没有开工时间：已有步骤启动过，或状态本身已进入执行后的阶段，才算开工。
        return plan.state !== 'blocked' || plan.units.some((unit) => unit.startedAt !== undefined || unit.state !== 'pending');
    }
    return false;
}
export function canonicalPhaseOf(plan) {
    if (plan.archived)
        return 'archived';
    switch (plan.state) {
        case 'draft':
        case 'ready':
            return 'preparing';
        case 'awaiting_clarification':
        case 'blocked':
            return 'needs_decision';
        case 'running':
            return 'running';
        case 'paused_budget':
        case 'paused_user':
            return 'paused';
        case 'done_with_gaps':
            return 'partial';
        case 'done':
            return isVerifiedDelivery(plan)
                ? 'verified'
                : plan.criticReport?.gaps.length
                    ? 'needs_decision'
                    : 'partial';
        case 'cancelled':
            return 'cancelled';
    }
}
export function canonicalStatusLabel(phase) {
    switch (phase) {
        case 'preparing': return '准备中';
        case 'running': return '执行中';
        case 'needs_decision': return '需要您决定';
        case 'paused': return '已暂停';
        case 'verified': return '已核验交付';
        case 'partial': return '带缺口交付';
        case 'cancelled': return '已取消';
        case 'archived': return '已归档';
    }
}
function unitProgress(plan) {
    const total = plan.units.length;
    const activeIndex = plan.units.findIndex((u) => u.state === 'running' || u.state === 'verifying' || u.state === 'repairing');
    const index = activeIndex >= 0
        ? activeIndex
        : plan.units.findIndex((u) => u.state === 'pending' || u.state === 'blocked');
    if (index < 0 || index >= total)
        return undefined;
    const unit = plan.units[index];
    return { index: index + 1, id: unit.spec.id, title: unit.spec.title, state: unit.state };
}
function latestReasonOf(plan, phase) {
    if (plan.pendingQuestions.length > 0)
        return `等待您回答：${plan.pendingQuestions[0].question}`;
    const blocked = plan.units.find((u) => u.state === 'blocked');
    if (phase !== 'paused' && blocked) {
        return `${blocked.spec.title}受阻：${blocked.failureMessage || '等待处理'}`;
    }
    if (phase === 'paused' || plan.budget.pausedByLimit) {
        return plan.budget.pausedReason ?? '已暂停，进度已保留，等您决定下一步。';
    }
    const publishFailures = (plan.foundation?.deliveryPublishLog ?? []).filter((r) => !r.ok);
    if (phase === 'needs_decision' && plan.criticReport?.approved === true && publishFailures.length > 0) {
        return `交付发布受阻：${publishFailures.map((r) => `${r.relPath}（${r.message}）`).join('；')}。已保留成品，请先处理目标位置冲突。`;
    }
    if (plan.criticReport &&
        (phase === 'verified' || phase === 'partial' || phase === 'needs_decision')) {
        if (plan.criticReport.auditIncomplete) {
            return `审计尚未覆盖全部必需断言：${plan.criticReport.summary}`;
        }
        if (!plan.archived)
            return plan.criticReport.summary;
    }
    if (phase === 'running') {
        const current = unitProgress(plan);
        const last = plan.events[plan.events.length - 1];
        if (current) {
            const stateText = current.state === 'repairing' ? '正在修补' : current.state === 'verifying' ? '正在核对' : '正在执行';
            return `${stateText}第 ${current.index} / ${plan.units.length} 步：${current.title}`;
        }
        return last?.text ?? '正在推进';
    }
    if (phase === 'preparing') {
        const last = plan.events[plan.events.length - 1];
        return last?.text ?? '计划已准备好，等待开始。';
    }
    if (phase === 'cancelled')
        return plan.events[plan.events.length - 1]?.reason ?? '计划已取消。';
    if (phase === 'archived')
        return '计划已归档。';
    return plan.events[plan.events.length - 1]?.text ?? '';
}
function allowedActionsOf(plan, phase) {
    let actions;
    switch (phase) {
        case 'preparing':
            actions = ['run', 'replan', 'cancel', 'archive', 'budget'];
            break;
        case 'running':
            actions = ['hold', 'cancel', 'budget'];
            break;
        case 'needs_decision': {
            if (plan.state === 'awaiting_clarification') {
                actions = ['cancel', 'archive'];
            }
            else {
                actions = ['resume', 'replan', 'cancel', 'archive', 'budget'];
                if (plan.units.some((u) => u.state === 'blocked'))
                    actions.push('split_unit');
                if (acceptGapsEligibility(plan).ok)
                    actions.push('accept_gaps');
            }
            break;
        }
        case 'paused':
            actions = ['resume', 'replan', 'cancel', 'archive', 'budget'];
            break;
        case 'verified':
        case 'partial':
            actions = ['archive', 'replan'];
            break;
        case 'cancelled':
            actions = ['archive'];
            break;
        case 'archived':
            actions = [];
            break;
    }
    if (typeof plan.budget.usdLimit === 'number' && phase !== 'archived' && phase !== 'cancelled') {
        actions.push('disable_usd_limit');
    }
    return actions;
}
function staminaOf(plan, context, now = Date.now()) {
    const tokensUsed = plan.usage.billedTokens;
    const tokenLimit = plan.budget.limitTokens;
    const tokenRatio = tokenLimit > 0 ? tokensUsed / tokenLimit : null;
    const done = plan.units.filter((u) => u.state === 'done' || u.state === 'skipped').length;
    const repairs = plan.units.reduce((n, u) => n + Math.max(0, u.repairRounds), 0);
    const running = plan.state === 'running';
    const elapsedMs = Math.max(0, (running ? now : plan.updatedAt) - plan.createdAt);
    const notes = [];
    let level = 'comfortable';
    if (tokenRatio !== null && tokenRatio >= 0.8) {
        level = 'tiring';
        notes.push(`token 工作额度已用到 ${Math.round(tokenRatio * 100)}%，接近复盘线。`);
    }
    if (repairs >= 2) {
        level = level === 'comfortable' ? 'tiring' : level;
        notes.push(`同一批缺口已修补 ${repairs} 轮，继续前先确认是否真的在收敛。`);
    }
    if (elapsedMs >= 60 * 60_000) {
        level = level === 'comfortable' ? 'tiring' : level;
        notes.push(`已持续工作 ${Math.round(elapsedMs / 60_000)} 分钟。`);
    }
    if ((tokenRatio !== null && tokenRatio >= 1) || repairs >= 3 || elapsedMs >= 2 * 60 * 60_000) {
        level = 'rest';
        notes.push('工作体力已到需要停一停、由您决定下一步的程度。');
    }
    if (context?.pressureTokens !== undefined && context.contextWindow !== undefined && context.contextWindow > 0) {
        const pressure = context.pressureTokens / context.contextWindow;
        if (pressure >= 0.75) {
            level = level === 'comfortable' ? 'tiring' : level;
            notes.push(`当前对话上下文已用约 ${Math.round(pressure * 100)}%，继续长对话会更费劲。`);
        }
    }
    if (notes.length === 0)
        notes.push('还有工作余量；没有到达需要停下的地方。');
    return {
        tokensUsed,
        tokenLimit,
        tokenRatio,
        requests: plan.usage.requests,
        elapsedMs,
        stepsDone: done,
        stepsTotal: plan.units.length,
        repairRounds: repairs,
        ...(context?.pressureTokens !== undefined ? { contextPressureTokens: context.pressureTokens } : {}),
        ...(context?.contextWindow !== undefined ? { contextWindow: context.contextWindow } : {}),
        level,
        levelLabel: level === 'comfortable' ? '体力充足' : level === 'tiring' ? '有点累了' : '该歇一歇',
        notes,
    };
}
/** 从一个计划派生唯一状态快照。所有 UI 与工具都读这里，不在各自猜。 */
export function deriveLivePlanStatus(plan, context, now = Date.now(), wait) {
    const phase = canonicalPhaseOf(plan);
    const current = unitProgress(plan);
    const done = plan.units.filter((u) => u.state === 'done' || u.state === 'skipped').length;
    const gapCount = plan.criticReport?.gaps.filter((g) => g.kind !== 'advice').length ?? 0;
    const advisoryCount = plan.criticReport?.qualityCard?.advisories.length ?? 0;
    // 暂停时仍可能有一个/多个已经派出的步骤在收尾；那时把“等什么”照实说出来，
    // 不能让界面只写“已暂停”或只写“执行中”。终态则忽略过期的内存等待。
    const activeWait = wait && (phase === 'running' || phase === 'paused') ? wait : undefined;
    const pendingRequirementNote = phase !== 'archived' &&
        phase !== 'verified' &&
        phase !== 'partial' &&
        phase !== 'cancelled' &&
        plan.ledger.revision > (plan.compiledLedgerRevision ?? plan.ledger.revision)
        ? '已收到新的补充要求；尚未开始的步骤与终审会按新要求执行，已完成步骤保留（步骤结构未重排，必要时可重新规划）'
        : '';
    const baseReason = activeWait
        ? `${activeWait.label}${activeWait.detail ? ` · ${activeWait.detail}` : ''}`
        : latestReasonOf(plan, phase);
    return {
        sessionId: plan.sessionId,
        planId: plan.id,
        title: plan.title,
        revision: plan.revision ?? 0,
        phase,
        statusLabel: canonicalStatusLabel(phase),
        state: plan.state,
        doneSteps: done,
        totalSteps: plan.units.length,
        ...(current ? { currentStep: current } : {}),
        latestReason: pendingRequirementNote ? `${pendingRequirementNote}；${baseReason}` : baseReason,
        updatedAt: plan.updatedAt,
        allowedActions: allowedActionsOf(plan, phase),
        dockVisible: liveDockVisible(plan),
        ...(activeWait ? { wait: activeWait } : {}),
        ...(plan.criticReport
            ? {
                critic: {
                    approved: plan.criticReport.approved,
                    auditState: plan.criticReport.auditState ?? 'unverified',
                    auditIncomplete: Boolean(plan.criticReport.auditIncomplete),
                    summary: plan.criticReport.summary,
                    gapCount,
                    advisoryCount,
                },
            }
            : {}),
        stamina: staminaOf(plan, context, now),
    };
}
