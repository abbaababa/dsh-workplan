// 11.5.0 确定性归并：覆盖矩阵 + 产物检查 + 语义精化事实等价核对。
import type { Artifact, Check, CoverageRow, MergeOutcome, NodeReport, Requirement, WorkNode } from './types.js';

export type { MergeOutcome };

export type ArtifactChecker = (artifact: Artifact) => string | null;

export interface MergeOptions {
  checkArtifact?: ArtifactChecker;
  constants?: Record<string, string>;
  mergeDeliverable?: string;
  requirements?: readonly Requirement[];
  mergeCovers?: readonly string[];
  now?: number;
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'must', 'should', 'can', 'not',
  '一个', '并且', '同时', '以及', '必须', '需要', '可以', '不能', '所有', '至少', '包含',
]);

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

function overlap(parentText: string, candidateText: string): number {
  const parent = tokens(parentText);
  const candidate = tokens(candidateText);
  if (parent.size === 0 || candidate.size === 0) return 0;
  let hit = 0;
  for (const item of parent) if (candidate.has(item)) hit += 1;
  return hit / parent.size;
}

function laneCovers(parentText: string, parentId: string, lane: WorkNode): boolean {
  const declared = Array.isArray(lane.covers)
    ? lane.covers.filter((id) => typeof id === 'string' && id.length > 0)
    : [];
  if (declared.length > 0) return declared.includes(parentId);
  const texts = [lane.title, lane.goal, lane.deliverable, ...lane.acceptance.map((item) => item.text)];
  return texts.some((text) => overlap(parentText, text) >= 0.5);
}

function buildCoverage(
  pkg: WorkNode,
  lanes: readonly WorkNode[],
  mergeDeliverable?: string,
  requirements?: readonly Requirement[],
  mergeCovers?: readonly string[],
): CoverageRow[] {
  const finalRef = String(mergeDeliverable ?? '').trim();
  const isMergeLevel = (text: string): boolean => finalRef.length > 0 && text.includes(finalRef);
  const requirementText = new Map((requirements ?? []).map((item) => [item.id, item.text]));
  const mergeLevel = new Set(mergeCovers ?? []);
  const requiredIds = (pkg.covers ?? []).filter((id) => id.trim().length > 0);
  if (requiredIds.length > 0) {
    const rows = requiredIds.map((id) => {
      const coveredBy = lanes.filter((lane) => (lane.covers ?? []).includes(id)).map((lane) => lane.id);
      if (coveredBy.length === 0 && mergeLevel.has(id)) coveredBy.push('归并');
      return {
        acceptanceId: id,
        text: requirementText.get(id) ?? id,
        coveredBy,
        ok: coveredBy.length > 0,
      };
    });
    if (rows.length > 0) return rows;
  }
  return pkg.acceptance.map((criterion) => {
    const coveredBy = lanes
      .filter((lane) => laneCovers(criterion.text, criterion.id, lane))
      .map((lane) => lane.id);
    if (coveredBy.length === 0 && isMergeLevel(criterion.text)) coveredBy.push('归并');
    return {
      acceptanceId: criterion.id,
      text: criterion.text,
      coveredBy,
      ok: coveredBy.length > 0,
    };
  });
}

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

const SHARED_FACT = /(日期|时间|date|单位|unit|口径|caliber|币种|currency|时区|timezone|标的|symbol|代码|code|情景|scenario|概率|probability|合计|总计|total)/i;
const LOCAL_FACT = /(城市|city|来源|source|地区|region|文件|file|路径|path|lane|车道)/i;

function normFactText(raw: string): string {
  return String(raw ?? '').trim().normalize('NFKC').replace(/\s+/g, ' ').toLowerCase();
}

function boundaryContains(haystack: string, needle: string): boolean {
  let from = 0;
  while (from <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, from);
    if (idx < 0) return false;
    const before = idx > 0 ? haystack[idx - 1]! : '';
    const afterIdx = idx + needle.length;
    const after = afterIdx < haystack.length ? haystack[afterIdx]! : '';
    if ((idx === 0 || !/[a-z0-9]/.test(before)) && (afterIdx === haystack.length || !/[a-z0-9]/.test(after))) {
      return true;
    }
    from = idx + 1;
  }
  return false;
}

/** 11.5.0 语义精化包容判断（100% 领域无关）："002555" ⊂ "002555 三七互娱"、"2026-12-11" ⊂ "2026-12-11 收盘" 判为精化一致，真矛盾仍拦截 */
function areSubsumptionRefinements(values: readonly string[]): boolean {
  const norms = [...new Set(values.map(normFactText).filter(Boolean))];
  if (norms.length <= 1) return true;
  norms.sort((a, b) => b.length - a.length);
  const longest = norms[0]!;
  for (let i = 1; i < norms.length; i += 1) {
    if (!boundaryContains(longest, norms[i]!)) return false;
  }
  return true;
}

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
    if (!sharedKeys && (!SHARED_FACT.test(key) || LOCAL_FACT.test(key))) continue;
    if (!sharedKeys && list.every((item) => isNumericFact(item.value))) continue;
    const distinct = [...new Set(list.map((item) => item.value))];
    if (distinct.length > 1 && !(constants === undefined && areSubsumptionRefinements(distinct))) {
      conflicts.push(`事实冲突：${key} = ${distinct.join(' / ')}`);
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

export function mergeLanes(
  pkg: WorkNode,
  lanes: readonly WorkNode[],
  reports: readonly NodeReport[],
  options: MergeOptions = {},
): MergeOutcome {
  const coverage = buildCoverage(
    pkg,
    lanes,
    options.mergeDeliverable,
    options.requirements,
    options.mergeCovers,
  );
  const gaps: string[] = [];
  const conflicts: string[] = [];
  const checks: Check[] = [];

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

  const uncovered = coverage.filter((row) => !row.ok);
  gaps.push(...uncovered.map((row) => `需求未覆盖：${row.acceptanceId} ${row.text}`));
  checks.push(
    makeCheck(
      'M2',
      '父包每条需求至少被一条车道或归并覆盖',
      uncovered.length === 0,
      uncovered.length === 0
        ? `覆盖 ${coverage.length}/${coverage.length}`
        : `未覆盖 ${uncovered.map((row) => row.acceptanceId).join('、')}`,
    ),
  );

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

  conflicts.push(...checkFacts(lanes, reports, options.constants));
  checks.push(
    makeCheck(
      'M4',
      '跨车道事实一致',
      conflicts.length === 0,
      conflicts.length === 0 ? '未发现冲突' : conflicts.slice(0, 4).join('；'),
    ),
  );

  const ok = gaps.length === 0 && conflicts.length === 0;
  const summary = ok
    ? `归并完成：${lanes.length} 条车道、${coverage.length} 条需求全部覆盖，${artifacts.length} 个产物通过检查`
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

export function renderCoverage(coverage: readonly CoverageRow[]): string {
  return coverage
    .map((row) => `${row.acceptanceId} [${row.ok ? '√' : '×'}] ${row.text} <- ${row.coveredBy.join(',') || '无'}`)
    .join('\n');
}
