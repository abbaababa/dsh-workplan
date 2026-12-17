import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  ArtifactProvenance,
  ClarificationDecision,
  DeliveryPublishRecord,
  FoundationEffortMode,
  FoundationSettings,
  FoundationState,
  ModelSwitchRecord,
  PlanV12,
  SubtaskEffortRecord,
  UserModelPolicyRecord,
} from '../core/types.js';
import { EFFORT_LADDER, type ModelReasoningCapabilities } from '../economy/effort.js';
import { queryModelReasoningCapabilities } from './llm-adapter.js';
import type { DshAgentLike, LlmServiceLike } from './host-types.js';

/**
 * 批次1 默认开关（按用户 2026-12-15 明确决定更新）：
 * - planIsolation 默认 isolated：每个计划只在带计划编号的专用目录工作，完成后由交付发布安全复制到用户目录；
 * - allowFreeBackupSwitch 默认 false（⑥3 智能经济）：免费副手从“默认挂上”降为可选——默认不再加一分钱；
 *   用户在设置里明确授权后才自动切备用免费模型，切换仍写入 modelSwitchLog。
 */
export const DEFAULT_FOUNDATION_SETTINGS: FoundationSettings = {
  planIsolation: 'isolated',
  provenance: true,
  userModelPolicy: true,
  clarificationDecisionLog: true,
  appendOnlyEvents: true,
  shadowUsdLedger: false,
  effortMode: 'adaptive',
  allowFreeBackupSwitch: false,
  assertionAudit: true,
  evidenceLedger: true,
  smartRoutingAuthorized: true,
};

export function normalizeFoundationSettings(raw: unknown): FoundationSettings {
  const rec = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const isolation =
    rec.planIsolation === 'off' || rec.planIsolation === 'shadow' || rec.planIsolation === 'isolated'
      ? rec.planIsolation
      : DEFAULT_FOUNDATION_SETTINGS.planIsolation;
  const effortMode: FoundationEffortMode =
    rec.effortMode === 'fixed' || rec.effortMode === 'auto_above_ceiling' || rec.effortMode === 'adaptive'
      ? rec.effortMode
      : DEFAULT_FOUNDATION_SETTINGS.effortMode;
  const bool = (key: keyof FoundationSettings): boolean => {
    const value = rec[key];
    return typeof value === 'boolean' ? value : Boolean(DEFAULT_FOUNDATION_SETTINGS[key]);
  };
  return {
    planIsolation: isolation,
    provenance: bool('provenance'),
    userModelPolicy: bool('userModelPolicy'),
    clarificationDecisionLog: bool('clarificationDecisionLog'),
    appendOnlyEvents: bool('appendOnlyEvents'),
    shadowUsdLedger: bool('shadowUsdLedger'),
    allowFreeBackupSwitch: bool('allowFreeBackupSwitch'),
    assertionAudit: bool('assertionAudit'),
    evidenceLedger: bool('evidenceLedger'),
    smartRoutingAuthorized: bool('smartRoutingAuthorized'),
    effortMode,
  };
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** 读取插件构建身份（真实存在多少记多少，缺 git 头/DSH 版本就留空，不编造）。 */
export function foundationBuildInfo(): {
  readonly pluginVersion?: string;
  readonly pluginGitHead?: string;
  readonly pluginWorktreeDirty?: boolean;
  readonly dshVersion?: string;
} {
  try {
    const pkgPath = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: unknown };
    return {
      ...(typeof pkg.version === 'string' ? { pluginVersion: pkg.version } : {}),
      ...(process.env.DSH_WORKPLAN_GIT_HEAD
        ? { pluginGitHead: process.env.DSH_WORKPLAN_GIT_HEAD }
        : {}),
      ...(process.env.DSH_WORKPLAN_DIRTY === 'true' || process.env.DSH_WORKPLAN_DIRTY === 'false'
        ? { pluginWorktreeDirty: process.env.DSH_WORKPLAN_DIRTY === 'true' }
        : {}),
      ...(process.env.DSH_VERSION ? { dshVersion: process.env.DSH_VERSION } : {}),
    };
  } catch {
    return {};
  }
}

/** 读取会话里用户当前选的模型与推理档位（agent.model.current() 优先，其次 session header）。 */
export function readAgentModelSelection(agent: DshAgentLike | undefined): {
  readonly provider: string;
  readonly model: string;
  readonly reasoningEffort?: string;
  readonly source: string;
} | null {
  try {
    const live = agent?.model?.current?.();
    if (live?.provider && live?.model) {
      return {
        provider: live.provider,
        model: live.model,
        ...(typeof live.reasoningEffort === 'string' && live.reasoningEffort
          ? { reasoningEffort: live.reasoningEffort }
          : {}),
        source: 'agent.model.current()',
      };
    }
  } catch {
    // 继续尝试 session header
  }
  const hdr = agent?.session?.header?.model;
  if (hdr?.provider && hdr?.model) {
    return {
      provider: hdr.provider,
      model: hdr.model,
      ...(typeof hdr.reasoningEffort === 'string' && hdr.reasoningEffort
        ? { reasoningEffort: hdr.reasoningEffort }
        : {}),
      source: 'session.header.model',
    };
  }
  return null;
}

function highestEffort(efforts: readonly string[] | undefined): string | undefined {
  if (!efforts || efforts.length === 0) return undefined;
  let best: string | undefined;
  let bestRank = -1;
  for (const id of efforts) {
    const idx = EFFORT_LADDER.indexOf(id.toLowerCase() as (typeof EFFORT_LADDER)[number]);
    const rank = idx >= 0 ? idx : 1;
    if (rank > bestRank) {
      best = id;
      bestRank = rank;
    }
  }
  return best;
}

/**
 * 读取并记录用户模型/档位上限：
 * - 用户明确选了档位 -> 主规划/最终审计用该档，子任务上限也是该档；
 * - 用户没选/Auto -> 主规划用模型默认档，上限为模型支持的最高档；
 * - 模型信息查不到 -> 明确写 unknown，不猜。
 */
export async function resolveUserModelPolicy(
  agent: DshAgentLike | undefined,
  llm: LlmServiceLike | undefined,
  signalOrOptions?:
    | AbortSignal
    | {
        readonly signal?: AbortSignal;
        /** Provider's own default effort, used when DSH reports supported levels but no default. */
        readonly providerDefaultEffort?: string;
      },
): Promise<UserModelPolicyRecord | undefined> {
  const selection = readAgentModelSelection(agent);
  if (!selection) return undefined;
  const options = signalOrOptions instanceof AbortSignal ? { signal: signalOrOptions } : (signalOrOptions ?? {});
  const signal = options.signal;
  let caps: ModelReasoningCapabilities | undefined;
  try {
    caps = await queryModelReasoningCapabilities(llm, selection.provider, selection.model, signal);
  } catch {
    caps = undefined;
  }
  const supported = caps?.supported && caps.efforts.length > 0 ? [...caps.efforts] : undefined;
  const selected = selection.reasoningEffort?.trim().toLowerCase();
  const highest = highestEffort(supported);
  const providerDefault = options.providerDefaultEffort?.trim().toLowerCase();
  const providerDefaultSupported =
    providerDefault !== undefined &&
    supported?.some((effort) => effort.toLowerCase() === providerDefault)
      ? providerDefault
      : undefined;
  const modelDefault = caps?.defaultEffort ?? providerDefaultSupported;
  const mainEffort = selected || modelDefault;
  const ceilingEffort = selected || highest;
  const effortSource: UserModelPolicyRecord['effortSource'] = selected
    ? 'user-selected'
    : modelDefault
      ? 'model-default'
      : highest
        ? 'model-highest'
        : 'unknown';
  return {
    provider: selection.provider,
    model: selection.model,
    ...(selected ? { userSelectedEffort: selected } : {}),
    ...(mainEffort ? { mainEffort } : {}),
    ...(ceilingEffort ? { ceilingEffort } : {}),
    effortSource,
    capturedAt: Date.now(),
    capturedFrom: selection.source,
    ...(supported ? { supportedEfforts: supported } : {}),
    ...(caps?.acceptedEfforts !== undefined ? { acceptedEfforts: [...caps.acceptedEfforts] } : {}),
    ...(caps?.effectiveEfforts !== undefined ? { effectiveEfforts: [...caps.effectiveEfforts] } : {}),
    ...(caps?.canDisable !== undefined ? { canDisable: caps.canDisable } : {}),
    ...(caps?.profileSource !== undefined ? { effortProfileSource: caps.profileSource } : {}),
    ...(caps?.profileCapturedAt !== undefined ? { effortProfileCapturedAt: caps.profileCapturedAt } : {}),
    ...(modelDefault ? { defaultEffort: modelDefault } : {}),
    ...foundationBuildInfo(),
  };
}

export function planWorkspaceDir(storeRootDir: string, planId: string): string {
  const safeId = planId.replace(/[^a-zA-Z0-9._-]/g, '_');
  return join(resolve(storeRootDir), 'workspaces', safeId);
}

export function preparePlanWorkspace(storeRootDir: string, planId: string): string {
  const dir = planWorkspaceDir(storeRootDir, planId);
  mkdirSync(join(dir, 'artifacts'), { recursive: true });
  mkdirSync(join(dir, 'versions'), { recursive: true });
  return dir;
}

export function createFoundationState(params: {
  readonly settings: FoundationSettings;
  readonly storeRootDir: string;
  readonly planId: string;
  readonly userModelPolicy?: UserModelPolicyRecord;
  readonly prepareWorkspace?: boolean;
}): FoundationState {
  const separate = params.settings.planIsolation !== 'off';
  const workspaceDir = separate
    ? (params.prepareWorkspace === false
        ? planWorkspaceDir(params.storeRootDir, params.planId)
        : preparePlanWorkspace(params.storeRootDir, params.planId))
    : undefined;
  return {
    switches: params.settings,
    effortMode: params.settings.effortMode,
    ...(params.userModelPolicy ? { userModelPolicy: params.userModelPolicy } : {}),
    ...(workspaceDir ? { workspaceDir } : {}),
    subtaskEfforts: [],
    clarificationLog: [],
    artifacts: [],
  };
}

/** 记录“复杂度/所选档位/理由/是否≤上限”；同一 unit 同一返修轮次只保留最新一条。 */
export function recordSubtaskEffort(
  foundation: FoundationState | undefined,
  record: SubtaskEffortRecord,
): FoundationState | undefined {
  if (!foundation) return foundation;
  const rest = foundation.subtaskEfforts.filter(
    (r) => !(r.unitId === record.unitId && r.repairRound === record.repairRound),
  );
  return { ...foundation, subtaskEfforts: [...rest, record] };
}

export function recordClarificationDecision(
  foundation: FoundationState | undefined,
  decision: ClarificationDecision,
): FoundationState | undefined {
  if (!foundation) return foundation;
  return { ...foundation, clarificationLog: [...foundation.clarificationLog, decision] };
}

/** 记录运行中真实发生的模型切换（含授权来源）；未授权时不应出现。 */
export function recordModelSwitch(
  foundation: FoundationState | undefined,
  record: ModelSwitchRecord,
): FoundationState | undefined {
  if (!foundation) return foundation;
  return {
    ...foundation,
    modelSwitchLog: [...(foundation.modelSwitchLog ?? []), record],
  };
}

export function withFoundation(plan: PlanV12, foundation: FoundationState | undefined): PlanV12 {
  return foundation ? { ...plan, foundation } : plan;
}

function safeRel(relPath: string): string {
  const clean = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (clean.length === 0 || clean.includes('..')) {
    throw new Error(`非法产物相对路径：${relPath}`);
  }
  return clean;
}

function writeAtomic(targetPath: string, content: string): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  writeFileSync(tmp, content, 'utf8');
  renameSync(tmp, targetPath);
}

/**
 * 只追加版本：每次写入生成带内容指纹的新版本，旧版本不删；“最新”只是 artifacts/ 下的指针副本。
 * 返回来源头（写入者、时间、来源、指纹）。
 */
export function recordArtifactVersion(params: {
  readonly workspaceDir: string;
  readonly planId: string;
  readonly relPath: string;
  readonly content: string;
  readonly writer: string;
  readonly source: string;
}): ArtifactProvenance {
  const rel = safeRel(params.relPath);
  const hash = sha256(params.content);
  const bytes = Buffer.byteLength(params.content, 'utf8');
  const versionDir = join(params.workspaceDir, 'versions', hash.slice(0, 16));
  mkdirSync(versionDir, { recursive: true });
  const versionPath = join(versionDir, rel);
  if (!existsSync(versionPath)) {
    writeAtomic(versionPath, params.content);
  }
  const latestPath = join(params.workspaceDir, 'artifacts', rel);
  writeAtomic(latestPath, params.content);
  const meta = {
    planId: params.planId,
    relPath: rel,
    sha256: hash,
    bytes,
    writtenAt: Date.now(),
    writer: params.writer,
    source: params.source,
    versionPath,
  };
  writeAtomic(join(versionDir, `${rel}.provenance.json`), JSON.stringify(meta, null, 2));
  writeAtomic(join(params.workspaceDir, 'artifacts', `${rel}.provenance.json`), JSON.stringify(meta, null, 2));
  return meta;
}

/** 影子镜像：把某个步骤声明的产物按计划号存入专用目录并加来源头；不改旧工作区文件。 */
export function mirrorPlanArtifacts(
  plan: PlanV12,
  files: readonly string[],
  writer: string,
  source: string,
): PlanV12 {
  const foundation = plan.foundation;
  if (!foundation || !foundation.workspaceDir || !foundation.switches.provenance) return plan;
  const workspaceDir = foundation.workspaceDir;
  const updated: ArtifactProvenance[] = [...foundation.artifacts];
  for (const relPath of files) {
    const abs = isAbsolute(relPath) ? relPath : join(plan.cwd, relPath);
    if (!existsSync(abs)) continue;
    let content: string;
    try {
      content = readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    const provenance = recordArtifactVersion({
      workspaceDir,
      planId: plan.id,
      relPath:
        isAbsolute(relPath) && !relPath.startsWith(resolve(plan.cwd))
          ? relative(resolve(plan.cwd), abs).replace(/^\.\.\//, 'external/')
          : relPath,
      content,
      writer,
      source,
    });
    const idx = updated.findIndex((a) => a.relPath === provenance.relPath);
    if (idx >= 0) updated[idx] = provenance;
    else updated.push(provenance);
  }
  return { ...plan, foundation: { ...foundation, artifacts: updated } };
}

/**
 * 交付发布：目标位置已存在时先报冲突，绝不静默覆盖。
 * 成功/冲突都返回内容指纹与已有文件指纹，便于留痕。
 */
export function publishArtifactNoOverwrite(params: {
  readonly sourcePath: string;
  readonly targetPath: string;
  readonly planId: string;
  readonly writer: string;
  readonly source: string;
}): {
  readonly ok: boolean;
  readonly conflict: boolean;
  readonly sourceSha256?: string;
  readonly existingSha256?: string;
  readonly provenancePath: string;
  readonly message: string;
} {
  const provenancePath = `${params.targetPath}.provenance.json`;
  if (!existsSync(params.sourcePath)) {
    return { ok: false, conflict: false, provenancePath, message: '找不到待发布文件' };
  }
  const content = readFileSync(params.sourcePath);
  const sourceSha256 = createHash('sha256').update(content).digest('hex');
  if (existsSync(params.targetPath)) {
    const existingSha256 = createHash('sha256')
      .update(readFileSync(params.targetPath))
      .digest('hex');
    if (existingSha256 !== sourceSha256) {
      return {
        ok: false,
        conflict: true,
        sourceSha256,
        existingSha256,
        provenancePath,
        message: '目标位置已有不同内容的文件，已拒绝静默覆盖，请先确认是否替换',
      };
    }
  } else {
    mkdirSync(dirname(params.targetPath), { recursive: true });
    copyFileSync(params.sourcePath, params.targetPath);
  }
  const meta = {
    planId: params.planId,
    targetPath: params.targetPath,
    sourcePath: params.sourcePath,
    sha256: sourceSha256,
    writtenAt: Date.now(),
    writer: params.writer,
    source: params.source,
  };
  writeAtomic(provenancePath, JSON.stringify(meta, null, 2));
  return {
    ok: true,
    conflict: false,
    sourceSha256,
    provenancePath,
    message: '已发布并写入来源头',
  };
}

/**
 * 交付发布入口：把计划工作目录里的成品发布到用户最终工作目录。
 * - 影子模式（plan.cwd 与最终目录相同）→ 原地产物只记录，不重复复制；
 * - 隔离模式（plan.cwd 在计划专用目录）→ 用防覆盖复制，已有不同内容文件时只报冲突、绝不覆盖；
 * - 每次复制/冲突都写入 foundation.deliveryPublishLog，供看板与报告追溯。
 */
export function publishPlanDeliverables(
  plan: PlanV12,
  targetCwd: string,
): { readonly plan: PlanV12; readonly results: readonly DeliveryPublishRecord[] } {
  const foundation = plan.foundation;
  if (!foundation) return { plan, results: [] };
  const deliverableOutputs = plan.units
    .filter((u) => u.spec.deliverable)
    .flatMap((u) => u.spec.outputs);
  const uniqueOutputs = [...new Set(deliverableOutputs)];
  const results: DeliveryPublishRecord[] = [];
  for (const relPath of uniqueOutputs) {
    const sourcePath = isAbsolute(relPath) ? resolve(relPath) : resolve(plan.cwd, relPath);
    const targetPath = isAbsolute(relPath) ? resolve(relPath) : resolve(targetCwd, relPath);
    if (resolve(sourcePath) === resolve(targetPath)) {
      const exists = existsSync(targetPath);
      let sha256Value: string | undefined;
      if (exists) {
        try {
          sha256Value = createHash('sha256').update(readFileSync(targetPath)).digest('hex');
        } catch {
          sha256Value = undefined;
        }
      }
      results.push({
        at: Date.now(),
        relPath,
        sourcePath,
        targetPath,
        ok: exists,
        conflict: false,
        inPlace: true,
        ...(sha256Value !== undefined ? { sourceSha256: sha256Value } : {}),
        message: exists ? '产物已在最终位置（原地写入，无需复制）' : '最终位置未找到该成品',
      });
      continue;
    }
    const pub = publishArtifactNoOverwrite({
      sourcePath,
      targetPath,
      planId: plan.id,
      writer: 'plugin:delivery-publish',
      source: 'plan-deliverable',
    });
    results.push({
      at: Date.now(),
      relPath,
      sourcePath,
      targetPath,
      ok: pub.ok,
      conflict: pub.conflict,
      ...(pub.sourceSha256 !== undefined ? { sourceSha256: pub.sourceSha256 } : {}),
      ...(pub.existingSha256 !== undefined ? { existingSha256: pub.existingSha256 } : {}),
      provenancePath: pub.provenancePath,
      message: pub.message,
    });
  }
  const nextFoundation: FoundationState = {
    ...foundation,
    deliveryPublishLog: [...(foundation.deliveryPublishLog ?? []), ...results],
  };
  return { plan: { ...plan, foundation: nextFoundation }, results };
}

export function describeFoundationSettings(settings: FoundationSettings): string {
  return [
    `计划隔离=${settings.planIsolation}`,
    `来源头/版本=${settings.provenance ? '开' : '关'}`,
    `用户模型/档位上限=${settings.userModelPolicy ? '开' : '关'}`,
    `理解征询判定记录=${settings.clarificationDecisionLog ? '开' : '关'}`,
    `只追加事件/哈希链=${settings.appendOnlyEvents ? '开' : '关'}`,
    `美元影子账=${settings.shadowUsdLedger ? '开' : '关'}`,
    `子任务档位策略=${settings.effortMode}`,
    `免费备用自动换模型=${settings.allowFreeBackupSwitch ? '开（已授权）' : '关（需用户授权）'}`,
    `断言级语义终审=${settings.assertionAudit ? '开' : '关（退回旧预览）'}`,
    `证据账本=${settings.evidenceLedger ? '开' : '关'}`,
    `智能路由授权=${settings.smartRoutingAuthorized ? '已授权（需配置副手模型才生效）' : '未授权（始终用主模型）'}`,
  ].join('；');
}
