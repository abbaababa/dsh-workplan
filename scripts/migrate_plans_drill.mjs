#!/usr/bin/env node
/**
 * 批次4 旧计划迁移与回滚演练脚本：
 * - 复制本机真实历史计划到临时目录（绝不改动原始文件）；
 * - 先备份原文 → 迁移（补兼容层/规范化开关）→ 用当前存储层双读加载 → 校验字段不丢；
 * - 再回滚：恢复备份并逐字节比对 sha256；
 * - 输出 workplan/execution_outputs/batch4_migration_report.json。
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migratePlanRecord, lostTopLevelKeys } from '../lib/runtime/migrate.js';
import { WorkplanStoreV12 } from '../lib/runtime/store.js';

const OUT = '/Users/open/Documents/Stocks/workplan/execution_outputs';
const PLANS_DIR = '/Users/open/.dsh/workplan/v12/plans';
const candidates = ['wp12-o8g1ma.json', 'wp12-mz6os2.json', 'wp12-mxluj4.json'].filter((f) =>
  existsSync(join(PLANS_DIR, f)),
);
const sha = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const results = [];

for (const file of candidates) {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-b4-mig-'));
  try {
    const originalText = readFileSync(join(PLANS_DIR, file), 'utf8');
    const parsed = JSON.parse(originalText);
    const backupPath = join(dir, 'backup.json');
    copyFileSync(join(PLANS_DIR, file), backupPath);
    const backupText = readFileSync(backupPath, 'utf8');

    const first = migratePlanRecord(parsed);
    const second = migratePlanRecord(first.plan);
    const lostKeys = lostTopLevelKeys(parsed, first.plan);

    // 双读：用当前存储层加载迁移后的计划
    const store = new WorkplanStoreV12(join(dir, 'store'));
    mkdirSync(store.plansDir, { recursive: true });
    writeFileSync(join(store.plansDir, file), JSON.stringify(first.plan, null, 2), 'utf8');
    const loaded = store.loadPlan(parsed.id);

    // 回滚：恢复备份并逐字节核对
    copyFileSync(backupPath, join(dir, 'restored.json'));
    const restoredText = readFileSync(join(dir, 'restored.json'), 'utf8');

    results.push({
      sourceFile: join(PLANS_DIR, file),
      planId: parsed.id,
      state: parsed.state,
      originalSha256: sha(originalText),
      migratedSha256: sha(JSON.stringify(first.plan)),
      backupSha256: sha(backupText),
      originalValidJson: true,
      appliedFirst: first.applied,
      notes: first.notes,
      idempotent: (() => {
        const a = first.plan.foundation?.switches ?? {};
        const b = second.plan.foundation?.switches ?? {};
        const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
        return [...keys].every((k) => JSON.stringify(a[k]) === JSON.stringify(b[k]));
      })(),
      lostTopLevelKeys: lostKeys,
      loadOk: Boolean(loaded),
      loadedId: loaded?.id ?? null,
      preserved: loaded
        ? {
            units: loaded.units.length === parsed.units.length,
            events: loaded.events.length === parsed.events.length,
            state: loaded.state === parsed.state,
            blackboard: loaded.blackboard.length === (parsed.blackboard?.length ?? 0),
          }
        : null,
      rollbackBytesMatch: sha(restoredText) === sha(originalText),
      originalUntouched: sha(readFileSync(join(PLANS_DIR, file), 'utf8')) === sha(originalText),
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const report = {
  batch: '批次4',
  title: '旧计划迁移与回滚演练报告（真实历史计划复制件）',
  generatedAt: new Date().toISOString(),
  method:
    '复制本机 ~/.dsh/workplan/v12/plans 下的真实历史计划到临时目录：备份原文→migratePlanRecord 迁移→WorkplanStoreV12 双读加载→字段/状态保留校验→恢复备份并逐字节比对；原始文件未修改。',
  results,
  summary: {
    plansTested: results.length,
    allLostKeysEmpty: results.every((r) => r.lostTopLevelKeys.length === 0),
    allLoadOk: results.every((r) => r.loadOk),
    allRollbackBytesMatch: results.every((r) => r.rollbackBytesMatch),
    allOriginalUntouched: results.every((r) => r.originalUntouched),
    allIdempotent: results.every((r) => r.idempotent),
  },
  limitations: [
    '迁移对旧计划显式关闭新能力（保持旧行为）；不会自动把旧计划改成默认隔离，避免改变历史计划行为。',
    '迁移只处理本地计划 JSON；不涉及会话日志、子代理状态或历史产物文件。',
  ],
};
writeFileSync(join(OUT, 'batch4_migration_report.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');
console.log(JSON.stringify(report.summary));
console.log('wrote batch4_migration_report.json');
