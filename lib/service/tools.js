import { isAbsolute, resolve } from 'node:path';
import { toPlainChineseError } from '../core/errors.js';
import { auditStateLabel } from '../verify/assertions.js';
function workConfigOf(plan) {
    const policy = plan.foundation?.userModelPolicy;
    return {
        provider: policy?.provider ?? null,
        model: policy?.model ?? null,
        mainEffort: policy?.mainEffort ?? null,
        ceilingEffort: policy?.ceilingEffort ?? null,
        supportedEfforts: policy?.supportedEfforts ?? null,
        acceptedEfforts: policy?.acceptedEfforts ?? null,
        effectiveEfforts: policy?.effectiveEfforts ?? null,
        canDisable: policy?.canDisable ?? null,
        tools: [...plan.availableCapabilities],
        pluginVersion: policy?.pluginVersion ?? null,
        promptVersion: policy?.pluginVersion ?? null,
        dshVersion: policy?.dshVersion ?? null,
    };
}
function fallbackAgent(exec) {
    if (exec?.agent)
        return exec.agent;
    return { id: 'root', session: { id: 'default', header: {} } };
}
/** 规划工具的返回体：无论是新建还是复用，叙述方式保持一致，避免再出现“两个入口各建各的”。 */
function planToolPayload(plan, note, reused = false) {
    const latestDecision = plan.foundation?.clarificationLog?.[(plan.foundation.clarificationLog.length ?? 1) - 1];
    const assumptions = (latestDecision?.assumptions ?? [])
        .map((a) => a.assumption)
        .filter((t) => t.trim().length > 0);
    const understandingReceipt = {
        taskLine: `我理解的任务：${plan.ledger.originalTask.replace(/\s+/g, ' ').trim().slice(0, 80)}`,
        whyLine: `为什么这样拆：${plan.decompositionRationale ?? '已按任务真实复杂度自适应拆解并匹配思考档位。'}`,
        assumptionLine: `按什么假设：${assumptions.length > 0 ? assumptions.join('；') : '按任务原文与默认工程约定执行，不擅自扩大范围。'}`,
        ...(plan.charter
            ? {
                contractFingerprint: plan.charter.fingerprint,
                deliverableKind: plan.charter.deliverable.kind,
                completionRule: plan.charter.completionRule,
            }
            : {}),
    };
    return {
        ok: true,
        planId: plan.id,
        title: plan.title,
        state: plan.state,
        ...(reused ? { reused: true } : {}),
        unitCount: plan.units.length,
        factorCount: plan.factors.length,
        ...(plan.charter ? { taskCharter: plan.charter } : {}),
        workConfig: workConfigOf(plan),
        understandingReceipt,
        note,
    };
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
                    const blocked = typeof service.planCreationBlock === 'function' ? service.planCreationBlock(agent) : undefined;
                    if (blocked)
                        return toLosslessJson({ ok: false, error: blocked });
                    // 同一会话已有未归档计划（草稿/执行中/暂停/受阻）时，沿用现有计划，
                    // 不再让工具入口和自动入口各建一份“孤儿计划”。要开新任务，请先归档或取消当前计划。
                    const existing = service.latestPlanForSession(agent.session.id);
                    const existingOpen = existing !== null &&
                        !existing.archived &&
                        existing.state !== 'done' &&
                        existing.state !== 'done_with_gaps' &&
                        existing.state !== 'cancelled';
                    const inGoal = Boolean(typeof service.authorityForSession === 'function'
                        ? service.authorityForSession(agent.session.id)?.goalPresent
                        : false);
                    if (existingOpen) {
                        return toLosslessJson(planToolPayload(existing, inGoal
                            ? '当前会话已有未归档计划，已沿用现有计划，未重复新建。DSH 目标由目标系统管理；只有当前目标轮次确实需要时才调用 dsh_workplan_run，这段计划完成不代表目标完成。'
                            : '当前会话已有未归档计划，已沿用现有计划，未重复新建。若要开新任务，请先归档或取消当前计划；若要在现有计划上继续，请调用一次 dsh_workplan_run 或对应的正式控制动作。', true));
                    }
                    const plan = await service.createOrRefreshPlan({ agent, taskText });
                    return toLosslessJson(planToolPayload(plan, inGoal
                        ? '已完成需求融合与全维度规划。DSH 目标何时结束由目标系统决定；只有当前轮次确实需要时才调用一次 dsh_workplan_run，这段完成不代表目标完成。'
                        : '已完成需求融合与全维度规划；请只调用一次 dsh_workplan_run 等待全部完成并直接交付。'));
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
                    const requested = planId
                        ? service.store.loadPlan(planId)
                        : service.latestPlanForSession(agent.session.id);
                    if (planId && !requested)
                        return toLosslessJson({ ok: false, error: '找不到该工作计划' });
                    if (requested && requested.sessionId !== agent.session.id) {
                        return toLosslessJson({ ok: false, error: '这份工作计划不属于当前对话，已拒绝跨会话执行。' });
                    }
                    let plan;
                    if (requested && service.liveStatus(requested).allowedActions.includes('resume')) {
                        // run 必须与界面“继续”走同一套状态机：把受阻/中断/到额度的步骤复位、
                        // 给审计缺口准备修补指令，并经过同一权限门。直接调 runPlan 会绕过这些，
                        // 导致 blocked 计划原样再阻塞，或 done 旧稿被反复重审却从不修补。
                        const controlled = await service.control({
                            sessionId: agent.session.id,
                            planId: requested.id,
                            agent,
                            action: 'resume',
                            via: 'root_tool',
                            ...(exec?.signal ? { signal: exec.signal } : {}),
                        });
                        if (!controlled.ok)
                            return toLosslessJson({ ok: false, error: controlled.note });
                        plan = controlled.plan ?? service.store.loadPlan(requested.id) ?? requested;
                    }
                    else {
                        const refusal = typeof service.authorizeExecution === 'function'
                            ? await service.authorizeExecution(agent, planId, 'root_tool')
                            : undefined;
                        if (refusal)
                            return toLosslessJson({ ok: false, error: refusal });
                        plan = await service.runPlan({
                            agent,
                            ...(planId ? { planId } : {}),
                            ...(exec?.signal ? { signal: exec.signal } : {}),
                        });
                    }
                    const live = service.liveStatus(plan);
                    const deliverableUnit = plan.units.find((u) => u.spec.deliverable) ?? plan.units[plan.units.length - 1];
                    // 发布日志是只追加历史；只有每个目标路径最近一次的记录代表当前事实。
                    // 否则用户后来处理冲突并发布成功，旧失败仍会永久让模型误报“文件没更新”。
                    const latestPublishByPath = new Map((plan.foundation?.deliveryPublishLog ?? []).map((entry) => [entry.relPath, entry]));
                    const currentPublish = [...latestPublishByPath.values()];
                    const deliveryConflicts = currentPublish.filter((r) => !r.ok && r.conflict);
                    // ④ 成品直达：done 时给出已发布成品的绝对路径清单（快递送到家门口并附便签）。
                    const publishedFiles = [
                        ...new Set(currentPublish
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
                    const isDelivered = plan.state === 'done' || plan.state === 'done_with_gaps';
                    const deliveryDigest = isDelivered
                        ? {
                            auditState: plan.criticReport?.auditState ?? 'unverified',
                            auditStateLabel: auditStateLabel(plan.criticReport?.auditState),
                            approved: plan.criticReport?.approved === true,
                            ...(plan.state === 'done_with_gaps'
                                ? {
                                    deliveryWithGaps: true,
                                    acceptedByUser: plan.deliveryDecision?.decidedBy === 'user',
                                    acceptedGaps: plan.deliveryDecision?.gaps ?? [],
                                    deliveryNotice: '用户已明确确认：接受这些已知缺口并按现有成品交付。终审仍未通过；汇报时必须主动说明缺口，不能宣称“已核验通过”。',
                                }
                                : {}),
                            summary: plan.criticReport?.summary ??
                                deliverableUnit?.report?.summary ??
                                '步骤已完成（终审状态见 auditState）',
                            ...(plan.criticReport?.qualityCard ? { qualityCard: plan.criticReport.qualityCard } : {}),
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
                                : plan.state === 'done_with_gaps'
                                    ? '用户已确认按现有成品带缺口交付。请依据 deliveryDigest 如实说明已经确认的缺口与质量建议，并调用 present 展示 deliverables 文件；不得把终审未通过说成通过，不得隐藏缺口。'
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
                        ok: plan.state === 'done' || plan.state === 'done_with_gaps',
                        planId: plan.id,
                        state: plan.state,
                        status: live,
                        workConfig: workConfigOf(plan),
                        understandingReceipt,
                        billedTokens: plan.usage.billedTokens,
                        cacheReadTokens: plan.usage.cacheReadTokens,
                        workStamina: live.stamina,
                        ...(typeof plan.budget.usdLimit === 'number'
                            ? {
                                legacyUsdRecord: {
                                    amount: plan.budget.usdLimit,
                                    note: '仅为旧记录展示，不参与暂停、放行或费用估算。',
                                },
                            }
                            : {}),
                        ...(plan.state === 'paused_budget'
                            ? { pausedReason: plan.budget.pausedReason ?? '已达到 token 工作额度，等待你确认' }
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
            name: 'dsh_workplan_model_reasoning',
            description: '检查当前对话主模型真实支持的推理档位；若本机 DSH 路由漏写，则在设置允许时通过 DSH 官方设置接口补齐（不改 DSH 内核、不覆盖已有声明）。',
            host: 'independent',
            parameters: {
                type: 'object',
                properties: {},
            },
            output: DEFAULT_OUTPUT_SPEC,
            async execute(_args, exec) {
                try {
                    const agent = fallbackAgent(exec);
                    const result = await service.refreshModelReasoningForAgent(agent);
                    return toLosslessJson({
                        ok: true,
                        note: result.result?.detail ?? '模型能力查询没有返回结果；未做猜测。',
                        ...result,
                    });
                }
                catch (error) {
                    return toLosslessJson({ ok: false, error: toPlainChineseError(error) });
                }
            },
        },
        {
            name: 'dsh_workplan_status',
            description: '只读查看当前工作计划的状态、原因、允许动作和工作体力；不会启动或推进任何工作。',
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
                if (!plan || plan.sessionId !== agent.session.id) {
                    return toLosslessJson({ ok: false, error: '当前会话暂无工作计划' });
                }
                const live = service.liveStatus(plan);
                // 界面可以出现“接受缺口/停用旧美元上限”，但它们是用户专属决定；
                // 模型工具不能虚报自己能做，否则会先被参数枚举拒绝而得到一句看不懂的报错。
                const modelActions = live.allowedActions.filter((action) => action !== 'accept_gaps' && action !== 'disable_usd_limit');
                const modelStatus = { ...live, allowedActions: modelActions };
                return toLosslessJson({
                    ok: true,
                    planId: plan.id,
                    state: plan.state,
                    statusLabel: live.statusLabel,
                    revision: live.revision,
                    latestReason: live.latestReason,
                    allowedActions: modelActions,
                    currentStep: live.currentStep ?? null,
                    status: modelStatus,
                    doneUnits: plan.units.filter((u) => u.state === 'done').length,
                    totalUnits: plan.units.length,
                    usedTokens: plan.usage.billedTokens,
                    limitTokens: plan.budget.limitTokens,
                    ...(typeof plan.budget.usdLimit === 'number'
                        ? { legacyUsdRecord: { amount: plan.budget.usdLimit, note: '仅历史展示，不参与暂停或费用估算。' } }
                        : {}),
                });
            },
        },
        {
            name: 'dsh_workplan_control',
            description: '控制工作计划（暂停/继续/调高 token 工作额度/取消/重新规划/归档）；停用旧美元记录与带缺口交付只能由用户在界面确认。',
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
                    value: { type: 'number', description: '当 action=budget 时传入新的 token 工作额度（不少于 10,000；不是美元）' },
                    autoResume: { type: 'boolean', description: '当 action=budget 时，调高额度后是否立即从断点继续；默认 true，确实只想改额度时才传 false' },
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
                // 加额度不是“停在暂停页再看一眼”：默认直接续跑，避免用户点完仍显示暂停又再问一次。
                const autoResume = typeof args.autoResume === 'boolean' ? args.autoResume : action === 'budget';
                return toLosslessJson(await service.control({
                    sessionId: agent.session.id,
                    planId,
                    agent,
                    action,
                    ...(value !== undefined ? { value } : {}),
                    ...(unitId !== undefined ? { unitId } : {}),
                    ...(autoResume ? { autoResume: true } : {}),
                    via: 'root_tool',
                    ...(exec?.signal ? { signal: exec.signal } : {}),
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
