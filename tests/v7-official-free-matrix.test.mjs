import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { adaptHandBuiltOptions, resolveBudget, selectReasoningEffort } from '../src/budget.js'
import { OpenRouterCatalog } from '../src/catalog.js'

const file = process.env.DSH_WORKPLAN_CATALOG ?? join(homedir(), '.dsh', 'workplan', 'v7-model-catalog.json')
const snapshot = JSON.parse(readFileSync(file, 'utf8'))
const freeModels = snapshot.models.filter((model) => model.isFree)
assert.ok(freeModels.length > 0, 'official catalog must contain free models')

for (const model of freeModels) {
  test(`official free model capability matrix: ${model.id}`, async () => {
    const catalog = new OpenRouterCatalog({ cacheFile: null }).adopt([model], Date.now(), 'test')
    assert.equal(catalog.get(model.id.toUpperCase()).isFree, true)
    const runtimeInfo = {
      context: { contextWindow: model.contextWindow || 8192 },
      ...(model.maxOutputTokens ? { defaultMaxTokens: model.maxOutputTokens } : {}),
      reasoning: { efforts: model.reasoningEfforts.map((id) => ({ id })) },
    }
    const budget = resolveBudget({ capability: model, runtimeInfo, requestedMaxTokens: 16384, role: 'root' })
    assert.ok(budget.maxTokens > 0 && budget.maxTokens <= 16384)
    if (model.maxOutputTokens) assert.ok(budget.maxTokens <= model.maxOutputTokens)
    const adapted = adaptHandBuiltOptions({
      provider: 'openrouter', model: model.id, messages: [{ role: 'user', content: [{ type: 'text', text: 'test' }] }],
      tools: [{ name: 'read' }], reasoningEffort: 'max', maxTokens: 64,
    }, { capability: model, runtimeInfo, role: 'probe' })
    assert.equal(Array.isArray(adapted.options.messages[0].content), true)
    if (!model.supportedParameters.includes('tools')) assert.equal(adapted.options.tools, undefined)
    const selected = selectReasoningEffort(model.id, 'max', model, runtimeInfo)
    if (!model.reasoningEfforts.length) assert.equal(selected, undefined)
    const candidate = await catalog.chooseCandidate(null, { pool: [{ provider: 'openrouter', model: model.id, capability: model }], requiresTools: true })
    assert.equal(candidate?.model === model.id, model.supportedParameters.includes('tools'))
  })
}
