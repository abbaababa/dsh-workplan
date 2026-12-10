// 9.1.0 计划层测试（第二次全量重写）：拆解、原子性、覆盖对账、证据协议、任务书。
// 只测 plan/{atomicity,decompose,evidence,brief}.ts 四个模块的对外行为，
// 再加一条"序列化往返"兜底（子任务与证据块 JSON 往返后必须完全一致）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  checkAtomic,
  checkSubtasks,
  atomicityScore,
  suggestSplits,
  isFileDeliverable,
  TITLE_MAX,
  MAX_SUBTASKS,
} from '../lib/plan/atomicity.js'
import {
  detectTaskKind,
  splitExplicitList,
  splitOutline,
  templateDrafts,
  draftToSubtask,
  buildSubtasks,
  decomposeLocal,
  needsModelPlanning,
  normalizeModelPayload,
  PLANNER_INSTRUCTION,
  plannerPrompt,
  shortenPaths,
  coverageGaps,
  subtaskErrors,
} from '../lib/plan/decompose.js'
import {
  parseEvidence,
  toEvidenceBlock,
  extractEvidenceBlock,
  coverAcceptance,
  cleanPathRef,
  EVIDENCE_START,
  EVIDENCE_END,
} from '../lib/plan/evidence.js'
import {
  buildSubtaskBrief,
  buildEvidenceInstruction,
  EVIDENCE_TEMPLATE,
  buildSessionNotice,
  DEFAULT_BRIEF_TOKENS,
} from '../lib/plan/brief.js'
import { createPlan, planToFile, planFromFile } from '../lib/plan/plan.js'
import {
  planProgress,
  isFinished,
  isSuccessful,
  hasBlocked,
  setSubtaskState,
  refreshReady,
  nextReadyIds,
  summarizePlan,
} from '../lib/plan/plan.js'
import {
  topologicalOrder,
  validateDependencies,
  readySubtasks,
  downstreamOf,
  markWaitingDownstream,
} from '../lib/plan/graph.js'
import { estimateTokens } from '../lib/core/text.js'

const complexTask = `1. 读 src/engine.js 找出重复逻辑
2. 把重复逻辑提取成一个函数
3. 补上单元测试并跑通`

function subtask(overrides = {}) {
  return {
    id: 'T1',
    title: '定位重复逻辑',
    goal: '读代码找出重复的状态判断。',
    inputs: [],
    deliverable: '重复点清单',
    acceptance: [{ id: 'A1', text: '列出至少 3 处并给出文件:行号' }],
    quality: ['只读'],
    dependsOn: [],
    kind: 'analysis',
    readOnly: true,
    nonce: 'NONCE1',
    workload: 'small',
    ...overrides,
  }
}

function errorsOf(issues) {
  return issues.filter((issue) => issue.severity === 'error')
}

function report(overrides = {}) {
  return {
    status: 'done',
    summary: '写完了',
    acceptance: [{ id: 'A1', criterion: '文件存在', result: 'pass', evidence: 'out.md 已写入 12 字节' }],
    artifacts: [{ kind: 'file', ref: 'out.md', bytes: 12, sha256: null }],
    commands: [{ cmd: 'wc -l out.md', exit: 0, source: 'self', output: '1 out.md' }],
    question: null,
    options: [],
    ...overrides,
  }
}

// ① 领域识别与路径压缩 --------------------------------------------------------

test('领域识别：单一领域才定类，信号打架就是 mixed；绝对路径压成文件名', () => {
  assert.equal(detectTaskKind('修复这个 bug 并跑单元测试'), 'code')
  assert.equal(detectTaskKind('把 csv 数据清洗后算指标'), 'data')
  assert.equal(detectTaskKind('写一份周报文档'), 'doc')
  assert.equal(detectTaskKind('分析一下这个方案的风险'), 'analysis')
  assert.equal(detectTaskKind('帮我看看'), 'mixed')
  // 代码与文档信号一样强 → 不硬猜
  assert.equal(detectTaskKind('分析代码改动并写文档'), 'mixed')

  assert.equal(shortenPaths('在 /Users/open/Documents/Stocks/workplan9-smoke/README.md 写入说明'), '在 README.md 写入说明')
  assert.equal(shortenPaths('/Users/open/Documents/Stocks/workplan9-smoke/out/report.md'), 'report.md')
  assert.equal(shortenPaths('  多   空格  '), '多 空格')
})

// ② 显式清单 ----------------------------------------------------------------

test('显式清单：只把动作行当步骤，纯约束清单不算步骤', () => {
  const list = splitExplicitList(complexTask)
  assert.equal(list.length, 3)
  assert.match(list[0] ?? '', /读 src\/engine\.js/)
  assert.equal(splitExplicitList('要求：\n1) 不超过 500 字\n2) 必须包含 3 个例子\n请写一份说明书').length, 0)
  // 只有一行编号：不够成清单
  assert.equal(splitExplicitList('1. 写一份说明').length, 0)
})

test('显式清单 → 本地拆解：标题不含绝对路径、依赖默认串行、顺序可拓扑', () => {
  const local = decomposeLocal('按两步完成：\n1. 在 /Users/open/Documents/Stocks/workplan9-smoke/README.md 写入说明\n2. 读取该文件确认存在')
  assert.equal(local.strategy, 'explicit')
  assert.equal(local.degradation, null)
  assert.equal(local.subtasks.length, 2)
  assert.ok(local.subtasks.every((item) => !item.title.includes('/Users/')))
  assert.deepEqual(local.subtasks[1].dependsOn, ['T1'])
  assert.equal(local.subtasks[0].deliverable, '/Users/open/Documents/Stocks/workplan9-smoke/README.md')
  assert.equal(local.subtasks[0].readOnly, false, '写文件的任务不许标只读')
  assert.equal(local.subtasks[1].readOnly, true, '读取确认的任务应是只读')
  assert.notEqual(local.subtasks[0].nonce, local.subtasks[1].nonce, '每个子任务必须有独立暗号')
})

// ③ 大纲 --------------------------------------------------------------------

test('大纲拆解：标题成节，正文并入目标', () => {
  const outline = splitOutline('一、现状\n先看事实。\n二、方案\n给出做法。\n三、验收\n怎么算过。')
  assert.equal(outline.length, 3)
  assert.equal(outline[0].title, '现状')
  assert.match(outline[0].body, /先看事实/)
  const local = decomposeLocal('一、现状\n看事实\n二、方案\n给做法')
  assert.equal(local.strategy, 'outline')
  assert.equal(local.subtasks.length, 2)
  assert.deepEqual(local.subtasks[1].dependsOn, ['T1'])
})

// ④ 单任务 / 模板兜底 / 是否需要模型 -----------------------------------------

test('短任务走单任务路径；复杂任务落到模板并明确写降级原因', () => {
  const single = decomposeLocal('短任务')
  assert.equal(single.strategy, 'single')
  assert.equal(single.subtasks.length, 1)
  assert.equal(needsModelPlanning('短任务', single), false)

  const list = decomposeLocal(complexTask)
  assert.equal(needsModelPlanning(complexTask, list), false, '清单是零成本路径，不该再花模型调用')

  const hard = '帮我把这个复杂项目整体梳理一遍，给出结论'
  const template = decomposeLocal(hard)
  assert.equal(template.strategy, 'template')
  assert.equal(needsModelPlanning(hard, template), true)
  assert.match(String(template.degradation), /模板/, '兜底必须写清降级原因，不许静默降级')
  assert.ok(template.notes.some((note) => note.includes('兜底')))
})

test('模板兜底：五个领域生成的子任务都必须自己通过原子性检查', () => {
  for (const kind of ['code', 'data', 'doc', 'analysis', 'mixed']) {
    const drafts = templateDrafts('把这件事做好', kind)
    assert.equal(drafts.length, 3, `${kind} 模板应有 3 步`)
    const ids = drafts.map((_draft, index) => `T${index + 1}`)
    drafts.forEach((draft, index) => {
      const item = draftToSubtask(draft, index + 1, ids)
      assert.deepEqual(errorsOf(checkAtomic(item, ids)), [], `${kind} 模板第 ${index + 1} 步不原子`)
    })
  }
})

test('buildSubtasks：默认串行；写了"分别/独立"才并行', () => {
  const drafts = templateDrafts('做件事', 'doc')
  const serial = buildSubtasks(drafts, '按顺序做')
  assert.deepEqual(serial[1].dependsOn, ['T1'])
  assert.deepEqual(serial[2].dependsOn, ['T2'])
  const parallel = buildSubtasks(drafts, '三步分别独立完成')
  assert.deepEqual(parallel[1].dependsOn, [])
})

// ⑤ 原子性：只拦真问题 -------------------------------------------------------

test('原子性：日常并列词不误杀（统计同时在线人数）', () => {
  const okOne = checkAtomic(
    subtask({ title: '统计在线人数', goal: '统计同时在线人数。', deliverable: '统计结果', readOnly: false }),
  )
  assert.deepEqual(errorsOf(okOne), [])
  assert.ok(okOne.some((issue) => issue.code === 'CONJUNCTION' && issue.severity === 'warn'), '并列词只提示')
})

test('原子性：真两件事才拦（两件都要动手、各自带产物）', () => {
  const twoActions = checkAtomic(
    subtask({ title: '读代码并且改代码', goal: '先读代码然后再改代码。', deliverable: '', dependsOn: ['T9'] }),
    ['T1'],
  )
  const codes = new Set(twoActions.map((issue) => issue.code))
  assert.ok(codes.has('MULTI_OBJECTIVE'))
  assert.ok(codes.has('NO_DELIVERABLE'))
  assert.ok(codes.has('UNKNOWN_DEPENDENCY'))
  assert.deepEqual(
    twoActions.filter((issue) => issue.severity === 'warn').map((issue) => issue.code),
    [],
    '真问题不该降级成提示',
  )
  assert.ok(atomicityScore(subtask({ title: '读代码并且改代码' })) < 100)
  assert.ok(suggestSplits('读代码并且修改代码；跑单元测试').length >= 2)
  assert.deepEqual(suggestSplits('只做一件事'), [])
})

test('原子性：超长标题按原始值判定（先截断再判等于没判）', () => {
  assert.equal(TITLE_MAX, 60)
  const long = checkAtomic(subtask({ title: '这是一个'.repeat(20) }))
  assert.ok(long.some((issue) => issue.code === 'TITLE_TOO_LONG' && issue.severity === 'error'))
  // 短标题只给提示，不否决
  const mid = checkAtomic(subtask({ title: '这是一个'.repeat(11) }))
  assert.ok(mid.some((issue) => issue.code === 'TITLE_TOO_LONG' && issue.severity === 'warn'))
  assert.deepEqual(errorsOf(mid), [])
})

test('原子性：文件主产物却设只读、workload=large、缺验收，都要拦', () => {
  const readOnlyFile = checkAtomic(subtask({ deliverable: 'out/report.md', readOnly: true }))
  assert.ok(readOnlyFile.some((issue) => issue.code === 'READONLY_FILE_DELIVERABLE' && issue.severity === 'error'))

  const large = checkAtomic(subtask({ workload: 'large' }))
  assert.ok(large.some((issue) => issue.code === 'WORKLOAD_LARGE' && issue.severity === 'error'))

  const noAcceptance = checkAtomic(subtask({ acceptance: [] }))
  assert.ok(noAcceptance.some((issue) => issue.code === 'NO_ACCEPTANCE' && issue.severity === 'error'))

  assert.equal(isFileDeliverable('out/report.md'), true)
  assert.equal(isFileDeliverable('重复点清单'), false)
})

test('checkSubtasks：error 汇总成失败，warn 只作为备注返回', () => {
  const good = checkSubtasks([subtask({ id: 'T1' }), subtask({ id: 'T2', dependsOn: ['T1'], readOnly: false })])
  assert.equal(good.ok, true)

  const bad = checkSubtasks([subtask({ id: 'T1', goal: '', deliverable: '' })])
  assert.equal(bad.ok, false)
  assert.equal(bad.error.code, 'DECOMPOSE_NOT_ATOMIC')

  const warned = checkSubtasks([
    subtask({ id: 'T1', title: '统计在线人数', goal: '统计同时在线人数。', deliverable: '统计结果', readOnly: false }),
  ])
  assert.equal(warned.ok, true)
  assert.ok(warned.value.warnings.some((line) => line.includes('T1')))

  assert.ok(subtaskErrors(subtask({ goal: '' })).length >= 1)
  assert.deepEqual(subtaskErrors(subtask({})), [])
})

// ⑥ 模型拆解规范化 -----------------------------------------------------------

test('模型拆解：依赖序号先过滤再建映射（旧序号 → 新 id），字符串序号也认', () => {
  const normalized = normalizeModelPayload(
    {
      intent: '改造代码',
      subtasks: [
        { title: '定位问题', goal: '找出重复逻辑。', inputs: ['src/engine.js'], deliverable: '清单', acceptance: ['列出 3 处'], dependsOn: [], kind: 'analysis', readOnly: true },
        { title: '实施改动', goal: '提取公共函数。', inputs: ['上游清单'], deliverable: '代码改动', acceptance: ['测试通过'], dependsOn: ['T1'], kind: 'code', readOnly: false },
        { title: '跑测试收尾', goal: '运行单元测试并记录结果。', deliverable: '测试结果记录', acceptance: ['退出码为 0'], dependsOn: [1, 2] },
        { title: '坏条目', goal: '', deliverable: 'x' },
        '这不是对象',
      ],
    },
    '改造代码',
  )
  assert.equal(normalized.ok, true)
  assert.equal(normalized.value.subtasks.length, 3, '非法条目要过滤掉')
  assert.deepEqual(normalized.value.subtasks[1].dependsOn, ['T1'])
  assert.deepEqual(normalized.value.subtasks[2].dependsOn, ['T1', 'T2'])
  assert.equal(normalized.value.intent, '改造代码')
  assert.ok(Array.isArray(normalized.value.warnings))
  // 每个子任务 id 唯一、暗号唯一
  const ids = normalized.value.subtasks.map((item) => item.id)
  assert.deepEqual(ids, ['T1', 'T2', 'T3'])
  assert.equal(new Set(normalized.value.subtasks.map((item) => item.nonce)).size, 3)
})

test('模型拆解：越界依赖/自依赖直接报错，绝不猜', () => {
  const outOfRange = normalizeModelPayload(
    { subtasks: [{ title: '做事', goal: '做事。', deliverable: '结果', acceptance: ['做完'], dependsOn: [9] }] },
    '改造',
  )
  assert.equal(outOfRange.ok, false)
  assert.equal(outOfRange.error.code, 'DECOMPOSE_INVALID')

  const selfDependency = normalizeModelPayload(
    { subtasks: [{ title: '做事', goal: '做事。', deliverable: '结果', acceptance: ['做完'], dependsOn: [1] }] },
    '改造',
  )
  assert.equal(selfDependency.ok, false)
  assert.equal(selfDependency.error.code, 'DECOMPOSE_INVALID')
  assert.match(selfDependency.error.message, /自己/)
})

test('模型拆解：空输出、假拆解、超上限、非原子都要明确拒绝', () => {
  assert.equal(normalizeModelPayload({ subtasks: [] }, '改造').error.code, 'DECOMPOSE_EMPTY')
  assert.equal(normalizeModelPayload('不是 JSON', '改造').error.code, 'DECOMPOSE_EMPTY')

  const catchAll = normalizeModelPayload(
    { subtasks: [{ title: '做所有事', goal: '读代码并且改代码同时跑测试。', deliverable: '全部', acceptance: ['做完'] }] },
    '改造',
  )
  assert.equal(catchAll.ok, false)
  assert.equal(catchAll.error.code, 'DECOMPOSE_EMPTY')

  const many = {
    subtasks: Array.from({ length: 9 }, (_value, index) => ({
      title: `第 ${index + 1} 步`,
      goal: `完成第 ${index + 1} 步。`,
      deliverable: `第 ${index + 1} 步产物`,
      acceptance: ['可核验'],
      dependsOn: [],
    })),
  }
  const tooMany = normalizeModelPayload(many, '改造')
  assert.equal(tooMany.ok, false)
  assert.equal(tooMany.error.code, 'DECOMPOSE_TOO_MANY')
  assert.equal(MAX_SUBTASKS, 8)

  const nonAtomic = normalizeModelPayload(
    {
      subtasks: [
        { title: '读代码并且改代码', goal: '先读再改。', deliverable: '改动', acceptance: ['能跑'], dependsOn: [] },
        { title: '跑测试', goal: '跑单元测试。', deliverable: '结果', acceptance: ['退出码 0'], dependsOn: [1] },
      ],
    },
    '改造',
  )
  assert.equal(nonAtomic.ok, false)
  assert.equal(nonAtomic.error.code, 'DECOMPOSE_NOT_ATOMIC')
})

// ⑦ 覆盖对账 ----------------------------------------------------------------

test('覆盖对账：原文硬要求（字数/数量）没落到子任务就要报缺口', () => {
  const task = '写一份周报，必须不超过 500 字，并且必须包含 3 个图表。'
  const gaps = coverageGaps(task, [
    subtask({ goal: '写周报', deliverable: '文档文件', acceptance: [{ id: 'A1', text: '结构完整' }], readOnly: false }),
  ])
  assert.ok(gaps.length >= 1, '没写 500 字与 3 个图表，必须报缺口')
  assert.match(gaps.join(' '), /500 字/)

  const covered = coverageGaps(task, [
    subtask({
      goal: '写周报并在 500 字内完成',
      deliverable: '文档文件',
      acceptance: [
        { id: 'A1', text: '包含 3 张图表' },
        { id: 'A2', text: '字数不超过 500 字' },
      ],
      readOnly: false,
    }),
  ])
  assert.deepEqual(covered, [])
  // 没有硬要求的任务不该报缺口
  assert.deepEqual(coverageGaps('帮我看看这个文件', [subtask({})]), [])
})

test('覆盖对账：模型漏了硬要求 → 规范化失败并给出可读原因（供自纠）', () => {
  const missed = normalizeModelPayload(
    {
      subtasks: [
        { title: '写周报', goal: '写周报文档。', deliverable: '文档文件', acceptance: ['结构完整'], dependsOn: [] },
      ],
    },
    '写一份周报，必须不超过 500 字。',
  )
  assert.equal(missed.ok, false)
  assert.equal(missed.error.code, 'DECOMPOSE_INVALID')
  assert.match(missed.error.message, /漏了|覆盖|硬要求/)
})

test('拆解提示：写明"已有【用户补充确认】就不要再拆确认口径类子任务"，自纠带上一轮原因', () => {
  assert.match(PLANNER_INSTRUCTION, /用户补充确认/)
  assert.match(PLANNER_INSTRUCTION, /不要再拆/)
  assert.match(PLANNER_INSTRUCTION, /readOnly/)
  assert.match(plannerPrompt('写周报'), /用户任务/)
  const retry = plannerPrompt('写周报', '依赖序号越界：T2 → 9')
  assert.match(retry, /上一轮没通过的原因/)
  assert.match(retry, /依赖序号越界/)
})

// ⑧ 证据协议 ----------------------------------------------------------------

test('证据：暗号必须完全匹配；没有证据块/没有暗号都判不合规', () => {
  const block = toEvidenceBlock(report(), 'ABCD1234')
  const parsed = parseEvidence(block, { nonce: 'ABCD1234', subtask: subtask() })
  assert.equal(parsed.ok, true)
  assert.equal(parsed.report.artifacts[0].bytes, 12)
  assert.equal(parsed.report.commands[0].exit, 0)
  assert.equal(parsed.report.acceptance[0].result, 'pass')

  const wrong = parseEvidence(block, { nonce: 'ZZZZ9999', subtask: subtask() })
  assert.equal(wrong.ok, false)
  assert.match(wrong.error, /暗号不匹配/)

  const noBlock = parseEvidence('我做完了，但没有证据块', { nonce: 'ABCD1234' })
  assert.equal(noBlock.ok, false)
  assert.match(noBlock.error, /没有证据块/)

  const noNonce = parseEvidence(`${EVIDENCE_START}>>>\nstatus: done\nsummary: 做了\n${EVIDENCE_END}`, {})
  assert.equal(noNonce.ok, false)
  assert.match(noNonce.error, /缺少暗号/)

  // 只认最后一个块
  const twoBlocks = `${toEvidenceBlock(report({ summary: '旧的' }), 'NONCE1')}\n\n${toEvidenceBlock(report({ summary: '新的' }), 'NONCE1')}`
  assert.equal(parseEvidence(twoBlocks, { nonce: 'NONCE1' }).report.summary, '新的')
})

test('证据：空话证据（已核对/见上文/无）与抄模板都判不合规', () => {
  const make = (evidence) =>
    `${EVIDENCE_START} nonce=NONCE1>>>\nstatus: done\nsummary: 做完了\nacceptance:\nA1: pass | ${evidence}\n${EVIDENCE_END}`

  for (const empty of ['已核对', '见上文', '无', '已确认，无问题', 'ok']) {
    const parsed = parseEvidence(make(empty), { nonce: 'NONCE1', subtask: subtask() })
    assert.equal(parsed.ok, false, `空话必须拦：${empty}`)
    assert.match(parsed.error, /空话/)
  }

  const template = parseEvidence(make('具体证据（文件路径/关键数字/命令输出摘要）'), { nonce: 'NONCE1', subtask: subtask() })
  assert.equal(template.ok, false)
  assert.match(template.error, /抄|占位/)

  const echoed = parseEvidence(`${EVIDENCE_START} nonce=NONCE1>>>\nstatus: done\nsummary: <一句话结论>\n${EVIDENCE_END}`, {
    nonce: 'NONCE1',
  })
  assert.equal(echoed.ok, false)

  const passWithoutEvidence = parseEvidence(
    `${EVIDENCE_START} nonce=NONCE1>>>\nstatus: done\nsummary: 做完了\nacceptance:\nA1: pass |\n${EVIDENCE_END}`,
    { nonce: 'NONCE1', subtask: subtask() },
  )
  assert.equal(passWithoutEvidence.ok, false)
  assert.match(passWithoutEvidence.error, /没有给任何证据/)
})

test('证据：路径后带中文说明/字节字段也能清出真实路径（不误杀真文件）', () => {
  const real = '/Users/open/Documents/Stocks/dsh-workplan/out/report.csv'
  assert.equal(cleanPathRef(`${real}（工作区根目录的同字节副本，cmp 一致）`), real)
  assert.equal(cleanPathRef(`${real}（说明`), real)
  assert.equal(cleanPathRef(`${real}，说明`), real)
  assert.equal(cleanPathRef(`${real};备注`), real)
  assert.equal(cleanPathRef(`out/report.csv | bytes: 1234 | sha256: `), 'out/report.csv')
  assert.equal(cleanPathRef('  "out/report.md"  '), 'out/report.md')
})

test('证据：产物段解析目录/中文/空字节/指纹；注释不干扰', () => {
  const digest = 'a'.repeat(64)
  const realDir = mkdtempSync(join(tmpdir(), 'wp-plan-dir-'))
  const block = [
    `${EVIDENCE_START} nonce=NONCE1>>>`,
    'status: done',
    'summary: 报告已生成',
    'acceptance:',
    'A1: pass | report.md 共 1234 字节',
    'artifacts:',
    '- path: out/report.md（工作区根目录副本，cmp 一致） | bytes: 1234 | sha256: ',
    `- path: ${realDir}（口径说明目录，内容为 3 个文件） | bytes: `,
    `- path: data/查询结果.csv | bytes: 99 | sha256: ${digest}`,
    EVIDENCE_END,
  ].join('\n')
  const parsed = parseEvidence(block, { nonce: 'NONCE1', subtask: subtask() })
  assert.equal(parsed.ok, true, parsed.error)
  const [first, second, third] = parsed.report.artifacts
  assert.equal(first.ref, 'out/report.md')
  assert.equal(first.bytes, 1234)
  assert.equal(first.sha256, null)
  assert.equal(second.ref, realDir, '目录产物：只砍掉括号说明，不破坏真实目录路径')
  assert.equal(existsSync(second.ref), true)
  assert.equal(second.bytes, null)
  assert.equal(third.sha256, digest)
})

test('证据：命令段支持单行 cmd|exit|output 与多行 cmd/exit/output', () => {
  const single = parseEvidence(
    [
      `${EVIDENCE_START} nonce=NONCE1>>>`,
      'status: done',
      'summary: 跑了测试',
      'acceptance:',
      'A1: pass | 测试全绿',
      'commands:',
      '- cmd: npm test | exit: 0 | output: 12 tests pass',
      EVIDENCE_END,
    ].join('\n'),
    { nonce: 'NONCE1', subtask: subtask() },
  )
  assert.equal(single.ok, true, single.error)
  assert.equal(single.report.commands.length, 1)
  assert.equal(single.report.commands[0].cmd, 'npm test')
  assert.equal(single.report.commands[0].exit, 0)
  assert.match(String(single.report.commands[0].output), /tests pass/)
  assert.equal(single.report.commands[0].source, 'self', '解析阶段只能标自报，真跑由 exec/verify 改写')

  const multi = parseEvidence(
    [
      `${EVIDENCE_START} nonce=NONCE1>>>`,
      'status: done',
      'summary: 跑了测试',
      'acceptance:',
      'A1: pass | 测试全绿',
      'commands:',
      '- cmd: node --test',
      '  exit: 0',
      '  output: 12 tests pass',
      '- cmd: wc -l "某 文件.csv"',
      '  exit: 1',
      '  output: 找不到文件',
      EVIDENCE_END,
    ].join('\n'),
    { nonce: 'NONCE1', subtask: subtask() },
  )
  assert.equal(multi.ok, true, multi.error)
  assert.equal(multi.report.commands.length, 2)
  assert.equal(multi.report.commands[0].cmd, 'node --test')
  assert.equal(multi.report.commands[0].exit, 0)
  assert.match(String(multi.report.commands[0].output), /tests pass/)
  assert.equal(multi.report.commands[1].cmd, 'wc -l "某 文件.csv"', '带引号的命令要原样保留')
  assert.equal(multi.report.commands[1].exit, 1)
})

test('证据：partial 按未完成处理，缺验收项记 unverified，原文块可提取', () => {
  const two = subtask({
    acceptance: [
      { id: 'A1', text: '一' },
      { id: 'A2', text: '二' },
    ],
  })
  const block = [
    `${EVIDENCE_START} nonce=NONCE1>>>`,
    'status: partial',
    'summary: 做了一半',
    'acceptance:',
    'A1: pass | out.md 共 12 字节',
    EVIDENCE_END,
  ].join('\n')
  const parsed = parseEvidence(block, { nonce: 'NONCE1', subtask: two })
  assert.equal(parsed.ok, true, parsed.error)
  assert.equal(parsed.report.status, 'partial')
  const checks = coverAcceptance(two, parsed.report)
  assert.equal(checks[0].result, 'pass')
  assert.equal(checks[1].result, 'unverified', '没回应的验收项绝不能变成通过')
  assert.match(String(extractEvidenceBlock(block)), /partial/)
  assert.equal(extractEvidenceBlock('没有证据'), null)
})

test('证据：toEvidenceBlock → parseEvidence 往返一致（序列化往返）', () => {
  const criteria = [
    { id: 'A1', text: '文件存在' },
    { id: 'A2', text: '内容正确' },
  ]
  const original = report({
    acceptance: [
      { id: 'A1', criterion: '文件存在', result: 'pass', evidence: 'out.md 共 12 字节' },
      { id: 'A2', criterion: '内容正确', result: 'fail', evidence: '第三行数字不对' },
    ],
    commands: [{ cmd: 'wc -l out.md', exit: 0, source: 'self', output: '1 out.md' }],
  })
  const text = toEvidenceBlock(original, 'ROUNDTRIP1')
  const parsed = parseEvidence(text, { nonce: 'ROUNDTRIP1', subtask: subtask({ acceptance: criteria }) })
  assert.equal(parsed.ok, true, parsed.error)
  assert.equal(parsed.report.status, original.status)
  assert.equal(parsed.report.summary, original.summary)
  assert.deepEqual(parsed.report.acceptance, original.acceptance)
  assert.deepEqual(parsed.report.artifacts, original.artifacts)
  assert.deepEqual(parsed.report.commands, original.commands)
  // 再序列化一次，文本必须完全相同
  assert.equal(toEvidenceBlock(parsed.report, 'ROUNDTRIP1'), text)
})

// ⑨ 任务书 ------------------------------------------------------------------

test('任务书：五件套 + 纪律 + 暗号齐全，且在 900 tokens 预算内', () => {
  const brief = buildSubtaskBrief(subtask(), { task: complexTask, taskSummary: '改造代码' })
  assert.match(brief, /【目标】/)
  assert.match(brief, /【主产物】/)
  assert.match(brief, /【验收标准（逐条回应，一条都不许漏）】/)
  assert.match(brief, /【质量要求】/)
  assert.match(brief, /【纪律】/)
  assert.match(brief, /^A1 列出至少 3 处并给出文件:行号$/m, '验收行必须是 "A1 文本" 一行一条')
  assert.match(brief, /暗号：NONCE1/)
  assert.match(brief, /<<<WP-EVIDENCE/)
  assert.match(brief, /只读/)
  assert.match(brief, /必须交卷/)
  assert.ok(estimateTokens(brief) <= DEFAULT_BRIEF_TOKENS, `任务书超预算：${estimateTokens(brief)}`)
})

test('任务书：原文只给 300 字锚点，不整段复制；超长输入也压到 900 内', () => {
  const longTask = `开头锚点：按 500 字以内写周报${'背景说明'.repeat(100)}绝不能出现的尾部标记`
  const long = buildSubtaskBrief(subtask(), { task: longTask, taskSummary: '写周报' })
  assert.ok(long.includes('开头锚点'), '锚点要带原文前段')
  assert.match(long, /原文较长已截断/, '超过 300 字的原文必须显式标注截断')
  assert.ok(!long.includes('绝不能出现的尾部标记'), '只给前 300 字锚点，尾部不能进任务书')

  const huge = buildSubtaskBrief(subtask(), { task: 'x'.repeat(8000), taskSummary: 'y'.repeat(2000) })
  assert.ok(estimateTokens(huge) <= DEFAULT_BRIEF_TOKENS, `压缩后仍超预算：${estimateTokens(huge)}`)
  assert.match(huge, /只读/, '压缩绝不能砍纪律')
  assert.match(huge, /^A1 /m, '压缩绝不能砍验收')
  assert.match(huge, /暗号：NONCE1/, '压缩绝不能砍暗号')
  assert.match(huge, /WP-EVIDENCE/)

  // 输入属于"不可整块删"的块（只允许缩短文字），压缩后仍必须在
  const withInputs = buildSubtaskBrief(subtask({ inputs: ['上游问题清单（T1 产出）'] }), {
    task: 'x'.repeat(8000),
    taskSummary: 'y'.repeat(2000),
  })
  assert.ok(estimateTokens(withInputs) <= DEFAULT_BRIEF_TOKENS)
  assert.match(withInputs, /上游问题清单/, '压缩不能把输入整块砍掉')
})

test('任务书：证据纪律写明"唯一交卷通道=最终答复正文，send_message 不算"', () => {
  const instruction = buildEvidenceInstruction('ABCD1234')
  assert.match(instruction, /暗号：ABCD1234/)
  assert.match(instruction, /最终答复/)
  assert.match(instruction, /send_message/)
  assert.match(instruction, /不算交卷/)
  assert.match(instruction, /unverified/)
  assert.match(EVIDENCE_TEMPLATE, /acceptance/)
  assert.match(EVIDENCE_TEMPLATE, new RegExp(EVIDENCE_END.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  assert.ok(!EVIDENCE_TEMPLATE.includes('NONCE1'), '模板里不许出现真暗号')
})

test('任务书：会话提示只给"当前该干什么"，等确认/完成/进行中三种口径分开', () => {
  const awaiting = buildSessionNotice({ planId: 'wp-1', state: 'awaiting-confirm', next: [], done: 0, total: 2 })
  assert.match(awaiting, /等你确认/)
  const running = buildSessionNotice({ planId: 'wp-1', state: 'running', next: ['T2'], done: 1, total: 3, blocked: ['T3'] })
  assert.match(running, /1\/3/)
  assert.match(running, /T2/)
  assert.match(running, /卡住 T3/)
  const done = buildSessionNotice({ planId: 'wp-1', state: 'done', next: [], done: 3, total: 3 })
  assert.match(done, /已全部完成/)
})

// ⑩ 序列化往返 --------------------------------------------------------------

test('序列化往返：本地拆解出的子任务 JSON 往返完全一致', () => {
  const subtasks = decomposeLocal(complexTask).subtasks
  assert.ok(subtasks.length >= 2)
  const revived = JSON.parse(JSON.stringify(subtasks))
  assert.deepEqual(revived, subtasks)
  assert.ok(revived.every((item) => typeof item.nonce === 'string' && item.nonce.length > 0))
})

test('序列化往返：计划落档再读回，子任务与记录都不丢字段', () => {
  const subtasks = decomposeLocal(complexTask).subtasks
  const plan = createPlan({
    task: complexTask,
    intent: '改造代码',
    subtasks,
    triage: { kind: 'complex', confidence: 1, reason: 'test', source: 'rule' },
    sessionId: 's1',
    cwd: '/tmp',
    fingerprint: 'fp',
    now: 1_700_000_000_000,
  })
  const file = planToFile(plan)
  const revived = planFromFile(JSON.parse(JSON.stringify(file)))
  assert.equal(revived.ok, true, revived.ok ? '' : revived.error.message)
  assert.deepEqual(revived.value.subtasks, plan.subtasks)
  assert.deepEqual(Object.keys(revived.value.records).sort(), Object.keys(plan.records).sort())
  assert.equal(revived.value.task, plan.task)
  assert.equal(revived.value.fingerprint, plan.fingerprint)
})

// ⑪ 依赖图与计划模型（plan/{graph,plan}.ts 的对外行为） ---------------------

test('依赖图：排序、就绪、环路、上游失败只让下游等待', () => {
  const a = subtask({ id: 'T1' })
  const b = subtask({ id: 'T2', dependsOn: ['T1'] })
  const c = subtask({ id: 'T3', dependsOn: ['T2'] })
  const order = topologicalOrder([c, b, a])
  assert.equal(order.ok, true)
  assert.deepEqual(order.value, ['T1', 'T2', 'T3'])

  const records = { T1: { state: 'done' }, T2: { state: 'pending' }, T3: { state: 'pending' } }
  assert.deepEqual(readySubtasks([a, b, c], records).map((item) => item.id), ['T2'])
  assert.deepEqual(downstreamOf([a, b, c], 'T1'), ['T2', 'T3'])

  // 上游 T1 失败：下游标 waiting（在等上游，不是自己的错），绝不标 blocked
  const plan = createPlan({
    task: '依赖图测试',
    intent: '依赖图测试',
    subtasks: [a, b, c],
    triage: { kind: 'complex', confidence: 1, reason: 'test', source: 'rule' },
  })
  plan.records.T1.state = 'blocked'
  const waiting = markWaitingDownstream(plan, 'T1', '上游失败')
  assert.deepEqual(waiting, ['T2', 'T3'])
  assert.equal(plan.records.T2.state, 'waiting')
  assert.equal(plan.records.T3.state, 'waiting')
  assert.equal(hasBlocked(plan), true, '只有 T1 自己 blocked')
  assert.equal(planProgress(plan).waiting, 2)
  assert.equal(planProgress(plan).blocked, 1)
  assert.match(summarizePlan(plan), /等待上游：2/)
  assert.equal(isFinished(plan), false, '有人在等上游就不算收尾')

  // 上游恢复：refreshReady 把等待者放回 pending，依赖满足后立即就绪
  plan.records.T1.state = 'done'
  assert.ok(refreshReady(plan) > 0)
  assert.equal(plan.records.T2.state, 'ready')
  assert.equal(plan.records.T2.failure, null, '恢复后要清掉旧的等待原因')
  assert.deepEqual(nextReadyIds(plan), ['T2'])
  assert.equal(planProgress(plan).waiting, 1, 'T3 仍在等 T2')

  plan.records.T2.state = 'done'
  refreshReady(plan)
  assert.equal(plan.records.T3.state, 'ready', '上游逐级恢复后自动继续')
  assert.equal(planProgress(plan).waiting, 0)
  assert.equal(isFinished(plan), false)

  const cyc = [subtask({ id: 'T1', dependsOn: ['T2'] }), subtask({ id: 'T2', dependsOn: ['T1'] })]
  assert.ok(validateDependencies(cyc).some((issue) => issue.code === 'CYCLE'))
})

test('计划模型：setSubtaskState 支持记录补丁，非法迁移一个字段都不改', () => {
  const plan = createPlan({
    task: '记录补丁测试',
    intent: '记录补丁测试',
    subtasks: [subtask({ id: 'T1', nonce: 'NONCE-PATCH' })],
    triage: { kind: 'complex', confidence: 1, reason: 'test', source: 'rule' },
    fingerprint: 'fp-patch',
  })
  assert.equal(plan.records.T1.state, 'ready')

  const before = JSON.stringify(plan.records.T1)
  const illegal = setSubtaskState(plan, 'T1', 'judging', {
    evidenceText: '不该写进去',
    inputTokens: 999,
    report: { status: 'done', summary: 'x', acceptance: [], artifacts: [], commands: [], question: null, options: [] },
  })
  assert.equal(illegal.ok, false)
  assert.equal(illegal.error.code, 'PLAN_STATE_INVALID')
  assert.equal(JSON.stringify(plan.records.T1), before, '非法迁移不许改任何字段')

  const report = {
    status: 'done',
    summary: '写完了',
    acceptance: [{ id: 'A1', criterion: '产物存在', result: 'pass', evidence: 'out.md 12 字节' }],
    artifacts: [{ kind: 'file', ref: 'out.md', sha256: null, bytes: 12 }],
    commands: [{ cmd: 'wc -c out.md', exit: 0, source: 'self', output: '12' }],
    question: null,
    options: [],
  }
  const verify = { passed: true, checks: report.acceptance, gaps: [], evidenceOk: true }
  const judge = { passed: true, score: 95, gaps: [], reason: '证据充分' }

  assert.equal(setSubtaskState(plan, 'T1', 'running', { startedAt: 1_700_000_000_000, attempts: 1 }).ok, true)
  const judged = setSubtaskState(plan, 'T1', 'judging', {
    report,
    verify,
    judge,
    evidenceText: '<<<WP-EVIDENCE nonce=NONCE-PATCH>>> …',
    inputTokens: 12.9,
    outputTokens: 3,
    cacheReadTokens: 2,
    cacheWriteTokens: 1,
    estimatedTokens: 100,
  })
  assert.equal(judged.ok, true)
  assert.deepEqual(judged.value.report, report)
  assert.deepEqual(judged.value.verify, verify)
  assert.deepEqual(judged.value.judge, judge)
  assert.match(String(judged.value.evidenceText), /WP-EVIDENCE/)
  assert.equal(judged.value.inputTokens, 12, '小数必须取整')
  assert.equal(judged.value.outputTokens, 3)
  assert.equal(judged.value.cacheReadTokens, 2)
  assert.equal(judged.value.cacheWriteTokens, 1)
  assert.equal(judged.value.estimatedTokens, 100)

  assert.equal(setSubtaskState(plan, 'T1', 'done', { finishedAt: 1_700_000_001_000 }).ok, true)
  assert.equal(planProgress(plan).done, 1)
  assert.equal(planProgress(plan).percent, 100)
  assert.equal(isFinished(plan), true)
  assert.equal(isSuccessful(plan), true)

  // 终态不可回退：done 不能再被改回 running
  assert.equal(setSubtaskState(plan, 'T1', 'running').ok, false)
  assert.equal(plan.records.T1.state, 'done')
})
