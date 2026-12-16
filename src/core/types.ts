import type { FactorId, PlanId, SessionId, UnitId } from './ids.js';

export const SCHEMA_VERSION = 12 as const;
export const DEFAULT_BUDGET_TOKENS = 800_000 as const;
export const DEFAULT_MAX_CONCURRENCY = 3 as const;

export type Capability = 'read' | 'write' | 'shell' | 'web';
export type UnitRole = 'collect' | 'compute' | 'analyze' | 'synthesize' | 'verify';
export type ReasoningEffort = 'off' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export type EffortPolicy = 'balanced' | 'ultra_saver' | 'quality_first';

export type ClarificationSource =
  | 'ask_user_question'
  | 'pending_answer'
  | 'chat_followup'
  | 'plugin_question';

export interface ClarificationEntry {
  readonly id: string;
  readonly source: ClarificationSource;
  readonly question: string;
  readonly selected: readonly string[];
  readonly custom?: string;
  readonly topicKey: string;
  readonly capturedAt: number;
}

export interface MandatoryClause {
  readonly id: string;
  readonly text: string;
  readonly source: 'task' | ClarificationSource;
  readonly coveredByUnits: readonly UnitId[];
}

export interface RequirementLedger {
  readonly originalTask: string;
  readonly entries: readonly ClarificationEntry[];
  readonly fusedBrief: string;
  readonly mandatoryClauses: readonly MandatoryClause[];
  readonly answeredTopics: readonly string[];
  readonly revision: number;
  readonly updatedAt: number;
}

export type FactorAxis =
  | 'core_drivers'
  | 'external_variables'
  | 'risks_counterexamples'
  | 'evidence_gaps'
  | 'delivery_quality';

export type EvidenceMethod = 'web' | 'local' | 'compute' | 'reasoning';
export type FactorStatus = 'pending' | 'covered' | 'gap_disclosed';

export interface FactorItem {
  readonly id: FactorId;
  readonly axis: FactorAxis;
  readonly title: string;
  readonly whyItMatters: string;
  readonly evidenceMethod: EvidenceMethod;
  readonly assignedUnits: readonly UnitId[];
  readonly status: FactorStatus;
  readonly gapReason?: string;
}

export type CheckRule =
  | { readonly kind: 'file_exists'; readonly path: string }
  | { readonly kind: 'json_keys'; readonly path: string; readonly requiredKeys: readonly string[] }
  | { readonly kind: 'chars'; readonly path: string; readonly min: number; readonly max?: number }
  | { readonly kind: 'no_empty_slots'; readonly path: string }
  | { readonly kind: 'deliverable_clean'; readonly path: string }
  | { readonly kind: 'evidence_coverage'; readonly path: string; readonly requiredFactorIds: readonly FactorId[] }
  | { readonly kind: 'must_include'; readonly path: string; readonly patterns: readonly string[] };

export interface SharedFileContract {
  readonly path: string;
  readonly producer: UnitId;
  readonly format: 'json' | 'md' | 'html' | 'text';
  readonly requiredKeys?: readonly string[];
  readonly slots?: readonly string[];
}

export interface BlackboardContract {
  readonly sharedFiles: readonly SharedFileContract[];
  readonly namingRules: readonly string[];
}

export interface BlackboardEntry {
  readonly unitId: UnitId;
  readonly summary: string;
  readonly files: readonly string[];
  readonly facts: readonly string[];
  readonly gaps: readonly string[];
  readonly coveredFactorIds: readonly FactorId[];
  readonly updatedAt: number;
}

export interface UnitSpec {
  readonly id: UnitId;
  readonly title: string;
  readonly role: UnitRole;
  readonly objective: string;
  readonly dependsOn: readonly UnitId[];
  readonly capabilities: readonly Capability[];
  readonly computeToCode: boolean;
  readonly deliverable: boolean;
  readonly factorIds: readonly FactorId[];
  readonly clauseIds: readonly string[];
  readonly outputs: readonly string[];
  readonly checks: readonly CheckRule[];
  readonly effort: ReasoningEffort;
  readonly complexityScore?: number;
  readonly effortReason?: string;
  readonly stageIndex?: number;
}

export type UnitState =
  | 'pending'
  | 'running'
  | 'verifying'
  | 'repairing'
  | 'done'
  | 'blocked'
  | 'skipped';

export interface UnitReport {
  readonly summary: string;
  readonly files: readonly string[];
  readonly facts: readonly string[];
  readonly gaps: readonly string[];
  readonly coveredFactorIds: readonly FactorId[];
  readonly commandsRan?: readonly string[];
  /** 批次2 证据账本：子步骤提交的主张与证据（缺省表示未提供，不影响旧行为）。 */
  readonly claims?: readonly EvidenceClaimInput[];
  readonly evidence?: readonly EvidenceItemInput[];
}

export type EvidenceClaimKind = 'number' | 'fact' | 'reasoning' | 'conclusion';
export type EvidenceStatus = 'verified' | 'unverified' | 'gap' | 'conflict';

/** 子步骤提交的原始主张（可附证据编号；主流程会补齐编号并判定状态）。 */
export interface EvidenceClaimInput {
  readonly claim: string;
  readonly kind?: EvidenceClaimKind;
  readonly evidenceIds?: readonly string[];
  readonly status?: EvidenceStatus;
}

/** 子步骤提交的原始证据条目。 */
export interface EvidenceItemInput {
  readonly id?: string;
  readonly source: string;
  readonly retrievedAt?: string;
  readonly snapshotFingerprint?: string;
  readonly method?: string;
  readonly status?: EvidenceStatus;
}

export interface EvidenceClaim {
  readonly id: string;
  readonly claim: string;
  readonly kind: EvidenceClaimKind;
  readonly evidenceIds: readonly string[];
  readonly status: EvidenceStatus;
  readonly unitId?: string;
}

export interface EvidenceItem {
  readonly id: string;
  readonly source: string;
  readonly retrievedAt?: string;
  readonly snapshotFingerprint?: string;
  readonly method: string;
  readonly status: EvidenceStatus;
  readonly unitId?: string;
}

export interface EvidenceCoverage {
  readonly totalClaims: number;
  readonly backedClaims: number;
  readonly verifiedClaims: number;
  readonly gapClaims: number;
  readonly conflictClaims: number;
  readonly unverifiedClaims: number;
}

export interface EvidenceLedger {
  readonly version: 1;
  readonly updatedAt: number;
  readonly items: readonly EvidenceItem[];
  readonly claims: readonly EvidenceClaim[];
  readonly coverage: EvidenceCoverage;
}

export interface VerifyResult {
  readonly passed: boolean;
  readonly passedCount: number;
  readonly totalCount: number;
  readonly gaps: readonly string[];
  readonly checkedAt: number;
}

export interface TokenUsageSnapshot {
  readonly requests: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly billedTokens: number;
}

export interface ModelRef {
  readonly provider: string;
  readonly model: string;
}

export interface AssignedModelRef extends ModelRef {
  readonly isSidekick: boolean;
}

export interface UnitRuntime {
  readonly spec: UnitSpec;
  readonly state: UnitState;
  readonly childId?: string;
  readonly attempts: number;
  readonly repairRounds: number;
  readonly modelUsed?: AssignedModelRef;
  readonly resolvedEffort?: string;
  readonly effortReason?: string;
  readonly effortCeiling?: string;
  readonly effortWithinCeiling?: boolean;
  readonly effortMode?: FoundationEffortMode;
  readonly escalatedFromEffort?: string;
  readonly startedAt?: number;
  readonly finishedAt?: number;
  readonly report?: UnitReport;
  readonly verifyResult?: VerifyResult;
  readonly failureMessage?: string;
  /** 终审未通过后“继续”时，给交付步骤附加的定向修补指令（只补缺口，不重做上游）。 */
  readonly repairInstruction?: string;
  readonly tokens: TokenUsageSnapshot;
}

export interface BudgetState {
  readonly limitTokens: number;
  /** 美元硬上限（每个复杂任务；缺省表示该计划未启用美元上限，保留旧行为）。 */
  readonly usdLimit?: number;
  readonly pausedByLimit: boolean;
  readonly pausedReason?: string;
}

export interface CriticGap {
  readonly factorId?: FactorId;
  readonly clauseId?: string;
  readonly issue: string;
  readonly patchInstruction: string;
}

/**
 * ⑧ 质量账单：像体检报告一样，把这次终审的质量指标摆到台面上给人看，
 * 而不是只丢一句“通过/不通过”。
 */
export interface QualityBill {
  /** 断言通过率：核对通过的断言数 / 实际核对断言数。 */
  readonly assertionPassRate?: number;
  /** 证据锚定率：给出依据出处的裁定占比（结论必须注明出处页码）。 */
  readonly evidenceAnchorRate?: number;
  /** 评审团分歧数：双采样合议中两位“医生”意见不一致的断言条数。 */
  readonly reviewerDisagreements?: number;
  /** 复算一致率：两位医生独立看片结论的一致比例。 */
  readonly recomputeAgreementRate?: number;
}

export interface CriticReport {
  readonly approved: boolean;
  readonly summary: string;
  readonly deliverableUnitId: UnitId;
  readonly gaps: readonly CriticGap[];
  readonly checkedAt: number;
  /** 断言级语义审计结果三态：已做语义审计 / 仅结构核对 / 未验证。 */
  readonly auditState?: 'semantic_audited' | 'structure_only' | 'unverified';
  readonly assertionCount?: number;
  readonly auditedAssertionIds?: readonly string[];
  /** 终审因预算硬上限无法继续：主流程应暂停等用户决定，而不是重试/判完成。 */
  readonly pausedByBudget?: boolean;
  /**
   * 所有缺口均为“终审返回无法解析”（审计通道故障，而非成品缺口）：
   * 恢复时应保留成品原样、只重新终审，绝不触发成品重写（②只重审不重写分叉的开关）。
   */
  readonly auditUnparsable?: boolean;
  /** ⑦1 增量终审：本次审计覆盖的成品文件指纹（sha256“封条”）；封条没动就不拆箱重验。 */
  readonly auditFingerprints?: Record<string, string>;
  /** ⑦1 增量终审：本次裁定是否直接复用了上次结果（0 次模型调用）。 */
  readonly auditReused?: boolean;
  /** ⑧ 质量账单：本次终审的质量画像，随 critic_checked/completed 透出。 */
  readonly qualityBill?: QualityBill;
  /** ⑧1 参谋建议书：双采样合议的分歧点清单，作为修补建议递给子代理——只递条子不夺帅印。 */
  readonly reviewerAdvice?: readonly string[];
}

export interface PlanEvent {
  readonly timestamp: number;
  /** 只追加哈希链序号（旧事件没有该字段，仍可读）。 */
  readonly seq?: number;
  /** 前一条已上链事件的哈希；首条为 genesis。 */
  readonly prevHash?: string;
  /** 本条事件内容哈希（sha256）。 */
  readonly hash?: string;
  /** 操作者（plugin / user / agent:<id> / system）。 */
  readonly operator?: string;
  /** 原因（为什么暂停、取消、重规划）。 */
  readonly reason?: string;
  /** 变更前状态摘要。 */
  readonly before?: string;
  /** 变更后状态摘要。 */
  readonly after?: string;
  readonly kind:
    | 'created'
    | 'clarified'
    | 'started'
    | 'unit_done'
    | 'unit_repaired'
    | 'unit_split'
    | 'throttled'
    | 'budget_paused'
    | 'resumed'
    | 'critic_checked'
    | 'completed'
    | 'blocked'
    | 'paused'
    | 'cancelled';
  readonly text: string;
}

export type PlanState =
  | 'draft'
  | 'awaiting_clarification'
  | 'ready'
  | 'running'
  | 'paused_budget'
  | 'paused_user'
  | 'blocked'
  | 'done'
  | 'cancelled';

export interface ProposedQuestionOption {
  readonly label: string;
  readonly description?: string;
}

export interface ProposedQuestion {
  readonly id: string;
  readonly header: string;
  readonly topicKey: string;
  readonly question: string;
  readonly multiSelect?: boolean;
  readonly options?: readonly ProposedQuestionOption[];
}

export interface PlanV12 {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly id: PlanId;
  readonly sessionId: SessionId;
  readonly cwd: string;
  readonly title: string;
  readonly state: PlanState;
  readonly decompositionRationale?: string;
  readonly availableCapabilities: readonly Capability[];
  readonly ledger: RequirementLedger;
  readonly compiledLedgerRevision?: number;
  readonly factors: readonly FactorItem[];
  readonly contract: BlackboardContract;
  readonly blackboard: readonly BlackboardEntry[];
  readonly units: readonly UnitRuntime[];
  readonly budget: BudgetState;
  readonly usage: TokenUsageSnapshot;
  readonly criticReport?: CriticReport;
  readonly pendingQuestions: readonly ProposedQuestion[];
  readonly pacerNote?: string;
  readonly events: readonly PlanEvent[];
  readonly foundation?: FoundationState;
  readonly evidenceLedger?: EvidenceLedger;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly archived: boolean;
}

export interface SidekickConfig {
  readonly enabled: boolean;
  readonly lightModel?: ModelRef;
  readonly verifyModel?: ModelRef;
}

export type ClarificationMode = 'once_fused' | 'zero_interrupt' | 'confirm_outline';

export type FoundationIsolationMode = 'off' | 'shadow' | 'isolated';
export type FoundationEffortMode = 'adaptive' | 'fixed' | 'auto_above_ceiling';

/** 批次1“地基”开关：每个能力都可单独关闭回到旧行为。 */
export interface FoundationSettings {
  readonly planIsolation: FoundationIsolationMode;
  readonly provenance: boolean;
  readonly userModelPolicy: boolean;
  readonly clarificationDecisionLog: boolean;
  readonly appendOnlyEvents: boolean;
  readonly shadowUsdLedger: boolean;
  readonly effortMode: FoundationEffortMode;
  /** 用户是否授权“免费模型限流时自动换用备用免费模型”。默认关闭（⑥3 智能经济：免费副手默认不加钱）；用户明确授权后才自动换，切换留痕。 */
  readonly allowFreeBackupSwitch: boolean;
  /** 批次2：是否启用断言级语义终审（关闭时退回旧的头部预览终审方式）。 */
  readonly assertionAudit: boolean;
  /** 批次2：是否记录证据账本并对主张做跨源一致性核对。 */
  readonly evidenceLedger: boolean;
  /** 批次4：用户是否授权智能路由（按角色切换副手模型）。2026-12-15 用户已授权；仍需 sidekick 配置了有效模型才生效。 */
  readonly smartRoutingAuthorized: boolean;
}

/** 从宿主会话读取到的用户模型/推理档位选择记录（未指定时明确写来源，不编造）。 */
export interface UserModelPolicyRecord {
  readonly provider: string;
  readonly model: string;
  /** 用户在会话里明确选择的推理档位（没有就是 undefined，不猜）。 */
  readonly userSelectedEffort?: string;
  /** 主规划/最终审计应使用的档位（用户选的就用用户的；未选按模型默认）。 */
  readonly mainEffort?: string;
  /** 子任务自动分档的上限（用户档位；未选按模型最高档）。 */
  readonly ceilingEffort?: string;
  readonly effortSource: 'user-selected' | 'model-default' | 'model-highest' | 'unknown';
  readonly capturedAt: number;
  readonly capturedFrom: string;
  /** 模型目录里查到的可用档位（查不到就不写）。 */
  readonly supportedEfforts?: readonly string[];
  readonly defaultEffort?: string;
  readonly pluginVersion?: string;
  readonly pluginGitHead?: string;
  readonly pluginWorktreeDirty?: boolean;
  readonly dshVersion?: string;
}

/** 每个子任务“复杂度/所选档位/理由/是否≤上限”的可核对记录。 */
export interface SubtaskEffortRecord {
  readonly unitId: string;
  readonly complexityScore: number;
  readonly idealEffort: string;
  readonly selectedEffort: string;
  readonly ceilingEffort?: string;
  readonly withinCeiling: boolean;
  readonly mode: FoundationEffortMode;
  readonly reason: string;
  readonly repairRound: number;
  readonly recordedAt: number;
}

export interface ClarificationAssumption {
  readonly assumption: string;
  readonly impact: string;
  readonly reversible: boolean;
}

export interface ClarificationDecision {
  readonly id: string;
  readonly at: number;
  readonly decision: 'asked' | 'not_asked' | 'answered' | 'skipped_unavailable';
  readonly topics: readonly string[];
  readonly reason: string;
  readonly fourConditions?: {
    readonly changesApproachCostOrRisk: boolean;
    readonly cannotSelfResolve: boolean;
    readonly onlyUserCanDecide: boolean;
    readonly worthAsking: boolean;
  };
  readonly assumptions: readonly ClarificationAssumption[];
  readonly linkedQuestionIds?: readonly string[];
  readonly operator: string;
}

export interface PriceSnapshot {
  readonly snapshotId: string;
  readonly capturedAt: string;
  readonly source: string;
  readonly currency: 'USD';
  /** 每 100 万 tokens 的美元单价；undefined 表示该项价格未知。 */
  readonly perMillion: {
    readonly inputCacheMiss?: number;
    readonly inputCacheHit?: number;
    readonly output?: number;
    readonly cacheWrite?: number;
  };
  readonly priceBasis: 'idle' | 'peak-conservative' | 'unknown';
}

export interface ShadowUsdBreakdown {
  readonly inputMissUsd: number | null;
  readonly cacheReadUsd: number | null;
  readonly cacheWriteUsd: number | null;
  readonly outputUsd: number | null;
  readonly totalUsd: number | null;
  readonly priceKnown: boolean;
}

export interface ShadowUsdEntry {
  readonly at: number;
  readonly trigger: string;
  readonly model?: string;
  readonly delta: TokenUsageSnapshot;
  readonly cumulativeUsage: TokenUsageSnapshot;
  readonly priceSnapshotId: string;
  readonly usd: ShadowUsdBreakdown;
  readonly note: string;
}

export interface ShadowUsdLedger {
  readonly currency: 'USD';
  readonly priceSnapshots: readonly PriceSnapshot[];
  readonly entries: readonly ShadowUsdEntry[];
  readonly cumulative: ShadowUsdBreakdown;
  readonly reconciliation: {
    readonly oldLedgerUnit: 'tokens';
    readonly oldBilledTokens: number;
    readonly oldBilledFormula: 'inputTokens + outputTokens';
    readonly cacheReadTokensNotInOldBilled: number;
    readonly cacheReadTokensBillable: 'yes (price known) / unknown (price unknown)';
    readonly internalReasoning: 'included in reported outputTokens if provider reports it; not independently verified';
    readonly mainSession: 'excluded from plan ledger; tracked separately by DSH';
    readonly planVsMain: 'plan ledger only covers plugin-originated calls';
    readonly explanations: readonly string[];
  };
  readonly updatedAt: number;
}

export interface ArtifactProvenance {
  readonly planId: string;
  readonly relPath: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly versionPath: string;
  readonly writtenAt: number;
  readonly writer: string;
  readonly source: string;
}

/** 批次3：模型目录/能力指纹快照（由宿主 ctx.llm 提供；查不到就标 available=false，不编造）。 */
export interface ModelCatalogSnapshot {
  readonly capturedAt: number;
  readonly available: boolean;
  readonly source: string;
  readonly provider?: string;
  readonly modelCount?: number;
  readonly models?: readonly { readonly provider?: string; readonly id: string; readonly name?: string }[];
  readonly primaryCapabilities?: {
    readonly supported: boolean;
    readonly efforts: readonly string[];
    readonly defaultEffort?: string;
  };
  readonly note?: string;
}

/** 批次3：稳定前缀/引用式上下文的压缩记录（含缓存影响说明）。 */
export interface ContextPackingRecord {
  readonly at: number;
  readonly mode: 'inline' | 'reference';
  readonly requirementsFingerprint: string;
  readonly referencePath?: string;
  readonly originalChars: number;
  readonly packedChars: number;
  readonly savedChars: number;
  readonly cacheImpact: string;
}

/** 交付发布记录：把成品从计划工作目录发布到用户最终位置时，每次复制/冲突都留痕。 */
export interface DeliveryPublishRecord {
  readonly at: number;
  readonly relPath: string;
  readonly sourcePath: string;
  readonly targetPath: string;
  readonly ok: boolean;
  readonly conflict: boolean;
  readonly inPlace?: boolean;
  readonly sourceSha256?: string;
  readonly existingSha256?: string;
  readonly provenancePath?: string;
  readonly message: string;
}

/** 运行中真实发生过的模型切换记录：无授权时不应出现，出现则必须带授权来源。 */
export interface ModelSwitchRecord {
  readonly at: number;
  readonly fromProvider: string;
  readonly fromModel: string;
  readonly toProvider: string;
  readonly toModel: string;
  readonly authorized: boolean;
  readonly authorizationSource: string;
  readonly reason: string;
}

export interface FoundationState {
  readonly switches: FoundationSettings;
  readonly effortMode: FoundationEffortMode;
  readonly userModelPolicy?: UserModelPolicyRecord;
  readonly workspaceDir?: string;
  readonly subtaskEfforts: readonly SubtaskEffortRecord[];
  readonly clarificationLog: readonly ClarificationDecision[];
  readonly modelSwitchLog?: readonly ModelSwitchRecord[];
  readonly deliveryPublishLog?: readonly DeliveryPublishRecord[];
  readonly catalogSnapshot?: ModelCatalogSnapshot;
  readonly contextPacking?: ContextPackingRecord;
  readonly shadowLedger?: ShadowUsdLedger;
  readonly artifacts: readonly ArtifactProvenance[];
  readonly eventsIntegrity?: {
    readonly chained: boolean;
    readonly firstEventAt?: number;
    readonly lastHash?: string;
  };
}

export interface WorkplanSettingsV12 {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly defaultBudgetTokens: number;
  readonly maxConcurrency: number;
  readonly clarificationMode: ClarificationMode;
  readonly effortPolicy?: EffortPolicy;
  readonly sidekick: SidekickConfig;
  /** 每个复杂任务的美元硬上限（默认 US$2.00，用户 2026-12-15 认可的建议默认）。 */
  readonly usdLimitPerTask?: number;
  readonly foundation?: FoundationSettings;
}

export interface WorkplanConfigV12 {
  readonly storeDir?: string;
  readonly defaultBudgetTokens?: number;
  readonly maxConcurrency?: number;
  readonly minComplexityScore?: number;
}
