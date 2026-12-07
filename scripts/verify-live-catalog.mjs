import { mkdirSync, writeFileSync } from 'node:fs'
import { OpenRouterCatalog } from '../lib/catalog.js'
import { resolveBudget } from '../lib/budget.js'

const catalog = new OpenRouterCatalog()
await catalog.load({ force: true })
if (!catalog.models.size) throw new Error(`OpenRouter catalog unavailable: ${catalog.error || 'empty'}`)
const models = [...catalog.models.values()].filter((model) => model.isFree).sort((a, b) => a.id.localeCompare(b.id))
const results = models.map((capability) => ({
  id: capability.id,
  catalog: {
    contextWindow: capability.contextWindow,
    maxOutputTokens: capability.maxOutputTokens,
    supportedParameters: capability.supportedParameters,
    reasoningEfforts: capability.reasoningEfforts,
    inputModalities: capability.inputModalities,
  },
  budgets: {
    root: resolveBudget({ capability, role: 'root', requestedMaxTokens: 128000 }).maxTokens,
    planner: resolveBudget({ capability, role: 'planner' }).maxTokens,
    executor: resolveBudget({ capability, role: 'executor' }).maxTokens,
  },
}))
const report = {
  verifiedAt: new Date().toISOString(),
  evidenceType: 'official-metadata-only-not-inference',
  catalog: {
    source: catalog.source,
    fetchedAt: new Date(catalog.loadedAt).toISOString(),
    total: catalog.models.size,
    freeVariants: models.length,
  },
  models: results,
}
mkdirSync(new URL('../test-results/', import.meta.url), { recursive: true })
writeFileSync(new URL('../test-results/official-free-matrix.json', import.meta.url), JSON.stringify(report, null, 2))
console.log(JSON.stringify({ ok: true, evidenceType: report.evidenceType, catalog: report.catalog, output: 'test-results/official-free-matrix.json' }, null, 2))
