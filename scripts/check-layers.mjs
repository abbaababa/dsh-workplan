// 分层守卫（v12）：强制严格单向依赖与零循环依赖，且禁止游离在分层之外的 TS 文件。
// 静态扫描实现，不依赖运行时；违反即构建失败（npm run check 的一部分）。
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const srcRoot = join(root, 'src')

const LAYERS = [
  ['src/core/', 0],
  ['src/economy/', 1],
  ['src/verify/', 2],
  ['src/cognitive/', 3],
  ['src/runtime/', 4],
  ['src/service/', 5],
  ['src/host.ts', 6],
]

function layerOf(relPath) {
  for (const [prefix, layer] of LAYERS) {
    if (relPath.startsWith(prefix) || relPath === prefix) return layer
  }
  return null
}

function walk(dir, out = []) {
  if (!existsSync(dir)) return out
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name)
    const stat = statSync(abs)
    if (stat.isDirectory()) walk(abs, out)
    else if (name.endsWith('.ts') && !name.endsWith('.d.ts') && name !== 'client.ts') out.push(abs)
  }
  return out
}

function importsOf(text) {
  const found = []
  const pattern = /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g
  let match
  while ((match = pattern.exec(text)) !== null) {
    const spec = match[1]
    if (spec.startsWith('.')) found.push(spec)
  }
  return found
}

function resolveSpecifier(fromFile, spec) {
  const base = resolve(fromFile, '..', spec)
  const candidates = [base.replace(/\.js$/, '.ts'), base, `${base}.ts`, join(base, 'index.ts')]
  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isFile()) return candidate
    } catch {
      // 继续尝试下一个候选
    }
  }
  return null
}

const files = walk(srcRoot)
const graph = new Map()
const violations = []

for (const file of files) {
  const rel = relative(root, file).split('\\').join('/')
  const layer = layerOf(rel)
  if (layer === null) {
    violations.push(`${rel}: 未分配分层，禁止出现游离源码文件`)
  }
  const text = readFileSync(file, 'utf8')
  const targets = []
  for (const spec of importsOf(text)) {
    const target = resolveSpecifier(file, spec)
    if (!target) {
      violations.push(`${rel}: 无法解析的导入 "${spec}"`)
      continue
    }
    targets.push(target)
    const targetRel = relative(root, target).split('\\').join('/')
    const targetLayer = layerOf(targetRel)
    if (layer !== null && targetLayer !== null && targetLayer > layer) {
      violations.push(`${rel}(L${layer}) 反向依赖 ${targetRel}(L${targetLayer})`)
    }
  }
  graph.set(file, targets)
}

// 环检测（DFS 三色标记）
const color = new Map()
const stack = []
function visit(node) {
  const state = color.get(node)
  if (state === 1) {
    const cycle = [...stack.slice(stack.indexOf(node)), node].map((item) => relative(root, item))
    violations.push(`循环依赖：${cycle.join(' → ')}`)
    return
  }
  if (state === 2) return
  color.set(node, 1)
  stack.push(node)
  for (const next of graph.get(node) ?? []) visit(next)
  stack.pop()
  color.set(node, 2)
}
for (const file of files) visit(file)

if (violations.length > 0) {
  console.error('[layers] 分层检查未通过：')
  for (const item of violations) console.error(`  - ${item}`)
  process.exit(1)
}
console.log(`[layers] 通过：${files.length} 个文件，无游离文件、无反向依赖、无循环依赖`)
