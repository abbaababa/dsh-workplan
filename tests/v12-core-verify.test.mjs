import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { toPlainChineseError, classifyErrorCode } from '../lib/core/errors.js';
import { asFactorId } from '../lib/core/ids.js';
import { normalizeCharsBounds, runDeterministicChecks, findEmptySlots } from '../lib/verify/checks.js';
import { assembleTemplateSlots, mergeJsonArtifacts, renderBlackboardDigest } from '../lib/verify/blackboard.js';

test('v12 chars 校验修复：min=6000 不再被错编译成 max=6000，且显式区间仍生效', () => {
  const openUpper = normalizeCharsBounds(6000, undefined);
  assert.equal(openUpper.min, 6000);
  assert.equal(openUpper.max, undefined);

  const dir = mkdtempSync(join(tmpdir(), 'wp12-chars-'));
  try {
    const bigFile = join(dir, 'report.md');
    writeFileSync(bigFile, '中'.repeat(12_000), 'utf8');
    const resBig = runDeterministicChecks(dir, [{ kind: 'chars', path: 'report.md', min: 6000 }]);
    assert.equal(resBig.passed, true);

    const smallFile = join(dir, 'small.md');
    writeFileSync(smallFile, '中'.repeat(3_000), 'utf8');
    const resSmall = runDeterministicChecks(dir, [{ kind: 'chars', path: 'small.md', min: 6000 }]);
    assert.equal(resSmall.passed, false);

    const boundedOk = runDeterministicChecks(dir, [{ kind: 'chars', path: 'small.md', min: 1000, max: 4000 }]);
    assert.equal(boundedOk.passed, true);

    const boundedOver = runDeterministicChecks(dir, [{ kind: 'chars', path: 'big.md' }]);
    assert.equal(boundedOver.passed, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v12 通用 HTML 槽位装配与空槽检测：兼容 data-slot / id="slot-*" / {{slot:*}} / <!-- SLOT:* -->', () => {
  const tpl = [
    '<html><body>',
    '<section data-slot="overview"></section>',
    '<section id="slot-drivers"></section>',
    '<div>{{slot:risks}}</div>',
    '<!-- SLOT:gaps -->',
    '</body></html>',
  ].join('\n');

  assert.equal(findEmptySlots(tpl).length, 4);

  const assembled = assembleTemplateSlots(tpl, {
    overview: '<p>总览结论已填充</p>',
    drivers: '<p>核心驱动已填充</p>',
    risks: '<p>反面风险已填充</p>',
    gaps: '<p>信息缺口已诚实说明</p>',
  });

  assert.equal(assembled.filledSlots.length, 4);
  assert.equal(assembled.missingSlots.length, 0);
  assert.equal(findEmptySlots(assembled.html).length, 0);

  const dir = mkdtempSync(join(tmpdir(), 'wp12-html-'));
  try {
    mkdirSync(join(dir, 'out'), { recursive: true });
    writeFileSync(join(dir, 'out', 'final.html'), assembled.html, 'utf8');
    const check = runDeterministicChecks(dir, [
      { kind: 'file_exists', path: 'out/final.html' },
      { kind: 'no_empty_slots', path: 'out/final.html' },
    ]);
    assert.equal(check.passed, true);

    writeFileSync(join(dir, 'out', 'broken.html'), '<section data-slot="week1">  </section>', 'utf8');
    const brokenCheck = runDeterministicChecks(dir, [{ kind: 'no_empty_slots', path: 'out/broken.html' }]);
    assert.equal(brokenCheck.passed, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v12 契约化 JSON 合并与证据覆盖率检查（诚实缺口视为已处理）', () => {
  const merge = mergeJsonArtifacts(
    { sources: ['eastmoney'], metrics: { std: 0.02 } },
    { sources: ['akshare'], metrics: { std: 0.02, mean: 0.001 }, gaps: ['无高频逐笔数据'] },
    ['sources', 'metrics.mean', 'gaps'],
  );
  assert.equal(merge.missingKeys.length, 0);
  assert.equal(merge.conflicts.length, 0);
  assert.deepEqual(merge.merged.sources, ['eastmoney', 'akshare']);

  const dir = mkdtempSync(join(tmpdir(), 'wp12-cov-'));
  try {
    writeFileSync(dir + '/doc.md', '# 报告\nF1 资金面已完成实证分析。', 'utf8');
    const factors = [
      {
        id: asFactorId('F1'),
        axis: 'core_drivers',
        title: '资金面流向',
        whyItMatters: '决定短期波动',
        evidenceMethod: 'web',
        assignedUnits: [],
        status: 'covered',
      },
      {
        id: asFactorId('F2'),
        axis: 'evidence_gaps',
        title: '未公开机构持仓',
        whyItMatters: '信息边界',
        evidenceMethod: 'web',
        assignedUnits: [],
        status: 'gap_disclosed',
      },
    ];
    const check = runDeterministicChecks(
      dir,
      [{ kind: 'evidence_coverage', path: 'doc.md', requiredFactorIds: [asFactorId('F1'), asFactorId('F2')] }],
      factors,
      new Set([asFactorId('F2')]),
    );
    assert.equal(check.passed, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v12 大白话错误翻译与共享黑板摘要压缩', () => {
  const err429 = new Error('HTTP 429 rate_limit exceeded');
  assert.equal(classifyErrorCode(err429), 'RATE_LIMITED');
  const plain429 = toPlainChineseError(err429);
  assert.equal(/429|AIMD|Schema/i.test(plain429), false);
  assert.match(plain429, /忙|放慢|不会丢/);

  const err401 = new Error('HTTP 401 unauthorized invalid api key');
  assert.equal(classifyErrorCode(err401), 'AUTH_FAILED');

  const digest = renderBlackboardDigest(
    {
      schemaVersion: 12,
      id: 'wp12-1',
      sessionId: 's1',
      cwd: '/tmp',
      title: 't',
      state: 'running',
      availableCapabilities: ['read', 'write'],
      ledger: {
        originalTask: 'task',
        entries: [],
        fusedBrief: 'task',
        mandatoryClauses: [],
        answeredTopics: [],
        revision: 1,
        updatedAt: 1,
      },
      factors: [],
      contract: { sharedFiles: [], namingRules: [] },
      blackboard: [
        {
          unitId: 'U1',
          summary: 'A'.repeat(1200),
          files: ['a.json'],
          facts: ['fact1'],
          gaps: [],
          coveredFactorIds: [],
          updatedAt: 1,
        },
        {
          unitId: 'U2',
          summary: '无关单元',
          files: ['b.json'],
          facts: [],
          gaps: [],
          coveredFactorIds: [],
          updatedAt: 1,
        },
      ],
      units: [],
      budget: { limitTokens: 800_000, pausedByLimit: false },
      usage: { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, billedTokens: 0 },
      pendingQuestions: [],
      events: [],
      createdAt: 1,
      updatedAt: 1,
      archived: false,
    },
    ['U1'],
    600,
  );
  assert.ok(digest.includes('[U1]'));
  assert.equal(digest.includes('[U2]'), false);
  assert.ok(digest.length <= 600);
});
