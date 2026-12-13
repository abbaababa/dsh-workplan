import { MAX_LANES, MAX_NODES_PER_PACKAGE, MIN_LANES } from './types.js';
export function nodeById(nodes, id) {
    return nodes.find((node) => node.id === id);
}
function duplicateIdProblems(nodes) {
    const problems = [];
    const seen = new Set();
    for (const node of nodes) {
        if (seen.has(node.id)) {
            problems.push({ code: 'DUPLICATE_ID', nodeId: node.id, message: `节点 id 重复：${node.id}` });
        }
        seen.add(node.id);
    }
    return problems;
}
function dependencyProblems(nodes) {
    const problems = [];
    const ids = new Set(nodes.map((node) => node.id));
    for (const node of nodes) {
        const checked = new Set();
        for (const dep of node.dependsOn) {
            if (dep === node.id) {
                problems.push({ code: 'SELF_DEPENDENCY', nodeId: node.id, message: '节点不能依赖自己' });
                continue;
            }
            if (checked.has(dep))
                continue;
            checked.add(dep);
            if (!ids.has(dep)) {
                problems.push({ code: 'UNKNOWN_DEPENDENCY', nodeId: node.id, message: `依赖了不存在的节点 ${dep}` });
            }
        }
    }
    return problems;
}
function cycleProblems(nodes) {
    const byId = new Map(nodes.map((node) => [node.id, node]));
    const color = new Map();
    const walk = (id) => {
        const current = color.get(id) ?? 0;
        if (current === 1)
            return true;
        if (current === 2)
            return false;
        color.set(id, 1);
        for (const dep of byId.get(id)?.dependsOn ?? []) {
            if (byId.has(dep) && walk(dep))
                return true;
        }
        color.set(id, 2);
        return false;
    };
    for (const node of nodes) {
        if (walk(node.id)) {
            return [{ code: 'CYCLE', nodeId: node.id, message: `依赖关系成环（经过 ${node.id}）` }];
        }
    }
    return [];
}
function parentProblems(nodes) {
    const problems = [];
    const byId = new Map(nodes.map((node) => [node.id, node]));
    const packageIds = new Set(nodes.filter((node) => node.kind === 'package').map((node) => node.id));
    const laneCount = new Map();
    const mergeCount = new Map();
    for (const node of nodes) {
        if (node.kind === 'package') {
            if (node.parentId !== null) {
                problems.push({ code: 'BAD_PARENT', nodeId: node.id, message: '顶层 package 的 parentId 必须为 null' });
            }
            continue;
        }
        if (!node.parentId || !packageIds.has(node.parentId)) {
            problems.push({ code: 'BAD_PARENT', nodeId: node.id, message: `${node.kind} 必须挂在已存在的 package 下` });
            continue;
        }
        if (node.kind === 'merge')
            mergeCount.set(node.parentId, (mergeCount.get(node.parentId) ?? 0) + 1);
        else
            laneCount.set(node.parentId, (laneCount.get(node.parentId) ?? 0) + 1);
        for (const dep of node.dependsOn) {
            const target = byId.get(dep);
            if (target && target.parentId !== null && target.parentId !== node.parentId) {
                problems.push({
                    code: 'LANE_OUTSIDE_PARENT',
                    nodeId: node.id,
                    message: `lane 不能依赖其他包的节点 ${dep}`,
                });
            }
        }
    }
    for (const [parentId, count] of mergeCount) {
        if (count > 1) {
            problems.push({
                code: 'DUPLICATE_MERGE',
                nodeId: parentId,
                message: `package ${parentId} 有 ${count} 个 merge，只允许 1 个`,
            });
        }
    }
    for (const [parentId, count] of laneCount) {
        if (count > 0 && (count < MIN_LANES || count > MAX_LANES)) {
            problems.push({
                code: 'TOO_MANY_LANES',
                nodeId: parentId,
                message: `package ${parentId} 展开了 ${count} 条车道，必须在 ${MIN_LANES}-${MAX_LANES} 之间`,
            });
        }
    }
    for (const parentId of laneCount.keys()) {
        const total = (laneCount.get(parentId) ?? 0) + (mergeCount.get(parentId) ?? 0);
        if (total > MAX_NODES_PER_PACKAGE) {
            problems.push({
                code: 'TOO_MANY_NODES',
                nodeId: parentId,
                message: `package ${parentId} 展开出 ${total} 个节点，超过上限 ${MAX_NODES_PER_PACKAGE}`,
            });
        }
    }
    return problems;
}
export function validateGraph(nodes) {
    const structural = [...duplicateIdProblems(nodes), ...dependencyProblems(nodes)];
    if (structural.length > 0)
        return structural;
    const parents = parentProblems(nodes);
    if (parents.length > 0)
        return parents;
    return cycleProblems(nodes);
}
function stableCompare(left, right) {
    return left.localeCompare(right, 'en');
}
export function topologicalOrder(nodes) {
    const problems = validateGraph(nodes);
    if (problems.length > 0)
        throw new Error(problems.map((problem) => problem.message).join('；'));
    const waiting = new Map(nodes.map((node) => [node.id, new Set(node.dependsOn)]));
    const order = [];
    while (waiting.size > 0) {
        const ready = [];
        for (const [id, deps] of waiting) {
            if (deps.size === 0)
                ready.push(id);
        }
        ready.sort(stableCompare);
        if (ready.length === 0)
            throw new Error('依赖关系成环，无法排序');
        for (const id of ready) {
            order.push(id);
            waiting.delete(id);
            for (const deps of waiting.values())
                deps.delete(id);
        }
    }
    return order;
}
export function readyNodes(nodes) {
    const byId = new Map(nodes.map((node) => [node.id, node]));
    return nodes.filter((node) => {
        if (node.state !== 'pending' && node.state !== 'ready')
            return false;
        return node.dependsOn.every((dep) => byId.get(dep)?.state === 'done');
    });
}
export function downstreamOf(nodes, rootId) {
    const found = new Set();
    const queue = [rootId];
    while (queue.length > 0) {
        const current = queue.shift();
        if (current === undefined)
            break;
        for (const node of nodes) {
            if (!node.dependsOn.includes(current) || found.has(node.id))
                continue;
            found.add(node.id);
            queue.push(node.id);
        }
    }
    return [...found];
}
export function criticalPath(nodes) {
    const byId = new Map(nodes.map((node) => [node.id, node]));
    const memo = new Map();
    const visit = (id, stack) => {
        const cached = memo.get(id);
        if (cached)
            return cached;
        if (stack.has(id))
            return { weight: 0, path: [] };
        const node = byId.get(id);
        if (!node)
            return { weight: 0, path: [] };
        stack.add(id);
        let bestWeight = 0;
        let bestPath = [];
        for (const dep of node.dependsOn) {
            const sub = visit(dep, stack);
            if (sub.weight > bestWeight) {
                bestWeight = sub.weight;
                bestPath = sub.path;
            }
        }
        stack.delete(id);
        const weight = bestWeight + Math.max(1, node.budget.estimated);
        const result = { weight, path: [...bestPath, id] };
        memo.set(id, result);
        return result;
    };
    let best = { weight: 0, path: [] };
    for (const node of nodes) {
        const current = visit(node.id, new Set());
        if (current.weight > best.weight)
            best = current;
    }
    return best.path;
}
export function lanesOf(nodes, packageNodeId) {
    return nodes
        .filter((node) => node.kind === 'lane' && node.parentId === packageNodeId)
        .sort((left, right) => stableCompare(left.id, right.id));
}
export function mergeOf(nodes, packageNodeId) {
    return nodes.find((node) => node.kind === 'merge' && node.parentId === packageNodeId);
}
