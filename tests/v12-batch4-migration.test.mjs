import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createLedger } from '../lib/cognitive/clarification.js';
import { buildDefaultUniversalFactors } from '../lib/cognitive/factor-discovery.js';
import { compilePlanDraft } from '../lib/cognitive/planner.js';
import { migratePlanRecord, lostTopLevelKeys } from '../lib/runtime/migrate.js';
import { defaultSettings, WorkplanStoreV12 } from '../lib/runtime/store.js';

function legacyPlan(cwd, planId) {
  const ledger = createLedger('旧计划迁移测试');
  const factors = buildDefaultUniversalFactors(ledger, ['read', 'write']).factors;
  const plan = compilePlanDraft({
    planId,
    sessionId: 's-legacy',
    cwd,
    ledger,
    factors,
    availableCapabilities: ['read', 'write'],
    settings: defaultSettings(),
    parsedUnits: [
      { id: 'U1', title: '旧步骤一', role: 'collect', dependsOn: [], capabilities: ['read'], outputs: ['a.md'], factorIds: [factors[0].id], clauseIds: ['C1'], effort: 'low' },
      { id: 'U2', title: '旧步骤二', role: 'synthesize', dependsOn: ['U1'], capabilities: ['write'], outputs: ['report.md'], factorIds: [factors[1].id], clauseIds: ['C1'], effort: 'high', deliverable: true },
    ],
  });
  const raw = JSON.parse(JSON.stringify(plan));
  delete raw.foundation;
  delete raw.evidenceLedger;
  raw.state = 'done';
  raw.criticReport = { approved: true, summary: '旧版终审通过', deliverableUnitId: 'U2', gaps: [], checkedAt: 1 };
  raw.events = [{ timestamp: 1, kind: 'created', text: '旧事件' }];
  return raw;
}

test('批次4·旧计划迁移：补登记兼容层并关闭新能力保持旧行为；不丢字段；可重复迁移', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-b4-migrate-'));
  try {
    const legacy = legacyPlan(dir, 'wp12-mig1');
    const originalSnapshot = JSON.stringify(legacy);
    const before = JSON.parse(JSON.stringify(legacy));
    const first = migratePlanRecord(legacy);
    assert.deepEqual(lostTopLevelKeys(legacy, first.plan), [], '迁移不得丢失任何旧顶层字段');
    assert.equal(JSON.stringify(legacy), originalSnapshot, '迁移不得改动传入的旧对象');
    assert.ok(first.plan.foundation);
    assert.equal(first.plan.foundation?.switches.planIsolation, 'off', '旧计划保持旧路径行为');
    assert.equal(first.plan.foundation?.switches.userModelPolicy, false);
    assert.equal(first.plan.foundation?.switches.assertionAudit, false);
    assert.equal(first.plan.foundation?.switches.evidenceLedger, false);
    assert.equal(first.plan.foundation?.switches.allowFreeBackupSwitch, false);
    assert.equal(first.plan.events.length, 1);
    assert.equal(first.plan.events[0].text, '旧事件');
    assert.equal(first.plan.criticReport?.summary, '旧版终审通过');
    assert.equal(first.plan.units.length, 2);
    assert.equal(first.plan.foundation?.userModelPolicy, undefined, '不编造旧计划的用户模型选择');

    // 幂等：再次迁移不改变开关与内容
    const second = migratePlanRecord(first.plan);
    assert.deepEqual(lostTopLevelKeys(legacy, second.plan), []);
    assert.deepEqual(second.plan.foundation?.switches, first.plan.foundation?.switches);
    assert.deepEqual(second.plan.events, first.plan.events);
    assert.ok(before); // 保留变量确保快照不被修改
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('批次4·迁移与回滚演练：先备份→迁移写入→旧计划仍可读→恢复备份后与原文逐字节一致', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-b4-drill-'));
  try {
    const legacy = legacyPlan(dir, 'wp12-mig2');
    const rawText = JSON.stringify(legacy, null, 2);
    const backupDir = join(dir, 'backups');
    mkdirSync(backupDir, { recursive: true });
    const source = join(dir, 'plans', 'wp12-mig2.json');
    mkdirSync(join(dir, 'plans'), { recursive: true });
    writeFileSync(source, rawText, 'utf8');
    const backupPath = join(backupDir, 'wp12-mig2.backup.json');
    copyFileSync(source, backupPath);

    const migrated = migratePlanRecord(JSON.parse(rawText));
    writeFileSync(source, JSON.stringify(migrated.plan, null, 2), 'utf8');

    // 双读：迁移后的旧计划可被当前存储层加载，旧字段与状态保留
    const store = new WorkplanStoreV12(join(dir, 'store'));
    writeFileSync(join(store.plansDir, 'wp12-mig2.json'), readFileSync(source, 'utf8'), 'utf8');
    const loaded = store.loadPlan('wp12-mig2');
    assert.ok(loaded);
    assert.equal(loaded.id, 'wp12-mig2');
    assert.equal(loaded.state, 'done');
    assert.equal(loaded.criticReport?.summary, '旧版终审通过');
    assert.equal(loaded.events.length, 1);
    assert.equal(loaded.foundation?.switches.planIsolation, 'off');

    // 回滚：恢复备份，逐字节与迁移前一致
    copyFileSync(backupPath, source);
    assert.equal(readFileSync(source, 'utf8'), rawText, '回滚后必须与迁移前完全一致');
    assert.equal(JSON.parse(readFileSync(source, 'utf8')).foundation, undefined);

    // 备份文件本身也仍可解析（不删除旧数据）
    assert.equal(existsSync(backupPath), true);
    assert.equal(JSON.parse(readFileSync(backupPath, 'utf8')).id, 'wp12-mig2');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('批次4·真实历史旧计划复制件迁移演练（若本机存在则跑，否则跳过）', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wp12-b4-real-'));
  try {
    const realPath = '/Users/open/.dsh/workplan/v12/plans/wp12-o8g1ma.json';
    if (!existsSync(realPath)) {
      t.skip('本机没有历史计划 wp12-o8g1ma.json');
      return;
    }
    const rawText = readFileSync(realPath, 'utf8');
    const parsed = JSON.parse(rawText);
    const out = migratePlanRecord(parsed);
    assert.deepEqual(lostTopLevelKeys(parsed, out.plan), [], '真实旧计划迁移后不得丢顶层字段');
    if (!parsed.foundation) {
      assert.equal(out.plan.foundation?.switches.planIsolation, 'off');
    }
    // 写入临时 store 后可读且 core 字段不变
    const store = new WorkplanStoreV12(join(dir, 'store'));
    writeFileSync(join(store.plansDir, 'wp12-o8g1ma.json'), JSON.stringify(out.plan, null, 2), 'utf8');
    const loaded = store.loadPlan('wp12-o8g1ma');
    assert.ok(loaded);
    assert.equal(loaded.id, parsed.id);
    assert.equal(loaded.units.length, parsed.units.length);
    assert.equal(loaded.events.length, parsed.events.length);
    assert.equal(loaded.state, parsed.state);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
