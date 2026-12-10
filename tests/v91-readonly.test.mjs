// 只读判定回归（9.1.0）：读取/概括类单任务不再被抬成"可写=重档"。
import test from 'node:test'
import assert from 'node:assert/strict'

import { decomposeLocal } from '../lib/plan/decompose.js'
import { riskFloorOf } from '../lib/plan/effort.js'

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
