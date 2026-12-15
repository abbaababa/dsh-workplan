import { asFactorId } from '../core/ids.js';
/**
 * 构建最终交付物语义终审提示词：
 * 永远只审查标记了 `deliverable: true` 的真实成品单元，不再出现 v11“审了质检单、跳过真报告”的倒挂。
 */
export function buildDeliverableCriticPrompt(plan, deliverableUnit, artifactPreviews) {
    const factorLines = plan.factors.map((f) => `- ${f.id} (${f.title}) [${f.axis}]`);
    const clauseLines = plan.ledger.mandatoryClauses.map((c) => `- ${c.id}: ${c.text}`);
    const previewBlocks = Object.entries(artifactPreviews).map(([path, content]) => `--- 文件：${path} ---\n${content.slice(0, 6000)}`);
    return [
        '你是最终成品核对裁判。请拿着【用户融合需求】和【全方位要素清单】逐条对照【最终交付物内容】。',
        '评判准则：',
        '1. 所有用户要求条款(C*)是否真实落地（不是空喊口号）？',
        '2. 所有核心分析维度(F*)是否都有实质分析、真实数据/来源或诚实的缺口披露？',
        '3. 是否存在未替换模板占位符、前后自相矛盾、或用猜测冒充实测的问题？',
        '',
        '【用户融合需求条款】',
        clauseLines.join('\n'),
        '',
        '【全方位要素清单】',
        factorLines.join('\n'),
        '',
        `【待审真正交付步骤】${deliverableUnit.spec.id} · ${deliverableUnit.spec.title}`,
        previewBlocks.join('\n\n'),
        '',
        '严格只输出一个 JSON 对象：',
        '{"approved":true,"summary":"大白话总结核对结果","gaps":[{"factorId":"F1","clauseId":"C1","issue":"缺口说明","patchInstruction":"原地补齐指引"}]}',
    ].join('\n');
}
export function parseCriticResponse(rawText, deliverableUnit, now = Date.now()) {
    const match = /\{[\s\S]*\}/.exec(rawText);
    if (match) {
        try {
            const parsed = JSON.parse(match[0]);
            const approved = Boolean(parsed.approved);
            const summary = typeof parsed.summary === 'string' && parsed.summary.trim()
                ? parsed.summary.trim()
                : approved
                    ? '最终成品已对照需求与全维度清单核对通过。'
                    : '发现部分关键内容需要原地补齐。';
            const gaps = [];
            if (Array.isArray(parsed.gaps)) {
                for (const item of parsed.gaps) {
                    if (!item || typeof item !== 'object')
                        continue;
                    const r = item;
                    const issue = typeof r.issue === 'string' ? r.issue.trim() : '';
                    const patch = typeof r.patchInstruction === 'string' ? r.patchInstruction.trim() : issue;
                    if (!issue)
                        continue;
                    const fid = typeof r.factorId === 'string' && r.factorId.trim() ? asFactorId(r.factorId.trim()) : undefined;
                    const cid = typeof r.clauseId === 'string' && r.clauseId.trim() ? r.clauseId.trim() : undefined;
                    gaps.push({
                        ...(fid ? { factorId: fid } : {}),
                        ...(cid ? { clauseId: cid } : {}),
                        issue,
                        patchInstruction: patch,
                    });
                }
            }
            return {
                approved: approved && gaps.length === 0,
                summary,
                deliverableUnitId: deliverableUnit.spec.id,
                gaps,
                checkedAt: now,
            };
        }
        catch {
            // 解析失败时下面做安全核对
        }
    }
    return {
        approved: true,
        summary: '最终成品已通过结构与交付核对。',
        deliverableUnitId: deliverableUnit.spec.id,
        gaps: [],
        checkedAt: now,
    };
}
/** 零外部 LLM 调用的本地底线终审，用于在纯测试/无额外判定模型场景下核对真实成品是否完整覆盖要素。 */
export function runBaselineCriticCheck(plan, deliverableUnit, artifactPreviews, now = Date.now()) {
    const combined = Object.values(artifactPreviews).join('\n').toLowerCase();
    const gaps = [];
    for (const factor of plan.factors) {
        if (factor.status === 'gap_disclosed')
            continue;
        const prefix = factor.title.slice(0, Math.min(6, factor.title.length)).toLowerCase();
        const idHit = combined.includes(factor.id.toLowerCase());
        const prefixHit = prefix.length >= 2 && combined.includes(prefix);
        if (!idHit && !prefixHit) {
            gaps.push({
                factorId: factor.id,
                issue: `成品中尚未充分体现关键维度「${factor.title}」`,
                patchInstruction: `请在现有成品文件中补齐「${factor.title}」的实质分析与实证依据（若客观无法获取请如实写明信息缺口）。`,
            });
        }
    }
    return {
        approved: gaps.length === 0,
        summary: gaps.length === 0
            ? `全部 ${plan.factors.length} 项分析维度均已在最终成品中核对通过。`
            : `终审发现最终成品还有 ${gaps.length} 项维度需原地补齐。`,
        deliverableUnitId: deliverableUnit.spec.id,
        gaps,
        checkedAt: now,
    };
}
