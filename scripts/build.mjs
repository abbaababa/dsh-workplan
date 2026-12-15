// 构建：TypeScript 严格编译 → lib/（宿主加载 lib/host.js）；
// 浏览器界面单独编译 → client.js（DSH 模块加载器要求的经典脚本格式）。
// 采用"先编到临时目录，再整体替换"，确保任何一步失败都不会破坏线上可用产物。
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const tsc = join(root, 'node_modules', '.bin', 'tsc')
const pid = process.pid
const libDir = join(root, 'lib')
const staging = join(root, `lib.staging-${pid}`)
const previous = join(root, `lib.prev-${pid}`)

function run(label, args) {
  const result = spawnSync(tsc, args, { cwd: root, stdio: 'inherit' })
  if (result.status !== 0) {
    console.error(`\n[build] ${label} 失败（tsc 退出码 ${result.status}）`)
    cleanup()
    process.exit(result.status ?? 1)
  }
  console.log(`[build] ${label} 通过`)
}

function cleanup() {
  rmSync(staging, { recursive: true, force: true })
  rmSync(previous, { recursive: true, force: true })
}

if (!existsSync(tsc)) {
  console.error('[build] 找不到本地 tsc，请先安装依赖（npm install）')
  process.exit(1)
}

rmSync(staging, { recursive: true, force: true })
rmSync(previous, { recursive: true, force: true })

run('宿主代码（src → lib）', ['-p', 'tsconfig.json', '--outDir', staging])

if (!existsSync(join(staging, 'host.js'))) {
  console.error('[build] 编译产物缺少 host.js')
  cleanup()
  process.exit(1)
}

// 整体替换：旧 lib 先改名，新产物再就位
if (existsSync(libDir)) renameSync(libDir, previous)
renameSync(staging, libDir)
rmSync(previous, { recursive: true, force: true })

if (existsSync(join(root, 'src', 'client.ts'))) {
  run('浏览器界面（src/client.ts → client.js）', ['-p', 'tsconfig.client.json'])
  const client = join(root, 'client.js')
  if (!existsSync(client)) {
    console.error('[build] 界面产物 client.js 缺失')
    process.exit(1)
  }
  const size = statSync(client).size
  if (size < 100) {
    console.error(`[build] 界面产物过小，疑似空文件：${size} 字节`)
    process.exit(1)
  }
  const clientCode = readFileSync(client, 'utf8')
  const loads = []
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load: (reg) => loads.push(reg.id),
      },
    },
    console,
    document: {},
    navigator: {},
    location: {},
  }
  sandbox.globalThis = sandbox
  sandbox.self = sandbox
  try {
    vm.runInNewContext(clientCode, sandbox, { filename: 'client.js#run1' })
    vm.runInNewContext(clientCode, sandbox, { filename: 'client.js#run2' })
  } catch (err) {
    console.error('[build] 浏览器界面二次加载隔离自检失败：', err)
    process.exit(1)
  }
  if (loads.length !== 2 || loads.some((id) => id !== 'dsh-workplan')) {
    console.error(`[build] 浏览器界面二次加载注册异常：${JSON.stringify(loads)}`)
    process.exit(1)
  }
  console.log(`[build] 产物 client.js: ${size} 字节（双次执行隔离校验通过）`)
}

const hostSize = statSync(join(libDir, 'host.js')).size
const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version
console.log(`[build] 产物 lib/host.js: ${hostSize} 字节`)
console.log(`[build] 完成，插件版本 ${version}`)
