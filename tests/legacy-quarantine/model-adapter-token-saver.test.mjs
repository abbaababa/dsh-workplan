/**
 * [5.2.0] model-adapter（目录驱动适配）+ token-saver（token 预算与语义压缩）单元测试。
 *
 * 核心验收：工具/上下文/输出等能力由 OpenRouter 目录决定；推理档位遵循
 * 用户明确规定的 qwen/other 家族策略，并与官方 supported_efforts 求交集。
 * 运行：npm run build 后 `node --test tests/model-adapter-token-saver.test.mjs`。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

const {
  classifyFreeOrPaid,
  freeModelTierHint,
  resolveModelAdapterDecision,
  classifyModelFamily,
  allowedEffortsForModel,
  effortForComplexity,
  preferExplicitReasoningEffort,
} = await import('../lib/model-adapter.js')

const {
  setCatalogFetch,
  ensureModelCatalog,
  resetModelCatalog,
  getCatalogCapability,
  clampEffortToCatalog,
  clampMaxTokensToCatalog,
  buildCatalogAdaptation,
} = await import('../lib/model-catalog.js')

const {
  resolveModelCapability,
  computeBudgetAllocation,
  estimateTokens,
  measureReduction,
  compressPrompt,
  foldSteps,
  resolveContextBudget,
  createTokenSaver,
  clearCompressionCache,
} = await import('../lib/token-saver.js')

/* ---- 目录夹具：字段形状与真实 OpenRouter /api/v1/models 完全一致 ---- */
const catalogFixture = {
  data: [
    {
      id: 'google/gemma-4-26b-a4b-it:free',
      context_length: 262144,
      supported_parameters: ['max_tokens', 'response_format', 'temperature', 'tool_choice', 'tools'],
      top_provider: { context_length: 262144, max_completion_tokens: 32768 },
      pricing: { prompt: '0', completion: '0' },
    },
    {
      id: '~recursive/flint-latest:free',
      context_length: 262144,
      supported_parameters: ['max_tokens', 'reasoning', 'response_format', 'temperature', 'tools'],
      reasoning: { mandatory: true },
      top_provider: { context_length: 262144, max_completion_tokens: 235929 },
      pricing: { prompt: '0', completion: '0' },
    },
    {
      id: 'scaledown/toolcall:free',
      context_length: 1000000,
      supported_parameters: ['tools', 'tool_choice'],
      top_provider: { context_length: 1000000, max_completion_tokens: 900000 },
      pricing: { prompt: '0', completion: '0' },
    },
    {
      id: 'baidu/ernie-5.5-flash-preview:free',
      context_length: 1024000,
      supported_parameters: ['max_tokens', 'reasoning', 'reasoning_effort', 'response_format', 'temperature', 'tool_choice', 'tools'],
      reasoning: { mandatory: false, supported_efforts: ['high', 'medium', 'low', 'none'] },
      top_provider: { context_length: 1024000, max_completion_tokens: 921600 },
      pricing: { prompt: '0', completion: '0' },
    },
    {
      id: 'liquid/lfm-3-1.7b:free',
      context_length: 262144,
      supported_parameters: ['max_tokens', 'response_format', 'temperature', 'tool_choice', 'tools'],
      top_provider: { context_length: 262144, max_completion_tokens: 8192 },
      pricing: { prompt: '0', completion: '0' },
    },
    {
      // 名字只决定用户规定的推理档位策略，不授予工具或上下文能力。
      id: 'qwen/name-trap:free',
      context_length: 131072,
      supported_parameters: ['max_tokens', 'reasoning_effort', 'tools'],
      reasoning: { supported_efforts: ['low', 'high'] },
      top_provider: { context_length: 131072, max_completion_tokens: 16384 },
      pricing: { prompt: '0', completion: '0' },
    },
    {
      id: 'meta-llama/llama-3.3-70b-instruct',
      context_length: 131072,
      supported_parameters: ['max_tokens', 'temperature', 'tools'],
      top_provider: { context_length: 131072, max_completion_tokens: 16384 },
      pricing: { prompt: '0.00000059', completion: '0.00000079' },
    },
  ],
}

async function loadFixtureCatalog() {
  resetModelCatalog()
  setCatalogFetch(async () => ({ ok: true, status: 200, json: async () => catalogFixture }))
  const snap = await ensureModelCatalog({ force: true, cacheFile: null })
  assert.ok(snap, 'catalog snapshot must load')
  return snap
}

/* ============================ model-adapter（目录驱动） ============================ */

test('推理档位遵循用户家族规则并与目录交集；其它能力不按名猜测', async () => {
  await loadFixtureCatalog()
  assert.equal(classifyModelFamily('qwen/name-trap:free'), 'qwen')
  assert.equal(classifyModelFamily('deepseek-v4-pro'), 'other')
  assert.equal(classifyModelFamily(''), null)
  // qwen 策略 {low,medium,xhigh} 与目录 {low,high} 的交集只有 low。
  assert.deepEqual([...allowedEffortsForModel('qwen/name-trap:free')], ['low'])
  // other 策略 {low,high,max} 与目录 {high,medium,low,none} 求交集。
  assert.deepEqual([...allowedEffortsForModel('baidu/ernie-5.5-flash-preview:free')], ['high', 'low'])
  // 目录没给清单时使用用户明确规定的 other 档位策略。
  assert.deepEqual([...allowedEffortsForModel('google/gemma-4-26b-a4b-it:free')], ['low', 'high', 'max'])
  assert.deepEqual([...allowedEffortsForModel('totally/unknown-model')], ['low', 'high', 'max'])
})

test('复杂度选档统一轨道 + 目录就近降级：max 请求在 ernie 上被钳到 high', async () => {
  await loadFixtureCatalog()
  assert.equal(effortForComplexity('other', 'light'), 'low')
  assert.equal(effortForComplexity('other', 'moderate'), 'high')
  assert.equal(effortForComplexity('other', 'heavy'), 'max')
  const ernie = getCatalogCapability('baidu/ernie-5.5-flash-preview:free')
  assert.equal(clampEffortToCatalog('max', ernie), 'high')
  assert.equal(clampEffortToCatalog('xhigh', ernie), 'high')
  assert.equal(clampEffortToCatalog('medium', ernie), 'medium')
  assert.equal(clampEffortToCatalog('low', ernie), 'low')
})

test('用户手动 high 优先于轻任务默认 low，未手选才使用经济默认', () => {
  assert.equal(preferExplicitReasoningEffort({ reasoningEffort: 'high' }, 'low'), 'high')
  assert.equal(preferExplicitReasoningEffort({ reasoningEffort: 'xhigh' }, 'low'), 'xhigh')
  assert.equal(preferExplicitReasoningEffort({ reasoningEffort: 'auto' }, 'low'), 'low')
  assert.equal(preferExplicitReasoningEffort(null, 'low'), 'low')
})

test('不同能力模型 → 不同参数画像（flint 无 tool_choice；scaledown 无 JSON 模式；gemma 全支持）', async () => {
  await loadFixtureCatalog()
  const flint = buildCatalogAdaptation('~recursive/flint-latest:free', 'max', 100000, getCatalogCapability('~recursive/flint-latest:free'))
  assert.equal(flint.reasoningEffort, null)      // 目录无 reasoning_effort → 根本不发
  assert.equal(flint.toolChoice, null)           // 目录无 tool_choice → 不发
  assert.equal(flint.responseFormat, 'json_object')
  assert.equal(flint.canUseTools, true)
  assert.equal(flint.maxTokens, 100000)          // 上限 235929，未触顶

  const scaledown = buildCatalogAdaptation('scaledown/toolcall:free', 'high', 50000, getCatalogCapability('scaledown/toolcall:free'))
  assert.equal(scaledown.reasoningEffort, null)
  assert.equal(scaledown.toolChoice, 'auto')
  assert.equal(scaledown.responseFormat, null)   // 目录无 response_format → 不发，改口头提示
  assert.equal(scaledown.maxTokens, 0)

  const gemma = buildCatalogAdaptation('google/gemma-4-26b-a4b-it:free', 'max', 999999, getCatalogCapability('google/gemma-4-26b-a4b-it:free'))
  assert.equal(gemma.reasoningEffort, null)      // 无 reasoning_effort 参数
  assert.equal(gemma.toolChoice, 'auto')
  assert.equal(gemma.responseFormat, 'json_object')
  assert.equal(gemma.maxTokens, 32768)           // 请求 999999 被夹到真实上限内

  const liquid = buildCatalogAdaptation('liquid/lfm-3-1.7b:free', 'low', 999999, getCatalogCapability('liquid/lfm-3-1.7b:free'))
  assert.equal(liquid.maxTokens, 8192)           // 小输出模型被夹紧，防截断

  const ernie = buildCatalogAdaptation('baidu/ernie-5.5-flash-preview:free', 'max', 4096, getCatalogCapability('baidu/ernie-5.5-flash-preview:free'))
  assert.equal(ernie.reasoningEffort, 'high')    // 有清单 → 就近下调而非丢弃
  assert.equal(ernie.toolChoice, 'auto')
})

test('目录缺失 fail-open：catalogMiss=true，参数原样透传不阻断', () => {
  const miss = buildCatalogAdaptation('some/unknown:free', 'high', 4096, null)
  assert.equal(miss.catalogMiss, true)
  assert.equal(miss.reasoningEffort, 'high')
  assert.equal(miss.maxTokens, 4096)
  assert.equal(clampEffortToCatalog('max', null), 'max')
  assert.equal(clampMaxTokensToCatalog(999999, null), 8192)
})

test('免费/付费分类与回退链：只认 :free 与路由器，付费模型绝不进免费回退链', async () => {
  await loadFixtureCatalog()
  assert.equal(classifyFreeOrPaid('openrouter', 'google/gemma-4-26b-a4b-it:free'), 'free')
  assert.equal(classifyFreeOrPaid('openrouter', 'openrouter/free'), 'free')
  assert.equal(classifyFreeOrPaid('openrouter', 'meta-llama/llama-3.3-70b-instruct'), 'paid')
  assert.equal(classifyFreeOrPaid(null, null), 'unknown')

  const dec = resolveModelAdapterDecision({
    provider: 'openrouter',
    model: 'google/gemma-4-26b-a4b-it:free',
    freeCandidates: [
      { provider: 'openrouter', model: 'google/gemma-4-26b-a4b-it:free' },
      { provider: 'openrouter', model: 'liquid/lfm-3-1.7b:free' },
      { provider: 'openrouter', model: 'meta-llama/llama-3.3-70b-instruct' },
    ],
  })
  assert.equal(dec.freeOrPaid, 'free')
  assert.equal(dec.fallbackChain.length, 2)
  assert.ok(dec.catalog, 'decision must carry catalog capability')
  assert.equal(dec.catalog.maxOutputTokens, 32768)
  assert.equal(dec.adaptation.responseFormat, 'json_object')
  assert.equal(dec.adaptation.reasoningEffort, null)

  const paid = resolveModelAdapterDecision({
    provider: 'openrouter',
    model: 'meta-llama/llama-3.3-70b-instruct',
    freeCandidates: [{ provider: 'openrouter', model: 'meta-llama/llama-3.3-70b-instruct' }],
  })
  assert.equal(paid.freeOrPaid, 'paid')
  assert.equal(paid.fallbackChain.length, 0)
  assert.equal(paid.catalog.isFree, false)
})

/* ============================ token-saver ============================ */

test('resolveModelCapability：缺字段 fail-open 到安全默认值，有值原样读入', () => {
  const dflt = resolveModelCapability(null)
  assert.equal(dflt.contextWindow, 128_000)
  assert.equal(dflt.maxOutputTokens, 8_192)
  const cap = resolveModelCapability({ contextWindow: 32_000, maxOutputTokens: 4_096 })
  assert.equal(cap.contextWindow, 32_000)
  assert.equal(cap.maxOutputTokens, 4_096)
})

test('computeBudgetAllocation：输入可用=窗口-输出预留，各段预算之和不超过输入可用', () => {
  const alloc = computeBudgetAllocation({ contextWindow: 32_000, maxOutputTokens: 4_096 })
  assert.equal(alloc.contextWindow, 32_000)
  assert.equal(alloc.outputReserve, 4_096)
  assert.equal(alloc.inputAvailable, 32_000 - 4_096)
  const parts = alloc.taskText + alloc.conversation + alloc.brief + alloc.evidence
  assert.ok(parts <= alloc.inputAvailable)
})

test('estimateTokens / measureReduction：估算单调且统计字段完整、savedTokens 非负', () => {
  assert.ok(estimateTokens('这是一段用来测试 token 估算的样例文本。') > 0)
  const stats = measureReduction('第一句话。第二句话。第三句话。', '第一句。')
  assert.equal(stats.savedTokens, stats.baselineTokens - stats.compressedTokens)
  assert.ok(stats.savedTokens > 0)
  assert.ok(stats.reductionRatio > 0 && stats.reductionRatio < 1)
})

test('compressPrompt：语义预算压缩后短于原文且省 token', () => {
  clearCompressionCache()
  const raw = '请你在动手之前先全面阅读一遍所有文件，然后再开始执行任务。低效执行是严格禁止的，必须保证质量。'.repeat(4)
  const out = compressPrompt(raw, { budgetChars: 80 })
  assert.ok(out.compressed.length > 0)
  assert.ok(out.compressed.length < raw.length)
  assert.ok(out.savedTokens > 0)
  assert.equal(out.hash.length, 16)
})

test('foldSteps：重复动作折叠为 ×N 记法', () => {
  const steps = Array.from({ length: 20 }, (_, i) => ({
    id: `s${i}`,
    action: i < 10 ? '读取文件' : i < 15 ? '编辑代码' : '运行测试',
  }))
  const folded = foldSteps(steps)
  assert.equal(folded.originalCount, 20)
  assert.equal(folded.lines.length, 3)
  assert.ok(folded.lines[0].startsWith('×10'))
  assert.equal(folded.reduced, true)
})

test('resolveContextBudget / createTokenSaver：门面绑定同一套口径', () => {
  assert.ok(resolveContextBudget(null) > 0)
  const saver = createTokenSaver({ contextWindow: 32_000, maxOutputTokens: 4_096 })
  assert.equal(saver.profile.contextWindow, 32_000)
  assert.ok(saver.contextBudget('compressed-main') > 0)
  saver.registry.set('k1', 'v1')
  assert.equal(saver.registry.get('k1'), 'v1')
  const compressed = saver.compress('规划、派发、汇合、验收四步都要留下可复核证据。'.repeat(3), { budgetChars: 60 })
  assert.ok(compressed.savedTokens > 0)
})

test('compressPrompt 缓存：同输入同预算第二次命中缓存', () => {
  clearCompressionCache()
  const text = '任务分解、派发、汇合、验收，每一步都必须留下可复核证据。'.repeat(4)
  const first = compressPrompt(text, { budgetChars: 200 })
  assert.equal(first.cacheHit, false)
  const second = compressPrompt(text, { budgetChars: 200 })
  assert.equal(second.cacheHit, true)
  assert.equal(second.hash, first.hash)
})
