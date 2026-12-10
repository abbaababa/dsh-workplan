// 9.1.1 澄清协议测试：选择题（不是填空题）、问题校验、答案拼回
import test from 'node:test'
import assert from 'node:assert/strict'

import { parseQuestionsPayload, generateQuestions, askClarification, toAskQuestions, spliceAnswers, QUESTIONS_INSTRUCTION } from '../lib/plan/ask.js'

const TASK = '帮我做一份三七互娱2026年12月11日至12月31日的走势报告，必须通俗易懂，不清楚先问我。'

test('模型问题必须带可点选选项；填空题格式会被拒绝', () => {
  const withOptions = parseQuestionsPayload(
    JSON.stringify({ questions: [{ header: '预测口径', question: '未来这段您希望怎么处理？', options: ['情景推演（推荐）', '只讲已发生事实', '两者都要'], recommended: 0 }] }),
    TASK,
  )
  assert.equal(withOptions.length, 1)
  assert.equal(withOptions[0].options.length, 3)
  assert.equal(withOptions[0].recommended, 0)

  const fillBlank = parseQuestionsPayload(JSON.stringify({ questions: [{ question: '您希望怎么处理未来走势？' }] }), TASK)
  assert.equal(fillBlank.length, 0, '没有选项的问题不该通过（否则又变成填空题）')

  const meta = parseQuestionsPayload(JSON.stringify({ questions: [{ question: '哪些地方需要我确认？', options: ['A', 'B'] }] }), TASK)
  assert.equal(meta.length, 0, '空话问题必须被拒')
})

test('旧版纯文本问题会补上选项，用户仍然不用手打', () => {
  const parsed = parseQuestionsPayload(JSON.stringify({ questions: ['这份报告要覆盖哪几天的数据？'] }), TASK)
  assert.equal(parsed.length, 1)
  assert.ok(parsed[0].options.length >= 2)
})

test('问题提示词写清"必须给选项、推荐项、不许是否题"', () => {
  assert.match(QUESTIONS_INSTRUCTION, /options/)
  assert.match(QUESTIONS_INSTRUCTION, /2-4/)
  assert.match(QUESTIONS_INSTRUCTION, /推荐/)
})

test('发给宿主的卡片真的带选项与推荐标记', async () => {
  let captured = null
  const ctx = {
    get: (key) =>
      key === 'userQuestions'
        ? {
            ask: async (request) => {
              captured = request
              return { answers: [{ id: 'q1', selected: ['两者都要（推荐）'] }] }
            },
          }
        : undefined,
  }
  const outcome = await askClarification({
    ctx,
    agent: { id: 'a1', session: { id: 's1' } },
    questions: [{ question: '未来这段您希望怎么处理？', options: ['情景推演', '两者都要'], recommended: 1 }],
  })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.answers[0], '两者都要', '推荐标记要剥掉，只留选项文字')
  assert.equal(captured.questions[0].options.length, 2)
  assert.match(captured.questions[0].options[1].label, /推荐/)
})

test('兜底问题也带选项（toAskQuestions）', () => {
  const list = toAskQuestions(['这次最终要交付成什么形式（文件 / 网页 / 表格 / 直接答复）？'])
  assert.equal(list.length, 1)
  assert.ok(list[0].options.length >= 2)
})

test('回答按原问题顺序拼回任务，空答案显式标注', () => {
  const merged = spliceAnswers(TASK, [{ question: '覆盖哪几天？', options: ['A', 'B'] }, '要不要三种情景？'], ['12月11日至31日', ''])
  assert.match(merged, /【用户补充确认】/)
  assert.match(merged, /Q1: 覆盖哪几天？\nA1: 12月11日至31日/)
  assert.match(merged, /Q2: 要不要三种情景？\nA2: （未回答）/)
})

test('模型不出题时如实返回 fallback，不编造问题', async () => {
  const generated = await generateQuestions({
    task: TASK,
    callModel: async () => ({ ok: true, text: '我不是 JSON' }),
  })
  assert.equal(generated.source, 'fallback')
  assert.equal(generated.questions.length, 0)
})
test('可多选的问题：模型标记 multiSelect 后，选项卡片允许同时选（不再逼用户二选一）', () => {
  const parsed = parseQuestionsPayload(
    JSON.stringify({
      questions: [
        {
          header: '口径',
          question: '报告需要包含哪些内容？',
          options: ['历史事实', '概率情景', '公司基本面'],
          recommended: 0,
          multiSelect: true,
        },
      ],
    }),
    TASK,
  )
  assert.equal(parsed.length, 1)
  assert.equal(parsed[0].multiSelect, true)
})
