// v9 计划层 + 判定层单测：拆解、原子性、依赖图、任务书、证据、计划状态、难易判定。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { checkAtomic, atomicityScore, suggestSplits } from '../lib/plan/atomicity.js'
import { detectTaskKind, splitExplicitList, splitOutline, templateDrafts, decomposeLocal, normalizeModelPayload, needsModelPlanning, draftToSubtask, shortenPaths } from '../lib/plan/decompose.js'
import { validateDependencies, topologicalOrder, readySubtasks, downstreamOf, detectsCycle } from '../lib/plan/graph.js'
import { buildSubtaskBrief, buildEvidenceInstruction, EVIDENCE_TEMPLATE, EVIDENCE_START, EVIDENCE_END } from '../lib/plan/brief.js'
import { parseEvidence, coverAcceptance, toEvidenceBlock, extractEvidenceBlock } from '../lib/plan/evidence.js'
import { createPlan, planProgress, summarizePlan, planFromFile, planToFile, setSubtaskState, refreshReady, nextReadyIds, isFinished } from '../lib/plan/plan.js'
import { ruleTriage } from '../lib/triage/rules.js'
import { assessAmbiguity, hasClarifyDirective } from '../lib/plan/ambiguity.js'
import { cleanTaskText, taskFingerprint } from '../lib/core/task-text.js'
import { classifyTask } from '../lib/triage/classify.js'
import { TriageCache } from '../lib/triage/cache.js'
import { failure } from '../lib/core/errors.js'

const complexTask = `请帮我完成一个完整的代码改造任务：
1. 读 src/engine.js，找出三处重复的状态判断
2. 把重复逻辑提取成一个函数
3. 补上单元测试并跑通`

function subtask(overrides = {}) {
  return {
    id: 'T1',
    title: '定位重复逻辑',
    goal: '读代码找出重复的状态判断。',
    inputs: ['任务原文：改造代码'],
    deliverable: '重复点清单',
    acceptance: [{ id: 'A1', text: '列出至少 3 处并给出文件:行号' }],
    quality: ['只读'],
    dependsOn: [],
    kind: 'analysis',
    readOnly: true,
    ...overrides,
  }
}

test('拆解：领域识别', () => {
  assert.equal(detectTaskKind('修复这个 bug 并跑单元测试'), 'code')
  assert.equal(detectTaskKind('把 csv 数据清洗后算指标'), 'data')
  assert.equal(detectTaskKind('写一份周报文档'), 'doc')
  assert.equal(detectTaskKind('分析一下这个方案的风险'), 'analysis')
  assert.equal(detectTaskKind('帮我看看'), 'mixed')
})

test('拆解：标题里的超长路径压成文件名（给人看，不是给机器看）', () => {
  assert.equal(shortenPaths('在 /Users/open/Documents/Stocks/workplan9-smoke/README.md 写入说明'), '在 README.md 写入说明')
  const listed = decomposeLocal('按两步完成：\n1. 在 /Users/open/Documents/Stocks/workplan9-smoke/README.md 写入说明\n2. 读取该文件确认存在')
  assert.ok(listed.subtasks.every((item) => !item.title.includes('/Users/')), listed.subtasks.map((i) => i.title).join(' | '))
  assert.equal(listed.strategy, 'explicit')
  assert.equal(listed.subtasks.length, 2)
  assert.deepEqual(listed.subtasks[1].dependsOn, ['T1'])
})

test('拆解：显式清单与大纲', () => {
  const list = splitExplicitList(complexTask)
  assert.equal(list.length, 3)
  assert.match(list[0], /读 src\/engine\.js/)
  const outline = splitOutline('一、现状\n先看事实。\n二、方案\n给出做法。\n三、验收\n怎么算过。')
  assert.equal(outline.length, 3)
  assert.equal(outline[0].title, '现状')
})

test('拆解：四种领域模板都必须是原子任务', () => {
  for (const kind of ['code', 'data', 'doc', 'analysis']) {
    const drafts = templateDrafts('把这件事做好', kind)
    const ids = drafts.map((_, index) => `T${index + 1}`)
    drafts.forEach((draft, index) => {
      const item = draftToSubtask(draft, index + 1, ids)
      const issues = checkAtomic(item, ids)
      assert.deepEqual(issues, [], `${kind} 模板 ${item.id} 不原子：${JSON.stringify(issues)}`)
    })
  }
})

test('拆解：本地策略零模型调用且产出可调度', () => {
  const listed = decomposeLocal(complexTask)
  assert.equal(listed.strategy, 'explicit')
  assert.equal(listed.subtasks.length, 3)
  assert.ok(topologicalOrder(listed.subtasks).ok)

  const templated = decomposeLocal('帮我把这个复杂项目整体梳理一遍，给出结论')
  assert.equal(templated.strategy, 'template')
  assert.equal(templated.subtasks.length, 3)
  assert.deepEqual(templated.subtasks[1].dependsOn, ['T1'])
  assert.deepEqual(templated.subtasks[2].dependsOn, ['T2'])
})

test('拆解：模型输出规范化（含依赖序号映射与不合规拦截）', () => {
  const payload = {
    intent: '改造代码',
    subtasks: [
      { title: '定位问题', goal: '找出重复逻辑。', inputs: ['src/engine.js'], deliverable: '清单', acceptance: ['列出 3 处'], quality: ['只读'], dependsOn: [], kind: 'analysis', readOnly: true },
      { title: '实施改动', goal: '提取公共函数。', inputs: ['上游清单'], deliverable: '代码改动', acceptance: ['测试通过'], quality: ['最小改动'], dependsOn: [1], kind: 'code', readOnly: false },
    ],
  }
  const result = normalizeModelPayload(payload, '改造代码')
  assert.equal(result.ok, true)
  assert.equal(result.value.subtasks.length, 2)
  assert.deepEqual(result.value.subtasks[1].dependsOn, ['T1'])

  const bad = normalizeModelPayload({ subtasks: [{ title: '做所有事', goal: '读代码并且改代码同时跑测试。', deliverable: '全部', acceptance: ['做完'], dependsOn: [] }] }, '改造')
  assert.equal(bad.ok, false)
  assert.equal(bad.error.code, 'DECOMPOSE_EMPTY')

  const nonAtomic = normalizeModelPayload({
    subtasks: [
      { title: '读代码并且改代码', goal: '先读再改。', deliverable: '改动', acceptance: ['能跑'], dependsOn: [] },
      { title: '跑测试', goal: '跑单元测试。', deliverable: '结果', acceptance: ['退出码 0'], dependsOn: [1] },
    ],
  }, '改造')
  assert.equal(nonAtomic.ok, false)
  assert.equal(nonAtomic.error.code, 'DECOMPOSE_NOT_ATOMIC')
})

test('拆解：什么时候值得花一次模型调用', () => {
  const local = decomposeLocal('短任务')
  assert.equal(needsModelPlanning('短任务', local), false)
  const long = `请把这份年度经营分析做完整：${'需要覆盖收入、成本、毛利、费用、现金流与风险提示等六个方面，并给出可执行的改进建议。'.repeat(6)}`
  const templated = decomposeLocal(long)
  assert.equal(templated.strategy, 'template')
  assert.equal(needsModelPlanning(long, templated), true)
  assert.equal(needsModelPlanning(complexTask, decomposeLocal(complexTask)), false)
})

test('原子性：并列词、超长、缺产物、依赖错误都能识别', () => {
  const issues = checkAtomic(subtask({ title: '读代码并且改代码', goal: '先读代码然后再改代码。', deliverable: '', dependsOn: ['T9'] }), ['T1'])
  const codes = new Set(issues.map((issue) => issue.code))
  assert.ok(codes.has('CONJUNCTION'))
  assert.ok(codes.has('NO_DELIVERABLE'))
  assert.ok(codes.has('UNKNOWN_DEPENDENCY'))
  assert.ok(atomicityScore(subtask({ title: '读代码并且改代码' })) < 100)
  assert.ok(suggestSplits('读代码并且修改代码；跑单元测试').length >= 2)
})

test('依赖图：排序、就绪集合、环路、下游传播', () => {
  const a = subtask({ id: 'T1' })
  const b = subtask({ id: 'T2', dependsOn: ['T1'] })
  const c = subtask({ id: 'T3', dependsOn: ['T2'] })
  assert.deepEqual(topologicalOrder([c, b, a]).value, ['T1', 'T2', 'T3'])
  const loop = [subtask({ id: 'T1', dependsOn: ['T2'] }), subtask({ id: 'T2', dependsOn: ['T1'] })]
  assert.equal(detectsCycle(loop), true)
  assert.equal(topologicalOrder(loop).ok, false)
  assert.ok(validateDependencies([subtask({ dependsOn: ['T9'] })]).some((item) => item.code === 'UNKNOWN_DEPENDENCY'))
  const records = {
    T1: { state: 'done' },
    T2: { state: 'pending' },
    T3: { state: 'pending' },
  }
  assert.deepEqual(readySubtasks([a, b, c], records).map((item) => item.id), ['T2'])
  assert.deepEqual(downstreamOf([a, b, c], 'T1'), ['T2', 'T3'])
})

test('任务书：含验收与证据模板，且不超预算', () => {
  const brief = buildSubtaskBrief(subtask(), { task: complexTask })
  assert.match(brief, /A1/)
  assert.match(brief, /WORKPLAN_EVIDENCE:START/)
  assert.match(brief, /只读/)
  assert.ok(brief.length < 4000)
  const short = buildSubtaskBrief(subtask(), { task: 'x'.repeat(5000) }, )
  assert.ok(short.length < 5000)
  assert.match(buildEvidenceInstruction(), /unverified/)
  assert.match(EVIDENCE_TEMPLATE, /acceptance/)
})

test('证据：解析、拒收、覆盖检查', () => {
  const block = `${EVIDENCE_START}\n${JSON.stringify({ status: 'done', summary: '做完了', acceptance: [{ id: 'A1', result: 'pass', evidence: 'tests 5/5 通过' }], artifacts: [{ kind: 'file', ref: 'out.md' }], question: '', options: [] })}\n${EVIDENCE_END}`
  assert.ok(extractEvidenceBlock(block))
  const parsed = parseEvidence(block)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.value.status, 'done')
  assert.equal(parsed.value.artifacts[0].ref, 'out.md')

  const noQuestion = parseEvidence(`${EVIDENCE_START}\n{"status":"blocked"}\n${EVIDENCE_END}`)
  assert.equal(noQuestion.ok, false)
  assert.equal(noQuestion.error.code, 'SUBTASK_BLOCKED')

  const emptyPass = parseEvidence(`${EVIDENCE_START}\n${JSON.stringify({ status: 'done', summary: 'x', acceptance: [{ id: 'A1', result: 'pass', evidence: '' }] })}\n${EVIDENCE_END}`)
  assert.equal(emptyPass.value.acceptance[0].result, 'unverified')

  const coverage = coverAcceptance(subtask(), parsed.value)
  assert.deepEqual(coverage.missing, [])
  assert.deepEqual(coverage.failed, [])
  const missing = coverAcceptance(subtask({ acceptance: [{ id: 'A1', text: 'x' }, { id: 'A2', text: 'y' }] }), parsed.value)
  assert.deepEqual(missing.missing, ['A2'])
  assert.match(toEvidenceBlock(parsed.value), /WORKPLAN_EVIDENCE:END/)
})

test('计划：创建、推进、摘要、读档', () => {
  const subtasks = decomposeLocal(complexTask).subtasks
  const plan = createPlan({ task: complexTask, intent: '改造代码', subtasks, triage: { kind: 'complex', confidence: 1, reason: '多步', source: 'rule' }, now: 1 })
  assert.equal(plan.records.T1.state, 'ready')
  assert.equal(plan.records.T2.state, 'pending')
  assert.deepEqual(nextReadyIds(plan), ['T1'])
  setSubtaskState(plan, 'T1', 'done')
  assert.equal(plan.records.T2.state, 'ready')
  assert.equal(planProgress(plan).done, 1)
  const summary = summarizePlan(plan)
  assert.match(summary, /进度 1\//)
  assert.ok(summary.length < 1200)

  const restored = planFromFile(JSON.parse(JSON.stringify(planToFile(plan))))
  assert.equal(restored.ok, true)
  assert.equal(restored.value.planId, plan.planId)
  assert.equal(restored.value.records.T1.state, 'done')

  assert.equal(planFromFile({ schemaVersion: 9 }).ok, false)
  assert.equal(planFromFile(null).ok, false)
  assert.equal(isFinished(plan), false)
})

test('难易判定：规则能覆盖明显简单与明显复杂', () => {
  assert.equal(ruleTriage('你好').kind, 'simple')
  assert.equal(ruleTriage('今天几号').kind, 'simple')
  assert.equal(ruleTriage('什么是复利').kind, 'simple')
  assert.equal(ruleTriage(complexTask).kind, 'complex')
  assert.equal(ruleTriage('帮我把上周的销售数据按地区整理一下，看看哪些区域明显偏低，给个初步判断就行'), null)
})

test('询问指令：规则描述句不算指令，"先问我再开始"要算', () => {
  const complaint = '此插件被你搞得逻辑混乱，用户自己又没有提出让你明确用户的复杂任务不清楚的地方，此插件自说自话问用户一堆问题！只有用户提出的复杂任务中写着明确要求你对本次复杂任务有不理解不明确的地方向用户询问，或者你在任何一个复杂任务中，发现有不清楚的地方需要先询问用户时，才询问，不是任何一个复杂任务都要你来询问用户！'
  assert.equal(hasClarifyDirective(complaint), false, '描述规则的句子不能被当成指令')
  assert.equal(assessAmbiguity(complaint).needsConfirm, false)

  assert.equal(hasClarifyDirective('对以上内容有任何不清楚的地方必须先询问用户得到用户明确答复后才能开始！'), true)
  assert.equal(hasClarifyDirective('如果有不清楚的地方，请先问我再开始。'), true)
  assert.equal(hasClarifyDirective('有不明白的请先向我确认。'), true)
})

test('任务清洗：剥掉 goal 外壳与引用链接，只留真正的任务内容', () => {
  const raw = '<goal_round>Objective: "@[三七互娱每日走势预测报告](dsh-session:abc123) 中国股票002555三七互娱今天直到12月31日走势如何？</goal_round>'
  const cleaned = cleanTaskText(raw)
  assert.doesNotMatch(cleaned, /goal_round|dsh-session|Objective/)
  assert.match(cleaned, /三七互娱/)
  // 链接标题里的"报告"不能被当成"已经说了交付物"
  const ambiguity = assessAmbiguity(cleanTaskText('@[三七互娱每日走势预测报告](dsh-session:abc) 看看这个怎么样'))
  assert.equal(ambiguity.needsConfirm, false)
  assert.ok(ambiguity.notes.some((item) => item.includes('交付')))
  assert.equal(taskFingerprint(raw), taskFingerprint(cleanTaskText(raw)))
})

test('歧义评估：信息不全或用户要求先确认 → 不得直接开工', () => {
  const sanya = '中国股票002555三七互娱今天直到12月31日，每个交易日具体走势如何？请将最终成果生成为精美报告，必须通俗易懂。对以上内容有任何不清楚的地方必须先询问用户得到用户明确答复后才能开始！'
  const a = assessAmbiguity(sanya)
  assert.equal(a.needsConfirm, true)
  assert.ok(a.reasons.some((item) => item.includes('确认')))
  assert.ok(a.questions.length >= 1)

  // 没有明确要求"先问"的预测任务：不拦截，只记备注
  const prediction = assessAmbiguity('中国股票002555三七互娱今天直到12月31日，每个交易日具体走势如何？请生成精美报告，必须通俗易懂。')
  assert.equal(prediction.needsConfirm, false)
  assert.ok(prediction.notes.some((item) => item.includes('数据')))

  const vague = assessAmbiguity('帮我优化一下这个方案')
  assert.equal(vague.needsConfirm, false)
  assert.ok(vague.notes.length >= 1)

  const clear = assessAmbiguity('在 /Users/open/Documents/Stocks/smoke/README.md 写一份 300 字说明，必须包含 9.0.0')
  assert.equal(clear.needsConfirm, false)

  const direct = assessAmbiguity('不用问，直接做：在 /tmp/a.md 写 100 字说明')
  assert.equal(direct.needsConfirm, false)
})

test('难易判定：短但"要东西"的消息也要判复杂（召回兜底）', () => {
  const verdict = ruleTriage('帮我写一份周报，总结这周的工作')
  assert.equal(verdict.kind, 'complex')
  assert.equal(ruleTriage('今天几号').kind, 'simple')
})

test('难易判定：纯提问句（问号结尾、无文件产物）→ 规则判简单，插件不参与', () => {
  const question = '那现在此插件底层源代码是如何实现分解复杂任务的？是通过用户指定的大模型和推理等级执行分解工作的吗？'
  const verdict = ruleTriage(question)
  assert.equal(verdict.kind, 'simple')
  assert.match(verdict.reason, /提问句/)
  // 同样结尾是问号，但只要要求产出文件，就不能当纯提问
  const withFile = '帮我写一份 300 字的说明文档，要求文件真实存在，可以吗？'
  const verdict2 = ruleTriage(withFile)
  assert.notEqual(verdict2 && verdict2.kind, 'simple')
})

test('难易判定：长需求 + 硬性要求 + 问句 → 规则直接判复杂（零模型调用）', () => {
  const text = '中国股票002555三七互娱今天直到12月31日，每个交易日具体走势如何？请将最终成果生成为精美且非常便于读者在iPhone上阅读的报告，报告中的每一句话必须通俗易懂地向用户解释明白！对以上内容有任何不清楚的地方必须先询问用户得到用户明确答复后才能开始！'
  const verdict = ruleTriage(text)
  assert.equal(verdict.kind, 'complex')
  assert.equal(verdict.source, 'rule')
})

test('难易判定：判定模型不可用时，长文本按复杂、短文本按简单', async () => {
  // 规则拿不准（null）且足够长：模型不可用时应按复杂处理，而不是静默跳过
  const longText = '昨天下午我们在会议室讨论了最近一段时间的整体情况，大家轮流说了各自的观察，气氛比较平和，没有出现明显的分歧，记录也已经归档保存，后面还会继续保持这种沟通的节奏，看看接下来会不会有新的变化，如果有的话再一起商量怎么处理，目前来看一切正常，没有必要做大的调整。'
  assert.equal(ruleTriage(longText), null, '这段文本必须让规则拿不准，才能测到兜底分支')
  const brokenModel = { callModel: async () => ({ ok: false, error: failure('MODEL_TIMEOUT', 'x') }), modelKey: 'p/m' }
  const longVerdict = await classifyTask(longText, brokenModel)
  assert.equal(longVerdict.kind, 'complex')
  assert.match(longVerdict.reason, /长文本/)

  const shortVerdict = await classifyTask('看看这个', brokenModel)
  assert.equal(shortVerdict.kind, 'simple')
})

test('难易判定：模型介入、缓存复用、模型失败按简单处理', async () => {
  const text = '帮我把上周的销售数据按地区整理一下，看看哪些区域明显偏低，给个初步判断就行'
  assert.equal(ruleTriage(text), null)
  const cache = new TriageCache({ file: null, now: () => 0 })
  let calls = 0
  const deps = {
    cache,
    modelKey: 'p/m',
    callModel: async () => {
      calls += 1
      return { ok: true, text: '{"kind":"complex","confidence":0.8,"reason":"需要取数分析"}' }
    },
  }
  const first = await classifyTask(text, deps)
  assert.equal(first.kind, 'complex')
  assert.equal(first.source, 'model')
  const second = await classifyTask(text, deps)
  assert.equal(second.source, 'cache')
  assert.equal(calls, 1)

  const broken = await classifyTask('帮我整理一份关于新能源汽车行业的材料，看看有哪些值得关注的地方，给个初步判断', {
    callModel: async () => ({ ok: false, error: failure('MODEL_TIMEOUT', 'x') }),
    modelKey: 'p/m',
  })
  assert.equal(broken.kind, 'simple')
  assert.match(broken.reason, /按简单处理/)
})
