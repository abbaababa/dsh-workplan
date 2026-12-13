// 11.4.0 计划工厂与状态机：
//   - 数据流自动拓扑编译器：基于读写依赖自动补齐 dependsOn / dependsOnLanes 与终稿汇节点连线，根治抢跑；
//   - 隔离沙盒：用户要求“从零开始”时将中间产物隔离进 .workplan-runs/<planId>/；
//   - 父包覆盖自动汇总 + 车道自愈 + 双轨弹性预算 + 全链路统一进度。
import { DEFAULT_BUDGET, ENGINE_VERSION, MAX_LANES, MAX_PACKAGES, SCHEMA_VERSION, numOf, } from './types.js';
import { acceptanceId, laneId, mergeId, newNonce, newPlanId, packageId, stableId } from './ids.js';
import { defaultNodeBudget, estimateNodeTokens } from './ledger.js';
import { applyEffort } from './effort.js';
import { validateGraph } from './graph.js';
const FILE_LIKE = /[\\/]|\.[A-Za-z0-9]{1,8}$/;
const PLAN_TRANSITIONS = {
    draft: ['awaiting-confirm', 'ready', 'cancelled'],
    'awaiting-confirm': ['ready', 'cancelled'],
    ready: ['running', 'done', 'cancelled'],
    running: ['paused', 'blocked', 'done', 'cancelled'],
    paused: ['awaiting-confirm', 'running', 'done', 'cancelled'],
    blocked: ['awaiting-confirm', 'running', 'done', 'cancelled'],
    done: [],
    cancelled: [],
};
const NODE_TRANSITIONS = {
    pending: ['ready', 'waiting', 'skipped'],
    ready: ['expanding', 'running', 'merging', 'waiting', 'skipped'],
    waiting: ['pending', 'expanding', 'skipped'],
    expanding: ['running', 'merging', 'done', 'blocked'],
    running: ['judging', 'blocked', 'skipped'],
    judging: ['running', 'merging', 'done', 'blocked'],
    merging: ['done', 'blocked'],
    done: [],
    blocked: ['pending', 'expanding'],
    skipped: ['pending', 'expanding'],
};
export function canTransitionPlan(from, to) {
    return (PLAN_TRANSITIONS[from] ?? []).includes(to);
}
export function canTransitionNode(from, to) {
    return (NODE_TRANSITIONS[from] ?? []).includes(to);
}
function cleanList(values, limit = Number.MAX_SAFE_INTEGER) {
    const result = [];
    for (const value of values) {
        const text = String(value ?? '').trim();
        if (!text)
            continue;
        result.push(text);
        if (result.length >= limit)
            break;
    }
    return result;
}
function acceptanceList(items) {
    const result = [];
    for (const item of items) {
        const record = typeof item === 'string' ? null : item;
        const text = String(typeof item === 'string' ? item : (record?.text ?? '')).trim();
        if (!text)
            continue;
        result.push({
            id: acceptanceId(result.length + 1),
            text,
            ...(record?.check ? { check: record.check } : {}),
        });
    }
    return result;
}
function normalizeDeps(deps, count) {
    const seen = new Set();
    const result = [];
    for (const raw of deps) {
        const value = Math.floor(raw);
        if (!Number.isInteger(value) || value < 1 || value > count)
            continue;
        if (seen.has(value))
            continue;
        seen.add(value);
        result.push(packageId(value));
    }
    return result;
}
function dedupeLaneDeliverable(deliverable, laneNodeId, used) {
    const base = deliverable.trim() || `lane-${laneNodeId}.md`;
    if (!used.has(base)) {
        used.add(base);
        return base;
    }
    const dot = base.lastIndexOf('.');
    const slash = Math.max(base.lastIndexOf('/'), base.lastIndexOf('\\'));
    const candidate = dot > slash && dot >= 0 ? `${base.slice(0, dot)}.${laneNodeId}${base.slice(dot)}` : `${base}.${laneNodeId}`;
    used.add(candidate);
    return candidate;
}
function inferAssemble(deliverable) {
    const clean = deliverable.trim().toLowerCase();
    if (clean.endsWith('.json'))
        return { mode: 'json' };
    if (/\.(csv|tsv)$/.test(clean))
        return { mode: 'csv' };
    if (/\.(md|markdown|txt|html|htm|xml|svg)$/.test(clean))
        return { mode: 'concat', separator: '\n' };
    return { mode: 'auto' };
}
export function packageToNode(draft, index, total) {
    const node = {
        id: packageId(index),
        kind: 'package',
        parentId: null,
        title: String(draft.title ?? '').trim().slice(0, 60),
        goal: String(draft.goal ?? '').trim(),
        inputs: cleanList(draft.inputs),
        deliverable: String(draft.deliverable ?? '').trim(),
        acceptance: acceptanceList(draft.acceptance),
        quality: cleanList(draft.quality),
        dependsOn: normalizeDeps(draft.dependsOn, total),
        readOnly: draft.readOnly === true,
        workload: draft.workload,
        taskKind: draft.taskKind,
        steps: cleanList(draft.steps, 8),
        effort: draft.effort,
        effortReason: draft.effortReason,
        effortSource: 'model',
        covers: cleanList(draft.covers, 20),
        budget: defaultNodeBudget(20_000),
        state: 'pending',
        attempts: 0,
        repairs: 0,
        startedAt: null,
        finishedAt: null,
        report: null,
        verify: null,
        failure: null,
        nonce: newNonce(),
    };
    applyEffort(node, draft.effort);
    return node;
}
function laneToNode(draft, packageIndex, laneIndex, pkg, laneCount) {
    const laneDeps = [];
    for (const value of draft.dependsOnLanes) {
        const whole = Math.floor(value);
        if (!Number.isInteger(whole) || whole < 1 || whole > laneCount || whole === laneIndex)
            continue;
        laneDeps.push(laneId(packageIndex, whole));
    }
    const node = {
        id: laneId(packageIndex, laneIndex),
        kind: 'lane',
        parentId: pkg.id,
        title: String(draft.title ?? '').trim().slice(0, 60),
        goal: String(draft.goal ?? '').trim(),
        inputs: cleanList(draft.inputs),
        deliverable: String(draft.deliverable ?? '').trim(),
        acceptance: acceptanceList(draft.acceptance),
        quality: cleanList(draft.quality),
        dependsOn: [...new Set([...pkg.dependsOn, ...laneDeps])],
        readOnly: draft.readOnly === true,
        workload: draft.workload,
        taskKind: draft.taskKind,
        steps: cleanList(draft.steps, 8),
        effort: draft.effort,
        effortReason: draft.effortReason,
        effortSource: 'model',
        covers: cleanList(draft.covers, 20),
        budget: defaultNodeBudget(),
        state: 'pending',
        attempts: 0,
        repairs: 0,
        startedAt: null,
        finishedAt: null,
        report: null,
        verify: null,
        failure: null,
        nonce: newNonce(),
    };
    applyEffort(node, draft.effort);
    return node;
}
function mergeToNode(pkg, packageIndex, lanes) {
    const laneIds = lanes.map((lane) => lane.id);
    const assemble = inferAssemble(pkg.deliverable);
    return {
        id: mergeId(packageIndex),
        kind: 'merge',
        parentId: pkg.id,
        title: `归并 ${pkg.title}`.slice(0, 60),
        goal: `${pkg.goal}\n把 ${lanes.length} 条车道的产物按确定性规则合成「${pkg.deliverable}」，并核对覆盖矩阵。`,
        inputs: laneIds,
        deliverable: pkg.deliverable,
        acceptance: pkg.acceptance.map((item) => ({ ...item })),
        quality: [...pkg.quality],
        dependsOn: laneIds,
        readOnly: false,
        workload: 'small',
        taskKind: pkg.taskKind,
        steps: [],
        effort: 'low',
        effortReason: '确定性归并，不调用子代理',
        effortSource: 'model',
        covers: [...(pkg.covers ?? [])],
        budget: defaultNodeBudget(),
        state: 'pending',
        attempts: 0,
        repairs: 0,
        startedAt: null,
        finishedAt: null,
        report: null,
        verify: null,
        failure: null,
        nonce: newNonce(),
        ...(assemble ? { assemble } : {}),
    };
}
const MERGE_LEVEL_REQUIREMENT = /(最终|成品|合并|整合|汇总|交付|输出文件|报告文件|最终报告|final|deliverable|report file|artifact|output file)/i;
function materializeLanes(plan, pkg, draft, packageIndex, requirementText) {
    const drafts = draft.lanes;
    if (drafts.length < 2)
        return { lanes: [], merge: null, reason: '没有足够的独立切片，按单包执行' };
    if (drafts.length > MAX_LANES)
        return { lanes: [], merge: null, reason: `车道超过 ${MAX_LANES} 条，按单包执行` };
    const finalIsFile = FILE_LIKE.test(pkg.deliverable);
    if (!finalIsFile && !drafts.every((lane) => FILE_LIKE.test(lane.deliverable))) {
        return {
            lanes: [],
            merge: null,
            reason: '父包和车道都没有可装配的文件产物，按单包执行',
        };
    }
    const laneCovers = new Set();
    for (const lane of drafts)
        for (const id of lane.covers)
            laneCovers.add(id);
    const mergeCovers = new Set(draft.mergeCovers.filter((id) => (pkg.covers ?? []).includes(id)));
    for (const id of pkg.covers ?? []) {
        if (laneCovers.has(id) || mergeCovers.has(id))
            continue;
        if (MERGE_LEVEL_REQUIREMENT.test(requirementText.get(id) ?? ''))
            mergeCovers.add(id);
    }
    const missing = (pkg.covers ?? []).filter((id) => !laneCovers.has(id) && !mergeCovers.has(id));
    if (missing.length > 0) {
        return {
            lanes: [],
            merge: null,
            reason: `车道没有覆盖父包需求 ${missing.join('、')}，为避免漏验按单包执行`,
        };
    }
    if (plan.nodes.length + drafts.length + 1 > plan.budget.maxNodes) {
        return { lanes: [], merge: null, reason: `节点数将超过计划上限 ${plan.budget.maxNodes}，按单包执行` };
    }
    const used = new Set(plan.nodes.map((node) => node.deliverable.trim()));
    const lanes = drafts.map((lane, offset) => {
        const node = laneToNode(lane, packageIndex, offset + 1, pkg, drafts.length);
        const originalDeliverable = normRelPath(node.deliverable);
        const pkgDeliverable = normRelPath(pkg.deliverable);
        if (!FILE_LIKE.test(node.deliverable) && finalIsFile) {
            const dot = pkg.deliverable.lastIndexOf('.');
            const slash = Math.max(pkg.deliverable.lastIndexOf('/'), pkg.deliverable.lastIndexOf('\\'));
            node.deliverable =
                dot > slash && dot >= 0
                    ? `${pkg.deliverable.slice(0, dot)}.${node.id}${pkg.deliverable.slice(dot)}`
                    : `${pkg.deliverable}.${node.id}`;
            plan.notes.push(`${node.id} 没有独立产物路径，已分配片段路径 ${node.deliverable}`);
        }
        node.deliverable = dedupeLaneDeliverable(node.deliverable, node.id, used);
        if (normRelPath(node.deliverable) !== originalDeliverable) {
            node.acceptance = node.acceptance.map((acc) => {
                if (!acc.check || !('path' in acc.check))
                    return acc;
                const p = normRelPath(acc.check.path);
                if (p === originalDeliverable || (pkgDeliverable && p === pkgDeliverable)) {
                    return { ...acc, check: { ...acc.check, path: node.deliverable } };
                }
                return acc;
            });
        }
        if (node.readOnly && FILE_LIKE.test(pkg.deliverable)) {
            node.readOnly = false;
            plan.notes.push(`${node.id} 继承父包文件交付，已从只读改为可写`);
        }
        // 车道自愈闭环：如果分配路径后仍没有结构化验收，自动给 A1 补文件存在检查
        if (FILE_LIKE.test(node.deliverable) && !node.acceptance.some((item) => item.check)) {
            const first = node.acceptance[0];
            if (first) {
                first.check = { kind: 'file', path: node.deliverable, minBytes: 1 };
            }
            else {
                node.acceptance.push({
                    id: acceptanceId(1),
                    text: `切片产物 ${node.deliverable} 存在且非空`,
                    check: { kind: 'file', path: node.deliverable, minBytes: 1 },
                });
            }
        }
        return node;
    });
    const merge = mergeToNode(pkg, packageIndex, lanes);
    merge.covers = [...mergeCovers];
    pkg.laneIds = lanes.map((lane) => lane.id);
    pkg.mergeId = merge.id;
    if (setNodeState(pkg, 'ready'))
        setNodeState(pkg, 'expanding');
    return { lanes, merge, reason: `拆成 ${lanes.length} 条并行车道 + 1 个确定性归并` };
}
function compileRequirementCheck(text, deliverable) {
    if (!FILE_LIKE.test(deliverable))
        return undefined;
    if (/[\\/]$/.test(deliverable.trim()))
        return undefined;
    const source = String(text ?? '');
    if (/(字|字符|汉字)/.test(source)) {
        const match = /(\d{1,6})\s*(?:(?:-|–|—|~|～|至|到)\s*(\d{1,6}))?\s*(?:个)?\s*(?:中文)?\s*(?:汉字|字|字符)/.exec(source) ??
            /(?:字数|汉字数|字符数)[^0-9]{0,6}(\d{1,6})\s*(?:-|–|—|~|～|至|到)\s*(\d{1,6})/.exec(source);
        if (match) {
            const first = Number(match[1]);
            const second = match[2] ? Number(match[2]) : first;
            if (Number.isFinite(first) && first > 0) {
                let min = Math.min(first, second);
                let max = Math.max(first, second);
                if (/(约|左右|±|正负)/.test(source)) {
                    min = Math.max(1, Math.floor(min * 0.9));
                    max = Math.ceil(max * 1.1);
                }
                return { kind: 'chars', path: deliverable, min, max };
            }
        }
    }
    if (/words?/i.test(source)) {
        const match = /(\d{1,7})\s*(?:(?:-|–|—|to)\s*(\d{1,7}))?\s*words?/i.exec(source);
        if (match) {
            const first = Number(match[1]);
            const second = match[2] ? Number(match[2]) : first;
            if (Number.isFinite(first) && first > 0) {
                return {
                    kind: 'words',
                    path: deliverable,
                    min: Math.min(first, second),
                    max: Math.max(first, second),
                };
            }
        }
    }
    const quoted = /["“'‘]([^"”'’]{1,60})["”'’]/.exec(source);
    if (quoted?.[1]) {
        if (/(不得包含|不能包含|禁止出现|不含)/.test(source)) {
            return { kind: 'absent', path: deliverable, text: quoted[1] };
        }
        if (/(包含|含|提到|写明)/.test(source)) {
            return { kind: 'contains', path: deliverable, text: quoted[1] };
        }
    }
    if (/(文件存在|存在且非空|生成.{0,6}文件|输出.{0,6}文件|写入.{0,6}文件|报告文件)/.test(source)) {
        return { kind: 'file', path: deliverable, minBytes: 1 };
    }
    return undefined;
}
function addAcceptance(list, text, check) {
    if (list.some((item) => String(item?.text ?? '').trim() === text.trim()))
        return list;
    return [...list, { id: '', text, ...(check ? { check } : {}) }];
}
function repairLaneCoverage(packages, requirements, warnings) {
    const textById = new Map(requirements.map((item) => [item.id, item.text]));
    for (const pkg of packages) {
        if (pkg.lanes.length < 2)
            continue;
        const laneCovered = new Set();
        for (const lane of pkg.lanes)
            for (const id of lane.covers)
                laneCovered.add(id);
        const mergeCovered = new Set(pkg.mergeCovers);
        const missing = pkg.covers.filter((id) => !laneCovered.has(id) && !mergeCovered.has(id));
        if (missing.length === 0)
            continue;
        const laneTarget = pkg.lanes[pkg.lanes.length - 1];
        for (const id of missing) {
            const text = textById.get(id) ?? id;
            laneTarget.covers = [...new Set([...laneTarget.covers, id])];
            laneTarget.acceptance = addAcceptance(laneTarget.acceptance, `已落实：${text}`, compileRequirementCheck(text, laneTarget.deliverable));
            pkg.mergeCovers = [...new Set([...pkg.mergeCovers, id])];
            pkg.acceptance = addAcceptance(pkg.acceptance, `已落实：${text}`, compileRequirementCheck(text, pkg.deliverable));
        }
        warnings.push(`${pkg.title} 有 ${missing.length} 条需求没有被车道覆盖，已补进车道 ${laneTarget.title} 与最终验收`);
    }
}
function normRelPath(raw) {
    return String(raw ?? '')
        .trim()
        .replace(/^["'`]+|["'`]+$/g, '')
        .replace(/\\/g, '/')
        .replace(/^\.\//, '');
}
const FRESH_START_RE = /(?:完全从零开始|从零重新|从零开始|推翻旧版|不要?参考(?:任何)?(?:旧文件|历史文件|旧数据|旧报告|旧版)|全新独立生成|全新重写|from\s+scratch|fresh\s+start|ignore\s+(?:old|existing)|do\s+not\s+reference\s+(?:old|existing))/i;
const KEEP_EXISTING_RE = /(?:在(?:某个)?旧版(?:基础)?上(?:继续)?改|基于旧文件|沿用旧数据|based\s+on\s+existing)/i;
/** 通用判断用户是否明确要求“完全从零开始、不参考历史旧文件” */
export function detectFreshStart(task, answers) {
    if (answers && answers.length > 0) {
        const answerText = answers.map((a) => String(a.answer ?? '')).join('\n');
        if (FRESH_START_RE.test(answerText))
            return true;
        if (KEEP_EXISTING_RE.test(answerText) && !FRESH_START_RE.test(answerText)) {
            const strippedTask = String(task ?? '').replace(/\n\n【用户已确认[\s\S]*$/, '');
            return FRESH_START_RE.test(strippedTask);
        }
    }
    const strippedTask = String(task ?? '').replace(/\n\n【用户已确认[\s\S]*$/, '');
    return FRESH_START_RE.test(strippedTask);
}
/** 提取用户在原始任务中明确点名要读取的相对文件路径（排除纯数字版本号如 14.35） */
export function extractUserReferencedPaths(task) {
    const stripped = String(task ?? '').replace(/\n\n【用户已确认[\s\S]*$/, '');
    const found = new Set();
    const pattern = /(?:^|[\s"'`（(，,、：:])([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\.[A-Za-z][A-Za-z0-9]{0,7})(?=$|[\s"'`）)，,、。；：:!！?？])/g;
    for (const match of stripped.matchAll(pattern)) {
        const candidate = normRelPath(match[1] ?? '');
        if (!candidate || candidate.startsWith('http') || candidate.length > 180)
            continue;
        found.add(candidate);
    }
    return [...found];
}
function rollupPackageCovers(packages) {
    for (const pkg of packages) {
        if (pkg.lanes.length < 2)
            continue;
        const union = new Set(pkg.covers);
        for (const lane of pkg.lanes) {
            for (const id of lane.covers)
                union.add(id);
        }
        for (const id of pkg.mergeCovers)
            union.add(id);
        pkg.covers = [...union];
    }
}
function canReachPackage(packages, fromIdx, targetIdx) {
    const visited = new Set();
    const stack = [fromIdx];
    while (stack.length > 0) {
        const cur = stack.pop();
        if (cur === targetIdx)
            return true;
        if (visited.has(cur))
            continue;
        visited.add(cur);
        for (const depOneBased of packages[cur]?.dependsOn ?? []) {
            const depIdx = depOneBased - 1;
            if (depIdx >= 0 && depIdx < packages.length)
                stack.push(depIdx);
        }
    }
    return false;
}
function canReachLane(lanes, fromIdx, targetIdx) {
    const visited = new Set();
    const stack = [fromIdx];
    while (stack.length > 0) {
        const cur = stack.pop();
        if (cur === targetIdx)
            return true;
        if (visited.has(cur))
            continue;
        visited.add(cur);
        for (const depOneBased of lanes[cur]?.dependsOnLanes ?? []) {
            const depIdx = depOneBased - 1;
            if (depIdx >= 0 && depIdx < lanes.length)
                stack.push(depIdx);
        }
    }
    return false;
}
const SINK_TITLE_HINT = /(?:终稿|最终报告|总装|整合|汇总|合成|集成|组装|交付|总成|final|assemble|integrate|synthesize|bundle|entry|index)/i;
/**
 * 11.4.0 数据流自动拓扑编译器（纯图论，100% 领域无关）：
 * 根据全图文件的生产/消费关系（inputs + check.path）自动补齐缺失的 dependsOn 与 dependsOnLanes，
 * 并保护最终集成汇节点等待所有上游中间件就绪，从数学层彻底根治总装抢跑。
 */
export function wireDataflowDependencies(packages, userReferencedPaths, warnings) {
    if (packages.length < 2)
        return;
    const producerByPath = new Map();
    for (let i = 0; i < packages.length; i += 1) {
        const pkg = packages[i];
        const pDeliv = normRelPath(pkg.deliverable);
        if (FILE_LIKE.test(pDeliv))
            producerByPath.set(pDeliv, { pkgIdx: i, laneIdx: null });
        for (let k = 0; k < pkg.lanes.length; k += 1) {
            const lDeliv = normRelPath(pkg.lanes[k].deliverable);
            if (FILE_LIKE.test(lDeliv))
                producerByPath.set(lDeliv, { pkgIdx: i, laneIdx: k });
        }
    }
    for (let j = 0; j < packages.length; j += 1) {
        const pkg = packages[j];
        const ownPkgPath = normRelPath(pkg.deliverable);
        const consumerPaths = new Set();
        for (const inp of pkg.inputs) {
            const clean = normRelPath(inp);
            if (clean && clean !== ownPkgPath)
                consumerPaths.add(clean);
        }
        for (const acc of pkg.acceptance) {
            const p = acc.check && 'path' in acc.check ? normRelPath(acc.check.path) : '';
            if (p && p !== ownPkgPath)
                consumerPaths.add(p);
        }
        for (let m = 0; m < pkg.lanes.length; m += 1) {
            const lane = pkg.lanes[m];
            const ownLanePath = normRelPath(lane.deliverable);
            const laneConsumed = new Set();
            for (const inp of lane.inputs) {
                const clean = normRelPath(inp);
                if (clean && clean !== ownLanePath && clean !== ownPkgPath)
                    laneConsumed.add(clean);
            }
            for (const acc of lane.acceptance) {
                const p = acc.check && 'path' in acc.check ? normRelPath(acc.check.path) : '';
                if (p && p !== ownLanePath && p !== ownPkgPath)
                    laneConsumed.add(p);
            }
            for (const cPath of laneConsumed) {
                consumerPaths.add(cPath);
                const hit = producerByPath.get(cPath);
                if (hit && hit.pkgIdx === j && hit.laneIdx !== null && hit.laneIdx !== m) {
                    const depOneBased = hit.laneIdx + 1;
                    if (!lane.dependsOnLanes.includes(depOneBased) && !canReachLane(pkg.lanes, hit.laneIdx, m)) {
                        lane.dependsOnLanes = [...lane.dependsOnLanes, depOneBased];
                        warnings.push(`自动拓扑连线：${lane.title} 依赖同包车道 ${pkg.lanes[hit.laneIdx].title}（消费 ${cPath}）`);
                    }
                }
            }
        }
        for (const cPath of consumerPaths) {
            const hit = producerByPath.get(cPath);
            if (!hit || hit.pkgIdx === j)
                continue;
            const depOneBased = hit.pkgIdx + 1;
            if (!pkg.dependsOn.includes(depOneBased) && !canReachPackage(packages, hit.pkgIdx, j)) {
                pkg.dependsOn = [...pkg.dependsOn, depOneBased];
                warnings.push(`自动拓扑连线：P${j + 1}(${pkg.title}) 依赖 P${depOneBased}(${packages[hit.pkgIdx].title})（消费 ${cPath}）`);
            }
        }
    }
    // 终稿汇节点孤儿保护：当末包标题/目标显式表明为集成/总装汇节点时，自动等待未被消费的前置中间成果，既防孤儿遗漏又不误伤独立并行分支
    const lastIdx = packages.length - 1;
    const sink = packages[lastIdx];
    const sinkIsIntegrator = SINK_TITLE_HINT.test(`${sink.title} ${sink.goal}`);
    if (sinkIsIntegrator) {
        const hasOutgoing = new Set();
        for (const pkg of packages) {
            for (const dep of pkg.dependsOn)
                hasOutgoing.add(dep - 1);
        }
        const userNamedOutputs = new Set(userReferencedPaths.map(normRelPath));
        for (let i = 0; i < lastIdx; i += 1) {
            if (hasOutgoing.has(i))
                continue;
            const cand = packages[i];
            const deliv = normRelPath(cand.deliverable);
            if (!FILE_LIKE.test(deliv))
                continue;
            // 若用户原文里显式点了多个独立输出文件且本包就是其中之一（例如并发生成 summary.json 和 report.html），不强行串联
            if (userNamedOutputs.has(deliv) && sink.inputs.length === 0 && sink.dependsOn.length === 0)
                continue;
            const depOneBased = i + 1;
            if (!sink.dependsOn.includes(depOneBased) && !canReachPackage(packages, i, lastIdx)) {
                sink.dependsOn = [...sink.dependsOn, depOneBased];
                if (!sink.inputs.some((x) => normRelPath(x) === deliv)) {
                    sink.inputs = [...sink.inputs, cand.deliverable];
                }
                warnings.push(`终稿连线保护：${sink.title} 自动等待前置成果 P${depOneBased}(${deliv})`);
            }
        }
    }
}
function attachMissingRequirements(packages, requirements, warnings, userReferencedPaths = []) {
    if (packages.length === 0)
        return packages;
    rollupPackageCovers(packages);
    wireDataflowDependencies(packages, userReferencedPaths, warnings);
    if (requirements.length === 0)
        return packages;
    repairLaneCoverage(packages, requirements, warnings);
    const covered = new Set();
    for (const pkg of packages)
        for (const id of pkg.covers)
            covered.add(id);
    const missing = requirements.filter((item) => !covered.has(item.id));
    if (missing.length === 0)
        return packages;
    const target = packages[packages.length - 1];
    const laneTarget = target.lanes.length > 0 ? target.lanes[target.lanes.length - 1] : null;
    for (const item of missing) {
        target.covers = [...new Set([...target.covers, item.id])];
        if (laneTarget) {
            laneTarget.covers = [...new Set([...laneTarget.covers, item.id])];
            laneTarget.acceptance = addAcceptance(laneTarget.acceptance, `已落实：${item.text}`, compileRequirementCheck(item.text, laneTarget.deliverable));
            target.mergeCovers = [...new Set([...target.mergeCovers, item.id])];
        }
        const check = compileRequirementCheck(item.text, target.deliverable);
        target.acceptance = addAcceptance(target.acceptance, `已落实：${item.text}`, check);
    }
    warnings.push(`模型漏覆盖 ${missing.length} 条需求，已补进 ${target.title}${laneTarget ? ` 与车道 ${laneTarget.title}` : ''} 的覆盖与验收（未额外调用模型）`);
    return packages;
}
function defaultBudgetFor(nodeCount, execCount = nodeCount) {
    const base = DEFAULT_BUDGET;
    const elasticTokens = 450_000 + Math.max(1, execCount) * 150_000;
    return {
        maxNodes: Math.max(base.maxNodes, nodeCount + 8),
        maxRequests: Math.max(80, nodeCount * 16 + 24),
        maxTokens: Math.max(base.maxTokens, elasticTokens),
        reserveTokens: Math.min(base.reserveTokens, Math.max(base.maxTokens, elasticTokens)),
    };
}
export function createPlan10(input) {
    const now = input.now ?? Date.now();
    const warnings = input.warnings ?? [];
    const packages = attachMissingRequirements([...input.packages], input.requirements, warnings, input.userReferencedPaths ?? []);
    if (packages.length < 1 || packages.length > MAX_PACKAGES) {
        throw new Error(`顶层 package 必须在 1-${MAX_PACKAGES} 个之间（收到 ${packages.length} 个）`);
    }
    const nodes = packages.map((draft, index) => packageToNode(draft, index + 1, packages.length));
    const plan = {
        schemaVersion: SCHEMA_VERSION,
        engineVersion: ENGINE_VERSION,
        planId: input.planId ?? newPlanId(now),
        sessionId: input.sessionId,
        sourceMessageId: input.sourceMessageId ?? null,
        fingerprint: stableId(input.task),
        cwd: input.cwd,
        task: input.task,
        intent: String(input.intent ?? input.task).slice(0, 500),
        taskSummary: String(input.task).replace(/\s+/g, ' ').trim().slice(0, 200),
        createdAt: now,
        updatedAt: now,
        state: 'draft',
        nodes,
        budget: defaultBudgetFor(nodes.length),
        usage: {
            requests: 0,
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            estimatedTokens: 0,
        },
        triage: input.triage,
        notes: [],
        pendingQuestions: [...(input.pendingQuestions ?? [])],
        requirements: [...input.requirements],
        degradation: null,
        decisions: [],
        qualityMode: input.qualityMode ?? 'balanced',
        economyMode: input.economyMode === true,
        ...(input.freshStart ? { freshStart: true } : {}),
        ...(input.userReferencedPaths && input.userReferencedPaths.length > 0
            ? { userReferencedPaths: [...new Set(input.userReferencedPaths.map(normRelPath).filter(Boolean))] }
            : {}),
    };
    for (let index = 0; index < packages.length; index += 1) {
        const draft = packages[index];
        const pkg = nodes[index];
        if (!draft || !pkg)
            continue;
        const requirementText = new Map(input.requirements.map((item) => [item.id, item.text]));
        const expansion = materializeLanes(plan, pkg, draft, index + 1, requirementText);
        if (expansion.lanes.length > 0 && expansion.merge) {
            plan.nodes.push(...expansion.lanes, expansion.merge);
            plan.notes.push(`${pkg.id} ${expansion.reason}`);
        }
        else if (draft.lanes.length >= 2) {
            plan.notes.push(`${pkg.id} ${expansion.reason}`);
        }
    }
    const execCountAfter = Math.max(1, executableNodes(plan).length);
    plan.budget.maxNodes = Math.max(plan.budget.maxNodes, plan.nodes.length + 4);
    plan.budget.maxRequests = Math.max(plan.budget.maxRequests, Math.max(80, plan.nodes.length * 16 + 24));
    if (input.budget?.maxTokens === undefined || input.budget.maxTokens === DEFAULT_BUDGET.maxTokens) {
        const elastic = 450_000 + execCountAfter * 150_000;
        plan.budget.maxTokens = Math.max(plan.budget.maxTokens, elastic);
    }
    if (input.budget?.maxNodes !== undefined) {
        plan.budget.maxNodes = numOf(input.budget.maxNodes, plan.budget.maxNodes, 1, 500);
    }
    if (input.budget?.maxRequests !== undefined) {
        plan.budget.maxRequests = numOf(input.budget.maxRequests, plan.budget.maxRequests, 1, 1000);
    }
    if (input.budget?.maxTokens !== undefined && input.budget.maxTokens !== DEFAULT_BUDGET.maxTokens) {
        plan.budget.maxTokens = numOf(input.budget.maxTokens, plan.budget.maxTokens, 2_000, 10_000_000);
    }
    if (input.budget?.reserveTokens !== undefined) {
        plan.budget.reserveTokens = numOf(input.budget.reserveTokens, plan.budget.reserveTokens, 0, 10_000_000);
    }
    if (plan.budget.reserveTokens > plan.budget.maxTokens)
        plan.budget.reserveTokens = plan.budget.maxTokens;
    const problems = validateGraph(plan.nodes);
    if (problems.length > 0)
        throw new Error(problems.map((item) => item.message).join('；'));
    if (plan.freshStart) {
        applyFreshStartSandbox(plan);
    }
    distributeBudget(plan);
    for (const warning of warnings)
        plan.notes.push(warning);
    plan.state = plan.pendingQuestions.length > 0 ? 'awaiting-confirm' : 'ready';
    refreshReady(plan);
    return plan;
}
/**
 * 11.4.0 隔离沙盒路径重写：
 * 在 freshStart 模式下，保持最终汇节点交付物在原期望路径（如 out/final_report.html），
 * 将所有中间过程产物原子迁入 .workplan-runs/<planId>/...，并同步重写全图引用路径。
 */
export function applyFreshStartSandbox(plan) {
    if (!plan.freshStart)
        return;
    const runDir = `.workplan-runs/${plan.planId}`;
    plan.runDir = runDir;
    if (plan.nodes.length <= 1) {
        plan.notes.push(`已启用「完全从零开始」单包隔离保护（目录 ${runDir}）`);
        return;
    }
    const depTargets = new Set();
    for (const n of plan.nodes) {
        for (const d of n.dependsOn)
            depTargets.add(d);
    }
    // 判定对外最终包（无其他包依赖它的顶层汇节点包；有下游消费者的中间产物包一律迁入沙盒隔离）
    const finalPackageIds = new Set();
    for (const n of plan.nodes) {
        if (n.kind !== 'package')
            continue;
        const isTopSink = !depTargets.has(n.id);
        if (isTopSink) {
            finalPackageIds.add(n.id);
        }
    }
    if (finalPackageIds.size === 0) {
        const pkgs = plan.nodes.filter((n) => n.kind === 'package');
        const lastPkg = pkgs[pkgs.length - 1];
        if (lastPkg)
            finalPackageIds.add(lastPkg.id);
    }
    const finalPaths = new Set();
    for (const n of plan.nodes) {
        if (n.kind === 'package' && finalPackageIds.has(n.id)) {
            const p = normRelPath(n.deliverable);
            if (FILE_LIKE.test(p))
                finalPaths.add(p);
        }
    }
    const rewriteMap = new Map();
    for (const node of plan.nodes) {
        const rel = normRelPath(node.deliverable);
        if (!FILE_LIKE.test(rel) || node.readOnly)
            continue;
        if (rel.startsWith('.workplan-runs/'))
            continue;
        const keepAtTarget = (node.kind === 'package' && finalPackageIds.has(node.id)) ||
            (node.kind === 'merge' && node.parentId !== null && finalPackageIds.has(node.parentId)) ||
            (node.kind === 'lane' && finalPaths.has(rel));
        if (keepAtTarget)
            continue;
        const sandboxed = `${runDir}/${rel}`;
        rewriteMap.set(rel, sandboxed);
        node.deliverable = sandboxed;
    }
    if (rewriteMap.size === 0) {
        plan.notes.push(`已启用「完全从零开始」隔离保护（目录 ${runDir}）`);
        return;
    }
    const sortedRewrites = [...rewriteMap.entries()].sort((a, b) => b[0].length - a[0].length);
    const mapPath = (raw) => rewriteMap.get(normRelPath(raw)) ?? raw;
    for (const node of plan.nodes) {
        node.inputs = node.inputs.map(mapPath);
        node.acceptance = node.acceptance.map((acc) => {
            if (!acc.check || !('path' in acc.check))
                return acc;
            const mapped = mapPath(acc.check.path);
            return mapped === acc.check.path ? acc : { ...acc, check: { ...acc.check, path: mapped } };
        });
        for (const [oldRel, newRel] of sortedRewrites) {
            if (!node.goal.includes(oldRel) || node.goal.includes(newRel))
                continue;
            const escaped = oldRel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            node.goal = node.goal.replace(new RegExp(`(?<![A-Za-z0-9_./-])${escaped}(?![A-Za-z0-9_.-])`, 'g'), newRel);
        }
    }
    plan.notes.push(`已启用「完全从零开始」物理隔离沙盒：${rewriteMap.size} 个中间产物已迁入 ${runDir}/，旧文件已被门禁隔离`);
}
export function distributeBudget(plan) {
    const leaves = executableNodes(plan);
    if (leaves.length === 0)
        return;
    const usable = Math.max(2_000, plan.budget.maxTokens - plan.budget.reserveTokens);
    const estimates = leaves.map((node) => Math.max(1, estimateNodeTokens(node)));
    const total = estimates.reduce((sum, value) => sum + value, 0);
    let allocated = 0;
    for (let index = 0; index < leaves.length; index += 1) {
        const node = leaves[index];
        const share = Math.max(1_200, Math.floor((usable * estimates[index]) / total));
        node.budget = defaultNodeBudget(share);
        node.budget.estimated = estimates[index];
        allocated += share;
    }
    if (allocated > usable) {
        const ratio = usable / allocated;
        for (const node of leaves) {
            node.budget.maxTokens = Math.max(800, Math.floor(node.budget.maxTokens * ratio));
        }
    }
}
export function executableNodes(plan) {
    const parentIds = new Set(plan.nodes
        .filter((node) => node.kind === 'package' &&
        (node.laneIds?.length ?? 0) > 0 &&
        plan.nodes.some((child) => child.kind === 'merge' && child.parentId === node.id))
        .map((node) => node.id));
    return plan.nodes.filter((node) => node.kind !== 'merge' && !parentIds.has(node.id));
}
/** 11.3.0 统一单一真相进度节点集：包含所有并行车道 + 独立工作包 + 归并环节（只排除已展开的容器父包） */
export function actionableNodes(plan) {
    const expandedParentIds = new Set(plan.nodes
        .filter((node) => node.kind === 'package' &&
        (node.laneIds?.length ?? 0) > 0 &&
        plan.nodes.some((child) => child.kind === 'merge' && child.parentId === node.id))
        .map((node) => node.id));
    return plan.nodes.filter((node) => !expandedParentIds.has(node.id));
}
/** 统一全链路真实进度计算（供 store 索引、status 工具、运行总结与前端看板共用） */
export function planProgress(plan) {
    const nodes = actionableNodes(plan);
    const done = nodes.filter((node) => node.state === 'done').length;
    const blocked = nodes.filter((node) => node.state === 'blocked').length;
    const skipped = nodes.filter((node) => node.state === 'skipped').length;
    const ready = nodes.filter((node) => node.state === 'ready').length;
    const mergePending = nodes.filter((node) => node.kind === 'merge' && node.state !== 'done').length;
    const total = nodes.length;
    const rawPercent = total > 0 ? Math.round((done / total) * 100) : 0;
    const percent = plan.state === 'done'
        ? 100
        : blocked > 0 || mergePending > 0 || done < total
            ? Math.min(99, rawPercent)
            : rawPercent;
    return { done, total, percent, ready, blocked, skipped, mergePending };
}
export function setPlanState(plan, next, note) {
    if (!canTransitionPlan(plan.state, next))
        return false;
    plan.state = next;
    plan.updatedAt = Date.now();
    if (note && note.trim())
        plan.notes.push(note.trim());
    return true;
}
export function setNodeState(node, next, now = Date.now()) {
    if (!canTransitionNode(node.state, next))
        return false;
    node.state = next;
    if (next === 'running' && node.startedAt === null)
        node.startedAt = now;
    if (next === 'done' || next === 'blocked' || next === 'skipped')
        node.finishedAt = now;
    return true;
}
export function refreshReady(plan) {
    const byId = new Map(plan.nodes.map((node) => [node.id, node]));
    const changed = [];
    for (const node of plan.nodes) {
        if (node.state !== 'pending' && node.state !== 'waiting')
            continue;
        const depsDone = node.dependsOn.every((dep) => byId.get(dep)?.state === 'done');
        if (!depsDone)
            continue;
        if (node.state === 'waiting') {
            if (!setNodeState(node, 'pending'))
                continue;
        }
        if (setNodeState(node, 'ready'))
            changed.push(node.id);
    }
    return changed;
}
export function markWaitingDownstream(plan, rootId, reason) {
    const text = reason.trim() || `上游 ${rootId} 未完成，正在等待`;
    const changed = [];
    const seen = new Set();
    const queue = [rootId];
    while (queue.length > 0) {
        const current = queue.shift();
        if (current === undefined)
            break;
        for (const node of plan.nodes) {
            if (seen.has(node.id) || !node.dependsOn.includes(current))
                continue;
            seen.add(node.id);
            queue.push(node.id);
            if (node.state === 'running' || node.state === 'judging' || node.state === 'merging' || node.state === 'done') {
                continue;
            }
            if (node.state === 'waiting') {
                changed.push(node.id);
                continue;
            }
            if (setNodeState(node, 'waiting')) {
                node.failure = {
                    code: 'UPSTREAM_WAITING',
                    message: text,
                    publicMessage: text,
                    retryable: true,
                };
                changed.push(node.id);
            }
        }
    }
    return changed;
}
export function canFinalizePlan(plan) {
    return plan.nodes.length > 0 && plan.nodes.every((node) => node.state === 'done');
}
export function resetForRetry(plan) {
    const changed = [];
    for (const node of plan.nodes) {
        if (node.state === 'done' || node.state === 'pending' || node.state === 'ready' || node.state === 'expanding') {
            continue;
        }
        if (node.state === 'running' || node.state === 'judging' || node.state === 'merging')
            continue;
        if (node.kind === 'package' && node.mergeId) {
            if (setNodeState(node, 'expanding')) {
                node.failure = null;
                changed.push(node.id);
            }
            continue;
        }
        if (setNodeState(node, 'pending')) {
            node.failure = null;
            changed.push(node.id);
        }
    }
    refreshReady(plan);
    return changed;
}
