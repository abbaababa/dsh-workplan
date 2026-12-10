// v9 子代理适配器单测：专门锁住"宿主把最终答复放在 output 数组里"这一契约。
// 背景：真实端到端跑的时候，子代理明明交对了证据，适配器却读错字段 → 核验判失败。
// 这个测试就是防它复发。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { createSubagentExecutor } from '../lib/exec/subagent.js'
import { EVIDENCE_START, EVIDENCE_END } from '../lib/plan/brief.js'

const evidence = (payload) => `${EVIDENCE_START}\n${JSON.stringify(payload)}\n${EVIDENCE_END}`

const subtask = {
  id: 'T1',
  title: '写说明',
  goal: '写一份说明。',
  inputs: [],
  deliverable: '说明文件',
  acceptance: [{ id: 'A1', text: '文件存在' }],
  quality: [],
  dependsOn: [],
  kind: 'doc',
  readOnly: false,
}

const parent = { id: 'parent', session: { id: 'parent', header: {} } }

function fakeCtx(resultFactory) {
  const calls = []
  return {
    calls,
    subagents: {
      startActivation: async (spec) => {
        calls.push(spec)
        return resultFactory(spec)
      },
    },
  }
}

test('子代理适配器：从 output 数组读取最终答复并解析证据块', async () => {
  const ctx = fakeCtx(() => ({
    childId: 'child-1',
    result: Promise.resolve({
      output: [{ type: 'text', text: `已完成。\n${evidence({ status: 'done', summary: '写好了', acceptance: [{ id: 'A1', result: 'pass', evidence: 'ls 有文件' }], artifacts: [{ kind: 'file', ref: 'out.md' }], commands: [] })}` }],
      stopReason: 'completed',
    }),
  }))
  const executor = createSubagentExecutor({ ctx, parent, cwd: '/tmp', task: '写说明' })
  const outcome = await executor.run(subtask, { attempt: 1, upstream: [], gaps: [] })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.value.report.status, 'done')
  assert.equal(outcome.value.report.acceptance[0].result, 'pass')
  assert.equal(outcome.value.report.artifacts[0].ref, 'out.md')
  assert.equal(outcome.value.requests, 1)
  assert.ok(outcome.value.inputTokens > 0, '输入 token 应有下限估算')
  assert.ok(outcome.value.outputTokens > 0, '输出 token 应有下限估算')
  assert.equal(ctx.calls[0].delivery, 'caller')
  assert.equal(ctx.calls[0].maxDepth, 1)
})

test('子代理适配器：没有证据块时按"交卷不合规"处理，绝不假装成功', async () => {
  const ctx = fakeCtx(() => ({
    result: Promise.resolve({ output: [{ type: 'text', text: '我做完了，都很好。' }], stopReason: 'completed' }),
  }))
  const executor = createSubagentExecutor({ ctx, parent, cwd: '/tmp', task: '写说明' })
  const outcome = await executor.run(subtask, { attempt: 1, upstream: [], gaps: [] })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.value.report.status, 'partial')
  assert.deepEqual(outcome.value.report.acceptance, [])
})

test('子代理适配器：兼容没有 output 的旧形状（text 字段）', async () => {
  const ctx = fakeCtx(() => ({ result: Promise.resolve({ text: evidence({ status: 'done', summary: 'x', acceptance: [] }) }) }))
  const executor = createSubagentExecutor({ ctx, parent, cwd: '/tmp', task: '写说明' })
  const outcome = await executor.run(subtask, { attempt: 1, upstream: [], gaps: [] })
  assert.equal(outcome.value.report.status, 'done')
})

test('子代理适配器：启动失败 → 结构化失败，不抛异常', async () => {
  const ctx = fakeCtx(() => {
    throw Object.assign(new Error('cannot get required service "subagents" in inactive context'), { code: 'INACTIVE' })
  })
  const executor = createSubagentExecutor({ ctx, parent, cwd: '/tmp', task: '写说明' })
  const outcome = await executor.run(subtask, { attempt: 1, upstream: [], gaps: [] })
  assert.equal(outcome.ok, false)
  assert.equal(typeof outcome.error.code, 'string')
  assert.ok(outcome.error.publicMessage.length > 0)
})

test('子代理适配器：取消/超时必须 dispose 子代理，不能让它继续跑', async () => {
  let disposed = 0
  const ctx = {
    subagents: {
      startActivation: async () => ({
        childId: 'child-x',
        result: new Promise(() => {}),
        dispose: async () => {
          disposed += 1
        },
      }),
    },
  }
  const controller = new AbortController()
  const executor = createSubagentExecutor({ ctx, parent, cwd: '/tmp', task: '写说明' })
  const running = executor.run(subtask, { attempt: 1, upstream: [], gaps: [], signal: controller.signal })
  await new Promise((resolve) => setTimeout(resolve, 20))
  controller.abort(new Error('CANCELLED_BY_USER'))
  const outcome = await running
  assert.equal(outcome.ok, false)
  assert.ok(disposed >= 1, '中断时必须调用 dispose 停掉子代理')
})

test('子代理适配器：返修请求会把缺口写进任务书', async () => {
  const ctx = fakeCtx(() => ({
    result: Promise.resolve({ output: [{ type: 'text', text: evidence({ status: 'done', summary: 'x', acceptance: [] }) }] }),
  }))
  const executor = createSubagentExecutor({ ctx, parent, cwd: '/tmp', task: '写说明' })
  await executor.run(subtask, { attempt: 2, upstream: [], gaps: ['缺 A1 证据'] })
  const prompt = ctx.calls[0].prompt[0].text
  assert.match(prompt, /上一轮没通过的原因/)
  assert.match(prompt, /缺 A1 证据/)
})
