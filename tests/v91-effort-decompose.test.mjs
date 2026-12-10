// 9.1.0 第四次全量重写 · 拆解顺手投"模型票"（effortHint）测试。
//
// 只测一件事：模型在拆解的同一次输出里给的 effortHint（难度建议），
// 是否被如实登记成 Subtask.effortHint；以及缺失/非法时是否安静弃权。
//
// 边界写清楚（这是"模型票"与"定档"的分工）：
//   - decompose 只负责读票、校验票、登记票，**不决定最终档位**；
//   - 本地清单/大纲/单任务/模板没有模型参与，因此永远不带票；
//   - 非法票（陌生 tier、越界/非数值 confidence、缺字段……）绝不"修"成合法值，一律弃权。
import test from 'node:test'
import assert from 'node:assert/strict'

import { decomposeLocal, normalizeModelPayload, PLANNER_INSTRUCTION, plannerPrompt } from '../lib/plan/decompose.js'

// 一条"内容合法、能通过原子性/依赖/覆盖校验"的模型子任务草稿。
// 默认是只读取证任务（主产物不是文件，因此 readOnly=true 不矛盾）。
function draft(overrides = {}) {
  return {
    title: '定位问题',
    goal: '读代码找出需要改动的位置。',
    inputs: ['src/engine.js'],
    deliverable: '问题清单',
    acceptance: ['列出至少 3 处问题并给出文件与行号'],
    quality: ['只读'],
    dependsOn: [],
    kind: 'code',
    readOnly: true,
    workload: 'small',
    ...overrides,
  }
}

const TASK = '把这段代码整理一下'

function normalize(subtasks) {
  return normalizeModelPayload({ intent: '整理代码', subtasks }, TASK)
}

function hintsOf(subtasks) {
  return subtasks.map((item) => item.effortHint)
}

// ① 合法票被采纳 ---------------------------------------------------------------

test('模型票：合法 effortHint 原样写进 Subtask（含 0 与 1 两个边界）', () => {
  const result = normalize([
    draft({ title: '定位问题', effortHint: { tier: 'light', confidence: 0.9 } }),
    draft({ title: '实施改动', goal: '提取公共函数。', deliverable: '代码改动', readOnly: false, dependsOn: [1], effortHint: { tier: 'heavy', confidence: 0 } }),
    draft({ title: '跑测试收尾', goal: '运行单元测试并记录结果。', deliverable: '测试结果记录', readOnly: false, dependsOn: [2], effortHint: { tier: 'critical', confidence: 1 } }),
  ])
  assert.equal(result.ok, true, result.ok ? '' : result.error.message)
  assert.equal(result.value.subtasks.length, 3)
  assert.deepEqual(hintsOf(result.value.subtasks), [
    { tier: 'light', confidence: 0.9 },
    { tier: 'heavy', confidence: 0 },
    { tier: 'critical', confidence: 1 },
  ])
  // 模型票只是"登记"，拆解模块绝不自作主张定最终档位
  assert.ok(result.value.subtasks.every((item) => item.effortTier === undefined))
})

test('模型票：带多余字段也照收（只取 tier 与 confidence）', () => {
  const result = normalize([
    draft({ effortHint: { tier: 'heavy', confidence: 0.55, reason: '要改多处代码', source: 'model' } }),
  ])
  assert.equal(result.ok, true, result.ok ? '' : result.error.message)
  assert.deepEqual(result.value.subtasks[0].effortHint, { tier: 'heavy', confidence: 0.55 })
})

// ② 缺失 / 非法一律弃权 --------------------------------------------------------

test('模型票：缺失或非法（陌生档位/越界置信/非数值/缺字段）都安静弃权', () => {
  const noHint = normalize([draft({ title: '没有票' })])
  assert.equal(noHint.ok, true, noHint.ok ? '' : noHint.error.message)
  assert.equal('effortHint' in noHint.value.subtasks[0], false, '缺失时不许凭空造一个默认票')

  const variants = [
    ['票是字符串', 'critical'],
    ['tier 不认识', { tier: 'medium', confidence: 0.5 }],
    ['tier 是中文', { tier: '重', confidence: 0.5 }],
    ['confidence 越界（>1）', { tier: 'light', confidence: 2 }],
    ['confidence 负数', { tier: 'light', confidence: -0.1 }],
    ['confidence 是字符串', { tier: 'light', confidence: '0.9' }],
    ['confidence 缺失', { tier: 'light' }],
    ['confidence 是 NaN', { tier: 'light', confidence: Number.NaN }],
    ['整张票是 null', null],
    ['整张票是数组', ['light', 0.9]],
  ]
  // 一条 payload 里放多个非法票：每张都必须被单独丢弃，且不能因此让整份拆解失败。
  // 每次最多 5 条（拆解上限是 8 条，这里留足余量，避免测到"超上限"这条无关规则）。
  for (let start = 0; start < variants.length; start += 5) {
    const chunk = variants.slice(start, start + 5)
    const result = normalize(
      chunk.map(([label, hint], index) => draft({ title: `第 ${start + index + 1} 步`, goal: `${label}。`, effortHint: hint })),
    )
    assert.equal(result.ok, true, result.ok ? '' : result.error.message)
    assert.equal(result.value.subtasks.length, chunk.length)
    for (const item of result.value.subtasks) {
      assert.equal('effortHint' in item, false, `非法票必须弃权：${item.goal}`)
      assert.equal(item.effortHint, undefined)
    }
  }
})

test('模型票：一条合法一条非法时只采纳合法的那条（互不连坐）', () => {
  const result = normalize([
    draft({ title: '有票', effortHint: { tier: 'critical', confidence: 0.8 } }),
    draft({ title: '没票', goal: '整理一下说明。', deliverable: '整理说明', readOnly: false, dependsOn: [1], effortHint: { tier: 'unknown', confidence: 0.8 } }),
  ])
  assert.equal(result.ok, true, result.ok ? '' : result.error.message)
  const [withHint, withoutHint] = result.value.subtasks
  assert.deepEqual(withHint.effortHint, { tier: 'critical', confidence: 0.8 })
  assert.equal('effortHint' in withoutHint, false)
})

// ③ 本地路径永远没有模型票 -----------------------------------------------------

test('本地拆解：清单/大纲/单任务/模板四条零模型调用路径都不写 effortHint', () => {
  const cases = [
    ['explicit', '按两步完成：\n1. 在 /Users/open/Documents/Stocks/workplan9-smoke/README.md 写入说明\n2. 读取该文件确认存在'],
    ['outline', '一、现状\n看事实\n二、方案\n给做法'],
    ['single', '短任务'],
    ['template', '帮我把这个复杂项目整体梳理一遍，给出结论'],
  ]
  for (const [expectedStrategy, text] of cases) {
    const local = decomposeLocal(text)
    assert.equal(local.strategy, expectedStrategy, `「${text.slice(0, 20)}」应走 ${expectedStrategy} 路径`)
    assert.ok(local.subtasks.length > 0)
    for (const subtask of local.subtasks) {
      assert.equal('effortHint' in subtask, false, `${expectedStrategy} 路径不许带模型票`)
      assert.equal(subtask.effortHint, undefined)
    }
  }
})

// ④ 指令要求"同一次输出、顺手给票" ---------------------------------------------

test('拆解指令：明确要求每个子任务带 effortHint，并解释三档含义与 confidence', () => {
  assert.match(PLANNER_INSTRUCTION, /effortHint/)
  assert.match(PLANNER_INSTRUCTION, /light/)
  assert.match(PLANNER_INSTRUCTION, /heavy/)
  assert.match(PLANNER_INSTRUCTION, /critical/)
  assert.match(PLANNER_INSTRUCTION, /confidence/)
  assert.match(PLANNER_INSTRUCTION, /0 到 1/)
  // 三档含义必须让人一眼看懂：轻活 / 多步重活 / 高风险
  assert.match(PLANNER_INSTRUCTION, /读一读|整理|简单改写/)
  assert.match(PLANNER_INSTRUCTION, /多步分析|写文档|改代码/)
  assert.match(PLANNER_INSTRUCTION, /高风险|不可逆|对外交付/)
  // 强调不额外收费（同一次调用），并说明最终档位不由模型单独决定
  assert.match(PLANNER_INSTRUCTION, /不额外收费/)
  assert.match(PLANNER_INSTRUCTION, /规则票|风险下限/)
  // 提示词里也必须带上这份指令（同一次调用里产出票）
  assert.match(plannerPrompt('写周报'), /effortHint/)
})
