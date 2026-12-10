// 只读判定回归（9.1.0）：读取/概括类单任务不再被抬成"可写=重档"。
import test from 'node:test'
import assert from 'node:assert/strict'

import { decomposeLocal } from '../lib/plan/decompose.js'
import { riskFloorOf } from '../lib/plan/effort.js'
import { draftToSubtask } from '../lib/plan/decompose.js'

test('只读单任务：读取/概括 → readOnly=true、风险下限=light', () => {
  const result = decomposeLocal('读取 workplan9-rw2/README.md，用一句话概括它的内容')
  assert.equal(result.strategy, 'single')
  assert.equal(result.subtasks[0].readOnly, true)
  assert.equal(riskFloorOf(result.subtasks[0]), 'light')
})

test('写文件任务：仍然 readOnly=false、风险下限=heavy', () => {
  const result = decomposeLocal('写一份 300 字说明到 workplan9-rw2/out.md')
  assert.equal(result.subtasks[0].readOnly, false)
  assert.equal(riskFloorOf(result.subtasks[0]), 'heavy')
})

test('分析但无文件产物：按只读处理，风险下限=light', () => {
  const result = decomposeLocal('分析这三组数据的差异，用一段话说明')
  assert.equal(result.subtasks[0].readOnly, true)
  assert.equal(riskFloorOf(result.subtasks[0]), 'light')
})

test('通用写动词：修改/删除/运行/导出 一律不可判只读', () => {
  const heavy = ['修改 workplan9-rw2/README.md', '运行脚本并输出结果', '把结果导出到 out.csv']
  for (const text of heavy) {
    const result = decomposeLocal(text)
    assert.equal(result.subtasks[0].readOnly, false, text)
    assert.equal(riskFloorOf(result.subtasks[0]), 'heavy', text)
  }
  // 删除不可逆：风险下限应为 critical（比"可写"更严）
  const removed = decomposeLocal('删除临时文件')
  assert.equal(removed.subtasks[0].readOnly, false)
  assert.equal(riskFloorOf(removed.subtasks[0]), 'critical')
})

test('通用只读动词：查看/核对/分析 且无写动作 → 只读', () => {
  for (const text of ['查看日志并总结', '核对这三份数据', '分析数据差异']) {
    const result = decomposeLocal(text)
    assert.equal(result.subtasks[0].readOnly, true, text)
    assert.equal(riskFloorOf(result.subtasks[0]), 'light', text)
  }
})

test('模型票被纠正：声称只读但目标里含写动词 → 仍按可写处理', () => {
  const draft = {
    title: '写文件',
    goal: '把结论写入 workplan9-rw2/out.md',
    inputs: [],
    deliverable: '关键事实清单',
    acceptance: ['给出取证结果'],
    quality: [],
    kind: 'doc',
    readOnly: true,
    workload: 'small',
  }
  const subtask = draftToSubtask(draft, 1, ['T1'])
  assert.equal(subtask.readOnly, false)
})
