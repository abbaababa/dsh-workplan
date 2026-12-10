// 8.0 智能化内核回归：把「机械限制误杀好活」与「自证放行假内容」两条旧路钉死。
//
// 真实事故（2026-12-09 实盘）：
//   T1 复用了上一轮同名任务已经写好的正确框架文件，只因为「文件的修改时间早于本次子任务开始」，
//   整行被判造假；T2/T3/T4/T5 全部「依赖未完成」跟着卡死，0/5 交付、143057 Token 全部作废。
//   同一套机制又给 T1 的验收打了 4 个 pass，而它的结论里写着「2025 三季报」（原文是 2026 年）
//   和凭空造出的 18%/40%/42% 概率——机械规则既误杀真活，又给假内容发合格证。
//
// 本文件钉死 8.0 的六条新行为：
//   1) 复用既有正确文件按内容指纹接受；文件不存在/为空仍然判无效并点名。
//   2) 验收失败先自动返修一次（带着具体原因重做），而不是直接判死。
//   3) 上游受阻但留下真实证据时，下游带缺口继续（并在提示词里写明缺口）。
//   4) 上游死于预算时，下游仍然连坐（没有输入硬跑只会编）。
//   5) 独立评审判 fail（编造/错误）才判受阻；判 pass 才写「评审已通过」。
//   6) 评审基础设施不可用不会变成「原地判死」。

import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createWorkplanRuntime } from '../src/runtime.js'
import { judgeRequiredFor, parseJudgeVerdict } from '../src/judge.js'
import { evaluateQuality } from '../src/quality.js'
import { makeAgent, makeCtx, makeSession } from './v7-helper.mjs'

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'wp-8-0-'))
}

function agedFile(dir, rel, text = '真实内容') {
  const full = join(dir, rel)
  mkdirSync(join(full, '..'), { recursive: true })
  writeFileSync(full, text, 'utf8')
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000)
  utimesSync(full, old, old)
  return full
}

function setup(options = {}, ctxInput = {}) {
  const session = makeSession(options.sessionId ?? 'wp-int')
  const agent = makeAgent(session)
  const ctx = makeCtx({ sessions: [session], ...ctxInput })
  const runtime = createWorkplanRuntime(ctx, {
    cwd: options.cwd ?? process.cwd(),
    autoDispatch: false,
    minRequestIntervalMs: 1,
    ...(options.runtime ?? {}),
  })
  return { session, agent, ctx, runtime }
}

function passAcceptance(subtask) {
  return (subtask?.acceptance ?? ['完成真实任务']).map((criterion) => ({
    criterion,
    result: 'pass',
    evidence: '子任务已按真实工具结果完成（npm test 退出码 0）',
  }))
}

// makeCtx 的 stream 约定：函数返回「chunk 数组」，由 helper 逐条 yield。
function judgeResponse(verdict, issues = []) {
  return () => {
    const payload = JSON.stringify({ verdict, confidence: 0.8, score: verdict === 'pass' ? 88 : 30, issues, unsourced: [] })
    return [
      { type: 'text-delta', index: 0, text: payload },
      { type: 'usage', usage: { inputTokens: 100, outputTokens: 40, totalTokens: 140 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ]
  }
}

test('v8 智能验收：机器只核事实，条数与 callId 匹配交给评审（不再机械误杀）', () => {
  const record = {
    plan: { domain: 'research', readOnly: false },
    toolEvidence: [{ subtaskId: 'T1', callId: 'call-x', ok: true, command: 'curl https://example.com/data', paths: [] }],
  }
  const row = { subtaskId: 'T1' }
  const subtask = { id: 'T1', kind: 'execute', acceptance: [{ criterion: '取到数据' }, { criterion: '给出结论' }] }
  const parsed = {
    acceptance: [{ criterion: '取到数据', result: 'pass', evidence: '公开接口返回的数据已写入报告，结论见正文第三节' }],
    artifacts: [],
  }
  const strict = evaluateQuality({ record, row, subtask, parsed, artifacts: [] })
  assert.equal(strict.ok, false, '旧口径：条数不足/无法字符串追溯到 callId 会判失败')
  const smart = evaluateQuality({ record, row, subtask, parsed, artifacts: [], mode: 'intelligent' })
  assert.equal(smart.ok, true, '智能口径：机器只核事实，内容够不够由评审判')
})

test('v8 judge：严格 JSON 裁决解析，blocker 优先判失败', () => {
  const pass = parseJudgeVerdict('```json\n{"verdict":"pass","confidence":0.8,"issues":[{"severity":"minor","problem":"排版可以更好"}]}\n```')
  assert.equal(pass.ok, true)
  const blocked = parseJudgeVerdict('{"verdict":"pass","confidence":0.7,"issues":[{"severity":"blocker","problem":"把 2026 三季报写成 2025 三季报"}]}')
  assert.equal(blocked.ok, false, '存在 blocker 时即使 verdict=pass 也必须判失败')
  assert.equal(parseJudgeVerdict('这不是 JSON'), null)
  assert.equal(parseJudgeVerdict('{"verdict":"随便"}'), null)
  assert.equal(judgeRequiredFor({ plan: { domain: 'deliverable' } }, { kind: 'execute' }), true)
  assert.equal(judgeRequiredFor({ plan: { domain: 'deliverable' } }, { kind: 'review' }), false)
})

test('v8 内容优先：复用既有正确文件通过，陈旧的缺失文件仍然点名判无效', async () => {
  const dir = tempDir()
  agedFile(dir, 'report.md', '# 报告\n\n这是上一轮已经写好的真实内容。\n')

  // 旧口径（默认）：文件早于本次子任务 → 判无效。
  {
    const { session, agent, runtime } = setup({ cwd: dir, sessionId: 'wp-int-strict' })
    await runtime.engine.createPlan(session, agent, '整理一份报告并解释', 0, { autoDispatch: false })
    const record = runtime.engine.record(session)
    record.plan.cwd = dir
    record.plan.domain = 'deliverable'
    record.hold = true
    const row = record.statuses[0]
    row.status = 'blocked'
    row.startedAt = Date.now() - 60_000
    const subtask = record.plan.stages[0].subtasks.find((item) => item.id === row.subtaskId)
    const res = runtime.update(session, agent, {
      subtaskId: row.subtaskId,
      status: 'done',
      acceptance: passAcceptance(subtask),
      artifacts: [{ path: 'report.md' }],
    })
    assert.equal(res.ok, false)
    assert.match(res.error, /早于子任务开始时间/)
  }

  // 8.0 口径：复用既有正确文件按内容指纹接受，并如实标记 reused。
  {
    const { session, agent, runtime } = setup({
      cwd: dir,
      sessionId: 'wp-int-reuse',
      runtime: { acceptReusedArtifacts: true },
    })
    await runtime.engine.createPlan(session, agent, '整理一份报告并解释', 0, { autoDispatch: false })
    const record = runtime.engine.record(session)
    record.plan.cwd = dir
    record.plan.domain = 'deliverable'
    record.hold = true
    const row = record.statuses[0]
    row.status = 'blocked'
    row.startedAt = Date.now() - 60_000
    const subtask = record.plan.stages[0].subtasks.find((item) => item.id === row.subtaskId)
    const res = runtime.update(session, agent, {
      subtaskId: row.subtaskId,
      status: 'done',
      acceptance: passAcceptance(subtask),
      artifacts: [{ path: 'report.md' }],
    })
    assert.equal(res.ok, true, res.error)
    const artifact = row.artifacts.find((item) => item.ref === 'report.md')
    assert.equal(artifact.valid, true)
    assert.equal(artifact.reused, true, '必须如实标记这是复用文件')
    assert.match(String(artifact.digest ?? ''), /^[a-f0-9]{64}$/, '必须记录内容指纹')
  }
})

test('v8 自动返修：第一次交不出文件时带着原因重做一次，而不是当场判死', async () => {
  const dir = tempDir()
  agedFile(dir, 'data.csv', 'a,b\n1,2\n')
  agedFile(dir, 'report.md', '# 报告\n\n返修后写出的真实报告。\n')

  const { session, agent, ctx, runtime } = setup(
    {
      cwd: dir,
      sessionId: 'wp-int-repair',
      runtime: { autoRepairLimit: 1, acceptReusedArtifacts: true },
    },
    {
      results: [
        {
          stopReason: 'completed',
          output: [{
            type: 'text',
            text: `做完了\n<!-- WORKPLAN_EVIDENCE:START -->\n${JSON.stringify({
              status: 'done',
              summary: '写了一版报告',
              artifacts: ['missing-report.md'],
              acceptance: [{ criterion: '报告已落盘', result: 'pass', evidence: '报告已写盘（npm test 退出码 0）' }],
            })}\n<!-- WORKPLAN_EVIDENCE:END -->`,
          }],
        },
        {
          stopReason: 'completed',
          output: [{
            type: 'text',
            text: `返修完成\n<!-- WORKPLAN_EVIDENCE:START -->\n${JSON.stringify({
              status: 'done',
              summary: '修好并写出真实报告',
              artifacts: ['report.md'],
              acceptance: [{ criterion: '报告已写盘', result: 'pass', evidence: 'report.md 已在工作目录（npm test 退出码 0）' }],
            })}\n<!-- WORKPLAN_EVIDENCE:END -->`,
          }],
        },
      ],
    },
  )

  await runtime.engine.createPlan(session, agent, '生成一份 HTML 报告', 0, { autoDispatch: false })
  const record = runtime.engine.record(session)
  record.plan.cwd = dir
  record.plan.domain = 'deliverable'
  record.budget.maxTotalTokens = Math.max(Number(record.budget.maxTotalTokens) || 0, 600_000)
  record.hold = true
  record.hold = null
  await runtime.dispatch(session, agent, { mode: 'async', forceStart: true })
  await record.dispatchPromise

  const row = record.statuses[0]
  assert.equal(ctx.activations.length, 2, '第一次失败必须触发且只触发一次返修')
  assert.equal(row.autoRepairCount, 1)
  assert.equal(row.status, 'done', row.error)
  assert.match(String(ctx.activations[1].prompt.map((item) => item?.text ?? item?.block?.text ?? '').join(' ')), /返修轮/)
})

test('v8 依赖降级：上游受阻但留下真实证据，下游带缺口继续，而不是全盘连坐', async () => {
  const { session, agent, ctx, runtime } = setup(
    { sessionId: 'wp-int-degrade', runtime: { degradeOnDependency: true } },
    {
      results: [
        {
          stopReason: 'completed',
          output: [{ type: 'text', text: '数据拿到了，但报告没写完。\n<!-- WORKPLAN_EVIDENCE:START -->\n{"status":"blocked","summary":"BLOCKED 报告部分没做完","artifacts":[],"acceptance":[]}\n<!-- WORKPLAN_EVIDENCE:END -->' }],
        },
        {
          stopReason: 'completed',
          output: [{ type: 'text', text: '复核完成\n<!-- WORKPLAN_EVIDENCE:START -->\n{"status":"done","summary":"复核完成","artifacts":[],"acceptance":[{"criterion":"复核","result":"pass","evidence":"npm test 退出码 0"}]}\n<!-- WORKPLAN_EVIDENCE:END -->' }],
        },
      ],
    },
  )

  await runtime.engine.createPlan(session, agent, '抓取公开数据并写成 HTML 报告', 0, { autoDispatch: false, complexity: 'complex' })
  const record = runtime.engine.record(session)
  record.hold = true
  record.hold = null
  await runtime.dispatch(session, agent, { mode: 'async', forceStart: true })
  await record.dispatchPromise

  const [first, second] = record.statuses
  assert.equal(first.status, 'blocked')
  assert.equal(second.status, 'done', `下游应带缺口继续，实际：${second.error}`)
  assert.equal(second.degraded, true)
  assert.ok(Array.isArray(second.upstreamGaps) && second.upstreamGaps.length === 1)
  const promptText = ctx.activations[1].prompt.map((item) => item?.text ?? item?.block?.text ?? '').join(' ')
  assert.match(promptText, /上游缺口/)
  assert.match(promptText, /不得编造代替/)
})

function gapResponse(payload) {
  return () => [
    { type: 'text-delta', index: 0, text: JSON.stringify(payload) },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

const BLOCKED_UPSTREAM = {
  stopReason: 'completed',
  output: [{ type: 'text', text: 'data half done\n<!-- WORKPLAN_EVIDENCE:START -->\n{"status":"blocked","summary":"BLOCKED 行情只取到一半","artifacts":[],"acceptance":[]}\n<!-- WORKPLAN_EVIDENCE:END -->' }],
}

function planWithBrokenUpstream(ctxInput = {}) {
  return setup(
    { sessionId: ctxInput.sessionId ?? 'wp-int-gap', runtime: { degradeOnDependency: true } },
    {
      ...ctxInput,
      results: [BLOCKED_UPSTREAM, {
        stopReason: 'completed',
        output: [{ type: 'text', text: 'done\n<!-- WORKPLAN_EVIDENCE:START -->\n{"status":"done","summary":"完成","artifacts":[],"acceptance":[{"criterion":"复核","result":"pass","evidence":"npm test 退出码 0"}]}\n<!-- WORKPLAN_EVIDENCE:END -->' }],
      }],
    },
  )
}

test('v8 缺口评估：软依赖也会被内容判定为「必须停」，不是查表放行', async () => {
  const { session, agent, runtime } = planWithBrokenUpstream({
    sessionId: 'wp-int-gap-stop',
    stream: gapResponse({ decision: 'stop', impact: 'fatal', confidence: 0.9, reason: '缺的是全部行情数据，复核无从谈起' }),
  })
  await runtime.engine.createPlan(session, agent, '抓取公开数据并写成 HTML 报告', 0, { autoDispatch: false, complexity: 'complex' })
  const record = runtime.engine.record(session)
  record.hold = true
  record.hold = null
  await runtime.dispatch(session, agent, { mode: 'async', forceStart: true })
  await record.dispatchPromise

  const [first, second] = record.statuses
  assert.equal(first.status, 'blocked')
  assert.equal(second.status, 'blocked', '评估判 stop 时即使是复核行也必须停')
  assert.match(String(second.error), /缺口评估判定不能做/)
  assert.match(String(second.error), /复核无从谈起/)
  assert.equal(record.gapAssessUsage?.calls, 1)
})

test('v8 缺口评估：reshape 会把下游目标改写成「用现有输入也能交出有用成品」', async () => {
  const { session, agent, ctx, runtime } = planWithBrokenUpstream({
    sessionId: 'wp-int-gap-reshape',
    stream: gapResponse({
      decision: 'reshape',
      impact: 'partial',
      confidence: 0.8,
      reason: '多数交易日数据齐全，可缩小范围',
      adapted_objective: '只复核已拿到的 8 个交易日数据，并写明另外 8 天缺失',
      must_note: '本复核只覆盖已核实的 8 个交易日，其余日期因上游受阻缺失',
    }),
  })
  await runtime.engine.createPlan(session, agent, '抓取公开数据并写成 HTML 报告', 0, { autoDispatch: false, complexity: 'complex' })
  const record = runtime.engine.record(session)
  record.hold = true
  record.hold = null
  await runtime.dispatch(session, agent, { mode: 'async', forceStart: true })
  await record.dispatchPromise

  const [, second] = record.statuses
  assert.equal(second.status, 'done', second.error)
  assert.equal(second.degraded, true)
  assert.equal(second.gapDecision?.decision, 'reshape')
  const promptText = ctx.activations[1].prompt.map((item) => item?.text ?? item?.block?.text ?? '').join(' ')
  assert.match(promptText, /缩小范围/)
  assert.match(promptText, /只复核已拿到的 8 个交易日/)
  assert.match(promptText, /必须写进成品的缺口说明/)
})

test('v8 依赖分级：成品排版（硬依赖）不接受缺口，带缺口继续只对复核/分析这类软依赖成立', async () => {
  const { session, agent, runtime } = setup(
    { sessionId: 'wp-int-hard-dep', runtime: { degradeOnDependency: true } },
    {
      results: [
        {
          stopReason: 'completed',
          output: [{ type: 'text', text: '数据拿到一半。\n<!-- WORKPLAN_EVIDENCE:START -->\n{"status":"blocked","summary":"BLOCKED 数据没取全","artifacts":[],"acceptance":[]}\n<!-- WORKPLAN_EVIDENCE:END -->' }],
        },
      ],
    },
  )

  await runtime.engine.createPlan(session, agent, '抓取公开数据并写成 HTML 报告', 0, { autoDispatch: false, complexity: 'complex' })
  const record = runtime.engine.record(session)
  // 把下游标记成「成品排版」：没有上游数据就是空壳，硬跑只会产出劣质成品。
  const downstream = record.plan.stages[0].subtasks.find((item) => (item.dependsOn ?? []).length)
  downstream.kind = 'format'
  downstream.dependencyMode = 'hard'
  record.hold = true
  record.hold = null
  await runtime.dispatch(session, agent, { mode: 'async', forceStart: true })
  await record.dispatchPromise

  const [first, second] = record.statuses
  assert.equal(first.status, 'blocked')
  assert.equal(second.status, 'blocked', '硬依赖不接受缺口：宁可停，也不交付一个空壳成品')
  // 评估不可用时按默认分级停止：报错必须说清「为什么停」。
  assert.match(String(second.error), /依赖未完成|缺口评估判定不能做/)
})

test('v8 依赖连坐保留：上游死于预算，下游必须停（没有输入硬跑只会编）', async () => {
  const { session, agent, runtime } = setup(
    { sessionId: 'wp-int-budget-cascade', runtime: { degradeOnDependency: true } },
    {
      results: [
        {
          stopReason: 'completed',
          output: [{ type: 'text', text: '预算已耗尽，没做完。\n<!-- WORKPLAN_EVIDENCE:START -->\n{"status":"blocked","summary":"BLOCKED 预算已耗尽","artifacts":[],"acceptance":[]}\n<!-- WORKPLAN_EVIDENCE:END -->' }],
        },
      ],
    },
  )

  await runtime.engine.createPlan(session, agent, '抓取公开数据并写成 HTML 报告', 0, { autoDispatch: false, complexity: 'complex' })
  const record = runtime.engine.record(session)
  record.hold = true
  record.hold = null
  await runtime.dispatch(session, agent, { mode: 'async', forceStart: true })
  await record.dispatchPromise

  const [first, second] = record.statuses
  assert.equal(first.status, 'blocked')
  assert.equal(second.status, 'blocked')
  assert.match(String(second.error), /依赖未完成/)
})

test('v8 独立评审：评审判 fail 时子任务受阻，且原因写清具体问题', async () => {
  const dir = tempDir()
  agedFile(dir, 'report.md', '# 报告\n\n把 2025 年写成了 2026 年，还编了 18% 的概率。\n')

  const { session, agent, ctx, runtime } = setup(
    {
      cwd: dir,
      sessionId: 'wp-int-judge-fail',
      runtime: { judge: true, acceptReusedArtifacts: true, degradeOnDependency: false },
    },
    {
      stream: judgeResponse('fail', [{ severity: 'blocker', problem: '年份写错：原文是 2026 年三季报，被写成 2025 年', fix: '核对原文年份' }]),
      results: [{
        stopReason: 'completed',
        output: [{
          type: 'text',
          text: `完成\n<!-- WORKPLAN_EVIDENCE:START -->\n${JSON.stringify({
            status: 'done', summary: '报告完成', artifacts: ['report.md'],
            acceptance: [{ criterion: '报告已落盘', result: 'pass', evidence: 'report.md 已写出（npm test 退出码 0）' }],
          })}\n<!-- WORKPLAN_EVIDENCE:END -->`,
        }],
      }],
    },
  )

  await runtime.engine.createPlan(session, agent, '生成一份 HTML 报告', 0, { autoDispatch: false })
  const record = runtime.engine.record(session)
  record.plan.cwd = dir
  record.plan.domain = 'deliverable'
  record.hold = true
  record.hold = null
  await runtime.dispatch(session, agent, { mode: 'async', forceStart: true })
  await record.dispatchPromise

  const row = record.statuses[0]
  assert.equal(row.status, 'blocked', '评审 blocker 必须让子任务受阻')
  assert.match(String(row.error), /独立评审未通过/)
  assert.match(String(row.error), /年份写错/)
  assert.equal(ctx.streams.length, 1, '评审只应调用一次模型')
  assert.match(ctx.streams[0].messages[0].content[0].text, /独立评审员/)
})

test('v8 独立评审：评审判 pass 时放行并标记评审来源；评审不可用不会判死', async () => {
  const dir = tempDir()
  agedFile(dir, 'report.md', '# 报告\n\n数字、年份都与原文一致。\n')

  const ok = setup(
    { cwd: dir, sessionId: 'wp-int-judge-pass', runtime: { judge: true, acceptReusedArtifacts: true } },
    {
      stream: judgeResponse('pass'),
      results: [{
        stopReason: 'completed',
        output: [{
          type: 'text',
          text: `完成\n<!-- WORKPLAN_EVIDENCE:START -->\n${JSON.stringify({
            status: 'done', summary: '报告完成', artifacts: ['report.md'],
            acceptance: [{ criterion: '报告已落盘', result: 'pass', evidence: 'report.md 已写出（npm test 退出码 0）' }],
          })}\n<!-- WORKPLAN_EVIDENCE:END -->`,
        }],
      }],
    },
  )
  await ok.runtime.engine.createPlan(ok.session, ok.agent, '生成一份 HTML 报告', 0, { autoDispatch: false })
  const okRecord = ok.runtime.engine.record(ok.session)
  okRecord.plan.cwd = dir
  okRecord.plan.domain = 'deliverable'
  await ok.runtime.dispatch(ok.session, ok.agent, { mode: 'async', forceStart: true })
  await okRecord.dispatchPromise
  assert.equal(okRecord.statuses[0].status, 'done', okRecord.statuses[0].error)
  assert.equal(okRecord.statuses[0].verification, 'judge-verified')

  // 评审抛错：不得把子任务判死，按「未评审」如实留痕。
  const broken = setup(
    { cwd: dir, sessionId: 'wp-int-judge-down', runtime: { judge: true, acceptReusedArtifacts: true } },
    {
      stream: () => { throw new Error('judge upstream down') },
      results: [{
        stopReason: 'completed',
        output: [{
          type: 'text',
          text: `完成\n<!-- WORKPLAN_EVIDENCE:START -->\n${JSON.stringify({
            status: 'done', summary: '报告完成', artifacts: ['report.md'],
            acceptance: [{ criterion: '报告已落盘', result: 'pass', evidence: 'report.md 已写出（npm test 退出码 0）' }],
          })}\n<!-- WORKPLAN_EVIDENCE:END -->`,
        }],
      }],
    },
  )
  await broken.runtime.engine.createPlan(broken.session, broken.agent, '生成一份 HTML 报告', 0, { autoDispatch: false })
  const brokenRecord = broken.runtime.engine.record(broken.session)
  brokenRecord.plan.cwd = dir
  brokenRecord.plan.domain = 'deliverable'
  brokenRecord.hold = true
  brokenRecord.hold = null
  await broken.runtime.dispatch(broken.session, broken.agent, { mode: 'async', forceStart: true })
  await brokenRecord.dispatchPromise
  assert.equal(brokenRecord.statuses[0].status, 'done', brokenRecord.statuses[0].error)
  assert.ok(Number(brokenRecord.judgeUnavailable) >= 1, '评审不可用必须如实计数')
})
