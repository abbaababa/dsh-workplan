/**
 * [3.5.0] Causal Order / Triplet Prompting + MACoT（多智能体协作合成思维链）底层引擎（零依赖纯函数核）。
 *
 * 结合两篇核心方法学：
 *  1. Causal Order & Triplet Prompting（arXiv:2310.15117《Causal Order: The Key to Leveraging Imperfect Experts》）：
 *     - 以严密无环「因果拓扑序（Causal Order）」作为稳定输出接口，而非让大模型一次手搓无错全图；
 *     - 在预校验阶段自动按无环拓扑序归位倒置计划（0 次重生成重试，直接砍掉整单返工开销）；
 *     - 用三元组 (前因 X, 中介 Z, 后果 Y) 区分「直接因果」与「经由 Z 的间接冗余」，剪除冗余祖先重复摘要；
 *     - 仅当因果熵分 ≥ 40（隐含跨任务互指、共享写文件冲突、多支线无校验汇合、根因档位倒置等）时，
 *       才复用 Attempt 1 KV 缓存发 1 次微补丁式 Triplet 消歧（只回 `{"ok":true}` 或极小边补丁，绝不重写整份计划）。
 *  2. MACoT（AAAI 2026《MACoT: Synthesizing Chains of Thought for Small Models via Multi-Agent Collaboration》）：
 *     - 提取上游已验收的「结论 + 推理步骤链 + 校验事实 + 产物路径 + 防坑规则」形成 ≤240 字结构化 MACoT 胶囊；
 *     - 下游专家与部门直接站在胶囊上增量推进、做 1 次适度定点复核，省掉重读长散文与高价空转长思考链，
 *       在极低 token 消耗下实现远超单兵蛮干的任务交付质量。
 *
 * 设计红线：不 import plan.ts / runtime.ts / llm-rules.ts，保持零循环依赖与字节级确定性。
 */
const EFFORT_WEIGHT = {
    low: 1,
    medium: 1.5,
    high: 2,
    xhigh: 2.5,
    max: 3,
};
const ORDERED_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const CONVERGENCE_GUARD_RE = /一致|核对|对齐|冲突|矛盾|整合|校验|汇总|对比|交叉|reconcil|consisten|conflict|integrat|verify/i;
const LEAF_MECHANICAL_RE = /整理|汇总|格式|润色|排版|清单|摘要|复制|归档|文档|README|CHANGELOG|format|summary|copy|list/i;
// [3.5.3] 保护硬核工程、安全鉴权、金融投研决策、法务合规与深度研判收尾叶节点，绝不静默降档削弱质量
const HARD_ENGINEERING_RE = /架构|重构|根因|安全|漏洞|越权|鉴权|审计|并发|算法|核心|诊断|排查|修复|投资|估值|策略|风控|决策|研判|法务|合规|推演|终审|debug|architect|refactor|security|vuln|auth|audit|root.?cause|strategy|valuation|decision|compliance/i;
const ARTIFACT_PATH_RE = /(?:^|[\s(（"'`\[,;：:])((?:\.{0,2}\/|reports\/|src\/|docs\/|tests\/)?[A-Za-z0-9_.\-\/]+\.[A-Za-z][A-Za-z0-9]{0,7})(?=$|[\s,，。；、)）\]"'`])/g;
const EVIDENCE_STRIP_RE = /<!--\s*(?:WORKPLAN_EVIDENCE|DSH-WORKPLAN[^\s>]*)\s*:?(?:START|BEGIN)?\s*-->[\s\S]*?(?:<!--\s*(?:WORKPLAN_EVIDENCE|DSH-WORKPLAN[^\s>]*)\s*:?END\s*-->|$)/gi;
function clipText(value, max) {
    const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
    if (!text)
        return '';
    return text.length > max ? `${text.slice(0, Math.max(1, max - 1))}…` : text;
}
function asStringList(value) {
    if (!Array.isArray(value))
        return [];
    return value.map((item) => (typeof item === 'string' ? item.trim() : '')).filter(Boolean);
}
function normalizeArtifactToken(raw) {
    return raw.trim().replace(/^\.\//, '');
}
function extractArtifactPathTokens(items) {
    const tokens = new Set();
    const list = Array.isArray(items) ? items : (typeof items === 'string' ? [items] : []);
    for (const item of list) {
        if (typeof item !== 'string' || !item.trim())
            continue;
        ARTIFACT_PATH_RE.lastIndex = 0;
        for (const match of item.matchAll(ARTIFACT_PATH_RE)) {
            const candidate = normalizeArtifactToken(String(match[1] ?? ''));
            if (candidate.length < 4)
                continue;
            if (!candidate.includes('/') && /^v?\d+\./i.test(candidate))
                continue;
            tokens.add(candidate);
        }
    }
    return tokens;
}
function activeSubtasks(plan) {
    if (!plan || !Array.isArray(plan.stages))
        return [];
    const items = [];
    let orderIndex = 0;
    for (let stageIndex = 0; stageIndex < plan.stages.length; stageIndex += 1) {
        const stage = plan.stages[stageIndex];
        const subtasks = Array.isArray(stage?.subtasks) ? stage.subtasks : [];
        for (const subtask of subtasks) {
            if (!subtask || typeof subtask.id !== 'string' || !subtask.id.trim())
                continue;
            if (subtask.supersededAt)
                continue;
            items.push({ stageIndex, orderIndex, subtask });
            orderIndex += 1;
        }
    }
    return items;
}
function kahnTopologicalSort(ids, orderIndexOf, parentsOf, childrenOf) {
    const inDegree = new Map();
    const queue = [];
    for (const id of ids) {
        const deg = parentsOf(id).length;
        inDegree.set(id, deg);
        if (deg === 0)
            queue.push(id);
    }
    queue.sort((a, b) => orderIndexOf(a) - orderIndexOf(b));
    const sorted = [];
    while (queue.length > 0) {
        const curr = queue.shift();
        sorted.push(curr);
        for (const child of childrenOf(curr)) {
            const nextDeg = (inDegree.get(child) ?? 0) - 1;
            inDegree.set(child, nextDeg);
            if (nextDeg === 0) {
                queue.push(child);
                queue.sort((a, b) => orderIndexOf(a) - orderIndexOf(b));
            }
        }
    }
    return sorted.length === ids.length ? sorted : null;
}
function emptyAnalysis() {
    return {
        nodeCount: 0,
        edgeCount: 0,
        minimalEdgeCount: 0,
        maxDepth: 0,
        causalOrder: [],
        criticalPath: [],
        nodes: {},
        fanoutRoots: [],
        mediators: [],
        convergences: [],
        indirectShortcuts: [],
        implicitGaps: [],
        issues: [],
        tripletEntropyScore: 0,
        needsTripletPrompt: false,
    };
}
/**
 * [3.5.0] 预校验因果拓扑归位（0 额外模型调用，在 runPlanner 调 validatePlan 前执行）：
 *  1. 对存在倒置线性顺序但无环的 dependsOn 自动按 Kahn 因果拓扑序重排（保持原阶段非空槽数不变），
 *     彻底消灭大模型"依赖关系没错但数组先后写反"造成的整单重试浪费；
 *  2. 检测到真环（Kahn 不可全覆盖）或未知/非法结构时原样透传给 validatePlan 照常拒收；
 *  3. 基于 Triplet (X, Z, Y) 剔除已被中介 Z 完全传导吸收且无 X 独有直连产物的冗余依赖边。
 */
export function canonicalizePlanCausalOrder(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Array.isArray(raw.stages) || raw.stages.length === 0) {
        return { raw, reordered: false, prunedShortcuts: 0, notes: [] };
    }
    const stageSizes = [];
    const subtasks = [];
    const linearIndex = new Map();
    for (const stage of raw.stages) {
        if (!stage || typeof stage !== 'object' || !Array.isArray(stage.subtasks) || stage.subtasks.length === 0) {
            return { raw, reordered: false, prunedShortcuts: 0, notes: [] };
        }
        stageSizes.push(stage.subtasks.length);
        for (const sub of stage.subtasks) {
            if (!sub || typeof sub !== 'object' || typeof sub.id !== 'string' || !sub.id.trim()) {
                return { raw, reordered: false, prunedShortcuts: 0, notes: [] };
            }
            const id = sub.id.trim();
            if (linearIndex.has(id)) {
                return { raw, reordered: false, prunedShortcuts: 0, notes: [] };
            }
            linearIndex.set(id, subtasks.length);
            subtasks.push(sub);
        }
    }
    if (subtasks.length < 2) {
        return { raw, reordered: false, prunedShortcuts: 0, notes: [] };
    }
    const ids = subtasks.map((s) => String(s.id).trim());
    const parentsMap = new Map();
    const childrenMap = new Map();
    const subById = new Map();
    for (const sub of subtasks) {
        const id = String(sub.id).trim();
        subById.set(id, sub);
        parentsMap.set(id, []);
        childrenMap.set(id, []);
    }
    let inverted = false;
    for (const sub of subtasks) {
        const id = String(sub.id).trim();
        const deps = Array.isArray(sub.dependsOn)
            ? sub.dependsOn
            : (typeof sub.dependsOn === 'string' && sub.dependsOn.trim() ? [sub.dependsOn.trim()] : []);
        const uniqueParents = [];
        for (const rawDep of deps) {
            if (typeof rawDep !== 'string' || !rawDep.trim()) {
                return { raw, reordered: false, prunedShortcuts: 0, notes: [] };
            }
            const dep = rawDep.trim();
            if (!linearIndex.has(dep) || dep === id) {
                // 未知依赖或自环交给 validatePlan 明确报错，不做静默掩盖。
                return { raw, reordered: false, prunedShortcuts: 0, notes: [] };
            }
            if (!uniqueParents.includes(dep)) {
                uniqueParents.push(dep);
                childrenMap.get(dep).push(id);
                if ((linearIndex.get(dep) ?? 0) >= (linearIndex.get(id) ?? 0)) {
                    inverted = true;
                }
            }
        }
        parentsMap.set(id, uniqueParents);
    }
    const kahnOrder = kahnTopologicalSort(ids, (id) => linearIndex.get(id) ?? 0, (id) => parentsMap.get(id) ?? [], (id) => childrenMap.get(id) ?? []);
    if (!kahnOrder) {
        // 存在真环：保持原样交由 validatePlan 拒绝并返回环报错。
        return { raw, reordered: false, prunedShortcuts: 0, notes: [] };
    }
    // 在完整 Kahn 因果序上计算祖先集与 Triplet 冗余边
    const ancestorsMap = new Map();
    const outputPaths = new Map();
    const inputPaths = new Map();
    for (const id of kahnOrder) {
        const sub = subById.get(id);
        outputPaths.set(id, extractArtifactPathTokens(sub?.outputs));
        inputPaths.set(id, extractArtifactPathTokens(sub?.inputs));
        const anc = new Set();
        for (const p of parentsMap.get(id) ?? []) {
            anc.add(p);
            for (const a of ancestorsMap.get(p) ?? [])
                anc.add(a);
        }
        ancestorsMap.set(id, anc);
    }
    const stripEdges = new Map();
    let prunedShortcuts = 0;
    for (const v of kahnOrder) {
        const parents = parentsMap.get(v) ?? [];
        if (parents.length < 2)
            continue;
        const vInputs = inputPaths.get(v) ?? new Set();
        for (const p of parents) {
            const mediators = parents.filter((m) => m !== p && ancestorsMap.get(m)?.has(p));
            if (mediators.length === 0)
                continue;
            const pOutputs = outputPaths.get(p) ?? new Set();
            const mOutputs = new Set();
            for (const m of mediators) {
                for (const tok of outputPaths.get(m) ?? [])
                    mOutputs.add(tok);
            }
            const hasDirectExclusiveArtifact = [...pOutputs].some((tok) => vInputs.has(tok) && !mOutputs.has(tok));
            if (!hasDirectExclusiveArtifact) {
                if (!stripEdges.has(v))
                    stripEdges.set(v, new Set());
                stripEdges.get(v).add(p);
                prunedShortcuts += 1;
            }
        }
    }
    if (!inverted && prunedShortcuts === 0) {
        return { raw, reordered: false, prunedShortcuts: 0, notes: [] };
    }
    const out = JSON.parse(JSON.stringify(raw));
    const notes = [];
    const orderedSubtasks = (inverted ? kahnOrder : ids).map((id) => {
        const cloned = JSON.parse(JSON.stringify(subById.get(id)));
        const toRemove = stripEdges.get(id);
        if (toRemove && toRemove.size > 0 && Array.isArray(cloned.dependsOn)) {
            cloned.dependsOn = cloned.dependsOn.filter((dep) => !toRemove.has(String(dep).trim()));
        }
        return cloned;
    });
    if (inverted) {
        let offset = 0;
        out.stages = out.stages.map((stage, idx) => {
            const size = stageSizes[idx];
            const slice = orderedSubtasks.slice(offset, offset + size);
            offset += size;
            return { ...stage, subtasks: slice };
        });
        notes.push(`causal-order-reorder:${kahnOrder.join('≺')}`);
    }
    else {
        let offset = 0;
        out.stages = out.stages.map((stage, idx) => {
            const size = stageSizes[idx];
            const slice = orderedSubtasks.slice(offset, offset + size);
            offset += size;
            return { ...stage, subtasks: slice };
        });
    }
    if (prunedShortcuts > 0) {
        for (const [to, fromSet] of stripEdges.entries()) {
            notes.push(`triplet-prune-indirect:${[...fromSet].join(',')}->${to}`);
        }
    }
    return { raw: out, reordered: inverted, prunedShortcuts, notes };
}
/**
 * [3.5.0] 因果排序 + 三元组消歧（Causal Order & Triplet Prompting）结构分析：
 * 识别每个节点的因果序位、扇出源头/中介/汇合角色、三元组间接传导捷径、
 * 隐含文件断链、相互矛盾无序三元组与 MACoT 档位优化点。
 */
export function analyzeCausalOrderTriplets(plan) {
    const entries = activeSubtasks(plan);
    if (entries.length === 0)
        return emptyAnalysis();
    const entryById = new Map();
    const linearIds = [];
    for (const entry of entries) {
        const id = String(entry.subtask.id).trim();
        if (!entryById.has(id)) {
            entryById.set(id, entry);
            linearIds.push(id);
        }
    }
    const parentsMap = new Map();
    const childrenMap = new Map();
    for (const id of linearIds) {
        parentsMap.set(id, []);
        childrenMap.set(id, []);
    }
    let edgeCount = 0;
    for (const id of linearIds) {
        const entry = entryById.get(id);
        const deps = asStringList(entry.subtask?.dependsOn);
        const uniqueParents = [];
        for (const dep of deps) {
            const parentEntry = entryById.get(dep);
            if (!parentEntry || dep === id)
                continue;
            if (parentEntry.orderIndex >= entry.orderIndex)
                continue;
            if (!uniqueParents.includes(dep)) {
                uniqueParents.push(dep);
                childrenMap.get(dep).push(id);
                edgeCount += 1;
            }
        }
        parentsMap.set(id, uniqueParents);
    }
    const causalOrder = kahnTopologicalSort(linearIds, (id) => entryById.get(id)?.orderIndex ?? 0, (id) => parentsMap.get(id) ?? [], (id) => childrenMap.get(id) ?? []) ?? [...linearIds];
    const ancestorsMap = new Map();
    const depthMap = new Map();
    for (const id of causalOrder) {
        const parents = parentsMap.get(id) ?? [];
        const anc = new Set();
        let maxParentDepth = -1;
        for (const p of parents) {
            anc.add(p);
            for (const a of ancestorsMap.get(p) ?? [])
                anc.add(a);
            const pd = depthMap.get(p) ?? 0;
            if (pd > maxParentDepth)
                maxParentDepth = pd;
        }
        ancestorsMap.set(id, anc);
        depthMap.set(id, parents.length === 0 ? 0 : maxParentDepth + 1);
    }
    const descendantsMap = new Map();
    for (let i = causalOrder.length - 1; i >= 0; i -= 1) {
        const id = causalOrder[i];
        const desc = new Set();
        for (const child of childrenMap.get(id) ?? []) {
            desc.add(child);
            for (const d of descendantsMap.get(child) ?? [])
                desc.add(d);
        }
        descendantsMap.set(id, desc);
    }
    const cpWeightMap = new Map();
    for (let i = causalOrder.length - 1; i >= 0; i -= 1) {
        const id = causalOrder[i];
        const sub = entryById.get(id).subtask;
        const children = childrenMap.get(id) ?? [];
        const minsRaw = Number(sub?.estimateMinutes);
        const mins = Number.isFinite(minsRaw) && minsRaw > 0 ? Math.min(240, minsRaw) : 5;
        const effort = typeof sub?.reasoningEffort === 'string' ? sub.reasoningEffort : 'high';
        const weight = mins * (EFFORT_WEIGHT[effort] ?? 2) + children.length * 4;
        let maxChild = 0;
        for (const c of children) {
            const cw = cpWeightMap.get(c) ?? 0;
            if (cw > maxChild)
                maxChild = cw;
        }
        cpWeightMap.set(id, Math.round((weight + maxChild) * 100) / 100);
    }
    const criticalPath = [];
    const criticalSet = new Set();
    const roots = causalOrder.filter((id) => (parentsMap.get(id) ?? []).length === 0);
    if (roots.length > 0) {
        let curr = roots.reduce((best, cand) => (cpWeightMap.get(cand) ?? 0) > (cpWeightMap.get(best) ?? 0) ? cand : best, roots[0]);
        while (curr && !criticalSet.has(curr)) {
            criticalPath.push(curr);
            criticalSet.add(curr);
            const children = childrenMap.get(curr) ?? [];
            if (children.length === 0)
                break;
            curr = children.reduce((best, cand) => (cpWeightMap.get(cand) ?? 0) > (cpWeightMap.get(best) ?? 0) ? cand : best, children[0]);
        }
    }
    const nodes = {};
    const fanoutRoots = [];
    const mediators = [];
    const convergences = [];
    let maxDepth = 0;
    causalOrder.forEach((id, rankIdx) => {
        const entry = entryById.get(id);
        const parents = parentsMap.get(id) ?? [];
        const children = childrenMap.get(id) ?? [];
        const inDegree = parents.length;
        const outDegree = children.length;
        const depth = depthMap.get(id) ?? 0;
        if (depth > maxDepth)
            maxDepth = depth;
        const roles = [];
        if (outDegree >= 2) {
            roles.push('root-fanout');
            fanoutRoots.push(id);
        }
        if (inDegree >= 2) {
            roles.push('convergence');
            convergences.push(id);
        }
        if (inDegree >= 1 && outDegree >= 1) {
            roles.push('mediator');
            mediators.push(id);
        }
        if (inDegree === 0)
            roles.push('root');
        if (outDegree === 0)
            roles.push('leaf');
        const primaryRole = inDegree >= 2
            ? 'convergence'
            : outDegree >= 2
                ? 'root-fanout'
                : (inDegree >= 1 && outDegree >= 1)
                    ? 'mediator'
                    : inDegree === 0
                        ? 'root'
                        : 'leaf';
        const effort = typeof entry.subtask?.reasoningEffort === 'string' && entry.subtask.reasoningEffort
            ? entry.subtask.reasoningEffort
            : 'high';
        const minsRaw = Number(entry.subtask?.estimateMinutes);
        const estimateMinutes = Number.isFinite(minsRaw) && minsRaw > 0 ? Math.min(240, Math.floor(minsRaw)) : 5;
        const descendants = causalOrder.filter((cand) => descendantsMap.get(id)?.has(cand));
        const unlocksDownstream = outDegree > 0 || descendants.length > 0;
        nodes[id] = {
            id,
            title: String(entry.subtask?.title ?? ''),
            stageIndex: entry.stageIndex,
            orderIndex: entry.orderIndex,
            causalRank: rankIdx + 1,
            parents,
            children,
            ancestors: causalOrder.filter((cand) => ancestorsMap.get(id)?.has(cand)),
            descendants,
            inDegree,
            outDegree,
            depth,
            unlockWeight: unlocksDownstream ? (cpWeightMap.get(id) ?? 0) : 0,
            roles,
            primaryRole,
            isCriticalPath: criticalSet.has(id),
            effort,
            estimateMinutes,
        };
    });
    // Triplet (X, Z, Y) 直接 vs 间接冗余识别
    const indirectShortcuts = [];
    const outputPathsById = new Map();
    const inputPathsById = new Map();
    for (const id of causalOrder) {
        const sub = entryById.get(id).subtask;
        outputPathsById.set(id, extractArtifactPathTokens(sub?.outputs));
        inputPathsById.set(id, extractArtifactPathTokens(sub?.inputs));
    }
    for (const v of causalOrder) {
        const parents = parentsMap.get(v) ?? [];
        if (parents.length < 2)
            continue;
        const vInputs = inputPathsById.get(v) ?? new Set();
        for (const p of parents) {
            const via = parents.filter((m) => m !== p && ancestorsMap.get(m)?.has(p));
            if (via.length === 0)
                continue;
            const pOutputs = outputPathsById.get(p) ?? new Set();
            const viaOutputs = new Set();
            for (const m of via) {
                for (const tok of outputPathsById.get(m) ?? [])
                    viaOutputs.add(tok);
            }
            const preservedDirectArtifact = [...pOutputs].some((tok) => vInputs.has(tok) && !viaOutputs.has(tok));
            indirectShortcuts.push({ from: p, via, to: v, preservedDirectArtifact });
        }
    }
    // 隐含因果断链 + 相互歧义无序三元组探测
    const implicitGaps = [];
    const issues = [];
    const gapSeen = new Set();
    for (let i = 0; i < causalOrder.length; i += 1) {
        const earlierId = causalOrder[i];
        const eOutputs = outputPathsById.get(earlierId) ?? new Set();
        const eInputs = inputPathsById.get(earlierId) ?? new Set();
        for (let j = i + 1; j < causalOrder.length; j += 1) {
            const laterId = causalOrder[j];
            if (ancestorsMap.get(laterId)?.has(earlierId))
                continue;
            const lOutputs = outputPathsById.get(laterId) ?? new Set();
            const lInputs = inputPathsById.get(laterId) ?? new Set();
            const forwardShared = [...eOutputs].filter((tok) => lInputs.has(tok));
            const backwardShared = [...lOutputs].filter((tok) => eInputs.has(tok));
            const sameOutputCollision = [...eOutputs].filter((tok) => lOutputs.has(tok));
            if (sameOutputCollision.length > 0 || (forwardShared.length > 0 && backwardShared.length > 0)) {
                const shared = sameOutputCollision.length > 0 ? sameOutputCollision : [...forwardShared, ...backwardShared];
                issues.push({
                    code: 'AMBIGUOUS_MUTUAL_TRIPLET',
                    severity: 'high',
                    triplet: [earlierId, laterId],
                    message: `三元组歧义：无序节点 ${earlierId} 与 ${laterId} 存在同产物碰撞或双向互引（${shared.slice(0, 2).join('、')}），需厘清先后因果序。`,
                    weight: 40,
                });
            }
            if (forwardShared.length > 0) {
                const key = `${earlierId}->${laterId}`;
                if (!gapSeen.has(key)) {
                    gapSeen.add(key);
                    implicitGaps.push({
                        from: earlierId,
                        to: laterId,
                        sharedTokens: forwardShared,
                        exactFilePath: true,
                        reason: `${laterId} 的 inputs 引用了前序 ${earlierId} 的产物（${forwardShared.slice(0, 3).join('、')}），但 dependsOn 漏声明因果序。`,
                    });
                }
            }
        }
    }
    for (const gap of implicitGaps) {
        issues.push({
            code: 'IMPLICIT_CAUSAL_GAP',
            severity: 'high',
            triplet: [gap.from, gap.to],
            message: gap.reason,
            weight: 35,
        });
    }
    if (causalOrder.length >= 2) {
        for (const id of convergences) {
            const sub = entryById.get(id).subtask;
            const guardProbe = [
                ...asStringList(sub?.acceptance),
                ...asStringList(sub?.method),
                ...asStringList(sub?.qualityRequirements),
            ].join('\n');
            if (!CONVERGENCE_GUARD_RE.test(guardProbe)) {
                const parents = parentsMap.get(id) ?? [];
                issues.push({
                    code: 'UNGUARDED_CONVERGENCE',
                    severity: 'medium',
                    triplet: [...parents.slice(0, 2), id],
                    message: `汇合节点 ${id} 整合 ${parents.join('、')} 多条支线，但验收/方法缺交叉一致性核对标准。`,
                    weight: 25,
                });
            }
        }
        for (const id of fanoutRoots) {
            const node = nodes[id];
            if (node.effort !== 'low')
                continue;
            const hasHeavyChild = node.children.some((cId) => ['high', 'xhigh', 'max'].includes(nodes[cId]?.effort ?? ''));
            if (hasHeavyChild) {
                issues.push({
                    code: 'ROOT_EFFORT_INVERSION',
                    severity: 'high',
                    triplet: [id, ...node.children.slice(0, 2)],
                    message: `关键前因节点 ${id} 扇出 ${node.outDegree} 条重型下游却配为 low 档，前因误差会沿因果链放大。`,
                    weight: 30,
                });
            }
        }
        const prunable = indirectShortcuts.filter((s) => !s.preservedDirectArtifact);
        if (prunable.length >= 2) {
            issues.push({
                code: 'INDIRECT_SHORTCUT_REDUNDANCY',
                severity: 'low',
                triplet: [prunable[0].from, prunable[0].via[0] ?? '', prunable[0].to].filter(Boolean),
                message: `存在 ${prunable.length} 条可被中介吸收的三元组间接捷径，可在上下游上下文传递中剪枝省 token。`,
                weight: 10,
            });
        }
        for (const id of causalOrder) {
            const node = nodes[id];
            if (node.outDegree !== 0)
                continue;
            if (!['xhigh', 'max'].includes(node.effort))
                continue;
            const sub = entryById.get(id).subtask;
            const obj = [sub?.title, sub?.objective].filter((s) => typeof s === 'string').join(' ');
            if (HARD_ENGINEERING_RE.test(obj))
                continue;
            const isMechanical = node.inDegree <= 1 && obj.length <= 100 && LEAF_MECHANICAL_RE.test(obj);
            const hasMethod = asStringList(sub?.method).length > 0;
            const isMacotScaffolded = node.inDegree >= 1 && asStringList(sub?.dependsOn).length >= 1 && hasMethod;
            if (isMechanical || isMacotScaffolded) {
                issues.push({
                    code: 'MACOT_EFFORT_OVERPROVISION',
                    severity: 'low',
                    triplet: [...node.parents.slice(0, 1), id],
                    message: isMechanical
                        ? `尾端机械叶节点 ${id} 无下游依赖却配为 ${node.effort}，降一档可在零质量损失下大幅省输出 token。`
                        : `下游叶节点 ${id} 已有上游 MACoT 合成胶囊护航且非核心攻坚，可由 ${node.effort} 精准下调一档省思考链 token。`,
                    weight: 10,
                });
            }
        }
    }
    const tripletEntropyScore = Math.min(100, issues.reduce((sum, item) => sum + item.weight, 0));
    const prunableCount = indirectShortcuts.filter((s) => !s.preservedDirectArtifact).length;
    const minimalEdgeCount = Math.max(0, edgeCount - prunableCount);
    const needsTripletPrompt = causalOrder.length >= 2 && tripletEntropyScore >= 40;
    return {
        nodeCount: causalOrder.length,
        edgeCount,
        minimalEdgeCount,
        maxDepth,
        causalOrder,
        criticalPath,
        nodes,
        fanoutRoots,
        mediators,
        convergences,
        indirectShortcuts,
        implicitGaps,
        issues,
        tripletEntropyScore,
        needsTripletPrompt,
    };
}
/** 构造单轮 KV 缓存 Triplet 消歧微补丁用户提示（不让模型重写整份计划，只回 {"ok":true} 或微小补丁）。 */
export function buildTripletDisambiguationPrompt(analysis) {
    const issueLines = analysis.issues
        .slice(0, 5)
        .map((item, i) => `${i + 1}. [${item.code}/${item.severity}] (${item.triplet.join(',')}) ${clipText(item.message, 110)}`);
    return [
        `【Causal Order / Triplet 消歧微检查】当前因果序：${analysis.causalOrder.join(' ≺ ')}`,
        '请仅针对下列三元组 (前因X, 中介Z, 后果Y) 隐患作答（禁止重写整份计划）：',
        ...issueLines,
        '若当前因果序与验收已完备，只回复 `{"ok":true}`（5 token 结束）；确需修正时，只回复最小补丁 JSON：'
            + '{"addEdges":[["源ID","目标ID"]],"dropEdges":[["被中介吸收祖先ID","目标ID"]],"addGuards":[{"id":"汇合ID","acceptance":"交叉核对上游各支线结论一致"}]}',
    ].join('\n');
}
export function isTripletPromptApproved(text) {
    const trimmed = typeof text === 'string' ? text.trim() : '';
    if (!trimmed)
        return false;
    if (/^ok[.!！。]?$/i.test(trimmed))
        return true;
    const cleaned = trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
    if (!cleaned.startsWith('{') || cleaned.length > 80)
        return false;
    try {
        const parsed = JSON.parse(cleaned);
        return Boolean(parsed && parsed.ok === true && !Array.isArray(parsed.stages));
    }
    catch {
        return false;
    }
}
export function parseTripletPatch(text) {
    const raw = typeof text === 'string' ? text.trim() : '';
    if (!raw)
        return null;
    const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start < 0 || end <= start)
        return null;
    try {
        const parsed = JSON.parse(cleaned.slice(start, end + 1));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
            return null;
        if (Array.isArray(parsed.stages))
            return null; // 微补丁通道不走全计划重写
        const addEdges = Array.isArray(parsed.addEdges)
            ? parsed.addEdges
                .filter((e) => Array.isArray(e) && e.length === 2 && typeof e[0] === 'string' && typeof e[1] === 'string')
                .map((e) => [e[0].trim(), e[1].trim()])
                .filter(([a, b]) => a !== '' && b !== '' && a !== b)
                .slice(0, 10)
            : [];
        const dropEdges = Array.isArray(parsed.dropEdges)
            ? parsed.dropEdges
                .filter((e) => Array.isArray(e) && e.length === 2 && typeof e[0] === 'string' && typeof e[1] === 'string')
                .map((e) => [e[0].trim(), e[1].trim()])
                .filter(([a, b]) => a !== '' && b !== '' && a !== b)
                .slice(0, 10)
            : [];
        const addGuards = Array.isArray(parsed.addGuards)
            ? parsed.addGuards
                .filter((g) => g && typeof g.id === 'string' && typeof g.acceptance === 'string' && g.id.trim() && g.acceptance.trim())
                .map((g) => ({ id: g.id.trim(), acceptance: clipText(g.acceptance, 200) }))
                .slice(0, 10)
            : [];
        if (addEdges.length === 0 && dropEdges.length === 0 && addGuards.length === 0)
            return null;
        return { addEdges, dropEdges, addGuards };
    }
    catch {
        return null;
    }
}
/**
 * 确定性把 Triplet 微补丁应用到计划上并再次经 canonicalizePlanCausalOrder 校验无环。
 * 若补丁引入环或零有效变更，拒绝采纳（fail-open 保留原计划）。
 */
export function applyTripletPatch(plan, patch) {
    if (!plan || !patch)
        return { plan, applied: false, changes: 0, notes: [] };
    const cloned = JSON.parse(JSON.stringify(plan));
    const entries = activeSubtasks(cloned);
    const subById = new Map(entries.map((e) => [String(e.subtask.id).trim(), e.subtask]));
    const preAnalysis = analyzeCausalOrderTriplets(cloned);
    const protectedDirect = new Set(preAnalysis.indirectShortcuts
        .filter((s) => s.preservedDirectArtifact)
        .map((s) => `${s.from}->${s.to}`));
    let changes = 0;
    const notes = [];
    for (const [from, to] of patch.addEdges ?? []) {
        const target = subById.get(to);
        if (!subById.has(from) || !target || from === to)
            continue;
        if (!Array.isArray(target.dependsOn))
            target.dependsOn = [];
        if (!target.dependsOn.includes(from) && target.dependsOn.length < 14) {
            target.dependsOn.push(from);
            changes += 1;
            notes.push(`triplet-patch-add:${from}->${to}`);
        }
    }
    for (const [from, to] of patch.dropEdges ?? []) {
        if (protectedDirect.has(`${from}->${to}`))
            continue;
        const target = subById.get(to);
        if (!target || !Array.isArray(target.dependsOn))
            continue;
        const before = target.dependsOn.length;
        target.dependsOn = target.dependsOn.filter((d) => String(d).trim() !== from);
        if (target.dependsOn.length < before) {
            changes += 1;
            notes.push(`triplet-patch-drop:${from}->${to}`);
        }
    }
    for (const guard of patch.addGuards ?? []) {
        const target = subById.get(guard.id);
        if (!target)
            continue;
        if (!Array.isArray(target.acceptance))
            target.acceptance = [];
        if (!target.acceptance.some((item) => String(item).includes(guard.acceptance))) {
            target.acceptance.push(guard.acceptance);
            changes += 1;
            notes.push(`triplet-patch-guard:${guard.id}`);
        }
    }
    if (changes === 0)
        return { plan, applied: false, changes: 0, notes: [] };
    // 用 Kahn 检查补丁是否引入环；若有环则回退原计划
    const reordered = canonicalizePlanCausalOrder(cloned);
    const patchedEntries = activeSubtasks(reordered.raw);
    const idxMap = new Map();
    patchedEntries.forEach((e, idx) => idxMap.set(String(e.subtask.id).trim(), idx));
    for (const e of patchedEntries) {
        const myIdx = idxMap.get(String(e.subtask.id).trim()) ?? 0;
        for (const dep of asStringList(e.subtask?.dependsOn)) {
            if ((idxMap.get(dep) ?? 0) >= myIdx) {
                return { plan, applied: false, changes: 0, notes: [] };
            }
        }
    }
    return {
        plan: reordered.raw,
        applied: true,
        changes,
        notes: [...notes, ...reordered.notes],
    };
}
/** 确定性补线（0 模型调用）：为精确文件路径依赖自动补全 dependsOn（严守拓扑序无环）。 */
export function autoWireTripletCausalGaps(plan, analysisInput) {
    const analysis = analysisInput ?? analyzeCausalOrderTriplets(plan);
    if (analysis.implicitGaps.length === 0)
        return { wired: [] };
    const entries = activeSubtasks(plan);
    const subById = new Map(entries.map((e) => [String(e.subtask.id).trim(), e.subtask]));
    const wired = [];
    for (const gap of analysis.implicitGaps) {
        if (!gap.exactFilePath)
            continue;
        const fromNode = analysis.nodes[gap.from];
        const toNode = analysis.nodes[gap.to];
        const targetSubtask = subById.get(gap.to);
        if (!fromNode || !toNode || !targetSubtask)
            continue;
        if (fromNode.orderIndex >= toNode.orderIndex)
            continue;
        if (toNode.ancestors.includes(gap.from))
            continue;
        if (!Array.isArray(targetSubtask.dependsOn))
            targetSubtask.dependsOn = [];
        if (targetSubtask.dependsOn.includes(gap.from))
            continue;
        if (targetSubtask.dependsOn.length >= 14)
            continue;
        targetSubtask.dependsOn.push(gap.from);
        wired.push({ from: gap.from, to: gap.to, tokens: gap.sharedTokens });
    }
    return { wired };
}
/**
 * [3.5.0] MACoT 因果自适应推理档位校准（0 模型调用）：
 *  - 共同前因守护：outDegree ≥ 2 源头低档引发误差扩散时，抬升至家族中等档（balanced/full）；
 *  - MACoT 下游降档：机械叶节点 或 有完整上游 MACoT 胶囊护航的非核心攻坚叶节点下调 1 档，砍掉 5× 高价思考链输出。
 */
export function calibrateMacotEfforts(plan, options = {}) {
    const analysis = options.analysis ?? analyzeCausalOrderTriplets(plan);
    if (analysis.nodeCount < 2)
        return [];
    const costProfile = options.costProfile ?? 'balanced';
    const allowed = Array.isArray(options.allowedEfforts) && options.allowedEfforts.length > 0
        ? options.allowedEfforts
        : null;
    const isAllowed = (level) => !allowed || allowed.includes(level);
    const entries = activeSubtasks(plan);
    const subById = new Map(entries.map((e) => [String(e.subtask.id).trim(), e.subtask]));
    const calibrations = [];
    if (costProfile !== 'ultra-lean') {
        for (const id of analysis.fanoutRoots) {
            const node = analysis.nodes[id];
            if (!node || node.effort !== 'low')
                continue;
            const hasHeavyChild = node.children.some((cId) => ['high', 'xhigh', 'max'].includes(analysis.nodes[cId]?.effort ?? ''));
            if (!hasHeavyChild)
                continue;
            const sub = subById.get(id);
            if (!sub)
                continue;
            const target = isAllowed('medium') ? 'medium' : isAllowed('high') ? 'high' : '';
            if (!target)
                continue;
            sub.reasoningEffort = target;
            calibrations.push({
                subtaskId: id,
                from: node.effort,
                to: target,
                direction: 'guard-root',
                reason: `因果源头节点 ${id} 决定 ${node.outDegree} 条重型下游，避免 low 档误差放大`,
            });
        }
    }
    if (costProfile !== 'full') {
        for (const issue of analysis.issues) {
            if (issue.code !== 'MACOT_EFFORT_OVERPROVISION')
                continue;
            const id = issue.triplet[issue.triplet.length - 1];
            const node = analysis.nodes[id];
            const sub = subById.get(id);
            if (!node || !sub || !['xhigh', 'max'].includes(node.effort))
                continue;
            const candidates = ORDERED_EFFORTS.filter((lvl) => isAllowed(lvl));
            const curIdx = candidates.indexOf(node.effort);
            let target = '';
            if (curIdx > 0) {
                target = candidates[curIdx - 1];
            }
            else if (node.effort === 'max') {
                target = isAllowed('high') ? 'high' : isAllowed('xhigh') ? 'xhigh' : isAllowed('medium') ? 'medium' : '';
            }
            else if (node.effort === 'xhigh') {
                target = isAllowed('medium') ? 'medium' : isAllowed('high') ? 'high' : '';
            }
            if (!target || target === node.effort)
                continue;
            const obj = [sub?.title, sub?.objective].filter((s) => typeof s === 'string').join(' ');
            const isMechanical = node.inDegree <= 1 && obj.length <= 100 && LEAF_MECHANICAL_RE.test(obj);
            const direction = isMechanical
                ? 'macot-downshift-leaf'
                : 'macot-downshift-scaffolded';
            sub.reasoningEffort = target;
            calibrations.push({
                subtaskId: id,
                from: node.effort,
                to: target,
                direction,
                reason: isMechanical
                    ? `机械叶节点 ${id} 无下游依赖，由 ${node.effort} 校准为 ${target} 省思考链消耗`
                    : `下游节点 ${id} 有上游 MACoT 胶囊护航，由 ${node.effort} 下调 1 档至 ${target} 省高价输出 token`,
            });
        }
    }
    return calibrations;
}
function stripEvidenceMarkers(text) {
    return String(text ?? '')
        .replace(EVIDENCE_STRIP_RE, '')
        .replace(/\s+/g, ' ')
        .trim();
}
/**
 * [3.5.0] 从已完成的部门/专家状态行提取结构化 MACoT 思维链胶囊（≤240 字）：
 * 只在存在结构化交付字段（departmentSummary / report / phases.execution / acceptance / retrospective）
 * 时生成，纯文本旧测试夹具返回 null（保持 100% 向后兼容）。
 */
export function extractMacotCapsule(row, subtask) {
    if (!row || typeof row !== 'object')
        return null;
    const ds = row.departmentSummary && typeof row.departmentSummary === 'object' ? row.departmentSummary : null;
    const rp = row.report && typeof row.report === 'object' ? row.report : null;
    const phases = row.phases && typeof row.phases === 'object' ? row.phases : null;
    const execSteps = asStringList(phases?.execution?.steps);
    const accList = Array.isArray(row.acceptance)
        ? row.acceptance.filter((a) => a && a.result === 'pass' && typeof a.evidence === 'string' && a.evidence.trim())
        : [];
    const retro = phases?.verification?.retrospective && typeof phases.verification.retrospective === 'object'
        ? phases.verification.retrospective
        : null;
    const preventions = retro && retro.noIssues !== true ? asStringList(retro.prevention) : [];
    const hasStructured = Boolean(ds || rp || execSteps.length > 0 || accList.length > 0 || preventions.length > 0);
    if (!hasStructured)
        return null;
    const keyResults = [
        ...asStringList(ds?.keyResults),
        ...asStringList(rp?.keyResults),
    ];
    const rawConclusion = keyResults.slice(0, 2).join('；')
        || clipText(ds?.conclusion ?? ds?.summary ?? rp?.conclusion ?? rp?.summary ?? stripEvidenceMarkers(row.summary), 110);
    const conclusion = clipText(rawConclusion, 110);
    const reasoningSteps = execSteps.slice(0, 2).map((step) => clipText(step, 45)).filter(Boolean);
    const infoList = [
        ...asStringList(ds?.keyInfo),
        ...asStringList(ds?.importantInfo),
        ...asStringList(rp?.keyInfo),
        ...asStringList(rp?.importantInfo),
    ];
    const verifiedFacts = (infoList.length > 0
        ? infoList.slice(0, 2).map((v) => clipText(v, 55))
        : accList.slice(0, 2).map((a) => clipText(`${String(a.criterion ?? '')}:${String(a.evidence ?? '')}`, 55))).filter(Boolean);
    const artifacts = (Array.isArray(row.artifacts) ? row.artifacts : [])
        .filter((a) => a && a.exists !== false && typeof a.ref === 'string' && a.ref.trim())
        .map((a) => String(a.ref).trim())
        .slice(0, 3);
    const guardrail = preventions.length > 0 ? clipText(preventions[0], 60) : '';
    const segs = [];
    if (conclusion)
        segs.push(`结论:${conclusion}`);
    if (reasoningSteps.length > 0)
        segs.push(`链:${reasoningSteps.join('→')}`);
    if (verifiedFacts.length > 0)
        segs.push(`证:${verifiedFacts.join('；')}`);
    if (guardrail)
        segs.push(`防坑:${guardrail}`);
    const text = clipText(segs.join('｜'), 240);
    if (!text)
        return null;
    return {
        id: String(row.subtaskId ?? subtask?.id ?? ''),
        title: String(row.title ?? subtask?.title ?? ''),
        conclusion,
        reasoningSteps,
        verifiedFacts,
        artifacts,
        guardrail,
        text,
    };
}
/**
 * [3.5.0] 上游 MACoT 协作链合成 + Triplet 间接冗余剪枝：
 *  - 按因果序排列上游依赖，帮下游先建正确序关系；
 *  - 经中介已传导的冗余祖先（无直连独有文件产物）压缩成 1 行 Triplet 指针，清掉重复 artifacts；
 *  - 有结构化产物的直连上游压缩成 ≤240 字 `[MACoT]` 胶囊，替代 800 字冗余流水账；
 *  - 仅含普通文本摘要的旧测试夹具原样保留，0 破坏。
 */
export function synthesizeMacotUpstreamChain(plan, subtaskId, dependencyResults, statuses, analysisInput) {
    const results = Array.isArray(dependencyResults) ? [...dependencyResults] : [];
    if (!plan || !subtaskId || results.length === 0) {
        return { results, prunedIds: [], capsuleIds: [] };
    }
    const analysis = analysisInput ?? analyzeCausalOrderTriplets(plan);
    const ordered = [...results].sort((a, b) => {
        const ra = analysis.nodes[String(a?.id ?? '')]?.causalRank ?? 9999;
        const rb = analysis.nodes[String(b?.id ?? '')]?.causalRank ?? 9999;
        return ra - rb;
    });
    const doneIds = new Set(ordered
        .filter((item) => item && item.status === 'done' && typeof item.id === 'string')
        .map((item) => String(item.id)));
    const shortcutByFrom = new Map();
    if (ordered.length >= 2) {
        for (const sc of analysis.indirectShortcuts) {
            if (sc.to !== subtaskId || sc.preservedDirectArtifact)
                continue;
            if (!sc.via.some((m) => doneIds.has(m)))
                continue;
            shortcutByFrom.set(sc.from, sc);
        }
    }
    const statusById = new Map();
    if (Array.isArray(statuses)) {
        for (const s of statuses) {
            if (s && typeof s.subtaskId === 'string')
                statusById.set(s.subtaskId, s);
        }
    }
    const prunedIds = [];
    const capsuleIds = [];
    const out = ordered.map((item) => {
        const id = String(item?.id ?? '');
        if (item?.status !== 'done')
            return item;
        const shortcut = shortcutByFrom.get(id);
        if (shortcut) {
            const activeVia = shortcut.via.filter((m) => doneIds.has(m));
            if (activeVia.length > 0) {
                prunedIds.push(id);
                // [3.5.3] 剪枝省 token 时若祖先携带了关键防坑约束且未被中介复述，仍以 ≤50 字单句透传防失真
                const ancestorCapsule = extractMacotCapsule(statusById.get(id) ?? item);
                const ancestorGuard = ancestorCapsule?.guardrail ? clipText(ancestorCapsule.guardrail, 50) : '';
                const viaCoveredGuard = ancestorGuard !== '' && activeVia.some((m) => {
                    const viaRow = statusById.get(m);
                    const viaCapsule = viaRow ? extractMacotCapsule(viaRow) : null;
                    return Boolean(viaCapsule?.text && viaCapsule.text.includes(ancestorGuard.slice(0, 12)));
                });
                const guardSuffix = ancestorGuard && !viaCoveredGuard ? `｜继承防坑:${ancestorGuard}` : '';
                return {
                    ...item,
                    summary: `已由因果序中介 ${activeVia.join('、')} 吸收（Triplet 传递剪枝省 token；详情按需查 status.${id}）${guardSuffix}`,
                    artifacts: [],
                };
            }
        }
        const capsule = (item.macotCapsule && typeof item.macotCapsule.text === 'string')
            ? item.macotCapsule
            : extractMacotCapsule(statusById.get(id) ?? item);
        if (capsule) {
            capsuleIds.push(id);
            const nextArtifacts = Array.isArray(item.artifacts) && item.artifacts.length > 0
                ? item.artifacts
                : capsule.artifacts;
            return {
                ...item,
                summary: `[MACoT] ${capsule.text}`,
                artifacts: nextArtifacts,
            };
        }
        return item;
    });
    return { results: out, prunedIds, capsuleIds };
}
/**
 * [3.5.0] 为最终结果消息按因果序合成紧凑的各部门交付链摘要（≤maxChars 字）：
 * 直接抽出 `departmentSummary.keyResults` / `report.keyResults` + 关键步骤与产物路径，
 * 让主 Agent 一眼整合交付、免再读各子会话详文。
 */
export function synthesizeMacotDeliveryChain(planOrStatuses, statusesInput, analysisInput, maxChars = 2200) {
    const isStatusArray = Array.isArray(planOrStatuses);
    const plan = isStatusArray ? null : planOrStatuses;
    const statuses = isStatusArray ? planOrStatuses : (Array.isArray(statusesInput) ? statusesInput : []);
    if (statuses.length === 0)
        return [];
    const analysis = analysisInput ?? (plan ? analyzeCausalOrderTriplets(plan) : null);
    const doneRows = statuses.filter((row) => row && row.status === 'done');
    if (analysis && analysis.nodeCount > 0) {
        doneRows.sort((a, b) => {
            const ra = analysis.nodes[String(a?.subtaskId ?? '')]?.causalRank ?? 9999;
            const rb = analysis.nodes[String(b?.subtaskId ?? '')]?.causalRank ?? 9999;
            return ra - rb;
        });
    }
    const lines = [];
    let budget = Math.max(200, maxChars);
    for (const row of doneRows) {
        const sid = String(row.subtaskId ?? '');
        const capsule = extractMacotCapsule(row);
        const fallbackSummary = stripEvidenceMarkers(String(row.summary ?? ''));
        const conclusion = capsule?.conclusion || clipText(fallbackSummary, 140);
        const stepsTag = capsule && capsule.reasoningSteps.length > 0
            ? `步骤：${clipText(capsule.reasoningSteps.join('→'), 60)}`
            : '';
        const artifacts = (Array.isArray(row.artifacts) ? row.artifacts : [])
            .filter((a) => a && a.exists !== false && typeof a.ref === 'string' && a.ref.trim() !== '')
            .map((a) => String(a.ref).trim())
            .slice(0, 3);
        const parts = [
            `- ${sid}${row.title ? ` ${clipText(String(row.title), 40)}` : ''}`,
            conclusion ? `结论：${clipText(conclusion, 140)}` : '',
            stepsTag,
            artifacts.length > 0 ? `产物：${artifacts.join('、')}` : '',
        ].filter(Boolean);
        const line = parts.join('｜');
        if (line.length <= budget) {
            lines.push(line);
            budget -= line.length + 1;
        }
        else if (lines.length < 2) {
            lines.push(clipText(line, Math.max(80, budget)));
            break;
        }
        else {
            break;
        }
    }
    return lines;
}
/**
 * [3.5.0] 因果序瓶颈优先调度：有下游阻塞链（outDegree>0 或 descendants 非空）的瓶颈先启动，
 * 纯并行叶节点（edgeCount===0 或均无下游）严格保持原始声明顺序，避免打破等权测试期望。
 */
export function orderReadySubtasksByCausalOrder(plan, ready, analysisInput) {
    if (!Array.isArray(ready) || ready.length <= 1)
        return Array.isArray(ready) ? [...ready] : [];
    const analysis = analysisInput ?? analyzeCausalOrderTriplets(plan);
    if (analysis.nodeCount < 2 || analysis.edgeCount === 0)
        return [...ready];
    return ready
        .map((item, idx) => {
        const node = analysis.nodes[String(item?.id ?? '')];
        const unlockPriority = node?.unlockWeight ?? 0;
        return { item, idx, node, unlockPriority };
    })
        .sort((a, b) => {
        if (b.unlockPriority !== a.unlockPriority)
            return b.unlockPriority - a.unlockPriority;
        const oa = a.node?.outDegree ?? 0;
        const ob = b.node?.outDegree ?? 0;
        if (ob !== oa)
            return ob - oa;
        const ra = a.node?.causalRank ?? a.idx;
        const rb = b.node?.causalRank ?? b.idx;
        return ra - rb;
    })
        .map((row) => row.item);
}
/**
 * [3.5.0] 为关键因果角色生成带「适度反思上限」的 MACoT 动态尾执行指引（≤210 字）：
 *  - 强调直接站在上游 MACoT 链上增量推进、适度 1 次定点复核即可收尾，严禁冗长空转思考；
 *  - 单任务与孤立无连边叶节点返回空串（0 字节开销）；仅写入动态尾部，绝不破坏静态 KV 前缀。
 */
export function renderMacotExecutionGuidance(analysis, subtaskId) {
    if (!analysis || analysis.nodeCount < 2 || !subtaskId)
        return '';
    const node = analysis.nodes[subtaskId];
    if (!node)
        return '';
    const isConvergence = node.inDegree >= 2;
    const isFanoutRoot = node.outDegree >= 2;
    const isMediator = node.inDegree >= 1 && node.outDegree >= 1;
    if (!isConvergence && !isFanoutRoot && !isMediator)
        return '';
    const parents = node.parents.slice(0, 4).join('、');
    const children = node.children.slice(0, 4).join('、');
    if (isConvergence && isFanoutRoot) {
        return `【Causal-Order/MACoT｜因果枢纽(序${node.causalRank}/${analysis.nodeCount}·汇合${parents}→${node.id}→${children})】直接复用上游 MACoT 协作链推进并冻结本层契约；适度反思上限：交卷前仅做 1 次跨支线矛盾定点裁决，严禁反复自我怀疑空转思考链。`;
    }
    if (isConvergence) {
        return `【Causal-Order/MACoT｜多支线汇合(序${node.causalRank}/${analysis.nodeCount}←${parents})】直接复用上游 MACoT 链推进；适度反思上限：交卷前仅做 1 次跨支线口径/事实定点核对，冲突处以硬证据裁决，禁止冗长循环反思。`;
    }
    if (isFanoutRoot) {
        return `【Causal-Order/MACoT｜因果总源头(序${node.causalRank}/${analysis.nodeCount}→${children})】你的定义决定下游 ${node.outDegree} 条支线：一次冻结核心口径、数据结构与路径供下游 MACoT 链直接复用；适度反思上限：交卷前仅做 1 次边界自检，禁止空转。`;
    }
    return `【Causal-Order/MACoT｜因果中介(序${node.causalRank}/${analysis.nodeCount}·${parents}→${node.id}→${children})】直接站在上游 MACoT 链上增量推进，不重算已证步骤；适度反思上限：交卷前仅做 1 次承接完整性自检，保留下游所需精确路径与数值。`;
}
export function compactCausalMacotAudit(analysis, meta = {}) {
    const analysisPruned = analysis.indirectShortcuts.filter((s) => !s.preservedDirectArtifact).length;
    const totalPruned = analysisPruned + Math.max(0, Number(meta.extraPrunedShortcuts ?? 0) || 0);
    return {
        version: 1,
        engine: 'causal-order-macot',
        nodeCount: analysis.nodeCount,
        edgeCount: analysis.edgeCount,
        minimalEdgeCount: analysis.minimalEdgeCount,
        maxDepth: analysis.maxDepth,
        causalOrder: [...analysis.causalOrder],
        criticalPath: [...analysis.criticalPath],
        fanoutRoots: [...analysis.fanoutRoots],
        mediators: [...analysis.mediators],
        convergences: [...analysis.convergences],
        prunedShortcuts: totalPruned,
        implicitGaps: analysis.implicitGaps.length,
        tripletEntropyScore: analysis.tripletEntropyScore,
        tripletPrompted: Boolean(meta.tripletPrompted),
        tripletPatchApplied: Boolean(meta.tripletPatchApplied),
        reorderedToCausalOrder: Boolean(meta.reorderedToCausalOrder),
        wiredPaths: Math.max(0, Number(meta.wiredPaths ?? 0) || 0),
        effortCalibrations: Math.max(0, Number(meta.effortCalibrations ?? 0) || 0),
    };
}
export function renderCausalMacotSummary(audit) {
    if (!audit || typeof audit !== 'object')
        return '';
    const nodeCount = Number(audit.nodeCount ?? 0);
    if (!Number.isFinite(nodeCount) || nodeCount < 2)
        return '';
    const edgeCount = Number(audit.edgeCount ?? 0);
    const pruned = Number(audit.prunedShortcuts ?? 0);
    const order = Array.isArray(audit.causalOrder) && audit.causalOrder.length > 0
        ? `${audit.causalOrder.slice(0, 6).join('≺')}${audit.causalOrder.length > 6 ? '…' : ''}`
        : '—';
    const rCount = Array.isArray(audit.fanoutRoots) ? audit.fanoutRoots.length : 0;
    const mCount = Array.isArray(audit.mediators) ? audit.mediators.length : 0;
    const cCount = Array.isArray(audit.convergences) ? audit.convergences.length : 0;
    const reorderTag = audit.reorderedToCausalOrder ? '｜自动因果重排' : '';
    const wiredTag = Number(audit.wiredPaths ?? 0) > 0 ? `｜自动补线 ${Number(audit.wiredPaths)}` : '';
    const effTag = Number(audit.effortCalibrations ?? 0) > 0 ? `｜档位校准 ${Number(audit.effortCalibrations)}` : '';
    const tripletTag = audit.tripletPrompted
        ? (audit.tripletPatchApplied ? '｜Triplet微补丁已生效' : '｜Triplet核验通过')
        : '';
    return `Causal-Order/MACoT：${nodeCount} 节点/${edgeCount} 边（Triplet 精简 ${pruned} 条间接冗余）｜因果序 ${order}｜源头 ${rCount}·中介 ${mCount}·汇合 ${cCount}${reorderTag}${wiredTag}${effTag}${tripletTag}`;
}
