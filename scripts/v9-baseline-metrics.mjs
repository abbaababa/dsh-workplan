// 基线度量：对当前安装的插件（v8 或 v9）统计"模型可见成本"与代码规模。
// 用法：node scripts/v9-baseline-metrics.mjs [--out <file.json>]
import { readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const outArgIndex = process.argv.indexOf('--out')
const outFile = outArgIndex > 0 ? process.argv[outArgIndex + 1] : null

const stub = new Proxy(
  {},
  {
    get: () => () => ({ ok: true }),
  },
)

function walk(dir, acc) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walk(full, acc)
    else if (entry.isFile() && (entry.name.endsWith('.js') || entry.name.endsWith('.ts'))) acc.push(full)
  }
  return acc
}

function countLines(dir) {
  if (!existsSync(dir)) return { files: 0, lines: 0 }
  const files = walk(dir, [])
  let lines = 0
  for (const file of files) {
    const text = readFileSync(file, 'utf8')
    lines += text.split('\n').length - (text.endsWith('\n') ? 1 : 0)
  }
  return { files: files.length, lines }
}

async function loadModule(relPath) {
  const abs = join(root, relPath)
  if (!existsSync(abs)) return null
  try {
    return await import(pathToFileURL(abs).href)
  } catch (error) {
    return { __importError: String(error?.message ?? error) }
  }
}

const host = await loadModule('lib/host.js')
const promptSection = typeof host?.PROMPT_SECTION === 'string' ? host.PROMPT_SECTION : ''

const toolFactories = []
for (const modPath of ['lib/runtime.js', 'lib/tools.js', 'lib/tools/workplan.js']) {
  const mod = await loadModule(modPath)
  if (!mod || mod.__importError) continue
  for (const [name, value] of Object.entries(mod)) {
    if (typeof value === 'function' && /^create.*Tool$/.test(name)) toolFactories.push({ name, value })
  }
}

const tools = []
for (const { name, value } of toolFactories) {
  let tool
  try {
    tool = value(stub)
  } catch {
    continue
  }
  if (!tool || typeof tool.name !== 'string') continue
  const schema = JSON.stringify({
    description: tool.description ?? '',
    parameters: tool.parameters ?? tool.inputSchema ?? null,
  })
  tools.push({
    factory: name,
    name: tool.name,
    schemaChars: schema.length,
    descriptionChars: String(tool.description ?? '').length,
  })
}

const srcMetrics = countLines(join(root, 'src'))
const libMetrics = countLines(join(root, 'lib'))

let duplicated = null
if (existsSync(join(root, 'src')) && existsSync(join(root, 'lib'))) {
  const srcFiles = readdirSync(join(root, 'src')).filter((n) => n.endsWith('.js') || n.endsWith('.ts'))
  let same = 0
  let compared = 0
  for (const name of srcFiles) {
    const libName = name.replace(/\.ts$/, '.js')
    const libPath = join(root, 'lib', libName)
    if (!existsSync(libPath)) continue
    compared += 1
    if (readFileSync(join(root, 'src', name)).equals(readFileSync(libPath))) same += 1
  }
  duplicated = { compared, identical: same }
}


const result = {
  measuredAt: new Date().toISOString(),
  pluginVersion: JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version,
  promptSectionChars: promptSection.length,
  promptSectionLines: promptSection ? promptSection.split('\n').length : 0,
  toolCount: tools.length,
  toolSchemaCharsTotal: tools.reduce((sum, t) => sum + t.schemaChars, 0),
  tools: tools.sort((a, b) => b.schemaChars - a.schemaChars),
  src: srcMetrics,
  lib: libMetrics,
  srcLibDuplication: duplicated,
}

console.log(JSON.stringify(result, null, 2))
if (outFile) writeFileSync(outFile, `${JSON.stringify(result, null, 2)}\n`)
