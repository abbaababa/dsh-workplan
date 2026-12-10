import test from 'node:test'
import assert from 'node:assert/strict'
import { detectTaskDomain } from '../src/plan.js'
import { evaluateQuality, isTestCommand, recordToolEvidence } from '../src/quality.js'
import { adaptHandBuiltOptions } from '../src/budget.js'
import { budgetFor, cacheReadWeight, subtaskShareFor } from '../src/usage.js'
import { workplanToolAdmitted } from '../src/host.js'

test('A1 测试闸门拒绝 shell 拼接，并把 0 用例判成空测试', () => {
  assert.equal(isTestCommand('bash', 'npm test'), true)
  assert.equal(isTestCommand('bash', 'bash scripts/test.sh'), true)
  assert.equal(isTestCommand('bash', 'npm test || echo skipped'), false)
  assert.equal(isTestCommand('bash', 'npm test && echo ok'), false)
  assert.equal(isTestCommand('bash', 'npm test; echo ok'), false)
  assert.equal(isTestCommand('bash', 'node --test tests/a.test.mjs | tee out.txt'), false)

  const record = { plan: { domain: 'engineering' }, toolEvidence: [] }
  const row = { subtaskId: 'T1' }
  recordToolEvidence(record, row, {
    callId: 'call-empty',
    name: 'bash',
    arguments: { command: 'npm test' },
  }, {
    isError: false,
    meta: { exitCode: 0 },
    content: [{ type: 'text', text: 'ℹ tests 0\nℹ pass 0\nℹ fail 0' }],
  })
  assert.equal(record.toolEvidence[0].test, false, '0 个用例必须判空测试')
})

test('A2 任务类型按「交付物」优先判定', () => {
  const audit = '单步任务：撰写一份iPhone阅读优化的中文HTML报告 必须全方位、全面、充分、深入思考、分析和研判会话内 现在版本的dsh-workplan插件所有底层源代码实现所有底层逻辑存在哪些问题、缺陷、不合理的地方？所有的成果必须一一解释'
  assert.equal(detectTaskDomain(audit).domain, 'deliverable')
  assert.equal(detectTaskDomain('修复插件里的测试闸门并补充单元测试').domain, 'engineering')
  assert.equal(detectTaskDomain('研究代码300122三季报与估值，不要修改任何文件').domain, 'research')
})

test('A3 子任务份额之和不得超过池子', () => {
  const record = {
    budget: { maxTotalTokens: 240_000, rootReserveTokens: 0, reviewReserveTokens: 0 },
    plan: { stages: [{ subtasks: [{ kind: 'execute' }, { kind: 'execute' }, { kind: 'execute' }] }] },
    usage: {},
  }
  const share = subtaskShareFor(record, 'T1')
  assert.equal(share.limit, 80_000)
  assert.ok(share.limit * 3 <= 240_000, '3 个份额加起来不得超过池子')
})

test('A4 缓存折算系数可配置，默认 0.15 并在预算里可见', () => {
  assert.equal(cacheReadWeight({ budget: { cacheReadBillingWeight: 0.5 } }), 0.5)
  assert.equal(cacheReadWeight({ budget: {} }), 0.15)
  assert.equal(budgetFor('complex').cacheReadBillingWeight, 0.15)
})

test('A5 压缩后仍超上下文时明确报错，不发残废请求', () => {
  let error = null
  try {
    adaptHandBuiltOptions({
      messages: [{ role: 'user', content: '中'.repeat(200_000) }],
      maxTokens: 4096,
    }, {
      runtimeInfo: { context: { contextWindow: 8192 } },
      role: 'executor',
    })
  } catch (cause) {
    error = cause
  }
  assert.equal(error?.code, 'WORKPLAN_CONTEXT_OVERFLOW')
})

test('A6 验收证据必须引用真实且成功的工具调用', () => {
  const record = { plan: { domain: 'research', readOnly: false }, toolEvidence: [] }
  const row = { subtaskId: 'T1' }
  recordToolEvidence(record, row, {
    callId: 'call-1',
    name: 'read',
    arguments: { path: '/tmp/a.md' },
  }, { isError: false, content: [{ type: 'text', text: 'line 12 content' }] })
  const subtask = { kind: 'execute', acceptance: ['说清楚'] }
  const base = { record, row, subtask, artifacts: [] }

  const cited = evaluateQuality({
    ...base,
    parsed: { acceptance: [{ criterion: '说清楚', result: 'pass', evidence: '读取 /tmp/a.md 第 12 行', evidenceCallId: 'call-1' }] },
  })
  assert.equal(cited.ok, true)

  const uncited = evaluateQuality({
    ...base,
    parsed: { acceptance: [{ criterion: '说清楚', result: 'pass', evidence: '已全部核对' }] },
  })
  assert.equal(uncited.ok, false, '有真实工具记录却完全不自证来源，必须拦下')

  const labeled = evaluateQuality({
    ...base,
    parsed: { acceptance: [{ criterion: '说清楚', result: 'pass', evidence: '读取 /tmp/a.md 第 12 行', evidenceCallId: 'read-1' }] },
  })
  assert.equal(labeled.ok, true, '人类标签 read-1 + 正文点名真实文件，仍算可追溯')

  const split = evaluateQuality({
    ...base,
    parsed: {
      acceptance: [
        { criterion: '说清楚', result: 'pass', evidence: '读取 /tmp/a.md 第 12 行', evidenceCallId: 'call-1' },
        { criterion: '全程只读，严禁创建或修改任何文件', result: 'pass', evidence: '仅调用一次 read' },
      ],
    },
  })
  assert.equal(split.ok, true, '单验收项任务：模型把只读约束拆成第二条，不应让整行作废')

  const forged = evaluateQuality({
    ...base,
    parsed: { acceptance: [{ criterion: '说清楚', result: 'pass', evidence: '已核对', evidenceCallId: 'call-forged' }] },
  })
  assert.equal(forged.ok, false, '编造的调用 ID 必须判无法追溯')
})

test('A7 拿不到会话身份时工具权限失败即收紧', () => {
  assert.equal(workplanToolAdmitted('dsh_workplan_dispatch', undefined), false)
  assert.equal(workplanToolAdmitted('dsh_workplan_cancel', undefined), false)
  assert.equal(workplanToolAdmitted('dsh_workplan_verify', undefined), true)
  assert.equal(workplanToolAdmitted('dsh_workplan_escalate', undefined), true)
})
