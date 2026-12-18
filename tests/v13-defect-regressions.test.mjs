import assert from 'node:assert/strict';
import test from 'node:test';

import { isHarnessControlMessage } from '../lib/service/service.js';
import { mergeCriticGaps, parseAssertionAudit } from '../lib/verify/assertions.js';
import { reconcileSmartBudget } from '../lib/economy/smart-budget.js';
import { deriveLivePlanStatus, isVerifiedDelivery } from '../lib/runtime/status.js';

test('回归·后台通知不得被当成人类任务触发自动规划', () => {
  assert.equal(
    isHarnessControlMessage({
      role: 'user',
      sourceKind: 'subagent-settled',
      text: 'Background subagent budget-auditor finished and will do no further work unless you send it more.',
    }),
    true,
  );
  assert.equal(
    isHarnessControlMessage({
      role: 'user',
      sourceKind: 'agent-message',
      text: 'Agent ui-api-auditor sent you a message: 审计结论……',
    }),
    true,
  );
  assert.equal(
    isHarnessControlMessage({ role: 'user', text: 'Background subagent state-auditor finished and will do no further work unless you send it more.' }),
    true,
    '旧记录没有 sourceKind 时也要靠固定通知开头识别',
  );
  assert.equal(
    isHarnessControlMessage({
      role: 'user',
      sourceKind: 'tool-jobs',
      text: 'background job bash-6256c6bf9ce14aa0 (bash: npm run verify) finished [status: completed, exit code: 0].',
    }),
    true,
    '后台命令完成通知也不是人类的新任务，不能凭空建计划',
  );
  assert.equal(isHarnessControlMessage({ role: 'user', text: '请修复这个计划为什么卡住' }), false);
});

test('回归·通道返回错误 JSON 只能算未审，不能当成内容缺陷去重写成品', () => {
  const out = parseAssertionAudit('{"error":"rate limit"}', ['A1', 'A2']);
  assert.equal(out.channelFailure, true);
  assert.equal(out.approved, false);
  assert.equal(out.gaps.length, 1);
  assert.equal(out.gaps[0].kind, 'channel');
  assert.equal(out.gaps[0].issue, '终审返回无法解析');
  assert.equal(out.audit.allKeyAudited, false);
});

test('回归·多批重复缺口按已核验披露/问题合并，不重复计数', () => {
  const disclosed = {
    kind: 'content',
    disposition: 'disclosed',
    disclosedGapId: 'D1',
    issue: '真实 iPhone 时序未测',
    patchInstruction: '保持披露',
    disclosureQuote: '尚未在真机复现',
  };
  const duplicate = { ...disclosed, issue: '未在真机上复现' };
  const defect = { ...disclosed, disposition: 'defect', disclosedGapId: undefined, issue: '真实 iPhone 时序未测' };
  const merged = mergeCriticGaps([defect, disclosed, duplicate]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].disposition, 'disclosed');
});

test('回归·验收专款放行后普通派发不能把限额定回上限减预留', () => {
  const plan = {
    usage: { billedTokens: 950_000 },
    units: [],
    budget: {
      limitTokens: 1_000_000,
      autoMilestone: false,
      smartBudget: {
        version: 1,
        estimateTokens: 800_000,
        autoCeilingTokens: 1_000_000,
        hardCeilingTokens: 2_000_000,
        qualityReserveTokens: 160_000,
        reserveReleased: true,
        unitForecasts: { U1: 10_000 },
        historySamples: 0,
        basis: 'test',
      },
    },
  };
  const out = reconcileSmartBudget(plan, 'dispatch', { nextUnitIds: ['U1'] });
  assert.equal(out.plan.budget.limitTokens, 1_000_000, '不能从 1,000,000 降回 840,000，更不能降成 used=950,000');
  assert.equal(out.plan.budget.smartBudget.reserveReleased, true);
});

function reportedPlan(gaps) {
  return {
    id: 'wp-regression',
    sessionId: 's-regression',
    title: '回归',
    revision: 3,
    state: 'done',
    archived: false,
    units: [],
    pendingQuestions: [],
    ledger: { revision: 1 },
    compiledLedgerRevision: 1,
    events: [],
    budget: { limitTokens: 100_000, pausedByLimit: false, autoMilestone: false },
    usage: { requests: 1, billedTokens: 1000 },
    createdAt: 1,
    updatedAt: 2,
    criticReport: {
      approved: true,
      summary: '语义核对完成，已如实披露限制',
      deliverableUnitId: 'U1',
      checkedAt: 2,
      auditState: 'semantic_audited',
      auditIncomplete: false,
      gaps,
    },
  };
}

test('回归·仅已核验披露缺口时 done 必须显示为已核验交付，不要求用户再点继续', () => {
  const plan = reportedPlan([
    {
      kind: 'content',
      disposition: 'disclosed',
      disclosedGapId: 'D1',
      issue: '尚未真机复现',
      patchInstruction: '保持披露',
      disclosureQuote: '尚未真机复现',
    },
  ]);
  assert.equal(isVerifiedDelivery(plan), true);
  const status = deriveLivePlanStatus(plan);
  assert.equal(status.phase, 'verified');
  assert.deepEqual(status.allowedActions, ['archive', 'replan']);
});
