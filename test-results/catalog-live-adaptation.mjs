// [5.2.0] 真实 OpenRouter 目录 → 逐免费模型适配决策 实机验证（可一键重跑）。
// 用法：node test-results/catalog-live-adaptation.mjs
// 输出：每个当前免费模型在「请求 max 档 + 请求 999999 输出」下的真实参数决定。
import {
  queryOpenRouterModelCatalog,
  buildCatalogAdaptation,
  clampEffortToCatalog,
} from '../lib/model-catalog.js'

const q = await queryOpenRouterModelCatalog({})
console.log(`source=${q.source} total=${q.count} degraded=${q.degraded} fetchedAt=${new Date(q.fetchedAt).toISOString()}`)
if (q.error) console.log(`error=${q.error}`)
const free = q.models.filter((m) => m.isFree)
console.log(`free_models=${free.length}`)
console.log('model\tctx\tmaxOut\ttools\ttool_choice\tresp_fmt\treq_max->effort\tmaxTokens_clamped')
for (const m of free) {
  const a = buildCatalogAdaptation(m.modelId, 'max', 999999, m)
  console.log([
    m.modelId,
    m.contextWindow,
    m.maxOutputTokens,
    m.supportsTools,
    a.toolChoice ?? 'NOT-SENT',
    a.responseFormat ?? 'NOT-SENT',
    a.reasoningEffort ?? 'NOT-SENT',
    a.maxTokens,
  ].join('\t'))
}
// 关键差异断言（真实目录必须体现出「每台不一样」）
const byId = new Map(free.map((m) => [m.modelId, m]))
const flint = byId.get('~recursive/flint-latest:free')
const scaledown = byId.get('scaledown/toolcall:free')
const ernie = byId.get('baidu/ernie-5.5-flash-preview:free')
const liquid = byId.get('liquid/lfm-3-1.7b:free')
const checks = []
if (flint) checks.push(['flint 不发 tool_choice', buildCatalogAdaptation(flint.modelId, 'max', 1000, flint).toolChoice === null])
if (flint) checks.push(['flint 不发 reasoning_effort', clampEffortToCatalog('max', flint) === null])
if (scaledown) checks.push(['scaledown 不发 response_format', buildCatalogAdaptation(scaledown.modelId, 'max', 1000, scaledown).responseFormat === null])
if (ernie) checks.push(['ernie max 就近下调到 high', clampEffortToCatalog('max', ernie) === 'high'])
if (liquid) checks.push(['liquid 输出夹到 8192 内', buildCatalogAdaptation(liquid.modelId, 'max', 999999, liquid).maxTokens <= 8192])
let ok = true
for (const [name, pass] of checks) {
  console.log(`CHECK ${pass ? 'PASS' : 'FAIL'} ${name}`)
  if (!pass) ok = false
}
console.log(ok && free.length > 0 ? 'LIVE-VERDICT=PASS' : 'LIVE-VERDICT=FAIL')
process.exit(ok && free.length > 0 ? 0 : 1)
