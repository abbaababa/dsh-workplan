// 9.1.0 澄清与判定测试（第二次全量重写）：选择题协议、无选项拒收、多选、
// 兜底带选项、答案按顺序拼回、解析失败不编造、硬闸门、判定缓存、难易规则与意图校验。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  DEFAULT_FALLBACK_OPTIONS, QUESTIONS_INSTRUCTION, askClarification, generateQuestions,
  isValidAskQuestion, parseQuestionsPayload, spliceAnswers, toAskQuestions,
} from '../lib/plan/ask.js'
import {
  assessAmbiguity, directExecuteRequested, fallbackQuestions, hasClarifyDirective, isMetaAboutPlugin,
} from '../lib/plan/ambiguity.js'
import { hasWorkSignal, isQuestionOnly, normalizeTaskText, ruleTriage } from '../lib/triage/rules.js'
import { ASSESS_INSTRUCTION, assessTask, classifyTask, parseAssessmentPayload } from '../lib/triage/classify.js'
import { CACHE_VERSION, RULES_VERSION, TriageCache } from '../lib/triage/cache.js'
import { INTENT_INSTRUCTION, classifyIntent, parseIntentPayload, validateQuestions } from '../lib/triage/intent.js'
import { failure } from '../lib/core/errors.js'

const TASK = '帮我做一份三七互娱2026年12月11日至12月31日的走势报告，必须通俗易懂，不清楚先问我。'
const HOUR = 60 * 60 * 1000

function assertClickable(question, label = '问题') {
  assert.ok(Array.isArray(question.options), `${label}必须有 options 数组`)
  assert.ok(
    question.options.length >= 2 && question.options.length <= 4,
    `${label}的选项数量必须是 2-4 个，实际 ${question.options.length}`,
  )
  for (const option of question.options) {
    assert.equal(typeof option, 'string')
    assert.ok(option.trim().length > 0, `${label}的选项不能是空字符串`)
    assert.ok(option.length <= 30, `${label}的选项太长：${option}`)
  }
  if (question.recommended !== undefined) {
    assert.ok(Number.isInteger(question.recommended))
    assert.ok(question.recommended >= 0 && question.recommended < question.options.length, '推荐项下标必须落在选项范围内')
  }
  assert.equal(typeof question.multiSelect, 'boolean')
}

test('选择题协议：2-4 个可点选选项 + recommended + multiSelect 全部保留', () => {
  const parsed = parseQuestionsPayload(
    JSON.stringify({
      questions: [
        {
          header: '口径',
          question: '未来这段您希望怎么处理？',
          options: ['情景推演', '只讲已发生事实', '两者都要'],
          recommended: 2,
          multiSelect: true,
        },
      ],
    }),
    TASK,
  )
  assert.equal(parsed.length, 1)
  assert.deepEqual(parsed[0].options, ['情景推演', '只讲已发生事实', '两者都要'])
  assert.equal(parsed[0].recommended, 2)
  assert.equal(parsed[0].multiSelect, true)
  assert.equal(parsed[0].header, '口径')
  assertClickable(parsed[0])

  // 选项也可以写成 {label} 对象；推荐项越界要收回范围内，选项超过 4 个要截断
  const loud = parseQuestionsPayload(
    JSON.stringify({
      questions: [
        {
          question: '报告需要包含哪些内容？',
          options: [{ label: '历史事实' }, { label: '概率情景' }, { label: '公司基本面' }, { label: '行业对比' }, { label: '多余项' }],
          recommended: 9,
        },
      ],
    }),
    TASK,
  )
  assert.equal(loud.length, 1)
  assert.equal(loud[0].options.length, 4)
  assert.equal(loud[0].recommended, 3)
  assert.match(QUESTIONS_INSTRUCTION, /options/)
  assert.match(QUESTIONS_INSTRUCTION, /2-4/)
  assert.match(QUESTIONS_INSTRUCTION, /推荐/)
})

test('无选项/单选项的问题一律拒收，绝不退化成填空题', () => {
  // 只有问题、没有 options
  assert.deepEqual(parseQuestionsPayload(JSON.stringify({ questions: [{ question: '您希望怎么处理未来走势？' }] }), TASK), [])
  // 只有一个选项
  assert.deepEqual(
    parseQuestionsPayload(JSON.stringify({ questions: [{ question: '您希望怎么处理未来走势？', options: ['A'] }] }), TASK),
    [],
  )
  // 旧版纯字符串问题（没有选项）：同样拒收，不再代填通用选项冒充"模型生成的选项"
  assert.deepEqual(parseQuestionsPayload(JSON.stringify({ questions: ['这份报告要覆盖哪几天的数据？'] }), TASK), [])
  // 空话问题 / 是否题
  assert.deepEqual(
    parseQuestionsPayload(JSON.stringify({ questions: [{ question: '哪些地方需要我确认？', options: ['A', 'B'] }] }), TASK),
    [],
  )
  assert.deepEqual(
    parseQuestionsPayload(JSON.stringify({ questions: [{ question: '可以吗？', options: ['A', 'B'] }] }), TASK),
    [],
  )
  // 形状校验：没有选项的 AskQuestion 不合法
  assert.equal(isValidAskQuestion({ question: '您希望怎么处理未来走势？' }), false)
  assert.equal(isValidAskQuestion({ question: '您希望怎么处理未来走势？', options: ['A', 'B'], recommended: 0 }), true)
})

test('兜底问题也带可点选选项：硬闸门触发时每个问题都能点', () => {
  const ambiguity = assessAmbiguity(TASK)
  assert.equal(ambiguity.needsConfirm, true)
  assert.ok(ambiguity.reasons.some((item) => item.includes('先问') || item.includes('确认')))
  assert.equal(ambiguity.askQuestions.length, ambiguity.questions.length)
  assert.ok(ambiguity.askQuestions.length >= 2, '兜底也要给出足够回答的问题')
  for (const question of ambiguity.askQuestions) assertClickable(question, '兜底问题')
  assert.deepEqual(
    ambiguity.askQuestions.map((item) => item.question),
    ambiguity.questions,
  )

  // 只有问题文字（字符串）的兜底路径：也必须补成可点选选项
  const list = toAskQuestions(ambiguity.questions)
  assert.equal(list.length, ambiguity.questions.length)
  for (const question of list) assertClickable(question, '兜底字符串问题')
  assert.deepEqual(list[0].options, [...DEFAULT_FALLBACK_OPTIONS])

  // fallbackQuestions 每次返回副本，改副本不影响下一次
  const first = fallbackQuestions()
  first[0].options[0] = '被改坏'
  assert.notEqual(fallbackQuestions()[0].options[0], '被改坏')
})

test('多选：多个选项可同时成立时 multiSelect=true，回答按顿号拼接', async () => {
  const parsed = parseQuestionsPayload(
    JSON.stringify({
      questions: [
        {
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

  let captured = null
  let askCalls = 0
  const ctx = {
    get: (key) =>
      key === 'userQuestions'
        ? {
            ask: async (request) => {
              captured = request
              askCalls += 1
              return {
                answers: [
                  { id: 'q1', selected: ['两者都要（推荐）'] },
                  { id: 'q2', selected: ['历史事实', '概率情景'] },
                ],
              }
            },
          }
        : undefined,
  }
  const outcome = await askClarification({
    ctx,
    agent: { id: 'a1' },
    questions: [
      { question: '未来这段您希望怎么处理？', options: ['情景推演', '两者都要'], recommended: 1 },
      { question: '报告需要包含哪些内容？', options: ['历史事实', '概率情景', '公司基本面'], multiSelect: true },
    ],
  })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.reason, 'answered')
  assert.equal(askCalls, 1, '一次澄清只发一组问题，不重复问')
  assert.equal(outcome.answers[0], '两者都要', '推荐标记必须剥掉，只留选项文字')
  assert.equal(outcome.answers[1], '历史事实、概率情景', '多选要按顿号拼接')
  assert.equal(captured.questions[0].multiSelect, false)
  assert.equal(captured.questions[1].multiSelect, true)
  assert.match(captured.questions[0].options[1].label, /推荐/)
})

test('回答按原题顺序拼回任务，未回答显式标注，原文一个字不动', () => {
  const merged = spliceAnswers(
    TASK,
    [{ question: '覆盖哪几天？', options: ['A', 'B'] }, '要不要三种情景？'],
    ['12月11日至31日', ''],
  )
  assert.ok(merged.startsWith(TASK), '用户原始任务必须原样保留在开头')
  assert.match(merged, /【用户补充确认】/)
  assert.match(merged, /Q1: 覆盖哪几天？\nA1: 12月11日至31日/)
  assert.match(merged, /Q2: 要不要三种情景？\nA2: （未回答）/)
  assert.equal(spliceAnswers(TASK, [], []), TASK, '没有问题就不该追加空块')
})

test('解析失败不编造：非 JSON/无合格问题 → fallback 且零问题；重出一次仍不行就放弃', async () => {
  const bad = await generateQuestions({ task: TASK, callModel: async () => ({ ok: true, text: '我不是 JSON' }) })
  assert.equal(bad.source, 'fallback')
  assert.deepEqual(bad.questions, [])

  const noOptions = await generateQuestions({
    task: TASK,
    callModel: async () => ({ ok: true, text: JSON.stringify({ questions: [{ question: '您希望怎么处理未来走势？' }] }) }),
  })
  assert.equal(noOptions.source, 'fallback', '没有选项的问题不能算成功')

  let calls = 0
  const retried = await generateQuestions({
    task: TASK,
    callModel: async () => {
      calls += 1
      if (calls === 1) return { ok: true, text: '{"questions":[{"question":"您希望怎么处理未来走势？"}]}' }
      return {
        ok: true,
        text: JSON.stringify({
          questions: [{ question: '未来这段您希望怎么处理？', options: ['情景推演', '两者都要'], recommended: 0 }],
        }),
      }
    },
  })
  assert.equal(retried.source, 'model')
  assert.equal(retried.questions.length, 1)
  assert.equal(calls, 2, '只允许重出一次')

  assert.equal(parseAssessmentPayload('完全不是 JSON'), null)
  // 模型调用失败：不会凭空造出"复杂/要问"以外的结论
  const failed = await generateQuestions({
    task: TASK,
    callModel: async () => ({ ok: false, error: failure('MODEL_TIMEOUT', 'x') }),
  })
  assert.equal(failed.source, 'fallback')
  assert.deepEqual(failed.questions, [])
})

test('硬闸门：用户写了"不清楚先问"，模型说不用问也必须问，且问题带选项', async () => {
  const vetoed = await assessTask(TASK, {
    modelKey: 'p/m',
    callModel: async () => ({ ok: true, text: '{"complex":false,"ask":false,"reason":"很简单，不用问"}' }),
  })
  assert.equal(vetoed.intent.kind, 'ask', '模型无权否决用户的"先问"要求')
  assert.equal(vetoed.triage.kind, 'complex', '要提问就说明这是需要建计划的任务')
  // 模型明确否决"提问"时不代填假问题：交给 service 再调一次「专门出题」生成带选项问题；
  // 若模型仍不出题，service 才用带选项的兜底题（见 v91-service 的"先问再做"用例）。
  for (const question of vetoed.questions) assertClickable(question, '硬闸门兜底问题')
  assert.match(vetoed.intent.reason, /先问|闸门/)

  const answered = await assessTask(TASK, {
    modelKey: 'p/m',
    callModel: async () => ({
      ok: true,
      text: JSON.stringify({
        complex: true,
        ask: true,
        questions: [{ question: '未来这段您希望怎么处理？', options: ['情景推演', '两者都要'], recommended: 1, multiSelect: true }],
        reason: '缺口径',
      }),
    }),
  })
  assert.equal(answered.source, 'model')
  assert.equal(answered.intent.kind, 'ask')
  assert.equal(answered.questions.length, 1)
  assert.equal(answered.questions[0].recommended, 1)
  assert.equal(answered.questions[0].multiSelect, true)
  assert.match(ASSESS_INSTRUCTION, /先问/)
  assert.match(ASSESS_INSTRUCTION, /2-4/)

  // 模型不可用：兜底问题同样带选项，来源如实标注 fallback（不自动执行）
  const offline = await assessTask(TASK, {
    modelKey: 'p/m',
    callModel: async () => ({ ok: false, error: failure('MODEL_UNAVAILABLE', 'down') }),
  })
  assert.equal(offline.source, 'fallback')
  assert.equal(offline.intent.kind, 'ask')
  assert.ok(offline.questions.length >= 2)
  for (const question of offline.questions) assertClickable(question, '离线兜底问题')
})

test('判定缓存：键含规则版本+模型，命中不重复调模型，坏条目与旧版本一律丢弃', async () => {
  assert.ok(CACHE_VERSION > 0)
  assert.ok(RULES_VERSION > 0)

  const cache = new TriageCache({ file: null, now: () => 1_000 })
  let calls = 0
  const deps = {
    cache,
    modelKey: 'p/m',
    callModel: async () => {
      calls += 1
      return {
        ok: true,
        text: JSON.stringify({ complex: true, ask: false, reason: '多步骤任务' }),
      }
    },
  }
  const first = await assessTask(TASK, deps)
  const second = await assessTask(TASK, deps)
  assert.equal(first.source, 'model')
  assert.equal(second.source, 'cache')
  assert.equal(calls, 1, '同一文本+同一模型只能调一次模型')
  assert.equal(second.triage.source, 'cache')

  // 换模型 → 键不同 → 必须重新判定
  const otherModel = new TriageCache({ file: null, now: () => 1_000 })
  const byModel = await assessTask(TASK, { cache: otherModel, modelKey: 'p/other', callModel: deps.callModel })
  assert.equal(byModel.source, 'model')
  assert.equal(otherModel.size, 1)

  // TTL 到期
  let now = 10_000
  const ttlCache = new TriageCache({ file: null, now: () => now })
  ttlCache.set('k', {
    triage: { kind: 'complex', confidence: 0.8, reason: 'r', source: 'model' },
    intent: { kind: 'clear', questions: [], reason: 'r', source: 'model' },
    questions: [],
  })
  assert.ok(ttlCache.get('k'))
  now += 25 * HOUR
  assert.equal(ttlCache.get('k'), null, '超过 24 小时的结论不能再用')

  // 文件加载：一条好、若干条坏 → 只留好的
  const dir = mkdtempSync(join(tmpdir(), 'wp-ask-cache-'))
  const file = join(dir, 'cache.json')
  const goodResult = {
    triage: { kind: 'complex', confidence: 0.8, reason: 'r', source: 'model' },
    intent: { kind: 'clear', questions: [], reason: 'r', source: 'model' },
    questions: [],
  }
  writeFileSync(
    file,
    JSON.stringify({
      version: CACHE_VERSION,
      rulesVersion: RULES_VERSION,
      entries: [
        { key: 'good', createdAt: 1_000, result: goodResult },
        { key: 'bad-triage', createdAt: 1_000, result: { triage: { kind: 'nope' } } },
        {
          key: 'bad-question',
          createdAt: 1_000,
          result: {
            triage: goodResult.triage,
            intent: { kind: 'ask', questions: ['q'], reason: 'r', source: 'model' },
            questions: [{ question: '未来这段您希望怎么处理？' }],
          },
        },
        { key: '', createdAt: 1_000, result: goodResult },
      ],
    }),
  )
  const loaded = new TriageCache({ file, now: () => 2_000 })
  assert.equal(loaded.size, 1, '形状不对的条目必须当场丢弃')
  assert.ok(loaded.get('good'))
  assert.equal(loaded.get('bad-triage'), null)
  assert.equal(loaded.get('bad-question'), null)

  // 旧格式（版本 10 / 规则版本 2）：整份忽略，不拿旧结论当真
  const oldFile = join(dir, 'old.json')
  writeFileSync(
    oldFile,
    JSON.stringify({ version: 10, rulesVersion: 2, entries: [{ key: 'x', createdAt: 1_000, result: goodResult }] }),
  )
  assert.equal(new TriageCache({ file: oldFile, now: () => 2_000 }).size, 0)
})

test('规则：明显简单/明显复杂能定案，拿不准必须返回 null', () => {
  assert.equal(ruleTriage('你好').kind, 'simple')
  assert.equal(ruleTriage('今天几号').kind, 'simple')
  assert.equal(ruleTriage('什么是复利').kind, 'simple')
  assert.equal(isQuestionOnly('现在几点了？'), true)
  assert.equal(hasWorkSignal('你好'), false)
  assert.equal(hasWorkSignal('帮我把上周的销售数据按地区整理一下'), true)

  const clearTask = '请把 /Users/open/Documents/Stocks/data.csv 里的数据按地区汇总，生成一份报告和图表，并给出改进建议'
  assert.equal(ruleTriage(clearTask).kind, 'complex')

  // 有点活儿但结构不足：规则不许猜，交给模型
  assert.equal(ruleTriage('帮我把上周的销售数据按地区整理一下，看看哪些区域明显偏低，给个初步判断就行'), null)
  // 长闲聊：不能因为"长"就判复杂
  const chitchat =
    '昨天下午我们在会议室讨论了最近一段时间的整体情况，大家轮流说了各自的观察，气氛比较平和，没有出现明显的分歧，记录也已经归档保存，后面还会继续保持这种沟通的节奏，看看接下来会不会有新的变化，如果有的话再一起商量怎么处理，目前来看一切正常，没有必要做大的调整。'
  assert.equal(ruleTriage(chitchat), null)
  assert.equal(normalizeTaskText('  a\r\n\r\n\r\nb  '), 'a\n\nb')
})

test('询问指令：规则描述/抱怨不算指令，"先问再开始"算；"直接做"不拦', () => {
  const complaint =
    '此插件被你搞得逻辑混乱，用户自己又没有提出让你明确用户的复杂任务不清楚的地方，此插件自说自话问用户一堆问题！只有用户提出的复杂任务中写着明确要求你对本次复杂任务有不理解不明确的地方向用户询问，或者你在任何一个复杂任务中，发现有不清楚的地方需要先询问用户时，才询问，不是任何一个复杂任务都要你来询问用户！'
  assert.equal(hasClarifyDirective(complaint), false, '描述规则/抱怨的句子不是对本次任务的指令')
  assert.equal(assessAmbiguity(complaint).needsConfirm, false)
  assert.equal(isMetaAboutPlugin(complaint), true)

  assert.equal(hasClarifyDirective('对以上内容有任何不清楚的地方必须先询问用户得到用户明确答复后才能开始！'), true)
  assert.equal(hasClarifyDirective('如果有不清楚的地方，请先问我再开始。'), true)
  assert.equal(hasClarifyDirective('有不明白的请先向我确认。'), true)
  assert.equal(hasClarifyDirective('不清楚先问我'), true)

  assert.equal(hasClarifyDirective('不用问，直接做：在 /tmp/a.md 写 100 字说明'), false)
  assert.equal(directExecuteRequested('不用问，直接做：在 /tmp/a.md 写 100 字说明'), true)
  assert.equal(assessAmbiguity('不用问，直接做：在 /tmp/a.md 写 100 字说明').needsConfirm, false)
  // 又说"直接做"又说"先问我"：以"先问"为准
  assert.equal(hasClarifyDirective('不要直接做，先问我再开始'), true)
  assert.equal(directExecuteRequested('不要直接做，先问我再开始'), false)

  // 只是提到插件、并非抱怨：仍然是任务
  assert.equal(isMetaAboutPlugin('帮我写一份这个插件的使用说明'), false)
})

test('意图：只认合法 kind，空话/是否题被过滤，模型失败如实标 fallback', async () => {
  const ask = parseIntentPayload('{"kind":"ask","questions":["用什么数据？"],"reason":"缺口径"}')
  assert.equal(ask.kind, 'ask')
  assert.deepEqual(ask.questions, ['用什么数据？'])
  assert.equal(parseIntentPayload('{"kind":"meta","reason":"在讨论插件"}').kind, 'meta')
  assert.equal(parseIntentPayload('{"kind":"clear","reason":"信息足够"}').kind, 'clear')
  assert.equal(parseIntentPayload('完全不是 JSON'), null)
  assert.equal(parseIntentPayload('{"kind":"whatever"}'), null)

  const accepted = validateQuestions(
    ['用什么数据？', '这份报告要覆盖哪几天的数据？', '哪些地方需要我确认？', '可以吗？'],
    TASK,
  )
  assert.deepEqual(accepted, ['这份报告要覆盖哪几天的数据？'])
  assert.match(INTENT_INSTRUCTION, /questions 只在 ask 时填写/)

  const model = await classifyIntent(TASK, {
    callModel: async () => ({ ok: true, text: '{"kind":"ask","questions":["这份报告要覆盖哪几天的数据？"],"reason":"缺口径"}' }),
  })
  assert.equal(model.kind, 'ask')
  assert.equal(model.source, 'model')

  const fallback = await classifyIntent(TASK, {
    callModel: async () => ({ ok: false, error: failure('MODEL_TIMEOUT', 'x') }),
    fallback: () => ({ kind: 'clear', questions: [], reason: '模型不可用', source: 'model' }),
  })
  assert.equal(fallback.source, 'fallback', '降级必须写出来，不能假装是模型结论')
})

test('提问卡片：选项原样交给宿主，未回答不编造，取消立即返回', async () => {
  let captured = null
  const ctx = {
    get: (key) =>
      key === 'userQuestions'
        ? {
            ask: async (request) => {
              captured = request
              return { answers: [{ id: 'q1', selected: [], custom: '12月11日至31日' }] }
            },
          }
        : undefined,
  }
  const outcome = await askClarification({
    ctx,
    agent: { id: 'a1' },
    questions: [{ question: '这份报告要覆盖哪几天的数据？', header: '时间范围', options: ['12月11日至31日', '只做今天'] }],
  })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.answers[0], '12月11日至31日')
  assert.equal(captured.questions[0].header, '时间范围')
  assert.equal(captured.questions[0].options.length, 2)
  assert.ok(captured.questions[0].options.every((item) => typeof item.label === 'string'))

  const unavailable = await askClarification({
    ctx: { get: () => undefined },
    agent: {},
    questions: [{ question: '这份报告要覆盖哪几天的数据？', options: ['A', 'B'] }],
  })
  assert.deepEqual(unavailable, { ok: false, answers: [], reason: 'unavailable' })

  const controller = new AbortController()
  controller.abort()
  const cancelled = await askClarification({
    ctx,
    agent: {},
    questions: [{ question: '这份报告要覆盖哪几天的数据？', options: ['A', 'B'] }],
    signal: controller.signal,
  })
  assert.deepEqual(cancelled, { ok: false, answers: [], reason: 'cancelled' })

  const empty = await askClarification({ ctx, agent: {}, questions: [] })
  assert.deepEqual(empty, { ok: false, answers: [], reason: 'unavailable' })
})

test('classifyTask 兼容入口：规则结论直接返回，模型不可用时如实标 fallback 不伪装简单', async () => {
  const simple = await classifyTask('你好')
  assert.equal(simple.kind, 'simple')
  assert.equal(simple.source, 'rule')

  const offline = await classifyTask(TASK, {
    modelKey: 'p/m',
    callModel: async () => ({ ok: false, error: failure('MODEL_TIMEOUT', 'x') }),
  })
  assert.equal(offline.source, 'fallback')
  assert.equal(offline.kind, 'complex', '模型不可用不等于任务简单')
})
