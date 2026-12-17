import { asFactorId, asPlanId, asSessionId, asUnitId, makeUnitId, } from '../core/ids.js';
import { SCHEMA_VERSION } from '../core/types.js';
import { appendPlanEvent } from '../core/events.js';
import { assessUnitComplexity, normalizeReasoningEffort } from '../economy/effort.js';
import { emptyUsage } from '../economy/ledger.js';
import { createSmartBudget } from '../economy/smart-budget.js';
import { normalizeCharsBounds } from '../verify/checks.js';
import { assignClauseCoverage } from './clarification.js';
import { buildTaskCharter, charterPromptBlock } from '../core/charter.js';
import { parseFactorDiscoveryJson } from './factor-discovery.js';
const MIN_UNITS = 2;
const MAX_UNITS = 12;
const VALID_ROLES = new Set([
    'collect',
    'compute',
    'analyze',
    'synthesize',
    'verify',
]);
const VALID_EFFORTS = new Set([
    'off',
    'low',
    'medium',
    'high',
    'xhigh',
    'max',
]);
/**
 * 通用“一石二鸟”联合深度规划提示词（单次请求同时完成：四层第一性原理深析 + 全维度要素扫描 + 契约化 2～12 步自适应高内聚拆解 + 逐子任务五维复杂度评估与推理选档）。
 * 相比拆成 2 次调用，减少 ~45% 输入重复消耗，同时确保要素、步骤与推理档位严丝合缝。
 */
export function buildJointDiscoveryAndPlanPrompt(ledger, capabilities, effortPolicy = 'balanced') {
    const clauseLines = ledger.mandatoryClauses.map((c) => `- ${c.id}: ${c.text}`);
    const policyDesc = effortPolicy === 'ultra_saver'
        ? '极致省钱优先：非最终成品步骤尽量使用 low/off，仅在明显需要复杂推演或终稿时用 high'
        : effortPolicy === 'quality_first'
            ? '质量优先：核心分析/计算/成品尽量使用 high 或 xhigh，纯资料搬运保持 low'
            : '智能平衡省钱（默认）：资料采集与简单整理用 low 省思考链，数值/脚本用 medium，多维深析与最终成品给足 high/xhigh';
    return [
        '你是全球顶级方法论总设计师，精通第一性原理与极省 Token 高质量交付。请对下方【融合后的完整需求总账】进行四层深度思考研究后，只输出一个 JSON 对象：',
        '【四层第一性原理深思框架（适用于任何领域复杂任务）】',
        '- 第 1 层（本质与隐含前提）：先穿透表面文字，想清楚这个任务真正的决定性难点、隐含前提、成功判据与最容易遗漏的盲区；用 1～2 句大白话写进 decompositionRationale（说明为什么按当前方式分步最合理）。',
        '- 第 2 层（正交全维度扫描 factors，5～10 个关键要素）：不套模板，从任务本质出发扫描 core_drivers（核心内在机理与主变量）、external_variables（外部环境/生态/政策/资金与消息面/市场情绪等动态变量）、risks_counterexamples（反例、边界失效条件与风险对冲）、evidence_gaps（必须查证的真实事实与查不到时必须诚实披露的缺口）、delivery_quality（用户阅读体验与交付验收标准）。',
        '- 第 3 层（自适应智能拆解 units，2～12 个高内聚子任务）：根据任务真实复杂度与并行/串行结构智能决定最合适的子任务数（不要为了凑数硬拆，也不要把互相冲突的深难步骤强塞成一步）；至少包含反例/交叉核验视角；严格绑定共享契约（contract.sharedFiles + requiredKeys），每条要素 F* 和每条用户条款 C* 都必须有明确责任步骤。',
        '- 第 4 层（逐子任务五维复杂度评估与推理选档）：对每一个子任务仔细判断“所需思考深度、计算难度、交叉综合度、信息来源广度、是否面向用户的最终成品”，给出 complexityScore(0~100)、effort(off|low|medium|high|xhigh|max) 与一句大白话 effortReason（说明为什么用这个档位最合适且最省钱）。',
        '',
        `当前环境真实可用工具能力：${capabilities.join(', ')}（凡带有 web 能力即可直接联网核验最新信息，严禁臆断“没有实时接口”；凡带有 shell 能力即可编写脚本精确计算与作图）。`,
        `当前用户偏好的智能选档原则：${policyDesc}。`,
        '',
        '硬性设计规则：',
        '1. 凡涉及统计、计算、模拟、图表或网页拼装，设 computeToCode=true 且 capabilities 包含 shell（绝不让大模型靠文字心算）。',
        '2. 并行步骤必须约定好共享文件路径和 requiredKeys，严禁各自乱起字段名。',
        '3. 只给真正交付给用户看的最终成果步骤设 deliverable=true（切勿把质检过程文件当成品）。',
        '4. 使用 chars 校验时只设 min 下限，不要无故设 max 截断长报告。',
        '5. 若任务要求事实核查、来源核验、数据验收或独立复核，必须安排至少一个 role="verify" 的独立核对步骤（不设为最终成品），覆盖关键事实/数字要素；启用副手模型时该步骤会自动用核对副手模型执行。',
        '',
        '【必须逐条覆盖的用户条款】',
        clauseLines.join('\n'),
        '',
        '严格只输出一个合法 JSON 对象（不要加解释或多余文字）：',
        JSON.stringify({
            title: '20字以内简明总标题',
            decompositionRationale: '先用1步联网抓全数据与事实并做交叉印证，再用本地脚本做量化精算，最后深度整合正反面推演并生成易读终稿，兼顾全面深度与极省额度。',
            factors: [
                {
                    axis: 'core_drivers',
                    title: '核心驱动维度',
                    whyItMatters: '决定核心结论深度的主变量',
                    evidenceMethod: 'web',
                },
            ],
            contract: {
                sharedFiles: [
                    { path: 'workplan/facts.json', producer: 'U1', format: 'json', requiredKeys: ['sources', 'findings', 'gaps'] },
                ],
                namingRules: ['所有中间与终稿文件统一写入约定路径，不留未替换占位符'],
            },
            units: [
                {
                    id: 'U1',
                    title: '多源实证与资料采集',
                    role: 'collect',
                    objective: '...',
                    dependsOn: [],
                    capabilities: ['read', 'write', 'web'],
                    computeToCode: false,
                    deliverable: false,
                    factorIds: ['F1'],
                    clauseIds: ['C1'],
                    outputs: ['workplan/facts.json'],
                    checks: [{ kind: 'file_exists', path: 'workplan/facts.json' }],
                    complexityScore: 28,
                    effort: 'low',
                    effortReason: '本步重在按字段联网核验并存盘，无需复杂深思，用轻快省钱档最划算。',
                },
            ],
        }),
        '',
        charterPromptBlock(buildTaskCharter(ledger)),
        '',
        '【用户融合需求全文】',
        ledger.fusedBrief,
    ].join('\n');
}
export function buildPlannerPrompt(ledger, factors, capabilities) {
    const factorLines = factors.map((f) => `- ${f.id} [${f.axis}] ${f.title} (建议查证方式=${f.evidenceMethod}): ${f.whyItMatters}`);
    const clauseLines = ledger.mandatoryClauses.map((c) => `- ${c.id}: ${c.text}`);
    return [
        '你是极致高效的工程与研究总设计师。请将上方需求与下方全景要素，拆解为 3～8 个高内聚执行单元（禁止过度碎片化成十几个零碎步骤）。',
        `环境实际可用工具能力：${capabilities.join(', ')}。`,
        '',
        '硬性设计规则：',
        '1. 并行单元必须共享同一份前置文件/字段契约（contract.sharedFiles），严禁各自发明字段导致后期合并失败。',
        '2. 凡涉及数字统计、模拟、批量校验、图表坐标或程序构造，必须设置 computeToCode=true 且 capabilities 包含 shell（绝不让大模型靠文字硬算）。',
        '3. 凡需要最新外部事实、新闻、行情、政策或资料查证的步骤，capabilities 必须保留 web（如果有）。',
        '4. 每一个关键要素(factorIds)和每一条用户强制要求(clauseIds)都必须明确分配给至少一个单元。',
        '5. 只能对真正面向用户交付的最终成品步骤标记 deliverable=true（切勿把过程质检日志标成 deliverable）。',
        '6. 若使用 chars 校验字数，只需设 min 下限（不要强行限制 max），除非用户明确限定总字数上限。',
        '7. 必须为每个单元评估 complexityScore(0~100)、effort(off|low|medium|high|xhigh|max) 与一句大白话 effortReason。',
        '8. 若任务要求事实核查、来源核验、数据验收或独立复核，必须安排至少一个 role="verify" 的独立核对步骤（不设为最终成品）；启用副手模型时该步骤会自动用核对副手模型执行。',
        '',
        '【必须覆盖的全景要素清单】',
        factorLines.join('\n'),
        '',
        '【必须覆盖的用户条款】',
        clauseLines.join('\n'),
        '',
        '请严格只输出 JSON 对象：',
        JSON.stringify({
            title: '简明总标题',
            contract: {
                sharedFiles: [
                    { path: 'workplan/facts.json', producer: 'U1', format: 'json', requiredKeys: ['sources', 'findings'] },
                ],
                namingRules: ['所有中间与终稿文件统一写入约定路径'],
            },
            units: [
                {
                    id: 'U1',
                    title: '实证与资料采集',
                    role: 'collect',
                    objective: '...',
                    dependsOn: [],
                    capabilities: ['read', 'write', 'web'],
                    computeToCode: false,
                    deliverable: false,
                    factorIds: ['F1'],
                    clauseIds: ['C1'],
                    outputs: ['workplan/facts.json'],
                    checks: [{ kind: 'file_exists', path: 'workplan/facts.json' }],
                    complexityScore: 28,
                    effort: 'low',
                    effortReason: '搜集核实资料并结构化存盘，用轻快档即可高效完成。',
                },
            ],
        }),
        '',
        charterPromptBlock(buildTaskCharter(ledger)),
        '',
        '【用户融合需求全文】',
        ledger.fusedBrief,
    ].join('\n');
}
function sanitizeChecks(rawChecks, outputs) {
    const out = [];
    if (Array.isArray(rawChecks)) {
        for (const item of rawChecks) {
            if (!item || typeof item !== 'object')
                continue;
            const r = item;
            const path = typeof r.path === 'string' && r.path.trim() ? r.path.trim() : outputs[0];
            if (!path)
                continue;
            switch (r.kind) {
                case 'file_exists':
                    out.push({ kind: 'file_exists', path });
                    break;
                case 'json_keys': {
                    // json_keys 只能用于 .json 文件，禁止给 .html/.md 产物误塞 JSON 结构校验
                    if (!path.toLowerCase().endsWith('.json'))
                        break;
                    const keys = Array.isArray(r.requiredKeys)
                        ? r.requiredKeys.filter((k) => typeof k === 'string' && k.trim().length > 0)
                        : [];
                    if (keys.length > 0)
                        out.push({ kind: 'json_keys', path, requiredKeys: keys });
                    break;
                }
                case 'chars': {
                    const bounds = normalizeCharsBounds(typeof r.min === 'number' ? r.min : undefined, typeof r.max === 'number' ? r.max : undefined);
                    out.push(bounds.max !== undefined
                        ? { kind: 'chars', path, min: bounds.min, max: bounds.max }
                        : { kind: 'chars', path, min: bounds.min });
                    break;
                }
                case 'no_empty_slots':
                    out.push({ kind: 'no_empty_slots', path });
                    break;
                case 'deliverable_clean':
                    out.push({ kind: 'deliverable_clean', path });
                    break;
                case 'evidence_coverage': {
                    const fids = Array.isArray(r.requiredFactorIds)
                        ? r.requiredFactorIds.filter((k) => typeof k === 'string' && k.trim().length > 0).map(asFactorId)
                        : [];
                    if (fids.length > 0)
                        out.push({ kind: 'evidence_coverage', path, requiredFactorIds: fids });
                    break;
                }
                case 'must_include': {
                    const patterns = Array.isArray(r.patterns)
                        ? r.patterns.filter((k) => typeof k === 'string' && k.length > 0)
                        : [];
                    if (patterns.length > 0)
                        out.push({ kind: 'must_include', path, patterns });
                    break;
                }
            }
        }
    }
    for (const filePath of outputs) {
        if (!out.some((c) => c.path === filePath && c.kind === 'file_exists')) {
            out.unshift({ kind: 'file_exists', path: filePath });
        }
    }
    return out;
}
/** 拓扑检测并自动打破意外环依赖，确保调度永不死锁。 */
function enforceAcyclicDependencies(units) {
    const indexById = new Map();
    units.forEach((u, idx) => indexById.set(u.id, idx));
    return units.map((u, idx) => {
        const validDeps = u.dependsOn.filter((dep) => {
            const depIdx = indexById.get(dep);
            return depIdx !== undefined && depIdx < idx && dep !== u.id;
        });
        return { ...u, dependsOn: [...new Set(validDeps)] };
    });
}
/** 按依赖关系计算 1-based 执行阶段号（第 1 阶段、第 2 阶段…），并保持同阶段内稳定顺序。 */
export function computeTopologicalStages(units) {
    const stageById = new Map();
    const visiting = new Set();
    const unitMap = new Map(units.map((u) => [u.id, u]));
    const stageOf = (id) => {
        const cached = stageById.get(id);
        if (cached !== undefined)
            return cached;
        if (visiting.has(id))
            return 1;
        visiting.add(id);
        const spec = unitMap.get(id);
        let maxDep = 0;
        if (spec) {
            for (const dep of spec.dependsOn) {
                if (unitMap.has(dep) && dep !== id) {
                    maxDep = Math.max(maxDep, stageOf(dep));
                }
            }
        }
        visiting.delete(id);
        const stage = maxDep + 1;
        stageById.set(id, stage);
        return stage;
    };
    const enriched = units.map((u) => ({
        ...u,
        stageIndex: stageOf(u.id),
    }));
    return enriched
        .map((u, idx) => ({ u, idx }))
        .sort((a, b) => (a.u.stageIndex ?? 1) - (b.u.stageIndex ?? 1) || a.idx - b.idx)
        .map((x) => x.u);
}
/** 把共享黑板契约里的 requiredKeys 自动注入生产步骤的 0-Token 本地核对清单。 */
function injectContractChecks(units, contract) {
    const filesByProducer = new Map();
    for (const sf of contract.sharedFiles) {
        if (!sf.requiredKeys || sf.requiredKeys.length === 0)
            continue;
        const list = filesByProducer.get(sf.producer) ?? [];
        list.push(sf);
        filesByProducer.set(sf.producer, list);
    }
    if (filesByProducer.size === 0)
        return [...units];
    return units.map((u) => {
        const shared = filesByProducer.get(u.id);
        if (!shared || shared.length === 0)
            return u;
        const nextChecks = [...u.checks];
        for (const sf of shared) {
            if (!nextChecks.some((c) => c.kind === 'file_exists' && c.path === sf.path)) {
                nextChecks.unshift({ kind: 'file_exists', path: sf.path });
            }
            const lowerPath = sf.path.toLowerCase();
            const isJsonFile = sf.format === 'json' || lowerPath.endsWith('.json');
            const isHtmlFile = sf.format === 'html' || lowerPath.endsWith('.html');
            const keys = sf.requiredKeys ?? [];
            if (isJsonFile && keys.length > 0 && !nextChecks.some((c) => c.kind === 'json_keys' && c.path === sf.path)) {
                nextChecks.push({ kind: 'json_keys', path: sf.path, requiredKeys: keys });
            }
            if (isHtmlFile && !nextChecks.some((c) => c.kind === 'no_empty_slots' && c.path === sf.path)) {
                nextChecks.push({ kind: 'no_empty_slots', path: sf.path });
            }
        }
        return { ...u, checks: nextChecks };
    });
}
export function compilePlanDraft(params) {
    const now = Date.now();
    const availSet = new Set(params.availableCapabilities);
    const parsed = params.parsedUnits
        ? {
            units: params.parsedUnits,
            ...(params.parsedContract ? { contract: params.parsedContract } : {}),
            ...(params.decompositionRationale ? { decompositionRationale: params.decompositionRationale } : {}),
        }
        : tryParsePlannerJson(params.rawPlannerJson);
    const rawUnits = parsed?.units ?? buildDefaultCohesiveUnits(params.ledger, params.factors, params.availableCapabilities);
    const normalizedUnits = rawUnits.slice(0, MAX_UNITS).map((raw, idx) => {
        const id = asUnitId(raw.id || makeUnitId(idx));
        const role = VALID_ROLES.has(raw.role) ? raw.role : 'analyze';
        const rawEffort = normalizeReasoningEffort(raw.effort, role === 'collect' ? 'low' : role === 'synthesize' ? 'high' : 'medium');
        const effort = VALID_EFFORTS.has(rawEffort)
            ? rawEffort
            : role === 'collect'
                ? 'low'
                : role === 'synthesize'
                    ? 'high'
                    : 'medium';
        const requestedCaps = raw.capabilities.filter((c) => availSet.has(c));
        const caps = new Set(requestedCaps.length > 0 ? requestedCaps : ['read', 'write']);
        caps.add('read');
        caps.add('write');
        if (raw.computeToCode && availSet.has('shell'))
            caps.add('shell');
        if (role === 'collect' && availSet.has('web'))
            caps.add('web');
        const outputs = raw.outputs.length > 0 ? raw.outputs : [`workplan/unit_${idx + 1}.md`];
        const checks = sanitizeChecks(raw.checks, outputs);
        const isHtml = outputs.some((p) => p.toLowerCase().endsWith('.html'));
        if (isHtml && !checks.some((c) => c.kind === 'no_empty_slots')) {
            const htmlPath = outputs.find((p) => p.toLowerCase().endsWith('.html'));
            if (htmlPath)
                checks.push({ kind: 'no_empty_slots', path: htmlPath });
        }
        const baseSpec = {
            id,
            title: raw.title || `步骤 ${idx + 1}`,
            role,
            objective: raw.objective || raw.title || `完成步骤 ${idx + 1}`,
            dependsOn: raw.dependsOn.map(asUnitId),
            capabilities: [...caps],
            computeToCode: Boolean(raw.computeToCode || role === 'compute'),
            deliverable: Boolean(raw.deliverable),
            factorIds: raw.factorIds.map(asFactorId),
            clauseIds: [...raw.clauseIds],
            outputs,
            checks,
            effort,
            ...(typeof raw.complexityScore === 'number' ? { complexityScore: raw.complexityScore } : {}),
            ...(raw.effortReason ? { effortReason: raw.effortReason } : {}),
        };
        const assessed = assessUnitComplexity(baseSpec);
        return {
            ...baseSpec,
            complexityScore: assessed.score,
            effortReason: assessed.reason,
            effort: raw.effort && VALID_EFFORTS.has(rawEffort) ? rawEffort : assessed.idealEffort,
        };
    });
    // 确保至少有 3 个有效单元，否则回落到通用 4 步内聚结构
    const boundedUnits = normalizedUnits.length >= MIN_UNITS
        ? normalizedUnits
        : computeTopologicalStages(buildDefaultCohesiveUnitsSpecs(params.ledger, params.factors, params.availableCapabilities));
    const acyclic = enforceAcyclicDependencies(boundedUnits);
    // 确保至少有一个明确标 deliverable=true 的真正交付步骤（优先选最后一个 synthesize，而不是 verify/qc 日志）
    let deliverableIdx = acyclic.findIndex((u) => u.deliverable && u.role !== 'verify');
    if (deliverableIdx === -1) {
        deliverableIdx = [...acyclic].reverse().findIndex((u) => u.role === 'synthesize');
        if (deliverableIdx !== -1)
            deliverableIdx = acyclic.length - 1 - deliverableIdx;
    }
    if (deliverableIdx === -1) {
        deliverableIdx = acyclic.length - 1;
    }
    const isSelfPluginTask = /dsh-workplan/i.test(params.ledger.originalTask);
    const withDeliverable = acyclic.map((u, idx) => {
        const isDeliv = idx === deliverableIdx || (u.deliverable && u.role !== 'verify');
        if (!isDeliv || isSelfPluginTask) {
            return { ...u, deliverable: isDeliv };
        }
        const nextChecks = [...u.checks];
        for (const outPath of u.outputs) {
            const lower = outPath.toLowerCase();
            if ((lower.endsWith('.html') || lower.endsWith('.md')) && !nextChecks.some((c) => c.kind === 'deliverable_clean' && c.path === outPath)) {
                nextChecks.push({ kind: 'deliverable_clean', path: outPath });
            }
        }
        return {
            ...u,
            deliverable: true,
            checks: nextChecks,
        };
    });
    // 保证 100% 要素与用户条款都有明确责任步骤（漏掉的自动绑定到分析/合成步骤）
    const fallbackOwnerIdx = Math.max(0, deliverableIdx > 0 ? deliverableIdx : withDeliverable.length - 1);
    const coveredUnits = ensureFullCoverage(withDeliverable, params.factors, params.ledger, fallbackOwnerIdx);
    const stagedUnits = computeTopologicalStages(coveredUnits);
    // 回写 FactorItem.assignedUnits 与 Ledger.coveredByUnits
    const factorUnitsMap = new Map();
    const clauseUnitsMap = new Map();
    for (const u of stagedUnits) {
        for (const fid of u.factorIds) {
            const arr = factorUnitsMap.get(fid) ?? [];
            arr.push(u.id);
            factorUnitsMap.set(fid, arr);
        }
        for (const cid of u.clauseIds) {
            const arr = clauseUnitsMap.get(cid) ?? [];
            arr.push(u.id);
            clauseUnitsMap.set(cid, arr);
        }
    }
    const assignedFactors = params.factors.map((f) => ({
        ...f,
        assignedUnits: factorUnitsMap.get(f.id) ?? [stagedUnits[fallbackOwnerIdx].id],
    }));
    const updatedLedger = assignClauseCoverage(params.ledger, clauseUnitsMap);
    const contract = parsed?.contract ?? {
        sharedFiles: stagedUnits.flatMap((u) => u.outputs.map((path) => ({
            path,
            producer: u.id,
            format: path.endsWith('.json')
                ? 'json'
                : path.endsWith('.html')
                    ? 'html'
                    : path.endsWith('.md')
                        ? 'md'
                        : 'text',
        }))),
        namingRules: ['并行阶段禁止互改同一文件；所有交付成果先写盘再登记摘要'],
    };
    const finalUnitsSpec = injectContractChecks(stagedUnits, contract);
    const units = finalUnitsSpec.map((spec) => ({
        spec,
        state: 'pending',
        attempts: 0,
        repairRounds: 0,
        ...(spec.effortReason ? { effortReason: spec.effortReason } : {}),
        tokens: emptyUsage(),
    }));
    const title = parsed?.title ||
        params.title ||
        params.ledger.originalTask.replace(/\s+/g, ' ').trim().slice(0, 48) ||
        '复杂任务工作计划';
    const rationale = (typeof params.decompositionRationale === 'string' && params.decompositionRationale.trim()) ||
        parsed?.decompositionRationale ||
        `已按融合需求与 ${assignedFactors.length} 项关键维度，自适应拆解为 ${units.length} 个高内聚阶段步骤并匹配对应思考档位。`;
    return {
        schemaVersion: SCHEMA_VERSION,
        id: asPlanId(params.planId ?? `wp12-${Date.now().toString(36).slice(-6)}`),
        sessionId: asSessionId(params.sessionId),
        cwd: params.cwd,
        title,
        state: 'ready',
        decompositionRationale: rationale,
        charter: buildTaskCharter(updatedLedger),
        availableCapabilities: [...params.availableCapabilities],
        ledger: updatedLedger,
        compiledLedgerRevision: updatedLedger.revision,
        factors: assignedFactors,
        contract,
        blackboard: [],
        units,
        budget: createSmartBudget(units, params.settings, params.budgetHistory),
        usage: emptyUsage(),
        pendingQuestions: [],
        events: [
            {
                timestamp: now,
                kind: 'created',
                text: `已完成全维度分析并生成 ${units.length} 个高内聚步骤`,
            },
        ],
        createdAt: now,
        updatedAt: now,
        archived: false,
    };
}
function ensureFullCoverage(units, factors, ledger, fallbackIdx) {
    const assignedFactors = new Set();
    const assignedClauses = new Set();
    for (const u of units) {
        u.factorIds.forEach((f) => assignedFactors.add(f));
        u.clauseIds.forEach((c) => assignedClauses.add(c));
    }
    const missingFactors = factors.map((f) => f.id).filter((id) => !assignedFactors.has(id));
    const missingClauses = ledger.mandatoryClauses.map((c) => c.id).filter((id) => !assignedClauses.has(id));
    if (missingFactors.length === 0 && missingClauses.length === 0)
        return units;
    return units.map((u, idx) => {
        if (idx !== fallbackIdx)
            return u;
        const nextFactors = [...new Set([...u.factorIds, ...missingFactors])];
        const nextClauses = [...new Set([...u.clauseIds, ...missingClauses])];
        const nextChecks = [...u.checks];
        if (u.deliverable && u.outputs[0] && nextFactors.length > 0 && !nextChecks.some((c) => c.kind === 'evidence_coverage')) {
            nextChecks.push({
                kind: 'evidence_coverage',
                path: u.outputs[0],
                requiredFactorIds: nextFactors,
            });
        }
        return {
            ...u,
            factorIds: nextFactors,
            clauseIds: nextClauses,
            checks: nextChecks,
        };
    });
}
export function parseJointPlanJson(raw, capabilities) {
    const parsed = tryParsePlannerJson(raw);
    if (!parsed)
        return null;
    const factorParsed = raw ? parseFactorDiscoveryJson(raw, capabilities) : null;
    return {
        ...parsed,
        ...(factorParsed && factorParsed.factors.length >= 2 ? { factors: factorParsed.factors } : {}),
        ...(factorParsed && !parsed.title ? { title: factorParsed.title } : {}),
    };
}
function tryParsePlannerJson(raw) {
    if (!raw)
        return null;
    const match = /\{[\s\S]*\}/.exec(raw);
    if (!match)
        return null;
    let parsed;
    try {
        parsed = JSON.parse(match[0]);
    }
    catch {
        return null;
    }
    if (!parsed || typeof parsed !== 'object')
        return null;
    const rec = parsed;
    if (!Array.isArray(rec.units) || rec.units.length === 0)
        return null;
    const units = [];
    for (const item of rec.units) {
        if (!item || typeof item !== 'object')
            continue;
        const u = item;
        const effortReason = typeof u.effortReason === 'string' && u.effortReason.trim() ? u.effortReason.trim() : undefined;
        const complexityScore = typeof u.complexityScore === 'number' && Number.isFinite(u.complexityScore)
            ? Math.max(5, Math.min(100, Math.round(u.complexityScore)))
            : undefined;
        units.push({
            id: typeof u.id === 'string' ? u.id : `U${units.length + 1}`,
            title: typeof u.title === 'string' ? u.title : `步骤 ${units.length + 1}`,
            role: typeof u.role === 'string' ? u.role : 'analyze',
            objective: typeof u.objective === 'string' ? u.objective : '',
            dependsOn: Array.isArray(u.dependsOn) ? u.dependsOn.filter((x) => typeof x === 'string') : [],
            capabilities: Array.isArray(u.capabilities)
                ? u.capabilities.filter((x) => x === 'read' || x === 'write' || x === 'shell' || x === 'web')
                : ['read', 'write'],
            computeToCode: Boolean(u.computeToCode),
            deliverable: Boolean(u.deliverable),
            factorIds: Array.isArray(u.factorIds) ? u.factorIds.filter((x) => typeof x === 'string') : [],
            clauseIds: Array.isArray(u.clauseIds) ? u.clauseIds.filter((x) => typeof x === 'string') : [],
            outputs: Array.isArray(u.outputs) ? u.outputs.filter((x) => typeof x === 'string') : [],
            checks: u.checks,
            effort: typeof u.effort === 'string' ? u.effort : 'medium',
            ...(complexityScore !== undefined ? { complexityScore } : {}),
            ...(effortReason !== undefined ? { effortReason } : {}),
        });
    }
    if (units.length === 0)
        return null;
    const rawContract = rec.contract && typeof rec.contract === 'object' ? rec.contract : null;
    let contract;
    if (rawContract && Array.isArray(rawContract.sharedFiles)) {
        const sharedFiles = [];
        for (const sf of rawContract.sharedFiles) {
            if (!sf || typeof sf !== 'object')
                continue;
            const r = sf;
            if (typeof r.path !== 'string' || typeof r.producer !== 'string')
                continue;
            const format = r.format === 'json' || r.format === 'html' || r.format === 'md' || r.format === 'text'
                ? r.format
                : 'text';
            const reqKeys = Array.isArray(r.requiredKeys)
                ? r.requiredKeys.filter((k) => typeof k === 'string')
                : undefined;
            const slots = Array.isArray(r.slots)
                ? r.slots.filter((s) => typeof s === 'string')
                : undefined;
            sharedFiles.push({
                path: r.path,
                producer: asUnitId(r.producer),
                format,
                ...(reqKeys ? { requiredKeys: reqKeys } : {}),
                ...(slots ? { slots } : {}),
            });
        }
        const namingRules = Array.isArray(rawContract.namingRules)
            ? rawContract.namingRules.filter((x) => typeof x === 'string')
            : [];
        contract = { sharedFiles, namingRules };
    }
    const rationale = typeof rec.decompositionRationale === 'string' && rec.decompositionRationale.trim()
        ? rec.decompositionRationale.trim().slice(0, 320)
        : undefined;
    return {
        ...(typeof rec.title === 'string' && rec.title.trim() ? { title: rec.title.trim() } : {}),
        ...(rationale ? { decompositionRationale: rationale } : {}),
        ...(contract ? { contract } : {}),
        units,
    };
}
/**
 * ①大步裂解（12.3.0 智能拆解增补）：把一个修补两轮仍不通过的受阻大步骤，
 * 按其验收缺口裂解成 2~3 个链式小步骤（一道大菜总做砸，就拆成备料/烹制/摆盘三道小工序）。
 * - 中间小步：目标单一、只专注消化分到的缺口并写出中间产物（轻/中档即可）；
 * - 收尾小步：完整继承原步骤的目标、产物、校验、要素/条款责任与成品标记；
 * - 全部继承共享契约能力；下游依赖自动改接到收尾小步，拓扑阶段重算，绝不产生环。
 * 纯函数、零模型调用；裂解经用户确认后由 control(split_unit) 触发。
 */
export function splitBlockedUnitIntoSteps(plan, unitId) {
    const idx = plan.units.findIndex((u) => u.spec.id === unitId && u.state === 'blocked');
    if (idx === -1)
        return null;
    const source = plan.units[idx];
    const spec = source.spec;
    const gaps = source.verifyResult?.gaps ?? [];
    const partCount = gaps.length >= 3 ? 3 : 2;
    const parts = [];
    const gapChunkSize = Math.ceil(gaps.length / partCount);
    for (let i = 0; i < partCount; i += 1) {
        const partId = `${spec.id}s${i + 1}`;
        const prevPartId = i === 0 ? undefined : `${spec.id}s${i}`;
        const isFinal = i === partCount - 1;
        if (isFinal) {
            const gapLines = gaps.length > 0 ? gaps.join('\n') : '（无明细缺口描述，按原验收标准完整产出）';
            parts.push({
                ...spec,
                id: partId,
                title: `${spec.title}·裂解收尾`,
                objective: `【裂解收尾 ${partCount}/${partCount}】汇总前序裂解步骤的中间结论，按原目标产出完整产物，并逐条消掉以下验收缺口：\n${gapLines}`,
                dependsOn: prevPartId ? [prevPartId] : [...spec.dependsOn],
                computeToCode: spec.computeToCode,
                effort: spec.effort,
                ...(spec.complexityScore !== undefined ? { complexityScore: spec.complexityScore } : {}),
                ...(spec.effortReason ? { effortReason: spec.effortReason } : {}),
            });
            continue;
        }
        const group = gaps.slice(i * gapChunkSize, (i + 1) * gapChunkSize);
        const groupText = group.length > 0 ? group.join('\n') : '（本段暂无明细缺口，先完成该段准备工作并如实记录进展）';
        parts.push({
            id: partId,
            title: `${spec.title}·裂解${i + 1}/${partCount}`,
            role: spec.role === 'synthesize' ? 'analyze' : spec.role,
            objective: `【大步裂解 ${i + 1}/${partCount}】本步只专注消化以下验收缺口，把依据与中间结论如实写入产物（查不到的登记缺口，严禁编造）：\n${groupText}`,
            dependsOn: prevPartId
                ? [prevPartId]
                : [...spec.dependsOn],
            capabilities: [...spec.capabilities],
            computeToCode: false,
            deliverable: false,
            factorIds: [],
            clauseIds: [],
            outputs: [`workplan/${spec.id.toLowerCase()}_split${i + 1}.md`],
            checks: [{ kind: 'file_exists', path: `workplan/${spec.id.toLowerCase()}_split${i + 1}.md` }],
            effort: spec.role === 'collect' ? 'low' : 'medium',
            effortReason: '裂解后的小步目标单一，用轻/中档专注补齐缺口即可，不必全程开高档。',
        });
    }
    const finalPartId = `${spec.id}s${partCount}`;
    const rebuilt = [];
    for (const unit of plan.units) {
        if (unit.spec.id === unitId) {
            for (const partSpec of parts) {
                rebuilt.push({
                    spec: partSpec,
                    state: 'pending',
                    attempts: 0,
                    repairRounds: 0,
                    ...(partSpec.effortReason ? { effortReason: partSpec.effortReason } : {}),
                    tokens: emptyUsage(),
                });
            }
            continue;
        }
        if (unit.spec.dependsOn.includes(unitId)) {
            rebuilt.push({
                ...unit,
                spec: {
                    ...unit.spec,
                    dependsOn: unit.spec.dependsOn.map((d) => (d === unitId ? finalPartId : d)),
                },
            });
            continue;
        }
        rebuilt.push(unit);
    }
    const stagedSpecs = computeTopologicalStages(rebuilt.map((u) => u.spec));
    const specById = new Map(stagedSpecs.map((s) => [s.id, s]));
    const staged = rebuilt.map((u) => ({ ...u, spec: specById.get(u.spec.id) ?? u.spec }));
    // 要素/条款责任改接：原步骤名下全部改挂到收尾小步（覆盖率不变）。
    const remapAssigned = (ids) => ids.map((id) => (id === unitId ? finalPartId : id));
    const factors = plan.factors.map((f) => ({ ...f, assignedUnits: remapAssigned(f.assignedUnits) }));
    const mandatoryClauses = plan.ledger.mandatoryClauses.map((c) => ({
        ...c,
        coveredByUnits: remapAssigned(c.coveredByUnits),
    }));
    const splitPlan = {
        ...plan,
        units: staged,
        factors,
        ledger: { ...plan.ledger, mandatoryClauses },
    };
    return appendPlanEvent(splitPlan, 'unit_split', `${unitId}（${spec.title}）已按缺口裂解为 ${partCount} 个链式小步骤：${parts.map((p) => p.id).join(' → ')}；要素/条款责任与下游依赖已改接到收尾小步 ${finalPartId}。继续执行时从裂解后的第一步接着跑。`, { operator: 'plugin', reason: '空转熔断后用户选择大步裂解', before: unitId, after: parts.map((p) => p.id).join(',') });
}
function buildDefaultCohesiveUnits(ledger, factors, capabilities) {
    const hasWeb = capabilities.includes('web');
    const hasShell = capabilities.includes('shell');
    const allFids = factors.map((f) => f.id);
    const allCids = ledger.mandatoryClauses.map((c) => c.id);
    const collectFids = factors
        .filter((f) => f.axis === 'core_drivers' || f.axis === 'external_variables')
        .map((f) => f.id);
    const computeFids = factors.filter((f) => f.evidenceMethod === 'compute' || f.axis === 'evidence_gaps').map((f) => f.id);
    const riskFids = factors.filter((f) => f.axis === 'risks_counterexamples').map((f) => f.id);
    return [
        {
            id: 'U1',
            title: '全景实证与多源事实采集',
            role: 'collect',
            objective: '全面检索并核实与任务核心驱动、外部环境变量、最新动态相关的真实数据与材料，查不到的如实登记缺口。',
            dependsOn: [],
            capabilities: hasWeb ? ['read', 'write', 'web'] : ['read', 'write'],
            computeToCode: false,
            deliverable: false,
            factorIds: collectFids.length > 0 ? collectFids : allFids.slice(0, 2),
            clauseIds: allCids,
            outputs: ['workplan/u1_evidence.json'],
            checks: [
                { kind: 'file_exists', path: 'workplan/u1_evidence.json' },
                { kind: 'json_keys', path: 'workplan/u1_evidence.json', requiredKeys: ['sources', 'findings', 'gaps'] },
            ],
            effort: 'low',
        },
        {
            id: 'U2',
            title: '程序计算与量化/逻辑核验',
            role: 'compute',
            objective: '凡涉及数值统计、概率模拟、公式验证或批量结构处理，编写脚本通过本地命令行算出精确结论并保存。',
            dependsOn: ['U1'],
            capabilities: hasShell ? ['read', 'write', 'shell'] : ['read', 'write'],
            computeToCode: hasShell,
            deliverable: false,
            factorIds: computeFids.length > 0 ? computeFids : allFids.slice(0, 3),
            clauseIds: allCids,
            outputs: ['workplan/u2_computed.json'],
            checks: [
                { kind: 'file_exists', path: 'workplan/u2_computed.json' },
                { kind: 'json_keys', path: 'workplan/u2_computed.json', requiredKeys: ['metrics', 'assumptions'] },
            ],
            effort: 'medium',
        },
        {
            id: 'U3',
            title: '全维度深度分析与反例推演',
            role: 'analyze',
            objective: '结合实证与精确计算结果，逐一深挖全部核心驱动要素、外部变量、正反论据及成立前提，形成有理有据的分析底稿。',
            dependsOn: ['U1', 'U2'],
            capabilities: hasWeb ? ['read', 'write', 'web'] : ['read', 'write'],
            computeToCode: false,
            deliverable: false,
            factorIds: riskFids.length > 0 ? [...new Set([...allFids])] : allFids,
            clauseIds: allCids,
            outputs: ['workplan/u3_analysis.md'],
            checks: [
                { kind: 'file_exists', path: 'workplan/u3_analysis.md' },
                { kind: 'chars', path: 'workplan/u3_analysis.md', min: 600 },
                { kind: 'evidence_coverage', path: 'workplan/u3_analysis.md', requiredFactorIds: allFids },
            ],
            effort: 'high',
        },
        {
            id: 'U4',
            title: '最终成品装配与全量核对',
            role: 'synthesize',
            objective: '严格对齐用户所有要求与全维度分析结果，生成完整、无空槽、事实与缺口诚实标注的最终交付成品。',
            dependsOn: ['U1', 'U2', 'U3'],
            capabilities: hasShell ? ['read', 'write', 'shell'] : ['read', 'write'],
            computeToCode: hasShell,
            deliverable: true,
            factorIds: allFids,
            clauseIds: allCids,
            outputs: ['workplan/final_deliverable.md'],
            checks: [
                { kind: 'file_exists', path: 'workplan/final_deliverable.md' },
                { kind: 'chars', path: 'workplan/final_deliverable.md', min: 800 },
                { kind: 'no_empty_slots', path: 'workplan/final_deliverable.md' },
                { kind: 'evidence_coverage', path: 'workplan/final_deliverable.md', requiredFactorIds: allFids },
            ],
            effort: 'high',
        },
    ];
}
function buildDefaultCohesiveUnitsSpecs(ledger, factors, capabilities) {
    const raw = buildDefaultCohesiveUnits(ledger, factors, capabilities);
    const avail = new Set(capabilities);
    return raw.map((u) => {
        const spec = {
            id: asUnitId(u.id),
            title: u.title,
            role: u.role,
            objective: u.objective,
            dependsOn: u.dependsOn.map(asUnitId),
            capabilities: u.capabilities.filter((c) => avail.has(c)),
            computeToCode: u.computeToCode,
            deliverable: u.deliverable,
            factorIds: u.factorIds.map(asFactorId),
            clauseIds: u.clauseIds,
            outputs: u.outputs,
            checks: sanitizeChecks(u.checks, u.outputs),
            effort: u.effort,
        };
        const assessed = assessUnitComplexity(spec);
        return {
            ...spec,
            complexityScore: assessed.score,
            effortReason: assessed.reason,
        };
    });
}
