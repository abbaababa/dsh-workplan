import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REQUIRED_MODULES = Object.freeze([
  'adaptive-probe.js',
  'budget.js',
  'catalog.js',
  'client.js',
  'engine.js',
  'errors.js',
  'host.js',
  'plan.js',
  'quality.js',
  'runtime.js',
  'scheduler.js',
  'store.js',
  'usage.js',
])

const rootDir = fileURLToPath(new URL('..', import.meta.url))
const srcDir = join(rootDir, 'src')
const files = readdirSync(srcDir)
  .filter((name) => name.endsWith('.js'))
  .sort()

if (files.length === 0) {
  throw new Error('src 目录下未找到任何 JavaScript 源文件')
}

const missing = REQUIRED_MODULES.filter((name) => !files.includes(name))
if (missing.length > 0) {
  throw new Error(`缺少必需模块 (${missing.length})：${missing.map((name) => `src/${name}`).join(', ')}`)
}

for (const name of files) {
  const filePath = join(srcDir, name)
  const check = spawnSync(process.execPath, ['--check', filePath], { encoding: 'utf8' })
  if (check.status !== 0) {
    process.stderr.write(check.stderr || check.stdout || `Syntax check failed: ${filePath}\n`)
    process.exit(check.status ?? 1)
  }
}

console.log(`JS_CHECK_PASS files=${files.length} required=host.js,runtime.js,client.js`)
