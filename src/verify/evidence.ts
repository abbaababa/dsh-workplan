import type {
  EvidenceClaim,
  EvidenceClaimInput,
  EvidenceClaimKind,
  EvidenceCoverage,
  EvidenceItem,
  EvidenceItemInput,
  EvidenceLedger,
  EvidenceStatus,
  UnitReport,
} from '../core/types.js';

/**
 * 批次2 证据账本与跨源一致性检查：
 * - 每条主张（数字/事实/推理/结论）带编号、证据编号、状态（已核/未核/缺口/冲突）；
 * - 每条证据带来源、获取时间、快照指纹、复核方式与状态；
 * - 证据状态由主流程按“引用是否存在 + 被引证据状态”统一判定，不采信子任务自报“已核”；
 * - 跨源一致性层：数字主张无来源/未核且未声明缺口、证据冲突、引用不存在的证据编号都会被判缺口。
 */

const STATUSES: readonly EvidenceStatus[] = ['verified', 'unverified', 'gap', 'conflict'];
const KINDS: readonly EvidenceClaimKind[] = ['number', 'fact', 'reasoning', 'conclusion'];

function normalizeStatus(raw: unknown, fallback: EvidenceStatus): EvidenceStatus {
  return typeof raw === 'string' && (STATUSES as readonly string[]).includes(raw)
    ? (raw as EvidenceStatus)
    : fallback;
}

function normalizeKind(raw: unknown): EvidenceClaimKind {
  return typeof raw === 'string' && (KINDS as readonly string[]).includes(raw)
    ? (raw as EvidenceClaimKind)
    : 'fact';
}

export function emptyEvidenceLedger(now = Date.now()): EvidenceLedger {
  return {
    version: 1,
    updatedAt: now,
    items: [],
    claims: [],
    coverage: {
      totalClaims: 0,
      backedClaims: 0,
      verifiedClaims: 0,
      gapClaims: 0,
      conflictClaims: 0,
      unverifiedClaims: 0,
    },
  };
}

export function computeEvidenceCoverage(claims: readonly EvidenceClaim[]): EvidenceCoverage {
  let verified = 0;
  let gap = 0;
  let conflict = 0;
  let unverified = 0;
  const backed = claims.filter((c) => c.evidenceIds.length > 0).length;
  for (const c of claims) {
    if (c.status === 'verified') verified += 1;
    else if (c.status === 'gap') gap += 1;
    else if (c.status === 'conflict') conflict += 1;
    else unverified += 1;
  }
  return {
    totalClaims: claims.length,
    backedClaims: backed,
    verifiedClaims: verified,
    gapClaims: gap,
    conflictClaims: conflict,
    unverifiedClaims: unverified,
  };
}

function normalizeEvidenceItems(
  incoming: readonly EvidenceItemInput[] | undefined,
  unitId: string,
  startSeq: number,
): EvidenceItem[] {
  const out: EvidenceItem[] = [];
  if (!Array.isArray(incoming)) return out;
  let seq = startSeq;
  for (const raw of incoming) {
    if (!raw || typeof raw !== 'object') continue;
    const source = typeof raw.source === 'string' ? raw.source.trim() : '';
    if (!source) continue;
    seq += 1;
    const id =
      typeof raw.id === 'string' && raw.id.trim().length > 0 ? raw.id.trim() : `E-${unitId}-${seq}`;
    out.push({
      id,
      source,
      ...(typeof raw.retrievedAt === 'string' && raw.retrievedAt.trim()
        ? { retrievedAt: raw.retrievedAt.trim() }
        : {}),
      ...(typeof raw.snapshotFingerprint === 'string' && raw.snapshotFingerprint.trim()
        ? { snapshotFingerprint: raw.snapshotFingerprint.trim() }
        : {}),
      method:
        typeof raw.method === 'string' && raw.method.trim()
          ? raw.method.trim()
          : '未说明复核方式',
      status: normalizeStatus(raw.status, 'unverified'),
      unitId,
    });
  }
  return out;
}

function adjudicateClaimStatus(
  input: EvidenceClaimInput,
  evidenceById: ReadonlyMap<string, EvidenceItem>,
): EvidenceStatus {
  const explicit = input.status !== undefined ? normalizeStatus(input.status, 'unverified') : undefined;
  if (explicit === 'conflict' || explicit === 'gap') return explicit;
  const ids = Array.isArray(input.evidenceIds)
    ? input.evidenceIds.filter((x): x is string => typeof x === 'string' && x.length > 0)
    : [];
  if (ids.length === 0) return explicit === 'verified' ? 'unverified' : 'unverified';
  const refs = ids.map((id) => evidenceById.get(id)).filter((x): x is EvidenceItem => x !== undefined);
  if (refs.length !== ids.length) return 'unverified';
  if (refs.some((e) => e.status === 'conflict')) return 'conflict';
  if (refs.some((e) => e.status === 'gap')) return 'gap';
  if (refs.some((e) => e.status === 'unverified')) return 'unverified';
  if (explicit === 'unverified') return 'unverified';
  return 'verified';
}

/** 把某个子步骤报告里的证据与主张并入计划证据账本（不采信自报已核，统一重新判定状态）。 */
export function mergeEvidenceLedger(
  prev: EvidenceLedger | undefined,
  report: Pick<UnitReport, 'claims' | 'evidence'>,
  unitId: string,
  now = Date.now(),
): EvidenceLedger {
  const base = prev ?? emptyEvidenceLedger(now);
  const evidenceItems = normalizeEvidenceItems(report.evidence, unitId, base.items.length);
  const existingIds = new Set(base.items.map((e) => e.id));
  const newItems = evidenceItems.filter((e) => !existingIds.has(e.id));
  const items = [...base.items, ...newItems];
  const byId = new Map(items.map((e) => [e.id, e]));

  const claims: EvidenceClaim[] = [...base.claims];
  const existingClaimIds = new Set(base.claims.map((c) => c.id));
  if (Array.isArray(report.claims)) {
    // 同一子任务可能在返修后再报一次：编号从已有数量继续，避免新一轮主张被去重吞掉。
    let seq = base.claims.filter((c) => c.unitId === unitId).length;
    for (const raw of report.claims) {
      if (!raw || typeof raw !== 'object') continue;
      const text = typeof raw.claim === 'string' ? raw.claim.trim() : '';
      if (!text) continue;
      seq += 1;
      const id = `C-${unitId}-${seq}`;
      if (existingClaimIds.has(id)) continue;
      const evidenceIds = Array.isArray(raw.evidenceIds)
        ? raw.evidenceIds.filter((x: unknown): x is string => typeof x === 'string' && x.length > 0)
        : [];
      claims.push({
        id,
        claim: text,
        kind: normalizeKind(raw.kind),
        evidenceIds,
        status: adjudicateClaimStatus(raw, byId),
        unitId,
      });
      existingClaimIds.add(id);
    }
  }

  return {
    version: 1,
    updatedAt: now,
    items,
    claims,
    coverage: computeEvidenceCoverage(claims),
  };
}

export interface CrossSourceLayerResult {
  readonly passed: boolean;
  readonly gaps: readonly string[];
  readonly checkedClaims: number;
}

/** 跨源一致性层：只对报告里明确提交了主张的子步骤做检查；没有主张就跳过，不影响旧行为。 */
export function evaluateCrossSourceLayer(
  ledger: EvidenceLedger,
  unitId?: string,
): CrossSourceLayerResult {
  const claims = unitId ? ledger.claims.filter((c) => c.unitId === unitId) : ledger.claims;
  if (claims.length === 0) return { passed: true, gaps: [], checkedClaims: 0 };
  const evidenceById = new Map(ledger.items.map((e) => [e.id, e]));
  const gaps: string[] = [];
  for (const claim of claims) {
    const label = `${claim.id}「${claim.claim.slice(0, 60)}${claim.claim.length > 60 ? '…' : ''}」`;
    for (const eid of claim.evidenceIds) {
      if (!evidenceById.has(eid)) {
        gaps.push(`主张 ${label} 引用了不存在的证据编号 ${eid}`);
      }
    }
    if (claim.status === 'conflict') {
      gaps.push(`主张 ${label} 存在互相冲突的证据或结论，需核对后统一口径`);
    } else if (claim.kind === 'number' && claim.status === 'unverified') {
      gaps.push(`数字主张 ${label} 尚无已核对来源，也未声明为信息缺口`);
    } else if (claim.evidenceIds.length === 0 && claim.status !== 'gap') {
      gaps.push(`主张 ${label} 未附任何证据编号`);
    }
  }
  return { passed: gaps.length === 0, gaps, checkedClaims: claims.length };
}

/** 给终审提示用的证据摘要：让终审知道哪些主张已核/未核/缺口/冲突。 */
export function summarizeEvidenceForPrompt(ledger: EvidenceLedger | undefined): string {
  if (!ledger || ledger.claims.length === 0) return '（本计划暂无结构化主张/证据账本）';
  const lines: string[] = [];
  // ⑦3 确定性排序：claims 常按写入顺序漂移（并行步骤到达先后不定），先按 id 排序再截断，
  // 保证同一账本每次喂给终审的摘要逐字节一致——清单顺序稳定，终审提示词的缓存才能命中。
  const orderedClaims = [...ledger.claims].sort((a, b) => a.id.localeCompare(b.id, 'en'));
  for (const claim of orderedClaims.slice(0, 80)) {
    const refs = claim.evidenceIds.length > 0 ? claim.evidenceIds.join(',') : '无';
    lines.push(
      `[${claim.id}] 状态=${claim.status} 类型=${claim.kind} 证据=${refs} | ${claim.claim.slice(0, 160)}`,
    );
  }
  if (orderedClaims.length > 80) {
    lines.push(`…其余 ${orderedClaims.length - 80} 条主张见证据账本`);
  }
  return lines.join('\n');
}
