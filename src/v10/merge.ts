// 确定性归并：覆盖矩阵 + 产物检查 + 跨车道一致性。
//
// 归并默认不调用模型，它只回答四个问题：
//   1) 父包的每条验收，是否至少被一条车道覆盖？
//   2) 每条车道声明的产物，是否真的存在/非空/指纹一致？
//   3) 同一事实在不同车道是否互相矛盾？
//   4) 是否所有车道都完成了？
//
// 任何一条不满足 → 归并 blocked，并把缺口写清楚；绝不把“没做”写成“通过”。

import type { Artifact, Check, CoverageRow, NodeReport, WorkNode } from './types.js';

/** 产物检查器：返回 null 表示通过，返回字符串表示缺口 */
export type ArtifactChecker = (artifact: Artifact) => string | null;

export interface MergeOptions {
  /** 检查产物；返回 null 表示通过，返回字符串表示缺口 */
  checkArtifact?: ArtifactChecker;
  /** 共享常量：键 → 期望值；车道 facts 与它不一致即冲突 */
  constants?: Record<string, string>;
  /** 最终合并产物路径：父包里检查它的验收算“归并级”，由归并自身覆盖，不算缺口 */
  mergeDeliverable?: string;
  now?: number;
}

export interface MergeOutcome {
  ok: boolean;
  report: NodeReport;
  coverage: CoverageRow[];
  conflicts: string[];
  gaps: string[];
}

/** 词袋里不参与覆盖判定的高频虚词 */
const STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'that',
  'this',
  'from',
  'into',
  'must',
  'should',
  'can',
  'not',
  '一个',
  '并且',
  '同时',
  '以及',
  '必须',
  '需要',
  '可以',
  '不能',
  '所有',
  '至少',
  '包含',
]);

/**
 * 文本 → 词袋：
 *   - 英文按空格分词，长度 ≥2 的实词入袋；
 *   - 中文按二元组入袋（“文件存在” → 文件/件存/存在），避免分词依赖。
 */
function tokens(text: string): Set<string> {
  const clean = String(text ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
  const result = new Set<string>();
  for (const word of clean.split(/\s+/)) {
    if (word.length < 2 || STOP_WORDS.has(word)) continue;
    if (/[\u4e00-\u9fff]/.test(word)) {
      const chars = Array.from(word);
      for (let index = 0; index + 1 < chars.length; index += 1) {
        result.add(`${chars[index]}${chars[index + 1]}`);
      }
    } else {
      result.add(word);
    }
  }
  return result;
}

/** 覆盖率：命中的父验收词数 / 父验收词数；分母用父文本，短标题不能冒充全覆盖 */
function overlap(parentText: string, candidateText: string): number {
  const parent = tokens(parentText);
  const candidate = tokens(candidateText);
  if (parent.size === 0 || candidate.size === 0) return 0;
  let hit = 0;
  for (const item of parent) if (candidate.has(item)) hit += 1;
  return hit / parent.size;
}

/**
 * 这条车道是否覆盖某个父验收：
 *   - 只要车道显式声明了 covers，就以声明为准，不再用文本相似度兜底；
 *   - 否则用标题/目标/产物/验收文字做相似度判定，阈值 0.5。
 */
function laneCovers(parentText: string, parentId: string, lane: WorkNode): boolean {
  const declared = Array.isArray(lane.covers)
    ? lane.covers.filter((id) => typeof id === 'string' && id.length > 0)
    : [];
  if (declared.length > 0) return declared.includes(parentId);
  const texts = [lane.title, lane.goal, lane.deliverable, ...lane.acceptance.map((item) => item.text)];
  return texts.some((text) => overlap(parentText, text) >= 0.5);
}

/** 构造覆盖矩阵：父包每条验收 → 覆盖它的车道；引用最终合并文件的验收由归并自身覆盖 */
function buildCoverage(pkg: WorkNode, lanes: readonly WorkNode[], mergeDeliverable?: string): CoverageRow[] {
  const finalRef = String(mergeDeliverable ?? '').trim();
  const isMergeLevel = (text: string): boolean => finalRef.length > 0 && text.includes(finalRef);
  return pkg.acceptance.map((criterion) => {
    const coveredBy = lanes
      .filter((lane) => laneCovers(criterion.text, criterion.id, lane))
      .map((lane) => lane.id);
    // 父包里“检查最终合并文件”的验收（例如 `test -s final.json` / `jq ... final.html`）
    // 车道没法覆盖，只能由归并产出后自己核对；标成缺口会让归并永远过不了（真机 3 次归并失败的根因）。
    if (coveredBy.length === 0 && isMergeLevel(criterion.text)) coveredBy.push('归并');
    return {
      acceptanceId: criterion.id,
      text: criterion.text,
      coveredBy,
      ok: coveredBy.length > 0,
    };
  });
}

/** 车道完成度：数量对齐、状态 done、有交卷且交卷状态 done */
function checkLaneDone(lanes: readonly WorkNode[], reports: readonly NodeReport[]): string[] {
  const gaps: string[] = [];
  if (reports.length !== lanes.length) {
    gaps.push(`交卷数量与车道数量不一致（${reports.length}/${lanes.length}）`);
  }
  for (let index = 0; index < lanes.length; index += 1) {
    const lane = lanes[index];
    const report = reports[index];
    if (!lane) continue;
    if (lane.state !== 'done') gaps.push(`车道 ${lane.id} 未完成（状态 ${lane.state}）`);
    if (!report) gaps.push(`车道 ${lane.id} 没有交卷`);
    else if (report.status !== 'done') gaps.push(`车道 ${lane.id} 交卷状态是 ${report.status}`);
  }
  return gaps;
}

/** 汇总所有车道的声明产物，按 path 去重（保留首次声明） */
function collectArtifacts(reports: readonly NodeReport[]): Artifact[] {
  const result: Artifact[] = [];
  const seen = new Set<string>();
  for (const report of reports) {
    for (const artifact of report.artifacts) {
      if (!artifact.path || seen.has(artifact.path)) continue;
      seen.add(artifact.path);
      result.push(artifact);
    }
  }
  return result;
}

function isNumericFact(value: string): boolean {
  return value.trim() !== '' && Number.isFinite(Number(value));
}

/**
 * 跨车道事实一致性：
 *   - 声明了共享常量：只比这些键；未声明的键（如 output_bytes）是车道本地事实，不参与；
 *   - 没声明共享常量：数值事实默认视为本地指标，只有字符串事实才跨车道比对。
 * 与共享常量不一致时单独报一条，方便用户直接改。
 */
function checkFacts(
  lanes: readonly WorkNode[],
  reports: readonly NodeReport[],
  constants: Record<string, string> | undefined,
): string[] {
  const conflicts: string[] = [];
  const byKey = new Map<string, Array<{ value: string; lane: string }>>();
  for (let index = 0; index < reports.length; index += 1) {
    const facts = reports[index]?.facts;
    if (!facts) continue;
    for (const [key, value] of Object.entries(facts)) {
      const list = byKey.get(key) ?? [];
      list.push({ value: String(value), lane: lanes[index]?.id ?? `lane-${index + 1}` });
      byKey.set(key, list);
    }
  }
  const sharedKeys = constants ? new Set(Object.keys(constants)) : null;
  for (const [key, list] of byKey) {
    if (sharedKeys && !sharedKeys.has(key)) continue;
    if (!sharedKeys && list.every((item) => isNumericFact(item.value))) continue;
    const distinct = new Set(list.map((item) => item.value));
    if (distinct.size > 1) {
      conflicts.push(`事实冲突：${key} = ${[...distinct].join(' / ')}`);
    }
    if (constants && key in constants) {
      const expected = constants[key];
      for (const item of list) {
        if (item.value !== expected) {
          conflicts.push(`与共享常量不一致：${key} = ${item.value}（应为 ${expected}）`);
        }
      }
    }
  }
  return conflicts;
}

function makeCheck(id: string, criterion: string, passed: boolean, evidence: string): Check {
  return { id, criterion, result: passed ? 'pass' : 'fail', evidence };
}

/** 归并：所有检查都通过才算 done；否则 blocked，并列出缺口 */
export function mergeLanes(
  pkg: WorkNode,
  lanes: readonly WorkNode[],
  reports: readonly NodeReport[],
  options: MergeOptions = {},
): MergeOutcome {
  const coverage = buildCoverage(pkg, lanes, options.mergeDeliverable);
  const gaps: string[] = [];
  const conflicts: string[] = [];
  const checks: Check[] = [];

  // M1：所有车道完成
  const laneGaps = checkLaneDone(lanes, reports);
  gaps.push(...laneGaps);
  checks.push(
    makeCheck(
      'M1',
      '所有车道完成',
      laneGaps.length === 0,
      laneGaps.length === 0 ? `共 ${lanes.length} 条车道全部完成` : laneGaps.slice(0, 4).join('；'),
    ),
  );

  // M2：父包验收覆盖
  const uncovered = coverage.filter((row) => !row.ok);
  gaps.push(...uncovered.map((row) => `验收未覆盖：${row.acceptanceId} ${row.text}`));
  checks.push(
    makeCheck(
      'M2',
      '父包每条验收至少被一条车道覆盖',
      uncovered.length === 0,
      uncovered.length === 0
        ? `覆盖 ${coverage.length}/${coverage.length}`
        : `未覆盖 ${uncovered.map((row) => row.acceptanceId).join('、')}`,
    ),
  );

  // M3：产物存在且非空（字节/指纹的深检由核验层/scheduler 的 checkArtifact 负责）
  const artifacts = collectArtifacts(reports);
  const artifactGaps: string[] = [];
  for (const artifact of artifacts) {
    if (artifact.bytes !== null && artifact.bytes <= 0) artifactGaps.push(`产物为空：${artifact.path}`);
    const custom = options.checkArtifact?.(artifact) ?? null;
    if (custom) artifactGaps.push(custom);
  }
  gaps.push(...artifactGaps);
  checks.push(
    makeCheck(
      'M3',
      '所有声明产物存在且非空',
      artifactGaps.length === 0,
      artifactGaps.length === 0 ? `检查 ${artifacts.length} 个产物` : artifactGaps.slice(0, 4).join('；'),
    ),
  );

  // M4：跨车道共享常量一致
  conflicts.push(...checkFacts(lanes, reports, options.constants));
  checks.push(
    makeCheck(
      'M4',
      '跨车道共享常量一致',
      conflicts.length === 0,
      conflicts.length === 0 ? '未发现冲突' : conflicts.slice(0, 4).join('；'),
    ),
  );

  const ok = gaps.length === 0 && conflicts.length === 0;
  const summary = ok
    ? `归并完成：${lanes.length} 条车道、${coverage.length} 条验收全部覆盖，${artifacts.length} 个产物通过检查`
    : `归并没有通过：${gaps.length} 个缺口、${conflicts.length} 个冲突`;
  const report: NodeReport = {
    status: ok ? 'done' : 'blocked',
    summary,
    checks,
    artifacts,
    commands: [],
    openQuestions: [...conflicts, ...gaps].slice(0, 12),
    question: null,
    options: [],
  };
  return { ok, report, coverage, conflicts, gaps };
}

/** 覆盖矩阵的紧凑文本，给界面/报告用 */
export function renderCoverage(coverage: readonly CoverageRow[]): string {
  return coverage
    .map((row) => `${row.acceptanceId} [${row.ok ? '√' : '×'}] ${row.text} <- ${row.coveredBy.join(',') || '无'}`)
    .join('\n');
}
