import type { PlanV12 } from '../core/types.js';
import { DEFAULT_FOUNDATION_SETTINGS, normalizeFoundationSettings } from './foundation.js';

/**
 * 批次4 旧计划迁移器（读旧写新、双读过渡、不删旧数据）：
 * - 旧计划若没有 foundation：补登记兼容层，并把新能力开关显式关闭以保持旧行为；
 *   绝不为旧计划编造用户模型选择、专用工作目录、证据账本或已完成终审记录；
 * - 旧计划已有 foundation：只用 normalizeFoundationSettings 补齐缺失开关默认值；
 * - 旧事件/旧字段原样保留；迁移不删除任何数据；可重复执行（幂等）。
 * - 真正的备份/写入/回滚由调用方（迁移脚本/工具）完成，避免迁移函数偷偷动磁盘。
 */
export interface PlanMigrationOutcome {
  readonly plan: PlanV12;
  readonly applied: readonly string[];
  readonly notes: readonly string[];
}

const REQUIRED_ARRAYS = ['units', 'factors', 'events', 'blackboard'] as const;

export function migratePlanRecord(input: unknown, now = Date.now()): PlanMigrationOutcome {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('迁移失败：计划记录不是对象');
  }
  let plan = { ...(input as Record<string, unknown>) } as unknown as PlanV12;
  const applied: string[] = [];
  const notes: string[] = [];

  if (plan.schemaVersion !== 12) {
    plan = { ...plan, schemaVersion: 12 as PlanV12['schemaVersion'] };
    applied.push('schemaVersion->12');
  }
  for (const key of REQUIRED_ARRAYS) {
    const rec = plan as unknown as Record<string, unknown>;
    if (!Array.isArray(rec[key])) {
      rec[key] = [];
      applied.push(`ensure-${key}-array`);
    }
  }

  if (!plan.foundation) {
    // 旧计划没有 foundation：登记兼容层并显式关闭新能力，保持旧行为。
    const legacySwitches = {
      ...DEFAULT_FOUNDATION_SETTINGS,
      planIsolation: 'off' as const,
      provenance: false,
      userModelPolicy: false,
      clarificationDecisionLog: false,
      appendOnlyEvents: false,
      shadowUsdLedger: false,
      allowFreeBackupSwitch: false,
      assertionAudit: false,
      evidenceLedger: false,
    };
    plan = {
      ...plan,
      foundation: {
        switches: legacySwitches,
        effortMode: 'adaptive',
        subtaskEfforts: [],
        clarificationLog: [],
        artifacts: [],
      },
    };
    applied.push('foundation.legacy-compat(switches off)');
    notes.push(
      '旧计划没有 foundation：补登记兼容层并显式关闭新能力，保持旧行为；未编造用户模型、工作目录、证据账本或终审记录。',
    );
  } else {
    const normalized = normalizeFoundationSettings(plan.foundation.switches);
    plan = {
      ...plan,
      foundation: {
        ...plan.foundation,
        switches: normalized,
        effortMode: normalized.effortMode,
      },
    };
    applied.push('foundation.switches normalized');
  }

  plan = { ...plan, updatedAt: now };
  return { plan, applied, notes };
}

/** 迁移前后数据完整性检查：返回旧记录顶层字段中“丢失或被删除”的键列表（新增顶层键不算丢失）。 */
export function lostTopLevelKeys(before: unknown, after: unknown): string[] {
  if (!before || typeof before !== 'object' || Array.isArray(before)) return [];
  if (!after || typeof after !== 'object' || Array.isArray(after)) return Object.keys(before);
  const beforeRec = before as Record<string, unknown>;
  const afterRec = after as Record<string, unknown>;
  return Object.keys(beforeRec).filter((k) => Object.prototype.hasOwnProperty.call(afterRec, k) === false);
}
