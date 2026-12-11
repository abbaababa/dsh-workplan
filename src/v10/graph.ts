// 图算法：拓扑、就绪、关键路径、展开校验。
//
// 本模块全部是纯函数，不改入参；唯一的写操作在 plan.ts / scheduler.ts。
// 三条不变量：
//   1) 依赖只认 done：上游没 done，下游就不算就绪；
//   2) 有环/未知依赖/重复 id 一律报错，绝不返回“半个顺序”；
//   3) lane/merge 只能挂在已存在的 package 下，一个包最多 1 个 merge。

import type { WorkNode } from './types.js';
import { MAX_LANES, MAX_NODES_PER_PACKAGE, MIN_LANES } from './types.js';

/** 图校验问题：code 给程序分支，message 给人读 */
export interface GraphProblem {
  code:
    | 'DUPLICATE_ID'
    | 'UNKNOWN_DEPENDENCY'
    | 'SELF_DEPENDENCY'
    | 'CYCLE'
    | 'BAD_PARENT'
    | 'TOO_MANY_NODES'
    | 'TOO_MANY_LANES'
    | 'DUPLICATE_MERGE'
    | 'LANE_OUTSIDE_PARENT';
  nodeId: string;
  message: string;
}

/** 按 id 查节点；不存在返回 undefined */
export function nodeById(nodes: readonly WorkNode[], id: string): WorkNode | undefined {
  return nodes.find((node) => node.id === id);
}

/** 重复 id：同一 id 出现第二次起各报一条 */
function duplicateIdProblems(nodes: readonly WorkNode[]): GraphProblem[] {
  const problems: GraphProblem[] = [];
  const seen = new Set<string>();
  for (const node of nodes) {
    if (seen.has(node.id)) {
      problems.push({ code: 'DUPLICATE_ID', nodeId: node.id, message: `节点 id 重复：${node.id}` });
    }
    seen.add(node.id);
  }
  return problems;
}

/** 依赖引用：自依赖优先报 SELF，重复依赖只报一次，未知目标报 UNKNOWN */
function dependencyProblems(nodes: readonly WorkNode[]): GraphProblem[] {
  const problems: GraphProblem[] = [];
  const ids = new Set(nodes.map((node) => node.id));
  for (const node of nodes) {
    const checked = new Set<string>();
    for (const dep of node.dependsOn) {
      if (dep === node.id) {
        problems.push({ code: 'SELF_DEPENDENCY', nodeId: node.id, message: '节点不能依赖自己' });
        continue;
      }
      if (checked.has(dep)) continue;
      checked.add(dep);
      if (!ids.has(dep)) {
        problems.push({ code: 'UNKNOWN_DEPENDENCY', nodeId: node.id, message: `依赖了不存在的节点 ${dep}` });
      }
    }
  }
  return problems;
}

/** 环检测：三色 DFS；返回第一个被发现的环，不返回半截排序 */
function cycleProblems(nodes: readonly WorkNode[]): GraphProblem[] {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  // 0=未访问，1=访问中，2=已完成
  const color = new Map<string, 0 | 1 | 2>();
  const walk = (id: string): boolean => {
    const current = color.get(id) ?? 0;
    if (current === 1) return true;
    if (current === 2) return false;
    color.set(id, 1);
    for (const dep of byId.get(id)?.dependsOn ?? []) {
      if (byId.has(dep) && walk(dep)) return true;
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

/** 父子关系与展开规模：顶层包、车道数、归并数、跨包依赖 */
function parentProblems(nodes: readonly WorkNode[]): GraphProblem[] {
  const problems: GraphProblem[] = [];
  const packageIds = new Set(nodes.filter((node) => node.kind === 'package').map((node) => node.id));
  const laneCount = new Map<string, number>();
  const mergeCount = new Map<string, number>();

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
    if (node.kind === 'merge') mergeCount.set(node.parentId, (mergeCount.get(node.parentId) ?? 0) + 1);
    else laneCount.set(node.parentId, (laneCount.get(node.parentId) ?? 0) + 1);
    for (const dep of node.dependsOn) {
      const target = nodes.find((item) => item.id === dep);
      // lane/merge 可以依赖包外顶层节点，但不能依赖别的包的 lane/merge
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

/** 全量图校验：重复 → 引用 → 父子/规模 → 环。空数组 = 合法 */
export function validateGraph(nodes: readonly WorkNode[]): GraphProblem[] {
  const structural = [...duplicateIdProblems(nodes), ...dependencyProblems(nodes)];
  if (structural.length > 0) return structural;
  const parents = parentProblems(nodes);
  if (parents.length > 0) return parents;
  return cycleProblems(nodes);
}

/** 稳定排序：同层按 id 字典序，保证展示与调度可复现 */
function stableCompare(left: string, right: string): number {
  return left.localeCompare(right, 'en');
}

/**
 * 拓扑序：Kahn 分层，每层按 id 排序。
 * 入参非法直接抛错（把问题原样交给调用方），绝不返回部分顺序。
 */
export function topologicalOrder(nodes: readonly WorkNode[]): string[] {
  const problems = validateGraph(nodes);
  if (problems.length > 0) throw new Error(problems.map((problem) => problem.message).join('；'));

  const waiting = new Map(nodes.map((node) => [node.id, new Set(node.dependsOn)]));
  const order: string[] = [];
  while (waiting.size > 0) {
    const ready: string[] = [];
    for (const [id, deps] of waiting) {
      if (deps.size === 0) ready.push(id);
    }
    ready.sort(stableCompare);
    if (ready.length === 0) throw new Error('依赖关系成环，无法排序');
    for (const id of ready) {
      order.push(id);
      waiting.delete(id);
      for (const deps of waiting.values()) deps.delete(id);
    }
  }
  return order;
}

/**
 * 就绪集合：pending/ready 且所有前置 done。
 * lane 的父包不要求 done：父包只在归并完成后才 done，否则会互相等死。
 */
export function readyNodes(nodes: readonly WorkNode[]): WorkNode[] {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  return nodes.filter((node) => {
    if (node.state !== 'pending' && node.state !== 'ready') return false;
    return node.dependsOn.every((dep) => byId.get(dep)?.state === 'done');
  });
}

/** 某节点的下游传递闭包（不含自己），按发现顺序返回 */
export function downstreamOf(nodes: readonly WorkNode[], rootId: string): string[] {
  const found = new Set<string>();
  const queue: string[] = [rootId];
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) break;
    for (const node of nodes) {
      if (!node.dependsOn.includes(current) || found.has(node.id)) continue;
      found.add(node.id);
      queue.push(node.id);
    }
  }
  return [...found];
}

/**
 * 关键路径：按 budget.estimated 加权的最长路径；同权按首次遇到者保留。
 * 调度器用它决定“先派谁”，不参与正确性判定。
 */
export function criticalPath(nodes: readonly WorkNode[]): string[] {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const memo = new Map<string, { weight: number; path: string[] }>();
  const visit = (id: string, stack: Set<string>): { weight: number; path: string[] } => {
    const cached = memo.get(id);
    if (cached) return cached;
    if (stack.has(id)) return { weight: 0, path: [] };
    const node = byId.get(id);
    if (!node) return { weight: 0, path: [] };
    stack.add(id);
    let bestWeight = 0;
    let bestPath: string[] = [];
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
  let best: { weight: number; path: string[] } = { weight: 0, path: [] };
  for (const node of nodes) {
    const current = visit(node.id, new Set());
    if (current.weight > best.weight) best = current;
  }
  return best.path;
}

/** 某个包展开出的 lane（按 id 稳定排序） */
export function lanesOf(nodes: readonly WorkNode[], packageNodeId: string): WorkNode[] {
  return nodes
    .filter((node) => node.kind === 'lane' && node.parentId === packageNodeId)
    .sort((left, right) => stableCompare(left.id, right.id));
}

/** 某个包的 merge 节点（最多一个；多于一个由校验报错） */
export function mergeOf(nodes: readonly WorkNode[], packageNodeId: string): WorkNode | undefined {
  return nodes.find((node) => node.kind === 'merge' && node.parentId === packageNodeId);
}

/** 一个包是否已经展开：既有 lane 又有 merge */
export function isExpanded(nodes: readonly WorkNode[], packageNodeId: string): boolean {
  return lanesOf(nodes, packageNodeId).length > 0 && mergeOf(nodes, packageNodeId) !== undefined;
}

/** 声明为文件/目录的产物（用于只读节点检查） */
function looksLikePath(value: string): boolean {
  return /[\\/]|\.[A-Za-z0-9]{1,8}$/.test(value);
}

/**
 * 展开后的结构校验：lane 产物不能冲突，merge 必须依赖全部 lane。
 * 返回人话问题列表；空数组 = 合法。
 */
export function validateExpansion(nodes: readonly WorkNode[], packageNodeId: string): string[] {
  const problems: string[] = [];
  const lanes = lanesOf(nodes, packageNodeId);
  const merge = mergeOf(nodes, packageNodeId);
  if (lanes.length === 0) return ['没有 lane'];
  if (!merge) return ['缺少 merge'];

  const deliverables = new Set<string>();
  for (const lane of lanes) {
    const key = lane.deliverable.trim();
    if (!key) problems.push(`${lane.id} 缺少产物`);
    if (deliverables.has(key)) problems.push(`产物冲突：${key}`);
    deliverables.add(key);
    // 只读车道不许声明文件产物：它没有写权限，声明了也只会产出假证据
    if (lane.readOnly && looksLikePath(key)) {
      problems.push(`${lane.id} 是只读任务却声明文件产物：${key}`);
    }
  }
  for (const lane of lanes) {
    if (!merge.dependsOn.includes(lane.id)) problems.push(`merge 没有依赖 ${lane.id}`);
  }
  if (merge.dependsOn.length !== lanes.length) problems.push('merge 的依赖数量与 lane 数量不一致');
  for (const lane of lanes) {
    if (lane.kind !== 'lane' || lane.parentId !== packageNodeId) problems.push(`${lane.id} 不是本包的 lane`);
  }
  if (merge.kind !== 'merge' || merge.parentId !== packageNodeId) problems.push('merge 归属错误');
  return problems;
}
