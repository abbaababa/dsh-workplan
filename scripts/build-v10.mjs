// 10.0 独立构建：只编译 src/v10 → lib10，不碰线上 lib。
// 这样重写期间线上 9.1.0 仍可用，新核心可以独立测试。
import { spawnSync } from 'node:child_process'
import { existsSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const tsc = join(root, 'node_modules', '.bin', 'tsc')
const out = join(root, 'lib10')

if (!existsSync(tsc)) {
  console.error('[build:v10] 找不到本地 tsc，请先安装依赖')
  process.exit(1)
}
rmSync(out, { recursive: true, force: true })
const result = spawnSync(tsc, ['-p', 'tsconfig.v10.json'], { cwd: root, stdio: 'inherit' })
if (result.status !== 0) {
  console.error(`[build:v10] 编译失败（tsc 退出码 ${result.status}）`)
  process.exit(result.status ?? 1)
}
console.log('[build:v10] 通过：lib10/')
