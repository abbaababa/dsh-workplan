import test from 'node:test'
import assert from 'node:assert/strict'
import { OpenRouterCatalog, isFreePricing, parseModelEntry, providerId } from '../src/catalog.js'
import { capability, makeCtx, populatedCatalog } from './v7-helper.mjs'

test('free pricing requires zero prompt/completion and rejects every paid dimension', () => {
  assert.equal(isFreePricing({ prompt: '0', completion: '0', request: '0' }), true)
  assert.equal(isFreePricing({ prompt: '0.0001', completion: '0' }), false)
  assert.equal(isFreePricing({ prompt: '0', completion: '0', request: '0.01' }), false)
  assert.equal(isFreePricing({ completion: '0' }), false)
  assert.equal(isFreePricing({ prompt: null, completion: null }), false)
  assert.equal(isFreePricing({ prompt: '', completion: '' }), false)
  assert.equal(isFreePricing({ prompt: 'n/a', completion: 'n/a' }), false)
  assert.equal(isFreePricing({ prompt: '0', completion: '0', request: null }), false)
})

test('model capabilities come only from catalog fields, not model-name guesses', () => {
  const parsed = parseModelEntry({
    id: 'unknown/new-model', context_length: 12345,
    top_provider: { max_completion_tokens: 678 },
    architecture: { input_modalities: ['text', 'image'] },
    supported_parameters: ['tools', 'max_tokens'],
    pricing: { prompt: '0', completion: '0' },
  })
  assert.equal(parsed.contextWindow, 12345)
  assert.equal(parsed.maxOutputTokens, 678)
  assert.deepEqual(parsed.inputModalities, ['text', 'image'])
  assert.deepEqual(parsed.supportedParameters, ['max_tokens', 'tools'])
})

test('catalog network loads are single-flight and cached', async () => {
  let calls = 0
  const catalog = new OpenRouterCatalog({
    cacheFile: null,
    fetchImpl: async () => {
      calls += 1
      await new Promise((resolve) => setTimeout(resolve, 5))
      return { ok: true, json: async () => ({ data: [{ id: 'vendor/a:free', pricing: { prompt: 0, completion: 0 } }] }) }
    },
  })
  await Promise.all([catalog.load(), catalog.load(), catalog.load()])
  assert.equal(calls, 1)
  assert.equal(catalog.get('VENDOR/A:FREE').isFree, true)
})

test('configured free pool handles provider objects and never admits paid models', async () => {
  const catalog = populatedCatalog(OpenRouterCatalog, [
    capability('vendor/a:free'), capability('vendor/paid', { isFree: false }),
  ])
  const ctx = makeCtx({ models: { openrouter: ['vendor/a:free', 'vendor/paid'], openai: ['vendor/a:free'] } })
  const pool = await catalog.discoverFreePool(ctx)
  assert.deepEqual(pool.map((x) => `${x.provider}/${x.model}`), ['openrouter/vendor/a:free'])
  assert.equal(providerId({ id: 'openrouter' }), 'openrouter')
})

test('candidate selection honors tools, vision and health without renaming models', async () => {
  const catalog = populatedCatalog(OpenRouterCatalog, [
    capability('vendor/text:free', { supportedParameters: ['max_tokens'] }),
    capability('vendor/tools:free'),
    capability('vendor/vision:free', { inputModalities: ['text', 'image'] }),
  ])
  const ctx = makeCtx({ models: { openrouter: ['vendor/text:free', 'vendor/tools:free', 'vendor/vision:free'] } })
  const pool = await catalog.discoverFreePool(ctx)
  const tools = await catalog.chooseCandidate(ctx, { pool, provider: 'openrouter', model: 'vendor/text:free', requiresTools: true })
  assert.equal(tools.model, 'vendor/tools:free')
  const healthy = await catalog.chooseCandidate(ctx, { pool, requiresTools: true, healthy: (_p, model) => model !== 'vendor/tools:free' })
  assert.equal(healthy.model, 'vendor/vision:free')
})
