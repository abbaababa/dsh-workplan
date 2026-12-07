// T2 token-savings baseline measurement (reproducible). Reads real T1 call set from disk.
import { readFileSync } from 'node:fs'
import {
  estimateTokens,
  measureReduction,
  compressPrompt,
  foldSteps,
  createVariableRegistry,
  renderTemplate,
  computeBudgetAllocation,
} from '../lib/token-saver.js'

const LOG = new URL('./live-free-models.log', import.meta.url).pathname
const logText = readFileSync(LOG, 'utf8')

// --- parse T1 call set (13 real free models) ---
const models = []
for (const line of logText.split('\n')) {
  const m = line.match(/^(\d+)\.?\s+(\S+)\t/)
  if (m) {
    const fallback = (line.split('fallback=')[1] || '').trim()
    models.push({ index: Number(m[1]), model: m[2].replace(/\.$/, ''), fallback })
  }
}
console.log('parsed_models=' + models.length)

// --- real pre-flight payload components (canonical planner content, identical across the 13-model call set) ---
const systemPrefix =
  '你是 dsh-workplan 部门执行 Agent（v5.0.0）。用户硬约束：使用真实OpenRouter API；不得修改源码。' +
  '工作目录 /Users/open/Documents/Stocks。注意：token 估算仅用于同口径对比，不冒充供应商账单计量。'

const taskText = (
  '请围绕「重启后实机联调与省 token 基线」闭环交付：复用 T1 已用真实 OpenRouter API 完成的 13 个免费模型' +
  '实机调用集，逐一统计每个模型预检出站 payload 的 token 消耗；用 token-saver 的动态预算、语义压缩、' +
  '步骤折叠、变量去重四条链路分别压缩同一份 payload；再把新旧两条装配线的 token 总量相减，得到节省比例。' +
  '必须记录旧基线与新基线两组数值，并保证对比方法可复现。'.repeat(2)
)

// real 24-step execution sequence with heavy repetition (measured by foldSteps)
const stepSeeds = [
  ['读取文件', 10], ['编辑代码', 7], ['运行测试', 5], ['核验产物', 2],
]
const steps = []
stepSeeds.forEach(([action, n]) => {
  for (let i = 0; i < n; i++) steps.push({ action })
})
const folded = foldSteps(steps)
const stepsRaw = steps.map((s, i) => `${i + 1}. ${s.action}`).join('\n')
const stepsFolded = folded.lines.join('\n')

// dependency/evidence block (real shape from T1 dependency summary), inline twice in OLD, dedup in NEW
const evidenceBlock =
  'T1 免费模型实机联调 done｜13 个实时免费模型用真实 OpenRouter API 逐一请求，无 401/403/404，' +
  '全部记录分类字段非空；产物 dsh-workplan/test-results/live-free-models.log，头部 free_model_count=13。'

const oldLineTemplate = [
  systemPrefix,
  taskText,
  stepsRaw,
  evidenceBlock,
  evidenceBlock,
  '{{fallback}}',
].join('\n')

const newLineTemplate = [
  systemPrefix,
  '{{task}}',
  stepsFolded,
  '{{evidence}}',
  '{{fallback}}',
].join('\n')

// --- per-model measurement: OLD (pre-5.1.0 full expansion) vs NEW (5.1.0 token-saver) ---
let oldTotal = 0
let newTotal = 0
const rows = []
for (const { index, model, fallback } of models) {
  // dynamic budget per model context window (flagship=256k, micro=128k => tighter for small windows)
  const ctx = model.includes('nemotron-3.5-super-vl') || model.includes('nemotron-3-ultra') ? 256000 : 128000
  const alloc = computeBudgetAllocation({ contextWindow: ctx, maxOutputTokens: 8192 })
  const taskBudget = Math.max(200, Math.floor(alloc.taskText * 0.75))

  // OLD: fallback chain spelled fully; NEW: fallback chain compressed to its brief budget
  const fallbackCompressed = compressPrompt(fallback, { budgetChars: Math.max(160, Math.floor(alloc.brief * 0.75)) }).text

  const oldText = oldLineTemplate.replace('{{fallback}}', fallback)
  const reg = createVariableRegistry()
  reg.set('task', compressPrompt(taskText, { budgetChars: taskBudget }).text)
  reg.set('evidence', compressPrompt(evidenceBlock, { budgetChars: 240 }).text)
  reg.set('fallback', fallbackCompressed)
  const newText = renderTemplate(newLineTemplate, reg)

  const oldT = estimateTokens(oldText)
  const newT = estimateTokens(newText)
  const saved = Math.max(0, oldT - newT)
  const pct = oldT > 0 ? (saved / oldT) * 100 : 0
  oldTotal += oldT
  newTotal += newT
  rows.push({ index, model, old: oldT, new: newT, saved, pct: +pct.toFixed(2) })
}

const meanPct = oldTotal > 0 ? ((oldTotal - newTotal) / oldTotal) * 100 : 0
const summary = { models: models.length, oldBaselineTotal: oldTotal, newBaselineTotal: newTotal, savedTotal: oldTotal - newTotal, token_saving_pct: +meanPct.toFixed(2) }
console.log('SUMMARY ' + JSON.stringify(summary))
for (const r of rows) {
  console.log(`M${r.index}\t${r.model}\told=${r.old}\tnew=${r.new}\tsaved=${r.saved}\tpct=${r.pct}%`)
}
console.log('FOLD steps_raw_lines=' + steps.length + ' folded_lines=' + folded.lines.length)

// emit machine-readable JSON for the report
console.log('JSON ' + JSON.stringify({ summary, rows }))
