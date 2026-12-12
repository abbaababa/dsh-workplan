// 10.0 P5 单测：交卷解析、机器核验、子代理执行器、独立评审。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

import { parseChildReport, buildNodeBrief } from '../lib/v10/evidence.js'
import { verifyNode } from '../lib/v10/verify.js'
import { createSubagentExecutor10 } from '../lib/v10/executor.js'
import { judgeNode } from '../lib/v10/judge.js'
import { createPlan10 } from '../lib/v10/plan.js'

function triage() {
  return { kind: 'complex', confidence: 0.8, reason: 'test', source: 'rule' }
}

function nodeOf(overrides = {}) {
  const plan = createPlan10({
    task: '任务',
    sessionId: 's',
    cwd: '/tmp',
    packages: [{
      title: '写文件', goal: '写出 out.md', inputs: [], deliverable: 'out.md',
      acceptance: ['文件存在且非空'], quality: [], dependsOn: [], readOnly: false,
      workload: 'small', taskKind: 'doc', axis: 'none', expandPolicy: 'never',
      laneHints: [], effort: 'light', effortSource: 'rule',
      ...overrides,
    }],
    triage: triage(),
  })
  return plan.nodes[0]
}

function reportFor(node, overrides = {}) {
  return {
    status: 'done',
    summary: '完成',
    checks: node.acceptance.map((item) => ({ id: item.id, criterion: item.text, result: 'pass', evidence: '文件存在且非空' })),
    artifacts: [],
    commands: [],
    openQuestions: [],
    question: null,
    options: [],
    ...overrides,
  }
}

test('交卷解析：合法 JSON + nonce → 报告；nonce 错/缺 JSON/status 错 → 拒绝', () => {
  const node = nodeOf()
  const json = JSON.stringify({
    status: 'done', summary: 'ok',
    checks: [{ id: 'A1', result: 'pass', evidence: '文件存在' }],
    artifacts: [{ path: 'out.md', bytes: 3, sha256: '' }],
    commands: [], facts: { date: '2026-12-10' }, openQuestions: [], nonce: node.nonce,
  })
  const parsed = parseChildReport(`说明\n${json}`, node.nonce)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.report.status, 'done')
  assert.equal(parsed.report.checks.length, 1)
  assert.equal(parsed.report.facts.date, '2026-12-10')

  assert.equal(parseChildReport(json, 'WRONG').ok, false)
  assert.equal(parseChildReport('没有 JSON', node.nonce).ok, false)
  const badStatus = JSON.parse(json); badStatus.status = 'ok'
  assert.equal(parseChildReport(JSON.stringify(badStatus), node.nonce).ok, false)
})

test('核验：产物存在/字节/指纹 + 验收证据齐全 → passed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp10-verify-'))
  const node = nodeOf()
  const body = 'hello'
  writeFileSync(join(dir, 'out.md'), body)
  const sha = createHash('sha256').update(body).digest('hex')
  const report = reportFor(node, {
    artifacts: [{ path: 'out.md', bytes: Buffer.byteLength(body), sha256: sha }],
  })
  const outcome = verifyNode(node, report, { cwd: dir })
  assert.equal(outcome.passed, true)
  assert.deepEqual(outcome.gaps, [])
})

test('核验：缺产物/空文件/指纹不符/验收没证据 → 缺口', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp10-verify2-'))
  const node = nodeOf()
  const missing = verifyNode(node, reportFor(node, { artifacts: [{ path: 'missing.md', bytes: 3, sha256: null }] }), { cwd: dir })
  assert.equal(missing.passed, false)
  assert.ok(missing.gaps.some((gap) => gap.includes('不存在')))

  writeFileSync(join(dir, 'empty.md'), '')
  const empty = verifyNode(node, reportFor(node, { artifacts: [{ path: 'empty.md', bytes: 0, sha256: null }] }), { cwd: dir })
  assert.equal(empty.passed, false)
  assert.ok(empty.gaps.some((gap) => gap.includes('空文件')))

  writeFileSync(join(dir, 'out.md'), 'hello')
  const badHash = verifyNode(node, reportFor(node, { artifacts: [{ path: 'out.md', bytes: 5, sha256: 'a'.repeat(64) }] }), { cwd: dir })
  assert.equal(badHash.passed, false)
  assert.ok(badHash.gaps.some((gap) => gap.includes('指纹不一致')))

  const noEvidence = reportFor(node)
  noEvidence.checks[0].evidence = ''
  const noEvidenceResult = verifyNode(node, noEvidence, { cwd: dir })
  assert.equal(noEvidenceResult.passed, false)
  assert.ok(noEvidenceResult.gaps.some((gap) => gap.includes('没写证据')))
})

test('核验：状态不是 done / 只读声明文件产物 / 只读审计发现写入 → 缺口', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp10-verify3-'))
  const node = nodeOf()
  writeFileSync(join(dir, 'out.md'), 'hello')
  const blocked = verifyNode(node, reportFor(node, { status: 'blocked' }), { cwd: dir })
  assert.equal(blocked.passed, false)
  assert.ok(blocked.gaps.some((gap) => gap.includes('不是 done')))

  const readOnly = nodeOf({ readOnly: true })
  writeFileSync(join(dir, 'secret.md'), 'x')
  const readOnlyResult = verifyNode(readOnly, reportFor(readOnly, { artifacts: [{ path: 'secret.md', bytes: 1, sha256: null }] }), { cwd: dir })
  assert.equal(readOnlyResult.passed, false)
  assert.ok(readOnlyResult.gaps.some((gap) => gap.includes('只读')))

  const auditResult = verifyNode(readOnly, reportFor(readOnly), {
    cwd: dir,
    auditWrites: () => ['/tmp/should-not-write.txt'],
  })
  assert.equal(auditResult.passed, false)
  assert.ok(auditResult.gaps.some((gap) => gap.includes('未声明写入')))

  readOnly.workspaceWrites = ['scratch.json']
  const sessionAudit = verifyNode(readOnly, reportFor(readOnly), { cwd: dir })
  assert.equal(sessionAudit.passed, false)
  assert.ok(sessionAudit.gaps.some((gap) => gap.includes('scratch.json')))
})

test('执行器：宿主拒绝 outputSchema 后去掉参数重试，成功解析交卷', async () => {
  const node = nodeOf()
  const dir = mkdtempSync(join(tmpdir(), 'wp10-exec-'))
  writeFileSync(join(dir, 'out.md'), 'hello')
  const report = reportFor(node, { artifacts: [{ path: 'out.md', bytes: 5, sha256: null }] })
  let calls = 0
  const ctx = {
    get: (key) => key === 'subagents' ? {
      async startActivation(request) {
        calls += 1
        if (calls === 1) throw new Error('outputSchema unsupported')
        return {
          childId: 'child-1',
          result: Promise.resolve({ output: [{ type: 'text', text: JSON.stringify({ ...report, nonce: node.nonce }) }], stopReason: 'completed' }),
          dispose: async () => {},
        }
      },
    } : undefined,
  }
  const executor = createSubagentExecutor10({
    ctx, parent: { id: 'parent' }, cwd: dir,
    capabilities: { subagents: true, capacity: true, outputSchema: true, agentOptions: true, userQuestions: true, sandbox: false, workspaceChanges: false, llm: true, webServer: true, systemPrompt: true, tools: true },
  })
  const result = await executor.run(node, buildNodeBrief(node, [], 1), undefined)
  assert.equal(calls, 2)
  assert.equal(result.report.status, 'done')
  assert.equal(result.childId, 'child-1')
  // 子代理 API 不回传真实 usage：估算只能进 estimatedTokens，不得冒充实测 input/output
  assert.ok(result.usage.estimatedTokens > 0)
  assert.equal(result.usage.inputTokens, 0)
})

test('执行器：输出 schema 被拒时，重试必须保留每节点推理等级，不能退回继承父级 max', async () => {
  const node = nodeOf()
  const dir = mkdtempSync(join(tmpdir(), 'wp10-exec-effort-'))
  writeFileSync(join(dir, 'out.md'), 'hello')
  const report = reportFor(node)
  let captured = null
  let calls = 0
  const ctx = {
    get: (key) => key === 'subagents' ? {
      async startActivation(request) {
        calls += 1
        if (calls === 1) throw new Error('outputSchema unsupported')
        captured = request
        return {
          childId: 'child-effort',
          result: Promise.resolve({ output: [{ type: 'text', text: JSON.stringify({ ...report, nonce: node.nonce }) }], stopReason: 'completed' }),
          dispose: async () => {},
        }
      },
    } : undefined,
  }
  const executor = createSubagentExecutor10({
    ctx,
    parent: { id: 'parent', model: { current: () => ({ provider: 'deepseek', model: 'x', reasoningEffort: 'max' }) } },
    cwd: dir,
    capabilities: { subagents: true, capacity: true, outputSchema: true, agentOptions: true, userQuestions: true, sandbox: false, workspaceChanges: false, llm: true, webServer: true, systemPrompt: true, tools: true },
  })
  const result = await executor.run(node, 'brief', undefined)
  assert.equal(result.report.status, 'done')
  assert.equal(calls, 2)
  // 写文件节点经智能选档（风险下限）定档为 heavy → high，而不是父级 max 或旧的模型票 light→low
  assert.equal(captured?.agentOptions?.reasoningEffort, 'high')
})

test('执行器：nonce 不匹配 / 子代理异常 / 无 subagents → 失败但不抛', async () => {
  const node = nodeOf()
  const ctx = {
    get: (key) => key === 'subagents' ? {
      async startActivation() {
        return {
          childId: 'child-1',
          result: Promise.resolve({ output: [{ type: 'text', text: JSON.stringify({ status: 'done', summary: '', checks: [], artifacts: [], nonce: 'WRONG' }) }], stopReason: 'completed' }),
          dispose: async () => {},
        }
      },
    } : undefined,
  }
  const executor = createSubagentExecutor10({
    ctx, parent: { id: 'parent' }, cwd: '/tmp',
    capabilities: { subagents: true, capacity: true, outputSchema: true, agentOptions: true, userQuestions: true, sandbox: false, workspaceChanges: false, llm: true, webServer: true, systemPrompt: true, tools: true },
  })
  const bad = await executor.run(node, 'brief', undefined)
  assert.equal(bad.report.status, 'blocked')
  assert.ok(bad.error.includes('nonce'))

  const noService = createSubagentExecutor10({
    ctx: { get: () => undefined }, parent: { id: 'parent' }, cwd: '/tmp',
    capabilities: { subagents: false, capacity: false, outputSchema: false, agentOptions: false, userQuestions: false, sandbox: false, workspaceChanges: false, llm: false, webServer: false, systemPrompt: false, tools: false },
  })
  const none = await noService.run(node, 'brief', undefined)
  assert.equal(none.report.status, 'blocked')
  assert.ok(none.error.includes('subagents'))
})

test('执行器：只读节点从子会话 workspace/changes 审计出未声明写入', async () => {
  const node = nodeOf({ readOnly: true })
  const dir = mkdtempSync(join(tmpdir(), 'wp10-exec-audit-'))
  const report = reportFor(node)
  const ctx = {
    get: (key) => {
      if (key === 'subagents') return {
        async startActivation() {
          return {
            childId: 'child-audit',
            result: Promise.resolve({ output: [{ type: 'text', text: JSON.stringify({ ...report, nonce: node.nonce }) }], stopReason: 'completed' }),
            dispose: async () => {},
          }
        },
      }
      if (key === 'sessions') return {
        get: (id) => id === 'child-audit' ? { id, snapshotEvents: () => [{ type: 'workspace/changes', seq: 3 }] } : undefined,
      }
      if (key === 'workspaceChanges') return {
        summary: (id, seq) => id === 'child-audit' && seq === 3 ? { files: [{ path: 'secret.md' }, { path: 'other.json' }] } : undefined,
      }
      return undefined
    },
  }
  const executor = createSubagentExecutor10({
    ctx, parent: { id: 'parent' }, cwd: dir,
    capabilities: { subagents: true, capacity: true, outputSchema: true, agentOptions: true, userQuestions: true, sandbox: false, workspaceChanges: true, sessions: true, llm: true, webServer: true, systemPrompt: true, tools: true },
  })
  const result = await executor.run(node, buildNodeBrief(node, [], 1), undefined)
  assert.deepEqual([...result.writes].sort(), ['other.json', 'secret.md'])
})

test('评审：合法 JSON 判过/不过；模型不可用返回 unavailable', async () => {
  const node = nodeOf()
  const report = reportFor(node)
  const passLlm = { async *stream() { yield { type: 'text-delta', index: 0, text: '{"passed":true,"gaps":[],"reason":"ok"}' }; yield { type: 'finish', reason: { kind: 'stop' } } } }
  const passed = await judgeNode({ ctx: { llm: passLlm }, agent: { id: 'a', model: { current: () => ({ provider: 'deepseek', model: 'x' }) } } }, node, report)
  assert.equal(passed.passed, true)
  assert.equal(passed.unavailable, undefined)

  const failLlm = { async *stream() { yield { type: 'text-delta', index: 0, text: '{"passed":false,"gaps":["缺少来源"],"reason":"不通过"}' }; yield { type: 'finish', reason: { kind: 'stop' } } } }
  const failed = await judgeNode({ ctx: { llm: failLlm }, agent: { id: 'a', model: { current: () => ({ provider: 'deepseek', model: 'x' }) } } }, node, report)
  assert.equal(failed.passed, false)
  assert.deepEqual(failed.gaps, ['缺少来源'])

  const unavailable = await judgeNode({ ctx: { llm: passLlm }, agent: { id: 'a' } }, node, report)
  assert.equal(unavailable.passed, true)
  assert.equal(unavailable.unavailable, true)
})


test('核验：用户确认的200字是硬要求，194/202必须失败，200才通过', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp10-req-'))
  const node = nodeOf({ title: '写中文摘要', goal: '生成正文200个中文字符的摘要', deliverable: 'out.md' })
  writeFileSync(join(dir, 'out.md'), '摘要')
  const report = reportFor(node, {
    artifacts: [{ path: 'out.md', bytes: 6, sha256: null }],
    facts: { body_han_chars: '194' },
  })
  const context = { cwd: dir, requirements: [{ question: '每份摘要正文多少字？', answer: '200字' }] }
  const failed = verifyNode(node, report, context)
  assert.equal(failed.passed, false)
  assert.ok(failed.gaps.some((gap) => gap.includes('字数不符') && gap.includes('200')))
  const exact = { ...report, facts: { body_han_chars: '200' } }
  const passed = verifyNode(node, exact, context)
  assert.equal(passed.passed, true)
})


test('核验：200–300字区间要接受区间内值，不能把合并字段/shell计数误当字数', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp10-range-'))
  const node = nodeOf({ title: '合并中文摘要', goal: '合并三节，正文每节200–300个中文字符', deliverable: 'out.md' })
  writeFileSync(join(dir, 'out.md'), '摘要')
  const report = reportFor(node, {
    artifacts: [{ path: 'out.md', bytes: 6, sha256: null }],
    facts: {
      han_per_section: '300300300',
      body_total_chars: '240',
      '输入c.txt汉字数': '8',
      shell_metacharacters_used: '3',
    },
  })
  const outcome = verifyNode(node, report, { cwd: dir, requirements: [{ question: '每份摘要多少字？', answer: '正文200-300个汉字，不含标题和标点' }] })
  assert.equal(outcome.passed, true, outcome.gaps.join('；'))
})


test('核验：多行 python/heredoc 是正常执行证据，不能因为 shell 元字符被误判', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp10-cmd-'))
  const node = nodeOf()
  writeFileSync(join(dir, 'out.md'), 'hello')
  const report = reportFor(node, {
    artifacts: [{ path: 'out.md', bytes: 5, sha256: null }],
    commands: [{ cmd: "python3 - <<'EOF'\nprint('ok')\nEOF", exit: 0, source: 'executed', outputTail: null }],
  })
  const outcome = verifyNode(node, report, { cwd: dir })
  assert.equal(outcome.passed, true, outcome.gaps.join('；'))
})


test('核验：子代理用相对 outputs/... 但节点主产物是绝对路径时，必须按主产物同名文件解析', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp10-path-'))
  const sub = join(dir, 'workplan10-smoke', 'outputs')
  mkdirSync(sub, { recursive: true })
  writeFileSync(join(sub, 'a_summary.md'), '摘要')
  const node = nodeOf({ title: '生成摘要', goal: '生成摘要', deliverable: join(sub, 'a_summary.md') })
  const report = reportFor(node, {
    artifacts: [{ path: 'outputs/a_summary.md', bytes: 6, sha256: null }],
    facts: { summary_han_count: '200' },
  })
  const outcome = verifyNode(node, report, { cwd: dir })
  assert.equal(outcome.passed, true, outcome.gaps.join('；'))
})

test('核验：约200±10%按180–220区间判，不能把输入8字/上一轮213误当输出字数', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp10-percent-'))
  const node = nodeOf({ title: '生成摘要', goal: '正文约200个汉字，允许±10%', deliverable: 'out.md' })
  writeFileSync(join(dir, 'out.md'), '摘要')
  const report = reportFor(node, {
    artifacts: [{ path: 'out.md', bytes: 6, sha256: null }],
    facts: { summary_han_count: '200', han_count_range: '180-220', source_han_count: '8', previous_round_han: '213' },
  })
  const context = { cwd: dir, requirements: [{ question: '字数？', answer: '每份约200个汉字（允许±10%）' }] }
  const outcome = verifyNode(node, report, context)
  assert.equal(outcome.passed, true, outcome.gaps.join('；'))
})


test('核验：交卷字段叫 a_summary_chars 也必须识别为字数证据', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp10-chars-'))
  const node = nodeOf({ title: '校验摘要', goal: '正文精确200个汉字', deliverable: 'out.md' })
  writeFileSync(join(dir, 'out.md'), '摘要')
  const report = reportFor(node, {
    artifacts: [{ path: 'out.md', bytes: 6, sha256: null }],
    facts: { a_summary_chars: '200', shell_metacharacters_used: '3' },
  })
  const outcome = verifyNode(node, report, { cwd: dir, requirements: [{ question: '多少字？', answer: '精确200个汉字' }] })
  assert.equal(outcome.passed, true, outcome.gaps.join('；'))
})


test('核验：只读验收节点可以引用已有文件作证据，不能一律判“只读不许声明产物”', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp10-ro-art-'))
  writeFileSync(join(dir, 'report.json'), '{}')
  const node = nodeOf({ title: '最终验收', goal: '核对已有产物', deliverable: '验收结论（会话内）', readOnly: true })
  const report = reportFor(node, {
    artifacts: [{ path: 'report.json', bytes: 2, sha256: null }],
  })
  const outcome = verifyNode(node, report, { cwd: dir })
  assert.equal(outcome.passed, true, outcome.gaps.join('；'))
})
