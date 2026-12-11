// 10.0 难易判定：界面吐槽/问题反馈不建计划；真正的界面设计任务仍然建计划。
import test from 'node:test'
import assert from 'node:assert/strict'
import { isDiscussionOnly, triageTask } from '../lib10/v10/triage.js'

test('界面反馈：不完整/为什么/太丑 都按讨论处理，不自动建计划', () => {
  const messages = [
    '界面中点击查看结果显示不完整啊！',
    '界面中为什么显示开始执行  明明已经开始执行子任务了  有没有方式发生重复执行同一个子任务的问题？',
    '界面太丑陋了，存在以下问题：\n1. 用户在此界面上 不知道怎么阅读 一脸茫然 不知所措！\n2. 界面没有突出重点 用户看不明白！\n3. 界面显示和操作都非常不人性化 不符合人的阅读习惯和使用习惯！',
  ]
  for (const message of messages) {
    assert.equal(isDiscussionOnly(message), true, message.slice(0, 20))
    assert.equal(triageTask(message).kind, 'simple', message.slice(0, 20))
  }
})

test('界面任务：明确要求设计/修复的仍然建计划', () => {
  for (const message of ['请设计一个全新的界面，支持 iPhone 和桌面。', '请修复界面显示不完整的问题，并跑测试。']) {
    assert.equal(isDiscussionOnly(message), false, message)
    assert.equal(triageTask(message).kind, 'complex', message)
  }
})
