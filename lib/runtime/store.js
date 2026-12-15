import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { DEFAULT_BUDGET_TOKENS, DEFAULT_MAX_CONCURRENCY, SCHEMA_VERSION, } from '../core/types.js';
import { assessUnitComplexity } from '../economy/effort.js';
import { DEFAULT_FOUNDATION_SETTINGS, normalizeFoundationSettings } from './foundation.js';
export function defaultV12StoreDir() {
    return join(homedir(), '.dsh', 'workplan', 'v12');
}
export function defaultSettings() {
    return {
        schemaVersion: SCHEMA_VERSION,
        defaultBudgetTokens: DEFAULT_BUDGET_TOKENS,
        maxConcurrency: DEFAULT_MAX_CONCURRENCY,
        clarificationMode: 'once_fused',
        effortPolicy: 'balanced',
        sidekick: { enabled: false },
        usdLimitPerTask: 2,
        foundation: DEFAULT_FOUNDATION_SETTINGS,
    };
}
/**
 * 读取旧版 v12 计划文件时做无损向后兼容补齐（计算拓扑 stageIndex + 补全复杂度与选档理由），
 * 确保老记录（如 wp12-mz6os2.json）零损坏且能在新看板完整显示所有阶段与推理档位。
 */
export function normalizeLoadedPlan(plan) {
    const stageMap = new Map();
    const visiting = new Set();
    const byId = new Map(plan.units.map((u) => [u.spec.id, u]));
    const computeStage = (id) => {
        const cached = stageMap.get(id);
        if (cached !== undefined)
            return cached;
        if (visiting.has(id))
            return 1;
        visiting.add(id);
        const unit = byId.get(id);
        let maxDep = 0;
        if (unit) {
            for (const dep of unit.spec.dependsOn) {
                if (byId.has(dep) && dep !== id) {
                    maxDep = Math.max(maxDep, computeStage(dep));
                }
            }
        }
        visiting.delete(id);
        const stage = maxDep + 1;
        stageMap.set(id, stage);
        return stage;
    };
    let changed = false;
    const normalizedUnits = plan.units.map((u) => {
        const stageIndex = u.spec.stageIndex ?? computeStage(u.spec.id);
        const needMeta = u.spec.complexityScore === undefined || !u.spec.effortReason;
        const assessed = needMeta ? assessUnitComplexity(u.spec) : undefined;
        const complexityScore = u.spec.complexityScore ?? assessed.score;
        const effortReason = u.spec.effortReason ?? assessed.reason;
        const runtimeReason = u.effortReason ?? effortReason;
        if (u.spec.stageIndex !== stageIndex ||
            u.spec.complexityScore !== complexityScore ||
            u.spec.effortReason !== effortReason ||
            u.effortReason !== runtimeReason) {
            changed = true;
            return {
                ...u,
                effortReason: runtimeReason,
                spec: {
                    ...u.spec,
                    stageIndex,
                    complexityScore,
                    effortReason,
                },
            };
        }
        return u;
    });
    return changed ? { ...plan, units: normalizedUnits } : plan;
}
/**
 * v12 原子落盘存储：
 * - 固定读写 `~/.dsh/workplan/v12/`（彻底隔离，绝不改动 `v11/` 历史文件）
 * - 先写临时文件再 `renameSync` 替换，防止中途断电/异常导致 JSON 损坏。
 */
export class WorkplanStoreV12 {
    rootDir;
    plansDir;
    settingsPath;
    constructor(storeDir) {
        this.rootDir = storeDir ? resolve(storeDir) : defaultV12StoreDir();
        this.plansDir = join(this.rootDir, 'plans');
        this.settingsPath = join(this.rootDir, 'settings.json');
        mkdirSync(this.plansDir, { recursive: true });
    }
    planPath(planId) {
        const safeId = planId.replace(/[^a-zA-Z0-9._-]/g, '_');
        return join(this.plansDir, `${safeId}.json`);
    }
    writeAtomic(targetPath, payload) {
        mkdirSync(this.rootDir, { recursive: true });
        mkdirSync(this.plansDir, { recursive: true });
        const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
        writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
        renameSync(tmpPath, targetPath);
    }
    savePlan(plan) {
        this.writeAtomic(this.planPath(plan.id), plan);
    }
    loadPlan(planId) {
        const filePath = this.planPath(planId);
        if (!existsSync(filePath))
            return null;
        try {
            const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
            if (!parsed || parsed.schemaVersion !== SCHEMA_VERSION)
                return null;
            return normalizeLoadedPlan(parsed);
        }
        catch {
            return null;
        }
    }
    deletePlan(planId) {
        const filePath = this.planPath(planId);
        if (existsSync(filePath))
            rmSync(filePath, { force: true });
    }
    listPlans(includeArchived = false) {
        if (!existsSync(this.plansDir))
            return [];
        const out = [];
        for (const file of readdirSync(this.plansDir)) {
            if (!file.endsWith('.json'))
                continue;
            try {
                const parsed = JSON.parse(readFileSync(join(this.plansDir, file), 'utf8'));
                if (!parsed || parsed.schemaVersion !== SCHEMA_VERSION)
                    continue;
                if (!includeArchived && parsed.archived)
                    continue;
                out.push(normalizeLoadedPlan(parsed));
            }
            catch {
                // 忽略损坏单文件，不拖垮列表
            }
        }
        return out.sort((a, b) => b.updatedAt - a.updatedAt);
    }
    loadSettings() {
        if (!existsSync(this.settingsPath))
            return defaultSettings();
        try {
            const raw = JSON.parse(readFileSync(this.settingsPath, 'utf8'));
            const base = defaultSettings();
            const budget = typeof raw.defaultBudgetTokens === 'number' &&
                Number.isFinite(raw.defaultBudgetTokens) &&
                raw.defaultBudgetTokens >= 10_000
                ? Math.floor(raw.defaultBudgetTokens)
                : base.defaultBudgetTokens;
            const conc = typeof raw.maxConcurrency === 'number' && Number.isFinite(raw.maxConcurrency)
                ? Math.max(1, Math.min(6, Math.floor(raw.maxConcurrency)))
                : base.maxConcurrency;
            const mode = raw.clarificationMode === 'once_fused' ||
                raw.clarificationMode === 'zero_interrupt' ||
                raw.clarificationMode === 'confirm_outline'
                ? raw.clarificationMode
                : base.clarificationMode;
            const effortPolicy = raw.effortPolicy === 'balanced' ||
                raw.effortPolicy === 'ultra_saver' ||
                raw.effortPolicy === 'quality_first'
                ? raw.effortPolicy
                : base.effortPolicy;
            const sidekick = raw.sidekick && typeof raw.sidekick === 'object'
                ? {
                    enabled: Boolean(raw.sidekick.enabled),
                    ...(raw.sidekick.lightModel ? { lightModel: raw.sidekick.lightModel } : {}),
                    ...(raw.sidekick.verifyModel ? { verifyModel: raw.sidekick.verifyModel } : {}),
                }
                : base.sidekick;
            const usdLimitPerTask = typeof raw.usdLimitPerTask === 'number' &&
                Number.isFinite(raw.usdLimitPerTask) &&
                raw.usdLimitPerTask >= 0.01
                ? Math.round(raw.usdLimitPerTask * 100) / 100
                : base.usdLimitPerTask;
            return {
                schemaVersion: SCHEMA_VERSION,
                defaultBudgetTokens: budget,
                maxConcurrency: conc,
                clarificationMode: mode,
                ...(effortPolicy ? { effortPolicy } : {}),
                sidekick,
                ...(usdLimitPerTask !== undefined ? { usdLimitPerTask } : {}),
                foundation: normalizeFoundationSettings(raw.foundation),
            };
        }
        catch {
            return defaultSettings();
        }
    }
    saveSettings(settings) {
        this.writeAtomic(this.settingsPath, { ...settings, schemaVersion: SCHEMA_VERSION });
    }
    readWorkspaceArtifact(plan, relPath, maxBytes = 256_000) {
        const base = resolve(plan.cwd);
        const full = isAbsolute(relPath) ? resolve(relPath) : resolve(base, relPath);
        if (full !== base && !full.startsWith(`${base}/`) && !full.startsWith(`${base}\\`)) {
            return { ok: false, error: '文件路径超出当前任务工作目录范围，已拒绝读取' };
        }
        if (!existsSync(full) || !statSync(full).isFile()) {
            return { ok: false, error: `找不到产物文件：${relPath}` };
        }
        const raw = readFileSync(full, 'utf8');
        const content = Buffer.byteLength(raw, 'utf8') > maxBytes
            ? `${raw.slice(0, Math.floor(maxBytes / 2))}\n\n…（文件较长，已截断预览）`
            : raw;
        return { ok: true, path: relPath, content };
    }
}
