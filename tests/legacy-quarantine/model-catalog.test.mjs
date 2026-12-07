import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  OPENROUTER_MODELS_ENDPOINT,
  getOpenRouterModelCapabilities,
  parseOpenRouterModelCatalog,
  queryOpenRouterModelCatalog,
  resetModelCatalogMemoryForTests,
} from '../lib/model-catalog.js'

const payload = {
  data: [
    {
      id: 'qwen/misleading-name:free',
      name: 'Name must not grant capabilities',
      context_length: 32768,
      supported_parameters: ['tools', 'max_tokens'],
      top_provider: { context_length: 32768, max_completion_tokens: 4096 },
    },
    {
      id: 'vendor/actual-capabilities:free',
      supported_parameters: ['reasoning', 'tools', 'tool_choice'],
      top_provider: { context_length: 65536, max_completion_tokens: 8192 },
    },
  ],
}

function response(body = payload, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body }
}

function tempCache(t) {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-model-catalog-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return join(directory, 'model-catalog.json')
}

test('catalog parsing uses declared fields, never model-name prefixes', async (t) => {
  const snapshot = parseOpenRouterModelCatalog(payload, 1234)
  assert.equal(snapshot.models.length, 2)
  assert.equal(snapshot.models[0].supportsReasoning, false)
  assert.equal(snapshot.models[0].supportsToolChoice, 'no')
  assert.equal(snapshot.models[0].maxOutputTokens, 4096)
  assert.equal(snapshot.models[1].supportsReasoning, true)
  assert.equal(snapshot.models[1].supportsToolChoice, 'yes')
  assert.equal(snapshot.models[1].maxOutputTokens, 8192)
  assert.match(snapshot.models[1].capabilitySources.reasoning, /supported_parameters/)
  assert.match(snapshot.models[1].capabilitySources.maxOutputTokens, /max_completion_tokens/)

  const query = await getOpenRouterModelCapabilities('VENDOR/ACTUAL-CAPABILITIES:FREE', {
    cacheFile: tempCache(t),
    fetchImpl: async () => response(),
  })
  assert.equal(query.model.id, 'vendor/actual-capabilities:free')
  assert.equal(query.catalogSource, 'network')
})

test('memory and disk caches honor TTL and avoid duplicate HTTP requests', async (t) => {
  resetModelCatalogMemoryForTests()
  const cacheFile = tempCache(t)
  let now = 10_000
  let requests = 0
  const options = {
    cacheFile,
    ttlMs: 1000,
    now: () => now,
    fetchImpl: async () => { requests += 1; return response() },
  }
  assert.equal((await queryOpenRouterModelCatalog(options)).source, 'network')
  now += 500
  assert.equal((await queryOpenRouterModelCatalog(options)).source, 'memory')
  resetModelCatalogMemoryForTests()
  assert.equal((await queryOpenRouterModelCatalog(options)).source, 'disk')
  assert.equal(requests, 1)
  assert.equal(JSON.parse(readFileSync(cacheFile, 'utf8')).models.length, 2)
  now += 1000
  assert.equal((await queryOpenRouterModelCatalog(options)).source, 'network')
  assert.equal(requests, 2)
})

test('HTTP failure degrades to stale disk data or an explicit empty result', async (t) => {
  resetModelCatalogMemoryForTests()
  const cacheFile = tempCache(t)
  let now = 1000
  await queryOpenRouterModelCatalog({
    cacheFile,
    ttlMs: 10,
    now: () => now,
    fetchImpl: async () => response(),
  })
  resetModelCatalogMemoryForTests()
  now = 5000
  const stale = await queryOpenRouterModelCatalog({
    cacheFile,
    ttlMs: 10,
    now: () => now,
    fetchImpl: async () => response({}, 503),
  })
  assert.equal(stale.source, 'stale-disk')
  assert.equal(stale.count, 2)
  assert.equal(stale.degraded, true)
  assert.equal(stale.stale, true)
  assert.match(stale.error, /HTTP 503/)

  const empty = await queryOpenRouterModelCatalog({
    endpoint: `${OPENROUTER_MODELS_ENDPOINT}?test=no-cache`,
    cacheFile: join(tempCache(t), 'missing.json'),
    fetchImpl: async () => { throw new Error('offline') },
  })
  assert.equal(empty.source, 'unavailable')
  assert.equal(empty.count, 0)
  assert.equal(empty.degraded, true)
  assert.match(empty.error, /offline/)
})

test('malformed responses and cache-write failures remain explicit and non-fatal', async (t) => {
  resetModelCatalogMemoryForTests()
  const unavailable = await queryOpenRouterModelCatalog({
    endpoint: `${OPENROUTER_MODELS_ENDPOINT}?test=malformed`,
    cacheFile: tempCache(t),
    fetchImpl: async () => response({ unexpected: true }),
  })
  assert.equal(unavailable.source, 'unavailable')
  assert.match(unavailable.error, /data array/)

  const writable = await queryOpenRouterModelCatalog({
    endpoint: `${OPENROUTER_MODELS_ENDPOINT}?test=write-failure`,
    cacheFile: '/dev/null/model-catalog.json',
    fetchImpl: async () => response(),
  })
  assert.equal(writable.source, 'network')
  assert.equal(writable.count, 2)
  assert.ok(writable.cacheWriteError)
})

test('unknown model id returns empty capability (model=null) without throwing', async (t) => {
  resetModelCatalogMemoryForTests()
  const result = await getOpenRouterModelCapabilities('no-such/model:free', {
    cacheFile: tempCache(t),
    fetchImpl: async () => response(),
  })
  assert.equal(result.model, null)
  assert.equal(result.found, false)
  assert.equal(result.catalogSource, 'network')
})
