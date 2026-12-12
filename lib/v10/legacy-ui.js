// 11.0.0 旧看板兼容层：把 v11 的 Plan10 转成 9.1.0 客户端认识的形状。
//
// 为什么还留着：用户已经熟悉的旧看板（v9 路由）不应该因为引擎重写而立刻消失；
// 新壳（v11 路由 + client.js）接管前，旧壳继续能读。
//
// 只读纪律（本文件最重要的一条）：
//   - 只调用 store.list() / store.load()，绝不 save、绝不改计划、绝不写文件；
//   - 拿不到计划就返回空行/null，不“补一个”计划出来；
//   - 输出只是视图数据，任何执行/控制都必须回到 v11 路由与 service 门禁。
//
// 字段名与旧客户端一一对应，属于对外契约：只增不改。
/** 旧看板认的版本号：v9 壳的接口版本，与插件版本无关，固定不动 */
const LEGACY_VIEW_VERSION = '10.0.0';
/** 计划是否已收尾（旧看板把 done/cancelled 归入“已结束”） */
function isFinished(state) {
    return state === 'done' || state === 'cancelled';
}
function doneCount(plan) {
    let done = 0;
    for (const node of plan.nodes) {
        if (node.state === 'done')
            done += 1;
    }
    return done;
}
function rowOf(plan) {
    return {
        planId: plan.planId,
        sessionId: plan.sessionId || null,
        task: plan.task.slice(0, 200),
        state: plan.state,
        done: doneCount(plan),
        total: plan.nodes.length,
        updatedAt: plan.updatedAt,
        legacy: plan.legacy === true,
    };
}
/** 节点 → 旧看板的 subtask：字段名逐一对应，任务书内容原样带过去 */
function subtaskOf(node) {
    return {
        id: node.id,
        title: node.title,
        goal: node.goal,
        inputs: node.inputs,
        deliverable: node.deliverable,
        acceptance: node.acceptance,
        quality: node.quality,
        dependsOn: node.dependsOn,
        kind: node.taskKind,
        readOnly: node.readOnly,
        nonce: node.nonce,
        workload: node.workload,
        effortTier: node.effort,
        effortSource: node.effortSource,
        effortReason: node.effortSource === 'fallback' ? '旧档/兜底' : '',
        effortConfidence: node.effortHint?.confidence,
        effortCost: node.budget.estimated,
    };
}
/** 节点 → 旧看板的 record：执行记录、报告、核验、失败原因都转成旧字段名 */
function recordOf(node) {
    const report = node.report;
    return {
        subtaskId: node.id,
        state: node.state,
        attempts: node.attempts,
        repairs: node.repairs,
        childId: null,
        startedAt: node.startedAt,
        finishedAt: node.finishedAt,
        report: report
            ? {
                status: report.status,
                summary: report.summary,
                acceptance: report.checks.map((check) => ({
                    id: check.id,
                    criterion: check.criterion,
                    result: check.result,
                    evidence: check.evidence,
                })),
                artifacts: report.artifacts.map((artifact) => ({
                    kind: 'file',
                    ref: artifact.path,
                    sha256: artifact.sha256,
                    bytes: artifact.bytes,
                })),
                commands: report.commands,
                question: report.question,
                options: report.options,
            }
            : null,
        verify: node.verify
            ? {
                passed: node.verify.passed,
                checks: node.verify.checks,
                gaps: node.verify.gaps,
                evidenceOk: node.verify.evidenceOk,
            }
            : null,
        judge: null,
        failure: node.failure,
        evidenceText: null,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        // 旧看板把“估算”和“已花”混成一个字段，这里给已花，避免把估算当账单
        estimatedTokens: node.budget.used,
        effortUsed: null,
        effortFallback: false,
        escalations: 0,
    };
}
/** 旧看板列表：返回全部计划 + 未收尾计划；读不到的计划文件直接跳过 */
export function legacyPayload(service) {
    const rows = service.store.list();
    const plans = [];
    for (const row of rows) {
        const plan = service.store.load(row.planId);
        if (plan)
            plans.push(rowOf(plan));
    }
    const active = plans.filter((row) => !isFinished(row.state));
    return {
        ok: true,
        version: LEGACY_VIEW_VERSION,
        updatedAt: Date.now(),
        plans,
        active,
    };
}
/** 旧看板详情：计划不存在返回 null（看板走“打不开”分支），绝不伪造空计划 */
export function legacyDetail(service, planId) {
    const plan = service.store.load(planId);
    if (!plan)
        return null;
    const records = {};
    for (const node of plan.nodes)
        records[node.id] = recordOf(node);
    return {
        ok: true,
        version: LEGACY_VIEW_VERSION,
        plan: {
            planId: plan.planId,
            sessionId: plan.sessionId,
            task: plan.task,
            taskSummary: plan.taskSummary,
            intent: plan.intent,
            state: plan.state,
            createdAt: plan.createdAt,
            updatedAt: plan.updatedAt,
            subtasks: plan.nodes.map(subtaskOf),
            records,
            notes: plan.notes,
            pendingQuestions: plan.pendingQuestions,
            degradation: plan.degradation,
            effortMode: plan.effortMode,
            qualityMode: plan.qualityMode,
            economyMode: plan.economyMode,
            budget: {
                maxSubtasks: plan.budget.maxNodes,
                maxRequests: plan.budget.maxRequests,
                maxTokens: plan.budget.maxTokens,
                reserveTokens: plan.budget.reserveTokens,
            },
            usage: plan.usage,
            triage: plan.triage,
        },
    };
}
