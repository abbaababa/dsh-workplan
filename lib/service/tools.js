import { isAbsolute, resolve } from 'node:path';
import { toPlainChineseError } from '../core/errors.js';
import { describeUsdBudget } from '../economy/usd-budget.js';
import { auditStateLabel } from '../verify/assertions.js';
function fallbackAgent(exec) {
    if (exec?.agent)
        return exec.agent;
    return { id: 'root', session: { id: 'default', header: {} } };
}
/** 严格清洗任何工具返回值：递归剥离所有 undefined 属性并将 NaN/Infinity 转为 null，彻底杜绝 DSH "value is not lossless JSON" 报错。 */
function toLosslessJson(value) {
    if (value === undefined || value === null)
        return null;
    if (typeof value === 'number')
        return Number.isFinite(value) ? value : null;
    if (typeof value === 'string' || typeof value === 'boolean')
        return value;
    if (Array.isArray(value))
        return value.map((item) => toLosslessJson(item));
    if (typeof value === 'object') {
        const out = {};
        for (const [k, v] of Object.entries(value)) {
            if (v === undefined)
                continue;
            out[k] = toLosslessJson(v);
        }
        return out;
    }
    return String(value);
}
function renderJsonBlocks(value) {
    try {
        return [{ type: 'text', text: JSON.stringify(toLosslessJson(value)) }];
    }
    catch {
        return [{ type: 'text', text: '{"ok":false,"error":"结果无法序列化"}' }];
    }
}
const DEFAULT_OUTPUT_SPEC = {
    schema: { type: 'object' },
    render: (_args, value) => renderJsonBlocks(value),
};
export function createWorkplanToolsV12(service) {
    return [
        {
            name: 'dsh_workplan_plan',
            description: '整合原始任务与全部用户补充要求，进行全方位第一性原理维度分析并生成高内聚工作计划。',
            host: 'independent',
            parameters: {
                type: 'object',
                properties: {
                    task: { type: 'string', description: '复杂任务目标描述' },
                },
                required: ['task'],
            },
            output: DEFAULT_OUTPUT_SPEC,
            async execute(args, exec) {
                try {
                    const agent = fallbackAgent(exec);
                    const taskText = typeof args.task === 'string' && args.task.trim() ? args.task.trim() : '完成复杂任务';
                    const plan = await service.createOrRefreshPlan({ agent, taskText });
                    // ③理解回执进对话：把"我理解的任务/为什么这样拆/按什么假设"压缩成三行大白话，
                    // 随规划回复直达对话（看板之外多一条直达通道），用户一眼可纠偏。
                    const latestDecision = plan.foundation?.clarificationLog?.[(plan.foundation.clarificationLog.length ?? 1) - 1];
                    const assumptions = (latestDecision?.assumptions ?? [])
                        .map((a) => a.assumption)
                        .filter((t) => t.trim().length > 0);
                    const understandingReceipt = {
                        taskLine: `我理解的任务：${plan.ledger.originalTask.replace(/\s+/g, ' ').trim().slice(0, 80)}`,
                        whyLine: `为什么这样拆：${plan.decompositionRationale ?? '已按任务真实复杂度自适应拆解并匹配思考档位。'}`,
                        assumptionLine: `按什么假设：${assumptions.length > 0 ? assumptions.join('；') : '按任务原文与默认工程约定执行，不擅自扩大范围。'}`,
                    };
                    return toLosslessJson({
                        ok: true,
                        planId: plan.id,
                        title: plan.title,
                        state: plan.state,
                        unitCount: plan.units.length,
                        factorCount: plan.factors.length,
                        understandingReceipt,
                        note: '已完成需求融合与全维度规划；请只调用一次 dsh_workplan_run 等待全部完成并直接交付。',
                    });
                }
                catch (error) {
                    return toLosslessJson({ ok: false, error: toPlainChineseError(error) });
                }
            },
        },
        {
            name: 'dsh_workplan_run',
            description: '启动或继续执行当前工作计划，并行调度各步骤、自动验真与终审闭环，完成后返回交付结果摘要。',
            host: 'independent',
            parameters: {
                type: 'object',
                properties: {
                    planId: { type: 'string', description: '可选，指定计划 ID；省略则执行当前会话最新计划' },
                },
            },
            output: DEFAULT_OUTPUT_SPEC,
            async execute(args, exec) {
                try {
                    const agent = fallbackAgent(exec);
                    const planId = typeof args.planId === 'string' && args.planId.trim() ? args.planId.trim() : undefined;
                    const plan = await service.runPlan({ agent, ...(planId ? { planId } : {}) });
                    const deliverableUnit = plan.units.find((u) => u.spec.deliverable) ?? plan.units[plan.units.length - 1];
                    const deliveryConflicts = (plan.foundation?.deliveryPublishLog ?? []).filter((r) => !r.ok && r.conflict);
                    // ④ 成品直达：done 时给出已发布成品的绝对路径清单（快递送到家门口并附便签）。
                    const publishedFiles = [
                        ...new Set((plan.foundation?.deliveryPublishLog ?? [])
                            .filter((r) => r.ok)
                            .map((r) => r.targetPath)),
                    ];
                    // blocked 时发布尚未发生，按 plan.cwd 解析出成品应有位置，方便用户直达查看现状。
                    const plannedDeliverablePaths = [
                        ...new Set(plan.units
                            .filter((u) => u.spec.deliverable)
                            .flatMap((u) => u.spec.outputs)
                            .map((rel) => (isAbsolute(rel) ? resolve(rel) : resolve(plan.cwd, rel)))),
                    ];
                    const deliveryDigest = plan.state === 'done'
                        ? {
                            auditState: plan.criticReport?.auditState ?? 'unverified',
                            auditStateLabel: auditStateLabel(plan.criticReport?.auditState),
                            summary: deliverableUnit?.report?.summary ??
                                plan.criticReport?.summary ??
                                '步骤已完成（终审状态见 auditState）',
                            keyFacts: plan.blackboard.flatMap((b) => b.facts).slice(0, 10),
                            disclosedGaps: deliverableUnit?.report?.gaps ??
                                plan.blackboard.flatMap((b) => b.gaps).slice(0, 6),
                            ...(plan.usage.billedTokens > plan.budget.limitTokens
                                ? {
                                    budgetNotice: `本次实际总消耗 ${plan.usage.billedTokens} 额度，已超出提醒线 ${plan.budget.limitTokens}；超预算时不会自动判通过，请以终审状态为准。`,
                                }
                                : {}),
                            ...(deliveryConflicts.length > 0
                                ? {
                                    deliveryConflictNotice: `交付发布发现 ${deliveryConflicts.length} 个目标位置已有不同内容文件，已拒绝静默覆盖：${deliveryConflicts
                                        .map((c) => c.relPath)
                                        .join('、')}。请先向用户说明并询问是否替换，不要当作已发布成功。`,
                                }
                                : {}),
                            handoffInstruction: deliveryConflicts.length > 0
                                ? '步骤与终审已完成，但交付发布有冲突：请依据 deliveryDigest 向用户汇报结论并说明未覆盖的冲突文件、询问是否替换；不要宣称文件已更新。'
                                : `步骤与终审已完成（终审状态：${auditStateLabel(plan.criticReport?.auditState)}）。请基于本 deliveryDigest 向用户简明汇报结论并调用 present 展示 deliverables 文件；若 auditState 不是 semantic_audited，必须在汇报里说明“仅结构核对”或“未验证”。切勿再调用 read/bash 分段重读大型成品文件以免重复消耗数万额度。`,
                            ...(publishedFiles.length > 0 ? { publishedFiles } : {}),
                        }
                        : undefined;
                    const runLatestDecision = plan.foundation?.clarificationLog?.[(plan.foundation.clarificationLog.length ?? 1) - 1];
                    const runAssumptions = (runLatestDecision?.assumptions ?? [])
                        .map((a) => a.assumption)
                        .filter((t) => t.trim().length > 0);
                    const understandingReceipt = {
                        taskLine: `我理解的任务：${plan.ledger.originalTask.replace(/\s+/g, ' ').trim().slice(0, 80)}`,
                        whyLine: `为什么这样拆：${plan.decompositionRationale ?? '已按任务真实复杂度自适应拆解并匹配思考档位。'}`,
                        assumptionLine: `按什么假设：${runAssumptions.length > 0 ? runAssumptions.join('；') : '按任务原文与默认工程约定执行，不擅自扩大范围。'}`,
                    };
                    return toLosslessJson({
                        ok: plan.state === 'done',
                        planId: plan.id,
                        state: plan.state,
                        understandingReceipt,
                        billedTokens: plan.usage.billedTokens,
                        cacheReadTokens: plan.usage.cacheReadTokens,
                        budgetSummary: describeUsdBudget(plan),
                        ...(plan.state === 'paused_budget'
                            ? { pausedReason: plan.budget.pausedReason ?? '已达到安全花费上限，等待你确认' }
                            : {}),
                        ...(plan.state === 'paused_budget' || plan.state === 'blocked'
                            ? {
                                stopInstruction: `计划已暂停/受阻：请立即停止调用其它工具或自行搜索完成，向用户如实说明原因并等待用户决定；不要绕过插件自行继续产出或继续消耗模型费用。${plan.state === 'blocked' && plannedDeliverablePaths.length > 0
                                    ? `已有成品文件位置（保持原样，可直接查看）：${plannedDeliverablePaths.join('、')}。`
                                    : ''}`,
                            }
                            : {}),
                        deliverables: plan.units.filter((u) => u.spec.deliverable).flatMap((u) => u.spec.outputs),
                        ...(deliveryConflicts.length > 0
                            ? {
                                deliveryConflicts: deliveryConflicts.map((c) => ({
                                    relPath: c.relPath,
                                    targetPath: c.targetPath,
                                    message: c.message,
                                    sourceSha256: c.sourceSha256 ?? null,
                                    existingSha256: c.existingSha256 ?? null,
                                })),
                            }
                            : {}),
                        ...(plan.criticReport ? { critic: plan.criticReport } : {}),
                        ...(deliveryDigest ? { deliveryDigest } : {}),
                        ...(plan.state === 'blocked'
                            ? {
                                blockedUnits: plan.units
                                    .filter((u) => u.state === 'blocked')
                                    .map((u) => ({ id: u.spec.id, title: u.spec.title, reason: u.failureMessage ?? '未能通过' })),
                            }
                            : {}),
                    });
                }
                catch (error) {
                    return toLosslessJson({ ok: false, error: toPlainChineseError(error) });
                }
            },
        },
        {
            name: 'dsh_workplan_status',
            description: '查看当前工作计划的实时进度、已用额度与各分析维度完成情况。',
            host: 'independent',
            isConcurrencySafe: () => true,
            parameters: {
                type: 'object',
                properties: {
                    planId: { type: 'string', description: '可选，计划 ID' },
                },
            },
            output: DEFAULT_OUTPUT_SPEC,
            async execute(args, exec) {
                const agent = fallbackAgent(exec);
                const planId = typeof args.planId === 'string' && args.planId.trim() ? args.planId.trim() : undefined;
                const plan = planId ? service.store.loadPlan(planId) : service.latestPlanForSession(agent.session.id);
                if (!plan)
                    return toLosslessJson({ ok: false, error: '当前会话暂无工作计划' });
                return toLosslessJson({
                    ok: true,
                    planId: plan.id,
                    state: plan.state,
                    doneUnits: plan.units.filter((u) => u.state === 'done').length,
                    totalUnits: plan.units.length,
                    usedTokens: plan.usage.billedTokens,
                    limitTokens: plan.budget.limitTokens,
                });
            },
        },
        {
            name: 'dsh_workplan_control',
            description: '控制工作计划（暂停/继续/调高安全上限/取消/重新规划/归档）。',
            host: 'independent',
            parameters: {
                type: 'object',
                properties: {
                    planId: { type: 'string', description: '计划 ID' },
                    action: {
                        type: 'string',
                        enum: ['run', 'hold', 'resume', 'cancel', 'budget', 'replan', 'archive', 'split_unit'],
                        description: '操作类型：run | hold | resume | cancel | budget | replan | archive | split_unit（把受阻大步骤裂解成更小的链式子步骤）',
                    },
                    value: { type: 'number', description: '当 action=budget 时传入新的额度上限' },
                    unitId: { type: 'string', description: '当 action=split_unit 时可选，指定要裂解的受阻步骤 ID；省略则自动选第一个受阻步骤' },
                },
                required: ['planId', 'action'],
            },
            output: DEFAULT_OUTPUT_SPEC,
            async execute(args, exec) {
                const agent = fallbackAgent(exec);
                const planId = typeof args.planId === 'string' ? args.planId.trim() : '';
                const action = typeof args.action === 'string' ? args.action.trim() : 'resume';
                const value = typeof args.value === 'number' ? args.value : undefined;
                const unitId = typeof args.unitId === 'string' && args.unitId.trim() ? args.unitId.trim() : undefined;
                return toLosslessJson(await service.control({
                    sessionId: agent.session.id,
                    planId,
                    agent,
                    action,
                    ...(value !== undefined ? { value } : {}),
                    ...(unitId !== undefined ? { unitId } : {}),
                }));
            },
        },
        {
            name: 'dsh_workplan_report',
            description: '子步骤完成工作后提交结构化报告（summary / files / facts / gaps / coveredFactorIds）。',
            host: 'independent',
            parameters: {
                type: 'object',
                properties: {
                    summary: { type: 'string', description: '本步骤精简核心结论（≤1200字）' },
                    files: {
                        type: 'array',
                        items: { type: 'string' },
                        description: '本步骤写入的产物文件路径列表',
                    },
                    facts: {
                        type: 'array',
                        items: { type: 'string' },
                        description: '核实到的关键事实与依据列表',
                    },
                    gaps: {
                        type: 'array',
                        items: { type: 'string' },
                        description: '客观查不到的数据缺口列表（诚实说明，绝不编造）',
                    },
                    coveredFactorIds: {
                        type: 'array',
                        items: { type: 'string' },
                        description: '本步覆盖的关键要素编号列表（如 ["F1","F2"]）',
                    },
                    claims: {
                        type: 'array',
                        description: '可选·证据账本：本步提出的主张（claim, kind, evidenceIds, status），终审与跨源核对会使用',
                        items: {
                            type: 'object',
                            properties: {
                                claim: { type: 'string', description: '主张内容' },
                                kind: { type: 'string', enum: ['number', 'fact', 'reasoning', 'conclusion'] },
                                evidenceIds: { type: 'array', items: { type: 'string' } },
                                status: { type: 'string', enum: ['verified', 'unverified', 'gap', 'conflict'] },
                            },
                            required: ['claim'],
                        },
                    },
                    evidence: {
                        type: 'array',
                        description: '可选·证据账本：本步引用的证据（id, source, retrievedAt, snapshotFingerprint, method, status）',
                        items: {
                            type: 'object',
                            properties: {
                                id: { type: 'string' },
                                source: { type: 'string', description: '来源（网址/文件/命令）' },
                                retrievedAt: { type: 'string', description: '获取时间' },
                                snapshotFingerprint: { type: 'string', description: '原始快照或指纹' },
                                method: { type: 'string', description: '复核方式' },
                                status: { type: 'string', enum: ['verified', 'unverified', 'gap', 'conflict'] },
                            },
                            required: ['source'],
                        },
                    },
                },
                required: ['summary', 'files'],
            },
            output: DEFAULT_OUTPUT_SPEC,
            async execute(args, exec) {
                const outcome = service.acceptChildReport(exec?.agent, args, { enforceInTurnPrecheck: true });
                if (outcome.ok) {
                    exec?.concludeTurn?.();
                }
                return toLosslessJson(outcome);
            },
        },
    ];
}
